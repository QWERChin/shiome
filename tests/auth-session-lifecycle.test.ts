import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  ApiErrorResponse,
  AuthResponse,
  AuthStep,
  SourceDescriptor,
} from '../packages/shared/src/index.js';
import { createFastifyServer } from '../packages/server/src/api/server.js';
import {
  DomainNotFoundError,
  ShiomeDatabase,
  ShiomeRepository,
} from '../packages/server/src/db/index.js';
import {
  SourceProcessPool,
  type SourceProcessPoolOptions,
} from '../packages/server/src/pool/index.js';
import { RefreshScheduler } from '../packages/server/src/scheduler/index.js';
import {
  ApiClientError,
  isAuthPrivateNetworkOnlyError,
  isAuthSessionNotFoundError,
  toFriendlyErrorMessage,
} from '../packages/web/src/api/client.js';

const ORDINARY_AUTH_DESCRIPTOR: SourceDescriptor = {
  id: 'ordinary-auth',
  name: '普通池授权测试源',
  description: '用于回归验证普通池多步授权生命周期与槽位释放',
  access: 'account',
  processModel: 'ordinary',
  category: 'fictional',
  is_fictional: true,
  queries: [
    {
      kind: 'feed',
      label: '订阅流',
      fields: [{ key: 'tag', label: '标签', type: 'text', required: true }],
    },
  ],
};

const ORDINARY_OTHER_DESCRIPTOR: SourceDescriptor = {
  id: 'ordinary-other',
  name: '普通池竞争测试源',
  description: '用于验证普通池满载时槽位释放与立即调度',
  access: 'public',
  processModel: 'ordinary',
  category: 'fictional',
  is_fictional: true,
  queries: [
    {
      kind: 'feed',
      label: '订阅流',
      fields: [{ key: 'tag', label: '标签', type: 'text', required: true }],
    },
  ],
};

const DEDICATED_AUTH_DESCRIPTOR: SourceDescriptor = {
  id: 'dedicated-auth',
  name: '专用进程授权测试源',
  description: '用于回归验证专用进程 auth_required 立即释放',
  access: 'account',
  processModel: 'dedicated',
  category: 'fictional',
  is_fictional: true,
  queries: [
    {
      kind: 'channel',
      label: '频道',
      fields: [{ key: 'channel', label: '频道', type: 'text', required: true }],
    },
  ],
};

const TEST_DESCRIPTORS: readonly SourceDescriptor[] = [
  ORDINARY_AUTH_DESCRIPTOR,
  ORDINARY_OTHER_DESCRIPTOR,
  DEDICATED_AUTH_DESCRIPTOR,
];

/**
 * Self-contained mock worker script that speaks the exact Main<->Worker IPC
 * protocol without touching any external network or built-in source modules.
 */
