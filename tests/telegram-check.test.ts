import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import type { EntryItem, ReadonlyTelegramResponse } from '../packages/shared/src/index.js';
import { createShiomeApp, type ShiomeApp } from '../packages/server/src/index.js';
import { checkTelegram } from '../packages/web/src/utils/telegramCheck.js';

const channel = '-1000000000123';
const other = '-1000000000456';

function message(id: number, refs: string[], peer = channel, media = true): EntryItem {
  return {
    id: `${peer}:${id}`,
    refs: refs.map((value) => ({
      id: value,
      title: `Fictional post ${value}`,
      key: { namespace: 'demo.book', value },
      metadata: {
        message_id: String(id), channel_id: peer, has_media: media,
        excerpt: 'private fixture', relay_urls: ['fixture.invalid'],
      },
    })),
  };
}

const ledger = {
  chat_dir: 'Example-c123', checked_id: 8,
  pending: [
    { message_id: 2, submit_state: 'accepted', album_first_id: null },
    { message_id: 5, submit_state: 'waiting', album_first_id: 5 },
    { message_id: 5, submit_state: 'waiting', album_first_id: 5 },
    { message_id: 6, submit_state: 'waiting', album_first_id: 5 },
  ],
  failed: [{ message_id: 4 }], skipped: [{ message_id: 1 }],
};

function file(data: object) {
  return { text: async () => JSON.stringify({ channels: data }) };
}

