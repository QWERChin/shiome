import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import {
  PageBatchSchema,
  SourceDescriptorSchema,
  type PageBatchInput,
  type SourceRefreshContext,
} from '../packages/shared/src/index.js';
import {
  BANGUMI_ALLOWED_HOSTS,
  BANGUMI_SOURCE_DESCRIPTOR,
  BangumiSourceRuntime,
  extractBangumiInfoboxIsbns,
  extractBangumiVolumeNumber,
} from '../packages/sources/src/bangumi/index.js';

const openServers: http.Server[] = [];

afterEach(async () => {
  while (openServers.length > 0) {
    const srv = openServers.pop();
    if (srv) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }
});

function createCollectorCtx(signal?: AbortSignal): {
  ctx: SourceRefreshContext;
  batches: PageBatchInput[];
} {
  const batches: PageBatchInput[] = [];
  const controller = new AbortController();
  return {
    batches,
    ctx: {
      stateDir: '/tmp/shiome-bangumi-test-unused',
      signal: signal ?? controller.signal,
      reportAccountStatus: () => {
        // public source does not report account status
      },
      emitPage: async (batch) => {
        // Validate every emitted batch against the official @shiome/shared contract
        PageBatchSchema.parse({ ...batch, type: 'page' });
        batches.push(batch);
      },
    },
  };
}

function makeJsonResponse(
  body: unknown,
  init: { status?: number; headers?: Record<string, string> } = {},
): Response {
  const headers = new Headers({
    'content-type': 'application/json; charset=utf-8',
    ...(init.headers ?? {}),
  });
  return new Response(
    typeof body === 'string' ? body : JSON.stringify(body),
    {
      status: init.status ?? 200,
      headers,
    },
  );
}

describe('Bangumi manga source descriptor & pure helpers', () => {
  it('validates descriptor contract, category manga, and strict allowlist', () => {
    const parsed = SourceDescriptorSchema.parse(BANGUMI_SOURCE_DESCRIPTOR);
    expect(parsed.id).toBe('bangumi');
    expect(parsed.category).toBe('manga');
    expect(parsed.access).toBe('public');
    expect(parsed.processModel).toBe('ordinary');
    expect(parsed.is_fictional).toBe(false);
    expect(parsed.allowed_hosts).toEqual(['api.bgm.tv', 'bgm.tv']);
    expect(BANGUMI_ALLOWED_HOSTS).toEqual(['api.bgm.tv', 'bgm.tv']);
    expect(parsed.queries.map((q) => q.kind)).toEqual([
      'catalog',
      'search',
      'volumes',
    ]);
  });

  it('extracts valid ISBN-13 and ISBN-10 from infobox while rejecting bogus values', () => {
    expect(
      extractBangumiInfoboxIsbns([
        { key: '作者', value: '虚构漫画家' },
        { key: 'ISBN', value: '978-4-08-882000-2' },
        {
          key: 'ISBN-10',
          value: [
            { k: '初版', v: '0-8044-2957-X' },
            { k: '错码', v: '978-4-08-882000-9' },
          ],
        },
        { key: '国际标准书号', value: '4-08-882000-2' }, // duplicate of 9784088820002
      ]),
    ).toEqual([
      { namespace: 'book.isbn', value: '9784088820002' },
      { namespace: 'book.isbn', value: '9780804429573' },
    ]);

    expect(
      extractBangumiInfoboxIsbns([
        { key: 'ISBN', value: '1234567890123' },
        { key: 'ISBN', value: '暂无' },
      ]),
    ).toEqual([]);
  });

  it('extracts tankobon volume numbers conservatively without confusing years', () => {
    expect(extractBangumiVolumeNumber('海潮测绘录 (12)')).toBe('12');
    expect(extractBangumiVolumeNumber('海潮测绘录（03）')).toBe('3');
    expect(extractBangumiVolumeNumber('海潮测绘录 第15卷')).toBe('15');
    expect(extractBangumiVolumeNumber('海潮测绘録 Vol.2.5')).toBe('2.5');
    expect(extractBangumiVolumeNumber('海潮测绘录 (2025)')).toBeNull();
    expect(extractBangumiVolumeNumber('海潮测绘录 番外篇')).toBeNull();
  });
});