const MOCK_AUTH_WORKER_SOURCE = `
process.on('disconnect', () => {
  process.exit(0);
});

let sourceId = 'unknown';
let shuttingDown = false;
const sessions = new Map();

function send(msg, cb) {
  if (!process.connected || typeof process.send !== 'function') {
    if (cb) cb();
    return;
  }
  try {
    if (cb) {
      process.send(msg, undefined, undefined, cb);
    } else {
      process.send(msg);
    }
  } catch {
    if (cb) cb();
  }
}

process.on('message', (msg) => {
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'init') {
    sourceId = msg.source_id;
    send({ type: 'ready', source_id: sourceId, pid: process.pid });
    return;
  }

  if (msg.type === 'shutdown') {
    if (shuttingDown) return;
    shuttingDown = true;
    send({ type: 'shutdown_ack', source_id: sourceId }, () => {
      process.exit(0);
    });
    return;
  }

  if (msg.type === 'refresh_start') {
    const refreshId = msg.refresh_id;
    send({
      type: 'page',
      refresh_id: refreshId,
      batch: {
        type: 'page',
        number: 1,
        scanned: 1,
        items: [
          {
            id: sourceId + ':item-1',
            refs: [{ id: 'main', title: sourceId + ' 回归作品' }],
          },
        ],
      },
    });
    return;
  }

  if (msg.type === 'page_ack') {
    if (msg.ok) {
      send({
        type: 'done',
        refresh_id: msg.refresh_id,
        coverage: 'end',
        checkpoint: null,
      });
    }
    return;
  }

  if (msg.type === 'auth_start') {
    const now = Date.now();
    const mode = msg.input || 'long-ttl';
    const workerExpiresAt =
      mode === 'fixed-short-ttl' ? now + 360 : now + 60_000;

    if (mode === 'immediate-auth-required') {
      send({
        type: 'account_status',
        source_id: sourceId,
        account_ref: msg.account_ref,
        auth_status: 'auth_required',
        reason: '凭据失效',
      });
      send({
        type: 'auth_update',
        step: {
          session_id: msg.session_id,
          source_id: sourceId,
          account_ref: msg.account_ref,
          status: 'auth_required',
          error: 'Sad Panda / 401',
        },
      });
      return;
    }

    sessions.set(msg.session_id, {
      accountRef: msg.account_ref,
      stepIndex: 1,
      workerExpiresAt,
      mode,
    });

    send({
      type: 'auth_update',
      step: {
        session_id: msg.session_id,
        source_id: sourceId,
        account_ref: msg.account_ref,
        status: 'pending_input',
        step_id: 'step_1',
        prompt: '请输入第 1 步凭据',
        expires_at: workerExpiresAt,
      },
    });
    return;
  }

  if (msg.type === 'auth_submit') {
    const session = sessions.get(msg.session_id);
    if (!session) {
      send({
        type: 'auth_update',
        step: {
          session_id: msg.session_id,
          source_id: sourceId,
          account_ref: msg.account_ref,
          status: 'expired',
          error: 'worker 会话不存在',
        },
      });
      return;
    }

    const input = msg.input;

    if (input === 'validation-error') {
      send({
        type: 'auth_update',
        step: {
          session_id: msg.session_id,
          source_id: sourceId,
          account_ref: msg.account_ref,
          status: 'pending_input',
          step_id: 'step_' + session.stepIndex,
          prompt: '请输入有效值',
          error: '格式无效，请重试',
          expires_at: Date.now() + 60_000,
        },
      });
      return;
    }

    if (input === 'trigger-auth-required') {
      sessions.delete(msg.session_id);
      send({
        type: 'account_status',
        source_id: sourceId,
        account_ref: msg.account_ref,
        auth_status: 'auth_required',
        reason: 'Sad Panda / HTTP 401',
      });
      send({
        type: 'auth_update',
        step: {
          session_id: msg.session_id,
          source_id: sourceId,
          account_ref: msg.account_ref,
          status: 'auth_required',
          error: 'ExHentai 返回 Sad Panda，凭据无效',
        },
      });
      return;
    }

    if (input === 'trigger-auth-required-keep-ready') {
      sessions.delete(msg.session_id);
      send({
        type: 'auth_update',
        step: {
          session_id: msg.session_id,
          source_id: sourceId,
          account_ref: msg.account_ref,
          status: 'auth_required',
          error: '新输入凭据未通过校验，保留原有效凭据',
        },
      });
      return;
    }

    if (input === 'slow-submit-returns-pending') {
      setTimeout(() => {
        send({
          type: 'auth_update',
          step: {
            session_id: msg.session_id,
            source_id: sourceId,
            account_ref: msg.account_ref,
            status: 'pending_input',
            step_id: 'step_2',
            prompt: '慢提交返回下一步',
            expires_at: Date.now() + 60_000,
          },
        });
      }, 220);
      return;
    }

    if (input === 'slow-submit-returns-ready') {
      session.delayCancelMs = 170;
      setTimeout(() => {
        sessions.delete(msg.session_id);
        send({
          type: 'account_status',
          source_id: sourceId,
          account_ref: msg.account_ref,
          auth_status: 'ready',
        });
        send({
          type: 'auth_update',
          step: {
            session_id: msg.session_id,
            source_id: sourceId,
            account_ref: msg.account_ref,
            status: 'ready',
            prompt: '授权已完成',
          },
        });
      }, 90);
      return;
    }

    if (input === 'slow-submit-errors') {
      setTimeout(() => {
        sessions.delete(msg.session_id);
        send({
          type: 'error',
          session_id: msg.session_id,
          code: 'internal_error',
          message: '模拟慢提交上游异常',
        });
      }, 180);
      return;
    }

    if (input === 'hang-until-cancel') {
      session.waitingAbort = true;
      return;
    }

    // Normal valid progression
    session.stepIndex += 1;
    const nextWorkerExpiresAt =
      session.mode === 'fixed-short-ttl'
        ? session.workerExpiresAt
        : Date.now() + 60_000;

    send({
      type: 'auth_update',
      step: {
        session_id: msg.session_id,
        source_id: sourceId,
        account_ref: msg.account_ref,
        status: 'pending_input',
        step_id: 'step_' + session.stepIndex,
        prompt: '请输入第 ' + session.stepIndex + ' 步凭据',
        expires_at: nextWorkerExpiresAt,
      },
    });
    return;
  }

  if (msg.type === 'auth_cancel') {
    const session = sessions.get(msg.session_id);
    const delayCancelMs = session?.delayCancelMs ?? 0;
    sessions.delete(msg.session_id);

    const reply = () => {
      send({
        type: 'auth_update',
        step: {
          session_id: msg.session_id,
          source_id: sourceId,
          account_ref: msg.account_ref,
          status: 'cancelled',
          prompt: '已取消本次授权操作。',
        },
      });
    };

    if (delayCancelMs > 0) {
      setTimeout(reply, delayCancelMs);
    } else {
      reply();
    }
  }
});
`;

const activePools: SourceProcessPool[] = [];
const activeDbs: ShiomeDatabase[] = [];
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shiome-auth-lifecycle-'));
  tempDirs.push(dir);
  return dir;
}

