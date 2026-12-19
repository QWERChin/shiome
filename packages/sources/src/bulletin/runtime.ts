import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  validateQueryParams,
  type AuthStep,
  type EntryItem,
  type RefreshInput,
  type RefreshResult,
  type SourceAuthCancelInput,
  type SourceAuthStartInput,
  type SourceAuthSubmitInput,
  type SourceContextBase,
  type SourceRefreshContext,
  type SourceRuntime,
} from '@shiome/shared';
import { BULLETIN_SOURCE_DESCRIPTOR } from '../index.js';
import {
  hasScenarioScript,
  readScenarioScript,
  runScenarioRefresh,
  selectAndAdvanceScenarioStep,
  type ScenarioAuthBehavior,
} from '../scenario.js';
import {
  hangUntilAborted,
  sanitizePathSegment,
  sleepWithSignal,
  throwIfAborted,
  writeFileAtomicSync,
} from '../utils.js';
import { getBulletinChannelDataset, readDemoWorld } from '../world.js';

const DEFAULT_AUTH_TTL_MS = 5 * 60 * 1000;
const DEFAULT_ACCEPT_CODE = '246810';
const DEFAULT_CONFIRM_TRIGGER_CODE = '000000';
const DEFAULT_CONFIRM_CODE = 'confirm';

const BulletinSessionFileSchema = z.object({
  account_ref: z.string().min(1),
  status: z.enum(['ready', 'auth_required', 'confirmation_required']),
  token: z.string().min(1).optional(),
  authorized_at: z.number().int().nonnegative().optional(),
  updated_at: z.number().int().nonnegative(),
  reason: z.string().optional(),
});
export type BulletinSessionFile = z.infer<typeof BulletinSessionFileSchema>;

export interface AccountConnection {
  readonly accountRef: string;
  readonly connectionId: string;
  readonly connectedAt: number;
  readonly token: string;
  activeRefreshes: number;
  reuseCount: number;
}

interface PendingAuthSession {
  sessionId: string;
  accountRef: string;
  stage: 'code' | 'confirmation';
  createdAt: number;
  expiresAt: number;
}

export function getBulletinSessionPath(
  stateDir: string,
  accountRef: string,
  sourceId = 'bulletin',
): string {
  return path.join(
    stateDir,
    'sessions',
    sanitizePathSegment(sourceId),
    `${sanitizePathSegment(accountRef)}.json`,
  );
}

export function readAccountSessionFile(
  stateDir: string,
  accountRef: string,
  sourceId = 'bulletin',
): BulletinSessionFile | null {
  const filePath = getBulletinSessionPath(stateDir, accountRef, sourceId);
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = BulletinSessionFileSchema.safeParse(JSON.parse(raw));
    if (parsed.success) {
      return parsed.data;
    }
  } catch {
    // Missing or unreadable session file
  }
  return null;
}

export function writeAccountSessionFile(
  stateDir: string,
  session: BulletinSessionFile,
  sourceId = 'bulletin',
): string {
  const filePath = getBulletinSessionPath(
    stateDir,
    session.account_ref,
    sourceId,
  );
  writeFileAtomicSync(filePath, `${JSON.stringify(session, null, 2)}\n`);
  return filePath;
}

function parseBulletinCheckpoint(
  checkpoint: Record<string, unknown> | null,
): { ok: true; afterId: number | null } | { ok: false; message: string } {
  if (checkpoint === null) {
    return { ok: true, afterId: null };
  }
  const rawAfterId = checkpoint.after_id;
  if (typeof rawAfterId !== 'string' || !/^\d+$/.test(rawAfterId)) {
    return {
      ok: false,
      message: '汐信简报无法识别旧进度格式（缺少有效的数字字符串 after_id）',
    };
  }
  const parsed = Number(rawAfterId);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    return {
      ok: false,
      message: '汐信简报进度 after_id 超出有效范围',
    };
  }
  return { ok: true, afterId: parsed };
}

export interface BulletinRuntimeOptions {
  sourceId?: string;
  worldPath?: string;
  scenarioDir?: string;
}

export class BulletinSourceRuntime implements SourceRuntime {
  public readonly id: string;
  protected readonly worldPath?: string;
  protected readonly scenarioDir?: string;
  protected readonly connections = new Map<string, AccountConnection>();
  protected readonly pendingAuth = new Map<string, PendingAuthSession>();

