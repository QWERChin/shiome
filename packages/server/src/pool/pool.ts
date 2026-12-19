import { fork, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  WorkerToMainMessageSchema,
  type ActiveRefreshRuntimeView,
  type AuthStep,
  type AuthStepStatus,
  type JsonObject,
  type MainToWorkerMessage,
  type ProcessModel,
  type QueryRefreshTriggerResult,
  type RefreshInput,
  type RuntimeStatusResponse,
  type SourceDescriptor,
  type SourceProcessState,
  type WorkerSlotState,
  type WorkerSlotView,
} from '@shiome/shared';
import {
  DomainNotFoundError,
  DomainValidationError,
  type ClaimRefreshResult,
  type ShiomeRepository,
} from '../db/index.js';

export interface SourceProcessPoolOptions {
  stateDir: string;
  getDescriptors: () => readonly SourceDescriptor[];
  repo: ShiomeRepository;
  ordinaryMaxSlots?: number;
  ordinaryIdleTtlMs?: number;
  refreshTimeoutMs?: number;
  cancelTimeoutMs?: number;
  authTimeoutMs?: number;
  startupTimeoutMs?: number;
  shutdownTimeoutMs?: number;
  worldPath?: string;
  enableTestSources?: boolean;
  workerConfig?: JsonObject;
  workerEntryPath?: string;
}

interface QueuedQueryItem {
  queryId: number;
  sourceId: string;
  manual: boolean;
  enqueuedAt: number;
}

interface ActiveRefreshBinding {
  refreshId: number;
  queryId: number;
  subscriptionId: number;
  sourceId: string;
  accountRef: string | null;
  startedAt: number;
  batches: number;
  scanned: number;
  generation: number;
  dispatchedToWorker: boolean;
  timer: NodeJS.Timeout | null;
  invalidated: boolean;
  settled: boolean;
  cancelState: {
    promise: Promise<void>;
    timer: NodeJS.Timeout;
    resolve: () => void;
  } | null;
}

interface WorkerSlot {
  sourceId: string;
  processModel: ProcessModel;
  child: ChildProcess;
  pid: number | null;
  state: WorkerSlotState;
  generation: number;
  startedAt: number;
  lastActiveAt: number;
  activeRefresh: ActiveRefreshBinding | null;
  idleTimer: NodeJS.Timeout | null;
  startupTimer: NodeJS.Timeout | null;
  stopTimer: NodeJS.Timeout | null;
  readyPromise: Promise<void>;
  resolveReady: () => void;
  rejectReady: (err: Error) => void;
  readySettled: boolean;
  exited: boolean;
  exitPromise: Promise<void>;
  resolveExit: () => void;
  stderrBuffer: string;
}

interface AuthSessionState {
  sessionId: string;
  sourceId: string;
  accountRef: string;
  step: AuthStep;
  expiresAt: number;
  timer: NodeJS.Timeout;
  closedReason?: 'cancelled' | 'expired';
}

type AuthRpcKind = 'auth_start' | 'auth_submit' | 'auth_cancel';