function createHarness(
  poolOverrides: Partial<
    Omit<
      SourceProcessPoolOptions,
      'stateDir' | 'getDescriptors' | 'repo' | 'workerEntryPath'
    >
  > = {},
) {
  const stateDir = makeTempDir();
  const workerPath = path.join(stateDir, 'mock-auth-worker.mjs');
  fs.writeFileSync(workerPath, MOCK_AUTH_WORKER_SOURCE, 'utf8');

  const db = new ShiomeDatabase(stateDir);
  activeDbs.push(db);
  const repo = new ShiomeRepository(db, () => TEST_DESCRIPTORS);
  const pool = new SourceProcessPool({
    stateDir,
    getDescriptors: () => TEST_DESCRIPTORS,
    repo,
    workerEntryPath: workerPath,
    ordinaryMaxSlots: 1,
    ordinaryIdleTtlMs: 30_000,
    refreshTimeoutMs: 10_000,
    cancelTimeoutMs: 2_000,
    authTimeoutMs: 15_000,
    startupTimeoutMs: 10_000,
    ...poolOverrides,
  });
  activePools.push(pool);
  const scheduler = new RefreshScheduler(repo, pool, { autoStart: false });
  return { stateDir, db, repo, pool, scheduler };
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 5_000,
  intervalMs = 20,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

afterEach(async () => {
  while (activePools.length > 0) {
    const pool = activePools.pop();
    if (pool) {
      await pool.shutdown();
    }
  }
  while (activeDbs.length > 0) {
    const db = activeDbs.pop();
    if (db) {
      db.close();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Auth session lifecycle & shared process pool regressions', () => {
  it('immediately clears auth session and releases ordinary pool slot when worker returns auth_required', async () => {
    const { repo, pool, scheduler } = createHarness({
      ordinaryMaxSlots: 1,
      ordinaryIdleTtlMs: 20_000,
      authTimeoutMs: 15_000,
    });

    const subOther = repo.createSubscription({
      name: '竞争普通源订阅',
      interval_s: 300,
      queries: [
        { source_id: 'ordinary-other', kind: 'feed', params: { tag: 'wait' } },
      ],
    });
    const otherQueryId = subOther.queries[0].id;

    // 1) Start auth on ordinary-auth (occupies 1/1 ordinary slot)
    const step1 = await pool.startAuth('ordinary-auth', 'acc-1');
    expect(step1.status).toBe('pending_input');
    expect(pool.getProcessState('ordinary-auth')).toBe('busy');
    expect(pool.getActiveAuthSession('ordinary-auth', 'acc-1')).not.toBeNull();
    expect(pool.getRuntimeStatus().ordinary_pool.used_slots).toBe(1);

    // 2) Enqueue refresh for another ordinary source -> must wait while auth occupies the only slot
    const trig = await scheduler.triggerQuery(otherQueryId);
    expect(trig.result.outcome).toBe('queued');
    expect(pool.isQueryQueued(otherQueryId)).toBe(true);

    // 3) Advance to step 2 -> still occupied, ordinary-other still queued
    const step2 = await pool.submitAuth('ordinary-auth', step1.session_id, 'ok-1');
    expect(step2.status).toBe('pending_input');
    expect(pool.isQueryQueued(otherQueryId)).toBe(true);

    // 4) Final step returns auth_required (Sad Panda / 401):
    //    MUST immediately clear authSessions and release the slot so ordinary-other runs now, NOT 15s later!
    const startedAt = Date.now();
    const finalStep = await pool.submitAuth(
      'ordinary-auth',
      step1.session_id,
      'trigger-auth-required',
    );
    expect(finalStep.status).toBe('auth_required');
    expect(pool.getActiveAuthSession('ordinary-auth', 'acc-1')).toBeNull();
    expect(repo.getAccountState('ordinary-auth', 'acc-1')?.auth_status).toBe(
      'auth_required',
    );

    await waitForCondition(
      () => repo.getQueryView(otherQueryId)?.last_refresh?.status === 'ok',
      3_000,
    );
    expect(Date.now() - startedAt).toBeLessThan(3_000);
  });

  it('transitions ordinary slot to idle (evictable) and releases dedicated worker on auth_required, while preserving existing ready status if worker did not downgrade', async () => {
    const { repo, pool } = createHarness({
      ordinaryMaxSlots: 2,
      ordinaryIdleTtlMs: 180,
      authTimeoutMs: 15_000,
    });

    // Existing ready account re-auth failing without account_status IPC keeps DB 'ready' and frees slot
    repo.upsertAccountAuthStatus('ordinary-auth', 'acc-ready', 'ready');
    const ordStep = await pool.startAuth('ordinary-auth', 'acc-ready');
    expect(pool.getProcessState('ordinary-auth')).toBe('busy');

    const ordFail = await pool.submitAuth(
      'ordinary-auth',
      ordStep.session_id,
      'trigger-auth-required-keep-ready',
    );
    expect(ordFail.status).toBe('auth_required');
    expect(pool.getActiveAuthSession('ordinary-auth', 'acc-ready')).toBeNull();
    expect(pool.getProcessState('ordinary-auth')).toBe('idle');
    expect(
      pool.getRuntimeStatus().ordinary_pool.slots[0]?.active_auth_session_id,
    ).toBeNull();
    expect(repo.getAccountState('ordinary-auth', 'acc-ready')?.auth_status).toBe(
      'ready',
    );

    // Ordinary idle TTL reclaims slot promptly (180ms, NOT stuck for 15s!)
    await waitForCondition(
      () => pool.getProcessState('ordinary-auth') === 'stopped',
      3_000,
    );

    // Dedicated source with no active subscriptions releases immediately on auth_required
    const dedStep = await pool.startAuth('dedicated-auth', 'ded-acc');
    expect(pool.getProcessState('dedicated-auth')).toBe('busy');
    const dedFail = await pool.submitAuth(
      'dedicated-auth',
      dedStep.session_id,
      'trigger-auth-required',
    );
    expect(dedFail.status).toBe('auth_required');
    expect(pool.getActiveAuthSession('dedicated-auth', 'ded-acc')).toBeNull();
    expect(pool.getProcessState('dedicated-auth')).toBe('stopped');
  });

  it('clamps expires_at strictly across multi-step progression and aligns backend timer without jumping or premature 404', async () => {
    const authTimeoutMs = 650;
    const { pool } = createHarness({
      ordinaryMaxSlots: 1,
      ordinaryIdleTtlMs: 10_000,
      authTimeoutMs,
    });

    // Worker advertises +60_000ms (simulating ExHentai 10m vs pool 5m)
    const t0 = Date.now();
    const step1 = await pool.startAuth('ordinary-auth', 'acc-ttl', 'long-ttl');
    expect(step1.status).toBe('pending_input');
    expect(step1.expires_at).toBeDefined();
    expect(step1.expires_at!).toBeLessThanOrEqual(Date.now() + authTimeoutMs);
    expect(step1.expires_at!).toBeGreaterThanOrEqual(t0 + authTimeoutMs - 50);

    // Validation error retry: must NOT jump to +60_000 and must NOT extend past step1.expires_at
    await sleep(180);
    const retryStep = await pool.submitAuth(
      'ordinary-auth',
      step1.session_id,
      'validation-error',
    );
    expect(retryStep.status).toBe('pending_input');
    expect(retryStep.error).toBeTruthy();
    expect(retryStep.expires_at).toBeLessThanOrEqual(step1.expires_at!);

    // Valid progression to step 2 (at ~360ms into original 650ms window):
    // Refreshes deadline & backend timer by authTimeoutMs, still strictly clamped (never +60_000!)
    await sleep(180);
    const beforeStep2 = Date.now();
    const step2 = await pool.submitAuth('ordinary-auth', step1.session_id, 'ok-1');
    const afterStep2 = Date.now();
    expect(step2.status).toBe('pending_input');
    expect(step2.step_id).toBe('step_2');
    expect(step2.expires_at).toBeDefined();
    expect(step2.expires_at!).toBeGreaterThan(step1.expires_at!);
    expect(step2.expires_at!).toBeLessThanOrEqual(afterStep2 + authTimeoutMs);
    expect(step2.expires_at!).toBeGreaterThanOrEqual(
      beforeStep2 + authTimeoutMs - 50,
    );

    // Sleep past original step1.expires_at (~720ms > 650ms), yet well before step2.expires_at:
    // Backend timer MUST have been rescheduled so step 2 does NOT prematurely 404!
    await sleep(360);
    expect(Date.now()).toBeGreaterThan(step1.expires_at!);
    expect(pool.getActiveAuthSession('ordinary-auth', 'acc-ttl')).not.toBeNull();

    const beforeStep3 = Date.now();
    const step3 = await pool.submitAuth('ordinary-auth', step1.session_id, 'ok-2');
    const afterStep3 = Date.now();
    expect(step3.status).toBe('pending_input');
    expect(step3.step_id).toBe('step_3');
    expect(step3.expires_at!).toBeGreaterThan(step2.expires_at!);
    expect(step3.expires_at!).toBeLessThanOrEqual(afterStep3 + authTimeoutMs);
    expect(step3.expires_at!).toBeGreaterThanOrEqual(
      beforeStep3 + authTimeoutMs - 50,
    );

    // Stop interacting: session stays alive shortly before step3.expires_at, then expires right after it
    await sleep(200);
    expect(pool.getActiveAuthSession('ordinary-auth', 'acc-ttl')).not.toBeNull();

    const waitRemaining = Math.max(0, step3.expires_at! - Date.now()) + 120;
    await sleep(waitRemaining);

    expect(pool.getActiveAuthSession('ordinary-auth', 'acc-ttl')).toBeNull();
    expect(pool.getProcessState('ordinary-auth')).toBe('idle');

    await expect(
      pool.submitAuth('ordinary-auth', step1.session_id, 'too-late'),
    ).rejects.toMatchObject({
      name: 'DomainNotFoundError',
      code: 'AUTH_SESSION_NOT_FOUND',
    });
    await expect(
      pool.cancelAuth('ordinary-auth', step1.session_id),
    ).rejects.toMatchObject({
      name: 'DomainNotFoundError',
      code: 'AUTH_SESSION_NOT_FOUND',
    });
  });

  it('never advertises expires_at beyond a shorter worker deadline', async () => {
    const { pool } = createHarness({
      ordinaryMaxSlots: 1,
      ordinaryIdleTtlMs: 10_000,
      authTimeoutMs: 2_500,
    });

    const step1 = await pool.startAuth(
      'ordinary-auth',
      'acc-short',
      'fixed-short-ttl',
    );
    expect(step1.expires_at).toBeDefined();
    const workerDeadline = step1.expires_at!;

    await sleep(100);
    const step2 = await pool.submitAuth('ordinary-auth', step1.session_id, 'ok-1');
    expect(step2.status).toBe('pending_input');
    expect(step2.expires_at).toBeLessThanOrEqual(workerDeadline);

    const waitMs = Math.max(0, workerDeadline - Date.now()) + 120;
    await sleep(waitMs);
    expect(pool.getActiveAuthSession('ordinary-auth', 'acc-short')).toBeNull();
  });

  it('handles concurrent in-flight submitAuth and cancelAuth without overwriting callbacks or leaking inFlightAuthCounts', async () => {
    const { repo, pool, scheduler } = createHarness({
      ordinaryMaxSlots: 1,
      ordinaryIdleTtlMs: 20_000,
      authTimeoutMs: 15_000,
      cancelTimeoutMs: 2_000,
    });

    const subOther = repo.createSubscription({
      name: '并发取消后调度验证',
      interval_s: 300,
      queries: [
        { source_id: 'ordinary-other', kind: 'feed', params: { tag: 'after-race' } },
      ],
    });
    const otherQueryId = subOther.queries[0].id;

    // Case 1: cancelAuth finishes FIRST while slow submitAuth returns pending_input later
    const s1 = await pool.startAuth('ordinary-auth', 'race-1');
    const raceStart = Date.now();
    const submitP1 = pool.submitAuth(
      'ordinary-auth',
      s1.session_id,
      'slow-submit-returns-pending',
    );
    await sleep(40);
    const cancelP1 = pool.cancelAuth('ordinary-auth', s1.session_id);

    const [cancelRes1, submitRes1] = await Promise.all([cancelP1, submitP1]);
    expect(Date.now() - raceStart).toBeLessThan(2_000);
    expect(cancelRes1.status).toBe('cancelled');
    expect(submitRes1.status).toBe('cancelled');
    expect(pool.getActiveAuthSession('ordinary-auth', 'race-1')).toBeNull();
    expect(pool.getProcessState('ordinary-auth')).toBe('idle');

    // Proof that inFlightAuthCounts is 0: ordinary-other immediately evicts idle ordinary-auth and runs!
    const trig = await scheduler.triggerQuery(otherQueryId);
    expect(['started', 'queued']).toContain(trig.result.outcome);
    await waitForCondition(
      () => repo.getQueryView(otherQueryId)?.last_refresh?.status === 'ok',
      3_000,
    );

    // Case 2: Reverse ordering — submitAuth finishes with 'ready' BEFORE cancelAuth reply arrives
    const s2 = await pool.startAuth('ordinary-auth', 'race-2');
    const submitP2 = pool.submitAuth(
      'ordinary-auth',
      s2.session_id,
      'slow-submit-returns-ready',
    );
    await sleep(30);
    const cancelP2 = pool.cancelAuth('ordinary-auth', s2.session_id);

    const [submitRes2, cancelRes2] = await Promise.all([submitP2, cancelP2]);
    expect(submitRes2.status).toBe('ready');
    expect(cancelRes2.status).toBe('cancelled');
    expect(pool.getActiveAuthSession('ordinary-auth', 'race-2')).toBeNull();
    expect(pool.getProcessState('ordinary-auth')).toBe('idle');

    // Case 3: Slow submitAuth errors via IPC after cancelAuth succeeds
    const s3 = await pool.startAuth('ordinary-auth', 'race-3');
    const submitP3 = pool.submitAuth(
      'ordinary-auth',
      s3.session_id,
      'slow-submit-errors',
    );
    await sleep(30);
    const cancelP3 = pool.cancelAuth('ordinary-auth', s3.session_id);

    const [cancelRes3, submitOutcome3] = await Promise.all([
      cancelP3,
      submitP3.then(
        (step) => ({ ok: true as const, step }),
        (err: unknown) => ({ ok: false as const, err }),
      ),
    ]);
    expect(cancelRes3.status).toBe('cancelled');
    expect(submitOutcome3.ok).toBe(false);
    if (!submitOutcome3.ok) {
      expect(submitOutcome3.err).toBeInstanceOf(Error);
      expect((submitOutcome3.err as Error).message).toContain('模拟慢提交上游异常');
    }
    expect(pool.getProcessState('ordinary-auth')).toBe('idle');
  });

  it('reports expired (not cancelled) when session timer fires during an in-flight submitAuth', async () => {
    const { pool } = createHarness({
      ordinaryMaxSlots: 1,
      ordinaryIdleTtlMs: 10_000,
      authTimeoutMs: 240,
    });

    const step1 = await pool.startAuth('ordinary-auth', 'timeout-mid-submit');
    const res = await pool.submitAuth(
      'ordinary-auth',
      step1.session_id,
      'hang-until-cancel',
    );
    expect(res.status).toBe('expired');
    expect(res.error).toContain('超时');
    expect(pool.getActiveAuthSession('ordinary-auth', 'timeout-mid-submit')).toBeNull();
    expect(pool.getProcessState('ordinary-auth')).toBe('idle');
  });

  it('returns clear HTTP 404 AUTH_SESSION_NOT_FOUND when cancelling or submitting an expired/missing session', async () => {
    const { stateDir, repo, pool, scheduler } = createHarness({
      ordinaryMaxSlots: 1,
      authTimeoutMs: 220,
    });

    const app = await createFastifyServer({
      deps: {
        repo,
        pool,
        scheduler,
        stateDir,
        version: '0.1.0-test',
        startedAt: Date.now(),
        getDescriptors: () => TEST_DESCRIPTORS,
      },
    });

    try {
      // Missing session cancel -> 404 AUTH_SESSION_NOT_FOUND without spawning any process
      const missingCancel = await app.inject({
        method: 'POST',
        url: '/api/sources/ordinary-auth/auth/nonexistent-session/cancel',
        remoteAddress: '127.0.0.1',
      });
      expect(missingCancel.statusCode).toBe(404);
      expect(missingCancel.json<ApiErrorResponse>().error.code).toBe(
        'AUTH_SESSION_NOT_FOUND',
      );
      expect(pool.getProcessState('ordinary-auth')).toBe('stopped');

      // Start session, wait for backend timeout, then cancel & submit -> 404 AUTH_SESSION_NOT_FOUND
      const started = await app.inject({
        method: 'POST',
        url: '/api/sources/ordinary-auth/auth/start',
        remoteAddress: '127.0.0.1',
        headers: { 'content-type': 'application/json' },
        payload: { account_ref: 'http-expire-acc' },
      });
      expect(started.statusCode).toBe(200);
      const sid = started.json<AuthResponse>().step.session_id;

      await sleep(340);

      const expiredCancel = await app.inject({
        method: 'POST',
        url: `/api/sources/ordinary-auth/auth/${sid}/cancel`,
        remoteAddress: '127.0.0.1',
      });
      expect(expiredCancel.statusCode).toBe(404);
      expect(expiredCancel.json<ApiErrorResponse>().error.code).toBe(
        'AUTH_SESSION_NOT_FOUND',
      );

      const expiredSubmit = await app.inject({
        method: 'POST',
        url: `/api/sources/ordinary-auth/auth/${sid}/submit`,
        remoteAddress: '127.0.0.1',
        headers: { 'content-type': 'application/json' },
        payload: { input: 'late-input' },
      });
      expect(expiredSubmit.statusCode).toBe(404);
      expect(expiredSubmit.json<ApiErrorResponse>().error.code).toBe(
        'AUTH_SESSION_NOT_FOUND',
      );
      expect(
        await pool.cancelAuth('ordinary-auth', sid).catch((e) => e),
      ).toBeInstanceOf(DomainNotFoundError);
    } finally {
      await app.close();
    }
  });
});

interface AuthModalLogicModule {
  deriveAuthModalState: (params: {
    activeStep: AuthStep | null;
    now: number;
    submitting: boolean;
    cancelling: boolean;
  }) => {
    isRawWaitingStatus: boolean;
    isExpiredByClock: boolean;
    isEffectivelyExpired: boolean;
    isWaitingInput: boolean;
    isTerminalSuccess: boolean;
    isTerminalEnded: boolean;
    terminalEndedHeading: string;
    terminalEndedMessage: string | null;
  };
  shouldIgnoreAuthBackdropClick: (params: {
    submitting: boolean;
    cancelling: boolean;
    isWaitingInput: boolean;
  }) => boolean;
  decideAuthCloseAction: (params: {
    submitting: boolean;
    cancelling: boolean;
    isWaitingInput: boolean;
    isAuthRestricted: boolean;
  }) => 'ignore' | 'cancel_and_close' | 'close_directly';
  decideAuthCancelErrorAction: (params: {
    shouldCloseAfter: boolean;
    isSessionNotFound: boolean;
    isPrivateNetworkOnly: boolean;
  }) => 'close_expired' | 'mark_expired' | 'close_with_notice' | 'show_error';
  toExpiredAuthStep: (step: AuthStep, message?: string) => AuthStep;
}

function loadAuthModalSfcAndHelpers(): {
  source: string;
  templateCode: string;
  helpers: AuthModalLogicModule;
} {
  const modalPath = path.resolve(
    process.cwd(),
    'packages/web/src/components/AuthModal.vue',
  );
  const source = fs.readFileSync(modalPath, 'utf8');
  const webRequire = createRequire(
    path.resolve(process.cwd(), 'packages/web/package.json'),
  );
  const sfc = webRequire('vue/compiler-sfc') as {
    parse: (src: string, opts?: { filename?: string }) => {
      descriptor: {
        script: { content: string } | null;
        scriptSetup: { content: string } | null;
        template: { content: string } | null;
      };
      errors: unknown[];
    };
    compileScript: (
      descriptor: unknown,
      opts: { id: string },
    ) => { content: string };
    compileTemplate: (opts: {
      source: string;
      filename: string;
      id: string;
    }) => { code: string; errors: unknown[] };
  };

  const parsed = sfc.parse(source, { filename: modalPath });
  expect(parsed.errors).toEqual([]);
  expect(parsed.descriptor.script).not.toBeNull();
  expect(parsed.descriptor.scriptSetup).not.toBeNull();
  expect(parsed.descriptor.template).not.toBeNull();

  // Verify full SFC script & template compile cleanly
  sfc.compileScript(parsed.descriptor, { id: 'auth-modal-regression' });
  const compiledTemplate = sfc.compileTemplate({
    source: parsed.descriptor.template!.content,
    filename: modalPath,
    id: 'auth-modal-regression',
  });
  expect(compiledTemplate.errors).toEqual([]);

  // Transpile & evaluate the pure exported helpers from <script lang="ts">
  const transpiled = ts.transpileModule(parsed.descriptor.script!.content, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  });
  const exportsObj: Record<string, unknown> = {};
  const runner = new Function('exports', transpiled.outputText);
  runner(exportsObj);

  return {
    source,
    templateCode: compiledTemplate.code,
    helpers: exportsObj as unknown as AuthModalLogicModule,
  };
}

describe('AuthModal.vue timeout, in-flight close, backdrop guard & API error helpers', () => {
  it('detects AUTH_SESSION_NOT_FOUND cleanly via client helper', () => {
    const notFound = new ApiClientError(
      404,
      'AUTH_SESSION_NOT_FOUND',
      '授权会话不存在或已过期',
    );
    const forbidden = new ApiClientError(
      403,
      'AUTH_PRIVATE_NETWORK_ONLY',
      '非私网禁止授权',
    );
    const other = new ApiClientError(500, 'INTERNAL_ERROR', '内部错误');

    expect(isAuthSessionNotFoundError(notFound)).toBe(true);
    expect(isAuthSessionNotFoundError(forbidden)).toBe(false);
    expect(isAuthSessionNotFoundError(other)).toBe(false);
    expect(isAuthSessionNotFoundError(new Error('plain'))).toBe(false);

    expect(isAuthPrivateNetworkOnlyError(forbidden)).toBe(true);
    expect(isAuthPrivateNetworkOnlyError(notFound)).toBe(false);
    expect(toFriendlyErrorMessage(notFound)).toBe('授权会话不存在或已过期');
  });

  it('compiles AuthModal.vue cleanly and enforces timeout recovery, submitting lock, backdrop protection, wipeSensitiveInput, and HTTP notice', () => {
    const { source, templateCode, helpers } = loadAuthModalSfcAndHelpers();

    // Template & script safety invariants
    expect(source).toContain('@click.self="handleBackdropClick"');
    expect(source).toContain(':disabled="cancelling || submitting"');
    expect(source).toContain('此页使用 HTTP，请仅在可信网络或 Tailscale 连接下提交');
    expect(source).toContain('showRemoteHttpHint && !isTerminalEnded');
    expect(source).toContain('wipeSensitiveInput()');
    expect(templateCode).toContain('重新发起授权');
    expect(templateCode).toContain('handleBackdropClick');

    const baseStep: AuthStep = {
      session_id: 'sess-1',
      source_id: 'exhentai',
      account_ref: 'main',
      status: 'pending_input',
      step_id: 'ipb_pass_hash',
      prompt: '请输入 ipb_pass_hash',
      error: '格式无效',
      expires_at: 10_000,
    };

    // 1) Active waiting step before expiry
    const active = helpers.deriveAuthModalState({
      activeStep: baseStep,
      now: 5_000,
      submitting: false,
      cancelling: false,
    });
    expect(active.isWaitingInput).toBe(true);
    expect(active.isEffectivelyExpired).toBe(false);
    expect(active.isTerminalEnded).toBe(false);

    // Backdrop click ignored while waiting for multi-step input (prevents accidental cancel on window switch)
    expect(
      helpers.shouldIgnoreAuthBackdropClick({
        submitting: false,
        cancelling: false,
        isWaitingInput: active.isWaitingInput,
      }),
    ).toBe(true);
    // Top-right X button still cancels & closes when not submitting
    expect(
      helpers.decideAuthCloseAction({
        submitting: false,
        cancelling: false,
        isWaitingInput: active.isWaitingInput,
        isAuthRestricted: false,
      }),
    ).toBe('cancel_and_close');

    // 2) While submitting is in flight: both backdrop click and top-right X close are disabled!
    expect(
      helpers.shouldIgnoreAuthBackdropClick({
        submitting: true,
        cancelling: false,
        isWaitingInput: true,
      }),
    ).toBe(true);
    expect(
      helpers.decideAuthCloseAction({
        submitting: true,
        cancelling: false,
        isWaitingInput: true,
        isAuthRestricted: false,
      }),
    ).toBe('ignore');
    // Clock passing expires_at mid-submit does NOT prematurely tear down the in-flight submit UI
    const midSubmitAtExpiry = helpers.deriveAuthModalState({
      activeStep: baseStep,
      now: 12_000,
      submitting: true,
      cancelling: false,
    });
    expect(midSubmitAtExpiry.isWaitingInput).toBe(true);
    expect(midSubmitAtExpiry.isEffectivelyExpired).toBe(false);

    // 3) Frontend countdown expired while idle -> immediately enters explicit expired terminal state!
    const expiredByClock = helpers.deriveAuthModalState({
      activeStep: baseStep,
      now: 10_000,
      submitting: false,
      cancelling: false,
    });
    expect(expiredByClock.isExpiredByClock).toBe(true);
    expect(expiredByClock.isEffectivelyExpired).toBe(true);
    expect(expiredByClock.isWaitingInput).toBe(false);
    expect(expiredByClock.isTerminalEnded).toBe(true);
    expect(expiredByClock.isTerminalSuccess).toBe(false);
    expect(expiredByClock.terminalEndedHeading).toBe('授权会话已过期');
    // Does NOT reuse stale validation error text when expired by clock
    expect(expiredByClock.terminalEndedMessage).toBe(
      '本次授权会话已超时，请重新发起授权。',
    );
    // Close & backdrop now close directly without calling /cancel!
    expect(
      helpers.decideAuthCloseAction({
        submitting: false,
        cancelling: false,
        isWaitingInput: expiredByClock.isWaitingInput,
        isAuthRestricted: false,
      }),
    ).toBe('close_directly');
    expect(
      helpers.shouldIgnoreAuthBackdropClick({
        submitting: false,
        cancelling: false,
        isWaitingInput: expiredByClock.isWaitingInput,
      }),
    ).toBe(false);

    // 4) Backend 404 AUTH_SESSION_NOT_FOUND transitions cleanly & never locks modal
    const expiredStep = helpers.toExpiredAuthStep(
      baseStep,
      '授权会话不存在或已过期',
    );
    const expiredFrom404 = helpers.deriveAuthModalState({
      activeStep: expiredStep,
      now: 5_000,
      submitting: false,
      cancelling: false,
    });
    expect(expiredFrom404.isEffectivelyExpired).toBe(true);
    expect(expiredFrom404.isTerminalEnded).toBe(true);
    expect(expiredFrom404.terminalEndedHeading).toBe('授权会话已过期');
    expect(expiredFrom404.terminalEndedMessage).toBe('授权会话不存在或已过期');

    expect(
      helpers.decideAuthCancelErrorAction({
        shouldCloseAfter: true,
        isSessionNotFound: true,
        isPrivateNetworkOnly: false,
      }),
    ).toBe('close_expired');
    expect(
      helpers.decideAuthCancelErrorAction({
        shouldCloseAfter: false,
        isSessionNotFound: true,
        isPrivateNetworkOnly: false,
      }),
    ).toBe('mark_expired');
    expect(
      helpers.decideAuthCancelErrorAction({
        shouldCloseAfter: true,
        isSessionNotFound: false,
        isPrivateNetworkOnly: false,
      }),
    ).toBe('close_with_notice');
    expect(
      helpers.decideAuthCancelErrorAction({
        shouldCloseAfter: true,
        isSessionNotFound: false,
        isPrivateNetworkOnly: true,
      }),
    ).toBe('show_error');

    // 5) auth_required terminal state renders clearly with restart + close allowed
    const authReqState = helpers.deriveAuthModalState({
      activeStep: {
        ...baseStep,
        status: 'auth_required',
        error: 'ExHentai 返回 Sad Panda',
      },
      now: 5_000,
      submitting: false,
      cancelling: false,
    });
    expect(authReqState.isWaitingInput).toBe(false);
    expect(authReqState.isTerminalEnded).toBe(true);
    expect(authReqState.terminalEndedHeading).toBe('凭据校验未通过');
    expect(authReqState.terminalEndedMessage).toBe('ExHentai 返回 Sad Panda');
  });
});