describe('BangumiSourceRuntime queries (catalog, search, volumes)', () => {
  it('fetches catalog across pages, extracts real rank & infobox ISBN, never fabricates rank, and filters NSFW', async () => {
    const requestedUrls: string[] = [];
    const seenUserAgents: string[] = [];

    const runtime = new BangumiSourceRuntime({
      fetchImpl: async (input, init) => {
        const url = String(input);
        requestedUrls.push(url);
        const headers = new Headers(init?.headers);
        seenUserAgents.push(headers.get('user-agent') ?? '');

        if (url.includes('offset=0')) {
          return makeJsonResponse({
            total: 35,
            limit: 30,
            offset: 0,
            data: [
              {
                id: 308961,
                type: 1,
                nsfw: false,
                name: '潮目観測記',
                name_cn: '潮目观测记',
                date: '2024-05-10',
                rating: { rank: 42, score: 8.6, total: 1200 },
                tags: [
                  { name: '漫画', count: 500 },
                  { name: '冒险', count: 120 },
                ],
                infobox: [
                  { key: 'ISBN', value: '978-4-08-882000-2' },
                  { key: 'ISBN-10', value: 'invalid-isbn' },
                ],
              },
              {
                id: 308962,
                type: 1,
                nsfw: false,
                name: '灯台守の記録',
                name_cn: '',
                date: '2024-06-01',
                rating: { rank: 0, score: 0, total: 0 }, // unranked -> MUST NOT fabricate rank!
                tags: [{ name: '日常', count: 30 }],
              },
              {
                id: 308963,
                type: 1,
                nsfw: true, // defensively filtered out
                name: '成人向条目',
                name_cn: '成人向条目',
                rating: { rank: 99, score: 7.0, total: 10 },
              },
            ],
          });
        }

        return makeJsonResponse({
          total: 35,
          limit: 30,
          offset: 30,
          data: [
            {
              id: 308964,
              type: 1,
              nsfw: false,
              name: '遠港手帖',
              name_cn: '远港手帖',
              date: '2025-1-5',
              rating: { rank: 108, score: 8.1, total: 320 },
              infobox: [{ key: 'ISBN', value: '4-08-882000-2' }],
            },
          ],
        });
      },
    });

    const { ctx, batches } = createCollectorCtx();
    const res = await runtime.refresh(
      {
        mode: 'baseline',
        kind: 'catalog',
        account_ref: null,
        params: { sort: 'rank', limit_pages: 2 },
        checkpoint: null,
      },
      ctx,
    );

    expect(res).toEqual({
      type: 'done',
      coverage: 'window',
      checkpoint: null,
    });
    expect(requestedUrls).toEqual([
      'https://api.bgm.tv/v0/subjects?type=1&cat=1001&sort=rank&limit=30&offset=0',
      'https://api.bgm.tv/v0/subjects?type=1&cat=1001&sort=rank&limit=30&offset=30',
    ]);
    expect(seenUserAgents[0]).toContain('Shiome/');

    expect(batches).toHaveLength(2);
    expect(batches[0]!.scanned).toBe(3);
    expect(batches[0]!.items).toHaveLength(2);

    const first = batches[0]!.items[0]!;
    expect(first.id).toBe('bangumi:subject:308961');
    expect(first.published).toBe('2024-05-10');
    expect(first.refs[0]!.title).toBe('潮目观测记');
    expect(first.refs[0]!.key).toEqual({
      namespace: 'manga.bangumi',
      value: '308961',
    });
    expect(first.refs[0]!.metadata).toMatchObject({
      source_kind: 'catalog',
      unit_kind: 'series',
      content_rating: 'safe',
      original_title: '潮目観測記',
      rank: 42,
      score: 8.6,
      rating_count: 1200,
      date: '2024-05-10',
      tags: ['漫画', '冒险'],
      isbn: '9784088820002',
      alternate_keys: ['book.isbn:9784088820002'],
      url: 'https://bgm.tv/subject/308961',
    });

    const second = batches[0]!.items[1]!;
    expect(second.id).toBe('bangumi:subject:308962');
    expect(second.refs[0]!.title).toBe('灯台守の記録');
    // Unranked item (rank: 0) must NOT have fabricated metadata.rank
    expect(second.refs[0]!.metadata?.rank).toBeUndefined();
    expect(second.refs[0]!.metadata?.score).toBeUndefined();
    expect(second.refs[0]!.metadata?.original_title).toBeUndefined();

    // Page 2 ISBN-10 converted cleanly to ISBN-13
    const page2Item = batches[1]!.items[0]!;
    expect(page2Item.published).toBe('2025-01-05');
    expect(page2Item.refs[0]!.metadata?.isbn).toBe('9784088820002');
    expect(page2Item.refs[0]!.metadata?.rank).toBe(108);
  });

  it('posts search queries with strict nsfw:false, type:[1], tags, and handles valid empty search results', async () => {
    const capturedBodies: unknown[] = [];
    const runtime = new BangumiSourceRuntime({
      fetchImpl: async (input, init) => {
        expect(String(input)).toBe(
          'https://api.bgm.tv/v0/search/subjects?limit=20&offset=0',
        );
        expect(init?.method).toBe('POST');
        capturedBodies.push(JSON.parse(String(init?.body)));

        const body = capturedBodies[capturedBodies.length - 1] as {
          keyword: string;
        };
        if (body.keyword === '不存在的虚构作品') {
          return makeJsonResponse({ total: 0, limit: 20, offset: 0, data: [] });
        }
        return makeJsonResponse({
          total: 1,
          limit: 20,
          offset: 0,
          data: [
            {
              id: 410001,
              type: 1,
              nsfw: false,
              name: '星海漫遊記',
              name_cn: '星海漫游记',
              date: '2025-03-15',
              rank: 88,
              rating: { score: 8.3, total: 95 },
              tags: [{ name: '漫画', count: 40 }],
            },
          ],
        });
      },
    });

    // 1. Valid search with keyword + comma-separated tags
    const c1 = createCollectorCtx();
    const r1 = await runtime.refresh(
      {
        mode: 'incremental',
        kind: 'search',
        account_ref: null,
        params: { keyword: '星海', tag: '漫画，科幻, 漫画', sort: 'heat', limit_pages: 2 },
        checkpoint: null,
      },
      c1.ctx,
    );
    expect(r1).toEqual({ type: 'done', coverage: 'end', checkpoint: null });
    expect(capturedBodies[0]).toEqual({
      keyword: '星海',
      sort: 'heat',
      filter: {
        type: [1],
        tag: ['漫画', '科幻'],
        nsfw: false,
      },
    });
    expect(c1.batches[0]!.items[0]!.refs[0]!.metadata?.rank).toBe(88);

    // 2. Valid empty search result succeeds cleanly with 0 items
    const c2 = createCollectorCtx();
    const r2 = await runtime.refresh(
      {
        mode: 'incremental',
        kind: 'search',
        account_ref: null,
        params: { keyword: '不存在的虚构作品', sort: 'match', limit_pages: 1 },
        checkpoint: null,
      },
      c2.ctx,
    );
    expect(r2).toEqual({ type: 'done', coverage: 'end', checkpoint: null });
    expect(c2.batches).toHaveLength(1);
    expect(c2.batches[0]).toEqual({ number: 1, scanned: 0, items: [] });

    // 3. Rejects search when both keyword and tag are missing
    const c3 = createCollectorCtx();
    const r3 = await runtime.refresh(
      {
        mode: 'baseline',
        kind: 'search',
        account_ref: null,
        params: { sort: 'heat', limit_pages: 1 },
        checkpoint: null,
      },
      c3.ctx,
    );
    expect(r3.type).toBe('error');
    if (r3.type === 'error') {
      expect(r3.code).toBe('invalid_query');
    }
  });

  it('tracks tankobon volumes in a single read-only request without N+1 fan-out and handles no-volumes cleanly', async () => {
    let requestCount = 0;
    const runtime = new BangumiSourceRuntime({
      fetchImpl: async (input) => {
        requestCount += 1;
        const url = String(input);
        if (url === 'https://api.bgm.tv/v0/subjects/308961/subjects') {
          return makeJsonResponse([
            {
              id: 309001,
              type: 1,
              name: '潮目観測記 (1)',
              name_cn: '潮目观测记 (1)',
              relation: '单行本',
            },
            {
              id: 309002,
              type: 1,
              name: '潮目観測記 (2)',
              name_cn: '',
              relation: '单行本',
            },
            {
              id: 309999,
              type: 2,
              name: '潮目観測記 动画版',
              name_cn: '潮目观测记 TV',
              relation: '动画',
            },
          ]);
        }
        if (url === 'https://api.bgm.tv/v0/subjects/308962/subjects') {
          return makeJsonResponse([
            {
              id: 309998,
              type: 2,
              name: '仅有动画关联',
              name_cn: '仅有动画关联',
              relation: '动画',
            },
          ]);
        }
        return makeJsonResponse({ title: 'Not Found' }, { status: 404 });
      },
    });

    // Subject with 2 volumes + 1 anime relation -> single request only, emits 2 volume works
    const c1 = createCollectorCtx();
    const r1 = await runtime.refresh(
      {
        mode: 'incremental',
        kind: 'volumes',
        account_ref: null,
        params: { subject_id: '308961' },
        checkpoint: null,
      },
      c1.ctx,
    );
    expect(r1).toEqual({ type: 'done', coverage: 'end', checkpoint: null });
    expect(requestCount).toBe(1);
    expect(c1.batches).toHaveLength(1);
    expect(c1.batches[0]!.scanned).toBe(3);
    expect(c1.batches[0]!.items).toHaveLength(2);
    expect(c1.batches[0]!.items[0]!.id).toBe('bangumi:subject:309001');
    expect(c1.batches[0]!.items[0]!.refs[0]!.key).toEqual({
      namespace: 'manga.bangumi',
      value: '309001',
    });
    expect(c1.batches[0]!.items[0]!.refs[0]!.metadata).toMatchObject({
      source_kind: 'volumes',
      unit_kind: 'volume',
      series_id: '308961',
      series_key: 'manga.bangumi:308961',
      volume: '1',
      volume_key: 'manga.volume:manga.bangumi=308961#vol:1',
      alternate_keys: ['manga.volume:manga.bangumi=308961#vol:1'],
      url: 'https://bgm.tv/subject/309001',
    });
    expect(c1.batches[0]!.items[1]!.refs[0]!.metadata?.volume).toBe('2');

    // Subject with no tankobon relations -> valid empty list (not parse_failed)
    const c2 = createCollectorCtx();
    const r2 = await runtime.refresh(
      {
        mode: 'incremental',
        kind: 'volumes',
        account_ref: null,
        params: { subject_id: '308962' },
        checkpoint: null,
      },
      c2.ctx,
    );
    expect(r2).toEqual({ type: 'done', coverage: 'end', checkpoint: null });
    expect(c2.batches[0]).toEqual({ number: 1, scanned: 1, items: [] });

    // Rejects URL / path injection before any HTTP request
    const beforeCount = requestCount;
    const c3 = createCollectorCtx();
    const r3 = await runtime.refresh(
      {
        mode: 'baseline',
        kind: 'volumes',
        account_ref: null,
        params: { subject_id: 'https://bgm.tv/subject/308961' },
        checkpoint: null,
      },
      c3.ctx,
    );
    expect(r3.type).toBe('error');
    if (r3.type === 'error') {
      expect(r3.code).toBe('invalid_query');
    }
    expect(requestCount).toBe(beforeCount);
  });

  it('classifies HTTP 429 (+Retry-After), 403, 404, 401, 5xx, and malformed responses honestly', async () => {
    // 1. HTTP 429 with Retry-After -> limited
    const rt429 = new BangumiSourceRuntime({
      fetchImpl: async () =>
        makeJsonResponse(
          { title: 'Too Many Requests' },
          { status: 429, headers: { 'retry-after': '45' } },
        ),
    });
    const res429 = await rt429.refresh(
      {
        mode: 'baseline',
        kind: 'catalog',
        account_ref: null,
        params: { sort: 'rank', limit_pages: 1 },
        checkpoint: null,
      },
      createCollectorCtx().ctx,
    );
    expect(res429.type).toBe('error');
    if (res429.type === 'error') {
      expect(res429.code).toBe('limited');
      expect(res429.scope).toBe('source');
      expect(res429.retry_after_s).toBe(45);
    }

    // 2. HTTP 403 -> limited (never auth_required)
    const rt403 = new BangumiSourceRuntime({
      fetchImpl: async () =>
        makeJsonResponse({ title: 'Forbidden' }, { status: 403 }),
    });
    const res403 = await rt403.refresh(
      {
        mode: 'baseline',
        kind: 'catalog',
        account_ref: null,
        params: { sort: 'rank', limit_pages: 1 },
        checkpoint: null,
      },
      createCollectorCtx().ctx,
    );
    expect(res403.type).toBe('error');
    if (res403.type === 'error') {
      expect(res403.code).toBe('limited');
    }

    // 3. HTTP 404 on volumes -> invalid_query
    const rt404 = new BangumiSourceRuntime({
      fetchImpl: async () =>
        makeJsonResponse({ title: 'Not Found' }, { status: 404 }),
    });
    const res404 = await rt404.refresh(
      {
        mode: 'baseline',
        kind: 'volumes',
        account_ref: null,
        params: { subject_id: '999999999' },
        checkpoint: null,
      },
      createCollectorCtx().ctx,
    );
    expect(res404.type).toBe('error');
    if (res404.type === 'error') {
      expect(res404.code).toBe('invalid_query');
    }

    // 4. HTTP 401 -> auth_required
    const rt401 = new BangumiSourceRuntime({
      fetchImpl: async () =>
        makeJsonResponse({ title: 'Unauthorized' }, { status: 401 }),
    });
    const res401 = await rt401.refresh(
      {
        mode: 'baseline',
        kind: 'catalog',
        account_ref: null,
        params: { sort: 'rank', limit_pages: 1 },
        checkpoint: null,
      },
      createCollectorCtx().ctx,
    );
    expect(res401.type).toBe('error');
    if (res401.type === 'error') {
      expect(res401.code).toBe('auth_required');
    }

    // 5. HTTP 503 -> unreachable
    const rt503 = new BangumiSourceRuntime({
      fetchImpl: async () =>
        makeJsonResponse({ title: 'Service Unavailable' }, { status: 503 }),
    });
    const res503 = await rt503.refresh(
      {
        mode: 'baseline',
        kind: 'catalog',
        account_ref: null,
        params: { sort: 'rank', limit_pages: 1 },
        checkpoint: null,
      },
      createCollectorCtx().ctx,
    );
    expect(res503.type).toBe('error');
    if (res503.type === 'error') {
      expect(res503.code).toBe('unreachable');
    }

    // 6. Malformed JSON / missing data array / non-array volumes -> parse_failed
    const rtBadJson = new BangumiSourceRuntime({
      fetchImpl: async () => makeJsonResponse('{broken json', { status: 200 }),
    });
    const resBadJson = await rtBadJson.refresh(
      {
        mode: 'baseline',
        kind: 'catalog',
        account_ref: null,
        params: { sort: 'rank', limit_pages: 1 },
        checkpoint: null,
      },
      createCollectorCtx().ctx,
    );
    expect(resBadJson.type).toBe('error');
    if (resBadJson.type === 'error') {
      expect(resBadJson.code).toBe('parse_failed');
    }

    const rtNoData = new BangumiSourceRuntime({
      fetchImpl: async () => makeJsonResponse({ items: [] }, { status: 200 }),
    });
    const resNoData = await rtNoData.refresh(
      {
        mode: 'baseline',
        kind: 'catalog',
        account_ref: null,
        params: { sort: 'rank', limit_pages: 1 },
        checkpoint: null,
      },
      createCollectorCtx().ctx,
    );
    expect(resNoData.type).toBe('error');
    if (resNoData.type === 'error') {
      expect(resNoData.code).toBe('parse_failed');
    }

    const rtObjVolumes = new BangumiSourceRuntime({
      fetchImpl: async () => makeJsonResponse({ data: [] }, { status: 200 }),
    });
    const resObjVolumes = await rtObjVolumes.refresh(
      {
        mode: 'baseline',
        kind: 'volumes',
        account_ref: null,
        params: { subject_id: '308961' },
        checkpoint: null,
      },
      createCollectorCtx().ctx,
    );
    expect(resObjVolumes.type).toBe('error');
    if (resObjVolumes.type === 'error') {
      expect(resObjVolumes.code).toBe('parse_failed');
    }

    // 7. Empty volumes top-level array succeeds cleanly; all-malformed rows fail with parse_failed
    const rtEmptyVols = new BangumiSourceRuntime({
      fetchImpl: async () => makeJsonResponse([], { status: 200 }),
    });
    const cEmptyVols = createCollectorCtx();
    const resEmptyVols = await rtEmptyVols.refresh(
      {
        mode: 'baseline',
        kind: 'volumes',
        account_ref: null,
        params: { subject_id: '308961' },
        checkpoint: null,
      },
      cEmptyVols.ctx,
    );
    expect(resEmptyVols).toEqual({
      type: 'done',
      coverage: 'end',
      checkpoint: null,
    });
    expect(cEmptyVols.batches[0]).toEqual({ number: 1, scanned: 0, items: [] });

    const rtMalformedRows = new BangumiSourceRuntime({
      fetchImpl: async () =>
        makeJsonResponse({ data: [{ foo: 'bar' }] }, { status: 200 }),
    });
    const resMalformedRows = await rtMalformedRows.refresh(
      {
        mode: 'baseline',
        kind: 'catalog',
        account_ref: null,
        params: { sort: 'rank', limit_pages: 1 },
        checkpoint: null,
      },
      createCollectorCtx().ctx,
    );
    expect(resMalformedRows.type).toBe('error');
    if (resMalformedRows.type === 'error') {
      expect(resMalformedRows.code).toBe('parse_failed');
    }

    // 8. Non-null checkpoint -> invalid_checkpoint; >5 tags -> invalid_query
    const resBadCheckpoint = await rtEmptyVols.refresh(
      {
        mode: 'incremental',
        kind: 'catalog',
        account_ref: null,
        params: { sort: 'rank', limit_pages: 1 },
        checkpoint: { cursor: 'unexpected' },
      },
      createCollectorCtx().ctx,
    );
    expect(resBadCheckpoint.type).toBe('error');
    if (resBadCheckpoint.type === 'error') {
      expect(resBadCheckpoint.code).toBe('invalid_checkpoint');
    }

    const resTooManyTags = await rtEmptyVols.refresh(
      {
        mode: 'baseline',
        kind: 'search',
        account_ref: null,
        params: { tag: 'a,b,c,d,e,f', sort: 'heat', limit_pages: 1 },
        checkpoint: null,
      },
      createCollectorCtx().ctx,
    );
    expect(resTooManyTags.type).toBe('error');
    if (resTooManyTags.type === 'error') {
      expect(resTooManyTags.code).toBe('invalid_query');
    }
  });

  it('works end-to-end against a real loopback HTTP mock server and blocks disallowed redirects', async () => {
    const server = http.createServer((req, res) => {
      if (req.url === '/v0/subjects/308961/subjects') {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify([
            {
              id: 309100,
              type: 1,
              name: '回環テスト漫画 (1)',
              name_cn: '回环测试漫画 第1卷',
              relation: '单行本',
            },
          ]),
        );
        return;
      }
      if (req.url === '/v0/subjects/777777/subjects') {
        res.writeHead(302, { location: 'https://evil.example/hijack' });
        res.end();
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ title: 'Not Found' }));
    });
    openServers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Expected TCP port');
    }

    const runtime = new BangumiSourceRuntime({
      baseUrlOverride: `http://127.0.0.1:${addr.port}`,
      allowLoopbackForTests: true,
    });

    const c1 = createCollectorCtx();
    const r1 = await runtime.refresh(
      {
        mode: 'baseline',
        kind: 'volumes',
        account_ref: null,
        params: { subject_id: '308961' },
        checkpoint: null,
      },
      c1.ctx,
    );
    expect(r1).toEqual({ type: 'done', coverage: 'end', checkpoint: null });
    expect(c1.batches[0]!.items[0]!.refs[0]!.title).toBe('回环测试漫画 第1卷');
    expect(c1.batches[0]!.items[0]!.refs[0]!.metadata?.url).toBe(
      'https://bgm.tv/subject/309100',
    );

    const rRedirect = await runtime.refresh(
      {
        mode: 'baseline',
        kind: 'volumes',
        account_ref: null,
        params: { subject_id: '777777' },
        checkpoint: null,
      },
      createCollectorCtx().ctx,
    );
    expect(rRedirect.type).toBe('error');
  });
});
