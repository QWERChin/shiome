import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { createShiomeApp, type ShiomeApp } from '../packages/server/src/index.js';
import type {
  EntryItem, ReadonlyInboxResponse, ReadonlySourcesResponse, ReadonlyStatusResponse,
} from '../packages/shared/src/index.js';

function entry(id: string, title: string, key = id): EntryItem {
  return {
    id,
    published: '2026-01-01T00:00:00Z',
    refs: [{
      id: 'main', title, key: { namespace: 'demo.chapter', value: key },
      metadata: {
        unit_kind: 'chapter', series_title: '夜间书店', original_title: 'Midnight Books',
        chapter: '12', language: 'zh', url: 'https://private.invalid/',
        excerpt: 'private excerpt', alternate_keys: ['private'],
      },
    }],
  };
}

describe('agent read-only views', () => {
  let app: ShiomeApp;
  let primary: number;
  let alternate: number;
  let channel: number;
  let subscription: number;

  beforeEach(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shiome-agent-'));
    app = await createShiomeApp({ stateDir: dir, autoStartScheduler: false });
    app.repo.upsertAccountAuthStatus('telegram', 'private-account', 'ready');
    const sub = app.repo.createSubscription({
      name: 'private subscription', interval_s: 1200,
      queries: [
        { source_id: 'suwayomi', kind: 'library_updates', params: { keyword: 'private keyword' } },
        { source_id: 'suwayomi', kind: 'manga_chapters', params: { manga_id: '123' } },
        { source_id: 'telegram', kind: 'channel', params: { channel: '@private_channel' }, account_ref: 'private-account' },
      ],
    });
    [primary, alternate, channel] = sub.queries.map((q) => q.id);
    subscription = sub.id;
    return async () => {
      await app.close();
      fs.rmSync(dir, { recursive: true, force: true });
    };
  });

  function commit(qid: number, items: EntryItem[]) {
    const claim = app.repo.claimRefresh(qid, { manual: true });
    if (!claim.ok) throw new Error(claim.outcome);
    const id = claim.refreshId;
    expect(app.repo.commitBatch(id, { type: 'page', number: 1, scanned: items.length, items }).ok).toBe(true);
    expect(app.repo.completeRefresh(id, { type: 'done', coverage: 'window', checkpoint: null }).ok).toBe(true);
  }

  function get(resource: string) {
    return app.app.inject({ method: 'GET', url: '/api/readonly/' + resource });
  }

  async function inbox(params: Record<string, string> = {}): Promise<ReadonlyInboxResponse> {
    const response = await get('inbox?' + new URLSearchParams({ source_id: 'suwayomi', ...params }));
    expect(response.statusCode).toBe(200);
    expect(response.payload).not.toContain('private');
    return response.json();
  }

  it('returns static descriptors, status and bounded history without hydrating works or returning identity data', async () => {
    commit(primary, []);
    commit(primary, [entry('1', 'private title')]);
    const claim = app.repo.claimRefresh(primary, { manual: true });
    if (!claim.ok) throw new Error(claim.outcome);
    app.repo.failRefresh(claim.refreshId, {
      type: 'error', scope: 'query', code: 'unreachable', message: 'private server text',
    });
    const before = app.db.db.prepare('SELECT total_changes() AS n').get();
    const src = await get('sources');
    const sources: ReadonlySourcesResponse = src.json();
    expect(sources.sources.find((s) => s.descriptor.id === 'suwayomi')?.descriptor.queries[0].fields.length).toBeGreaterThan(0);
    expect(sources.sources.some((s) => s.descriptor.id === 'catalog')).toBe(false);
    const response = await get('status');
    const status: ReadonlyStatusResponse = response.json();
    expect(status.scheduler_running).toBe(false);
    expect(status.queries).toHaveLength(3);
    expect(status.counts.unread).toBe(1);
    expect(status.recent_checks).toEqual([]);
    const detail = await get('status?query_id=' + primary);
    const scoped: ReadonlyStatusResponse = detail.json();
    expect(scoped.queries).toHaveLength(1);
    expect(scoped.queries[0]).toMatchObject({ query_id: primary, interval_s: 1200, last_refresh: { status: 'failed' } });
    expect(scoped.recent_checks.map((r) => r.status)).toEqual(['failed', 'ok', 'ok']);
    for (const result of [src, response, detail]) {
      expect(result.statusCode).toBe(200);
      expect(result.payload).not.toMatch(/private|"(account_ref|subscription_name|error_message|unread_works|active_auth_session|params)":/);
    }
    expect(app.db.db.prepare('SELECT total_changes() AS n').get()).toEqual(before);
    expect(app.pool.getRuntimeStatus().dedicated_processes.every((p) => p.pid === null)).toBe(true);
    expect((await get('summary?limit=1')).json().unread_works).toHaveLength(1);
  });

  it('counts and pages by work but searches the same source and query hit, not other merged references', async () => {
    commit(channel, [entry('-1000000000123:9', 'private channel leak', 'shared')]);
    commit(primary, [entry('a', 'Primary chapter', 'shared'), entry('b', 'Chapter two')]);
    commit(alternate, [entry('c', 'Bonus only', 'shared')]);
    const before = app.db.db.prepare('SELECT total_changes() AS n').get();
    const all = await inbox({ filter: 'all' });
    expect(all.total).toBe(2);
    expect(all.items).toHaveLength(2);
    expect(all.items.flatMap((w) => w.hits)).toHaveLength(3);
    const first = await inbox({ filter: 'baseline', limit: '1' });
    const second = await inbox({ filter: 'baseline', limit: '1', offset: '1' });
    expect([...first.items, ...second.items]).toEqual(all.items);
    expect(await inbox({ filter: 'all', offset: '100' })).toMatchObject({ total: 2, items: [] });
    expect((await inbox({ filter: 'all', search: 'leak' })).total).toBe(0);
    expect((await inbox({ filter: 'all', search: 'private' })).total).toBe(0);
    expect((await inbox({ filter: 'all', search: '%' })).total).toBe(0);
    expect((await inbox({ filter: 'all', search: 'bonus', query_id: String(primary) })).total).toBe(0);
    const hit = await inbox({ filter: 'all', search: 'bonus' });
    expect(hit.total).toBe(1);
    expect(hit.items[0].hits).toEqual([{
      query_id: alternate, source_id: 'suwayomi', title: 'Bonus only', entry_published: '2026-01-01T00:00:00Z',
      metadata: { series_title: '夜间书店', unit_kind: 'chapter', original_title: 'Midnight Books', chapter: '12', language: 'zh' },
    }]);
    expect((await inbox({ filter: 'all', search: '书店' })).total).toBe(2);
    expect((await inbox({ filter: 'all', search: 'mIDNight' })).total).toBe(2);
    expect(app.db.db.prepare('SELECT total_changes() AS n').get()).toEqual(before);
  });

  it('distinguishes unread, baseline and already read new works; preserves disabled but not retired results', async () => {
    commit(primary, [entry('a', 'Before')]);
    commit(primary, [entry('b', 'After')]);
    const first = await inbox();
    expect(first.items.map((w) => w.hits[0].title)).toEqual(['After']);
    app.repo.markWorkRead(first.items[0].id);
    expect((await inbox()).total).toBe(0);
    expect((await inbox({ filter: 'new' })).total).toBe(1);
    expect((await inbox({ filter: 'read' })).total).toBe(1);
    app.repo.updateSubscription(subscription, { enabled: false });
    expect((await inbox({ filter: 'all' })).total).toBe(2);
    const status = await get('status?query_id=' + primary);
    expect(status.json().queries[0].enabled).toBe(false);
    app.repo.updateSubscription(subscription, {
      queries: [{ source_id: 'suwayomi', kind: 'library_updates', params: { keyword: 'other' } }],
    });
    expect((await inbox({ filter: 'all' })).total).toBe(0);
    expect((await get('status?query_id=' + primary)).statusCode).toBe(404);
    expect((await get('inbox?source_id=suwayomi&query_id=' + primary)).statusCode).toBe(404);
  });

  it('does not search or forward unexpected nested metadata, even in a title field', async () => {
    const item = entry('d', 'Ordinary title');
    item.refs[0].metadata = { original_title: { key: 'private hidden' }, language: 'zh' };
    commit(primary, [item]);
    expect((await inbox({ filter: 'all', search: 'hidden' })).total).toBe(0);
    const contents = await inbox({ filter: 'all' });
    expect(contents.items[0].hits[0].metadata).toEqual({ language: 'zh' });
  });

  it('rejects unscoped and channel content reads rather than widening the response', async () => {
    for (const route of [
      'status?query_id=-1', 'status?query_id=1e2', 'inbox', 'inbox?source_id=telegram',
      'inbox?source_id=suwayomi&limit=0', 'inbox?source_id=suwayomi&limit=201',
      'inbox?source_id=suwayomi&offset=-1', 'inbox?source_id=suwayomi&search=',
      'inbox?source_id=suwayomi&unknown=1',
    ]) expect((await get(route)).statusCode, route).toBe(400);
    expect((await get('inbox?source_id=suwayomi&query_id=' + channel)).statusCode).toBe(404);
    expect((await get('inbox?source_id=unknown')).statusCode).toBe(404);
  });

  it('projects structured AV fields and av.code keys while still stripping URLs, vids, and nested objects', async () => {
    const avSub = app.repo.createSubscription({
      name: 'private av sub',
      interval_s: 3600,
      queries: [
        { source_id: 'fanza', kind: 'ranking', params: { floor: 'av', term: 'weekly', limit_pages: 1 } },
      ],
    });
    const fanzaQ = avSub.queries[0]!.id;
    commit(fanzaQ, [
      {
        id: 'fanza:av:snos00525',
        published: '2026-12-15',
        refs: [{
          id: 'main',
          title: 'Sample AV Release',
          key: { namespace: 'av.code', value: 'SNOS-525' },
          metadata: {
            cid: 'snos00525',
            release_date: '2026-12-15',
            rank: 1,
            rating: 4.5,
            review_count: 120,
            maker: 'S1 NO.1 STYLE',
            label: 'S1',
            series: 'Demo Series',
            floor: 'av',
            actresses: ['瀬戸環奈', { nested: 'private' } as unknown as string, ''],
            genres: ['単体作品', 'ハイビジョン'],
            url: 'https://private.invalid/snos00525',
            vid: 'private-vid',
          },
        }],
      },
    ]);

    const res = await get('inbox?source_id=fanza&filter=all&search=snos-525');
    expect(res.statusCode).toBe(200);
    expect(res.payload).not.toContain('private');
    const data: ReadonlyInboxResponse = res.json();
    expect(data.total).toBe(1);
    expect(data.items[0]!.hits[0]!.metadata).toEqual({
      cid: 'snos00525',
      code: 'SNOS-525',
      work_key: 'av.code:SNOS-525',
      release_date: '2026-12-15',
      rank: 1,
      rating: 4.5,
      review_count: 120,
      maker: 'S1 NO.1 STYLE',
      label: 'S1',
      series: 'Demo Series',
      floor: 'av',
      actresses: ['瀬戸環奈'],
      genres: ['単体作品', 'ハイビジョン'],
    });
  });
});