  public constructor(options: BulletinRuntimeOptions = {}) {
    this.id = options.sourceId ?? 'bulletin';
    this.worldPath = options.worldPath;
    this.scenarioDir = options.scenarioDir;
  }

  public getConnection(accountRef: string): AccountConnection | undefined {
    return this.connections.get(accountRef);
  }

  protected getAuthBehavior(stateDir: string): ScenarioAuthBehavior | undefined {
    const loaded = readScenarioScript(stateDir, this.id, this.scenarioDir);
    return loaded?.script.auth_behavior;
  }

  protected ensureAccountConnection(
    stateDir: string,
    accountRef: string,
    ctx: SourceContextBase,
  ):
    | { ok: true; connection: AccountConnection }
    | { ok: false; error: RefreshResult } {
    const session = readAccountSessionFile(stateDir, accountRef, this.id);
    if (!session || session.status !== 'ready' || !session.token) {
      if (session?.status === 'confirmation_required') {
        ctx.reportAccountStatus(
          accountRef,
          'confirmation_required',
          session.reason ?? '账号需要完成二次确认',
        );
        return {
          ok: false,
          error: {
            type: 'error',
            code: 'confirmation_required',
            scope: 'account',
            message: '汐信简报账号需要二次确认，请前往“来源与账号”完成确认',
          },
        };
      }

      ctx.reportAccountStatus(
        accountRef,
        'auth_required',
        session?.reason ?? '账号尚未授权或会话已失效',
      );
      return {
        ok: false,
        error: {
          type: 'error',
          code: 'auth_required',
          scope: 'account',
          message: '汐信简报账号尚未授权或会话已失效，请前往“来源与账号”完成授权',
        },
      };
    }

    const existing = this.connections.get(accountRef);
    if (existing && existing.token === session.token) {
      existing.reuseCount += 1;
      return { ok: true, connection: existing };
    }

    const created: AccountConnection = {
      accountRef,
      connectionId: `${this.id}:${sanitizePathSegment(accountRef)}:${crypto.randomBytes(4).toString('hex')}`,
      connectedAt: Date.now(),
      token: session.token,
      activeRefreshes: 0,
      reuseCount: 0,
    };
    this.connections.set(accountRef, created);
    return { ok: true, connection: created };
  }

  public async authStart(
    input: SourceAuthStartInput,
    ctx: SourceContextBase,
  ): Promise<AuthStep> {
    const behavior = this.getAuthBehavior(ctx.stateDir);
    if (behavior?.hang) {
      await hangUntilAborted(undefined, true);
    }
    if (behavior?.delay_ms && behavior.delay_ms > 0) {
      await sleepWithSignal(behavior.delay_ms);
    }
    if (behavior?.fail_with_error) {
      return {
        session_id: input.session_id,
        source_id: this.id,
        account_ref: input.account_ref,
        status: 'failed',
        error: behavior.fail_with_error,
      };
    }

    const now = Date.now();
    const ttlMs = behavior?.expires_in_ms ?? DEFAULT_AUTH_TTL_MS;
    const expiresAt = now + ttlMs;

    this.pendingAuth.set(input.session_id, {
      sessionId: input.session_id,
      accountRef: input.account_ref,
      stage: 'code',
      createdAt: now,
      expiresAt,
    });

    const acceptCode = behavior?.accept_code ?? DEFAULT_ACCEPT_CODE;
    const confirmTrigger =
      behavior?.require_confirmation_code ?? DEFAULT_CONFIRM_TRIGGER_CODE;

    return {
      session_id: input.session_id,
      source_id: this.id,
      account_ref: input.account_ref,
      status: 'pending_input',
      prompt: `请输入账号「${input.account_ref}」的汐信简报验证码以建立独立会话。`,
      input_label: '登录验证码',
      input_placeholder: `输入 ${acceptCode} 完成授权`,
      hint: `虚构演示验证码：${acceptCode}（输入 ${confirmTrigger} 模拟需二次确认，输入其他内容触发错误重试）`,
      expires_at: expiresAt,
    };
  }

