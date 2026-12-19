import {
  AuthStepSchema,
  MainToWorkerMessageSchema,
  PageBatchSchema,
  type ErrorCode,
  type IpcInitMessage,
  type IpcPageAckMessage,
  type IpcRefreshStartMessage,
  type SourceContextBase,
  type SourceRefreshContext,
  type SourceRuntime,
  type WorkerToMainMessage,
} from '@shiome/shared';
import { createSourceRuntime } from '@shiome/sources/registry';

// Guarantee zero orphan child processes if the main process exits or crashes unexpectedly.
process.on('disconnect', () => {
  process.exit(0);
});

class RefreshAbortError extends Error {
  constructor(message = '刷新已取消') {
    super(message);
    this.name = 'AbortError';
  }
}

class BatchWriteRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BatchWriteRejectedError';
  }
}

interface PendingPageAck {
  number: number;
  resolve: () => void;
  reject: (err: Error) => void;
}

interface ActiveRefreshEntry {
  refreshId: number;
  controller: AbortController;
  cancelled: boolean;
  finished: boolean;
  pendingAck: PendingPageAck | null;
}

let runtime: SourceRuntime | null = null;
let initializedSourceId: string | null = null;
let ctxBase: SourceContextBase | null = null;
let shuttingDown = false;

const activeRefreshes = new Map<number, ActiveRefreshEntry>();

function sendMessage(
  msg: WorkerToMainMessage,
  onFlushed?: () => void,
): boolean {
  if (!process.connected || typeof process.send !== 'function') {
    onFlushed?.();
    return false;
  }
  try {
    if (onFlushed) {
      process.send(msg, undefined, undefined, () => {
        onFlushed();
      });
    } else {
      process.send(msg);
    }
    return true;
  } catch {
    onFlushed?.();
    return false;
  }
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  return String(err);
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

async function handleInit(msg: IpcInitMessage): Promise<void> {
  if (shuttingDown) {
    return;
  }

  try {
    const config = msg.config ?? {};
    const enableTestSources = Boolean(config.enable_test_sources);
    const scenarioDir =
      typeof config.scenario_dir === 'string' && config.scenario_dir.length > 0
        ? config.scenario_dir
        : undefined;
    const worldPath =
      msg.world_path ??
      (typeof config.world_path === 'string' && config.world_path.length > 0
        ? config.world_path
        : undefined);

    const base: SourceContextBase = {
      stateDir: msg.state_dir,
      reportAccountStatus(accountRef, authStatus, reason) {
        if (!initializedSourceId || shuttingDown) {
          return;
        }
        sendMessage({
          type: 'account_status',
          source_id: initializedSourceId,
          account_ref: accountRef,
          auth_status: authStatus,
          ...(reason !== undefined ? { reason } : {}),
        });
      },
    };

    const instance = await createSourceRuntime(msg.source_id, {
      enableTestSources,
      worldPath,
      scenarioDir,
      config,
    });

    initializedSourceId = msg.source_id;
    ctxBase = base;
    runtime = instance;

    if (runtime.init) {
      await runtime.init(base);
    }

    if (shuttingDown) {
      return;
    }

    sendMessage({
      type: 'ready',
      source_id: msg.source_id,
      pid: process.pid,
    });
  } catch (err) {
    sendMessage(
      {
        type: 'error',
        code: 'internal_error',
        message: `初始化来源 ${msg.source_id} 失败：${errorMessage(err)}`,
      },
      () => {
        process.exit(1);
      },
    );
  }
}

async function handleRefreshStart(msg: IpcRefreshStartMessage): Promise<void> {
  if (shuttingDown || !runtime || !ctxBase) {
    sendMessage({
      type: 'error',
      refresh_id: msg.refresh_id,
      code: 'internal_error',
      message: '采集子进程尚未初始化或正在关闭',
    });
    return;
  }

  const controller = new AbortController();
  const entry: ActiveRefreshEntry = {
    refreshId: msg.refresh_id,
    controller,
    cancelled: false,
    finished: false,
    pendingAck: null,
  };
  activeRefreshes.set(msg.refresh_id, entry);

  const ctx: SourceRefreshContext & { refreshId: number } = {
    stateDir: ctxBase.stateDir,
    reportAccountStatus: ctxBase.reportAccountStatus,
    signal: controller.signal,
    refreshId: msg.refresh_id,
    async emitPage(batchInput) {
      const batch = PageBatchSchema.parse({
        ...batchInput,
        type: 'page',
      });

      if (entry.cancelled || controller.signal.aborted || shuttingDown) {
        throw new RefreshAbortError('刷新已取消');
      }
      if (entry.finished) {
        throw new RefreshAbortError('刷新已结束，不能继续交付批次');
      }

      await new Promise<void>((resolve, reject) => {
        let settled = false;

        const cleanup = (): void => {
          if (entry.pendingAck && entry.pendingAck.number === batch.number) {
            entry.pendingAck = null;
          }
          controller.signal.removeEventListener('abort', onAbort);
        };

        const finishResolve = (): void => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve();
        };

        const finishReject = (err: Error): void => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        };

        const onAbort = (): void => {
          const reason =
            typeof controller.signal.reason === 'string'
              ? controller.signal.reason
              : '刷新已取消';
          finishReject(new RefreshAbortError(reason));
        };

        entry.pendingAck = {
          number: batch.number,
          resolve: finishResolve,
          reject: finishReject,
        };

        if (controller.signal.aborted || entry.cancelled) {
          onAbort();
          return;
        }
        controller.signal.addEventListener('abort', onAbort, { once: true });

        const sent = sendMessage({
          type: 'page',
          refresh_id: msg.refresh_id,
          batch,
        });
        if (!sent) {
          finishReject(new Error('IPC 通道已断开'));
        }
      });
    },
  };

  try {
    const result = await runtime.refresh(msg.input, ctx);

    if (entry.cancelled || controller.signal.aborted) {
      if (!shuttingDown) {
        sendMessage({
          type: 'cancel_ack',
          refresh_id: msg.refresh_id,
        });
      }
      return;
    }

    if (shuttingDown) {
      return;
    }

    if (result.type === 'done') {
      sendMessage({
        type: 'done',
        refresh_id: msg.refresh_id,
        coverage: result.coverage,
        checkpoint: result.checkpoint,
      });
    } else {
      sendMessage({
        type: 'error',
        refresh_id: msg.refresh_id,
        code: result.code,
        ...(result.message !== undefined ? { message: result.message } : {}),
        ...(result.scope !== undefined ? { scope: result.scope } : {}),
        ...(result.retry_after_s !== undefined
          ? { retry_after_s: result.retry_after_s }
          : {}),
      });
    }
  } catch (err) {
    if (entry.cancelled || controller.signal.aborted) {
      if (!shuttingDown) {
        sendMessage({
          type: 'cancel_ack',
          refresh_id: msg.refresh_id,
        });
      }
      return;
    }

    if (shuttingDown) {
      return;
    }

    const code: ErrorCode =
      err instanceof BatchWriteRejectedError
        ? 'write_failed'
        : isAbortError(err)
          ? 'cancelled'
          : 'internal_error';

    sendMessage({
      type: 'error',
      refresh_id: msg.refresh_id,
      code,
      message: errorMessage(err),
    });
  } finally {
    entry.finished = true;
    entry.pendingAck = null;
    activeRefreshes.delete(msg.refresh_id);
  }
}

