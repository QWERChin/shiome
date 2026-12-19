import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { PageBatch } from '../packages/shared/src/index.js';
import { BUILTIN_SOURCES } from '../packages/sources/src/index.js';
import {
  DomainConflictError,
  ShiomeDatabase,
  ShiomeRepository,
} from '../packages/server/src/db/index.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shiome-test-db-'));
  tempDirs.push(dir);
  return dir;
}

function openHarness(stateDir = makeTempDir()): {
  stateDir: string;
  db: ShiomeDatabase;
  repo: ShiomeRepository;
} {
  const db = new ShiomeDatabase(stateDir);
  const repo = new ShiomeRepository(db, () => BUILTIN_SOURCES);
  return { stateDir, db, repo };
}

function makeBatch(
  number: number,
  scanned: number,
  items: PageBatch['items'],
): PageBatch {
  return {
    type: 'page',
    number,
    scanned,
    items,
  };
}

function completeBaseline(
  repo: ShiomeRepository,
  queryId: number,
  now: number,
  items: PageBatch['items'] = [],
  checkpoint: Record<string, unknown> | null = null,
): number {
  const claim = repo.claimRefresh(queryId, { manual: true, now });
  if (!claim.ok) {
    throw new Error(`Expected baseline claim to succeed, got ${claim.outcome}: ${claim.message}`);
  }
  expect(claim.mode).toBe('baseline');
  const commit = repo.commitBatch(
    claim.refreshId,
    makeBatch(1, items.length, items),
    now,
  );
  expect(commit.ok).toBe(true);
  const done = repo.completeRefresh(
    claim.refreshId,
    { type: 'done', coverage: checkpoint ? 'checkpoint' : 'window', checkpoint },
    now + 10,
  );
  expect(done.ok).toBe(true);
  return claim.refreshId;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('SQLite WAL, critical races & data invariants', () => {
  it('enables WAL mode, foreign_keys=ON, passes integrity_check, and starts empty', () => {
    const { db, repo } = openHarness();
    try {
      const journal = db.db.prepare('PRAGMA journal_mode').get() as {
        journal_mode: string;
      };
      const fk = db.db.prepare('PRAGMA foreign_keys').get() as {
        foreign_keys: number;
      };
      const integrity = db.db.prepare('PRAGMA integrity_check').get() as {
        integrity_check: string;
      };

      expect(journal.journal_mode.toLowerCase()).toBe('wal');
      expect(fk.foreign_keys).toBe(1);
      expect(integrity.integrity_check).toBe('ok');
      expect(db.checkIntegrity()).toBe(true);

      // Foreign key constraint enforcement check
      expect(() =>
        db.db
          .prepare(
            `INSERT INTO queries (
               subscription_id, source_id, account_ref, kind, params_json, next_due_at
             ) VALUES (99999, 'catalog', NULL, 'ranking', '{}', 1000)`,
          )
          .run(),
      ).toThrow();

      // Empty DB invariants
      expect(repo.listSubscriptions()).toEqual([]);
      const inbox = repo.listInbox({ filter: 'all' });
      expect(inbox.items).toEqual([]);
      expect(inbox.total).toBe(0);
      expect(inbox.counts).toEqual({
        unread: 0,
        new_total: 0,
        baseline: 0,
        all: 0,
        pending_reviews: 0,
      });

      const hitCount = db.db
        .prepare('SELECT COUNT(*) AS cnt FROM hits')
        .get() as { cnt: number };
      const workCount = db.db
        .prepare('SELECT COUNT(*) AS cnt FROM works')
        .get() as { cnt: number };
      const subCount = db.db
        .prepare('SELECT COUNT(*) AS cnt FROM subscriptions')
        .get() as { cnt: number };

      expect(subCount.cnt).toBe(0);
      expect(workCount.cnt).toBe(0);
      expect(hitCount.cnt).toBe(0);
    } finally {
      db.close();
    }
  });

  it.each(['A_first', 'B_first', 'interleaved'] as const)(
    'cross-source dedup & shared read across restart (%s)',
    (order) => {
      const stateDir = makeTempDir();
      let { db, repo } = openHarness(stateDir);
      const t0 = 1_700_000_000_000;

      try {
        repo.upsertAccountAuthStatus('bulletin', 'demo-account', 'ready');
        const subA = repo.createSubscription(
          {
            name: '订阅A-简报',
            interval_s: 300,
            queries: [
              {
                source_id: 'bulletin',
                account_ref: 'demo-account',
                kind: 'channel',
                params: { channel: 'harbor-watch' },
              },
            ],
          },
          t0,
        );
        const subB = repo.createSubscription(
          {
            name: '订阅B-目录',
            interval_s: 300,
            queries: [
              {
                source_id: 'catalog',
                kind: 'ranking',
                params: { board: 'weekly', limit_pages: 2 },
              },
            ],
          },
          t0,
        );
        const qA = subA.queries[0].id;
        const qB = subB.queries[0].id;

        // Complete empty baselines so next refreshes are incremental
        completeBaseline(repo, qA, t0 + 100, [], { after_id: '40' });
        completeBaseline(repo, qB, t0 + 200, [], null);

        const batchA = makeBatch(1, 1, [
          {
            id: 'harbor-watch:43',
            published: '2026-12-11',
            refs: [
              {
                id: 'atlas',
                title: '潮汐图谱',
                metadata: { author: '海野晴', volume: '1' },
                key: { namespace: 'catalog.gallery', value: '0007' },
              },
            ],
          },
        ]);
        const batchB = makeBatch(1, 1, [
          {
            id: 'catalog:weekly:0007',
            published: '2026-12-11',
            refs: [
              {
                id: 'main',
                title: '潮汐图谱',
                metadata: { author: '海野晴', volume: '1' },
                key: { namespace: 'catalog.gallery', value: '0007' },
              },
            ],
          },
        ]);

        if (order === 'A_first') {
          const claimA = repo.claimRefresh(qA, { manual: true, now: t0 + 1000 });
          expect(claimA.ok).toBe(true);
          if (!claimA.ok) throw new Error('unexpected');
          expect(repo.commitBatch(claimA.refreshId, batchA, t0 + 1010).ok).toBe(true);
          expect(
            repo.completeRefresh(
              claimA.refreshId,
              { type: 'done', coverage: 'checkpoint', checkpoint: { after_id: '43' } },
              t0 + 1020,
            ).ok,
          ).toBe(true);

          const claimB = repo.claimRefresh(qB, { manual: true, now: t0 + 1100 });
          expect(claimB.ok).toBe(true);
          if (!claimB.ok) throw new Error('unexpected');
          expect(repo.commitBatch(claimB.refreshId, batchB, t0 + 1110).ok).toBe(true);
          expect(
            repo.completeRefresh(
              claimB.refreshId,
              { type: 'done', coverage: 'window', checkpoint: null },
              t0 + 1120,
            ).ok,
          ).toBe(true);
        } else if (order === 'B_first') {
          const claimB = repo.claimRefresh(qB, { manual: true, now: t0 + 1000 });
          expect(claimB.ok).toBe(true);
          if (!claimB.ok) throw new Error('unexpected');
          expect(repo.commitBatch(claimB.refreshId, batchB, t0 + 1010).ok).toBe(true);
          expect(
            repo.completeRefresh(
              claimB.refreshId,
              { type: 'done', coverage: 'window', checkpoint: null },
              t0 + 1020,
            ).ok,
          ).toBe(true);

          const claimA = repo.claimRefresh(qA, { manual: true, now: t0 + 1100 });
          expect(claimA.ok).toBe(true);
          if (!claimA.ok) throw new Error('unexpected');
          expect(repo.commitBatch(claimA.refreshId, batchA, t0 + 1110).ok).toBe(true);
          expect(
            repo.completeRefresh(
              claimA.refreshId,
              { type: 'done', coverage: 'checkpoint', checkpoint: { after_id: '43' } },
              t0 + 1120,
            ).ok,
          ).toBe(true);
        } else {
          // Interleaved / concurrent active refreshes
          const claimA = repo.claimRefresh(qA, { manual: true, now: t0 + 1000 });
          const claimB = repo.claimRefresh(qB, { manual: true, now: t0 + 1001 });
          expect(claimA.ok && claimB.ok).toBe(true);
          if (!claimA.ok || !claimB.ok) throw new Error('unexpected');
          expect(repo.commitBatch(claimA.refreshId, batchA, t0 + 1010).ok).toBe(true);
          expect(repo.commitBatch(claimB.refreshId, batchB, t0 + 1011).ok).toBe(true);
          expect(
            repo.completeRefresh(
              claimB.refreshId,
              { type: 'done', coverage: 'window', checkpoint: null },
              t0 + 1020,
            ).ok,
          ).toBe(true);
          expect(
            repo.completeRefresh(
              claimA.refreshId,
              { type: 'done', coverage: 'checkpoint', checkpoint: { after_id: '43' } },
              t0 + 1021,
            ).ok,
          ).toBe(true);
        }

        // Verify exact counts: 1 work, 2 entries, 2 refs, 2 hits, 1 unread, leading zeros preserved
        const counts = {
          works: (db.db.prepare('SELECT COUNT(*) AS c FROM works').get() as { c: number }).c,
          entries: (db.db.prepare('SELECT COUNT(*) AS c FROM entries').get() as { c: number }).c,
          refs: (db.db.prepare('SELECT COUNT(*) AS c FROM refs').get() as { c: number }).c,
          hits: (db.db.prepare('SELECT COUNT(*) AS c FROM hits').get() as { c: number }).c,
        };
        expect(counts).toEqual({ works: 1, entries: 2, refs: 2, hits: 2 });

        const inboxA = repo.listInbox({ subscription_id: subA.id, filter: 'all' });
        expect(inboxA.counts.unread).toBe(1);
        expect(inboxA.items).toHaveLength(1);
        const w7 = inboxA.items[0];
        expect(w7.keys).toEqual([{ namespace: 'catalog.gallery', value: '0007' }]);
        expect(w7.hits.map((h) => h.subscription_id).sort()).toEqual(
          [subA.id, subB.id].sort(),
        );
        expect(w7.is_unread).toBe(true);
        const firstSeen = w7.first_seen_at;

        // Mark read on A -> read on B
        const readTime = t0 + 2000;
        const marked = repo.markWorkRead(w7.id, readTime);
        expect(marked?.read_at).toBe(readTime);
        expect(marked?.is_unread).toBe(false);

        const inboxB = repo.listInbox({ subscription_id: subB.id, filter: 'all' });
        expect(inboxB.counts.unread).toBe(0);
        expect(inboxB.items).toHaveLength(1);
        expect(inboxB.items[0].id).toBe(w7.id);
        expect(inboxB.items[0].read_at).toBe(readTime);
        expect(inboxB.items[0].is_unread).toBe(false);

        // Restart (close & reopen DB) and replay both refreshes
        db.close();
        ({ db, repo } = openHarness(stateDir));

        const replayA = repo.claimRefresh(qA, { manual: true, now: t0 + 5000 });
        expect(replayA.ok).toBe(true);
        if (!replayA.ok) throw new Error('unexpected');
        expect(repo.commitBatch(replayA.refreshId, batchA, t0 + 5010).ok).toBe(true);
        expect(
          repo.completeRefresh(
            replayA.refreshId,
            { type: 'done', coverage: 'checkpoint', checkpoint: { after_id: '43' } },
            t0 + 5020,
          ).ok,
        ).toBe(true);

        const replayB = repo.claimRefresh(qB, { manual: true, now: t0 + 5100 });
        expect(replayB.ok).toBe(true);
        if (!replayB.ok) throw new Error('unexpected');
        expect(repo.commitBatch(replayB.refreshId, batchB, t0 + 5110).ok).toBe(true);
        expect(
          repo.completeRefresh(
            replayB.refreshId,
            { type: 'done', coverage: 'window', checkpoint: null },
            t0 + 5120,
          ).ok,
        ).toBe(true);

        const afterReplay = repo.listInbox({ filter: 'all' });
        expect(afterReplay.counts.unread).toBe(0);
        expect(afterReplay.items).toHaveLength(1);
        expect(afterReplay.items[0].read_at).toBe(readTime);
        expect(afterReplay.items[0].first_seen_at).toBe(firstSeen);
        expect(afterReplay.items[0].hits).toHaveLength(2);
        expect(db.checkIntegrity()).toBe(true);
      } finally {
        db.close();
      }
    },
  );

  it.each(['baseline_first', 'incremental_first'] as const)(
    'baseline vs incremental race preserves unread=1 in both write orders (%s)',
    (writeOrder) => {
      const { db, repo } = openHarness();
      const t0 = 1_700_000_000_000;

      try {
        repo.upsertAccountAuthStatus('bulletin', 'demo-account', 'ready');
        const subA = repo.createSubscription(
          {
            name: '基线订阅A',
            interval_s: 300,
            queries: [
              {
                source_id: 'bulletin',
                account_ref: 'demo-account',
                kind: 'channel',
                params: { channel: 'harbor-watch' },
              },
            ],
          },
          t0,
        );
        const subB = repo.createSubscription(
          {
            name: '增量订阅B',
            interval_s: 300,
            queries: [
              {
                source_id: 'catalog',
                kind: 'ranking',
                params: { board: 'weekly', limit_pages: 2 },
              },
            ],
          },
          t0,
        );
        const qA = subA.queries[0].id;
        const qB = subB.queries[0].id;

        // Only B finishes baseline beforehand; A stays in baseline mode (last_success_at IS NULL)
        completeBaseline(
          repo,
          qB,
          t0 + 100,
          [
            {
              id: 'catalog:weekly:0001',
              refs: [
                {
                  id: 'main',
                  title: '黑潮航海志',
                  key: { namespace: 'catalog.gallery', value: '0001' },
                },
              ],
            },
          ],
          null,
        );
        expect(repo.listInbox({ filter: 'all' }).counts.unread).toBe(0);

        const claimA = repo.claimRefresh(qA, { manual: true, now: t0 + 1000 });
        const claimB = repo.claimRefresh(qB, { manual: true, now: t0 + 1001 });
        expect(claimA.ok && claimB.ok).toBe(true);
        if (!claimA.ok || !claimB.ok) throw new Error('unexpected');
        expect(claimA.mode).toBe('baseline');
        expect(claimB.mode).toBe('incremental');

        const batchA = makeBatch(1, 1, [
          {
            id: 'harbor-watch:43',
            refs: [
              {
                id: 'atlas',
                title: '潮汐图谱',
                key: { namespace: 'catalog.gallery', value: '0007' },
              },
            ],
          },
        ]);
        const batchB = makeBatch(1, 2, [
          {
            id: 'catalog:weekly:0001',
            refs: [
              {
                id: 'main',
                title: '黑潮航海志',
                key: { namespace: 'catalog.gallery', value: '0001' },
              },
            ],
          },
          {
            id: 'catalog:weekly:0007',
            refs: [
              {
                id: 'main',
                title: '潮汐图谱',
                key: { namespace: 'catalog.gallery', value: '0007' },
              },
            ],
          },
        ]);

        if (writeOrder === 'baseline_first') {
          expect(repo.commitBatch(claimA.refreshId, batchA, t0 + 1010).ok).toBe(true);
          expect(repo.listInbox({ filter: 'unread' }).counts.unread).toBe(0);
          expect(repo.commitBatch(claimB.refreshId, batchB, t0 + 1020).ok).toBe(true);
        } else {
          expect(repo.commitBatch(claimB.refreshId, batchB, t0 + 1010).ok).toBe(true);
          expect(repo.listInbox({ filter: 'unread' }).counts.unread).toBe(1);
          expect(repo.commitBatch(claimA.refreshId, batchA, t0 + 1020).ok).toBe(true);
        }

        expect(
          repo.completeRefresh(
            claimA.refreshId,
            { type: 'done', coverage: 'checkpoint', checkpoint: { after_id: '43' } },
            t0 + 1030,
          ).ok,
        ).toBe(true);
        expect(
          repo.completeRefresh(
            claimB.refreshId,
            { type: 'done', coverage: 'window', checkpoint: null },
            t0 + 1040,
          ).ok,
        ).toBe(true);

        const inbox = repo.listInbox({ filter: 'all' });
        // W7 must be unread (baseline=0), while replayed baseline W1 stays baseline=1 (not unread!)
        expect(inbox.counts.unread).toBe(1);
        expect(inbox.counts.baseline).toBe(1);
        const w1 = inbox.items.find((w) => w.title === '黑潮航海志')!;
        const w7 = inbox.items.find((w) => w.title === '潮汐图谱')!;
        expect(w1.baseline).toBe(true);
        expect(w1.is_unread).toBe(false);
        expect(w7.baseline).toBe(false);
        expect(w7.is_unread).toBe(true);

        // Replaying ONLY B's baseline hit W1 again must NOT create unread
        const replayB = repo.claimRefresh(qB, { manual: true, now: t0 + 2000 });
        expect(replayB.ok).toBe(true);
        if (!replayB.ok) throw new Error('unexpected');
        expect(
          repo.commitBatch(
            replayB.refreshId,
            makeBatch(1, 1, [
              {
                id: 'catalog:weekly:0001',
                refs: [
                  {
                    id: 'main',
                    title: '黑潮航海志',
                    key: { namespace: 'catalog.gallery', value: '0001' },
                  },
                ],
              },
            ]),
            t0 + 2010,
          ).ok,
        ).toBe(true);
        expect(
          repo.completeRefresh(
            replayB.refreshId,
            { type: 'done', coverage: 'window', checkpoint: null },
            t0 + 2020,
          ).ok,
        ).toBe(true);
        expect(repo.listInbox({ filter: 'all' }).counts.unread).toBe(1);
        expect(repo.getWorkView(w1.id)?.baseline).toBe(true);
      } finally {
        db.close();
      }
    },
  );

  it('merging an earlier baseline work into an unread incremental work does NOT swallow unread', () => {
    const { db, repo } = openHarness();
    const t0 = 1_700_000_000_000;

    try {
      const subA = repo.createSubscription(
        {
          name: '目录周榜',
          interval_s: 300,
          queries: [
            { source_id: 'catalog', kind: 'ranking', params: { board: 'weekly' } },
          ],
        },
        t0,
      );
      const subB = repo.createSubscription(
        {
          name: '目录月榜',
          interval_s: 300,
          queries: [
            { source_id: 'catalog', kind: 'ranking', params: { board: 'monthly' } },
          ],
        },
        t0,
      );
      const qA = subA.queries[0].id;
      const qB = subB.queries[0].id;

      // Baseline on A discovers unkeyed work at earlier t0 + 100
      completeBaseline(repo, qA, t0 + 100, [
        {
          id: 'catalog:weekly:base-99',
          refs: [{ id: 'main', title: '深海图录', metadata: { author: '海野晴' } }],
        },
      ]);
      // Baseline on B completes empty
      completeBaseline(repo, qB, t0 + 150, []);

      // Incremental on B discovers same-title work at later t0 + 500 (unread!)
      const claimB = repo.claimRefresh(qB, { manual: true, now: t0 + 500 });
      expect(claimB.ok).toBe(true);
      if (!claimB.ok) throw new Error('unexpected');
      expect(
        repo.commitBatch(
          claimB.refreshId,
          makeBatch(1, 1, [
            {
              id: 'catalog:monthly:inc-99',
              refs: [{ id: 'main', title: '深海图录', metadata: { author: '海野晴' } }],
            },
          ]),
          t0 + 510,
        ).ok,
      ).toBe(true);
      expect(
        repo.completeRefresh(
          claimB.refreshId,
          { type: 'done', coverage: 'window', checkpoint: null },
          t0 + 520,
        ).ok,
      ).toBe(true);

      const beforeInbox = repo.listInbox({ filter: 'all' });
      expect(beforeInbox.items).toHaveLength(2);
      expect(beforeInbox.counts.unread).toBe(1);
      expect(beforeInbox.counts.baseline).toBe(1);

      const pending = repo.listReviews('pending');
      expect(pending.reviews).toHaveLength(1);
      const rev = pending.reviews[0];
      const earlierBaselineWorkId =
        rev.left.work_first_seen_at < rev.right.work_first_seen_at
          ? rev.left.work_id
          : rev.right.work_id;

      const decision = repo.acceptReview(rev.left_ref, rev.right_ref, t0 + 1000);
      expect(decision?.merged_into_work_id).toBe(earlierBaselineWorkId);

      const mergedWork = repo.getWorkView(earlierBaselineWorkId)!;
      expect(mergedWork.baseline).toBe(false);
      expect(mergedWork.read_at).toBeNull();
      expect(mergedWork.is_unread).toBe(true);
      expect(mergedWork.hits).toHaveLength(2);
      expect(repo.listInbox({ filter: 'all' }).counts.unread).toBe(1);
      expect(db.checkIntegrity()).toBe(true);
    } finally {
      db.close();
    }
  });

  it('multi-work entry filters strictly by ref hit (never leaks sibling ref) and preserves read across ref reordering', () => {
    const { db, repo } = openHarness();
    const t0 = 1_700_000_000_000;

    try {
      repo.upsertAccountAuthStatus('bulletin', 'demo-account', 'ready');
      const subA = repo.createSubscription(
        {
          name: '订阅A-图谱',
          interval_s: 300,
          queries: [
            {
              source_id: 'bulletin',
              account_ref: 'demo-account',
              kind: 'channel',
              params: { channel: 'harbor-watch' },
            },
          ],
        },
        t0,
      );
      const subB = repo.createSubscription(
        {
          name: '订阅B-榜单',
          interval_s: 300,
          queries: [
            { source_id: 'catalog', kind: 'ranking', params: { board: 'weekly' } },
          ],
        },
        t0,
      );
      const subC = repo.createSubscription(
        {
          name: '订阅C-笔记',
          interval_s: 300,
          queries: [
            {
              source_id: 'bulletin',
              account_ref: 'demo-account',
              kind: 'channel',
              params: { channel: 'reef-notes' },
            },
          ],
        },
        t0,
      );
      const qA = subA.queries[0].id;
      const qB = subB.queries[0].id;
      const qC = subC.queries[0].id;

      completeBaseline(repo, qA, t0 + 10, [], { after_id: '40' });
      completeBaseline(repo, qB, t0 + 20, [], null);
      completeBaseline(repo, qC, t0 + 30, [], { after_id: '40' });

      // Query A hits message 43 -> ref 'atlas' (W7) ONLY
      const cA = repo.claimRefresh(qA, { manual: true, now: t0 + 100 });
      expect(cA.ok).toBe(true);
      if (!cA.ok) throw new Error('unexpected');
      expect(
        repo.commitBatch(
          cA.refreshId,
          makeBatch(1, 1, [
            {
              id: 'demo:43',
              published: '2026-12-12',
              refs: [
                {
                  id: 'atlas',
                  title: '潮汐图谱',
                  key: { namespace: 'catalog.gallery', value: '0007' },
                },
              ],
            },
          ]),
          t0 + 110,
        ).ok,
      ).toBe(true);
      repo.completeRefresh(
        cA.refreshId,
        { type: 'done', coverage: 'checkpoint', checkpoint: { after_id: '43' } },
        t0 + 120,
      );

      // Query B hits catalog -> W7 (shared key 0007)
      const cB = repo.claimRefresh(qB, { manual: true, now: t0 + 200 });
      expect(cB.ok).toBe(true);
      if (!cB.ok) throw new Error('unexpected');
      expect(
        repo.commitBatch(
          cB.refreshId,
          makeBatch(1, 1, [
            {
              id: 'catalog:weekly:0007',
              published: '2026-12-12',
              refs: [
                {
                  id: 'main',
                  title: '潮汐图谱',
                  key: { namespace: 'catalog.gallery', value: '0007' },
                },
              ],
            },
          ]),
          t0 + 210,
        ).ok,
      ).toBe(true);
      repo.completeRefresh(
        cB.refreshId,
        { type: 'done', coverage: 'window', checkpoint: null },
        t0 + 220,
      );

      // Query C hits THE SAME message demo:43 -> ref 'notes' (W8) ONLY
      const cC = repo.claimRefresh(qC, { manual: true, now: t0 + 300 });
      expect(cC.ok).toBe(true);
      if (!cC.ok) throw new Error('unexpected');
      expect(
        repo.commitBatch(
          cC.refreshId,
          makeBatch(1, 1, [
            {
              id: 'demo:43',
              published: '2026-12-12',
              refs: [
                {
                  id: 'notes',
                  title: '岛屿笔记',
                  key: { namespace: 'catalog.gallery', value: '0008' },
                },
              ],
            },
          ]),
          t0 + 310,
        ).ok,
      ).toBe(true);
      repo.completeRefresh(
        cC.refreshId,
        { type: 'done', coverage: 'checkpoint', checkpoint: { after_id: '43' } },
        t0 + 320,
      );

      // Verify single shared entry 'demo:43' has 2 distinct refs pointing to W7 and W8
      const entryCount = db.db
        .prepare(`SELECT COUNT(*) AS c FROM entries WHERE source_id = 'bulletin' AND remote_id = 'demo:43'`)
        .get() as { c: number };
      expect(entryCount.c).toBe(1);

      // Filter by Subscription A: MUST return ONLY W7, show BOTH hit reasons (A & B), NEVER include W8
      const inboxA = repo.listInbox({ subscription_id: subA.id, filter: 'all' });
      expect(inboxA.total).toBe(1);
      expect(inboxA.items).toHaveLength(1);
      expect(inboxA.items[0].title).toBe('潮汐图谱');
      expect(inboxA.items[0].hits.map((h) => h.subscription_id).sort()).toEqual(
        [subA.id, subB.id].sort(),
      );

      // Filter by Subscription C: MUST return ONLY W8
      const inboxC = repo.listInbox({ subscription_id: subC.id, filter: 'all' });
      expect(inboxC.total).toBe(1);
      expect(inboxC.items[0].title).toBe('岛屿笔记');
      expect(inboxC.items[0].hits.map((h) => h.subscription_id)).toEqual([subC.id]);

      const w7Id = inboxA.items[0].id;
      const w8Id = inboxC.items[0].id;
      expect(w7Id).not.toBe(w8Id);

      // Mark W7 read, keep W8 unread
      const readAt = t0 + 400;
      repo.markWorkRead(w7Id, readAt);
      expect(repo.getWorkView(w7Id)?.read_at).toBe(readAt);
      expect(repo.getWorkView(w8Id)?.read_at).toBeNull();

      // Reorder refs [notes, atlas] on next refresh of message demo:43 -> read states MUST NOT swap!
      const cReplay = repo.claimRefresh(qA, { manual: true, now: t0 + 500 });
      expect(cReplay.ok).toBe(true);
      if (!cReplay.ok) throw new Error('unexpected');
      expect(
        repo.commitBatch(
          cReplay.refreshId,
          makeBatch(1, 1, [
            {
              id: 'demo:43',
              published: '2026-12-12',
              refs: [
                {
                  id: 'notes',
                  title: '岛屿笔记',
                  key: { namespace: 'catalog.gallery', value: '0008' },
                },
                {
                  id: 'atlas',
                  title: '潮汐图谱',
                  key: { namespace: 'catalog.gallery', value: '0007' },
                },
              ],
            },
          ]),
          t0 + 510,
        ).ok,
      ).toBe(true);
      repo.completeRefresh(
        cReplay.refreshId,
        { type: 'done', coverage: 'checkpoint', checkpoint: { after_id: '43' } },
        t0 + 520,
      );

      const w7After = repo.getWorkView(w7Id)!;
      const w8After = repo.getWorkView(w8Id)!;
      expect(w7After.read_at).toBe(readAt);
      expect(w7After.is_unread).toBe(false);
      expect(w8After.read_at).toBeNull();
      expect(w8After.is_unread).toBe(true);
      expect(db.checkIntegrity()).toBe(true);
    } finally {
      db.close();
    }
  });

  it('backfills keyless ref and auto-merges cleanly (preserving read state), while guarding conflicts and rejected reviews', () => {
    const { db, repo } = openHarness();
    const t0 = 1_700_000_000_000;

    try {
      repo.upsertAccountAuthStatus('bulletin', 'demo-account', 'ready');
      const subBulletin = repo.createSubscription(
        {
          name: '简报',
          interval_s: 300,
          queries: [
            {
              source_id: 'bulletin',
              account_ref: 'demo-account',
              kind: 'channel',
              params: { channel: 'harbor-watch' },
            },
          ],
        },
        t0,
      );
      const subCatalog = repo.createSubscription(
        {
          name: '目录',
          interval_s: 300,
          queries: [
            { source_id: 'catalog', kind: 'ranking', params: { board: 'weekly' } },
          ],
        },
        t0,
      );
      const qBulletin = subBulletin.queries[0].id;
      const qCatalog = subCatalog.queries[0].id;

      completeBaseline(repo, qBulletin, t0 + 10, [], { after_id: '40' });
      completeBaseline(repo, qCatalog, t0 + 20, [], null);

      // 1) Clean backfill + auto-merge preserving read state
      const runBatch = (
        queryId: number,
        batch: PageBatch,
        now: number,
        checkpoint: Record<string, unknown> | null = null,
      ): void => {
        const c = repo.claimRefresh(queryId, { manual: true, now });
        expect(c.ok).toBe(true);
        if (!c.ok) throw new Error('unexpected');
        expect(repo.commitBatch(c.refreshId, batch, now + 5).ok).toBe(true);
        expect(
          repo.completeRefresh(
            c.refreshId,
            { type: 'done', coverage: checkpoint ? 'checkpoint' : 'window', checkpoint },
            now + 10,
          ).ok,
        ).toBe(true);
      };

      // Bulletin sees msg 44 without key first
      runBatch(
        qBulletin,
        makeBatch(1, 1, [
          {
            id: 'harbor-watch:44',
            published: '2026-12-12',
            refs: [{ id: 'main', title: '静海测绘手稿', metadata: { edition: '初稿' } }],
          },
        ]),
        t0 + 100,
        { after_id: '44' },
      );
      const origRefRow = db.db
        .prepare(
          `SELECT r.id, r.work_id FROM refs r JOIN entries e ON e.id = r.entry_id
           WHERE e.remote_id = 'harbor-watch:44' AND r.local_id = 'main'`,
        )
        .get() as { id: number; work_id: number };
      const readAt = t0 + 150;
      repo.markWorkRead(origRefRow.work_id, readAt);

      // Catalog sees catalog.gallery:0007
      runBatch(
        qCatalog,
        makeBatch(1, 1, [
          {
            id: 'catalog:weekly:0007',
            published: '2026-12-12',
            refs: [
              {
                id: 'main',
                title: '静海测绘手稿·定稿',
                key: { namespace: 'catalog.gallery', value: '0007' },
              },
            ],
          },
        ]),
        t0 + 200,
      );
      expect(repo.listInbox({ filter: 'all' }).total).toBe(2);

      // Bulletin re-reads msg 44 and backfills catalog.gallery:0007 on ref 'main'
      runBatch(
        qBulletin,
        makeBatch(1, 1, [
          {
            id: 'harbor-watch:44',
            published: '2026-12-12',
            refs: [
              {
                id: 'main',
                title: '静海测绘手稿',
                metadata: { edition: '校订版' },
                key: { namespace: 'catalog.gallery', value: '0007' },
              },
            ],
          },
        ]),
        t0 + 300,
        { after_id: '44' },
      );

      // Same original ref row updated in place, merged cleanly into 1 work, read state preserved!
      const updatedRefRow = db.db
        .prepare(
          `SELECT id, work_id, key_namespace, key_value FROM refs WHERE id = ?`,
        )
        .get(origRefRow.id) as {
        id: number;
        work_id: number;
        key_namespace: string | null;
        key_value: string | null;
      };
      expect(updatedRefRow.key_namespace).toBe('catalog.gallery');
      expect(updatedRefRow.key_value).toBe('0007');
      const inboxAfterBackfill = repo.listInbox({ filter: 'all' });
      expect(inboxAfterBackfill.total).toBe(1);
      expect(inboxAfterBackfill.counts.unread).toBe(0);
      expect(inboxAfterBackfill.items[0].read_at).toBe(readAt);
      expect(inboxAfterBackfill.items[0].hits).toHaveLength(2);

      // 2) Conflict guard: changing an existing confirmed key to a conflicting key NEVER auto-rebinds!
      runBatch(
        qCatalog,
        makeBatch(1, 1, [
          {
            id: 'catalog:weekly:0099',
            refs: [
              {
                id: 'main',
                title: '另一部作品',
                key: { namespace: 'catalog.gallery', value: '0099' },
              },
            ],
          },
        ]),
        t0 + 400,
      );
      const work0099Id = (
        db.db
          .prepare(`SELECT work_id FROM work_keys WHERE value = '0099'`)
          .get() as { work_id: number }
      ).work_id;

      // Bulletin tries to change msg 44's already-confirmed key 0007 -> 0099
      runBatch(
        qBulletin,
        makeBatch(1, 1, [
          {
            id: 'harbor-watch:44',
            refs: [
              {
                id: 'main',
                title: '静海测绘手稿',
                key: { namespace: 'catalog.gallery', value: '0099' },
              },
            ],
          },
        ]),
        t0 + 500,
        { after_id: '44' },
      );

      const refAfterConflict = db.db
        .prepare(`SELECT work_id, key_namespace, key_value FROM refs WHERE id = ?`)
        .get(origRefRow.id) as {
        work_id: number;
        key_namespace: string | null;
        key_value: string | null;
      };
      expect(refAfterConflict.work_id).toBe(updatedRefRow.work_id);
      expect(refAfterConflict.work_id).not.toBe(work0099Id);
      expect(refAfterConflict.key_value).toBe('0007');
      expect(repo.listInbox({ filter: 'all' }).total).toBe(2);
      // Should surface a pending review instead of silent rebind
      expect(repo.listReviews('pending').reviews.length).toBeGreaterThanOrEqual(1);

      // 3) Conflict guard: existing rejected review blocks auto-merge on backfill!
      runBatch(
        qCatalog,
        makeBatch(1, 1, [
          {
            id: 'catalog:weekly:0030',
            refs: [
              {
                id: 'main',
                title: '灯塔旧志',
                key: { namespace: 'catalog.gallery', value: '0030' },
              },
            ],
          },
        ]),
        t0 + 600,
      );
      runBatch(
        qBulletin,
        makeBatch(1, 1, [
          {
            id: 'harbor-watch:50',
            refs: [{ id: 'main', title: '灯塔旧志' }],
          },
        ]),
        t0 + 700,
        { after_id: '50' },
      );

      const lighthouseReviews = repo
        .listReviews('pending')
        .reviews.filter((r) => r.left.title === '灯塔旧志' && r.right.title === '灯塔旧志');
      expect(lighthouseReviews).toHaveLength(1);
      repo.rejectReview(lighthouseReviews[0].left_ref, lighthouseReviews[0].right_ref);

      const msg50Before = db.db
        .prepare(
          `SELECT r.id, r.work_id FROM refs r JOIN entries e ON e.id = r.entry_id
           WHERE e.remote_id = 'harbor-watch:50' AND r.local_id = 'main'`,
        )
        .get() as { id: number; work_id: number };

      // Now harbor-watch:50 backfills catalog.gallery:0030 -> MUST NOT auto-merge because review was rejected!
      runBatch(
        qBulletin,
        makeBatch(1, 1, [
          {
            id: 'harbor-watch:50',
            refs: [
              {
                id: 'main',
                title: '灯塔旧志',
                key: { namespace: 'catalog.gallery', value: '0030' },
              },
            ],
          },
        ]),
        t0 + 800,
        { after_id: '50' },
      );

      const msg50After = db.db
        .prepare(`SELECT work_id, key_namespace, key_value FROM refs WHERE id = ?`)
        .get(msg50Before.id) as {
        work_id: number;
        key_namespace: string | null;
        key_value: string | null;
      };
      expect(msg50After.work_id).toBe(msg50Before.work_id);
      expect(msg50After.key_namespace).toBeNull();
      expect(msg50After.key_value).toBeNull();

      // 4) Conflict guard: keyless ref belonging to a work that ALREADY has another confirmed key
      //    Create two refs manually merged into one work (so the work owns key 0041 while ref2 is keyless),
      //    then backfill ref2 with key 0042 owned by another work -> MUST NOT auto-merge!
      runBatch(
        qCatalog,
        makeBatch(1, 1, [
          {
            id: 'catalog:weekly:0041',
            refs: [
              {
                id: 'main',
                title: '孤岛测绘',
                key: { namespace: 'catalog.gallery', value: '0041' },
              },
            ],
          },
        ]),
        t0 + 900,
      );
      runBatch(
        qBulletin,
        makeBatch(1, 1, [
          {
            id: 'harbor-watch:61',
            refs: [{ id: 'main', title: '孤岛测绘' }],
          },
        ]),
        t0 + 1000,
        { after_id: '61' },
      );
      const islandReview = repo
        .listReviews('pending')
        .reviews.find((r) => r.left.title === '孤岛测绘' && r.right.title === '孤岛测绘')!;
      expect(islandReview).toBeDefined();
      const acceptedIsland = repo.acceptReview(
        islandReview.left_ref,
        islandReview.right_ref,
        t0 + 1050,
      )!;
      const work41Id = acceptedIsland.merged_into_work_id!;

      runBatch(
        qCatalog,
        makeBatch(1, 1, [
          {
            id: 'catalog:weekly:0042',
            refs: [
              {
                id: 'main',
                title: '礁石图集',
                key: { namespace: 'catalog.gallery', value: '0042' },
              },
            ],
          },
        ]),
        t0 + 1100,
      );
      const work42Id = (
        db.db
          .prepare(`SELECT work_id FROM work_keys WHERE value = '0042'`)
          .get() as { work_id: number }
      ).work_id;

      // Now keyless harbor-watch:61 (whose work already holds key 0041) tries to backfill key 0042!
      runBatch(
        qBulletin,
        makeBatch(1, 1, [
          {
            id: 'harbor-watch:61',
            refs: [
              {
                id: 'main',
                title: '孤岛测绘',
                key: { namespace: 'catalog.gallery', value: '0042' },
              },
            ],
          },
        ]),
        t0 + 1200,
        { after_id: '61' },
      );

      const msg61After = db.db
        .prepare(
          `SELECT r.work_id, r.key_namespace, r.key_value
           FROM refs r JOIN entries e ON e.id = r.entry_id
           WHERE e.remote_id = 'harbor-watch:61' AND r.local_id = 'main'`,
        )
        .get() as {
        work_id: number;
        key_namespace: string | null;
        key_value: string | null;
      };
      expect(msg61After.work_id).toBe(work41Id);
      expect(msg61After.work_id).not.toBe(work42Id);
      expect(msg61After.key_namespace).toBeNull();
      expect(db.checkIntegrity()).toBe(true);
    } finally {
      db.close();
    }
  });

  it('same-title candidate review: tie-break survivor, merge invariants, and rejection suppresses replay', () => {
    const { db, repo } = openHarness();
    const t0 = 1_700_000_000_000;

    try {
      const sub = repo.createSubscription(
        {
          name: '周榜',
          interval_s: 300,
          queries: [
            { source_id: 'catalog', kind: 'ranking', params: { board: 'weekly' } },
          ],
        },
        t0,
      );
      const qId = sub.queries[0].id;
      completeBaseline(repo, qId, t0 + 10, []);

      // Insert two same-title works in the SAME timestamp (tests tie-break smaller id!)
      const c1 = repo.claimRefresh(qId, { manual: true, now: t0 + 100 });
      expect(c1.ok).toBe(true);
      if (!c1.ok) throw new Error('unexpected');
      expect(
        repo.commitBatch(
          c1.refreshId,
          makeBatch(1, 2, [
            {
              id: 'catalog:same:1',
              refs: [
                {
                  id: 'main',
                  title: '雾海双璧',
                  metadata: { author: '林潮', volume: '1' },
                  key: { namespace: 'catalog.gallery', value: '1001' },
                },
              ],
            },
            {
              id: 'catalog:same:2',
              refs: [
                {
                  id: 'main',
                  title: '  雾海双璧  ',
                  metadata: { author: '林潮', volume: '2' },
                },
              ],
            },
          ]),
          t0 + 110,
        ).ok,
      ).toBe(true);
      repo.completeRefresh(
        c1.refreshId,
        { type: 'done', coverage: 'window', checkpoint: null },
        t0 + 120,
      );

      // Works stay separate & 1 pending review generated
      const worksBefore = repo.listInbox({ filter: 'all' });
      expect(worksBefore.items).toHaveLength(2);
      expect(worksBefore.counts.pending_reviews).toBe(1);

      const pending = repo.listReviews('pending');
      expect(pending.reviews).toHaveLength(1);
      const rev = pending.reviews[0];
      expect(rev.left_ref).toBeLessThan(rev.right_ref);
      expect(rev.matched_fields.some((f) => f.field === 'title')).toBe(true);
      expect(rev.matched_fields.some((f) => f.field === 'author')).toBe(true);
      expect(rev.conflicting_fields.some((f) => f.field === 'volume')).toBe(true);

      // Mark both works read at different timestamps -> latest read_at must win!
      const olderWorkId = Math.min(rev.left.work_id, rev.right.work_id);
      const newerWorkId = Math.max(rev.left.work_id, rev.right.work_id);
      repo.markWorkRead(olderWorkId, t0 + 200);
      repo.markWorkRead(newerWorkId, t0 + 500);
      expect(repo.listInbox({ filter: 'all' }).counts.unread).toBe(0);

      // Accept review -> tie-break smaller id survives, latest non-null read_at preserved, 0 new unread!
      const accepted = repo.acceptReview(rev.left_ref, rev.right_ref, t0 + 600);
      expect(accepted).not.toBeNull();
      expect(accepted?.merged_into_work_id).toBe(olderWorkId);
      expect(accepted?.removed_work_id).toBe(newerWorkId);

      const survivor = repo.getWorkView(olderWorkId)!;
      expect(survivor.read_at).toBe(t0 + 500);
      expect(survivor.is_unread).toBe(false);
      expect(survivor.keys).toEqual([{ namespace: 'catalog.gallery', value: '1001' }]);
      expect(survivor.hits).toHaveLength(2);
      expect(repo.getWorkView(newerWorkId)).toBeNull();
      expect(repo.listInbox({ filter: 'all' }).counts.unread).toBe(0);

      // Rejecting an already-accepted review throws DomainConflictError
      expect(() => repo.rejectReview(rev.left_ref, rev.right_ref)).toThrow(
        DomainConflictError,
      );

      // Reject flow: insert another same-title pair, reject, replay -> never re-suggested!
      const c2 = repo.claimRefresh(qId, { manual: true, now: t0 + 700 });
      expect(c2.ok).toBe(true);
      if (!c2.ok) throw new Error('unexpected');
      expect(
        repo.commitBatch(
          c2.refreshId,
          makeBatch(1, 2, [
            {
              id: 'catalog:rej:1',
              refs: [{ id: 'main', title: '海雾残章', metadata: { volume: '1' } }],
            },
            {
              id: 'catalog:rej:2',
              refs: [{ id: 'main', title: '海雾残章', metadata: { volume: '2' } }],
            },
          ]),
          t0 + 710,
        ).ok,
      ).toBe(true);
      repo.completeRefresh(
        c2.refreshId,
        { type: 'done', coverage: 'window', checkpoint: null },
        t0 + 720,
      );

      const rejPending = repo.listReviews('pending');
      expect(rejPending.reviews).toHaveLength(1);
      const rejTarget = rejPending.reviews[0];
      const rejected = repo.rejectReview(rejTarget.left_ref, rejTarget.right_ref);
      expect(rejected?.review.status).toBe('rejected');
      expect(repo.listReviews('pending').reviews).toHaveLength(0);

      // Replay both entries -> MUST NOT re-suggest
      const c3 = repo.claimRefresh(qId, { manual: true, now: t0 + 800 });
      expect(c3.ok).toBe(true);
      if (!c3.ok) throw new Error('unexpected');
      expect(
        repo.commitBatch(
          c3.refreshId,
          makeBatch(1, 2, [
            {
              id: 'catalog:rej:1',
              refs: [{ id: 'main', title: '海雾残章', metadata: { volume: '1' } }],
            },
            {
              id: 'catalog:rej:2',
              refs: [{ id: 'main', title: '海雾残章', metadata: { volume: '2' } }],
            },
          ]),
          t0 + 810,
        ).ok,
      ).toBe(true);
      repo.completeRefresh(
        c3.refreshId,
        { type: 'done', coverage: 'window', checkpoint: null },
        t0 + 820,
      );

      expect(repo.listReviews('pending').reviews).toHaveLength(0);
      expect(repo.listReviews('rejected').reviews).toHaveLength(1);

      // Multi-ref work regression: Work 1 has 2 merged refs with same title; Work 2 has 1 unkeyed ref.
      // Replaying Work 1's second ref must NOT create a duplicate pending review for the same work pair!
      repo.upsertAccountAuthStatus('bulletin', 'demo-account', 'ready');
      const subBlt = repo.createSubscription(
        {
          name: '多引用简报',
          interval_s: 300,
          queries: [
            {
              source_id: 'bulletin',
              account_ref: 'demo-account',
              kind: 'channel',
              params: { channel: 'multi-ref' },
            },
          ],
        },
        t0,
      );
      const qBlt = subBlt.queries[0].id;
      completeBaseline(repo, qBlt, t0 + 850, [], { after_id: '1' });

      const cM1 = repo.claimRefresh(qId, { manual: true, now: t0 + 900 });
      expect(cM1.ok).toBe(true);
      if (!cM1.ok) throw new Error('unexpected');
      expect(
        repo.commitBatch(
          cM1.refreshId,
          makeBatch(1, 1, [
            {
              id: 'catalog:dupcheck:1',
              refs: [
                {
                  id: 'main',
                  title: '多源同名作品',
                  key: { namespace: 'catalog.gallery', value: '5001' },
                },
              ],
            },
          ]),
          t0 + 905,
        ).ok,
      ).toBe(true);
      repo.completeRefresh(
        cM1.refreshId,
        { type: 'done', coverage: 'window', checkpoint: null },
        t0 + 910,
      );

      const cM2 = repo.claimRefresh(qBlt, { manual: true, now: t0 + 920 });
      expect(cM2.ok).toBe(true);
      if (!cM2.ok) throw new Error('unexpected');
      expect(
        repo.commitBatch(
          cM2.refreshId,
          makeBatch(1, 1, [
            {
              id: 'multi-ref:10',
              refs: [
                {
                  id: 'main',
                  title: '多源同名作品',
                  key: { namespace: 'catalog.gallery', value: '5001' },
                },
              ],
            },
          ]),
          t0 + 925,
        ).ok,
      ).toBe(true);
      repo.completeRefresh(
        cM2.refreshId,
        { type: 'done', coverage: 'checkpoint', checkpoint: { after_id: '10' } },
        t0 + 930,
      );

      // Now add unkeyed same-title Work 2
      const cM3 = repo.claimRefresh(qId, { manual: true, now: t0 + 940 });
      expect(cM3.ok).toBe(true);
      if (!cM3.ok) throw new Error('unexpected');
      expect(
        repo.commitBatch(
          cM3.refreshId,
          makeBatch(1, 1, [
            {
              id: 'catalog:dupcheck:unkeyed',
              refs: [{ id: 'main', title: '多源同名作品' }],
            },
          ]),
          t0 + 945,
        ).ok,
      ).toBe(true);
      repo.completeRefresh(
        cM3.refreshId,
        { type: 'done', coverage: 'window', checkpoint: null },
        t0 + 950,
      );
      expect(repo.listReviews('pending').reviews).toHaveLength(1);

      // Replay bulletin's second ref on Work 1 -> MUST still have only 1 pending review!
      const cM4 = repo.claimRefresh(qBlt, { manual: true, now: t0 + 960 });
      expect(cM4.ok).toBe(true);
      if (!cM4.ok) throw new Error('unexpected');
      expect(
        repo.commitBatch(
          cM4.refreshId,
          makeBatch(1, 1, [
            {
              id: 'multi-ref:10',
              refs: [
                {
                  id: 'main',
                  title: '多源同名作品',
                  key: { namespace: 'catalog.gallery', value: '5001' },
                },
              ],
            },
          ]),
          t0 + 965,
        ).ok,
      ).toBe(true);
      repo.completeRefresh(
        cM4.refreshId,
        { type: 'done', coverage: 'checkpoint', checkpoint: { after_id: '10' } },
        t0 + 970,
      );
      expect(repo.listReviews('pending').reviews).toHaveLength(1);
      expect(db.checkIntegrity()).toBe(true);
    } finally {
      db.close();
    }
  });

  it('pagination failure preserves checkpoint & page-1 hits, while B succeeds empty; overlap recovery adds newer page-2 W8 once', () => {
    const { db, repo } = openHarness();
    const t0 = 1_700_000_000_000;

    try {
      repo.upsertAccountAuthStatus('bulletin', 'demo-account', 'ready');
      const subA = repo.createSubscription(
        {
          name: '简报A',
          interval_s: 300,
          queries: [
            {
              source_id: 'bulletin',
              account_ref: 'demo-account',
              kind: 'channel',
              params: { channel: 'harbor-watch' },
            },
          ],
        },
        t0,
      );
      const subB = repo.createSubscription(
        {
          name: '目录B',
          interval_s: 300,
          queries: [
            { source_id: 'catalog', kind: 'ranking', params: { board: 'weekly' } },
          ],
        },
        t0,
      );
      const qA = subA.queries[0].id;
      const qB = subB.queries[0].id;

      completeBaseline(repo, qA, t0 + 100, [], { after_id: '40' });
      completeBaseline(repo, qB, t0 + 100, [], null);

      const baseASuccess = repo.getQueryView(qA)!.last_success_at!;
      const baseBSuccess = repo.getQueryView(qB)!.last_success_at!;

      // A commits page 1 (W7), then fails on page 2 with auth_required
      const cA1 = repo.claimRefresh(qA, { manual: true, now: t0 + 1000 });
      expect(cA1.ok).toBe(true);
      if (!cA1.ok) throw new Error('unexpected');
      expect(
        repo.commitBatch(
          cA1.refreshId,
          makeBatch(1, 1, [
            {
              id: 'harbor-watch:43',
              published: '2026-12-11',
              refs: [
                {
                  id: 'atlas',
                  title: '潮汐图谱',
                  key: { namespace: 'catalog.gallery', value: '0007' },
                },
              ],
            },
          ]),
          t0 + 1010,
        ).ok,
      ).toBe(true);
      expect(
        repo.failRefresh(
          cA1.refreshId,
          {
            type: 'error',
            code: 'auth_required',
            scope: 'account',
            message: '第 2 页登录失效',
          },
          t0 + 1020,
        ).ok,
      ).toBe(true);

      // B succeeds with an empty page
      const cB1 = repo.claimRefresh(qB, { manual: true, now: t0 + 1050 });
      expect(cB1.ok).toBe(true);
      if (!cB1.ok) throw new Error('unexpected');
      expect(repo.commitBatch(cB1.refreshId, makeBatch(1, 0, []), t0 + 1060).ok).toBe(true);
      expect(
        repo.completeRefresh(
          cB1.refreshId,
          { type: 'done', coverage: 'window', checkpoint: null },
          t0 + 1070,
        ).ok,
      ).toBe(true);

      // Assert A kept old last_success_at & checkpoint, B advanced last_success_at
      const viewA1 = repo.getQueryView(qA)!;
      const viewB1 = repo.getQueryView(qB)!;
      expect(viewA1.last_success_at).toBe(baseASuccess);
      expect(viewA1.checkpoint).toEqual({ after_id: '40' });
      expect(viewA1.auth_status).toBe('auth_required');
      expect(viewA1.last_refresh?.status).toBe('failed');
      expect(viewA1.last_refresh?.batches).toBe(1);
      expect(viewB1.last_success_at).toBe(t0 + 1070);
      expect(viewB1.last_success_at).toBeGreaterThan(baseBSuccess);

      // Page 1 hit W7 is visible & markable read immediately
      const inboxMid = repo.listInbox({ filter: 'all' });
      expect(inboxMid.items).toHaveLength(1);
      const w7 = inboxMid.items[0];
      const readAt = t0 + 1200;
      repo.markWorkRead(w7.id, readAt);
      expect(repo.listInbox({ filter: 'all' }).counts.unread).toBe(0);

      // Re-auth A and recover with overlapping page 1 (W7) + page 2 newer W8 (published 2026-12-13 > 2026-12-11)
      repo.upsertAccountAuthStatus('bulletin', 'demo-account', 'ready');
      const cA2 = repo.claimRefresh(qA, { manual: true, now: t0 + 2000 });
      expect(cA2.ok).toBe(true);
      if (!cA2.ok) throw new Error('unexpected');
      expect(cA2.input.checkpoint).toEqual({ after_id: '40' });

      expect(
        repo.commitBatch(
          cA2.refreshId,
          makeBatch(1, 1, [
            {
              id: 'harbor-watch:43',
              published: '2026-12-11',
              refs: [
                {
                  id: 'atlas',
                  title: '潮汐图谱',
                  key: { namespace: 'catalog.gallery', value: '0007' },
                },
              ],
            },
          ]),
          t0 + 2010,
        ).ok,
      ).toBe(true);
      expect(
        repo.commitBatch(
          cA2.refreshId,
          makeBatch(2, 1, [
            {
              id: 'harbor-watch:46',
              published: '2026-12-13',
              refs: [
                {
                  id: 'main',
                  title: '远港星图',
                  key: { namespace: 'catalog.gallery', value: '0008' },
                },
              ],
            },
          ]),
          t0 + 2020,
        ).ok,
      ).toBe(true);
      expect(
        repo.completeRefresh(
          cA2.refreshId,
          { type: 'done', coverage: 'checkpoint', checkpoint: { after_id: '46' } },
          t0 + 2030,
        ).ok,
      ).toBe(true);

      const viewA2 = repo.getQueryView(qA)!;
      expect(viewA2.last_success_at).toBe(t0 + 2030);
      expect(viewA2.checkpoint).toEqual({ after_id: '46' });

      const finalInbox = repo.listInbox({ filter: 'all' });
      expect(finalInbox.items).toHaveLength(2);
      expect(finalInbox.counts.unread).toBe(1);
      const w7Final = finalInbox.items.find((w) => w.title === '潮汐图谱')!;
      const w8Final = finalInbox.items.find((w) => w.title === '远港星图')!;
      expect(w7Final.read_at).toBe(readAt);
      expect(w7Final.is_unread).toBe(false);
      expect(w8Final.is_unread).toBe(true);
      expect(w8Final.hits).toHaveLength(1);
      expect(db.checkIntegrity()).toBe(true);
    } finally {
      db.close();
    }
  });

  it('commit protocol strictness: rejects 0 batches, out-of-order batch, and late writes after pause/disable/retire', () => {
    const { db, repo } = openHarness();
    const t0 = 1_700_000_000_000;

    try {
      const sub = repo.createSubscription(
        {
          name: '目录周榜',
          interval_s: 300,
          queries: [
            { source_id: 'catalog', kind: 'ranking', params: { board: 'weekly' } },
          ],
        },
        t0,
      );
      const qId = sub.queries[0].id;

      // 1) 0 batches cannot complete; out-of-order batch rejected; duplicate active refresh blocked
      const c1 = repo.claimRefresh(qId, { manual: true, now: t0 + 100 });
      expect(c1.ok).toBe(true);
      if (!c1.ok) throw new Error('unexpected');

      const dupClaim = repo.claimRefresh(qId, { manual: true, now: t0 + 101 });
      expect(dupClaim.ok).toBe(false);
      if (!dupClaim.ok) {
        expect(dupClaim.outcome).toBe('already_running');
      }

      const zeroComplete = repo.completeRefresh(
        c1.refreshId,
        { type: 'done', coverage: 'window', checkpoint: null },
        t0 + 105,
      );
      expect(zeroComplete.ok).toBe(false);
      expect(zeroComplete.reason).toBe('no_batches_committed');

      const skipBatch = repo.commitBatch(c1.refreshId, makeBatch(2, 0, []), t0 + 106);
      expect(skipBatch.ok).toBe(false);

      expect(repo.commitBatch(c1.refreshId, makeBatch(1, 0, []), t0 + 107).ok).toBe(true);
      const dupBatch1 = repo.commitBatch(c1.refreshId, makeBatch(1, 0, []), t0 + 108);
      expect(dupBatch1.ok).toBe(false);

      // 2) Pausing source atomically interrupts running refresh and rejects late commitBatch/completeRefresh
      const pauseRes = repo.setSourcePaused('catalog', true, t0 + 120);
      expect(pauseRes.paused).toBe(true);
      expect(pauseRes.interruptedRefreshIds).toEqual([c1.refreshId]);

      expect(repo.commitBatch(c1.refreshId, makeBatch(2, 0, []), t0 + 121).ok).toBe(false);
      expect(
        repo.completeRefresh(
          c1.refreshId,
          { type: 'done', coverage: 'window', checkpoint: null },
          t0 + 122,
        ).ok,
      ).toBe(false);
      expect(repo.getQueryView(qId)!.last_success_at).toBeNull();

      // Resume source
      repo.setSourcePaused('catalog', false, t0 + 130);

      // 3) Disabling subscription atomically interrupts running refresh and rejects late writes
      const c2 = repo.claimRefresh(qId, { manual: true, now: t0 + 200 });
      expect(c2.ok).toBe(true);
      if (!c2.ok) throw new Error('unexpected');
      expect(repo.commitBatch(c2.refreshId, makeBatch(1, 0, []), t0 + 205).ok).toBe(true);

      const disableRes = repo.updateSubscription(sub.id, { enabled: false }, t0 + 210);
      expect(disableRes.interruptedRefreshIds).toEqual([c2.refreshId]);
      expect(repo.commitBatch(c2.refreshId, makeBatch(2, 0, []), t0 + 211).ok).toBe(false);
      expect(
        repo.completeRefresh(
          c2.refreshId,
          { type: 'done', coverage: 'window', checkpoint: null },
          t0 + 212,
        ).ok,
      ).toBe(false);
      expect(repo.getQueryView(qId)!.last_success_at).toBeNull();

      // Re-enable subscription
      repo.updateSubscription(sub.id, { enabled: true }, t0 + 220);

      // 4) Retiring query via param change atomically interrupts running refresh and rejects late writes
      const c3 = repo.claimRefresh(qId, { manual: true, now: t0 + 300 });
      expect(c3.ok).toBe(true);
      if (!c3.ok) throw new Error('unexpected');
      expect(repo.commitBatch(c3.refreshId, makeBatch(1, 0, []), t0 + 305).ok).toBe(true);

      const retireRes = repo.updateSubscription(
        sub.id,
        {
          queries: [
            { source_id: 'catalog', kind: 'ranking', params: { board: 'monthly' } },
          ],
        },
        t0 + 310,
      );
      expect(retireRes.interruptedRefreshIds).toEqual([c3.refreshId]);
      expect(repo.commitBatch(c3.refreshId, makeBatch(2, 0, []), t0 + 311).ok).toBe(false);
      expect(
        repo.completeRefresh(
          c3.refreshId,
          { type: 'done', coverage: 'window', checkpoint: null },
          t0 + 312,
        ).ok,
      ).toBe(false);
      expect(repo.getQueryView(qId)!.retired_at).toBe(t0 + 310);
      expect(repo.getQueryView(qId)!.last_success_at).toBeNull();
      expect(db.checkIntegrity()).toBe(true);
    } finally {
      db.close();
    }
  });

  it('subscription edit preserves baseline on rename/interval/pause/re-auth and retires old query on condition change', () => {
    const { db, repo } = openHarness();
    const t0 = 1_700_000_000_000;

    try {
      repo.upsertAccountAuthStatus('bulletin', 'demo-account', 'ready');
      const sub = repo.createSubscription(
        {
          name: '原始订阅',
          interval_s: 300,
          queries: [
            {
              source_id: 'bulletin',
              account_ref: 'demo-account',
              kind: 'channel',
              params: { channel: 'harbor-watch', max_pages: 3, include_text_only: true },
            },
          ],
        },
        t0,
      );
      const oldQueryId = sub.queries[0].id;

      completeBaseline(
        repo,
        oldQueryId,
        t0 + 100,
        [
          {
            id: 'harbor-watch:40',
            refs: [{ id: 'main', title: '盐风短篇集' }],
          },
        ],
        { after_id: '40' },
      );

      const baselineSuccessAt = repo.getQueryView(oldQueryId)!.last_success_at!;
      expect(baselineSuccessAt).not.toBeNull();

      // Rename
      repo.updateSubscription(sub.id, { name: '改名后的订阅' }, t0 + 200);
      // Change interval
      repo.updateSubscription(sub.id, { interval_s: 900 }, t0 + 210);
      // Pause & resume subscription
      repo.updateSubscription(sub.id, { enabled: false }, t0 + 220);
      repo.updateSubscription(sub.id, { enabled: true }, t0 + 230);
      // Pause & resume source
      repo.setSourcePaused('bulletin', true, t0 + 240);
      repo.setSourcePaused('bulletin', false, t0 + 250);
      // Re-authorize same account
      repo.upsertAccountAuthStatus('bulletin', 'demo-account', 'auth_required');
      repo.upsertAccountAuthStatus('bulletin', 'demo-account', 'ready');
      // Same query with different param key order
      repo.updateSubscription(
        sub.id,
        {
          queries: [
            {
              source_id: 'bulletin',
              account_ref: 'demo-account',
              kind: 'channel',
              params: { include_text_only: true, channel: 'harbor-watch', max_pages: 3 },
            },
          ],
        },
        t0 + 260,
      );

      const preserved = repo.getSubscription(sub.id)!;
      expect(preserved.name).toBe('改名后的订阅');
      expect(preserved.interval_s).toBe(900);
      expect(preserved.queries).toHaveLength(1);
      expect(preserved.queries[0].id).toBe(oldQueryId);
      expect(preserved.queries[0].last_success_at).toBe(baselineSuccessAt);
      expect(preserved.queries[0].checkpoint).toEqual({ after_id: '40' });
      expect(preserved.queries[0].is_baseline_pending).toBe(false);

      // Change params (channel) -> retires old query (preserving old hits!), creates new baseline query
      const changed = repo.updateSubscription(
        sub.id,
        {
          queries: [
            {
              source_id: 'bulletin',
              account_ref: 'demo-account',
              kind: 'channel',
              params: { channel: 'reef-notes', max_pages: 3, include_text_only: true },
            },
          ],
        },
        t0 + 300,
      );

      expect(changed.subscription.queries).toHaveLength(1);
      const newQuery = changed.subscription.queries[0];
      expect(newQuery.id).not.toBe(oldQueryId);
      expect(newQuery.last_success_at).toBeNull();
      expect(newQuery.checkpoint).toBeNull();
      expect(newQuery.is_baseline_pending).toBe(true);

      const oldQuery = repo.getQueryView(oldQueryId)!;
      expect(oldQuery.retired_at).toBe(t0 + 300);

      // Old hits are preserved!
      const inbox = repo.listInbox({ subscription_id: sub.id, filter: 'all' });
      expect(inbox.items).toHaveLength(1);
      expect(inbox.items[0].title).toBe('盐风短篇集');
      expect(inbox.items[0].hits[0].query_id).toBe(oldQueryId);

      // Changing source_id/kind/account_ref also retires current and creates fresh baseline query
      const changedSource = repo.updateSubscription(
        sub.id,
        {
          queries: [
            {
              source_id: 'catalog',
              kind: 'ranking',
              params: { board: 'weekly' },
            },
          ],
        },
        t0 + 400,
      );
      expect(changedSource.subscription.queries[0].source_id).toBe('catalog');
      expect(changedSource.subscription.queries[0].is_baseline_pending).toBe(true);
      expect(repo.getQueryView(newQuery.id)!.retired_at).toBe(t0 + 400);
      expect(db.checkIntegrity()).toBe(true);
    } finally {
      db.close();
    }
  });

  it('interrupted baseline continuation stays baseline and does NOT flood unread', () => {
    const stateDir = makeTempDir();
    let { db, repo } = openHarness(stateDir);
    const t0 = 1_700_000_000_000;

    try {
      const sub = repo.createSubscription(
        {
          name: '周榜',
          interval_s: 300,
          queries: [
            { source_id: 'catalog', kind: 'ranking', params: { board: 'weekly' } },
          ],
        },
        t0,
      );
      const qId = sub.queries[0].id;

      // Start first sync (baseline), commit batch 1, then simulate crash/restart
      const c1 = repo.claimRefresh(qId, { manual: true, now: t0 + 100 });
      expect(c1.ok).toBe(true);
      if (!c1.ok) throw new Error('unexpected');
      expect(c1.mode).toBe('baseline');

      expect(
        repo.commitBatch(
          c1.refreshId,
          makeBatch(1, 1, [
            {
              id: 'catalog:weekly:0001',
              refs: [
                {
                  id: 'main',
                  title: '黑潮航海志',
                  key: { namespace: 'catalog.gallery', value: '0001' },
                },
              ],
            },
          ]),
          t0 + 110,
        ).ok,
      ).toBe(true);

      // Simulate restart before completeRefresh
      db.close();
      ({ db, repo } = openHarness(stateDir));
      const recovered = db.recoverInterruptedRefreshes(t0 + 200);
      expect(recovered).toBe(1);

      const qAfterRestart = repo.getQueryView(qId)!;
      expect(qAfterRestart.last_success_at).toBeNull();
      expect(qAfterRestart.is_baseline_pending).toBe(true);
      expect(qAfterRestart.last_refresh?.status).toBe('interrupted');
      expect(repo.listInbox({ filter: 'all' }).counts.unread).toBe(0);

      // Resumed sync MUST still be baseline!
      const c2 = repo.claimRefresh(qId, { manual: true, now: t0 + 300 });
      expect(c2.ok).toBe(true);
      if (!c2.ok) throw new Error('unexpected');
      expect(c2.mode).toBe('baseline');

      expect(
        repo.commitBatch(
          c2.refreshId,
          makeBatch(1, 1, [
            {
              id: 'catalog:weekly:0001',
              refs: [
                {
                  id: 'main',
                  title: '黑潮航海志',
                  key: { namespace: 'catalog.gallery', value: '0001' },
                },
              ],
            },
          ]),
          t0 + 310,
        ).ok,
      ).toBe(true);
      expect(
        repo.commitBatch(
          c2.refreshId,
          makeBatch(2, 1, [
            {
              id: 'catalog:weekly:0002',
              refs: [
                {
                  id: 'main',
                  title: '灯塔守望录',
                  key: { namespace: 'catalog.gallery', value: '0002' },
                },
              ],
            },
          ]),
          t0 + 320,
        ).ok,
      ).toBe(true);
      expect(
        repo.completeRefresh(
          c2.refreshId,
          { type: 'done', coverage: 'window', checkpoint: null },
          t0 + 330,
        ).ok,
      ).toBe(true);

      const inbox = repo.listInbox({ filter: 'all' });
      expect(inbox.items).toHaveLength(2);
      expect(inbox.counts.baseline).toBe(2);
      expect(inbox.counts.unread).toBe(0);

      // Next sync is now incremental
      const c3 = repo.claimRefresh(qId, { manual: true, now: t0 + 400 });
      expect(c3.ok).toBe(true);
      if (!c3.ok) throw new Error('unexpected');
      expect(c3.mode).toBe('incremental');
      repo.interruptRefresh(c3.refreshId, 'cleanup', t0 + 405);
      expect(db.checkIntegrity()).toBe(true);
    } finally {
      db.close();
    }
  });

  it('persists monotonic rate-limit scopes (account, query, source) across DB reopen', () => {
    const stateDir = makeTempDir();
    let { db, repo } = openHarness(stateDir);
    const t0 = 1_700_000_000_000;

    try {
      repo.upsertAccountAuthStatus('bulletin', 'acc-1', 'ready');
      repo.upsertAccountAuthStatus('bulletin', 'acc-2', 'ready');

      const sub1 = repo.createSubscription(
        {
          name: '账号1频道1',
          interval_s: 60,
          queries: [
            {
              source_id: 'bulletin',
              account_ref: 'acc-1',
              kind: 'channel',
              params: { channel: 'harbor-watch' },
            },
          ],
        },
        t0,
      );
      const sub2 = repo.createSubscription(
        {
          name: '账号1频道2',
          interval_s: 60,
          queries: [
            {
              source_id: 'bulletin',
              account_ref: 'acc-1',
              kind: 'channel',
              params: { channel: 'reef-notes' },
            },
          ],
        },
        t0,
      );
      const sub3 = repo.createSubscription(
        {
          name: '账号2频道1',
          interval_s: 60,
          queries: [
            {
              source_id: 'bulletin',
              account_ref: 'acc-2',
              kind: 'channel',
              params: { channel: 'harbor-watch' },
            },
          ],
        },
        t0,
      );
      const q1 = sub1.queries[0].id;
      const q2 = sub2.queries[0].id;
      const q3 = sub3.queries[0].id;

      // Account-scoped limit on acc-1 (120s)
      const c1 = repo.claimRefresh(q1, { manual: true, now: t0 + 1000 });
      expect(c1.ok).toBe(true);
      if (!c1.ok) throw new Error('unexpected');
      repo.failRefresh(
        c1.refreshId,
        { type: 'error', code: 'limited', scope: 'account', retry_after_s: 120 },
        t0 + 1000,
      );

      // Shorter limit must NOT shorten existing not_before
      repo.setAccountNotBefore('bulletin', 'acc-1', t0 + 1000 + 10_000);
      expect(repo.getAccountState('bulletin', 'acc-1')?.not_before).toBe(
        t0 + 1000 + 120_000,
      );

      // Reopen DB -> acc-1 sibling q2 still blocked even for manual refresh, acc-2 q3 runs normally
      db.close();
      ({ db, repo } = openHarness(stateDir));

      const blockedSibling = repo.claimRefresh(q2, { manual: true, now: t0 + 5000 });
      expect(blockedSibling.ok).toBe(false);
      if (!blockedSibling.ok) {
        expect(blockedSibling.outcome).toBe('rate_limited');
      }

      const okOtherAccount = repo.claimRefresh(q3, { manual: true, now: t0 + 5000 });
      expect(okOtherAccount.ok).toBe(true);
      if (!okOtherAccount.ok) throw new Error('unexpected');

      // Query-scoped limit on q3 blocks ONLY q3
      repo.failRefresh(
        okOtherAccount.refreshId,
        { type: 'error', code: 'limited', scope: 'query', retry_after_s: 60 },
        t0 + 5000,
      );
      expect(repo.claimRefresh(q3, { manual: true, now: t0 + 6000 }).ok).toBe(false);

      // Source-scoped limit blocks all queries on bulletin regardless of account
      repo.setSourceNotBefore('bulletin', t0 + 500_000);
      expect(repo.claimRefresh(q1, { manual: true, now: t0 + 200_000 }).ok).toBe(false);
      expect(repo.claimRefresh(q3, { manual: true, now: t0 + 200_000 }).ok).toBe(false);
      expect(db.checkIntegrity()).toBe(true);
    } finally {
      db.close();
    }
  });

  it('computes filtered_unread and applies bulk markWorksRead strictly on the exact filter intersection, tab safety, and across pagination', () => {
    const { db, repo } = openHarness();
    const t0 = 1_700_000_000_000;

    try {
      repo.upsertAccountAuthStatus('bulletin', 'demo-account', 'ready');

      // Single subscription with BOTH catalog/weekly AND bulletin/harbor-watch queries
      const combinedSub = repo.createSubscription(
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
              params: { channel: 'harbor-watch' },
            },
          ],
        },
        t0,
      );
      const otherSub = repo.createSubscription(
        {
          name: '独立目录',
          interval_s: 300,
          queries: [
            {
              source_id: 'catalog',
              kind: 'ranking',
              params: { board: 'monthly', limit_pages: 2 },
            },
          ],
        },
        t0,
      );

      const qCat = combinedSub.queries.find((q) => q.source_id === 'catalog')!.id;
      const qBlt = combinedSub.queries.find((q) => q.source_id === 'bulletin')!.id;
      const qOther = otherSub.queries[0].id;

      // Baselines (baseline = 1 works, 0 unread)
      completeBaseline(repo, qCat, t0 + 100, [
        {
          id: 'catalog:weekly:0001',
          refs: [
            {
              id: 'main',
              title: '黑潮航海志',
              key: { namespace: 'catalog.gallery', value: '0001' },
            },
          ],
        },
      ]);
      completeBaseline(
        repo,
        qBlt,
        t0 + 120,
        [
          {
            id: 'harbor-watch:40',
            refs: [{ id: 'main', title: '盐风短篇集' }],
          },
        ],
        { after_id: '40' },
      );
      completeBaseline(repo, qOther, t0 + 140, []);

      // Incremental refresh:
      // - qCat hits W7《潮汐图谱》+ W9《潮汐副刊》
      // - qBlt hits W7《潮汐图谱》(shared!) + W10《静海测绘手稿》
      // - qOther hits W11《月度潮汐志》(outside combinedSub!)
      const runInc = (
        queryId: number,
        items: PageBatch['items'],
        now: number,
        checkpoint: Record<string, unknown> | null = null,
      ): void => {
        const c = repo.claimRefresh(queryId, { manual: true, now });
        expect(c.ok).toBe(true);
        if (!c.ok) throw new Error('unexpected');
        expect(repo.commitBatch(c.refreshId, makeBatch(1, items.length, items), now + 5).ok).toBe(
          true,
        );
        expect(
          repo.completeRefresh(
            c.refreshId,
            { type: 'done', coverage: checkpoint ? 'checkpoint' : 'window', checkpoint },
            now + 10,
          ).ok,
        ).toBe(true);
      };

      runInc(
        qCat,
        [
          {
            id: 'catalog:weekly:0007',
            refs: [
              {
                id: 'main',
                title: '潮汐图谱',
                metadata: { author: '海野晴' },
                key: { namespace: 'catalog.gallery', value: '0007' },
              },
            ],
          },
          {
            id: 'catalog:weekly:0009',
            refs: [
              {
                id: 'main',
                title: '潮汐副刊',
                metadata: { author: '海野晴' },
                key: { namespace: 'catalog.gallery', value: '0009' },
              },
            ],
          },
        ],
        t0 + 500,
      );
      runInc(
        qBlt,
        [
          {
            id: 'harbor-watch:43',
            refs: [
              {
                id: 'atlas',
                title: '潮汐图谱',
                metadata: { author: '海野晴' },
                key: { namespace: 'catalog.gallery', value: '0007' },
              },
            ],
          },
          {
            id: 'harbor-watch:44',
            refs: [{ id: 'main', title: '静海测绘手稿', metadata: { author: '苏岚' } }],
          },
        ],
        t0 + 600,
        { after_id: '44' },
      );
      runInc(
        qOther,
        [
          {
            id: 'catalog:monthly:0011',
            refs: [
              {
                id: 'main',
                title: '月度潮汐志',
                metadata: { author: '海野晴' },
                key: { namespace: 'catalog.gallery', value: '0011' },
              },
            ],
          },
        ],
        t0 + 700,
      );

      // Total unread across DB = 4: W7, W9, W10, W11
      const allInbox = repo.listInbox({ filter: 'all' });
      expect(allInbox.counts.unread).toBe(4);
      expect(allInbox.filtered_unread).toBe(4);

      // 1) Tab safety: baseline & read tabs ALWAYS report filtered_unread === 0 and markWorksRead updates 0 rows!
      const baseTab = repo.listInbox({
        filter: 'baseline',
        subscription_id: combinedSub.id,
      });
      expect(baseTab.items).toHaveLength(2);
      expect(baseTab.filtered_unread).toBe(0);

      const markBaseline = repo.markWorksRead(
        { filter: 'baseline', subscription_id: combinedSub.id },
        t0 + 800,
      );
      expect(markBaseline.updated_count).toBe(0);

      const readTab = repo.listInbox({
        filter: 'read',
        subscription_id: combinedSub.id,
      });
      expect(readTab.items).toHaveLength(0);
      expect(readTab.filtered_unread).toBe(0);

      const markReadTab = repo.markWorksRead(
        { filter: 'read', all_unread: true },
        t0 + 810,
      );
      expect(markReadTab.updated_count).toBe(0);
      expect(repo.listInbox({ filter: 'all' }).counts.unread).toBe(4);

      // 2) subscription_id + source_id + search intersection: matches ONLY W7《潮汐图谱》
      const subCatSearch = repo.listInbox({
        filter: 'unread',
        subscription_id: combinedSub.id,
        source_id: 'catalog',
        search: '图谱',
      });
      expect(subCatSearch.items.map((w) => w.title)).toEqual(['潮汐图谱']);
      expect(subCatSearch.filtered_unread).toBe(1);

      const markSearch = repo.markWorksRead(
        {
          filter: 'unread',
          subscription_id: combinedSub.id,
          source_id: 'catalog',
          search: '图谱',
        },
        t0 + 900,
      );
      expect(markSearch.updated_count).toBe(1);

      // W9, W10, W11 remain unread!
      expect(repo.listInbox({ filter: 'all' }).counts.unread).toBe(3);

      // Unread W7 again to test pagination semantics across pages (W7 & W9 both match combinedSub + catalog!)
      const w7Id = subCatSearch.items[0].id;
      repo.markWorkUnread(w7Id);
      expect(repo.listInbox({ filter: 'all' }).counts.unread).toBe(4);

      // 3) Pagination semantics (limit: 1): filtered_unread counts ALL pages (2), while items has 1!
      const paged = repo.listInbox({
        filter: 'unread',
        subscription_id: combinedSub.id,
        source_id: 'catalog',
        limit: 1,
        offset: 0,
      });
      expect(paged.items).toHaveLength(1);
      expect(paged.total).toBe(2);
      expect(paged.filtered_unread).toBe(2);

      // Bulk mark-read marks BOTH matching unread works across pages (W7 & W9),
      // leaving W10 (bulletin in SAME subscription!) and W11 (catalog in OTHER subscription!) UNREAD!
      const markCombined = repo.markWorksRead(
        {
          filter: 'unread',
          subscription_id: combinedSub.id,
          source_id: 'catalog',
        },
        t0 + 1000,
      );
      expect(markCombined.updated_count).toBe(2);

      const remainingUnread = repo.listInbox({ filter: 'unread' });
      expect(remainingUnread.counts.unread).toBe(2);
      expect(remainingUnread.items.map((w) => w.title).sort()).toEqual([
        '月度潮汐志',
        '静海测绘手稿',
      ]);
      expect(db.checkIntegrity()).toBe(true);
    } finally {
      db.close();
    }
  });
});
