import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { EntryItem, PageBatch } from '../packages/shared/src/index.js';
import { BUILTIN_SOURCES } from '../packages/sources/src/index.js';
import { ShiomeDatabase } from '../packages/server/src/db/database.js';
import {
  isEligibleReviewTitle,
  ShiomeRepository,
  TITLE_MATCH_REVIEW_REASON,
} from '../packages/server/src/db/repository.js';

const tempDirs: string[] = [];
const activeDbs: ShiomeDatabase[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shiome-review-dedup-'));
  tempDirs.push(dir);
  return dir;
}

function openHarness(stateDir = makeTempDir()) {
  const db = new ShiomeDatabase(stateDir);
  activeDbs.push(db);
  const repo = new ShiomeRepository(db, () => BUILTIN_SOURCES);
  return { stateDir, db, repo };
}

function makeBatch(number: number, items: EntryItem[]): PageBatch {
  return {
    type: 'page',
    number,
    scanned: items.length,
    items,
  };
}

function runSingleBatchRefresh(
  repo: ShiomeRepository,
  queryId: number,
  items: EntryItem[],
  now: number,
  checkpoint: Record<string, unknown> | null = null,
): void {
  const claim = repo.claimRefresh(queryId, { manual: true, now });
  if (!claim.ok) {
    throw new Error(`claimRefresh failed: ${claim.outcome} ${claim.message ?? ''}`);
  }
  const commit = repo.commitBatch(claim.refreshId, makeBatch(1, items), now + 10);
  if (!commit.ok) {
    throw new Error(`commitBatch failed: ${commit.reason}`);
  }
  const done = repo.completeRefresh(
    claim.refreshId,
    {
      type: 'done',
      coverage: checkpoint ? 'checkpoint' : 'window',
      checkpoint,
    },
    now + 20,
  );
  if (!done.ok) {
    throw new Error(`completeRefresh failed: ${done.reason ?? 'unknown'}`);
  }
}