interface PendingAuthOp {
  opId: string;
  kind: AuthRpcKind;
  sessionId: string;
  sourceId: string;
  resolve: (step: AuthStep) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface OrdinaryAuthWaiter {
  sourceId: string;
  resolve: (slot: WorkerSlot) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

const DEFAULT_ORDINARY_MAX_SLOTS = 4;
const DEFAULT_ORDINARY_IDLE_TTL_MS = 10 * 60 * 1000;
const DEFAULT_REFRESH_TIMEOUT_MS = 60_000;
const DEFAULT_CANCEL_TIMEOUT_MS = 5_000;
const DEFAULT_AUTH_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_STARTUP_TIMEOUT_MS = 15_000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 2_000;
const MAX_STDERR_BUFFER_CHARS = 4096;

const TERMINAL_AUTH_STATUSES = new Set<AuthStepStatus>([
  'ready',
  'auth_required',
  'cancelled',
  'failed',
  'expired',
]);

type AccountSyncAuthStatus = 'ready' | 'auth_required' | 'confirmation_required';

const ACCOUNT_SYNC_AUTH_STATUSES = new Set<AccountSyncAuthStatus>([
  'ready',
  'auth_required',
  'confirmation_required',
]);

function isAccountSyncStatus(
  status: AuthStepStatus,
): status is AccountSyncAuthStatus {
  return ACCOUNT_SYNC_AUTH_STATUSES.has(status as AccountSyncAuthStatus);
}

interface ResolvedWorkerSpawn {
  entryPath: string;
  execArgv: string[];
}

function resolveTsxImportArgv(): string[] {
  const require = createRequire(import.meta.url);
  const tsxEntry = require.resolve('tsx');
  return ['--import', pathToFileURL(tsxEntry).href];
}

function resolveWorkerSpawn(explicitEntryPath?: string): ResolvedWorkerSpawn {
  if (explicitEntryPath) {
    const resolved = path.resolve(explicitEntryPath);
    return {
      entryPath: resolved,
      execArgv: resolved.endsWith('.ts') ? resolveTsxImportArgv() : [],
    };
  }

  const currentFile = fileURLToPath(import.meta.url);
  const currentDir = path.dirname(currentFile);
  const jsCandidate = path.join(currentDir, 'worker-entry.js');
  const tsCandidate = path.join(currentDir, 'worker-entry.ts');

  if (currentFile.endsWith('.ts')) {
    if (fs.existsSync(tsCandidate)) {
      return {
        entryPath: tsCandidate,
        execArgv: resolveTsxImportArgv(),
      };
    }
    if (fs.existsSync(jsCandidate)) {
      return {
        entryPath: jsCandidate,
        execArgv: [],
      };
    }
  } else {
    if (fs.existsSync(jsCandidate)) {
      return {
        entryPath: jsCandidate,
        execArgv: [],
      };
    }
    if (fs.existsSync(tsCandidate)) {
      return {
        entryPath: tsCandidate,
        execArgv: resolveTsxImportArgv(),
      };
    }
  }

  throw new Error(
    `无法找到采集子进程入口文件：已检查 ${jsCandidate} 和 ${tsCandidate}`,
  );
}

export class SourceProcessPool {
  private readonly stateDir: string;
  private readonly getDescriptors: () => readonly SourceDescriptor[];
  private readonly repo: ShiomeRepository;
  private readonly ordinaryMaxSlots: number;
  private readonly ordinaryIdleTtlMs: number;
  private readonly refreshTimeoutMs: number;
  private readonly cancelTimeoutMs: number;
  private readonly authTimeoutMs: number;
  private readonly startupTimeoutMs: number;
  private readonly shutdownTimeoutMs: number;
  private readonly worldPath?: string;
  private readonly enableTestSources: boolean;
  private readonly workerConfig?: JsonObject;
  private readonly workerEntryPath?: string;

  private readonly slots = new Map<string, WorkerSlot>();
  private readonly sourceQueues = new Map<string, QueuedQueryItem[]>();
  private readonly ordinaryWaitOrder: string[] = [];
  private readonly ordinaryAuthWaiters: OrdinaryAuthWaiter[] = [];
  private readonly authSessions = new Map<string, AuthSessionState>();
  private readonly pendingAuthOps = new Map<string, PendingAuthOp>();
  private readonly inFlightAuthCounts = new Map<string, number>();
  private readonly refreshWaiters = new Map<number, Set<() => void>>();
  private readonly idleWaiters = new Set<() => void>();

  private generationCounter = 0;
  private authOpCounter = 0;
  private shuttingDown = false;
  private shutdownPromise: Promise<void> | null = null;
  private dispatching = false;
  private dispatchPending = false;
  private dispatchScheduled = false;

  public constructor(options: SourceProcessPoolOptions) {
    this.stateDir = path.resolve(options.stateDir);
    this.getDescriptors = options.getDescriptors;
    this.repo = options.repo;
    this.ordinaryMaxSlots = Math.max(
      1,
      Math.floor(options.ordinaryMaxSlots ?? DEFAULT_ORDINARY_MAX_SLOTS),
    );
    this.ordinaryIdleTtlMs = Math.max(
      10,
      Math.floor(options.ordinaryIdleTtlMs ?? DEFAULT_ORDINARY_IDLE_TTL_MS),
    );
    this.refreshTimeoutMs = Math.max(
      50,
      Math.floor(options.refreshTimeoutMs ?? DEFAULT_REFRESH_TIMEOUT_MS),
    );
    this.cancelTimeoutMs = Math.max(
      50,
      Math.floor(options.cancelTimeoutMs ?? DEFAULT_CANCEL_TIMEOUT_MS),
    );
    this.authTimeoutMs = Math.max(
      50,
      Math.floor(options.authTimeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS),
    );
    this.startupTimeoutMs = Math.max(
      100,
      Math.floor(options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS),
    );
    this.shutdownTimeoutMs = Math.max(
      100,
      Math.floor(options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS),
    );
    this.worldPath = options.worldPath;
    this.enableTestSources = Boolean(options.enableTestSources);
    this.workerConfig = options.workerConfig;
    this.workerEntryPath = options.workerEntryPath;
  }

  // ---------------------------------------------------------------------------
  // Read-Only Introspection (NEVER spawns child processes or mutates DB)
  // ---------------------------------------------------------------------------

  public getProcessState(sourceId: string): SourceProcessState {
    const slot = this.slots.get(sourceId);
    return slot ? slot.state : 'stopped';
  }

  public getActiveAuthSession(
    sourceId: string,
    accountRef: string,
  ): AuthStep | null {
    const now = Date.now();
    for (const session of this.authSessions.values()) {
      if (
        session.sourceId === sourceId &&
        session.accountRef === accountRef
      ) {
        if (now >= session.expiresAt) {
          continue;
        }
        return { ...session.step };
      }
    }
    return null;
  }

  public getActiveRefreshForQuery(
    queryId: number,
  ): ActiveRefreshRuntimeView | null {
    for (const slot of this.slots.values()) {
      const active = slot.activeRefresh;
      if (active && !active.invalidated && active.queryId === queryId) {
        return this.toActiveRefreshView(active);
      }
    }
    return null;
  }

  public isQueryQueued(queryId: number): boolean {
    for (const queue of this.sourceQueues.values()) {
      if (queue.some((item) => item.queryId === queryId)) {
        return true;
      }
    }
    return false;
  }

  public getRuntimeStatus(schedulerRunning = false): RuntimeStatusResponse {
    const now = Date.now();
    const ordinarySlots: WorkerSlotView[] = [];
    const dedicatedProcesses: WorkerSlotView[] = [];
    const activeRefreshes: ActiveRefreshRuntimeView[] = [];

    for (const slot of this.slots.values()) {
      const view = this.toSlotView(slot);
      if (slot.processModel === 'ordinary') {
        ordinarySlots.push(view);
      } else {
        dedicatedProcesses.push(view);
      }
      if (slot.activeRefresh && !slot.activeRefresh.invalidated) {
        activeRefreshes.push(this.toActiveRefreshView(slot.activeRefresh));
      }
    }

    const queue = [];
    for (const sourceId of this.ordinaryWaitOrder) {
      const items = this.sourceQueues.get(sourceId);
      if (items && items.length > 0) {
        queue.push({
          source_id: sourceId,
          queued_queries: items.length,
          enqueued_at: items[0].enqueuedAt,
        });
      }
    }

    return {
      now,
      scheduler_running: schedulerRunning,
      ordinary_pool: {
        max_slots: this.ordinaryMaxSlots,
        idle_ttl_ms: this.ordinaryIdleTtlMs,
        used_slots: ordinarySlots.length,
        slots: ordinarySlots,
        queue,
      },
      dedicated_processes: dedicatedProcesses,
      active_refreshes: activeRefreshes,
    };
  }

  // ---------------------------------------------------------------------------
  // Refresh Queueing, Dispatch & Completion Helpers
  // ---------------------------------------------------------------------------

  public enqueueQuery(
    queryId: number,
    opts?: { manual?: boolean; now?: number },
  ): QueryRefreshTriggerResult {
    const now = opts?.now ?? Date.now();
    const manual = opts?.manual ?? false;

    if (this.shuttingDown) {
      return {
        query_id: queryId,
        outcome: 'source_paused',
        message: '采集池正在关闭',
      };
    }

    // 1. Coalesce with any in-flight refresh for this query
    const active = this.getActiveRefreshForQuery(queryId);
    if (active) {
      return {
        query_id: queryId,
        outcome: 'already_running',
        refresh_id: active.refresh_id,
      };
    }

    // 2. Coalesce with any already-queued entry for this query
    for (const queue of this.sourceQueues.values()) {
      const existing = queue.find((item) => item.queryId === queryId);
      if (existing) {
        existing.manual = existing.manual || manual;
        return {
          query_id: queryId,
          outcome: 'queued',
        };
      }
    }

    // 3. Read-only eligibility pre-check (does NOT open write tx while queued!)
    const eligibility = this.repo.inspectRefreshEligibility(queryId, {
      manual,
      now,
    });
    if (!eligibility.ok) {
      return {
        query_id: queryId,
        outcome: eligibility.outcome,
        ...(eligibility.existingRefreshId !== undefined
          ? { refresh_id: eligibility.existingRefreshId }
          : {}),
        ...(eligibility.notBefore !== undefined
          ? { not_before: eligibility.notBefore }
          : {}),
        message: eligibility.message,
      };
    }

    const descriptor = this.findDescriptor(eligibility.sourceId);
    if (!descriptor) {
      return {
        query_id: queryId,
        outcome: 'source_missing',
        message: `未找到来源：${eligibility.sourceId}`,
      };
    }

    // 4. Enqueue under sourceId
    const queue = this.sourceQueues.get(eligibility.sourceId) ?? [];
    queue.push({
      queryId,
      sourceId: eligibility.sourceId,
      manual,
      enqueuedAt: now,
    });
    this.sourceQueues.set(eligibility.sourceId, queue);

    if (descriptor.processModel === 'ordinary') {
      const existingSlot = this.slots.get(eligibility.sourceId);
      if (!existingSlot || existingSlot.state === 'stopping') {
        this.appendOrdinaryWaitOrder(eligibility.sourceId);
      }
    }

    // 5. Try synchronous dispatch right now
    const captured = new Map<number, QueryRefreshTriggerResult>();
    this.dispatch(now, captured);

    const immediate = captured.get(queryId);
    if (immediate) {
      return immediate;
    }

    // If still in queue, it is queued waiting for slot / source turn
    if (this.isQueryQueued(queryId)) {
      return {
        query_id: queryId,
        outcome: 'queued',
      };
    }

    // Fallback check in case it started without capture
    const nowActive = this.getActiveRefreshForQuery(queryId);
    if (nowActive) {
      return {
        query_id: queryId,
        outcome: 'started',
        refresh_id: nowActive.refresh_id,
      };
    }

    return {
      query_id: queryId,
      outcome: 'queued',
    };
  }

  public waitForRefresh(refreshId: number): Promise<void> {
    if (!this.hasActiveRefreshId(refreshId)) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      let set = this.refreshWaiters.get(refreshId);
      if (!set) {
        set = new Set();
        this.refreshWaiters.set(refreshId, set);
      }
      set.add(resolve);
    });
  }

