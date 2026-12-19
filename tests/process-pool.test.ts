import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ErrorCode, SourceDescriptor } from '../packages/shared/src/index.js';
import { BUILTIN_SOURCES } from '../packages/sources/src/index.js';
import {
  ALL_TEST_SOURCES,
  getBulletinSessionPath,
  readSourceScenarioTrace,
  writeSourceScenario,
} from '../packages/sources/src/testing.js';
import { ShiomeDatabase, ShiomeRepository } from '../packages/server/src/db/index.js';
import {
  SourceProcessPool,
  type SourceProcessPoolOptions,
} from '../packages/server/src/pool/index.js';
import { RefreshScheduler } from '../packages/server/src/scheduler/index.js';

const ALL_DESCRIPTORS: readonly SourceDescriptor[] = [
  ...BUILTIN_SOURCES,
  ...ALL_TEST_SOURCES,
];

const activePools: SourceProcessPool[] = [];
const activeDbs: ShiomeDatabase[] = [];
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shiome-test-pool-'));
  tempDirs.push(dir);
  return dir;
}

function createHarness(
  poolOverrides: Partial<
    Omit<SourceProcessPoolOptions, 'stateDir' | 'getDescriptors' | 'repo'>
  > = {},
  stateDir = makeTempDir(),
) {
  const db = new ShiomeDatabase(stateDir);
  activeDbs.push(db);
  const repo = new ShiomeRepository(db, () => ALL_DESCRIPTORS);
  const pool = new SourceProcessPool({
    stateDir,
    getDescriptors: () => ALL_DESCRIPTORS,
    repo,
    enableTestSources: true,
    ordinaryMaxSlots: 2,
    ordinaryIdleTtlMs: 30_000,
    refreshTimeoutMs: 10_000,
    cancelTimeoutMs: 2_000,
    authTimeoutMs: 10_000,
    startupTimeoutMs: 15_000,
    ...poolOverrides,
  });
  activePools.push(pool);
  const scheduler = new RefreshScheduler(repo, pool, { autoStart: false });
  return { stateDir, db, repo, pool, scheduler };
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 10_000,
  intervalMs = 25,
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

describe('Simplified-C real Node child process pool & scheduler', () => {
  it('reads static descriptors and runtime status without spawning any child processes', () => {
    const { repo, pool, scheduler } = createHarness();

    const sources = repo.listSources(
      (id) => pool.getProcessState(id),
      (sid, acc) => pool.getActiveAuthSession(sid, acc),
    );
    expect(sources.length).toBeGreaterThanOrEqual(2);
    for (const src of sources) {
      expect(src.process_state).toBe('stopped');
    }

    const runtime = pool.getRuntimeStatus(scheduler.isRunning());
    expect(runtime.scheduler_running).toBe(false);
    expect(runtime.ordinary_pool.used_slots).toBe(0);
    expect(runtime.ordinary_pool.slots).toEqual([]);
    expect(runtime.ordinary_pool.queue).toEqual([]);
    expect(runtime.dedicated_processes).toEqual([]);
    expect(runtime.active_refreshes).toEqual([]);
  });

  it('reuses 1 PID serially for same source, runs different sources concurrently on distinct PIDs, and coalesces manual + timer triggers', async () => {
    const { stateDir, repo, pool, scheduler } = createHarness({
      ordinaryMaxSlots: 2,
    });

    const subA1 = repo.createSubscription({
      name: '甲-1',
      interval_s: 300,
      queries: [{ source_id: 'test-a', kind: 'feed', params: { tag: 'a1' } }],
    });
    const subA2 = repo.createSubscription({
      name: '甲-2',
      interval_s: 300,
      queries: [{ source_id: 'test-a', kind: 'feed', params: { tag: 'a2' } }],
    });
    const subB = repo.createSubscription({
      name: '乙-1',
      interval_s: 300,
      queries: [{ source_id: 'test-b', kind: 'feed', params: { tag: 'b1' } }],
    });
    const qA1 = subA1.queries[0].id;
    const qA2 = subA2.queries[0].id;
    const qB = subB.queries[0].id;

    writeSourceScenario(stateDir, 'test-a', {
      steps: [
        {
          id: 'a-step-1',
          initial_delay_ms: 150,
          batches: [
            {
              batch: {
                number: 1,
                scanned: 1,
                items: [
                  {
                    id: 'test-a:a1:1',
                    refs: [{ id: 'main', title: '甲一作品' }],
                  },
                ],
              },
            },
          ],
          result: { type: 'done', coverage: 'end', checkpoint: null },
        },
        {
          id: 'a-step-2',
          initial_delay_ms: 150,
          batches: [
            {
              batch: {
                number: 1,
                scanned: 1,
                items: [
                  {
                    id: 'test-a:a2:1',
                    refs: [{ id: 'main', title: '甲二作品' }],
                  },
                ],
              },
            },
          ],
          result: { type: 'done', coverage: 'end', checkpoint: null },
        },
      ],
    });

    writeSourceScenario(stateDir, 'test-b', {
      steps: [
        {
          id: 'b-step-1',
          initial_delay_ms: 180,
          batches: [
            {
              batch: {
                number: 1,
                scanned: 1,
                items: [
                  {
                    id: 'test-b:b1:1',
                    refs: [{ id: 'main', title: '乙一作品' }],
                  },
                ],
              },
            },
          ],
          result: { type: 'done', coverage: 'end', checkpoint: null },
        },
      ],
    });

    // Trigger A1, A2, B concurrently; ALSO coalesce manual + timer tick for A1 & A2!
    const tA1 = await scheduler.triggerQuery(qA1);
    const tA2 = await scheduler.triggerQuery(qA2);
    const tB = await scheduler.triggerQuery(qB);
    const tA1DupManual = await scheduler.triggerQuery(qA1);
    const tickResults = scheduler.tick(Date.now() + 1000);

    expect(tA1.result.outcome).toBe('started');
    expect(tA2.result.outcome).toBe('queued');
    expect(tB.result.outcome).toBe('started');
    expect(tA1DupManual.result.outcome).toBe('already_running');
    expect(tA1DupManual.result.refresh_id).toBe(tA1.result.refresh_id);
    // Timer tick should coalesce with already-queued A2 (never start a duplicate run!)
    const tickA2 = tickResults.find((r) => r.query_id === qA2);
    if (tickA2) {
      expect(tickA2.outcome).toBe('queued');
    }

    await pool.waitForIdle();

    const traceA = readSourceScenarioTrace(stateDir, 'test-a');
    const traceB = readSourceScenarioTrace(stateDir, 'test-b');

    // Coalescing proved: exactly 2 runs on test-a (1 for A1, 1 for A2) and 1 run on test-b
    expect(traceA).toHaveLength(2);
    expect(traceB).toHaveLength(1);

    // Same-source reuse: identical child PID & strictly serial execution
    expect(traceA[0].pid).toBe(traceA[1].pid);
    expect(traceA[1].started_at).toBeGreaterThanOrEqual(traceA[0].ended_at - 5);

    // Cross-source parallelism: distinct PIDs & overlapping execution window
    expect(traceB[0].pid).not.toBe(traceA[0].pid);
    expect(traceB[0].started_at).toBeLessThan(traceA[0].ended_at);
    expect(traceA[0].started_at).toBeLessThan(traceB[0].ended_at);

    // Check DB refresh counts: exactly 1 refresh per query
    expect(repo.listRefreshes({ query_id: qA1 }).total).toBe(1);
    expect(repo.listRefreshes({ query_id: qA2 }).total).toBe(1);
    expect(repo.listRefreshes({ query_id: qB }).total).toBe(1);
  });

  it('enforces ordinaryMaxSlots=2 fairness (A yields to queued C after its round), queue cancellation, idle TTL eviction, auth-wait timeout release & on-demand rebuild', async () => {
    const { stateDir, repo, pool, scheduler } = createHarness({
      ordinaryMaxSlots: 2,
      ordinaryIdleTtlMs: 220,
      authTimeoutMs: 250,
    });

    const subA1 = repo.createSubscription({
      name: 'A-1',
      interval_s: 300,
      queries: [{ source_id: 'test-a', kind: 'feed', params: { tag: 'a1' } }],
    });
    const subA2 = repo.createSubscription({
      name: 'A-2',
      interval_s: 300,
      queries: [{ source_id: 'test-a', kind: 'feed', params: { tag: 'a2' } }],
    });
    const subB = repo.createSubscription({
      name: 'B-1',
      interval_s: 300,
      queries: [{ source_id: 'test-b', kind: 'feed', params: { tag: 'b1' } }],
    });
    const subC = repo.createSubscription({
      name: 'C-1',
      interval_s: 300,
      queries: [{ source_id: 'test-c', kind: 'feed', params: { tag: 'c1' } }],
    });
    const qA1 = subA1.queries[0].id;
    const qA2 = subA2.queries[0].id;
    const qB = subB.queries[0].id;
    const qC = subC.queries[0].id;

    // A round 1 finishes quickly (120ms); B stays busy longer (450ms) so C must wait for A to yield!
    writeSourceScenario(stateDir, 'test-a', {
      steps: [
        {
          id: 'a1',
          initial_delay_ms: 120,
          batches: [{ batch: { number: 1, scanned: 0, items: [] } }],
          result: { type: 'done', coverage: 'end', checkpoint: null },
        },
        {
          id: 'a2',
          initial_delay_ms: 40,
          batches: [{ batch: { number: 1, scanned: 0, items: [] } }],
          result: { type: 'done', coverage: 'end', checkpoint: null },
        },
        {
          id: 'a3-rebuild',
          initial_delay_ms: 20,
          batches: [{ batch: { number: 1, scanned: 0, items: [] } }],
          result: { type: 'done', coverage: 'end', checkpoint: null },
        },
      ],
    });
    writeSourceScenario(stateDir, 'test-b', {
      steps: [
        {
          id: 'b1',
          initial_delay_ms: 450,
          batches: [{ batch: { number: 1, scanned: 0, items: [] } }],
          result: { type: 'done', coverage: 'end', checkpoint: null },
        },
      ],
    });
    writeSourceScenario(stateDir, 'test-c', {
      steps: [
        {
          id: 'c1',
          initial_delay_ms: 80,
          batches: [{ batch: { number: 1, scanned: 0, items: [] } }],
          result: { type: 'done', coverage: 'end', checkpoint: null },
        },
      ],
    });

    // Fill slots with A & B (starting slots immediately count toward max=2!), queue C, then queue another query for A!
    const rA1 = await scheduler.triggerQuery(qA1);
    const rB = await scheduler.triggerQuery(qB);
    const rC = await scheduler.triggerQuery(qC);
    const rA2 = await scheduler.triggerQuery(qA2);

    expect(rA1.result.outcome).toBe('started');
    expect(rB.result.outcome).toBe('started');
    expect(rC.result.outcome).toBe('queued');
    expect(rA2.result.outcome).toBe('queued');

    const statusBusy = pool.getRuntimeStatus();
    expect(statusBusy.ordinary_pool.used_slots).toBe(2);
    expect(statusBusy.ordinary_pool.queue.map((q) => q.source_id)).toContain('test-c');

    await pool.waitForIdle();

    const traceA = readSourceScenarioTrace(stateDir, 'test-a');
    const traceC = readSourceScenarioTrace(stateDir, 'test-c');
    expect(traceA).toHaveLength(2);
    expect(traceC).toHaveLength(1);

    // Anti-starvation fairness: C MUST start BEFORE A's second query A2!
    expect(traceC[0].started_at).toBeLessThan(traceA[1].started_at);

    // Idle TTL eviction: wait for all ordinary workers to be reclaimed
    const lastAPid = traceA[1].pid;
    await waitForCondition(
      () => pool.getRuntimeStatus().ordinary_pool.used_slots === 0,
      4_000,
    );
    expect(pool.getProcessState('test-a')).toBe('stopped');
    expect(isPidAlive(lastAPid)).toBe(false);

    // On-demand rebuild after exit: triggering A spawns a new PID and succeeds
    const rA3 = await scheduler.triggerQuery(qA1);
    expect(rA3.result.outcome).toBe('started');
    await pool.waitForIdle();
    const traceAAfter = readSourceScenarioTrace(stateDir, 'test-a');
    expect(traceAAfter).toHaveLength(3);
    expect(traceAAfter[2].pid).not.toBe(lastAPid);

    // Queue cancellation: fill slots with A & B, queue C, cancel C before it runs
    writeSourceScenario(stateDir, 'test-a', {
      steps: [
        {
          id: 'a-hold',
          initial_delay_ms: 250,
          batches: [{ batch: { number: 1, scanned: 0, items: [] } }],
          result: { type: 'done', coverage: 'end', checkpoint: null },
        },
      ],
    });
    writeSourceScenario(stateDir, 'test-b', {
      steps: [
        {
          id: 'b-hold',
          initial_delay_ms: 250,
          batches: [{ batch: { number: 1, scanned: 0, items: [] } }],
          result: { type: 'done', coverage: 'end', checkpoint: null },
        },
      ],
    });
    writeSourceScenario(stateDir, 'test-c', {
      steps: [
        {
          id: 'c-should-not-run',
          batches: [{ batch: { number: 1, scanned: 0, items: [] } }],
          result: { type: 'done', coverage: 'end', checkpoint: null },
        },
      ],
    });

    await scheduler.triggerQuery(qA1);
    await scheduler.triggerQuery(qB);
    const queuedC = await scheduler.triggerQuery(qC);
    expect(queuedC.result.outcome).toBe('queued');
    expect(pool.isQueryQueued(qC)).toBe(true);
    expect(pool.cancelQueuedQuery(qC)).toBe(true);
    expect(pool.isQueryQueued(qC)).toBe(false);

    await pool.waitForIdle();
    // C's scenario step was never executed (trace stays at 1 from earlier fairness test)
    expect(readSourceScenarioTrace(stateDir, 'test-c')).toHaveLength(1);

    // Auth-wait timeout release on an ordinary-pool account source
    await waitForCondition(
      () => pool.getRuntimeStatus().ordinary_pool.used_slots === 0,
      4_000,
    );
    const step = await pool.startAuth('test-auth-ordinary', 'ord-acc');
    expect(step.status).toBe('pending_input');
    expect(pool.getActiveAuthSession('test-auth-ordinary', 'ord-acc')).not.toBeNull();
    expect(pool.getRuntimeStatus().ordinary_pool.used_slots).toBe(1);

    // Never submit auth -> authTimeoutMs (250ms) expires session, then ordinaryIdleTtlMs (220ms) evicts slot!
    await waitForCondition(
      () =>
        pool.getActiveAuthSession('test-auth-ordinary', 'ord-acc') === null &&
        pool.getProcessState('test-auth-ordinary') === 'stopped',
      4_000,
    );
    expect(pool.getRuntimeStatus().ordinary_pool.used_slots).toBe(0);
  });

  it('isolates faults (throw, hang timeout, crash after ack, exit-without-done, late IPC) while source B & DB stay healthy and A rebuilds', async () => {
    const { stateDir, repo, pool, scheduler } = createHarness({
      ordinaryMaxSlots: 2,
      refreshTimeoutMs: 450,
      cancelTimeoutMs: 200,
    });

    const subA = repo.createSubscription({
      name: '故障来源A',
      interval_s: 300,
      queries: [{ source_id: 'test-a', kind: 'feed', params: { tag: 'fault' } }],
    });
    const subB = repo.createSubscription({
      name: '健康来源B',
      interval_s: 300,
      queries: [{ source_id: 'test-b', kind: 'feed', params: { tag: 'ok' } }],
    });
    const qA = subA.queries[0].id;
    const qB = subB.queries[0].id;

    // Establish initial baseline checkpoint for A & B
    writeSourceScenario(stateDir, 'test-a', {
      steps: [
        {
          id: 'a-base',
          batches: [{ batch: { number: 1, scanned: 0, items: [] } }],
          result: { type: 'done', coverage: 'checkpoint', checkpoint: { cursor: 'v1' } },
        },
      ],
    });
    writeSourceScenario(stateDir, 'test-b', {
      steps: [
        {
          id: 'b-base',
          batches: [{ batch: { number: 1, scanned: 0, items: [] } }],
          result: { type: 'done', coverage: 'end', checkpoint: null },
        },
      ],
    });
    await scheduler.triggerQuery(qA);
    await scheduler.triggerQuery(qB);
    await pool.waitForIdle();

    const initialASuccess = repo.getQueryView(qA)!.last_success_at!;
    expect(repo.getQueryView(qA)!.checkpoint).toEqual({ cursor: 'v1' });

    // 1) Throw uncaught JS error on A while B succeeds
    writeSourceScenario(stateDir, 'test-a', {
      steps: [
        {
          id: 'a-throw',
          throw_error: '模拟解析抛出未捕获异常',
        },
      ],
    });
    writeSourceScenario(stateDir, 'test-b', {
      steps: [
        {
          id: 'b-ok-1',
          batches: [
            {
              batch: {
                number: 1,
                scanned: 1,
                items: [
                  {
                    id: 'test-b:w7',
                    refs: [
                      {
                        id: 'main',
                        title: '潮汐图谱',
                        key: { namespace: 'catalog.gallery', value: '0007' },
                      },
                    ],
                  },
                ],
              },
            },
          ],
          result: { type: 'done', coverage: 'end', checkpoint: null },
        },
      ],
    });
    await scheduler.triggerQuery(qA);
    await scheduler.triggerQuery(qB);
    await pool.waitForIdle();

    expect(repo.getQueryView(qA)!.last_refresh?.status).toBe('failed');
    expect(repo.getQueryView(qA)!.last_refresh?.error_code).toBe('internal_error');
    expect(repo.getQueryView(qA)!.last_success_at).toBe(initialASuccess);
    expect(repo.getQueryView(qA)!.checkpoint).toEqual({ cursor: 'v1' });
    expect(repo.getQueryView(qB)!.last_refresh?.status).toBe('ok');

    // 2) Hang past refreshTimeoutMs on A after batch 1 ack while B completes AND DB can mark W7 read!
    writeSourceScenario(stateDir, 'test-a', {
      steps: [
        {
          id: 'a-hang',
          ignore_cancel: true,
          batches: [
            {
              batch: {
                number: 1,
                scanned: 1,
                items: [
                  {
                    id: 'test-a:hang-batch1',
                    refs: [{ id: 'main', title: '卡死前已提交批次' }],
                  },
                ],
              },
              hang_after_ack: true,
              ignore_cancel: true,
            },
          ],
        },
      ],
    });
    writeSourceScenario(stateDir, 'test-b', {
      steps: [
        {
          id: 'b-ok-2',
          batches: [{ batch: { number: 1, scanned: 0, items: [] } }],
          result: { type: 'done', coverage: 'end', checkpoint: null },
        },
      ],
    });

    const trigHangA = await scheduler.triggerQuery(qA);
    const trigOkB = await scheduler.triggerQuery(qB);
    expect(trigHangA.result.outcome).toBe('started');
    expect(trigOkB.result.outcome).toBe('started');

    // Wait for B to complete while A is still hung, and mark W7 read via main DB!
    await pool.waitForRefresh(trigOkB.result.refresh_id!);
    expect(repo.getQueryView(qB)!.last_refresh?.status).toBe('ok');
    const w7 = repo.listInbox({ filter: 'all' }).items.find((w) => w.title === '潮汐图谱')!;
    const marked = repo.markWorkRead(w7.id);
    expect(marked?.is_unread).toBe(false);

    await pool.waitForIdle();
    const viewAfterHang = repo.getQueryView(qA)!;
    expect(viewAfterHang.last_refresh?.status).toBe('failed');
    expect(viewAfterHang.last_refresh?.error_code).toBe('timeout');
    expect(viewAfterHang.last_refresh?.batches).toBe(1);
    expect(viewAfterHang.last_success_at).toBe(initialASuccess);
    expect(viewAfterHang.checkpoint).toEqual({ cursor: 'v1' });
    // Batch 1 item committed before hang stays visible!
    expect(
      repo.listInbox({ filter: 'all' }).items.some((w) => w.title === '卡死前已提交批次'),
    ).toBe(true);

    // 3) Crash (process.exit(1)) after batch 1 ack while B completes
    writeSourceScenario(stateDir, 'test-a', {
      steps: [
        {
          id: 'a-crash',
          batches: [
            {
              batch: {
                number: 1,
                scanned: 1,
                items: [
                  {
                    id: 'test-a:crash-batch1',
                    refs: [{ id: 'main', title: '崩溃前已提交批次' }],
                  },
                ],
              },
              crash_after_ack: true,
              crash_exit_code: 1,
            },
          ],
        },
      ],
    });
    writeSourceScenario(stateDir, 'test-b', {
      steps: [
        {
          id: 'b-ok-3',
          batches: [{ batch: { number: 1, scanned: 0, items: [] } }],
          result: { type: 'done', coverage: 'end', checkpoint: null },
        },
      ],
    });
    await scheduler.triggerQuery(qA);
    await scheduler.triggerQuery(qB);
    await pool.waitForIdle();

    const viewAfterCrash = repo.getQueryView(qA)!;
    expect(viewAfterCrash.last_refresh?.status).toBe('failed');
    expect(viewAfterCrash.last_refresh?.error_code).toBe('worker_crashed');
    expect(viewAfterCrash.last_refresh?.batches).toBe(1);
    expect(viewAfterCrash.last_success_at).toBe(initialASuccess);
    expect(viewAfterCrash.checkpoint).toEqual({ cursor: 'v1' });
    expect(
      repo.listInbox({ filter: 'all' }).items.some((w) => w.title === '崩溃前已提交批次'),
    ).toBe(true);
    expect(repo.getQueryView(qB)!.last_refresh?.status).toBe('ok');

    // 4) Exit cleanly (code 0) WITHOUT sending 'done' -> MUST NOT advance checkpoint!
    writeSourceScenario(stateDir, 'test-a', {
      steps: [
        {
          id: 'a-exit-no-done',
          batches: [{ batch: { number: 1, scanned: 1, items: [] } }],
          exit_without_done: true,
        },
      ],
    });
    await scheduler.triggerQuery(qA);
    await pool.waitForIdle();

    const viewAfterExit0 = repo.getQueryView(qA)!;
    expect(viewAfterExit0.last_refresh?.status).toBe('failed');
    expect(viewAfterExit0.last_refresh?.error_code).toBe('worker_crashed');
    expect(viewAfterExit0.last_success_at).toBe(initialASuccess);
    expect(viewAfterExit0.checkpoint).toEqual({ cursor: 'v1' });

    // 5) Late IPC messages from cancelled/invalidated refresh are strictly ignored!
    writeSourceScenario(stateDir, 'test-a', {
      steps: [
        {
          id: 'a-cancel-with-late-done',
          initial_delay_ms: 800,
          late_message_trigger: 'on_cancel',
          late_message_after_ms: 40,
          late_message: {
            type: 'done',
            coverage: 'checkpoint',
            checkpoint: { cursor: 'BOGUS_LATE' },
          },
          batches: [{ batch: { number: 1, scanned: 0, items: [] } }],
          result: { type: 'done', coverage: 'checkpoint', checkpoint: { cursor: 'BOGUS' } },
        },
        {
          id: 'a-rebuild-ok',
          batches: [
            {
              batch: {
                number: 1,
                scanned: 1,
                items: [
                  {
                    id: 'test-a:recovered',
                    refs: [{ id: 'main', title: '重建恢复后的作品' }],
                  },
                ],
              },
            },
          ],
          result: { type: 'done', coverage: 'checkpoint', checkpoint: { cursor: 'v2' } },
        },
      ],
    });

    const trigCancel = await scheduler.triggerQuery(qA);
    expect(trigCancel.result.outcome).toBe('started');
    await waitForCondition(() => pool.getProcessState('test-a') === 'busy', 4_000);
    await pool.cancelRefresh(trigCancel.result.refresh_id!, '测试取消');
    // Wait for late IPC done message (40ms) to arrive and be dropped
    await new Promise((r) => setTimeout(r, 150));

    const viewAfterLate = repo.getQueryView(qA)!;
    expect(viewAfterLate.last_refresh?.status).toBe('interrupted');
    expect(viewAfterLate.last_success_at).toBe(initialASuccess);
    expect(viewAfterLate.checkpoint).toEqual({ cursor: 'v1' });

    // 6) Next refresh rebuilds/recovers A cleanly and advances checkpoint to v2
    const trigRecover = await scheduler.triggerQuery(qA);
    expect(trigRecover.result.outcome).toBe('started');
    await pool.waitForIdle();

    const viewRecovered = repo.getQueryView(qA)!;
    expect(viewRecovered.last_refresh?.status).toBe('ok');
    expect(viewRecovered.checkpoint).toEqual({ cursor: 'v2' });
    expect(viewRecovered.last_success_at).toBeGreaterThan(initialASuccess);
  });

  it('dedicated bulletin process bypasses full ordinary pool, preserves shared account connection on single cancel, stays resident while active, releases when paused/idle, and shows status without spawning after restart', async () => {
    const stateDir = makeTempDir();
    const { db, repo, pool, scheduler } = createHarness(
      {
        ordinaryMaxSlots: 2,
        ordinaryIdleTtlMs: 180,
      },
      stateDir,
    );

    const subOrdA = repo.createSubscription({
      name: '普通占用A',
      interval_s: 300,
      queries: [{ source_id: 'test-a', kind: 'feed', params: { tag: 'hold' } }],
    });
    const subOrdB = repo.createSubscription({
      name: '普通占用B',
      interval_s: 300,
      queries: [{ source_id: 'test-b', kind: 'feed', params: { tag: 'hold' } }],
    });

    writeSourceScenario(stateDir, 'test-a', {
      steps: [
        {
          id: 'hold-a',
          initial_delay_ms: 900,
          batches: [{ batch: { number: 1, scanned: 0, items: [] } }],
          result: { type: 'done', coverage: 'end', checkpoint: null },
        },
      ],
    });
    writeSourceScenario(stateDir, 'test-b', {
      steps: [
        {
          id: 'hold-b',
          initial_delay_ms: 900,
          batches: [{ batch: { number: 1, scanned: 0, items: [] } }],
          result: { type: 'done', coverage: 'end', checkpoint: null },
        },
      ],
    });

    // Occupy 100% of ordinary pool (2/2)
    await scheduler.triggerQuery(subOrdA.queries[0].id);
    await scheduler.triggerQuery(subOrdB.queries[0].id);
    expect(pool.getRuntimeStatus().ordinary_pool.used_slots).toBe(2);

    // Auth & refresh dedicated `bulletin` WHILE ordinary pool is 100% full!
    const authStart = await pool.startAuth('bulletin', 'shared-acc');
    expect(authStart.status).toBe('pending_input');
    const authDone = await pool.submitAuth('bulletin', authStart.session_id, '246810');
    expect(authDone.status).toBe('ready');

    const subCh1 = repo.createSubscription({
      name: '共享账号频道1',
      interval_s: 300,
      queries: [
        {
          source_id: 'bulletin',
          account_ref: 'shared-acc',
          kind: 'channel',
          params: { channel: 'harbor-watch' },
        },
      ],
    });
    const subCh2 = repo.createSubscription({
      name: '共享账号频道2',
      interval_s: 300,
      queries: [
        {
          source_id: 'bulletin',
          account_ref: 'shared-acc',
          kind: 'channel',
          params: { channel: 'reef-notes' },
        },
      ],
    });
    const qCh1 = subCh1.queries[0].id;
    const qCh2 = subCh2.queries[0].id;

    writeSourceScenario(stateDir, 'bulletin', {
      steps: [
        {
          id: 'ch1-first',
          match: { params: { channel: 'harbor-watch' } },
          batches: [{ batch: { number: 1, scanned: 0, items: [] } }],
          result: { type: 'done', coverage: 'checkpoint', checkpoint: { after_id: '10' } },
        },
        {
          id: 'ch1-cancellable',
          match: { params: { channel: 'harbor-watch' } },
          initial_delay_ms: 2_000,
          batches: [{ batch: { number: 1, scanned: 0, items: [] } }],
          result: { type: 'done', coverage: 'checkpoint', checkpoint: { after_id: '11' } },
        },
        {
          id: 'ch2-after-cancel',
          match: { params: { channel: 'reef-notes' } },
          batches: [{ batch: { number: 1, scanned: 0, items: [] } }],
          result: { type: 'done', coverage: 'checkpoint', checkpoint: { after_id: '20' } },
        },
      ],
    });

    const rCh1 = await scheduler.triggerQuery(qCh1);
    expect(rCh1.result.outcome).toBe('started');
    await pool.waitForRefresh(rCh1.result.refresh_id!);
    // Ordinary pool STILL busy while bulletin already finished!
    expect(pool.getRuntimeStatus().ordinary_pool.used_slots).toBe(2);

    // Start slow refresh on ch1, cancel ONLY ch1's refresh, then run ch2 -> SAME pid AND SAME connection_id!
    const rCh1Slow = await scheduler.triggerQuery(qCh1);
    expect(rCh1Slow.result.outcome).toBe('started');
    await waitForCondition(() => pool.getProcessState('bulletin') === 'busy', 4_000);
    await pool.cancelRefresh(rCh1Slow.result.refresh_id!, '取消单次频道刷新');

    const rCh2 = await scheduler.triggerQuery(qCh2);
    expect(rCh2.result.outcome).toBe('started');
    await pool.waitForRefresh(rCh2.result.refresh_id!);

    const traceBulletin = readSourceScenarioTrace(stateDir, 'bulletin');
    expect(traceBulletin).toHaveLength(3);
    expect(traceBulletin[1].cancelled).toBe(true);
    expect(traceBulletin[0].pid).toBe(traceBulletin[2].pid);
    expect(traceBulletin[0].connection_id).toBeTruthy();
    expect(traceBulletin[0].connection_id).toBe(traceBulletin[2].connection_id);

    // Wait past ordinaryIdleTtlMs (180ms): ordinary workers get evicted, dedicated `bulletin` STAYS RESIDENT!
    await pool.waitForIdle();
    await waitForCondition(
      () => pool.getRuntimeStatus().ordinary_pool.used_slots === 0,
      4_000,
    );
    await new Promise((r) => setTimeout(r, 250));
    expect(pool.getProcessState('bulletin')).toBe('idle');
    expect(pool.getRuntimeStatus().dedicated_processes).toHaveLength(1);
    const dedicatedPid = pool.getRuntimeStatus().dedicated_processes[0].pid!;

    // Disable all bulletin subscriptions -> dedicated process releases cleanly while preserving account_state & session file!
    const u1 = repo.updateSubscription(subCh1.id, { enabled: false });
    await scheduler.handleInterruptedRefreshes(u1.interruptedRefreshIds, u1.affectedSourceIds);
    // Still 1 active subscription (subCh2) -> still resident!
    expect(pool.getProcessState('bulletin')).toBe('idle');

    const u2 = repo.updateSubscription(subCh2.id, { enabled: false });
    await scheduler.handleInterruptedRefreshes(u2.interruptedRefreshIds, u2.affectedSourceIds);

    await waitForCondition(
      () => pool.getProcessState('bulletin') === 'stopped',
      4_000,
    );
    expect(isPidAlive(dedicatedPid)).toBe(false);
    expect(repo.getAccountState('bulletin', 'shared-acc')?.auth_status).toBe('ready');
    expect(fs.existsSync(getBulletinSessionPath(stateDir, 'shared-acc'))).toBe(true);

    // Simulate restart + expired auth: Web/API sees persisted auth status WITHOUT spawning process!
    await pool.shutdown();
    db.close();

    const restarted = createHarness({}, stateDir);
    const sourcesBeforeExpire = restarted.repo.listSources(
      (id) => restarted.pool.getProcessState(id),
      (sid, acc) => restarted.pool.getActiveAuthSession(sid, acc),
    );
    const bltReady = sourcesBeforeExpire.find((s) => s.descriptor.id === 'bulletin')!;
    expect(bltReady.process_state).toBe('stopped');
    expect(bltReady.accounts[0]?.auth_status).toBe('ready');
    expect(restarted.pool.getRuntimeStatus().dedicated_processes).toEqual([]);

    restarted.repo.upsertAccountAuthStatus('bulletin', 'shared-acc', 'auth_required');
    const sourcesExpired = restarted.repo.listSources((id) =>
      restarted.pool.getProcessState(id),
    );
    const bltExpired = sourcesExpired.find((s) => s.descriptor.id === 'bulletin')!;
    expect(bltExpired.process_state).toBe('stopped');
    expect(bltExpired.accounts[0]?.auth_status).toBe('auth_required');
    expect(restarted.pool.getRuntimeStatus().dedicated_processes).toEqual([]);
  });

  it('enforces account, query, and source rate-limit scopes (including blocking already-queued sibling and surviving restart)', async () => {
    const stateDir = makeTempDir();
    let harness = createHarness({ ordinaryMaxSlots: 2 }, stateDir);

    // Auth two accounts on bulletin
    const a1Start = await harness.pool.startAuth('bulletin', 'acc-alpha');
    await harness.pool.submitAuth('bulletin', a1Start.session_id, '246810');
    const a2Start = await harness.pool.startAuth('bulletin', 'acc-beta');
    await harness.pool.submitAuth('bulletin', a2Start.session_id, '246810');

    const subAlpha1 = harness.repo.createSubscription({
      name: 'Alpha-Ch1',
      interval_s: 300,
      queries: [
        {
          source_id: 'bulletin',
          account_ref: 'acc-alpha',
          kind: 'channel',
          params: { channel: 'alpha-1' },
        },
      ],
    });
    const subAlpha2 = harness.repo.createSubscription({
      name: 'Alpha-Ch2',
      interval_s: 300,
      queries: [
        {
          source_id: 'bulletin',
          account_ref: 'acc-alpha',
          kind: 'channel',
          params: { channel: 'alpha-2' },
        },
      ],
    });
    const subBeta1 = harness.repo.createSubscription({
      name: 'Beta-Ch1',
      interval_s: 300,
      queries: [
        {
          source_id: 'bulletin',
          account_ref: 'acc-beta',
          kind: 'channel',
          params: { channel: 'beta-1' },
        },
      ],
    });
    const subBeta2 = harness.repo.createSubscription({
      name: 'Beta-Ch2',
      interval_s: 300,
      queries: [
        {
          source_id: 'bulletin',
          account_ref: 'acc-beta',
          kind: 'channel',
          params: { channel: 'beta-2' },
        },
      ],
    });

    const qAlpha1 = subAlpha1.queries[0].id;
    const qAlpha2 = subAlpha2.queries[0].id;
    const qBeta1 = subBeta1.queries[0].id;
    const qBeta2 = subBeta2.queries[0].id;

    // 1) Account-scoped limit on acc-alpha blocks ALREADY-QUEUED sibling alpha-2, while acc-beta runs!
    writeSourceScenario(stateDir, 'bulletin', {
      steps: [
        {
          id: 'alpha1-limited',
          match: { params: { channel: 'alpha-1' } },
          initial_delay_ms: 120,
          result: {
            type: 'error',
            code: 'limited',
            scope: 'account',
            retry_after_s: 120,
            message: 'HTTP 429 账号限流',
          },
        },
        {
          id: 'alpha2-should-not-run',
          match: { params: { channel: 'alpha-2' } },
          batches: [{ batch: { number: 1, scanned: 0, items: [] } }],
          result: { type: 'done', coverage: 'end', checkpoint: null },
        },
        {
          id: 'beta1-ok',
          match: { params: { channel: 'beta-1' } },
          batches: [{ batch: { number: 1, scanned: 0, items: [] } }],
          result: { type: 'done', coverage: 'end', checkpoint: null },
        },
      ],
    });

    const t1 = await harness.scheduler.triggerQuery(qAlpha1);
    const t2 = await harness.scheduler.triggerQuery(qAlpha2); // Queued behind alpha-1!
    const t3 = await harness.scheduler.triggerQuery(qBeta1); // Queued behind alpha-2!
    expect(t1.result.outcome).toBe('started');
    expect(t2.result.outcome).toBe('queued');
    expect(t3.result.outcome).toBe('queued');

    await harness.pool.waitForIdle();

    const trace = readSourceScenarioTrace(stateDir, 'bulletin');
    expect(trace.map((e) => e.step_id)).toEqual(['alpha1-limited', 'beta1-ok']);
    expect(harness.repo.getQueryView(qAlpha2)!.last_refresh).toBeNull();
    expect(harness.repo.getQueryView(qBeta1)!.last_refresh?.status).toBe('ok');

    // Manual trigger on alpha-2 is blocked
    const manualBlocked = await harness.scheduler.triggerQuery(qAlpha2);
    expect(manualBlocked.result.outcome).toBe('rate_limited');

    // Restart server (shutdown pool + reopen DB + new pool) -> alpha-2 STILL blocked, beta STILL runs!
    await harness.pool.shutdown();
    harness.db.close();
    harness = createHarness({ ordinaryMaxSlots: 2 }, stateDir);

    const afterRestartBlocked = await harness.scheduler.triggerQuery(qAlpha2);
    expect(afterRestartBlocked.result.outcome).toBe('rate_limited');

    // 2) Query-scoped limit on beta-1 blocks ONLY beta-1; sibling beta-2 on SAME acc-beta runs!
    writeSourceScenario(stateDir, 'bulletin', {
      steps: [
        {
          id: 'beta1-query-limited',
          match: { params: { channel: 'beta-1' } },
          result: {
            type: 'error',
            code: 'limited',
            scope: 'query',
            retry_after_s: 120,
            message: '单频道受限',
          },
        },
        {
          id: 'beta2-sibling-ok',
          match: { params: { channel: 'beta-2' } },
          batches: [{ batch: { number: 1, scanned: 0, items: [] } }],
          result: { type: 'done', coverage: 'end', checkpoint: null },
        },
      ],
    });

    await harness.scheduler.triggerQuery(qBeta1);
    await harness.pool.waitForIdle();

    expect((await harness.scheduler.triggerQuery(qBeta1)).result.outcome).toBe(
      'rate_limited',
    );
    const beta2Run = await harness.scheduler.triggerQuery(qBeta2);
    expect(beta2Run.result.outcome).toBe('started');
    await harness.pool.waitForIdle();
    expect(harness.repo.getQueryView(qBeta2)!.last_refresh?.status).toBe('ok');

    // 3) Source-scoped limit on test-a blocks ALL test-a queries while test-b runs normally!
    const subTestA1 = harness.repo.createSubscription({
      name: 'A-1',
      interval_s: 300,
      queries: [{ source_id: 'test-a', kind: 'feed', params: { tag: 'x1' } }],
    });
    const subTestA2 = harness.repo.createSubscription({
      name: 'A-2',
      interval_s: 300,
      queries: [{ source_id: 'test-a', kind: 'feed', params: { tag: 'x2' } }],
    });
    const subTestB = harness.repo.createSubscription({
      name: 'B-1',
      interval_s: 300,
      queries: [{ source_id: 'test-b', kind: 'feed', params: { tag: 'y1' } }],
    });

    writeSourceScenario(stateDir, 'test-a', {
      steps: [
        {
          id: 'source-limited',
          result: {
            type: 'error',
            code: 'limited',
            scope: 'source',
            retry_after_s: 120,
            message: 'HTTP 403 来源级限流',
          },
        },
      ],
    });
    writeSourceScenario(stateDir, 'test-b', {
      steps: [
        {
          id: 'b-unaffected',
          batches: [{ batch: { number: 1, scanned: 0, items: [] } }],
          result: { type: 'done', coverage: 'end', checkpoint: null },
        },
      ],
    });

    await harness.scheduler.triggerQuery(subTestA1.queries[0].id);
    await harness.pool.waitForIdle();

    expect(
      (await harness.scheduler.triggerQuery(subTestA1.queries[0].id)).result.outcome,
    ).toBe('rate_limited');
    expect(
      (await harness.scheduler.triggerQuery(subTestA2.queries[0].id)).result.outcome,
    ).toBe('rate_limited');

    const bRes = await harness.scheduler.triggerQuery(subTestB.queries[0].id);
    expect(bRes.result.outcome).toBe('started');
    await harness.pool.waitForIdle();
    expect(harness.repo.getQueryView(subTestB.queries[0].id)!.last_refresh?.status).toBe(
      'ok',
    );
  });

  it('classifies all error codes (auth_required, confirmation_required, limited, unreachable, parse_failed, invalid_query, invalid_checkpoint) vs valid empty list', async () => {
    const { stateDir, repo, pool, scheduler } = createHarness();

    // Account-based errors on bulletin
    const start = await pool.startAuth('bulletin', 'err-acc');
    await pool.submitAuth('bulletin', start.session_id, '246810');
    const subBlt = repo.createSubscription({
      name: '错误分类-简报',
      interval_s: 300,
      queries: [
        {
          source_id: 'bulletin',
          account_ref: 'err-acc',
          kind: 'channel',
          params: { channel: 'err-chan' },
        },
      ],
    });
    const qBlt = subBlt.queries[0].id;

    // 1) auth_required
    writeSourceScenario(stateDir, 'bulletin', {
      steps: [
        {
          result: {
            type: 'error',
            code: 'auth_required',
            scope: 'account',
            message: '会话过期，请重新授权',
          },
        },
      ],
    });
    await scheduler.triggerQuery(qBlt);
    await pool.waitForIdle();
    expect(repo.getQueryView(qBlt)!.last_refresh?.error_code).toBe('auth_required');
    expect(repo.getAccountState('bulletin', 'err-acc')?.auth_status).toBe(
      'auth_required',
    );

    // Re-ready account to test confirmation_required
    repo.upsertAccountAuthStatus('bulletin', 'err-acc', 'ready');
    writeSourceScenario(stateDir, 'bulletin', {
      steps: [
        {
          result: {
            type: 'error',
            code: 'confirmation_required',
            scope: 'account',
            message: '需要二次确认',
          },
        },
      ],
    });
    await scheduler.triggerQuery(qBlt);
    await pool.waitForIdle();
    expect(repo.getQueryView(qBlt)!.last_refresh?.error_code).toBe(
      'confirmation_required',
    );
    expect(repo.getAccountState('bulletin', 'err-acc')?.auth_status).toBe(
      'confirmation_required',
    );

    // Public errors on test-a: limited (403/429), unreachable, parse_failed (200 login page), invalid_query, invalid_checkpoint
    const subPub = repo.createSubscription({
      name: '错误分类-公开',
      interval_s: 300,
      queries: [{ source_id: 'test-a', kind: 'feed', params: { tag: 'err' } }],
    });
    const qPub = subPub.queries[0].id;

    const publicErrors: Array<{ code: ErrorCode; message: string }> = [
      { code: 'limited', message: 'HTTP 403 访问受限' },
      { code: 'unreachable', message: '上游连接超时不可达' },
      { code: 'parse_failed', message: 'HTTP 200 返回登录页 HTML 而非列表结构' },
      { code: 'invalid_query', message: '查询条件不受支持' },
      { code: 'invalid_checkpoint', message: '无法识别旧进度格式' },
    ];

    for (const errCase of publicErrors) {
      writeSourceScenario(stateDir, 'test-a', {
        steps: [
          {
            result: {
              type: 'error',
              code: errCase.code,
              scope: 'query',
              message: errCase.message,
            },
          },
        ],
      });
      await scheduler.triggerQuery(qPub);
      await pool.waitForIdle();
      const qv = repo.getQueryView(qPub)!;
      expect(qv.last_refresh?.status).toBe('failed');
      expect(qv.last_refresh?.error_code).toBe(errCase.code);
      expect(qv.last_success_at).toBeNull();
    }

    // Contrast: valid empty list -> status 'ok' and last_success_at advances!
    writeSourceScenario(stateDir, 'test-a', {
      steps: [
        {
          batches: [{ batch: { number: 1, scanned: 0, items: [] } }],
          result: { type: 'done', coverage: 'window', checkpoint: null },
        },
      ],
    });
    await scheduler.triggerQuery(qPub);
    await pool.waitForIdle();
    const qvEmptyOk = repo.getQueryView(qPub)!;
    expect(qvEmptyOk.last_refresh?.status).toBe('ok');
    expect(qvEmptyOk.last_refresh?.batches).toBe(1);
    expect(qvEmptyOk.last_refresh?.scanned).toBe(0);
    expect(qvEmptyOk.last_success_at).not.toBeNull();
  });

  it('leaves zero orphan child processes after pool.shutdown() and after abnormal main exit (IPC disconnect)', async () => {
    const { stateDir, repo, pool, scheduler } = createHarness();

    const subA = repo.createSubscription({
      name: '清理检查A',
      interval_s: 300,
      queries: [{ source_id: 'test-a', kind: 'feed', params: { tag: 'cleanup' } }],
    });
    const auth = await pool.startAuth('bulletin', 'cleanup-acc');
    await pool.submitAuth('bulletin', auth.session_id, '246810');
    const subB = repo.createSubscription({
      name: '清理检查B',
      interval_s: 300,
      queries: [
        {
          source_id: 'bulletin',
          account_ref: 'cleanup-acc',
          kind: 'channel',
          params: { channel: 'harbor-watch' },
        },
      ],
    });

    await scheduler.triggerQuery(subA.queries[0].id);
    await scheduler.triggerQuery(subB.queries[0].id);
    await pool.waitForIdle();

    const status = pool.getRuntimeStatus();
    const pids = [
      ...status.ordinary_pool.slots.map((s) => s.pid),
      ...status.dedicated_processes.map((s) => s.pid),
    ].filter((pid): pid is number => typeof pid === 'number');
    expect(pids.length).toBeGreaterThanOrEqual(2);
    for (const pid of pids) {
      expect(isPidAlive(pid)).toBe(true);
    }

    await pool.shutdown();
    for (const pid of pids) {
      expect(isPidAlive(pid)).toBe(false);
    }

    // Also test abnormal parent exit (SIGKILL): worker grandchild MUST exit cleanly on IPC disconnect!
    const crashDir = makeTempDir();
    const workerEntryTs = path.resolve(
      process.cwd(),
      'packages/server/src/pool/worker-entry.ts',
    );
    const parentScript = `
      import { fork } from 'node:child_process';
      import { createRequire } from 'node:module';
      import { pathToFileURL } from 'node:url';
      const req = createRequire(import.meta.url);
      const tsxUrl = pathToFileURL(req.resolve('tsx')).href;
      const child = fork(${JSON.stringify(workerEntryTs)}, [], {
        execArgv: ['--import', tsxUrl],
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      });
      child.on('message', (msg) => {
        if (msg && msg.type === 'ready') {
          process.stdout.write(String(msg.pid) + '\\n');
        }
      });
      child.send({
        type: 'init',
        source_id: 'catalog',
        state_dir: ${JSON.stringify(crashDir)},
      });
      setInterval(() => {}, 1000);
    `;

    const parent = spawn(process.execPath, ['--input-type=module', '-e', parentScript], {
      cwd: path.resolve(process.cwd(), 'packages/server'),
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let grandchildPid = 0;
    try {
      grandchildPid = await new Promise<number>((resolve, reject) => {
        let out = '';
        let err = '';
        const timer = setTimeout(() => {
          reject(new Error(`Timed out waiting for grandchild ready. stderr=${err}`));
        }, 10_000);
        parent.stdout.on('data', (chunk: Buffer) => {
          out += chunk.toString('utf8');
          const line = out.trim();
          if (/^\d+$/.test(line)) {
            clearTimeout(timer);
            resolve(Number(line));
          }
        });
        parent.stderr.on('data', (chunk: Buffer) => {
          err += chunk.toString('utf8');
        });
        parent.on('exit', (code) => {
          clearTimeout(timer);
          reject(new Error(`Parent exited early code=${code} stderr=${err}`));
        });
      });

      expect(grandchildPid).toBeGreaterThan(0);
      expect(isPidAlive(grandchildPid)).toBe(true);

      // Abruptly SIGKILL the parent -> grandchild receives IPC 'disconnect' and exits!
      parent.kill('SIGKILL');
      await waitForCondition(() => !isPidAlive(grandchildPid), 5_000);
      expect(isPidAlive(grandchildPid)).toBe(false);
    } finally {
      if (parent.exitCode === null && parent.signalCode === null) {
        parent.kill('SIGKILL');
      }
      if (grandchildPid > 0 && isPidAlive(grandchildPid)) {
        try {
          process.kill(grandchildPid, 'SIGKILL');
        } catch {
          // already gone
        }
      }
    }
  });
});