afterEach(() => {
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

describe('Review title eligibility filter', () => {
  it('rejects short, symbolic, numeric, hashtag, URL, key-label, and placeholder titles while preserving real titles', () => {
    const rejected = [
      '',
      '   ',
      '---',
      '——————',
      '🔥👇',
      '【】',
      '123456',
      '2026-12-18',
      '2026/12/18',
      '2026年12月18日',
      '第12话',
      'Vol. 2',
      'EP 03',
      '图',
      '合集',
      '推荐',
      '更新',
      '补档',
      '【合集】',
      'ok',
      'new',
      'wip',
      'v100',
      '#漫画',
      '#漫画 #汉化 #同人',
      '@example_channel',
      '#tag1 🔥',
      'https://telegra.ph/preview-01',
      't.me/example_channel/100',
      'ehentai.gallery:123456',
      'jm.album:999888',
      '频道消息 #150',
      'Telegram 消息 #42',
      'Telegram: Contact @example_channel',
      'Telegraph',
      'Telegra.ph',
      'Untitled',
      '无标题',
      'ExHentai.org',
      'Just a moment...',
      '标题：',
      'Author:',
    ];

    for (const title of rejected) {
      expect(isEligibleReviewTitle(title), `expected reject: ${JSON.stringify(title)}`).toBe(
        false,
      );
    }

    const accepted = [
      '海贼王',
      '深海图录',
      '灯塔旧志',
      '雾海双璧',
      '海雾残章',
      '黑潮航海志',
      '灯塔守望录',
      '多源同名作品',
      'Chainsaw Man',
      'Dune',
      'C# Programming',
      '黑潮航海志 #推荐',
    ];

    for (const title of accepted) {
      expect(isEligibleReviewTitle(title), `expected accept: ${JSON.stringify(title)}`).toBe(
        true,
      );
    }
  });
});

describe('Same-source O(N^2) pending_reviews suppression & cross-source preservation', () => {
  it('prevents O(N^2) pending_reviews explosion for 100 same-channel Telegram posts sharing template titles and distinct ehentai keys', () => {
    const { db, repo } = openHarness();
    const t0 = 1_750_000_000_000;

    repo.upsertAccountAuthStatus('telegram', 'main', 'ready');
    const subTg = repo.createSubscription(
      {
        name: 'TG 模板频道压力测试',
        interval_s: 300,
        queries: [
          {
            source_id: 'telegram',
            account_ref: 'main',
            kind: 'channel',
            params: { channel: '@sample_star_channel' },
          },
        ],
      },
      t0,
    );
    const qTg = subTg.queries[0].id;

    // Seed an existing ehentai work that will also be referenced by one of the Telegram template posts
    const subEh = repo.createSubscription(
      {
        name: 'EH 昨日榜',
        interval_s: 3600,
        queries: [{ source_id: 'ehentai', kind: 'toplist', params: { tl: '15' } }],
      },
      t0,
    );
    const qEh = subEh.queries[0].id;
    runSingleBatchRefresh(
      repo,
      qEh,
      [
        {
          id: 'ehentai:g:300001',
          refs: [
            {
              id: 'main',
              title: '远洋画册原本标题',
              key: { namespace: 'ehentai.gallery', value: '300001' },
            },
          ],
        },
      ],
      t0 + 100,
    );

    // 100 Telegram messages in one channel:
    // - 70 share a realistic 10-char Chinese template header (60 with distinct ehentai.gallery keys, 10 keyless)
    // - 19 have distinct ehentai.gallery keys with hashtag/template titles
    // - 11 keyless posts with noisy titles + 2 sharing a normal 6-char caption in the SAME channel
    const items: EntryItem[] = [];
    const chanId = '-1005550001';
    for (let i = 1; i <= 70; i += 1) {
      const hasKey = i <= 60;
      items.push({
        id: `${chanId}:${i}`,
        refs: [
          {
            id: 'main',
            title: '五星精选本子推荐合集',
            ...(hasKey
              ? { key: { namespace: 'ehentai.gallery', value: String(300000 + i) } }
              : {}),
            metadata: { channel_id: chanId, message_id: String(i) },
          },
        ],
      });
    }
    for (let i = 71; i <= 89; i += 1) {
      items.push({
        id: `${chanId}:${i}`,
        refs: [
          {
            id: 'main',
            title: i % 2 === 0 ? '#五星 #汉化' : '每日画廊精选搬运',
            key: { namespace: 'ehentai.gallery', value: String(300000 + i) },
            metadata: { channel_id: chanId, message_id: String(i) },
          },
        ],
      });
    }
    const noisyTitles = [
      '频道消息 #90',
      'Telegram 消息 #91',
      '🔥',
      '推荐',
      '2026-12-18',
      'https://telegra.ph/p-95',
      'Telegraph',
      '标题：',
      '#标签1 #标签2',
      '同频道双贴普通标题',
      '同频道双贴普通标题',
    ];
    noisyTitles.forEach((title, idx) => {
      const msgId = 90 + idx;
      items.push({
        id: `${chanId}:${msgId}`,
        refs: [
          {
            id: 'main',
            title,
            metadata: { channel_id: chanId, message_id: String(msgId) },
          },
        ],
      });
    });

    runSingleBatchRefresh(repo, qTg, items, t0 + 200, { after_id: '100' });

    const pending = repo.listReviews('pending');
    expect(pending.reviews).toHaveLength(0);
    expect(pending.counts.pending).toBe(0);
    // Work 300001 merged cleanly between ehentai and telegram, while remaining 99 stayed distinct
    expect(repo.listInbox({ filter: 'all' }).total).toBe(100);
    expect(db.checkIntegrity()).toBe(true);
  });

  it('preserves genuine cross-source, cross-channel, and cross-namespace title reviews while blocking same-namespace key conflicts', () => {
    const { db, repo } = openHarness();
    const t0 = 1_750_000_000_000;

    repo.upsertAccountAuthStatus('telegram', 'main', 'ready');
    repo.upsertAccountAuthStatus('exhentai', 'main', 'ready');

    const subTgA = repo.createSubscription(
      {
        name: 'TG 频道甲',
        interval_s: 300,
        queries: [
          {
            source_id: 'telegram',
            account_ref: 'main',
            kind: 'channel',
            params: { channel: '@chan_alpha' },
          },
        ],
      },
      t0,
    );
    const subTgB = repo.createSubscription(
      {
        name: 'TG 频道乙',
        interval_s: 300,
        queries: [
          {
            source_id: 'telegram',
            account_ref: 'main',
            kind: 'channel',
            params: { channel: '@chan_beta' },
          },
        ],
      },
      t0,
    );
    const subEx = repo.createSubscription(
      {
        name: 'ExHentai 搜索',
        interval_s: 3600,
        queries: [
          {
            source_id: 'exhentai',
            account_ref: 'main',
            kind: 'popular',
            params: {},
          },
        ],
      },
      t0,
    );
    const subJm = repo.createSubscription(
      {
        name: 'JM 周榜',
        interval_s: 3600,
        queries: [{ source_id: 'jm', kind: 'ranking', params: { period: 'weekly' } }],
      },
      t0,
    );

    // 1) Cross-source: telegram (keyless) <-> exhentai (keyed)
    runSingleBatchRefresh(
      repo,
      subTgA.queries[0].id,
      [
        {
          id: '-100111:1',
          refs: [
            {
              id: 'main',
              title: '星海航路图鉴',
              metadata: { channel_id: '-100111' },
            },
          ],
        },
        {
          id: '-100111:2',
          refs: [
            {
              id: 'main',
              title: '远洋白鲸记',
              metadata: { channel_id: '-100111' },
            },
          ],
        },
      ],
      t0 + 100,
    );

    runSingleBatchRefresh(
      repo,
      subEx.queries[0].id,
      [
        {
          id: 'ex:77777',
          refs: [
            {
              id: 'main',
              title: '星海航路图鉴',
              key: { namespace: 'ehentai.gallery', value: '77777' },
            },
          ],
        },
        // Cross-namespace candidate (ehentai.gallery vs jm.album) -> SHOULD surface review
        {
          id: 'ex:88881',
          refs: [
            {
              id: 'main',
              title: '跨站同人合志',
              key: { namespace: 'ehentai.gallery', value: '88881' },
            },
          ],
        },
        // Same-namespace conflicting keys (88882 vs 88883) -> MUST NOT surface review
        {
          id: 'ex:88882',
          refs: [
            {
              id: 'main',
              title: '同站不同画廊作品',
              key: { namespace: 'ehentai.gallery', value: '88882' },
            },
          ],
        },
        {
          id: 'ex:88883',
          refs: [
            {
              id: 'main',
              title: '同站不同画廊作品',
              key: { namespace: 'ehentai.gallery', value: '88883' },
            },
          ],
        },
      ],
      t0 + 200,
    );

    // 2) Cross-channel Telegram: channel -100222 matches channel -100111 on '远洋白鲸记'
    runSingleBatchRefresh(
      repo,
      subTgB.queries[0].id,
      [
        {
          id: '-100222:1',
          refs: [
            {
              id: 'main',
              title: '远洋白鲸记',
              metadata: { channel_id: '-100222' },
            },
          ],
        },
      ],
      t0 + 300,
    );

    // 3) Cross-namespace JM <-> ExHentai on '跨站同人合志'
    runSingleBatchRefresh(
      repo,
      subJm.queries[0].id,
      [
        {
          id: 'jm:99991',
          refs: [
            {
              id: 'main',
              title: '跨站同人合志',
              key: { namespace: 'jm.album', value: '99991' },
            },
          ],
        },
      ],
      t0 + 400,
    );

    const pendingTitles = repo
      .listReviews('pending')
      .reviews.map((r) => r.left.title)
      .sort();
    expect(pendingTitles).toEqual(['星海航路图鉴', '跨站同人合志', '远洋白鲸记'].sort());
    expect(db.checkIntegrity()).toBe(true);
  });

  it('caps same-source template titles at >2 works, auto-pruning pending pairs while preserving rejected/accepted history', () => {
    const { db, repo } = openHarness();
    const t0 = 1_750_000_000_000;

    const sub = repo.createSubscription(
      {
        name: '目录模板测试',
        interval_s: 300,
        queries: [{ source_id: 'catalog', kind: 'ranking', params: { board: 'weekly' } }],
      },
      t0,
    );
    const qId = sub.queries[0].id;

    // 1) Two keyless works share '双生海图' -> 1 pending review
    runSingleBatchRefresh(
      repo,
      qId,
      [
        { id: 'cat:t1', refs: [{ id: 'main', title: '双生海图' }] },
        { id: 'cat:t2', refs: [{ id: 'main', title: '双生海图' }] },
      ],
      t0 + 100,
    );
    expect(repo.listReviews('pending').reviews).toHaveLength(1);

    // 2) Third work arrives with the same title -> proves template (>2), prunes stale pending pair -> 0 pending!
    runSingleBatchRefresh(
      repo,
      qId,
      [
        { id: 'cat:t3', refs: [{ id: 'main', title: '双生海图' }] },
        { id: 'cat:t4', refs: [{ id: 'main', title: '双生海图' }] },
        { id: 'cat:t5', refs: [{ id: 'main', title: '双生海图' }] },
      ],
      t0 + 200,
    );
    expect(repo.listReviews('pending').reviews).toHaveLength(0);

    // 3) Human rejected & accepted reviews MUST NEVER be deleted when a 3rd same-title entry arrives
    runSingleBatchRefresh(
      repo,
      qId,
      [
        { id: 'cat:r1', refs: [{ id: 'main', title: '已否决样本' }] },
        { id: 'cat:r2', refs: [{ id: 'main', title: '已否决样本' }] },
        { id: 'cat:a1', refs: [{ id: 'main', title: '已确认样本' }] },
        { id: 'cat:a2', refs: [{ id: 'main', title: '已确认样本' }] },
      ],
      t0 + 300,
    );
    const pendingBefore = repo.listReviews('pending').reviews;
    const rejPair = pendingBefore.find((r) => r.left.title === '已否决样本')!;
    const accPair = pendingBefore.find((r) => r.left.title === '已确认样本')!;
    expect(rejPair).toBeDefined();
    expect(accPair).toBeDefined();

    repo.rejectReview(rejPair.left_ref, rejPair.right_ref);
    repo.acceptReview(accPair.left_ref, accPair.right_ref, t0 + 350);

    runSingleBatchRefresh(
      repo,
      qId,
      [
        { id: 'cat:r3', refs: [{ id: 'main', title: '已否决样本' }] },
        { id: 'cat:a3', refs: [{ id: 'main', title: '已确认样本' }] },
        { id: 'cat:a4', refs: [{ id: 'main', title: '已确认样本' }] },
      ],
      t0 + 400,
    );

    expect(repo.listReviews('pending').reviews).toHaveLength(0);
    expect(repo.listReviews('rejected').reviews).toHaveLength(1);
    expect(repo.listReviews('accepted').reviews).toHaveLength(1);
    expect(db.checkIntegrity()).toBe(true);
  });

  it('idempotently prunes legacy noisy pending reviews on DB reopen while preserving accepted, rejected, key-conflict, and valid pending reviews', () => {
    const stateDir = makeTempDir();
    const t0 = 1_750_000_000_000;

    // Phase 1: seed DB and manually inject legacy noisy pending reviews (simulating pre-fix DB)
    const db1 = new ShiomeDatabase(stateDir);
    activeDbs.push(db1);
    const repo1 = new ShiomeRepository(db1, () => BUILTIN_SOURCES);

    const insertWork = db1.db.prepare(
      `INSERT INTO works (first_seen_at, baseline, read_at) VALUES (?, 0, NULL)`,
    );
    const insertWorkKey = db1.db.prepare(
      `INSERT INTO work_keys (namespace, value, work_id) VALUES (?, ?, ?)`,
    );
    const insertEntry = db1.db.prepare(
      `INSERT INTO entries (source_id, remote_id, published) VALUES (?, ?, NULL)`,
    );
    const insertRef = db1.db.prepare(
      `INSERT INTO refs (entry_id, local_id, title, metadata_json, key_namespace, key_value, work_id)
       VALUES (?, 'main', ?, ?, ?, ?, ?)`,
    );
    const insertReview = db1.db.prepare(
      `INSERT INTO reviews (left_ref, right_ref, status, reason) VALUES (?, ?, ?, ?)`,
    );

    const addRef = (opts: {
      sourceId: string;
      remoteId: string;
      title: string;
      metadata?: Record<string, unknown>;
      key?: { namespace: string; value: string };
    }) => {
      const workId = Number(insertWork.run(t0).lastInsertRowid);
      if (opts.key) {
        insertWorkKey.run(opts.key.namespace, opts.key.value, workId);
      }
      const entryId = Number(
        insertEntry.run(opts.sourceId, opts.remoteId).lastInsertRowid,
      );
      const refId = Number(
        insertRef.run(
          entryId,
          opts.title,
          opts.metadata ? JSON.stringify(opts.metadata) : null,
          opts.key?.namespace ?? null,
          opts.key?.value ?? null,
          workId,
        ).lastInsertRowid,
      );
      return { workId, refId };
    };

    // 1) Legacy Telegram template explosion: 10 refs in same channel with distinct keys -> 45 noisy pending pairs
    const tgRefs: number[] = [];
    for (let i = 1; i <= 10; i += 1) {
      const { refId } = addRef({
        sourceId: 'telegram',
        remoteId: `-100999:${i}`,
        title: '五星推荐每日精选',
        metadata: { channel_id: '-100999' },
        key: { namespace: 'ehentai.gallery', value: String(90000 + i) },
      });
      tgRefs.push(refId);
    }
    for (let i = 0; i < tgRefs.length; i += 1) {
      for (let j = i + 1; j < tgRefs.length; j += 1) {
        insertReview.run(tgRefs[i], tgRefs[j], 'pending', TITLE_MATCH_REVIEW_REASON);
      }
    }

    // 2) Legacy noisy short/hashtag pending pair
    const h1 = addRef({ sourceId: 'bulletin', remoteId: 'h:1', title: '#推荐' });
    const h2 = addRef({ sourceId: 'catalog', remoteId: 'h:2', title: '#推荐' });
    insertReview.run(h1.refId, h2.refId, 'pending', TITLE_MATCH_REVIEW_REASON);

    // 3) Legacy accepted & rejected human decisions on noisy titles -> MUST SURVIVE!
    const acc1 = addRef({ sourceId: 'telegram', remoteId: '-100999:acc1', title: '#历史确认' });
    const acc2 = addRef({ sourceId: 'telegram', remoteId: '-100999:acc2', title: '#历史确认' });
    insertReview.run(acc1.refId, acc2.refId, 'accepted', TITLE_MATCH_REVIEW_REASON);

    const rej1 = addRef({ sourceId: 'telegram', remoteId: '-100999:rej1', title: '#历史否决' });
    const rej2 = addRef({ sourceId: 'telegram', remoteId: '-100999:rej2', title: '#历史否决' });
    insertReview.run(rej1.refId, rej2.refId, 'rejected', TITLE_MATCH_REVIEW_REASON);

    // 4) Key-conflict pending review -> MUST SURVIVE!
    const kc1 = addRef({
      sourceId: 'bulletin',
      remoteId: 'kc:1',
      title: '冲突作品甲',
      key: { namespace: 'catalog.gallery', value: '0001' },
    });
    const kc2 = addRef({
      sourceId: 'catalog',
      remoteId: 'kc:2',
      title: '冲突作品乙',
      key: { namespace: 'catalog.gallery', value: '0002' },
    });
    insertReview.run(kc1.refId, kc2.refId, 'pending', '补链标识冲突，需人工核对');

    // 5) Valid cross-source pending review -> MUST SURVIVE!
    const ok1 = addRef({ sourceId: 'bulletin', remoteId: 'ok:1', title: '黑潮航海志' });
    const ok2 = addRef({ sourceId: 'catalog', remoteId: 'ok:2', title: '黑潮航海志' });
    insertReview.run(ok1.refId, ok2.refId, 'pending', TITLE_MATCH_REVIEW_REASON);

    expect(repo1.listReviews('pending').counts.pending).toBe(45 + 1 + 1 + 1);
    db1.close();
    activeDbs.pop();

    // Phase 2: Cold restart (new ShiomeRepository triggers idempotent cleanup automatically)
    const { db: db2, repo: repo2 } = openHarness(stateDir);
    const pendingAfter = repo2.listReviews('pending');
    expect(pendingAfter.counts.pending).toBe(2);
    expect(pendingAfter.reviews.map((r) => r.reason).sort()).toEqual(
      ['补链标识冲突，需人工核对', TITLE_MATCH_REVIEW_REASON].sort(),
    );
    expect(
      pendingAfter.reviews.some(
        (r) => r.left.title === '黑潮航海志' && r.right.title === '黑潮航海志',
      ),
    ).toBe(true);
    expect(repo2.listReviews('accepted').counts.accepted).toBe(1);
    expect(repo2.listReviews('rejected').counts.rejected).toBe(1);

    // Strictly idempotent on repeated calls
    expect(repo2.pruneNoisyPendingTitleReviews()).toBe(0);
    expect(db2.checkIntegrity()).toBe(true);
  });

  it('suppresses and prunes globally ambiguous titles shared across >4 distinct works even across different sources', () => {
    const { db, repo } = openHarness();
    const t0 = 1_750_000_000_000;

    repo.upsertAccountAuthStatus('bulletin', 'demo', 'ready');
    repo.upsertAccountAuthStatus('exhentai', 'main', 'ready');
    repo.upsertAccountAuthStatus('telegram', 'main', 'ready');

    const sources: Array<{
      name: string;
      query: Parameters<ShiomeRepository['createSubscription']>[0]['queries'][0];
      entryPrefix: string;
      metadata?: Record<string, unknown>;
    }> = [
      {
        name: '源1',
        query: { source_id: 'catalog', kind: 'ranking', params: { board: 'weekly' } },
        entryPrefix: 'cat',
      },
      {
        name: '源2',
        query: {
          source_id: 'bulletin',
          account_ref: 'demo',
          kind: 'channel',
          params: { channel: 'ch-global' },
        },
        entryPrefix: 'blt',
      },
      {
        name: '源3',
        query: { source_id: 'ehentai', kind: 'toplist', params: { tl: '15' } },
        entryPrefix: 'eh',
      },
      {
        name: '源4',
        query: { source_id: 'jm', kind: 'ranking', params: { period: 'weekly' } },
        entryPrefix: 'jm',
      },
      {
        name: '源5',
        query: {
          source_id: 'telegram',
          account_ref: 'main',
          kind: 'channel',
          params: { channel: '@chan_global' },
        },
        entryPrefix: '-100888',
        metadata: { channel_id: '-100888' },
      },
    ];

    const queryIds = sources.map(
      (s, idx) =>
        repo.createSubscription(
          { name: s.name, interval_s: 300, queries: [s.query] },
          t0 + idx,
        ).queries[0].id,
    );

    // Works 1..4 across 4 distinct sources: bounded cross-source reviews exist
    for (let i = 0; i < 4; i += 1) {
      runSingleBatchRefresh(
        repo,
        queryIds[i],
        [
          {
            id: `${sources[i].entryPrefix}:global-1`,
            refs: [
              {
                id: 'main',
                title: '全局通用系列名',
                ...(sources[i].metadata ? { metadata: sources[i].metadata } : {}),
              },
            ],
          },
        ],
        t0 + 100 + i * 50,
      );
    }
    expect(repo.listReviews('pending').counts.pending).toBe(6);

    // 5th distinct work across a 5th source exceeds MAX_TOTAL_WORKS_FOR_TITLE_REVIEW (4) -> prunes all pending noise!
    runSingleBatchRefresh(
      repo,
      queryIds[4],
      [
        {
          id: `${sources[4].entryPrefix}:1`,
          refs: [
            {
              id: 'main',
              title: '全局通用系列名',
              metadata: sources[4].metadata,
            },
          ],
        },
      ],
      t0 + 500,
    );
    expect(repo.listReviews('pending').counts.pending).toBe(0);
    expect(db.checkIntegrity()).toBe(true);
  });
});
