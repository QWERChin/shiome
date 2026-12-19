import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  ApiErrorResponse,
  AuthResponse,
  DemoWorldStateResponse,
  HealthResponse,
  InboxResponse,
  MarkWorksReadResponse,
  ReadonlySummaryResponse,
  ReviewDecisionResponse,
  ReviewsListResponse,
  RuntimeStatusResponse,
  SourcesListResponse,
  SubscriptionResponse,
  SubscriptionsListResponse,
  TriggerSubscriptionRefreshResponse,
  WorkActionResponse,
} from '../packages/shared/src/index.js';
import { BUILTIN_SOURCES } from '../packages/sources/src/index.js';
import {
  TEST_ARCHIVE_DESCRIPTOR,
  writeSourceScenario,
} from '../packages/sources/src/testing.js';
import {
  createShiomeApp,
  InstanceLock,
  InstanceLockError,
  type ShiomeApp,
} from '../packages/server/src/index.js';

const openApps: ShiomeApp[] = [];
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shiome-test-e2e-'));
  tempDirs.push(dir);
  return dir;
}

async function createTrackedApp(
  opts: Parameters<typeof createShiomeApp>[0],
): Promise<ShiomeApp> {
  const app = await createShiomeApp({
    host: '127.0.0.1',
    port: 0,
    autoStartScheduler: false,
    ...opts,
  });
  openApps.push(app);
  return app;
}

async function httpJson<T>(
  baseUrl: string,
  method: string,
  pathname: string,
  body?: unknown,
): Promise<{ status: number; data: T }> {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers:
      body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = (await res.json()) as T;
  return { status: res.status, data };
}