  public async authSubmit(
    input: SourceAuthSubmitInput,
    ctx: SourceContextBase,
  ): Promise<AuthStep> {
    const behavior = this.getAuthBehavior(ctx.stateDir);
    if (behavior?.hang) {
      await hangUntilAborted(undefined, true);
    }
    if (behavior?.delay_ms && behavior.delay_ms > 0) {
      await sleepWithSignal(behavior.delay_ms);
    }

    const pending = this.pendingAuth.get(input.session_id);
    if (!pending || pending.accountRef !== input.account_ref) {
      return {
        session_id: input.session_id,
        source_id: this.id,
        account_ref: input.account_ref,
        status: 'expired',
        error: '授权会话不存在或已结束，请重新发起授权',
      };
    }

    const now = Date.now();
    if (now > pending.expiresAt) {
      this.pendingAuth.delete(input.session_id);
      return {
        session_id: input.session_id,
        source_id: this.id,
        account_ref: input.account_ref,
        status: 'expired',
        error: '授权会话已超时，请重新发起授权',
      };
    }

    const submitted = input.input.trim();
    const acceptCode = behavior?.accept_code ?? DEFAULT_ACCEPT_CODE;
    const confirmTrigger =
      behavior?.require_confirmation_code ?? DEFAULT_CONFIRM_TRIGGER_CODE;
    const confirmCode = behavior?.confirmation_code ?? DEFAULT_CONFIRM_CODE;

    if (pending.stage === 'code') {
      if (submitted === acceptCode || submitted === 'demo-ok') {
        return this.completeAccountAuth(input, ctx, now, '汐信简报账号已完成授权，可以开始刷新订阅频道。');
      }

      if (submitted === confirmTrigger) {
        pending.stage = 'confirmation';
        writeAccountSessionFile(
          ctx.stateDir,
          {
            account_ref: input.account_ref,
            status: 'confirmation_required',
            updated_at: now,
            reason: '等待二次确认',
          },
          this.id,
        );
        ctx.reportAccountStatus(
          input.account_ref,
          'confirmation_required',
          '需要输入二次确认口令',
        );
        return {
          session_id: input.session_id,
          source_id: this.id,
          account_ref: input.account_ref,
          status: 'confirmation_required',
          prompt: `账号「${input.account_ref}」需要二次确认，请输入确认口令完成登录。`,
          input_label: '二次确认口令',
          input_placeholder: `输入 ${confirmCode} 完成确认`,
          hint: `虚构演示口令：输入 ${confirmCode} 即可完成确认`,
          expires_at: pending.expiresAt,
        };
      }

      return {
        session_id: input.session_id,
        source_id: this.id,
        account_ref: input.account_ref,
        status: 'pending_input',
        prompt: `请输入账号「${input.account_ref}」的汐信简报验证码以建立独立会话。`,
        input_label: '登录验证码',
        input_placeholder: `输入 ${acceptCode} 完成授权`,
        hint: `虚构演示验证码：${acceptCode}（输入 ${confirmTrigger} 模拟需二次确认，输入其他内容触发错误重试）`,
        error: `验证码不正确，请重新输入（演示验证码为 ${acceptCode}）`,
        expires_at: pending.expiresAt,
      };
    }

    // Confirmation stage
    if (submitted.toLowerCase() === confirmCode.toLowerCase()) {
      return this.completeAccountAuth(
        input,
        ctx,
        now,
        '二次确认已通过，汐信简报账号已就绪。',
      );
    }

    return {
      session_id: input.session_id,
      source_id: this.id,
      account_ref: input.account_ref,
      status: 'confirmation_required',
      prompt: `账号「${input.account_ref}」需要二次确认，请输入确认口令完成登录。`,
      input_label: '二次确认口令',
      input_placeholder: `输入 ${confirmCode} 完成确认`,
      hint: `虚构演示口令：输入 ${confirmCode} 即可完成确认`,
      error: `二次确认口令不正确，请输入 ${confirmCode}`,
      expires_at: pending.expiresAt,
    };
  }

  public async authCancel(
    input: SourceAuthCancelInput,
    _ctx: SourceContextBase,
  ): Promise<AuthStep> {
    this.pendingAuth.delete(input.session_id);
    return {
      session_id: input.session_id,
      source_id: this.id,
      account_ref: input.account_ref,
      status: 'cancelled',
      prompt: '已取消本次授权操作。',
    };
  }

  public async closeAccount(accountRef: string): Promise<void> {
    this.connections.delete(accountRef);
  }

  public async shutdown(): Promise<void> {
    this.connections.clear();
    this.pendingAuth.clear();
  }