function handlePageAck(msg: IpcPageAckMessage): void {
  const entry = activeRefreshes.get(msg.refresh_id);
  if (!entry || !entry.pendingAck) {
    return;
  }
  if (entry.pendingAck.number !== msg.number) {
    return;
  }
  const waiter = entry.pendingAck;
  entry.pendingAck = null;
  if (msg.ok) {
    waiter.resolve();
  } else {
    waiter.reject(
      new BatchWriteRejectedError(msg.error ?? 'Batch write rejected'),
    );
  }
}

function handleRefreshCancel(refreshId: number, reason?: string): void {
  const entry = activeRefreshes.get(refreshId);
  if (!entry) {
    // Refresh already settled before cancel arrived; acknowledge cleanly.
    if (!shuttingDown) {
      sendMessage({
        type: 'cancel_ack',
        refresh_id: refreshId,
      });
    }
    return;
  }

  entry.cancelled = true;
  if (entry.pendingAck) {
    const waiter = entry.pendingAck;
    entry.pendingAck = null;
    waiter.reject(new RefreshAbortError(reason ?? '刷新已取消'));
  }
  // Abort ONLY this refresh's signal — NEVER close shared account connections!
  // cancel_ack is sent when runtime.refresh actually unwinds so hung sources
  // that ignore AbortSignal properly trigger main's cancelTimeoutMs kill.
  if (!entry.controller.signal.aborted) {
    entry.controller.abort(reason ?? '刷新已取消');
  }
}