  public waitForIdle(): Promise<void> {
    if (this.isWorkIdle()) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.idleWaiters.add(resolve);
    });
  }

  // ---------------------------------------------------------------------------
  // Cancellation & Dedicated Lifecycle Reconciliation
  // ---------------------------------------------------------------------------

  public cancelQueuedQuery(queryId: number): boolean {
    let removed = false;
    for (const [sourceId, queue] of this.sourceQueues.entries()) {
      const idx = queue.findIndex((item) => item.queryId === queryId);
      if (idx !== -1) {
        queue.splice(idx, 1);
        removed = true;
        if (queue.length === 0) {
          this.sourceQueues.delete(sourceId);
          this.removeFromOrdinaryWaitOrder(sourceId);
        }
        break;
      }
    }
    if (removed) {
      this.checkIdleWaiters();
    }
    return removed;
  }

  public pruneIneligibleQueuedQueries(sourceIds?: readonly string[]): number {
    const now = Date.now();
    let pruned = 0;
    const targets = sourceIds
      ? sourceIds.filter((id) => this.sourceQueues.has(id))
      : Array.from(this.sourceQueues.keys());

    for (const sourceId of targets) {
      const queue = this.sourceQueues.get(sourceId);
      if (!queue) continue;

      const kept: QueuedQueryItem[] = [];
      for (const item of queue) {
        const check = this.repo.inspectRefreshEligibility(item.queryId, {
          manual: item.manual,
          now,
        });
        if (
          !check.ok &&
          (check.outcome === 'retired' ||
            check.outcome === 'source_paused' ||
            check.outcome === 'source_missing')
        ) {
          pruned += 1;
        } else {
          kept.push(item);
        }
      }

      if (kept.length === 0) {
        this.sourceQueues.delete(sourceId);
        this.removeFromOrdinaryWaitOrder(sourceId);
      } else {
        this.sourceQueues.set(sourceId, kept);
      }
    }

    if (pruned > 0) {
      this.checkIdleWaiters();
    }
    return pruned;
  }

  public async cancelRefresh(
    refreshId: number,
    reason = '刷新已取消',
  ): Promise<void> {
    const slot = this.findSlotByRefreshId(refreshId);
    if (!slot || !slot.activeRefresh) {
      // Still ensure DB row isn't left running if caller cancelled directly
      this.repo.interruptRefresh(refreshId, reason);
      return;
    }

    const active = slot.activeRefresh;
    if (active.cancelState) {
      await active.cancelState.promise;
      return;
    }

    // 1. Immediately invalidate in memory so late page/done messages are dropped!
    active.invalidated = true;
    this.clearActiveRefreshTimer(active);

    // 2. Ensure DB marks it interrupted (idempotent if already interrupted by pause/disable)
    this.repo.interruptRefresh(refreshId, reason);

    // 3. If refresh_start hasn't even been sent yet (worker still starting), finish immediately
    if (!active.dispatchedToWorker) {
      this.finishActiveRefresh(slot, active);
      return;
    }

    // 4. Send refresh_cancel and wait up to cancelTimeoutMs for cancel_ack
    let resolveCancel!: () => void;
    const cancelPromise = new Promise<void>((resolve) => {
      resolveCancel = resolve;
    });

    const cancelTimer = setTimeout(() => {
      // Unresponsive worker: kill ONLY this child process!
      this.forceKillSlot(slot, 'cancel_timeout');
    }, this.cancelTimeoutMs);
    cancelTimer.unref();

    active.cancelState = {
      promise: cancelPromise,
      timer: cancelTimer,
      resolve: resolveCancel,
    };

    const sent = this.sendToWorker(slot, {
      type: 'refresh_cancel',
      refresh_id: refreshId,
      reason,
    });

    if (!sent) {
      clearTimeout(cancelTimer);
      active.cancelState = null;
      this.finishActiveRefresh(slot, active);
      resolveCancel();
      return;
    }

    await cancelPromise;
  }

  public async cancelSourceWork(
    sourceId: string,
    reason = '来源任务已取消',
  ): Promise<void> {
    this.sourceQueues.delete(sourceId);
    this.removeFromOrdinaryWaitOrder(sourceId);

    const slot = this.slots.get(sourceId);
    if (slot?.activeRefresh) {
      await this.cancelRefresh(slot.activeRefresh.refreshId, reason);
    }

    await this.reconcileDedicatedProcess(sourceId);
    this.checkIdleWaiters();
  }

  public async reconcileDedicatedProcess(sourceId: string): Promise<void> {
    if (this.shuttingDown) {
      return;
    }
    const descriptor = this.findDescriptor(sourceId);
    if (!descriptor || descriptor.processModel !== 'dedicated') {
      return;
    }
    const slot = this.slots.get(sourceId);
    if (!slot || slot.state === 'stopping') {
      return;
    }

    const hasActiveSubs = this.repo.hasActiveSubscriptionsForSource(sourceId);
    const hasActiveRefresh = slot.activeRefresh !== null;
    const hasActiveAuth = this.isAuthOccupied(sourceId);
    const hasQueuedWork = (this.sourceQueues.get(sourceId)?.length ?? 0) > 0;

    if (
      !hasActiveSubs &&
      !hasActiveRefresh &&
      !hasActiveAuth &&
      !hasQueuedWork
    ) {
      await this.stopSlot(slot, 'dedicated_idle_release');
    }
  }

  // ---------------------------------------------------------------------------
  // Interactive Auth (with bounded authTimeoutMs occupancy release)
  // ---------------------------------------------------------------------------

  public async startAuth(
    sourceId: string,
    accountRef: string,
    input?: string,
  ): Promise<AuthStep> {
    if (this.shuttingDown) {
      throw new DomainValidationError('POOL_SHUTTING_DOWN', '采集池正在关闭');
    }

    const descriptor = this.findDescriptor(sourceId);
    if (!descriptor) {
      throw new DomainNotFoundError(
        'SOURCE_NOT_FOUND',
        `未找到来源：${sourceId}`,
      );
    }
    if (descriptor.access !== 'account') {
      throw new DomainValidationError(
        'AUTH_NOT_SUPPORTED',
        `来源 ${descriptor.name} 不需要账号授权`,
      );
    }

    // Replace any existing active auth session for this (sourceId, accountRef)
    const existing = this.findAuthSessionByAccount(sourceId, accountRef);
    if (existing) {
      await this.cancelAuth(sourceId, existing.sessionId).catch(() => undefined);
    }

    this.incrementInFlightAuth(sourceId);
    let slot: WorkerSlot | null = null;
    try {
      slot = await this.acquireSlotForAuth(descriptor);
      this.clearIdleTimer(slot);
      if (slot.state === 'idle') {
        slot.state = 'busy';
      }

      await slot.readyPromise;
      if (this.shuttingDown || slot.exited || slot.state === 'stopping') {
        throw new Error('采集进程在授权开始前已退出');
      }

      const sessionId = crypto.randomUUID();
      const rawStep = await this.sendAuthRpc(
        slot,
        sessionId,
        {
          type: 'auth_start',
          session_id: sessionId,
          account_ref: accountRef,
          ...(input !== undefined ? { input } : {}),
        },
        this.authTimeoutMs,
      );

      const isTerminal = TERMINAL_AUTH_STATUSES.has(rawStep.status);
      const now = Date.now();
      const expiresAt = this.computeClampedAuthExpiresAt(
        rawStep.expires_at,
        now + this.authTimeoutMs,
      );
      const step: AuthStep = isTerminal
        ? rawStep
        : { ...rawStep, expires_at: expiresAt };

      this.syncAccountStatusFromAuthStep(sourceId, step);

      if (!isTerminal) {
        const timer = this.armAuthSessionTimer(sessionId, expiresAt);

        this.authSessions.set(sessionId, {
          sessionId,
          sourceId,
          accountRef: step.account_ref,
          step,
          expiresAt,
          timer,
        });
      }

      return step;
    } finally {
      this.decrementInFlightAuth(sourceId);
      if (slot && this.isSlotAlive(slot)) {
        const stopPromise = this.onSlotBecamePotentiallyIdle(slot);
        if (stopPromise) {
          await stopPromise;
        }
      }
    }
  }

  public async submitAuth(
    sourceId: string,
    sessionId: string,
    input: string,
  ): Promise<AuthStep> {
    if (this.shuttingDown) {
      throw new DomainValidationError('POOL_SHUTTING_DOWN', '采集池正在关闭');
    }

    const session = this.authSessions.get(sessionId);
    if (!session || session.sourceId !== sourceId) {
      throw new DomainNotFoundError(
        'AUTH_SESSION_NOT_FOUND',
        '授权会话不存在或已过期',
      );
    }

    const slot = this.slots.get(sourceId);
    if (!slot || slot.exited || slot.state === 'stopping') {
      this.clearAuthSession(sessionId, 'expired');
      throw new DomainNotFoundError(
        'AUTH_SESSION_NOT_FOUND',
        '采集进程已退出，授权会话已失效，请重新发起授权',
      );
    }

    if (Date.now() >= session.expiresAt) {
      this.handleAuthSessionTimeout(sessionId);
      throw new DomainNotFoundError(
        'AUTH_SESSION_NOT_FOUND',
        '授权会话已过期，请重新发起授权',
      );
    }

    this.incrementInFlightAuth(sourceId);
    try {
      await slot.readyPromise;
      const minRpcMs = Math.min(1000, this.authTimeoutMs);
      const cancelGraceMs = Math.min(500, this.cancelTimeoutMs);
      const remainingMs =
        Math.max(minRpcMs, session.expiresAt - Date.now()) + cancelGraceMs;
      const rawStep = await this.sendAuthRpc(
        slot,
        sessionId,
        {
          type: 'auth_submit',
          session_id: sessionId,
          account_ref: session.accountRef,
          input,
        },
        remainingMs,
      );

      if (TERMINAL_AUTH_STATUSES.has(rawStep.status)) {
        const step: AuthStep =
          rawStep.status === 'cancelled' && session.closedReason === 'expired'
            ? {
                ...rawStep,
                status: 'expired',
                error: '授权会话已超时，请重新发起授权',
              }
            : rawStep;
        this.syncAccountStatusFromAuthStep(sourceId, step);
        this.clearAuthSession(sessionId);
        return step;
      }

      const current = this.authSessions.get(sessionId);
      if (!current) {
        if (this.isSlotAlive(slot)) {
          this.sendToWorker(slot, {
            type: 'auth_cancel',
            session_id: sessionId,
            account_ref: session.accountRef,
          });
        }
        const cancelled = session.closedReason === 'cancelled';
        return {
          session_id: sessionId,
          source_id: sourceId,
          account_ref: session.accountRef,
          status: cancelled ? 'cancelled' : 'expired',
          error: cancelled
            ? '授权会话已取消'
            : '授权会话已过期，请重新发起授权',
        };
      }

      const now = Date.now();
      const isValidProgression = !rawStep.error;
      const ceiling = isValidProgression
        ? now + this.authTimeoutMs
        : current.expiresAt;
      const nextExpiresAt = this.computeClampedAuthExpiresAt(
        rawStep.expires_at,
        ceiling,
      );
      const step: AuthStep = {
        ...rawStep,
        expires_at: nextExpiresAt,
      };

      this.syncAccountStatusFromAuthStep(sourceId, step);

      clearTimeout(current.timer);
      current.expiresAt = nextExpiresAt;
      current.timer = this.armAuthSessionTimer(sessionId, nextExpiresAt);
      current.step = step;

      return step;
    } finally {
      this.decrementInFlightAuth(sourceId);
      if (this.isSlotAlive(slot)) {
        const stopPromise = this.onSlotBecamePotentiallyIdle(slot);
        if (stopPromise) {
          await stopPromise;
        }
      }
    }
  }

  public async cancelAuth(
    sourceId: string,
    sessionId: string,
  ): Promise<AuthStep> {
    const session = this.authSessions.get(sessionId);
    if (!session || session.sourceId !== sourceId) {
      throw new DomainNotFoundError(
        'AUTH_SESSION_NOT_FOUND',
        '授权会话不存在或已过期',
      );
    }

    this.clearAuthSession(sessionId, 'cancelled');

    const fallback: AuthStep = {
      session_id: sessionId,
      source_id: sourceId,
      account_ref: session.accountRef,
      status: 'cancelled',
    };

    const slot = this.slots.get(sourceId);
    if (!slot || slot.exited || slot.state === 'stopping') {
      return fallback;
    }

    this.incrementInFlightAuth(sourceId);
    try {
      const step = await this.sendAuthRpc(
        slot,
        sessionId,
        {
          type: 'auth_cancel',
          session_id: sessionId,
          account_ref: session.accountRef,
        },
        this.cancelTimeoutMs,
      ).catch(() => fallback);

      return step;
    } finally {
      this.decrementInFlightAuth(sourceId);
      if (this.isSlotAlive(slot)) {
        const stopPromise = this.onSlotBecamePotentiallyIdle(slot);
        if (stopPromise) {
          await stopPromise;
        }
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Graceful Shutdown (waits until ALL child processes exit!)
  // ---------------------------------------------------------------------------

  public shutdown(): Promise<void> {
    if (this.shutdownPromise) {
      return this.shutdownPromise;
    }

    this.shuttingDown = true;
    this.sourceQueues.clear();
    this.ordinaryWaitOrder.length = 0;

    for (const waiter of this.ordinaryAuthWaiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error('采集池正在关闭'));
    }

    for (const [opId, op] of this.pendingAuthOps.entries()) {
      clearTimeout(op.timer);
      op.reject(new Error('采集池正在关闭'));
      this.pendingAuthOps.delete(opId);
    }

    for (const session of this.authSessions.values()) {
      clearTimeout(session.timer);
    }
    this.authSessions.clear();

    const slotsToStop = Array.from(this.slots.values());
    const exitPromises = slotsToStop.map((slot) => {
      if (slot.activeRefresh) {
        const active = slot.activeRefresh;
        active.invalidated = true;
        this.clearActiveRefreshTimer(active);
        this.repo.interruptRefresh(active.refreshId, '服务正在关闭');
      }
      return this.stopSlot(slot, 'pool_shutdown');
    });

    this.shutdownPromise = Promise.all(exitPromises).then(() => {
      this.resolveAllWaiters();
    });

    return this.shutdownPromise;
  }

  // ---------------------------------------------------------------------------
  // Core Simplified-C Dispatcher
  // ---------------------------------------------------------------------------

  private scheduleDispatch(): void {
    if (this.shuttingDown || this.dispatchScheduled) {
      return;
    }
    this.dispatchScheduled = true;
    queueMicrotask(() => {
      this.dispatchScheduled = false;
      if (!this.shuttingDown) {
        this.dispatch();
      }
    });
  }

  private dispatch(
    now = Date.now(),
    captureOutcomes?: Map<number, QueryRefreshTriggerResult>,
  ): void {
    if (this.shuttingDown) {
      return;
    }
    if (this.dispatching) {
      this.dispatchPending = true;
      return;
    }

    this.dispatching = true;
    try {
      do {
        this.dispatchPending = false;
        this.dispatchPass(now, captureOutcomes);
      } while (this.dispatchPending && !this.shuttingDown);
    } finally {
      this.dispatching = false;
      this.checkIdleWaiters();
    }
  }

  private dispatchPass(
    now: number,
    captureOutcomes?: Map<number, QueryRefreshTriggerResult>,
  ): void {
    // 1. Dedicated sources run independently of ordinaryMaxSlots
    for (const sourceId of Array.from(this.sourceQueues.keys())) {
      const descriptor = this.findDescriptor(sourceId);
      if (!descriptor) {
        this.dropMissingSourceQueue(sourceId, captureOutcomes);
        continue;
      }
      if (descriptor.processModel !== 'dedicated') {
        continue;
      }

      const existing = this.slots.get(sourceId);
      if (existing && (existing.state === 'stopping' || existing.activeRefresh !== null)) {
        continue;
      }

      const claimed = this.claimNextEligibleFromQueue(
        sourceId,
        now,
        captureOutcomes,
      );
      if (!claimed) {
        continue;
      }

      const slot = existing ?? this.spawnSlot(sourceId, 'dedicated');
      this.bindAndStartRefresh(slot, claimed);
    }

    // 2. Warm idle ordinary slots reuse their process ONLY when no other ordinary source waits
    for (const slot of this.slots.values()) {
      if (slot.processModel !== 'ordinary') {
        continue;
      }
      if (
        slot.state !== 'idle' ||
        slot.activeRefresh !== null ||
        this.isAuthOccupied(slot.sourceId)
      ) {
        continue;
      }
      const queue = this.sourceQueues.get(slot.sourceId);
      if (!queue || queue.length === 0) {
        continue;
      }

      if (this.hasOtherOrdinaryWaiter(slot.sourceId)) {
        // Anti-starvation: push this source to BACK of FIFO queue and yield its slot
        this.appendOrdinaryWaitOrder(slot.sourceId);
        void this.stopSlot(slot, 'fairness_yield');
        continue;
      }

      const claimed = this.claimNextEligibleFromQueue(
        slot.sourceId,
        now,
        captureOutcomes,
      );
      if (!claimed) {
        continue;
      }

      this.removeFromOrdinaryWaitOrder(slot.sourceId);
      this.bindAndStartRefresh(slot, claimed);
    }

    // 3. Dispatch FIFO waiting ordinary auth requests & ordinary source queue
    this.pruneEmptyOrdinaryWaitOrder();

    while (
      this.ordinaryAuthWaiters.length > 0 ||
      this.ordinaryWaitOrder.length > 0
    ) {
      const usedSlots = this.countOrdinarySlots();

      if (usedSlots < this.ordinaryMaxSlots) {
        // 3a. Wake waiting ordinary auth request if its source has no active/stopping slot
        const authIdx = this.ordinaryAuthWaiters.findIndex(
          (w) => !this.slots.has(w.sourceId),
        );
        if (authIdx !== -1) {
          const waiter = this.ordinaryAuthWaiters.splice(authIdx, 1)[0];
          clearTimeout(waiter.timer);
          try {
            const slot = this.spawnSlot(waiter.sourceId, 'ordinary');
            waiter.resolve(slot);
          } catch (err) {
            waiter.reject(err instanceof Error ? err : new Error(String(err)));
          }
          continue;
        }

        // 3b. Start next FIFO ordinary source that does not currently hold a slot
        const nextSourceId = this.ordinaryWaitOrder.find(
          (id) => !this.slots.has(id),
        );
        if (!nextSourceId) {
          // Remaining queued source(s) still have a 'stopping' slot exiting; wait for 'exit'
          break;
        }

        const descriptor = this.findDescriptor(nextSourceId);
        if (!descriptor) {
          this.dropMissingSourceQueue(nextSourceId, captureOutcomes);
          continue;
        }

        const claimed = this.claimNextEligibleFromQueue(
          nextSourceId,
          now,
          captureOutcomes,
        );
        if (!claimed) {
          this.removeFromOrdinaryWaitOrder(nextSourceId);
          continue;
        }

        this.removeFromOrdinaryWaitOrder(nextSourceId);
        const slot = this.spawnSlot(nextSourceId, 'ordinary');
        this.bindAndStartRefresh(slot, claimed);
        continue;
      }

      // Pool at capacity: evict LRU idle ordinary slot(s) if needed, NEVER preempt busy/starting!
      const waitingWithoutSlot = new Set<string>();
      for (const sourceId of this.ordinaryWaitOrder) {
        if (!this.slots.has(sourceId)) {
          waitingWithoutSlot.add(sourceId);
        }
      }
      for (const waiter of this.ordinaryAuthWaiters) {
        if (!this.slots.has(waiter.sourceId)) {
          waitingWithoutSlot.add(waiter.sourceId);
        }
      }

      if (waitingWithoutSlot.size === 0) {
        break;
      }

      const stoppingOrdinaryCount = this.countStoppingOrdinarySlots();
      const neededEvictions = waitingWithoutSlot.size - stoppingOrdinaryCount;
      if (neededEvictions > 0) {
        const idleCandidates = Array.from(this.slots.values())
          .filter(
            (slot) =>
              slot.processModel === 'ordinary' &&
              slot.state === 'idle' &&
              slot.activeRefresh === null &&
              !this.isAuthOccupied(slot.sourceId),
          )
          .sort((a, b) => a.lastActiveAt - b.lastActiveAt);

        const toEvict = idleCandidates.slice(0, neededEvictions);
        for (const victim of toEvict) {
          void this.stopSlot(victim, 'lru_eviction');
        }
      }

      break;
    }
  }

  private claimNextEligibleFromQueue(
    sourceId: string,
    now: number,
    captureOutcomes?: Map<number, QueryRefreshTriggerResult>,
  ): Extract<ClaimRefreshResult, { ok: true }> | null {
    const queue = this.sourceQueues.get(sourceId);
    if (!queue) {
      return null;
    }

    while (queue.length > 0) {
      const item = queue.shift()!;
      const claim = this.repo.claimRefresh(item.queryId, {
        manual: item.manual,
        now,
      });

      if (claim.ok) {
        if (queue.length === 0) {
          this.sourceQueues.delete(sourceId);
        }
        captureOutcomes?.set(item.queryId, {
          query_id: item.queryId,
          outcome: 'started',
          refresh_id: claim.refreshId,
        });
        return claim;
      }

      captureOutcomes?.set(item.queryId, {
        query_id: item.queryId,
        outcome: claim.outcome,
        ...(claim.existingRefreshId !== undefined
          ? { refresh_id: claim.existingRefreshId }
          : {}),
        ...(claim.notBefore !== undefined
          ? { not_before: claim.notBefore }
          : {}),
        message: claim.message,
      });
    }

    this.sourceQueues.delete(sourceId);
    return null;
  }

  private dropMissingSourceQueue(
    sourceId: string,
    captureOutcomes?: Map<number, QueryRefreshTriggerResult>,
  ): void {
    const queue = this.sourceQueues.get(sourceId);
    if (queue && captureOutcomes) {
      for (const item of queue) {
        captureOutcomes.set(item.queryId, {
          query_id: item.queryId,
          outcome: 'source_missing',
          message: `未找到来源：${sourceId}`,
        });
      }
    }
    this.sourceQueues.delete(sourceId);
    this.removeFromOrdinaryWaitOrder(sourceId);
  }

  // ---------------------------------------------------------------------------
  // Worker Process Lifecycle & IPC Protocol
  // ---------------------------------------------------------------------------

  private spawnSlot(sourceId: string, processModel: ProcessModel): WorkerSlot {
    const { entryPath, execArgv } = resolveWorkerSpawn(this.workerEntryPath);
    const generation = ++this.generationCounter;
    const now = Date.now();

    const child = fork(entryPath, [], {
      execArgv,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env: { ...process.env },
    });

    // Drain stdout so a noisy child can never fill the pipe buffer and block
    child.stdout?.resume();

    let resolveReady!: () => void;
    let rejectReady!: (err: Error) => void;
    const readyPromise = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    // Prevent unhandledRejection when callers aren't directly awaiting readyPromise
    readyPromise.catch(() => undefined);

    let resolveExit!: () => void;
    const exitPromise = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });

    const slot: WorkerSlot = {
      sourceId,
      processModel,
      child,
      pid: child.pid ?? null,
      state: 'starting',
      generation,
      startedAt: now,
      lastActiveAt: now,
      activeRefresh: null,
      idleTimer: null,
      startupTimer: null,
      stopTimer: null,
      readyPromise,
      resolveReady,
      rejectReady,
      readySettled: false,
      exited: false,
      exitPromise,
      resolveExit,
      stderrBuffer: '',
    };

    child.stderr?.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      slot.stderrBuffer = (slot.stderrBuffer + text).slice(
        -MAX_STDERR_BUFFER_CHARS,
      );
    });

    // Register slot synchronously BEFORE ready so starting counts toward ordinaryMaxSlots
    this.slots.set(sourceId, slot);

    slot.startupTimer = setTimeout(() => {
      if (!slot.readySettled) {
        slot.readySettled = true;
        slot.rejectReady(
          new Error(`采集进程 ${sourceId} 启动超时 (${this.startupTimeoutMs}ms)`),
        );
        this.forceKillSlot(slot, 'startup_timeout');
      }
    }, this.startupTimeoutMs);
    slot.startupTimer.unref();

    child.on('message', (raw: unknown) => {
      this.handleWorkerMessage(slot, raw);
    });

    child.on('error', (err: Error) => {
      if (!slot.readySettled) {
        slot.readySettled = true;
        slot.rejectReady(err);
      }
      if (!slot.exited && slot.child.pid === undefined) {
        this.handleWorkerExit(slot, 1, null);
      }
    });

    child.on('exit', (code, signal) => {
      this.handleWorkerExit(slot, code, signal);
    });

    const initConfig: JsonObject = {
      ...(this.workerConfig ?? {}),
      ...(this.enableTestSources ? { enable_test_sources: true } : {}),
      ...(this.worldPath ? { world_path: this.worldPath } : {}),
    };

    this.sendToWorker(slot, {
      type: 'init',
      source_id: sourceId,
      state_dir: this.stateDir,
      ...(this.worldPath ? { world_path: this.worldPath } : {}),
      ...(Object.keys(initConfig).length > 0 ? { config: initConfig } : {}),
    });

    return slot;
  }

  private bindAndStartRefresh(
    slot: WorkerSlot,
    claimed: Extract<ClaimRefreshResult, { ok: true }>,
  ): void {
    this.clearIdleTimer(slot);

    const binding: ActiveRefreshBinding = {
      refreshId: claimed.refreshId,
      queryId: claimed.queryId,
      subscriptionId: claimed.subscriptionId,
      sourceId: claimed.sourceId,
      accountRef: claimed.accountRef,
      startedAt: Date.now(),
      batches: 0,
      scanned: 0,
      generation: slot.generation,
      dispatchedToWorker: false,
      timer: null,
      invalidated: false,
      settled: false,
      cancelState: null,
    };

    slot.activeRefresh = binding;
    slot.lastActiveAt = Date.now();
    if (slot.state !== 'starting' && slot.state !== 'stopping') {
      slot.state = 'busy';
    }

    const sendRefresh = (input: RefreshInput): void => {
      if (
        binding.invalidated ||
        binding.settled ||
        slot.exited ||
        slot.state === 'stopping' ||
        this.shuttingDown ||
        slot.activeRefresh !== binding
      ) {
        return;
      }

      binding.dispatchedToWorker = true;
      binding.timer = setTimeout(() => {
        this.handleRefreshTimeout(slot, binding);
      }, this.refreshTimeoutMs);
      binding.timer.unref();

      const sent = this.sendToWorker(slot, {
        type: 'refresh_start',
        refresh_id: binding.refreshId,
        input,
      });

      if (!sent) {
        binding.invalidated = true;
        this.clearActiveRefreshTimer(binding);
        this.repo.failRefresh(binding.refreshId, {
          type: 'error',
          code: 'worker_crashed',
          message: '无法向采集进程发送刷新指令',
        });
        this.finishActiveRefresh(slot, binding);
      }
    };

    if (slot.readySettled && !slot.exited && slot.state !== 'starting') {
      sendRefresh(claimed.input);
    } else {
      slot.readyPromise.then(
        () => {
          sendRefresh(claimed.input);
        },
        (err: unknown) => {
          if (binding.settled || slot.activeRefresh !== binding) {
            return;
          }
          if (!binding.invalidated) {
            binding.invalidated = true;
            const message =
              err instanceof Error ? err.message : '采集进程启动失败';
            const code = message.includes('超时')
              ? 'timeout'
              : 'worker_crashed';
            this.repo.failRefresh(binding.refreshId, {
              type: 'error',
              code,
              message,
            });
          }
          this.finishActiveRefresh(slot, binding);
        },
      );
    }
  }

  private handleWorkerMessage(slot: WorkerSlot, raw: unknown): void {
    // Ignore any message from a superseded/exited worker generation
    if (slot.exited || this.slots.get(slot.sourceId) !== slot) {
      return;
    }

    const parsed = WorkerToMainMessageSchema.safeParse(raw);
    if (!parsed.success) {
      return;
    }
    const msg = parsed.data;

    switch (msg.type) {
      case 'ready': {
        if (slot.startupTimer) {
          clearTimeout(slot.startupTimer);
          slot.startupTimer = null;
        }
        slot.pid = msg.pid;
        slot.lastActiveAt = Date.now();
        if (slot.state === 'starting') {
          slot.state =
            slot.activeRefresh !== null || this.isAuthOccupied(slot.sourceId)
              ? 'busy'
              : 'idle';
        }
        if (!slot.readySettled) {
          slot.readySettled = true;
          slot.resolveReady();
        }
        if (slot.state === 'idle') {
          this.onSlotBecamePotentiallyIdle(slot);
        }
        break;
      }

      case 'account_status': {
        if (msg.source_id === slot.sourceId) {
          this.repo.upsertAccountAuthStatus(
            msg.source_id,
            msg.account_ref,
            msg.auth_status,
          );
        }
        break;
      }

      case 'page': {
        const active = slot.activeRefresh;
        if (
          !active ||
          active.invalidated ||
          active.settled ||
          active.refreshId !== msg.refresh_id ||
          active.generation !== slot.generation
        ) {
          // Strict IPC binding: drop late/mismatched page messages
          return;
        }

        const commit = this.repo.commitBatch(msg.refresh_id, msg.batch);
        if (!commit.ok) {
          this.sendToWorker(slot, {
            type: 'page_ack',
            refresh_id: msg.refresh_id,
            number: msg.batch.number,
            ok: false,
            error: commit.reason,
          });
          active.invalidated = true;
          this.clearActiveRefreshTimer(active);
          this.repo.failRefresh(msg.refresh_id, {
            type: 'error',
            code: 'write_failed',
            message: commit.reason,
          });
          // Send cancel so the worker unwinds cleanly before accepting next refresh
          void this.cancelAfterWriteRejection(slot, active, commit.reason);
          return;
        }

        active.batches = commit.batches;
        active.scanned = commit.scanned;
        slot.lastActiveAt = Date.now();

        this.sendToWorker(slot, {
          type: 'page_ack',
          refresh_id: msg.refresh_id,
          number: msg.batch.number,
          ok: true,
        });
        break;
      }

      case 'done': {
        const active = slot.activeRefresh;
        if (
          !active ||
          active.invalidated ||
          active.settled ||
          active.refreshId !== msg.refresh_id ||
          active.generation !== slot.generation
        ) {
          // Strict IPC binding: drop late/mismatched done messages
          return;
        }

        const completed = this.repo.completeRefresh(msg.refresh_id, {
          type: 'done',
          coverage: msg.coverage,
          checkpoint: msg.checkpoint,
        });

        if (!completed.ok) {
          // E.g. worker sent done with 0 batches — never leave row stuck 'running'!
          const reason =
            completed.reason === 'no_batches_committed'
              ? '采集未返回任何批次，不能标记为成功'
              : completed.reason ?? '刷新完成提交失败';
          this.repo.failRefresh(msg.refresh_id, {
            type: 'error',
            code: 'parse_failed',
            message: reason,
          });
        }

        this.finishActiveRefresh(slot, active);
        break;
      }

      case 'error': {
        if (msg.session_id) {
          const op = this.findPendingAuthOp(
            slot.sourceId,
            msg.session_id,
            'non_cancel',
          );
          if (op) {
            clearTimeout(op.timer);
            this.pendingAuthOps.delete(op.opId);
            op.reject(new Error(msg.message ?? msg.code));
          }
          return;
        }

        if (msg.refresh_id !== undefined) {
          const active = slot.activeRefresh;
          if (
            !active ||
            active.settled ||
            active.refreshId !== msg.refresh_id ||
            active.generation !== slot.generation
          ) {
            return;
          }

          if (active.cancelState) {
            // Worker finished unwinding with an error after cancel/write_failed
            const cs = active.cancelState;
            active.cancelState = null;
            clearTimeout(cs.timer);
            this.finishActiveRefresh(slot, active);
            cs.resolve();
            return;
          }

          if (!active.invalidated) {
            this.repo.failRefresh(msg.refresh_id, {
              type: 'error',
              code: msg.code,
              ...(msg.message !== undefined ? { message: msg.message } : {}),
              ...(msg.scope !== undefined ? { scope: msg.scope } : {}),
              ...(msg.retry_after_s !== undefined
                ? { retry_after_s: msg.retry_after_s }
                : {}),
            });
          }

          this.finishActiveRefresh(slot, active);
          return;
        }

        // Startup/init error with neither refresh_id nor session_id
        if (!slot.readySettled) {
          slot.readySettled = true;
          slot.rejectReady(new Error(msg.message ?? msg.code));
        }
        break;
      }

      case 'cancel_ack': {
        const active = slot.activeRefresh;
        if (
          !active ||
          active.settled ||
          active.refreshId !== msg.refresh_id ||
          active.generation !== slot.generation
        ) {
          return;
        }

        const cs = active.cancelState;
        active.cancelState = null;
        if (cs) {
          clearTimeout(cs.timer);
        }

        // Keep worker & shared account connections alive!
        this.finishActiveRefresh(slot, active);
        cs?.resolve();
        break;
      }

      case 'auth_update': {
        const step = msg.step;
        const op = this.findPendingAuthOp(
          slot.sourceId,
          step.session_id,
          step.status === 'cancelled' ? 'cancel' : 'non_cancel',
        );
        if (op) {
          clearTimeout(op.timer);
          this.pendingAuthOps.delete(op.opId);
          op.resolve(step);
        }
        break;
      }

      case 'shutdown_ack': {
        // Wait for actual 'exit' event before releasing slot capacity!
        break;
      }
    }
  }

  private async cancelAfterWriteRejection(
    slot: WorkerSlot,
    active: ActiveRefreshBinding,
    reason: string,
  ): Promise<void> {
    if (active.settled || slot.activeRefresh !== active) {
      return;
    }
    if (active.cancelState) {
      return;
    }

    let resolveCancel!: () => void;
    const cancelPromise = new Promise<void>((resolve) => {
      resolveCancel = resolve;
    });

    const cancelTimer = setTimeout(() => {
      this.forceKillSlot(slot, 'write_reject_unwind_timeout');
    }, this.cancelTimeoutMs);
    cancelTimer.unref();

    active.cancelState = {
      promise: cancelPromise,
      timer: cancelTimer,
      resolve: resolveCancel,
    };

    const sent = this.sendToWorker(slot, {
      type: 'refresh_cancel',
      refresh_id: active.refreshId,
      reason,
    });
    if (!sent) {
      clearTimeout(cancelTimer);
      active.cancelState = null;
      this.finishActiveRefresh(slot, active);
      resolveCancel();
      return;
    }

    await cancelPromise;
  }

  private handleRefreshTimeout(
    slot: WorkerSlot,
    active: ActiveRefreshBinding,
  ): void {
    if (
      active.invalidated ||
      active.settled ||
      slot.activeRefresh !== active
    ) {
      return;
    }

    // 1. Invalidate immediately so late messages are rejected
    active.invalidated = true;
    this.clearActiveRefreshTimer(active);

    // 2. Persist timeout failure (committed batches stay, checkpoint does NOT advance)
    this.repo.failRefresh(active.refreshId, {
      type: 'error',
      code: 'timeout',
      message: '采集刷新超时',
    });

    // 3. Terminate ONLY this hung child process; slot releases upon 'exit'
    this.forceKillSlot(slot, 'refresh_timeout');
  }

  private handleWorkerExit(
    slot: WorkerSlot,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    if (slot.exited) {
      return;
    }
    slot.exited = true;

    this.clearIdleTimer(slot);
    if (slot.startupTimer) {
      clearTimeout(slot.startupTimer);
      slot.startupTimer = null;
    }
    if (slot.stopTimer) {
      clearTimeout(slot.stopTimer);
      slot.stopTimer = null;
    }

    const stderrDetail = slot.stderrBuffer.trim();
    const exitDesc =
      signal !== null
        ? `signal=${signal}`
        : `code=${code === null ? 'unknown' : code}`;
    const exitMessage = stderrDetail
      ? `采集进程意外退出 (${exitDesc}): ${stderrDetail.slice(-300)}`
      : `采集进程意外退出 (${exitDesc})`;

    if (!slot.readySettled) {
      slot.readySettled = true;
      slot.rejectReady(new Error(exitMessage));
    }

    // Fail any in-flight refresh (even if child exited with code 0 without sending 'done'!)
    const active = slot.activeRefresh;
    if (active) {
      this.clearActiveRefreshTimer(active);
      if (active.cancelState) {
        const cs = active.cancelState;
        active.cancelState = null;
        clearTimeout(cs.timer);
        cs.resolve();
      }
      if (!active.invalidated && !active.settled) {
        active.invalidated = true;
        this.repo.failRefresh(active.refreshId, {
          type: 'error',
          code: 'worker_crashed',
          message: exitMessage,
        });
      }
      active.settled = true;
      slot.activeRefresh = null;
      this.notifyRefreshWaiters(active.refreshId);
    }

    // Reject pending auth RPCs & expire active auth sessions held by this crashed worker
    for (const [opId, op] of this.pendingAuthOps.entries()) {
      if (op.sourceId === slot.sourceId) {
        clearTimeout(op.timer);
        this.pendingAuthOps.delete(opId);
        op.reject(new Error(exitMessage));
      }
    }
    for (const [sessionId, session] of this.authSessions.entries()) {
      if (session.sourceId === slot.sourceId) {
        session.closedReason = 'expired';
        clearTimeout(session.timer);
        this.authSessions.delete(sessionId);
      }
    }

    // Release slot capacity ONLY NOW (after child has actually exited!)
    if (this.slots.get(slot.sourceId) === slot) {
      this.slots.delete(slot.sourceId);
    }

    // Ensure any remaining queued queries for an ordinary source re-enter FIFO wait order
    if (
      !this.shuttingDown &&
      slot.processModel === 'ordinary' &&
      (this.sourceQueues.get(slot.sourceId)?.length ?? 0) > 0
    ) {
      this.appendOrdinaryWaitOrder(slot.sourceId);
    }

    slot.resolveExit();

    if (!this.shuttingDown) {
      this.scheduleDispatch();
    }
    this.checkIdleWaiters();
  }

  private finishActiveRefresh(
    slot: WorkerSlot,
    active: ActiveRefreshBinding,
  ): void {
    if (active.settled) {
      return;
    }
    active.settled = true;
    this.clearActiveRefreshTimer(active);

    if (slot.activeRefresh === active) {
      slot.activeRefresh = null;
    }
    slot.lastActiveAt = Date.now();
    this.notifyRefreshWaiters(active.refreshId);

    if (!slot.exited && slot.state !== 'stopping' && !this.shuttingDown) {
      this.onSlotBecamePotentiallyIdle(slot);
    }
    this.checkIdleWaiters();
  }

  private onSlotBecamePotentiallyIdle(
    slot: WorkerSlot,
  ): Promise<void> | undefined {
    if (
      this.shuttingDown ||
      slot.exited ||
      slot.state === 'stopping' ||
      slot.state === 'starting'
    ) {
      return undefined;
    }

    if (slot.activeRefresh !== null || this.isAuthOccupied(slot.sourceId)) {
      slot.state = 'busy';
      this.clearIdleTimer(slot);
      return undefined;
    }

    slot.state = 'idle';
    slot.lastActiveAt = Date.now();

    if (slot.processModel === 'ordinary') {
      const hasOwnQueue = (this.sourceQueues.get(slot.sourceId)?.length ?? 0) > 0;
      if (this.hasOtherOrdinaryWaiter(slot.sourceId)) {
        // Fairness (anti-starvation): yield after 1 round; re-queue at BACK if more work remains
        if (hasOwnQueue) {
          this.appendOrdinaryWaitOrder(slot.sourceId);
        }
        return this.stopSlot(slot, 'fairness_yield');
      }

      if (hasOwnQueue) {
        // No other ordinary source is waiting -> reuse warm process directly!
        this.scheduleDispatch();
        return undefined;
      }

      // Idle reclamation timer for ordinary pool
      this.armIdleTimer(slot);
      return undefined;
    }

    // Dedicated process: never uses ordinaryIdleTtlMs
    const hasOwnQueue = (this.sourceQueues.get(slot.sourceId)?.length ?? 0) > 0;
    if (hasOwnQueue) {
      this.scheduleDispatch();
      return undefined;
    }

    return this.reconcileDedicatedProcess(slot.sourceId);
  }

  private stopSlot(slot: WorkerSlot, reason: string): Promise<void> {
    if (slot.exited) {
      return slot.exitPromise;
    }

    this.clearIdleTimer(slot);
    if (slot.startupTimer) {
      clearTimeout(slot.startupTimer);
      slot.startupTimer = null;
    }

    if (slot.state === 'stopping') {
      return slot.exitPromise;
    }

    slot.state = 'stopping';

    const sent = this.sendToWorker(slot, {
      type: 'shutdown',
      reason,
    });

    if (!sent) {
      this.killChildSafely(slot.child, 'SIGKILL');
      return slot.exitPromise;
    }

    slot.stopTimer = setTimeout(() => {
      if (!slot.exited) {
        this.killChildSafely(slot.child, 'SIGKILL');
      }
    }, this.shutdownTimeoutMs);
    slot.stopTimer.unref();

    return slot.exitPromise;
  }

  private forceKillSlot(slot: WorkerSlot, _reason: string): void {
    if (slot.exited) {
      return;
    }

    this.clearIdleTimer(slot);
    if (slot.startupTimer) {
      clearTimeout(slot.startupTimer);
      slot.startupTimer = null;
    }
    if (slot.stopTimer) {
      clearTimeout(slot.stopTimer);
      slot.stopTimer = null;
    }

    slot.state = 'stopping';

    // Terminate ONLY this child process; SIGTERM first then SIGKILL fallback
    this.killChildSafely(slot.child, 'SIGTERM');
    const killFallbackMs = Math.min(500, this.shutdownTimeoutMs);
    slot.stopTimer = setTimeout(() => {
      if (!slot.exited) {
        this.killChildSafely(slot.child, 'SIGKILL');
      }
    }, killFallbackMs);
    slot.stopTimer.unref();
  }

  private killChildSafely(child: ChildProcess, signal: NodeJS.Signals): void {
    try {
      if (!child.killed && child.exitCode === null && child.signalCode === null) {
        child.kill(signal);
      } else if (signal === 'SIGKILL' && child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
    } catch {
      // Child already exited
    }
  }

  private sendToWorker(slot: WorkerSlot, msg: MainToWorkerMessage): boolean {
    if (slot.exited || !slot.child.connected) {
      return false;
    }
    try {
      slot.child.send(msg);
      return true;
    } catch {
      return false;
    }
  }

  // ---------------------------------------------------------------------------
  // Auth Helpers
  // ---------------------------------------------------------------------------

  private async acquireSlotForAuth(
    descriptor: SourceDescriptor,
  ): Promise<WorkerSlot> {
    const sourceId = descriptor.id;

    while (true) {
      if (this.shuttingDown) {
        throw new Error('采集池正在关闭');
      }

      const existing = this.slots.get(sourceId);
      if (existing) {
        if (existing.state === 'stopping') {
          await existing.exitPromise;
          continue;
        }
        return existing;
      }

      if (descriptor.processModel === 'dedicated') {
        return this.spawnSlot(sourceId, 'dedicated');
      }

      // Ordinary source requesting auth: obey ordinaryMaxSlots!
      if (this.countOrdinarySlots() < this.ordinaryMaxSlots) {
        return this.spawnSlot(sourceId, 'ordinary');
      }

      // Pool full: register auth waiter and trigger LRU idle eviction
      return await new Promise<WorkerSlot>((resolve, reject) => {
        const waiter: OrdinaryAuthWaiter = {
          sourceId,
          resolve,
          reject,
          timer: setTimeout(() => {
            const idx = this.ordinaryAuthWaiters.indexOf(waiter);
            if (idx !== -1) {
              this.ordinaryAuthWaiters.splice(idx, 1);
            }
            reject(
              new Error(`等待普通采集池空位以进行 ${sourceId} 授权超时`),
            );
          }, this.startupTimeoutMs),
        };
        waiter.timer.unref();
        this.ordinaryAuthWaiters.push(waiter);
        this.scheduleDispatch();
      });
    }
  }

  private sendAuthRpc(
    slot: WorkerSlot,
    sessionId: string,
    msg: Extract<
      MainToWorkerMessage,
      { type: 'auth_start' | 'auth_submit' | 'auth_cancel' }
    >,
    timeoutMs: number,
  ): Promise<AuthStep> {
    const opId = `${sessionId}:${msg.type}:${++this.authOpCounter}`;
    return new Promise<AuthStep>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingAuthOps.delete(opId);
        if (msg.type === 'auth_start' || msg.type === 'auth_submit') {
          if (msg.type === 'auth_submit') {
            this.clearAuthSession(sessionId, 'expired');
          }
          this.sendToWorker(slot, {
            type: 'auth_cancel',
            session_id: sessionId,
            account_ref: msg.account_ref,
          });
        }
        reject(new Error('等待采集进程授权响应超时'));
      }, timeoutMs);
      timer.unref();

      this.pendingAuthOps.set(opId, {
        opId,
        kind: msg.type,
        sessionId,
        sourceId: slot.sourceId,
        resolve,
        reject,
        timer,
      });

      const sent = this.sendToWorker(slot, msg);
      if (!sent) {
        clearTimeout(timer);
        this.pendingAuthOps.delete(opId);
        reject(new Error('采集进程 IPC 已断开'));
      }
    });
  }

  private findPendingAuthOp(
    sourceId: string,
    sessionId: string,
    prefer: 'cancel' | 'non_cancel',
  ): PendingAuthOp | undefined {
    let fallback: PendingAuthOp | undefined;
    for (const op of this.pendingAuthOps.values()) {
      if (op.sourceId !== sourceId || op.sessionId !== sessionId) {
        continue;
      }
      if (!fallback) {
        fallback = op;
      }
      if (prefer === 'cancel' && op.kind === 'auth_cancel') {
        return op;
      }
      if (prefer === 'non_cancel' && op.kind !== 'auth_cancel') {
        return op;
      }
    }
    return fallback;
  }

  private computeClampedAuthExpiresAt(
    workerExpiresAt: number | undefined,
    ceiling: number,
  ): number {
    if (workerExpiresAt !== undefined && Number.isFinite(workerExpiresAt)) {
      return Math.min(workerExpiresAt, ceiling);
    }
    return ceiling;
  }

  private armAuthSessionTimer(
    sessionId: string,
    expiresAt: number,
  ): NodeJS.Timeout {
    const delayMs = Math.max(10, expiresAt - Date.now());
    const timer = setTimeout(() => {
      this.handleAuthSessionTimeout(sessionId);
    }, delayMs);
    timer.unref();
    return timer;
  }

  private handleAuthSessionTimeout(sessionId: string): void {
    const session = this.authSessions.get(sessionId);
    if (!session) {
      return;
    }
    session.closedReason = 'expired';
    clearTimeout(session.timer);
    this.authSessions.delete(sessionId);

    const slot = this.slots.get(session.sourceId);
    if (slot && !slot.exited && slot.state !== 'stopping') {
      // Best-effort notify worker to drop pending auth state, then release slot occupancy!
      this.sendToWorker(slot, {
        type: 'auth_cancel',
        session_id: sessionId,
        account_ref: session.accountRef,
      });
      this.onSlotBecamePotentiallyIdle(slot);
    }
  }

  private syncAccountStatusFromAuthStep(
    sourceId: string,
    step: AuthStep,
  ): void {
    if (!isAccountSyncStatus(step.status)) {
      return;
    }
    if (step.status === 'auth_required') {
      const existing = this.repo.getAccountState(sourceId, step.account_ref);
      if (existing?.auth_status === 'ready') {
        return;
      }
    }
    this.repo.upsertAccountAuthStatus(
      sourceId,
      step.account_ref,
      step.status,
    );
  }

  private clearAuthSession(
    sessionId: string,
    closedReason?: 'cancelled' | 'expired',
  ): void {
    const session = this.authSessions.get(sessionId);
    if (session) {
      if (closedReason) {
        session.closedReason = closedReason;
      }
      clearTimeout(session.timer);
      this.authSessions.delete(sessionId);
    }
  }

  private findAuthSessionByAccount(
    sourceId: string,
    accountRef: string,
  ): AuthSessionState | undefined {
    for (const session of this.authSessions.values()) {
      if (
        session.sourceId === sourceId &&
        session.accountRef === accountRef
      ) {
        return session;
      }
    }
    return undefined;
  }

  private hasActiveAuthSessionForSource(sourceId: string): boolean {
    for (const session of this.authSessions.values()) {
      if (session.sourceId === sourceId) {
        return true;
      }
    }
    return false;
  }

  private isAuthOccupied(sourceId: string): boolean {
    return (
      this.hasActiveAuthSessionForSource(sourceId) ||
      (this.inFlightAuthCounts.get(sourceId) ?? 0) > 0
    );
  }

  private incrementInFlightAuth(sourceId: string): void {
    this.inFlightAuthCounts.set(
      sourceId,
      (this.inFlightAuthCounts.get(sourceId) ?? 0) + 1,
    );
  }

  private decrementInFlightAuth(sourceId: string): void {
    const next = (this.inFlightAuthCounts.get(sourceId) ?? 0) - 1;
    if (next <= 0) {
      this.inFlightAuthCounts.delete(sourceId);
    } else {
      this.inFlightAuthCounts.set(sourceId, next);
    }
  }

  // ---------------------------------------------------------------------------
  // Small Internal Helpers
  // ---------------------------------------------------------------------------

  private isSlotAlive(slot: WorkerSlot): boolean {
    return !slot.exited && slot.state !== 'stopping';
  }

  private findDescriptor(sourceId: string): SourceDescriptor | undefined {
    return this.getDescriptors().find((d) => d.id === sourceId);
  }

  private findSlotByRefreshId(refreshId: number): WorkerSlot | undefined {
    for (const slot of this.slots.values()) {
      if (slot.activeRefresh && slot.activeRefresh.refreshId === refreshId) {
        return slot;
      }
    }
    return undefined;
  }

  private hasActiveRefreshId(refreshId: number): boolean {
    for (const slot of this.slots.values()) {
      if (
        slot.activeRefresh &&
        slot.activeRefresh.refreshId === refreshId &&
        !slot.activeRefresh.settled
      ) {
        return true;
      }
    }
    return false;
  }

  private countOrdinarySlots(): number {
    let count = 0;
    for (const slot of this.slots.values()) {
      if (slot.processModel === 'ordinary') {
        count += 1;
      }
    }
    return count;
  }

  private countStoppingOrdinarySlots(): number {
    let count = 0;
    for (const slot of this.slots.values()) {
      if (slot.processModel === 'ordinary' && slot.state === 'stopping') {
        count += 1;
      }
    }
    return count;
  }

  private hasOtherOrdinaryWaiter(excludeSourceId: string): boolean {
    for (const sourceId of this.ordinaryWaitOrder) {
      if (
        sourceId !== excludeSourceId &&
        (this.sourceQueues.get(sourceId)?.length ?? 0) > 0
      ) {
        return true;
      }
    }
    for (const waiter of this.ordinaryAuthWaiters) {
      if (waiter.sourceId !== excludeSourceId) {
        return true;
      }
    }
    return false;
  }

  private appendOrdinaryWaitOrder(sourceId: string): void {
    if (!this.ordinaryWaitOrder.includes(sourceId)) {
      this.ordinaryWaitOrder.push(sourceId);
    }
  }

  private removeFromOrdinaryWaitOrder(sourceId: string): void {
    const idx = this.ordinaryWaitOrder.indexOf(sourceId);
    if (idx !== -1) {
      this.ordinaryWaitOrder.splice(idx, 1);
    }
  }

  private pruneEmptyOrdinaryWaitOrder(): void {
    for (let i = this.ordinaryWaitOrder.length - 1; i >= 0; i -= 1) {
      const sourceId = this.ordinaryWaitOrder[i];
      if ((this.sourceQueues.get(sourceId)?.length ?? 0) === 0) {
        this.ordinaryWaitOrder.splice(i, 1);
      }
    }
  }

  private armIdleTimer(slot: WorkerSlot): void {
    this.clearIdleTimer(slot);
    if (slot.processModel !== 'ordinary' || slot.exited || this.shuttingDown) {
      return;
    }
    slot.idleTimer = setTimeout(() => {
      slot.idleTimer = null;
      if (
        !this.shuttingDown &&
        !slot.exited &&
        slot.state === 'idle' &&
        slot.activeRefresh === null &&
        !this.isAuthOccupied(slot.sourceId) &&
        (this.sourceQueues.get(slot.sourceId)?.length ?? 0) === 0
      ) {
        void this.stopSlot(slot, 'idle_ttl');
      }
    }, this.ordinaryIdleTtlMs);
    slot.idleTimer.unref();
  }

  private clearIdleTimer(slot: WorkerSlot): void {
    if (slot.idleTimer) {
      clearTimeout(slot.idleTimer);
      slot.idleTimer = null;
    }
  }

  private clearActiveRefreshTimer(active: ActiveRefreshBinding): void {
    if (active.timer) {
      clearTimeout(active.timer);
      active.timer = null;
    }
  }

  private notifyRefreshWaiters(refreshId: number): void {
    const set = this.refreshWaiters.get(refreshId);
    if (!set) {
      return;
    }
    this.refreshWaiters.delete(refreshId);
    for (const resolve of set) {
      resolve();
    }
  }

  private isWorkIdle(): boolean {
    if (this.sourceQueues.size > 0) {
      return false;
    }
    for (const slot of this.slots.values()) {
      if (slot.activeRefresh !== null) {
        return false;
      }
    }
    return true;
  }

  private checkIdleWaiters(): void {
    if (this.idleWaiters.size === 0) {
      return;
    }
    if (this.isWorkIdle()) {
      const waiters = Array.from(this.idleWaiters);
      this.idleWaiters.clear();
      for (const resolve of waiters) {
        resolve();
      }
    }
  }

  private resolveAllWaiters(): void {
    for (const set of this.refreshWaiters.values()) {
      for (const resolve of set) {
        resolve();
      }
    }
    this.refreshWaiters.clear();

    const waiters = Array.from(this.idleWaiters);
    this.idleWaiters.clear();
    for (const resolve of waiters) {
      resolve();
    }
  }

  private toSlotView(slot: WorkerSlot): WorkerSlotView {
    const now = Date.now();
    let activeAuthSessionId: string | null = null;
    for (const session of this.authSessions.values()) {
      if (session.sourceId === slot.sourceId && now < session.expiresAt) {
        activeAuthSessionId = session.sessionId;
        break;
      }
    }

    return {
      source_id: slot.sourceId,
      process_model: slot.processModel,
      pid: slot.pid,
      state: slot.state,
      started_at: slot.startedAt,
      last_active_at: slot.lastActiveAt,
      active_refresh_id:
        slot.activeRefresh && !slot.activeRefresh.invalidated
          ? slot.activeRefresh.refreshId
          : null,
      active_query_id:
        slot.activeRefresh && !slot.activeRefresh.invalidated
          ? slot.activeRefresh.queryId
          : null,
      active_auth_session_id: activeAuthSessionId,
    };
  }

  private toActiveRefreshView(
    active: ActiveRefreshBinding,
  ): ActiveRefreshRuntimeView {
    return {
      refresh_id: active.refreshId,
      query_id: active.queryId,
      subscription_id: active.subscriptionId,
      source_id: active.sourceId,
      account_ref: active.accountRef,
      started_at: active.startedAt,
      batches: active.batches,
      scanned: active.scanned,
    };
  }
}