  private completeAccountAuth(
    input: SourceAuthSubmitInput,
    ctx: SourceContextBase,
    now: number,
    prompt: string,
  ): AuthStep {
    const token = `blt_${crypto.randomBytes(12).toString('hex')}`;
    writeAccountSessionFile(
      ctx.stateDir,
      {
        account_ref: input.account_ref,
        status: 'ready',
        token,
        authorized_at: now,
        updated_at: now,
      },
      this.id,
    );

    const connection: AccountConnection = {
      accountRef: input.account_ref,
      connectionId: `${this.id}:${sanitizePathSegment(input.account_ref)}:${crypto.randomBytes(4).toString('hex')}`,
      connectedAt: now,
      token,
      activeRefreshes: 0,
      reuseCount: 0,
    };
    this.connections.set(input.account_ref, connection);
    this.pendingAuth.delete(input.session_id);
    ctx.reportAccountStatus(input.account_ref, 'ready');

    return {
      session_id: input.session_id,
      source_id: this.id,
      account_ref: input.account_ref,
      status: 'ready',
      prompt,
    };
  }

  public async refresh(
    input: RefreshInput,
    ctx: SourceRefreshContext,
  ): Promise<RefreshResult> {
    throwIfAborted(ctx.signal);

    // Check optional test scenario script first
    if (hasScenarioScript(ctx.stateDir, this.id, this.scenarioDir)) {
      const selected = selectAndAdvanceScenarioStep(
        ctx.stateDir,
        this.id,
        input,
        this.scenarioDir,
      );
      if (selected) {
        let connection: AccountConnection | null = null;
        if (selected.step.require_auth !== false) {
          if (!input.account_ref) {
            return {
              type: 'error',
              code: 'invalid_query',
              scope: 'query',
              message: '汐信简报查询必须指定账号引用',
            };
          }
          const connResult = this.ensureAccountConnection(
            ctx.stateDir,
            input.account_ref,
            ctx,
          );
          if (!connResult.ok) {
            return connResult.error;
          }
          connection = connResult.connection;
          connection.activeRefreshes += 1;
        }

        try {
          const scenarioResult = await runScenarioRefresh(this.id, input, ctx, {
            scenarioDir: this.scenarioDir,
            connectionId: connection?.connectionId ?? null,
            preselectedStep: selected,
          });
          if (scenarioResult !== null) {
            return scenarioResult;
          }
        } finally {
          // NEVER close the shared account connection when a single refresh ends or cancels!
          if (connection) {
            connection.activeRefreshes = Math.max(
              0,
              connection.activeRefreshes - 1,
            );
          }
        }
      }
    }

    const queryDesc = BULLETIN_SOURCE_DESCRIPTOR.queries.find(
      (q) => q.kind === input.kind,
    );
    if (!queryDesc) {
      return {
        type: 'error',
        code: 'invalid_query',
        scope: 'query',
        message: `汐信简报不支持查询类型：${input.kind}`,
      };
    }

    if (!input.account_ref) {
      return {
        type: 'error',
        code: 'invalid_query',
        scope: 'query',
        message: '汐信简报查询必须指定账号引用',
      };
    }

    const validation = validateQueryParams(queryDesc, input.params);
    if (!validation.ok) {
      const detail = Object.values(validation.errors).join('；');
      return {
        type: 'error',
        code: 'invalid_query',
        scope: 'query',
        message: `汐信简报查询条件无效：${detail}`,
      };
    }

    const checkpointCheck = parseBulletinCheckpoint(input.checkpoint);
    if (!checkpointCheck.ok) {
      return {
        type: 'error',
        code: 'invalid_checkpoint',
        scope: 'query',
        message: checkpointCheck.message,
      };
    }

    const connResult = this.ensureAccountConnection(
      ctx.stateDir,
      input.account_ref,
      ctx,
    );
    if (!connResult.ok) {
      return connResult.error;
    }

    const connection = connResult.connection;
    connection.activeRefreshes += 1;

    try {
      const channel = String(validation.value.channel);
      const includeTextOnly = Boolean(validation.value.include_text_only);
      const maxPages = Number(validation.value.max_pages ?? 3);
      const world = readDemoWorld(ctx.stateDir, this.worldPath);
      const dataset = getBulletinChannelDataset(channel, world.stage);
      const oldAfterId = checkpointCheck.afterId;

      if (dataset.pages.length === 0) {
        throwIfAborted(ctx.signal);
        await ctx.emitPage({
          number: 1,
          scanned: 0,
          items: [],
        });
        return {
          type: 'done',
          coverage: input.mode === 'baseline' ? 'end' : 'checkpoint',
          checkpoint: input.checkpoint,
        };
      }

      let totalScanned = 0;
      let maxScannedMsgId: number | null = null;
      let reachedCheckpoint = false;
      let reachedEnd = false;
      let lastPageCursorKey: string | null = null;

      const limit = Math.min(maxPages, dataset.pages.length);

      for (let pageIdx = 0; pageIdx < limit; pageIdx += 1) {
        throwIfAborted(ctx.signal);

        const records = dataset.pages[pageIdx] ?? [];
        const pageCursorKey = records.map((r) => r.numericId).join(',');
        if (
          records.length > 0 &&
          lastPageCursorKey !== null &&
          pageCursorKey === lastPageCursorKey
        ) {
          return {
            type: 'error',
            code: 'parse_failed',
            scope: 'query',
            message: '汐信简报分页游标未前进，无法确认检查范围完整',
          };
        }
        lastPageCursorKey = pageCursorKey;

        const items: EntryItem[] = [];
        let pageMinId: number | null = null;

        for (const record of records) {
          totalScanned += 1;
          if (maxScannedMsgId === null || record.numericId > maxScannedMsgId) {
            maxScannedMsgId = record.numericId;
          }
          if (pageMinId === null || record.numericId < pageMinId) {
            pageMinId = record.numericId;
          }
          if (!record.textOnly || includeTextOnly) {
            items.push(record.entry);
          }
        }

        await ctx.emitPage({
          number: pageIdx + 1,
          scanned: records.length,
          items,
        });

        // Stage 3 deterministic simulation: after batch 1 is committed & acked,
        // page 2 fails with auth_required and invalidates the session file so the user
        // sees committed partial progress, unchanged checkpoint, and a re-auth prompt.
        if (dataset.failPage2WithAuth && pageIdx === 0) {
          const reason = '汐信简报会话在第 2 页失效（演练阶段 3）';
          writeAccountSessionFile(
            ctx.stateDir,
            {
              account_ref: input.account_ref,
              status: 'auth_required',
              updated_at: Date.now(),
              reason,
            },
            this.id,
          );
          ctx.reportAccountStatus(input.account_ref, 'auth_required', reason);
          return {
            type: 'error',
            code: 'auth_required',
            scope: 'account',
            message:
              '汐信简报会话在第 2 页失效（演练阶段 3），已提交第 1 批但未推进进度；请重新授权并切换至阶段 4 恢复刷新',
          };
        }

        const isLastDatasetPage = pageIdx === dataset.pages.length - 1;
        if (isLastDatasetPage) {
          reachedEnd = true;
        }

        // Always re-read recent page to catch edits, then stop once we reach <= oldAfterId
        // (unless Stage 4 explicitly continues past overlapped page 1 to collect page 2's newer item).
        if (
          oldAfterId !== null &&
          pageMinId !== null &&
          pageMinId <= oldAfterId &&
          !(dataset.forceContinuePastPage1 && pageIdx === 0)
        ) {
          reachedCheckpoint = true;
          break;
        }
      }

      // Guard: incremental refresh that exhausted max_pages without reaching oldAfterId or end
      // must NOT claim 'window' and skip a gap!
      if (
        input.mode === 'incremental' &&
        oldAfterId !== null &&
        !reachedCheckpoint &&
        !reachedEnd
      ) {
        return {
          type: 'error',
          code: 'limited',
          scope: 'query',
          message:
            '已达到单轮最多回溯页数但尚未追到上次进度，已保留已提交批次且未推进进度点',
        };
      }

      let nextCheckpoint = input.checkpoint;
      if (totalScanned > 0 && maxScannedMsgId !== null) {
        const nextAfterId =
          oldAfterId === null
            ? maxScannedMsgId
            : Math.max(oldAfterId, maxScannedMsgId);
        nextCheckpoint = { after_id: String(nextAfterId) };
      }

      const coverage = reachedCheckpoint
        ? 'checkpoint'
        : reachedEnd
          ? 'end'
          : 'window';

      return {
        type: 'done',
        coverage,
        checkpoint: nextCheckpoint,
      };
    } finally {
      // Cancelling or finishing a single refresh NEVER closes the shared account connection!
      connection.activeRefreshes = Math.max(0, connection.activeRefreshes - 1);
    }
  }
}