afterEach(async () => {
  while (openApps.length > 0) {
    const shiome = openApps.pop();
    if (shiome) {
      await shiome.close();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Full Fastify server, HTTP API, static UI, instance lock, restart & 3rd test source', () => {
  it('starts cleanly on an empty DB with 0 subscriptions, 0 works, stopped built-in sources, 0 spawned workers, and serves built Web UI', async () => {
    const stateDir = makeTempDir();
    const shiome = await createTrackedApp({ stateDir });
    const { url } = await shiome.start();

    const health = await httpJson<HealthResponse>(url, 'GET', '/api/health');
    expect(health.status).toBe(200);
    expect(health.data.ok).toBe(true);

    const subs = await httpJson<SubscriptionsListResponse>(
      url,
      'GET',
      '/api/subscriptions',
    );
    expect(subs.status).toBe(200);
    expect(subs.data.subscriptions).toEqual([]);

    const inbox = await httpJson<InboxResponse>(
      url,
      'GET',
      '/api/inbox?filter=all',
    );
    expect(inbox.status).toBe(200);
    expect(inbox.data.items).toEqual([]);
    expect(inbox.data.total).toBe(0);
    expect(inbox.data.counts).toEqual({
      unread: 0,
      new_total: 0,
      baseline: 0,
      all: 0,
      pending_reviews: 0,
    });

    const sources = await httpJson<SourcesListResponse>(
      url,
      'GET',
      '/api/sources',
    );
    expect(sources.status).toBe(200);
    const sourceIds = sources.data.sources.map((s) => s.descriptor.id);
    expect(sourceIds).toEqual(BUILTIN_SOURCES.map((s) => s.id));
    expect(sourceIds).toHaveLength(20);
    expect(sourceIds).toContain('mangadex');
    expect(sourceIds).toContain('gigaviewer');
    expect(sourceIds).toContain('bangumi');
    expect(sourceIds).toContain('catalog');
    expect(sourceIds).toContain('bulletin');
    for (const s of sources.data.sources) {
      expect(s.process_state).toBe('stopped');
    }

    const runtime = await httpJson<RuntimeStatusResponse>(
      url,
      'GET',
      '/api/runtime',
    );
    expect(runtime.status).toBe(200);
    expect(runtime.data.ordinary_pool.used_slots).toBe(0);
    expect(runtime.data.dedicated_processes).toEqual([]);
    expect(runtime.data.active_refreshes).toEqual([]);

    // Unknown /api/* returns structured JSON 404
    const notFound = await httpJson<ApiErrorResponse>(
      url,
      'GET',
      '/api/does-not-exist',
    );
    expect(notFound.status).toBe(404);
    expect(notFound.data.error.code).toBe('NOT_FOUND');

    // Static Web UI serving when packages/web/dist exists
    const webDistIndex = path.resolve(
      process.cwd(),
      'packages/web/dist/index.html',
    );
    if (fs.existsSync(webDistIndex)) {
      const rootRes = await fetch(`${url}/`);
      expect(rootRes.status).toBe(200);
      expect(rootRes.headers.get('content-type')).toContain('text/html');
      const html = await rootRes.text();
      expect(html).toContain('Shiome');

      // SPA fallback route serves index.html
      const spaRes = await fetch(`${url}/subscriptions`);
      expect(spaRes.status).toBe(200);
      expect(spaRes.headers.get('content-type')).toContain('text/html');
    }
  });

  it('enforces single-instance lock under in-process double-acquire, 4-way multi-process IPC barrier races (empty + stale shiome.lock), normal release/exit, and abrupt SIGKILL takeover', async () => {
    const stateDir = makeTempDir();
    const shiome1 = await createTrackedApp({ stateDir });
    await shiome1.start();

    // 1) Second createShiomeApp in same process fails with InstanceLockError
    await expect(
      createShiomeApp({
        stateDir,
        host: '127.0.0.1',
        port: 0,
        autoStartScheduler: false,
      }),
    ).rejects.toBeInstanceOf(InstanceLockError);

    // 2) Second OS child process attempting InstanceLock.acquire fails with INSTANCE_LOCKED!
    const req = createRequire(import.meta.url);
    const tsxUrl = pathToFileURL(req.resolve('tsx')).href;
    const lockModuleTs = path.resolve(
      process.cwd(),
      'packages/server/src/lock.ts',
    );
    const lockModuleUrl = pathToFileURL(lockModuleTs).href;

    const singleCheckCode = `
      import { InstanceLock, InstanceLockError } from ${JSON.stringify(lockModuleUrl)};
      try {
        const lock = InstanceLock.acquire(${JSON.stringify(stateDir)});
        lock.release();
        process.stdout.write('UNEXPECTED_ACQUIRED');
        process.exit(2);
      } catch (err) {
        if (err instanceof InstanceLockError && err.code === 'INSTANCE_LOCKED') {
          process.stdout.write('LOCKED_OK');
          process.exit(0);
        }
        process.stderr.write(String(err));
        process.exit(3);
      }
    `;
    const childResult = await new Promise<{
      code: number | null;
      stdout: string;
      stderr: string;
    }>((resolve, reject) => {
      const proc = spawn(
        process.execPath,
        ['--import', tsxUrl, '--input-type=module', '-e', singleCheckCode],
        { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] },
      );
      let stdout = '';
      let stderr = '';
      proc.stdout.on('data', (d: Buffer) => {
        stdout += d.toString('utf8');
      });
      proc.stderr.on('data', (d: Buffer) => {
        stderr += d.toString('utf8');
      });
      proc.on('error', reject);
      proc.on('exit', (code) => resolve({ code, stdout, stderr }));
    });
    expect(childResult.code).toBe(0);
    expect(childResult.stdout.trim()).toBe('LOCKED_OK');

    // 3) Releasing allows immediate takeover
    await shiome1.close();
    openApps.pop();

    const directLock = InstanceLock.acquire(stateDir);
    expect(directLock.pid).toBe(process.pid);
    directLock.release();

    // 4) 4-way multi-process IPC barrier concurrency rounds (both empty dirs and pre-placed stale shiome.lock)
    //    AND verify takeover after normal release(), normal child exit, and abrupt SIGKILL crash!
    const barrierWorkerCode = `
      import { InstanceLock, InstanceLockError } from ${JSON.stringify(lockModuleUrl)};
      const dir = process.env.SHIOME_LOCK_TEST_DIR;
      let heldLock = null;
      process.on('message', (msg) => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'go') {
          try {
            heldLock = InstanceLock.acquire(dir);
            process.send({ type: 'result', status: 'acquired', pid: process.pid });
          } catch (err) {
            if (err instanceof InstanceLockError && err.code === 'INSTANCE_LOCKED') {
              process.send({ type: 'result', status: 'locked', pid: process.pid });
              process.exit(0);
            } else {
              process.send({ type: 'result', status: 'error', message: String(err) });
              process.exit(1);
            }
          }
        } else if (msg.type === 'release') {
          if (heldLock) {
            heldLock.release();
            heldLock = null;
          }
          process.send({ type: 'released' });
          process.exit(0);
        } else if (msg.type === 'exit_no_release') {
          process.exit(0);
        }
      });
      process.send({ type: 'ready' });
    `;

    type BarrierResult =
      | { status: 'acquired'; pid: number; child: ChildProcess }
      | { status: 'locked'; pid: number; child: ChildProcess }
      | { status: 'error'; message: string; child: ChildProcess };

    const runBarrierRound = async (
      dir: string,
      teardownMode: 'release' | 'exit_no_release' | 'sigkill',
    ): Promise<void> => {
      const children: ChildProcess[] = [];
      try {
        const readyPromises: Promise<void>[] = [];
        const resultPromises: Promise<BarrierResult>[] = [];

        for (let i = 0; i < 4; i += 1) {
          const child = spawn(
            process.execPath,
            ['--import', tsxUrl, '--input-type=module', '-e', barrierWorkerCode],
            {
              cwd: process.cwd(),
              env: { ...process.env, SHIOME_LOCK_TEST_DIR: dir },
              stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
            },
          );
          children.push(child);

          let resolveReady!: () => void;
          let rejectReady!: (err: Error) => void;
          readyPromises.push(
            new Promise<void>((res, rej) => {
              resolveReady = res;
              rejectReady = rej;
            }),
          );

          let resolveResult!: (r: BarrierResult) => void;
          let rejectResult!: (err: Error) => void;
          resultPromises.push(
            new Promise<BarrierResult>((res, rej) => {
              resolveResult = res;
              rejectResult = rej;
            }),
          );

          let stderr = '';
          let gotResult = false;
          child.stderr?.on('data', (d: Buffer) => {
            stderr += d.toString('utf8');
          });
          child.on('message', (msg: unknown) => {
            if (!msg || typeof msg !== 'object') return;
            const m = msg as Record<string, unknown>;
            if (m.type === 'ready') {
              resolveReady();
            } else if (m.type === 'result') {
              gotResult = true;
              if (m.status === 'acquired') {
                resolveResult({ status: 'acquired', pid: Number(m.pid), child });
              } else if (m.status === 'locked') {
                resolveResult({ status: 'locked', pid: Number(m.pid), child });
              } else {
                resolveResult({
                  status: 'error',
                  message: String(m.message ?? stderr),
                  child,
                });
              }
            }
          });
          child.on('exit', (code) => {
            if (!gotResult) {
              const err = new Error(
                `Barrier child exited before result (code=${code}): ${stderr}`,
              );
              rejectReady(err);
              rejectResult(err);
            }
          });
        }

        await Promise.all(readyPromises);
        for (const child of children) {
          child.send({ type: 'go' });
        }

        const results = await Promise.all(resultPromises);
        const winners = results.filter(
          (r): r is Extract<BarrierResult, { status: 'acquired' }> =>
            r.status === 'acquired',
        );
        const locked = results.filter((r) => r.status === 'locked');
        const errors = results.filter((r) => r.status === 'error');

        expect(errors).toEqual([]);
        expect(winners).toHaveLength(1);
        expect(locked).toHaveLength(3);

        // Verify takeover after normal release, normal child exit, or abrupt SIGKILL!
        const winner = winners[0].child;
        const winnerExit = new Promise<void>((resolve) => {
          if (winner.exitCode !== null || winner.signalCode !== null) {
            resolve();
          } else {
            winner.once('exit', () => resolve());
          }
        });

        if (teardownMode === 'release') {
          winner.send({ type: 'release' });
        } else if (teardownMode === 'exit_no_release') {
          winner.send({ type: 'exit_no_release' });
        } else {
          winner.kill('SIGKILL');
        }
        await winnerExit;

        const takeover = InstanceLock.acquire(dir);
        expect(takeover.pid).toBe(process.pid);
        takeover.release();
      } finally {
        for (const child of children) {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill('SIGKILL');
          }
        }
      }
    };

    const modes: Array<'release' | 'exit_no_release' | 'sigkill'> = [
      'release',
      'exit_no_release',
      'sigkill',
    ];
    for (let round = 0; round < 3; round += 1) {
      const emptyDir = makeTempDir();
      await runBarrierRound(emptyDir, modes[round]);

      const staleDir = makeTempDir();
      fs.writeFileSync(
        path.join(staleDir, 'shiome.lock'),
        JSON.stringify({
          pid: 999999,
          acquired_at: Date.now() - 10_000,
          token: 'stale-token',
        }),
        'utf8',
      );
      await runBarrierRound(staleDir, modes[round]);
    }
  });

  it('runs complete offline HTTP workflow across demo stages 1 -> 2 -> 3 -> 4 -> 5 (scheduled + manual, auth retry, shared read, failure recovery, backfill, review accept/reject, readonly summary)', async () => {
    const stateDir = makeTempDir();
    const shiome = await createTrackedApp({ stateDir });
    const { url } = await shiome.start();

    // 1) Auth bulletin over HTTP: wrong code -> retry -> 246810 -> ready; also test confirmation flow on second account!
    const pubAuthErr = await httpJson<ApiErrorResponse>(
      url,
      'POST',
      '/api/sources/catalog/auth/start',
      { account_ref: 'nope' },
    );
    expect(pubAuthErr.status).toBe(400);

    const authStart = await httpJson<AuthResponse>(
      url,
      'POST',
      '/api/sources/bulletin/auth/start',
      { account_ref: 'demo-account' },
    );
    expect(authStart.status).toBe(200);
    expect(authStart.data.step.status).toBe('pending_input');

    const wrongSubmit = await httpJson<AuthResponse>(
      url,
      'POST',
      `/api/sources/bulletin/auth/${authStart.data.step.session_id}/submit`,
      { input: '999999' },
    );
    expect(wrongSubmit.status).toBe(200);
    expect(wrongSubmit.data.step.status).toBe('pending_input');
    expect(wrongSubmit.data.step.error).toBeTruthy();

    const okSubmit = await httpJson<AuthResponse>(
      url,
      'POST',
      `/api/sources/bulletin/auth/${authStart.data.step.session_id}/submit`,
      { input: '246810' },
    );
    expect(okSubmit.status).toBe(200);
    expect(okSubmit.data.step.status).toBe('ready');
    expect(okSubmit.data.account.auth_status).toBe('ready');

    // Also test confirmation_required two-step flow on a secondary account
    const confStart = await httpJson<AuthResponse>(
      url,
      'POST',
      '/api/sources/bulletin/auth/start',
      { account_ref: 'confirm-account' },
    );
    const confNeed = await httpJson<AuthResponse>(
      url,
      'POST',
      `/api/sources/bulletin/auth/${confStart.data.step.session_id}/submit`,
      { input: '000000' },
    );
    expect(confNeed.data.step.status).toBe('confirmation_required');
    const confOk = await httpJson<AuthResponse>(
      url,
      'POST',
      `/api/sources/bulletin/auth/${confStart.data.step.session_id}/submit`,
      { input: 'confirm' },
    );
    expect(confOk.data.step.status).toBe('ready');

    // 2) Create Subscription A (bulletin) & Subscription B (catalog) via HTTP
    const badSub = await httpJson<ApiErrorResponse>(
      url,
      'POST',
      '/api/subscriptions',
      {
        name: '无效订阅',
        interval_s: 300,
        queries: [
          {
            source_id: 'catalog',
            kind: 'ranking',
            params: { board: 'weekly', limit_pages: 99 },
          },
        ],
      },
    );
    expect(badSub.status).toBe(400);

    const subARes = await httpJson<SubscriptionResponse>(
      url,
      'POST',
      '/api/subscriptions',
      {
        name: '港湾简报',
        interval_s: 300,
        queries: [
          {
            source_id: 'bulletin',
            account_ref: 'demo-account',
            kind: 'channel',
            params: {
              channel: 'harbor-watch',
              include_text_only: true,
              max_pages: 3,
            },
          },
        ],
      },
    );
    expect(subARes.status).toBe(201);
    const subA = subARes.data.subscription;

    const subBRes = await httpJson<SubscriptionResponse>(
      url,
      'POST',
      '/api/subscriptions',
      {
        name: '本周精选榜',
        interval_s: 300,
        queries: [
          {
            source_id: 'catalog',
            kind: 'ranking',
            params: { board: 'weekly', limit_pages: 2 },
          },
        ],
      },
    );
    expect(subBRes.status).toBe(201);
    const subB = subBRes.data.subscription;

    // 3) Stage 1 baseline via scheduled RefreshScheduler.tick()
    const world1 = await httpJson<DemoWorldStateResponse>(
      url,
      'GET',
      '/api/demo/world',
    );
    expect(world1.data.stage).toBe(1);

    const tickResults = shiome.scheduler.tick(Date.now() + 1000);
    expect(tickResults).toHaveLength(2);
    await shiome.pool.waitForIdle();

    const inbox1 = await httpJson<InboxResponse>(
      url,
      'GET',
      '/api/inbox?filter=all',
    );
    expect(inbox1.data.counts.unread).toBe(0);
    expect(inbox1.data.counts.baseline).toBe(6); // W1-W3 + #38-#40 (incl. text-only #40!)
    expect(inbox1.data.items.some((w) => w.title === '盐风短篇集')).toBe(true);

    // 4) Stage 2: Cross-source W7 + text-only unkeyed #44 via manual HTTP refresh
    await httpJson<DemoWorldStateResponse>(url, 'PUT', '/api/demo/world', {
      stage: 2,
    });
    const refA2 = await httpJson<TriggerSubscriptionRefreshResponse>(
      url,
      'POST',
      `/api/subscriptions/${subA.id}/refresh`,
    );
    const refB2 = await httpJson<TriggerSubscriptionRefreshResponse>(
      url,
      'POST',
      `/api/subscriptions/${subB.id}/refresh`,
    );
    expect(refA2.status).toBe(200);
    expect(refB2.status).toBe(200);
    await shiome.pool.waitForIdle();

    const inbox2Unread = await httpJson<InboxResponse>(
      url,
      'GET',
      '/api/inbox?filter=unread',
    );
    expect(inbox2Unread.data.counts.unread).toBe(2); // W7 + #44
    const w7 = inbox2Unread.data.items.find((w) => w.title === '潮汐图谱')!;
    const w10Draft = inbox2Unread.data.items.find(
      (w) => w.title === '静海测绘手稿',
    )!;
    expect(w7).toBeDefined();
    expect(w7.keys).toEqual([{ namespace: 'catalog.gallery', value: '0007' }]);
    expect(w7.hits.map((h) => h.subscription_id).sort()).toEqual(
      [subA.id, subB.id].sort(),
    );
    expect(w10Draft).toBeDefined();
    expect(w10Draft.keys).toEqual([]);

    // Filter by Sub A returns W7 with BOTH hit reasons; mark W7 read -> read under Sub B too!
    const inbox2SubA = await httpJson<InboxResponse>(
      url,
      'GET',
      `/api/inbox?filter=all&subscription_id=${subA.id}`,
    );
    const w7FromA = inbox2SubA.data.items.find((w) => w.id === w7.id)!;
    expect(w7FromA.hits).toHaveLength(2);

    const markW7 = await httpJson<WorkActionResponse>(
      url,
      'POST',
      `/api/works/${w7.id}/read`,
    );
    expect(markW7.status).toBe(200);
    expect(markW7.data.work.is_unread).toBe(false);

    const inbox2SubB = await httpJson<InboxResponse>(
      url,
      'GET',
      `/api/inbox?filter=all&subscription_id=${subB.id}`,
    );
    const w7FromB = inbox2SubB.data.items.find((w) => w.id === w7.id)!;
    expect(w7FromB.is_unread).toBe(false);
    expect(w7FromB.read_at).toBe(markW7.data.work.read_at);

    // Also mark unkeyed #44 read so Stage 5 backfill verifies read preservation!
    const markW10Draft = await httpJson<WorkActionResponse>(
      url,
      'POST',
      `/api/works/${w10Draft.id}/read`,
    );
    const w10ReadAt = markW10Draft.data.work.read_at!;
    expect(w10ReadAt).not.toBeNull();

    // Record last_success_at before Stage 3
    const subsBefore3 = await httpJson<SubscriptionsListResponse>(
      url,
      'GET',
      '/api/subscriptions',
    );
    const qABefore3 = subsBefore3.data.subscriptions.find((s) => s.id === subA.id)!
      .queries[0];
    const qBBefore3 = subsBefore3.data.subscriptions.find((s) => s.id === subB.id)!
      .queries[0];
    expect(qABefore3.checkpoint).toEqual({ after_id: '44' });

    // 5) Stage 3: A fails page 2 with auth_required (after batch 1 #45), B succeeds with valid empty page
    await httpJson<DemoWorldStateResponse>(url, 'PUT', '/api/demo/world', {
      stage: 3,
    });
    await httpJson(url, 'POST', `/api/subscriptions/${subA.id}/refresh`);
    await httpJson(url, 'POST', `/api/subscriptions/${subB.id}/refresh`);
    await shiome.pool.waitForIdle();

    const subsAfter3 = await httpJson<SubscriptionsListResponse>(
      url,
      'GET',
      '/api/subscriptions',
    );
    const qAAfter3 = subsAfter3.data.subscriptions.find((s) => s.id === subA.id)!
      .queries[0];
    const qBAfter3 = subsAfter3.data.subscriptions.find((s) => s.id === subB.id)!
      .queries[0];

    expect(qAAfter3.last_refresh?.status).toBe('failed');
    expect(qAAfter3.last_refresh?.error_code).toBe('auth_required');
    expect(qAAfter3.last_refresh?.batches).toBe(1);
    expect(qAAfter3.last_success_at).toBe(qABefore3.last_success_at);
    expect(qAAfter3.checkpoint).toEqual({ after_id: '44' });
    expect(qAAfter3.auth_status).toBe('auth_required');

    expect(qBAfter3.last_refresh?.status).toBe('ok');
    expect(qBAfter3.last_refresh?.scanned).toBe(0);
    expect(qBAfter3.last_success_at).toBeGreaterThanOrEqual(
      qBBefore3.last_success_at!,
    );

    // Verify GET /api/readonly/summary surfaces auth_required & failed query cleanly
    const readonly3 = await httpJson<ReadonlySummaryResponse>(
      url,
      'GET',
      '/api/readonly/summary',
    );
    expect(readonly3.status).toBe(200);
    expect(
      readonly3.data.attention_needed.auth_required_accounts.some(
        (a) => a.account_ref === 'demo-account',
      ),
    ).toBe(true);
    expect(
      readonly3.data.attention_needed.failed_queries.some(
        (q) => q.query_id === qAAfter3.id,
      ),
    ).toBe(true);
    expect(
      readonly3.data.unread_works.some((w) => w.title === '暗流速写'),
    ).toBe(true);

    // 6) Stage 4: Re-authorize demo-account & overlap recovery with newer page-2 W8
    const reAuthStart = await httpJson<AuthResponse>(
      url,
      'POST',
      '/api/sources/bulletin/auth/start',
      { account_ref: 'demo-account' },
    );
    const reAuthDone = await httpJson<AuthResponse>(
      url,
      'POST',
      `/api/sources/bulletin/auth/${reAuthStart.data.step.session_id}/submit`,
      { input: '246810' },
    );
    expect(reAuthDone.data.step.status).toBe('ready');

    await httpJson<DemoWorldStateResponse>(url, 'PUT', '/api/demo/world', {
      stage: 4,
    });
    await httpJson(url, 'POST', `/api/subscriptions/${subA.id}/refresh`);
    await httpJson(url, 'POST', `/api/subscriptions/${subB.id}/refresh`);
    await shiome.pool.waitForIdle();

    const subsAfter4 = await httpJson<SubscriptionsListResponse>(
      url,
      'GET',
      '/api/subscriptions',
    );
    const qAAfter4 = subsAfter4.data.subscriptions.find((s) => s.id === subA.id)!
      .queries[0];
    expect(qAAfter4.last_refresh?.status).toBe('ok');
    expect(qAAfter4.checkpoint).toEqual({ after_id: '46' });

    const inbox4 = await httpJson<InboxResponse>(
      url,
      'GET',
      '/api/inbox?filter=all',
    );
    const w8 = inbox4.data.items.find((w) => w.title === '远港星图')!;
    const w7After4 = inbox4.data.items.find((w) => w.id === w7.id)!;
    expect(w8).toBeDefined();
    expect(w8.is_unread).toBe(true);
    expect(w8.hits).toHaveLength(2);
    expect(w7After4.is_unread).toBe(false);
    expect(w7After4.read_at).toBe(markW7.data.work.read_at);

    // 7) Stage 5: Backfill catalog.gallery:0010 on #44 + same-title candidate review《黑潮航海志》
    await httpJson<DemoWorldStateResponse>(url, 'PUT', '/api/demo/world', {
      stage: 5,
    });
    await httpJson(url, 'POST', `/api/subscriptions/${subA.id}/refresh`);
    await httpJson(url, 'POST', `/api/subscriptions/${subB.id}/refresh`);
    await shiome.pool.waitForIdle();

    const inbox5 = await httpJson<InboxResponse>(
      url,
      'GET',
      '/api/inbox?filter=all',
    );
    // W10《静海测绘手稿》backfilled & auto-merged preserving read_at!
    const w10Matches = inbox5.data.items.filter((w) =>
      w.title.includes('静海测绘手稿'),
    );
    expect(w10Matches).toHaveLength(1);
    expect(w10Matches[0].keys).toEqual([
      { namespace: 'catalog.gallery', value: '0010' },
    ]);
    expect(w10Matches[0].hits).toHaveLength(2);
    expect(w10Matches[0].read_at).toBe(w10ReadAt);
    expect(w10Matches[0].is_unread).toBe(false);

    // Same-title candidate review for《黑潮航海志》
    const reviewsPending = await httpJson<ReviewsListResponse>(
      url,
      'GET',
      '/api/reviews?status=pending',
    );
    expect(reviewsPending.status).toBe(200);
    expect(reviewsPending.data.reviews).toHaveLength(1);
    const candidate = reviewsPending.data.reviews[0];
    expect(candidate.left.title).toBe('黑潮航海志');
    expect(candidate.right.title).toBe('黑潮航海志');
    expect(candidate.matched_fields.some((f) => f.field === 'title')).toBe(true);
    expect(candidate.conflicting_fields.some((f) => f.field === 'author')).toBe(
      true,
    );

    // Test reject endpoint first -> verify replay does NOT re-suggest
    const rejected = await httpJson<ReviewDecisionResponse>(
      url,
      'POST',
      `/api/reviews/${candidate.left_ref}/${candidate.right_ref}/reject`,
    );
    expect(rejected.status).toBe(200);
    expect(rejected.data.review.status).toBe('rejected');

    await httpJson(url, 'POST', `/api/subscriptions/${subB.id}/refresh`);
    await shiome.pool.waitForIdle();
    const pendingAfterRejectReplay = await httpJson<ReviewsListResponse>(
      url,
      'GET',
      '/api/reviews?status=pending',
    );
    expect(pendingAfterRejectReplay.data.reviews).toHaveLength(0);

    // Also test accept endpoint on a freshly surfaced candidate
    writeSourceScenario(stateDir, 'catalog', {
      steps: [
        {
          batches: [
            {
              batch: {
                number: 1,
                scanned: 1,
                items: [
                  {
                    id: 'catalog:weekly:candidate-w2',
                    published: '2026-12-13',
                    refs: [
                      {
                        id: 'main',
                        title: '灯塔守望录',
                        metadata: { author: '周岚', volume: '2' },
                      },
                    ],
                  },
                ],
              },
            },
          ],
          result: { type: 'done', coverage: 'window', checkpoint: null },
        },
      ],
    });
    await httpJson(url, 'POST', `/api/subscriptions/${subB.id}/refresh`);
    await shiome.pool.waitForIdle();

    const pendingAccept = await httpJson<ReviewsListResponse>(
      url,
      'GET',
      '/api/reviews?status=pending',
    );
    expect(pendingAccept.data.reviews).toHaveLength(1);
    const toAccept = pendingAccept.data.reviews[0];
    const accepted = await httpJson<ReviewDecisionResponse>(
      url,
      'POST',
      `/api/reviews/${toAccept.left_ref}/${toAccept.right_ref}/accept`,
    );
    expect(accepted.status).toBe(200);
    expect(accepted.data.review.status).toBe('accepted');
    expect(accepted.data.merged_into_work_id).toBeDefined();
    expect(accepted.data.removed_work_id).toBeDefined();
    expect(shiome.db.checkIntegrity()).toBe(true);
  });

  it('recovers leftover running refreshes as interrupted on restart (no immediate retry storm) while preserving state & replay idempotency', async () => {
    const stateDir = makeTempDir();
    const shiome1 = await createTrackedApp({ stateDir });
    const { url: url1 } = await shiome1.start();

    // Auth bulletin, create sub, run Stage 1 & Stage 2
    const authStart = await httpJson<AuthResponse>(
      url1,
      'POST',
      '/api/sources/bulletin/auth/start',
      { account_ref: 'demo-account' },
    );
    await httpJson<AuthResponse>(
      url1,
      'POST',
      `/api/sources/bulletin/auth/${authStart.data.step.session_id}/submit`,
      { input: '246810' },
    );
    const subRes = await httpJson<SubscriptionResponse>(
      url1,
      'POST',
      '/api/subscriptions',
      {
        name: '重启恢复订阅',
        interval_s: 600,
        queries: [
          {
            source_id: 'bulletin',
            account_ref: 'demo-account',
            kind: 'channel',
            params: { channel: 'harbor-watch' },
          },
        ],
      },
    );
    const subId = subRes.data.subscription.id;
    const queryId = subRes.data.subscription.queries[0].id;

    // Stage 1 baseline
    await httpJson(url1, 'POST', `/api/subscriptions/${subId}/refresh`);
    await shiome1.pool.waitForIdle();

    // Stage 2 incremental -> mark W7 read
    await httpJson(url1, 'PUT', '/api/demo/world', { stage: 2 });
    await httpJson(url1, 'POST', `/api/subscriptions/${subId}/refresh`);
    await shiome1.pool.waitForIdle();

    const inboxBefore = await httpJson<InboxResponse>(
      url1,
      'GET',
      '/api/inbox?filter=all',
    );
    const w7 = inboxBefore.data.items.find((w) => w.title === '潮汐图谱')!;
    const readRes = await httpJson<WorkActionResponse>(
      url1,
      'POST',
      `/api/works/${w7.id}/read`,
    );
    const savedReadAt = readRes.data.work.read_at!;
    const savedUnreadCount = (
      await httpJson<InboxResponse>(url1, 'GET', '/api/inbox?filter=all')
    ).data.counts.unread;

    // Simulate a leftover 'running' refresh right before an unclean restart
    const nowCrash = Date.now();
    shiome1.db.db
      .prepare(
        `INSERT INTO refreshes (query_id, started_at, ended_at, status, batches, scanned)
         VALUES (?, ?, NULL, 'running', 0, 0)`,
      )
      .run(queryId, nowCrash - 5000);
    // Also set next_due_at in the past so we verify recovery pushes it forward (no immediate retry storm!)
    shiome1.db.db
      .prepare(`UPDATE queries SET next_due_at = ? WHERE id = ?`)
      .run(nowCrash - 10_000, queryId);

    await shiome1.close();
    openApps.pop();

    // Restart on the same stateDir!
    const shiome2 = await createTrackedApp({ stateDir });
    const { url: url2 } = await shiome2.start();

    expect(shiome2.recoveredRefreshes).toBe(1);

    // No immediate retry storm on scheduler.tick() right after restart
    const immediateTick = shiome2.scheduler.tick(Date.now());
    expect(immediateTick).toEqual([]);

    // Persisted state intact without spawning workers!
    const runtime2 = await httpJson<RuntimeStatusResponse>(
      url2,
      'GET',
      '/api/runtime',
    );
    expect(runtime2.data.dedicated_processes).toEqual([]);
    expect(runtime2.data.ordinary_pool.used_slots).toBe(0);

    const subs2 = await httpJson<SubscriptionsListResponse>(
      url2,
      'GET',
      '/api/subscriptions',
    );
    const q2 = subs2.data.subscriptions[0].queries[0];
    expect(q2.last_refresh?.status).toBe('interrupted');
    expect(q2.last_refresh?.error_code).toBe('worker_crashed');
    expect(q2.checkpoint).toEqual({ after_id: '44' });
    expect(q2.auth_status).toBe('ready');

    // Replay manual refresh on same stage -> zero duplicate unread, W7 stays read!
    await httpJson(url2, 'POST', `/api/subscriptions/${subId}/refresh`);
    await shiome2.pool.waitForIdle();

    const inboxAfter = await httpJson<InboxResponse>(
      url2,
      'GET',
      '/api/inbox?filter=all',
    );
    expect(inboxAfter.data.counts.unread).toBe(savedUnreadCount);
    const w7After = inboxAfter.data.items.find((w) => w.id === w7.id)!;
    expect(w7After.read_at).toBe(savedReadAt);
    expect(w7After.is_unread).toBe(false);
    expect(shiome2.db.checkIntegrity()).toBe(true);
  });

  it('registers third test-only source (archive) with all 4 field types without core code changes and merges on shared key while keeping default descriptors isolated', async () => {
    // 1) Production default MUST NOT include 'archive'
    const defaultDir = makeTempDir();
    const defaultApp = await createTrackedApp({ stateDir: defaultDir });
    const { url: defaultUrl } = await defaultApp.start();
    const defaultSources = await httpJson<SourcesListResponse>(
      defaultUrl,
      'GET',
      '/api/sources',
    );
    const defaultIds = defaultSources.data.sources.map((s) => s.descriptor.id);
    expect(defaultIds).toEqual(BUILTIN_SOURCES.map((s) => s.id));
    expect(defaultIds).not.toContain('archive');
    await defaultApp.close();
    openApps.pop();

    // 2) Register TEST_ARCHIVE_DESCRIPTOR via extraDescriptors & enableTestSources
    const stateDir = makeTempDir();
    const shiome = await createTrackedApp({
      stateDir,
      extraDescriptors: [TEST_ARCHIVE_DESCRIPTOR],
      enableTestSources: true,
    });
    const { url } = await shiome.start();

    const sources = await httpJson<SourcesListResponse>(
      url,
      'GET',
      '/api/sources',
    );
    const archiveDesc = sources.data.sources.find(
      (s) => s.descriptor.id === 'archive',
    )?.descriptor;
    expect(archiveDesc).toBeDefined();
    expect(
      archiveDesc!.queries[0].fields.map((f) => f.type).sort(),
    ).toEqual(['boolean', 'integer', 'select', 'text']);

    // Validate all 4 field types via HTTP POST /api/subscriptions
    const invalidPayloads = [
      { keyword: '', shelf: 'charts', max_pages: 2, include_drafts: false }, // missing required text
      { keyword: '潮汐', shelf: 'invalid-shelf', max_pages: 2, include_drafts: false }, // invalid select
      { keyword: '潮汐', shelf: 'charts', max_pages: 99, include_drafts: false }, // out-of-range integer
      { keyword: '潮汐', shelf: 'charts', max_pages: 2, include_drafts: 'not-bool' }, // invalid boolean
    ];
    for (const badParams of invalidPayloads) {
      const res = await httpJson<ApiErrorResponse>(
        url,
        'POST',
        '/api/subscriptions',
        {
          name: '无效档案馆订阅',
          interval_s: 300,
          queries: [
            { source_id: 'archive', kind: 'collection', params: badParams },
          ],
        },
      );
      expect(res.status).toBe(400);
    }

    // Create catalog + archive subscriptions, complete baselines on Stage 1, then run Stage 2!
    const subCatalog = (
      await httpJson<SubscriptionResponse>(url, 'POST', '/api/subscriptions', {
        name: '周榜',
        interval_s: 300,
        queries: [
          { source_id: 'catalog', kind: 'ranking', params: { board: 'weekly' } },
        ],
      })
    ).data.subscription;

    const subArchive = (
      await httpJson<SubscriptionResponse>(url, 'POST', '/api/subscriptions', {
        name: '潮声馆藏-潮汐',
        interval_s: 300,
        queries: [
          {
            source_id: 'archive',
            kind: 'collection',
            params: {
              keyword: '潮汐',
              shelf: 'charts',
              max_pages: 2,
              include_drafts: true,
            },
          },
        ],
      })
    ).data.subscription;

    // Run catalog on Stage 1 baseline first, then switch to Stage 2 so catalog hits W7 as incremental!
    await httpJson(url, 'POST', `/api/subscriptions/${subCatalog.id}/refresh`);
    await shiome.pool.waitForIdle();

    await httpJson(url, 'PUT', '/api/demo/world', { stage: 2 });
    await httpJson(url, 'POST', `/api/subscriptions/${subCatalog.id}/refresh`);
    await httpJson(url, 'POST', `/api/subscriptions/${subArchive.id}/refresh`);
    await shiome.pool.waitForIdle();

    const inbox = await httpJson<InboxResponse>(
      url,
      'GET',
      '/api/inbox?filter=all',
    );
    // W7《潮汐图谱》(catalog.gallery:0007) merged across catalog + archive!
    const w7 = inbox.data.items.find((w) => w.title === '潮汐图谱')!;
    expect(w7).toBeDefined();
    expect(w7.keys).toEqual([{ namespace: 'catalog.gallery', value: '0007' }]);
    expect(w7.hits.map((h) => h.source_id).sort()).toEqual([
      'archive',
      'catalog',
    ]);
    // Archive's own entries (including draft enabled by boolean field!) are present
    expect(inbox.data.items.some((w) => w.title === '珊瑚航道图')).toBe(true);
    expect(inbox.data.items.some((w) => w.title === '港湾测深草图')).toBe(true);
    expect(shiome.db.checkIntegrity()).toBe(true);
  });

  it('bulk POST /api/works/mark-read & filtered_unread obey exact multi-filter intersection, tab safety, and pagination over HTTP', async () => {
    const stateDir = makeTempDir();
    const shiome = await createTrackedApp({ stateDir });
    const { url } = await shiome.start();

    // Authorize bulletin demo-account
    const authStart = await httpJson<AuthResponse>(
      url,
      'POST',
      '/api/sources/bulletin/auth/start',
      { account_ref: 'demo-account' },
    );
    await httpJson<AuthResponse>(
      url,
      'POST',
      `/api/sources/bulletin/auth/${authStart.data.step.session_id}/submit`,
      { input: '246810' },
    );

    // Exact browser repro: 1 subscription containing BOTH catalog/weekly AND bulletin/harbor-watch
    const combinedRes = await httpJson<SubscriptionResponse>(
      url,
      'POST',
      '/api/subscriptions',
      {
        name: '双源合订',
        interval_s: 300,
        queries: [
          {
            source_id: 'catalog',
            kind: 'ranking',
            params: { board: 'weekly', limit_pages: 2 },
          },
          {
            source_id: 'bulletin',
            account_ref: 'demo-account',
            kind: 'channel',
            params: { channel: 'harbor-watch', include_text_only: true, max_pages: 3 },
          },
        ],
      },
    );
    expect(combinedRes.status).toBe(201);
    const combinedSubId = combinedRes.data.subscription.id;

    // Stage 1 baseline -> 6 baseline works, 0 unread
    await httpJson(url, 'POST', `/api/subscriptions/${combinedSubId}/refresh`);
    await shiome.pool.waitForIdle();
    const afterStage1 = await httpJson<InboxResponse>(
      url,
      'GET',
      '/api/inbox?filter=all',
    );
    expect(afterStage1.data.counts.baseline).toBe(6);
    expect(afterStage1.data.counts.unread).toBe(0);
    expect(afterStage1.data.filtered_unread).toBe(0);

    // Stage 2 incremental -> 2 unread: 《潮汐图谱》(catalog + bulletin) & 《静海测绘手稿》(bulletin only)
    await httpJson(url, 'PUT', '/api/demo/world', { stage: 2 });
    await httpJson(url, 'POST', `/api/subscriptions/${combinedSubId}/refresh`);
    await shiome.pool.waitForIdle();

    const unreadStage2 = await httpJson<InboxResponse>(
      url,
      'GET',
      `/api/inbox?filter=unread&subscription_id=${combinedSubId}`,
    );
    expect(unreadStage2.data.counts.unread).toBe(2);
    expect(unreadStage2.data.filtered_unread).toBe(2);

    // 1) Tab safety: baseline and read tabs MUST report filtered_unread === 0 and update 0 rows!
    const baselineTab = await httpJson<InboxResponse>(
      url,
      'GET',
      `/api/inbox?filter=baseline&subscription_id=${combinedSubId}`,
    );
    expect(baselineTab.data.items.length).toBeGreaterThan(0);
    expect(baselineTab.data.filtered_unread).toBe(0);

    const markBaselineRes = await httpJson<MarkWorksReadResponse>(
      url,
      'POST',
      '/api/works/mark-read',
      { filter: 'baseline', subscription_id: combinedSubId },
    );
    expect(markBaselineRes.status).toBe(200);
    expect(markBaselineRes.data.updated_count).toBe(0);

    const readTab = await httpJson<InboxResponse>(
      url,
      'GET',
      `/api/inbox?filter=read&subscription_id=${combinedSubId}`,
    );
    expect(readTab.data.filtered_unread).toBe(0);

    const markReadTabRes = await httpJson<MarkWorksReadResponse>(
      url,
      'POST',
      '/api/works/mark-read',
      { filter: 'read', all_unread: true },
    );
    expect(markReadTabRes.status).toBe(200);
    expect(markReadTabRes.data.updated_count).toBe(0);

    // 2) Exact browser repro: subscription_id + source_id='catalog' + filter='unread'
    //    yields filtered_unread === 1 and marks ONLY 《潮汐图谱》, leaving 《静海测绘手稿》 UNREAD!
    const subPlusCatalog = await httpJson<InboxResponse>(
      url,
      'GET',
      `/api/inbox?filter=unread&subscription_id=${combinedSubId}&source_id=catalog`,
    );
    expect(subPlusCatalog.data.filtered_unread).toBe(1);
    expect(subPlusCatalog.data.items.map((w) => w.title)).toEqual(['潮汐图谱']);

    const markCatalogOnly = await httpJson<MarkWorksReadResponse>(
      url,
      'POST',
      '/api/works/mark-read',
      {
        filter: 'unread',
        subscription_id: combinedSubId,
        source_id: 'catalog',
      },
    );
    expect(markCatalogOnly.status).toBe(200);
    expect(markCatalogOnly.data.updated_count).toBe(1);

    const afterCatalogMark = await httpJson<InboxResponse>(
      url,
      'GET',
      '/api/inbox?filter=unread',
    );
    expect(afterCatalogMark.data.counts.unread).toBe(1);
    expect(afterCatalogMark.data.items.map((w) => w.title)).toEqual([
      '静海测绘手稿',
    ]);

    // 3) Re-unread W7 and add a second subscription (catalog/monthly) so we test:
    //    a) subscription_id + source_id + search intersection
    //    b) pagination (limit=1) with multiple matching unread works across pages!
    const w7Id = subPlusCatalog.data.items[0].id;
    await httpJson(url, 'POST', `/api/works/${w7Id}/unread`);

    const otherSubRes = await httpJson<SubscriptionResponse>(
      url,
      'POST',
      '/api/subscriptions',
      {
        name: '独立月榜',
        interval_s: 300,
        queries: [
          {
            source_id: 'catalog',
            kind: 'ranking',
            params: { board: 'monthly', limit_pages: 2 },
          },
        ],
      },
    );
    const otherSubId = otherSubRes.data.subscription.id;
    // Complete monthly baseline on Stage 1? Switch to Stage 3 for monthly -> or inject 1 incremental item on monthly
    await httpJson(url, 'POST', `/api/subscriptions/${otherSubId}/refresh`);
    await shiome.pool.waitForIdle();
    await httpJson(url, 'PUT', '/api/demo/world', { stage: 4 });
    await httpJson(url, 'POST', `/api/subscriptions/${otherSubId}/refresh`);
    await shiome.pool.waitForIdle();

    // Now combinedSub has 2 unread (《潮汐图谱》, 《静海测绘手稿》) and otherSub has unread 《远港星图》 (and 《季风回廊札记》)
    // a) subscription_id + source_id + search intersection: matches ONLY 《静海测绘手稿》
    const searchIntersection = await httpJson<InboxResponse>(
      url,
      'GET',
      `/api/inbox?filter=unread&subscription_id=${combinedSubId}&source_id=bulletin&search=${encodeURIComponent('测绘')}`,
    );
    expect(searchIntersection.data.filtered_unread).toBe(1);
    expect(searchIntersection.data.items.map((w) => w.title)).toEqual([
      '静海测绘手稿',
    ]);

    const markSearchRes = await httpJson<MarkWorksReadResponse>(
      url,
      'POST',
      '/api/works/mark-read',
      {
        filter: 'unread',
        subscription_id: combinedSubId,
        source_id: 'bulletin',
        search: '测绘',
      },
    );
    expect(markSearchRes.status).toBe(200);
    expect(markSearchRes.data.updated_count).toBe(1);

    // Re-unread 《静海测绘手稿》 so combinedSub+bulletin has 2 unread across pages!
    await httpJson(
      url,
      'POST',
      `/api/works/${searchIntersection.data.items[0].id}/unread`,
    );

    // b) Pagination (limit=1): filtered_unread === 2 across pages while page returns 1 item
    const pagedRes = await httpJson<InboxResponse>(
      url,
      'GET',
      `/api/inbox?filter=unread&subscription_id=${combinedSubId}&source_id=bulletin&limit=1&offset=0`,
    );
    expect(pagedRes.data.items).toHaveLength(1);
    expect(pagedRes.data.total).toBe(2);
    expect(pagedRes.data.filtered_unread).toBe(2);

    // Bulk mark-read marks ALL 2 matching unread works across pages, leaving otherSub's works UNREAD!
    const markAllPagesRes = await httpJson<MarkWorksReadResponse>(
      url,
      'POST',
      '/api/works/mark-read',
      {
        filter: 'unread',
        subscription_id: combinedSubId,
        source_id: 'bulletin',
      },
    );
    expect(markAllPagesRes.status).toBe(200);
    expect(markAllPagesRes.data.updated_count).toBe(2);

    const remainingOther = await httpJson<InboxResponse>(
      url,
      'GET',
      `/api/inbox?filter=unread&subscription_id=${otherSubId}`,
    );
    expect(remainingOther.data.filtered_unread).toBeGreaterThanOrEqual(1);
    expect(
      remainingOther.data.items.some((w) => w.title === '远港星图'),
    ).toBe(true);
    expect(shiome.db.checkIntegrity()).toBe(true);
  });
});