async function handleAuthStart(msg: {
  session_id: string;
  account_ref: string;
  input?: string;
}): Promise<void> {
  if (shuttingDown || !runtime || !ctxBase) {
    sendMessage({
      type: 'error',
      session_id: msg.session_id,
      code: 'internal_error',
      message: '采集子进程尚未初始化或正在关闭',
    });
    return;
  }
  if (!runtime.authStart) {
    sendMessage({
      type: 'error',
      session_id: msg.session_id,
      code: 'internal_error',
      message: `来源 ${runtime.id} 不支持账号授权`,
    });
    return;
  }
  try {
    const step = await runtime.authStart(
      {
        session_id: msg.session_id,
        account_ref: msg.account_ref,
        ...(msg.input !== undefined ? { input: msg.input } : {}),
      },
      ctxBase,
    );
    const validated = AuthStepSchema.parse(step);
    sendMessage({
      type: 'auth_update',
      step: validated,
    });
  } catch (err) {
    sendMessage({
      type: 'error',
      session_id: msg.session_id,
      code: 'internal_error',
      message: errorMessage(err),
    });
  }
}

async function handleAuthSubmit(msg: {
  session_id: string;
  account_ref: string;
  input: string;
}): Promise<void> {
  if (shuttingDown || !runtime || !ctxBase) {
    sendMessage({
      type: 'error',
      session_id: msg.session_id,
      code: 'internal_error',
      message: '采集子进程尚未初始化或正在关闭',
    });
    return;
  }
  if (!runtime.authSubmit) {
    sendMessage({
      type: 'error',
      session_id: msg.session_id,
      code: 'internal_error',
      message: `来源 ${runtime.id} 不支持账号授权提交`,
    });
    return;
  }
  try {
    const step = await runtime.authSubmit(
      {
        session_id: msg.session_id,
        account_ref: msg.account_ref,
        input: msg.input,
      },
      ctxBase,
    );
    const validated = AuthStepSchema.parse(step);
    sendMessage({
      type: 'auth_update',
      step: validated,
    });
  } catch (err) {
    sendMessage({
      type: 'error',
      session_id: msg.session_id,
      code: 'internal_error',
      message: errorMessage(err),
    });
  }
}

async function handleAuthCancel(msg: {
  session_id: string;
  account_ref: string;
}): Promise<void> {
  if (!runtime || !ctxBase) {
    sendMessage({
      type: 'auth_update',
      step: {
        session_id: msg.session_id,
        source_id: initializedSourceId ?? 'unknown',
        account_ref: msg.account_ref,
        status: 'cancelled',
      },
    });
    return;
  }
  if (!runtime.authCancel) {
    sendMessage({
      type: 'auth_update',
      step: {
        session_id: msg.session_id,
        source_id: runtime.id,
        account_ref: msg.account_ref,
        status: 'cancelled',
      },
    });
    return;
  }
  try {
    const step = await runtime.authCancel(
      {
        session_id: msg.session_id,
        account_ref: msg.account_ref,
      },
      ctxBase,
    );
    const validated = AuthStepSchema.parse(step);
    sendMessage({
      type: 'auth_update',
      step: validated,
    });
  } catch (err) {
    sendMessage({
      type: 'error',
      session_id: msg.session_id,
      code: 'internal_error',
      message: errorMessage(err),
    });
  }
}

async function handleShutdown(reason?: string): Promise<void> {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;

  for (const entry of activeRefreshes.values()) {
    entry.cancelled = true;
    if (entry.pendingAck) {
      const waiter = entry.pendingAck;
      entry.pendingAck = null;
      waiter.reject(new RefreshAbortError(reason ?? '进程正在关闭'));
    }
    if (!entry.controller.signal.aborted) {
      entry.controller.abort(reason ?? '进程正在关闭');
    }
  }

  try {
    if (runtime?.shutdown) {
      await runtime.shutdown();
    }
  } catch {
    // Best-effort runtime shutdown
  }

  const fallbackExit = setTimeout(() => {
    process.exit(0);
  }, 200);
  fallbackExit.unref();

  sendMessage(
    {
      type: 'shutdown_ack',
      source_id: initializedSourceId ?? 'unknown',
    },
    () => {
      clearTimeout(fallbackExit);
      process.exit(0);
    },
  );
}

process.on('message', (raw: unknown) => {
  const parsed = MainToWorkerMessageSchema.safeParse(raw);
  if (!parsed.success) {
    return;
  }
  const msg = parsed.data;

  switch (msg.type) {
    case 'init':
      void handleInit(msg);
      break;
    case 'refresh_start':
      void handleRefreshStart(msg);
      break;
    case 'page_ack':
      handlePageAck(msg);
      break;
    case 'refresh_cancel':
      handleRefreshCancel(msg.refresh_id, msg.reason);
      break;
    case 'auth_start':
      void handleAuthStart(msg);
      break;
    case 'auth_submit':
      void handleAuthSubmit(msg);
      break;
    case 'auth_cancel':
      void handleAuthCancel(msg);
      break;
    case 'shutdown':
      void handleShutdown(msg.reason);
      break;
  }
});