describe('read-only Telegram handoff', () => {
  let service: ShiomeApp;
  let query: number;
  let second: number;
  let catalog: number;

  function commit(qid: number, items: EntryItem[], checkpoint?: number) {
    const repo = service.repo;
    const claim = repo.claimRefresh(qid, { manual: true });
    if (!claim.ok) throw new Error(claim.outcome);
    const refresh = claim.refreshId;
    expect(repo.commitBatch(refresh, {
      type: 'page', number: 1, scanned: items.length, items,
    }).ok).toBe(true);
    if (checkpoint !== undefined) {
      expect(repo.completeRefresh(refresh, {
        type: 'done', coverage: 'window', checkpoint: { after_id: String(checkpoint) },
      }).ok).toBe(true);
    }
    return refresh;
  }

  function get(params: string) {
    return service.app.inject({ method: 'GET', url: '/api/readonly/telegram?' + params });
  }

  async function page(after: number, limit = 2): Promise<ReadonlyTelegramResponse> {
    const res = await get(`query_id=${query}&after_id=${after}&limit=${limit}`);
    expect(res.statusCode).toBe(200);
    return res.json();
  }

  beforeEach(async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shiome-telegram-check-'));
    service = await createShiomeApp({ stateDir, autoStartScheduler: false });
    const { repo } = service;
    repo.upsertAccountAuthStatus('telegram', 'test-account', 'ready');
    const sub = repo.createSubscription({
      name: 'Fictional handoff',
      queries: [
        ...['@example_channel', '@second_channel'].map((name) => ({
          source_id: 'telegram', kind: 'channel', account_ref: 'test-account',
          params: { channel: name },
        })),
        { source_id: 'catalog', kind: 'ranking', params: { board: 'weekly' } },
      ],
    });
    [query, second, catalog] = sub.queries.map((q) => q.id);
    return async () => {
      await service.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    };
  });

  it('counts posts rather than works, includes baseline and read hits, and never calls a source or writes', async () => {
    const { repo } = service;
    commit(query, [message(5, ['a']), message(2, ['b']), message(9, ['c', 'd'])], 9);
    commit(second, [message(9, ['c'], other), message(11, ['x'], other)], 11);
    commit(catalog, [{ id: 'extra', refs: [
      { id: 'main', title: 'Another title', key: { namespace: 'demo.book', value: 'c' } },
    ] }], 1);
    commit(query, [message(9, ['c', 'd']), message(10, ['e']), message(12, ['e'], channel, false)], 12);
    const work = repo.listInbox().items.find((w) => w.keys.some((k) => k.value === 'c'))!;
    repo.markWorkRead(work.id);
    const before = service.db.db.prepare('SELECT total_changes() n').get();
    const a = await page(8, 1);
    expect(a).toMatchObject({
      channel_id: channel, checkpoint_id: 12, next_after_id: 9,
      items: [{ message_id: 9, has_media: true, has_baseline: true, has_read: true, has_unread: false }],
    });
    expect(JSON.stringify(a)).not.toMatch(/fixture|title|account|example_channel|excerpt|relay_urls/i);
    const b = await page(9);
    expect(b.items.map((m) => [m.message_id, m.has_media, m.has_unread])).toEqual([
      [10, true, true], [12, false, true],
    ]);
    expect(b.next_after_id).toBeNull();
    expect((await page(12)).items).toEqual([]);
    expect(service.db.db.prepare('SELECT total_changes() n').get()).toEqual(before);
    expect(service.pool.getRuntimeStatus().dedicated_processes.every((p) => !p.pid)).toBe(true);
  });

  it('matches a local ledger across pages by numeric channel, not name, and keeps older tasks separate', async () => {
    commit(query, [message(2, ['a']), message(5, ['a']), message(9, ['b'])], 9);
    commit(query, [message(10, ['c']), message(12, ['d'])], 12);
    const calls: number[] = [];
    const report = await checkTelegram(async (after) => {
      calls.push(after);
      return page(after);
    }, file({ oldAlias: ledger, example_channel: { ...ledger, chat_dir: 'Other-c456' } }));
    expect(calls).toEqual([0, 5, 10]);
    expect(report).toMatchObject({
      after: 8, seen: 5, media: 3, baseline: 1, unread: 2, read: 0,
      groups: [
        { key: 'waiting', total: 2, matches: [5], unseen: [6], albumHits: 1, albumCount: 1 },
        { key: 'accepted', total: 1, matches: [2], albumHits: 0, albumCount: 0 },
        { key: 'failed', total: 1, matches: [] },
        { key: 'skipped', total: 1, matches: [] },
      ],
    });
    expect(report.newer.map((m) => m.message_id)).toEqual([9, 10, 12]);
    const manual = await checkTelegram(page, '9');
    expect(manual.newer.map((m) => m.message_id)).toEqual([10, 12]);
    expect(manual.groups).toBeNull();
    await expect(checkTelegram(page, file({ wrong: { ...ledger, chat_dir: 'X-c456' } }))).rejects.toThrow(/频道/);
    await expect(checkTelegram(page, file({ a: ledger, b: ledger }))).rejects.toThrow(/频道/);
    await expect(checkTelegram(page, { text: async () => 'not JSON: private' })).rejects.toThrow(/^旧账本不是有效的 JSON 文件。$/);
    await expect(checkTelegram(page, file({ a: { ...ledger, checked_id: -1 } }))).rejects.toThrow(/编号/);
    const invalid = { ...ledger, pending: [{ message_id: 1, submit_state: 'failed' }] };
    await expect(checkTelegram(page, file({ a: invalid }))).rejects.toThrow(/状态/);
    const conflict = { ...ledger, pending: [...ledger.pending, { message_id: 2, submit_state: 'waiting' }] };
    await expect(checkTelegram(page, file({ a: conflict }))).rejects.toThrow(/同一消息/);
  });

  it('reports partial data without advancing the success checkpoint or mixing refreshes', async () => {
    expect(await page(0)).toMatchObject({ channel_id: null, checkpoint_id: null, items: [] });
    await expect(checkTelegram(page, file({ a: ledger }))).rejects.toThrow(/无法确认频道/);
    commit(query, [message(8, ['a'])], 8);
    const refresh = commit(query, [message(10, ['b']), message(11, ['c'])]);
    await expect(checkTelegram(async (after) => {
      const result = await page(after);
      if (!after) service.repo.failRefresh(refresh, {
        type: 'error', scope: 'query', code: 'unreachable', message: 'private fixture',
      });
      return result;
    }, '0')).rejects.toThrow(/查询发生变化/);
    const partial = await page(8);
    expect(partial).toMatchObject({ checkpoint_id: 8, last_refresh: { status: 'failed' } });
    expect(partial.items.map((m) => m.message_id)).toEqual([10, 11]);
    expect(JSON.stringify(partial)).not.toContain('private fixture');
    await expect(checkTelegram(async () => ({ ...partial, next_after_id: 8 }), '8')).rejects.toThrow(/分页/);
  });

  it('rejects malformed requests, non-channel and retired queries, and changed numeric identity', async () => {
    for (const invalid of [
      '', 'query_id=-1', 'query_id=3e0', 'query_id=1&after_id=', 'query_id=1&after_id=-1',
      'query_id=1&after_id=9007199254740992', 'query_id=1&limit=201', 'query_id=1&limit=0',
    ]) expect((await get(invalid)).statusCode).toBe(400);
    expect((await get(`query_id=${catalog}`)).statusCode).toBe(404);
    expect((await get('query_id=99999')).statusCode).toBe(404);
    commit(query, [message(5, ['b']), message(6, ['c'], other)], 6);
    expect((await get(`query_id=${query}&after_id=5`)).statusCode).toBe(409);
    const subId = service.repo.getQueryView(query)!.subscription_id;
    service.repo.updateSubscription(subId, {
      queries: [{ source_id: 'catalog', kind: 'ranking', params: { board: 'monthly' } }],
    });
    expect((await get(`query_id=${query}`)).statusCode).toBe(404);
  });
});
