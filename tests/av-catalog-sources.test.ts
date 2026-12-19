import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  PageBatchSchema,
  SourceDescriptorSchema,
  type PageBatch,
  type SourceRefreshContext,
} from '../packages/shared/src/index.js';
import {
  FANZA_ALLOWED_HOSTS,
  FANZA_SOURCE_DESCRIPTOR,
  FanzaSourceRuntime,
} from '../packages/sources/src/fanza/index.js';
import {
  FC2_ALLOWED_HOSTS,
  FC2_SOURCE_DESCRIPTOR,
  Fc2SourceRuntime,
} from '../packages/sources/src/fc2/index.js';
import {
  MGSTAGE_ALLOWED_HOSTS,
  MGSTAGE_SOURCE_DESCRIPTOR,
  MgstageSourceRuntime,
} from '../packages/sources/src/mgstage/index.js';
import {
  CARIBBEANCOM_ALLOWED_HOSTS,
  CARIBBEANCOM_SOURCE_DESCRIPTOR,
  CaribbeancomSourceRuntime,
  ONEPONDO_ALLOWED_HOSTS,
  ONEPONDO_SOURCE_DESCRIPTOR,
  OnePondoSourceRuntime,
  PACOPACOMAMA_ALLOWED_HOSTS,
  PACOPACOMAMA_SOURCE_DESCRIPTOR,
  PacoPacoMamaSourceRuntime,
  STUDIO_SOURCE_DESCRIPTORS,
  TENMUSUME_ALLOWED_HOSTS,
  TENMUSUME_SOURCE_DESCRIPTOR,
  TenMusumeSourceRuntime,
  decodeEucJpBytes,
  encodeEucJpBytes,
  encodeEucJpQueryComponent,
} from '../packages/sources/src/studios/index.js';

const openServers: http.Server[] = [];

async function startLoopbackServer(
  handler: http.RequestListener,
): Promise<{ server: http.Server; baseUrl: string; port: number }> {
  const server = http.createServer(handler);
  openServers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind loopback server');
  }
  return {
    server,
    port: addr.port,
    baseUrl: `http://127.0.0.1:${addr.port}`,
  };
}

function createCollectorCtx(signal?: AbortSignal): {
  ctx: SourceRefreshContext;
  pages: PageBatch[];
} {
  const pages: PageBatch[] = [];
  const controller = new AbortController();
  const ctx: SourceRefreshContext = {
    stateDir: '/tmp/shiome-unused-state',
    reportAccountStatus: () => undefined,
    signal: signal ?? controller.signal,
    emitPage: async (batch) => {
      const validated = PageBatchSchema.parse({
        ...batch,
        type: 'page',
      });
      pages.push(validated);
    },
  };
  return { ctx, pages };
}

function jsonResponse(
  body: unknown,
  init: { status?: number; headers?: Record<string, string> } = {},
): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      ...(init.headers ?? {}),
    },
  });
}

function htmlResponse(
  body: string,
  init: { status?: number; headers?: Record<string, string> } = {},
): Response {
  return new Response(body, {
    status: init.status ?? 200,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      ...(init.headers ?? {}),
    },
  });
}

afterEach(async () => {
  while (openServers.length > 0) {
    const srv = openServers.pop();
    if (srv) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }
});

// -----------------------------------------------------------------------------
// 1. Static Descriptors & Strict Module Boundaries
// -----------------------------------------------------------------------------

describe('AV catalog & studio source descriptors', () => {
  const allDescriptors = [
    FANZA_SOURCE_DESCRIPTOR,
    FC2_SOURCE_DESCRIPTOR,
    MGSTAGE_SOURCE_DESCRIPTOR,
    ...STUDIO_SOURCE_DESCRIPTORS,
  ];

  it('validates all 7 descriptors against SourceDescriptorSchema with exact allowlists and strict ranking/catalog separation', () => {
    expect(allDescriptors.map((d) => d.id)).toEqual([
      'fanza',
      'fc2',
      'mgstage',
      '1pondo',
      '10musume',
      'pacopacomama',
      'caribbeancom',
    ]);

    for (const desc of allDescriptors) {
      expect(() => SourceDescriptorSchema.parse(desc)).not.toThrow();
      expect(desc.category).toBe('av');
      expect(desc.is_fictional).toBe(false);
      expect(desc.access).toBe('public');
      expect(desc.processModel).toBe('ordinary');
      expect(desc.allowed_hosts && desc.allowed_hosts.length).toBeGreaterThan(0);
    }

    expect(FANZA_SOURCE_DESCRIPTOR.allowed_hosts).toEqual([...FANZA_ALLOWED_HOSTS]);
    expect(FC2_SOURCE_DESCRIPTOR.allowed_hosts).toEqual([...FC2_ALLOWED_HOSTS]);
    expect(MGSTAGE_SOURCE_DESCRIPTOR.allowed_hosts).toEqual([...MGSTAGE_ALLOWED_HOSTS]);
    expect(ONEPONDO_SOURCE_DESCRIPTOR.allowed_hosts).toEqual([...ONEPONDO_ALLOWED_HOSTS]);
    expect(TENMUSUME_SOURCE_DESCRIPTOR.allowed_hosts).toEqual([...TENMUSUME_ALLOWED_HOSTS]);
    expect(PACOPACOMAMA_SOURCE_DESCRIPTOR.allowed_hosts).toEqual([...PACOPACOMAMA_ALLOWED_HOSTS]);
    expect(CARIBBEANCOM_SOURCE_DESCRIPTOR.allowed_hosts).toEqual([...CARIBBEANCOM_ALLOWED_HOSTS]);

    // FC2 must NOT pretend to have a latest/catalog endpoint
    expect(FC2_SOURCE_DESCRIPTOR.queries.map((q) => q.kind)).toEqual([
      'ranking',
      'search',
    ]);

    // FANZA, MGStage, Caribbeancom separate ranking, catalog, search
    expect(FANZA_SOURCE_DESCRIPTOR.queries.map((q) => q.kind)).toEqual([
      'ranking',
      'catalog',
      'search',
    ]);
    expect(MGSTAGE_SOURCE_DESCRIPTOR.queries.map((q) => q.kind)).toEqual([
      'ranking',
      'catalog',
      'search',
    ]);
    expect(CARIBBEANCOM_SOURCE_DESCRIPTOR.queries.map((q) => q.kind)).toEqual([
      'ranking',
      'catalog',
      'search',
    ]);

    // D2Pass studios separate ranking and catalog
    for (const desc of [
      ONEPONDO_SOURCE_DESCRIPTOR,
      TENMUSUME_SOURCE_DESCRIPTOR,
      PACOPACOMAMA_SOURCE_DESCRIPTOR,
    ]) {
      expect(desc.queries.map((q) => q.kind)).toEqual(['ranking', 'catalog']);
    }
  });

  it('keeps descriptor files purely static with zero runtime/cheerio/http imports', () => {
    const repoRoot = path.resolve(import.meta.dirname, '..');
    const descriptorFiles = [
      'packages/sources/src/fanza/descriptor.ts',
      'packages/sources/src/fc2/descriptor.ts',
      'packages/sources/src/mgstage/descriptor.ts',
      'packages/sources/src/studios/descriptors.ts',
    ];

    for (const rel of descriptorFiles) {
      const content = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
      expect(content).not.toMatch(/from\s+['"][^'"]*cheerio/i);
      expect(content).not.toMatch(/from\s+['"][^'"]*runtime/i);
      expect(content).not.toMatch(/from\s+['"][^'"]*parser/i);
      expect(content).not.toMatch(/from\s+['"][^'"]*shared\/index/i);
      expect(content).not.toMatch(/from\s+['"][^'"]*http/i);
    }
  });

  it('rejects incompatible non-null checkpoints across all 7 runtimes', async () => {
    const runtimes = [
      new FanzaSourceRuntime(),
      new Fc2SourceRuntime(),
      new MgstageSourceRuntime(),
      new OnePondoSourceRuntime(),
      new TenMusumeSourceRuntime(),
      new PacoPacoMamaSourceRuntime(),
      new CaribbeancomSourceRuntime(),
    ];

    for (const rt of runtimes) {
      const { ctx } = createCollectorCtx();
      const res = await rt.refresh(
        {
          mode: 'incremental',
          kind: 'ranking',
          account_ref: null,
          params: {},
          checkpoint: { cursor: 'legacy-1' },
        },
        ctx,
      );
      expect(res.type).toBe('error');
      if (res.type === 'error') {
        expect(res.code).toBe('invalid_checkpoint');
      }
    }
  });
});

// -----------------------------------------------------------------------------
// 2. FANZA (fanza) — verified real GraphQL schema
// -----------------------------------------------------------------------------

describe('FANZA source (fanza)', () => {
  it('uses verified GraphQL schema (PPVContentRankingFilterInput / PPVFloor / ContentSearchPPVSort / genreIds { ids: [{ id }] }), unifies CIDs across entry points, and NEVER early-stops under RELEASE_DATE when page 2 has newer dates', async () => {
    const capturedRequests: Array<{
      url: string;
      query: string;
      variables: Record<string, unknown>;
    }> = [];

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        query: string;
        variables: Record<string, unknown>;
      };
      capturedRequests.push({
        url,
        query: body.query,
        variables: body.variables,
      });

      // Strictly reject image fields or outdated/invalid GraphQL input types
      expect(body.query).not.toContain('packageImage');
      expect(body.query).not.toContain('sampleImages');

      if (body.query.includes('ppvContentRanking')) {
        // Verify exact live GraphQL types & variables
        expect(body.query).toContain('$filter: PPVContentRankingFilterInput');
        expect(body.query).toContain('@skip(if: $amateur)');
        expect(body.query).toContain('items {');

        const offset = Number(body.variables.offset ?? 0);
        if (offset === 0) {
          // Return 20 items (real FANZA page size, NO paging object!) so page 2 is fetched
          const items = [
            {
              id: 'ssis00001',
              rank: 1,
              content: {
                title: '虚构作品甲 日榜第一',
                actresses: [{ name: '虚构演员甲' }],
              },
            },
            {
              id: '118abp00987',
              rank: 2,
              content: {
                title: '虚构作品乙 日榜第二',
                actresses: [{ name: '虚构演员乙' }],
              },
            },
            ...Array.from({ length: 18 }, (_, i) => ({
              id: `midv${String(i + 100).padStart(5, '0')}`,
              rank: i + 3,
              content: { title: `虚构榜单占位作品 #${i + 3}` },
            })),
          ];
          return jsonResponse({
            data: { ppvContentRanking: { items } },
          });
        }
        return jsonResponse({
          data: {
            ppvContentRanking: {
              items: [
                {
                  id: 'h_086cawd00123',
                  rank: 21,
                  content: { title: '虚构作品丙 日榜第二十一' },
                },
              ],
            },
          },
        });
      }

      if (body.query.includes('legacySearchPPV')) {
        expect(body.query).toContain('$floor: PPVFloor!');
        expect(body.query).toContain('$sort: ContentSearchPPVSort!');
        expect(body.query).toContain('facetLimit: 1');
        expect(body.query).toContain('includeExplicit: true');
        expect(body.query).toContain('excludeUndelivered: true');

        const offset = Number(body.variables.offset ?? 0);
        const queryWord = body.variables.queryWord;
        if (queryWord === 'SSIS') {
          return jsonResponse({
            data: {
              legacySearchPPV: {
                result: {
                  contents: [
                    {
                      // Upstream catalog/search returns floor-prefixed CID: "AV:ssis00001"
                      id: 'AV:ssis00001',
                      title: '虚构作品甲 搜索命中',
                    },
                  ],
                },
              },
            },
          });
        }

        // Catalog RELEASE_DATE: Page 1 has 24 rows with OLDER deliveryStartDate (2026-12-10),
        // Page 2 has NEWER deliveryStartDate (2026-12-12) — MUST NOT stop early!
        if (offset === 0) {
          return jsonResponse({
            data: {
              legacySearchPPV: {
                result: {
                  contents: [
                    {
                      id: 'AV:ssis00001',
                      title: '虚构 4K 作品第一页较旧条目',
                      deliveryStartDate: '2026-12-10',
                    },
                    ...Array.from({ length: 23 }, (_, i) => ({
                      id: `AV:ipx${String(i + 100).padStart(5, '0')}`,
                      title: `虚构目录第一页条目 #${i + 2}`,
                      deliveryStartDate: '2026-12-09',
                    })),
                  ],
                },
              },
            },
          });
        }
        return jsonResponse({
          data: {
            legacySearchPPV: {
              result: {
                contents: [
                  {
                    id: 'AV:ipx00456',
                    title: '虚构 4K 作品第二页更新条目',
                    deliveryStartDate: '2026-12-12',
                  },
                ],
              },
            },
          },
        });
      }

      return jsonResponse({ errors: [{ message: 'unexpected query' }] }, { status: 422 });
    };

    const runtime = new FanzaSourceRuntime({ fetchImpl });

    // 1. Ranking across 2 pages using real PPVContentRankingFilterInput
    const rankCollector = createCollectorCtx();
    const rankRes = await runtime.refresh(
      {
        mode: 'baseline',
        kind: 'ranking',
        account_ref: null,
        params: { floor: 'av', term: 'daily', limit_pages: 2 },
        checkpoint: null,
      },
      rankCollector.ctx,
    );
    expect(rankRes).toEqual({ type: 'done', coverage: 'window', checkpoint: null });
    expect(rankCollector.pages).toHaveLength(2);
    expect(capturedRequests[0]?.variables).toEqual({
      filter: { daily: { floor: 'AV' } },
      limit: 20,
      offset: 0,
      amateur: false,
    });
    expect(rankCollector.pages[0]!.items[0]!.id).toBe('fanza:av:ssis00001');
    expect(rankCollector.pages[0]!.items[0]!.refs[0]!.metadata?.rank).toBe(1);
    expect(rankCollector.pages[0]!.items[0]!.refs[0]!.metadata?.actresses).toEqual([
      '虚构演员甲',
    ]);
    expect(rankCollector.pages[0]!.items[0]!.refs[0]!.key).toEqual({
      namespace: 'av.code',
      value: 'SSIS-001',
    });
    expect(rankCollector.pages[0]!.items[1]!.refs[0]!.key).toEqual({
      namespace: 'av.code',
      value: 'ABP-987',
    });
    expect(rankCollector.pages[1]!.items[0]!.refs[0]!.key).toEqual({
      namespace: 'av.code',
      value: 'CAWD-123',
    });

    // 2. Multi-tag AND catalog with RELEASE_DATE cross-page date inversion
    const catCollector = createCollectorCtx();
    const catRes = await runtime.refresh(
      {
        mode: 'incremental',
        kind: 'catalog',
        account_ref: null,
        params: {
          floor: 'av',
          genre_ids: '4025, 6575',
          sort: 'RELEASE_DATE',
          limit_pages: 2,
        },
        checkpoint: null,
      },
      catCollector.ctx,
    );
    expect(catRes).toEqual({ type: 'done', coverage: 'window', checkpoint: null });
    expect(catCollector.pages).toHaveLength(2);
    expect(catCollector.pages[0]!.items[0]!.published).toBe('2026-12-10');
    // Page 2 newer entry was fetched and NOT skipped by date early-stop!
    expect(catCollector.pages[1]!.items[0]!.published).toBe('2026-12-12');
    expect(catCollector.pages[1]!.items[0]!.id).toBe('fanza:av:ipx00456');
    expect(catCollector.pages[1]!.items[0]!.refs[0]!.key).toEqual({
      namespace: 'av.code',
      value: 'IPX-456',
    });

    // Verify real ContentSearchPPVFilterInput shape: ids is [{ id: ... }]
    const catReq = capturedRequests.find(
      (r) =>
        r.query.includes('$filter: ContentSearchPPVFilterInput') &&
        r.variables.offset === 0,
    );
    expect(catReq?.variables.filter).toEqual({
      genreIds: { ids: [{ id: '4025' }, { id: '6575' }], op: 'AND' },
    });
    expect(catReq?.variables.sort).toBe('RELEASE_DATE');

    // Verify single-tag genre_ids and DATE -> RELEASE_DATE enum mapping
    const singleTagCol = createCollectorCtx();
    const singleTagRes = await runtime.refresh(
      {
        mode: 'baseline',
        kind: 'catalog',
        account_ref: null,
        params: {
          floor: 'av',
          genre_ids: '4025',
          sort: 'DATE',
          limit_pages: 1,
        },
        checkpoint: null,
      },
      singleTagCol.ctx,
    );
    expect(singleTagRes).toEqual({ type: 'done', coverage: 'window', checkpoint: null });
    const singleTagReq = capturedRequests.at(-1);
    expect(singleTagReq?.variables.filter).toEqual({
      genreIds: { ids: [{ id: '4025' }], op: 'AND' },
    });
    expect(singleTagReq?.variables.sort).toBe('RELEASE_DATE');

    // 3. Search produces IDENTICAL unified entry.id & WorkKey as ranking despite "AV:" prefix
    const searchCollector = createCollectorCtx();
    const searchRes = await runtime.refresh(
      {
        mode: 'baseline',
        kind: 'search',
        account_ref: null,
        params: { floor: 'av', keyword: 'SSIS', limit_pages: 2 },
        checkpoint: null,
      },
      searchCollector.ctx,
    );
    expect(searchRes).toEqual({ type: 'done', coverage: 'end', checkpoint: null });
    expect(searchCollector.pages[0]!.items[0]!.id).toBe(
      rankCollector.pages[0]!.items[0]!.id,
    );
    expect(searchCollector.pages[0]!.items[0]!.refs[0]!.key).toEqual(
      rankCollector.pages[0]!.items[0]!.refs[0]!.key,
    );
  });

  it('passes amateur: true on AMATEUR ranking, leaves key empty on AMATEUR, handles valid empty catalog, detects GraphQL/structural errors, preserves page 1 on page 2 failure, and enforces host allowlist', async () => {
    let amateurVars: Record<string, unknown> | undefined;
    const amateurRt = new FanzaSourceRuntime({
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          variables: Record<string, unknown>;
        };
        amateurVars = body.variables;
        return jsonResponse({
          data: {
            ppvContentRanking: {
              items: [
                {
                  id: 'oreco00123',
                  rank: 1,
                  content: { title: '虚构素人条目' },
                },
              ],
            },
          },
        });
      },
    });
    const amateurCol = createCollectorCtx();
    const amateurRes = await amateurRt.refresh(
      {
        mode: 'baseline',
        kind: 'ranking',
        account_ref: null,
        params: { floor: 'amateur', term: 'weekly', limit_pages: 1 },
        checkpoint: null,
      },
      amateurCol.ctx,
    );
    expect(amateurRes.type).toBe('done');
    expect(amateurVars).toEqual({
      filter: { weekly: { floor: 'AMATEUR' } },
      limit: 20,
      offset: 0,
      amateur: true,
    });
    expect(amateurCol.pages[0]!.items[0]!.id).toBe('fanza:amateur:oreco00123');
    expect(amateurCol.pages[0]!.items[0]!.refs[0]!.key).toBeUndefined();

    // Valid empty catalog vs empty page 1 ranking (parse_failed)
    const emptyRt = new FanzaSourceRuntime({
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          query: string;
        };
        if (body.query.includes('ppvContentRanking')) {
          return jsonResponse({ data: { ppvContentRanking: { items: [] } } });
        }
        return jsonResponse({
          data: { legacySearchPPV: { result: { contents: [] } } },
        });
      },
    });
    const emptySearchCol = createCollectorCtx();
    expect(
      await emptyRt.refresh(
        {
          mode: 'baseline',
          kind: 'search',
          account_ref: null,
          params: { floor: 'av', keyword: '不存在作品', limit_pages: 1 },
          checkpoint: null,
        },
        emptySearchCol.ctx,
      ),
    ).toEqual({ type: 'done', coverage: 'end', checkpoint: null });
    expect(emptySearchCol.pages).toEqual([
      { type: 'page', number: 1, scanned: 0, items: [] },
    ]);

    expect(
      await emptyRt.refresh(
        {
          mode: 'baseline',
          kind: 'ranking',
          account_ref: null,
          params: { floor: 'av', term: 'daily', limit_pages: 1 },
          checkpoint: null,
        },
        createCollectorCtx().ctx,
      ),
    ).toMatchObject({ type: 'error', code: 'parse_failed' });

    // Invalid genre_ids -> invalid_query
    expect(
      await emptyRt.refresh(
        {
          mode: 'baseline',
          kind: 'catalog',
          account_ref: null,
          params: { floor: 'av', genre_ids: '4025,abc', sort: 'DATE' },
          checkpoint: null,
        },
        createCollectorCtx().ctx,
      ),
    ).toMatchObject({ type: 'error', code: 'invalid_query' });

    // GraphQL errors & HTTP 422 -> parse_failed
    const brokenRt = new FanzaSourceRuntime({
      fetchImpl: async () => jsonResponse({ errors: [{ message: 'Schema changed' }] }),
    });
    expect(
      await brokenRt.refresh(
        {
          mode: 'baseline',
          kind: 'catalog',
          account_ref: null,
          params: { floor: 'av', sort: 'POPULAR', limit_pages: 1 },
          checkpoint: null,
        },
        createCollectorCtx().ctx,
      ),
    ).toMatchObject({ type: 'error', code: 'parse_failed' });

    // Partial page failure: page 1 succeeds & emits, page 2 hits 429 -> limited + retry_after_s, page 1 kept
    let calls = 0;
    const partialRt = new FanzaSourceRuntime({
      fetchImpl: async () => {
        calls += 1;
        if (calls === 1) {
          return jsonResponse({
            data: {
              ppvContentRanking: {
                items: Array.from({ length: 20 }, (_, i) => ({
                  id: `ssis${String(i + 1).padStart(5, '0')}`,
                  rank: i + 1,
                  content: { title: `虚构第一页作品 #${i + 1}` },
                })),
              },
            },
          });
        }
        return new Response('rate limited', {
          status: 429,
          headers: { 'retry-after': '45' },
        });
      },
    });
    const partialCol = createCollectorCtx();
    const partialRes = await partialRt.refresh(
      {
        mode: 'baseline',
        kind: 'ranking',
        account_ref: null,
        params: { floor: 'av', term: 'daily', limit_pages: 2 },
        checkpoint: null,
      },
      partialCol.ctx,
    );
    expect(partialCol.pages).toHaveLength(1);
    expect(partialRes).toMatchObject({
      type: 'error',
      code: 'limited',
      scope: 'source',
      retry_after_s: 45,
    });

    // Disallowed host rejected BEFORE calling fetch
    let touched = false;
    const blockedRt = new FanzaSourceRuntime({
      baseUrlOverride: 'https://evil.example.com',
      allowLoopbackForTests: true,
      fetchImpl: async () => {
        touched = true;
        return jsonResponse({});
      },
    });
    const blockedRes = await blockedRt.refresh(
      {
        mode: 'baseline',
        kind: 'ranking',
        account_ref: null,
        params: { floor: 'av', term: 'daily', limit_pages: 1 },
        checkpoint: null,
      },
      createCollectorCtx().ctx,
    );
    expect(touched).toBe(false);
    expect(blockedRes).toMatchObject({ type: 'error', code: 'invalid_query' });
  });
});

// -----------------------------------------------------------------------------
// 3. FC2 (fc2) — verified real ranking & search card structures
// -----------------------------------------------------------------------------

describe('FC2 source (fc2)', () => {
  it('parses BOTH real ranking card shapes (self <a> and .c-ranklist-110_info h3 a) with /article_search.php?id= links, parses search without sidebar leakage, and rejects fake catalog kind', async () => {
    const server = await startLoopbackServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');

      if (url.pathname === '/ranking/article/weekly') {
        const page = url.searchParams.get('page') ?? '1';
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        if (page === '1') {
          // Real FC2 ranking markup:
          // - Card 1: `.c-ranklist-110` itself is `<a href="/article_search.php?id=...">`
          // - Card 2..20: `.c-ranklist-110` is `<div>` with `.c-ranklist-110_info h3 a[href]`
          // - Hidden agecheck modal (`aria-hidden="true"`) must NOT trigger false confirmation_required!
          const extraCards = Array.from({ length: 18 }, (_, i) => {
            const id = 4567900 + i;
            return `
              <div class="c-ranklist-110">
                <div class="c-ranklabel-100">${i + 3}</div>
                <div class="c-ranklist-110_info">
                  <h3><a href="/article_search.php?id=${id}">虚构 FC2 占位 #${i + 3}</a></h3>
                  <div class="c-ranklist-110_own">虚构卖家</div>
                </div>
              </div>
            `;
          }).join('');
          res.end(`
            <html><body>
              <div data-modal="agecheck" aria-hidden="true"></div>
              <div class="c-rankbox-100">
                <a class="c-ranklist-110" href="/article_search.php?id=4567890">
                  <div class="c-ranklabel-100">1位</div>
                  <div class="c-ranklist-110_info">
                    <h3>虚构 FC2 自身链接卡片甲</h3>
                    <div class="c-ranklist-110_own">虚构卖家A</div>
                  </div>
                </a>
                <div class="c-ranklist-110">
                  <div class="c-ranklabel-100">2位</div>
                  <div class="c-ranklist-110_info">
                    <h3><a href="/article_search.php?id=4567891">虚构 FC2 子标题链接卡片乙</a></h3>
                    <div class="c-ranklist-110_own">虚构卖家B</div>
                  </div>
                </div>
                ${extraCards}
              </div>
            </body></html>
          `);
          return;
        }
        res.end(`
          <html><body>
            <div class="c-rankbox-100">
              <a class="c-ranklist-110" href="/article/4567899/">
                <div class="c-ranklabel-100">21</div>
                <div class="c-ranklist-110_info">
                  <h3>虚构 FC2 第二页作品丙</h3>
                  <div class="c-ranklist-110_own">虚构卖家C</div>
                </div>
              </a>
            </div>
          </body></html>
        `);
        return;
      }

      if (url.pathname === '/search/') {
        const q = url.searchParams.get('q') ?? '';
        const page = url.searchParams.get('page') ?? '1';
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        if (q === '不存在关键词') {
          // Includes unrelated recommendation card in aside + footer age disclaimer — must be valid empty!
          res.end(`
            <html><body>
              <div id="search_result">
                <p>該当する商品はありません</p>
              </div>
              <aside class="c-recommend">
                <div class="c-cntCard-110-f">
                  <a href="/article/9999999/" class="c-cntCard-110-f_itemName">无关推荐商品</a>
                </div>
              </aside>
              <footer>当サイトは18歳以上の方を対象としています</footer>
            </body></html>
          `);
          return;
        }
        if (page === '1') {
          res.end(`
            <html><body>
              <main>
                <a href="/article_search.php?id=4567890"><h3>虚构 FC2 搜索命中甲</h3></a>
                <a href="/search/?q=${encodeURIComponent(q)}&page=2">2</a>
              </main>
              <aside class="c-recommend">
                <a href="/article/8888888/"><h3>侧边栏推荐不应抓取</h3></a>
              </aside>
            </body></html>
          `);
          return;
        }
        res.end(`
          <html><body>
            <main>
              <a href="/article/4567892/"><h3>虚构 FC2 搜索第二页乙</h3></a>
            </main>
          </body></html>
        `);
        return;
      }

      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
    });

    const runtime = new Fc2SourceRuntime({
      baseUrlOverride: server.baseUrl,
      allowLoopbackForTests: true,
    });

    // Rejects fabricated catalog kind
    expect(
      await runtime.refresh(
        {
          mode: 'baseline',
          kind: 'catalog',
          account_ref: null,
          params: {},
          checkpoint: null,
        },
        createCollectorCtx().ctx,
      ),
    ).toMatchObject({ type: 'error', code: 'invalid_query' });

    // 2-page ranking covering BOTH self-<a> and h3-<a> card structures & /article_search.php?id=
    const rankCol = createCollectorCtx();
    const rankRes = await runtime.refresh(
      {
        mode: 'baseline',
        kind: 'ranking',
        account_ref: null,
        params: { term: 'weekly', limit_pages: 2 },
        checkpoint: null,
      },
      rankCol.ctx,
    );
    expect(rankRes).toEqual({ type: 'done', coverage: 'window', checkpoint: null });
    expect(rankCol.pages).toHaveLength(2);
    expect(rankCol.pages[0]!.items).toHaveLength(20);
    expect(rankCol.pages[0]!.items[0]!.id).toBe('fc2:ppv:4567890');
    expect(rankCol.pages[0]!.items[0]!.refs[0]!.title).toBe('虚构 FC2 自身链接卡片甲');
    expect(rankCol.pages[0]!.items[0]!.refs[0]!.metadata).toMatchObject({
      rank: 1,
      seller: '虚构卖家A',
      url: `${server.baseUrl}/article/4567890/`,
    });
    expect(rankCol.pages[0]!.items[0]!.refs[0]!.key).toEqual({
      namespace: 'fc2.ppv',
      value: '4567890',
    });
    expect(rankCol.pages[0]!.items[1]!.id).toBe('fc2:ppv:4567891');
    expect(rankCol.pages[0]!.items[1]!.refs[0]!.title).toBe('虚构 FC2 子标题链接卡片乙');
    expect(rankCol.pages[0]!.items[1]!.refs[0]!.metadata?.rank).toBe(2);
    expect(rankCol.pages[1]!.items[0]!.id).toBe('fc2:ppv:4567899');

    // 2-page search excludes sidebar recommendations and matches ranking ID/key
    const searchCol = createCollectorCtx();
    const searchRes = await runtime.refresh(
      {
        mode: 'baseline',
        kind: 'search',
        account_ref: null,
        params: { keyword: '虚构', sort: 'date', limit_pages: 2 },
        checkpoint: null,
      },
      searchCol.ctx,
    );
    expect(searchRes).toEqual({ type: 'done', coverage: 'end', checkpoint: null });
    expect(searchCol.pages).toHaveLength(2);
    expect(searchCol.pages[0]!.items).toHaveLength(1);
    expect(searchCol.pages[0]!.items[0]!.id).toBe('fc2:ppv:4567890');
    expect(searchCol.pages[0]!.items[0]!.refs[0]!.key).toEqual({
      namespace: 'fc2.ppv',
      value: '4567890',
    });
    expect(searchCol.pages[1]!.items[0]!.id).toBe('fc2:ppv:4567892');

    // Valid empty search ignores recommendation widget & footer age text
    const emptyCol = createCollectorCtx();
    const emptyRes = await runtime.refresh(
      {
        mode: 'baseline',
        kind: 'search',
        account_ref: null,
        params: { keyword: '不存在关键词', sort: 'popular', limit_pages: 1 },
        checkpoint: null,
      },
      emptyCol.ctx,
    );
    expect(emptyRes).toEqual({ type: 'done', coverage: 'end', checkpoint: null });
    expect(emptyCol.pages).toEqual([
      { type: 'page', number: 1, scanned: 0, items: [] },
    ]);
  });

  it('honestly reports visible agecheck modal (confirmation_required), login redirects (/lk/services/id/login and fc2.com/login.php -> auth_required without following), HTTP 403 (limited), structural break, and partial page failure', async () => {
    // 1. Login redirects (id.fc2.com, fc2.com/login.php, /lk/services/id/login) never followed!
    for (const loginTarget of [
      'https://id.fc2.com/login?done=adult',
      'https://fc2.com/login.php',
      'https://adult.contents.fc2.com/lk/services/id/login',
    ]) {
      const visitedUrls: string[] = [];
      const loginRedirRt = new Fc2SourceRuntime({
        fetchImpl: async (input) => {
          visitedUrls.push(String(input));
          return new Response('', {
            status: 302,
            headers: { location: loginTarget },
          });
        },
      });
      const loginRes = await loginRedirRt.refresh(
        {
          mode: 'baseline',
          kind: 'ranking',
          account_ref: null,
          params: { term: 'daily', limit_pages: 1 },
          checkpoint: null,
        },
        createCollectorCtx().ctx,
      );
      expect(loginRes).toMatchObject({ type: 'error', code: 'auth_required' });
      expect(visitedUrls).toHaveLength(1);
    }

    // 2. Real visible FC2 agecheck modal (`[data-modal="agecheck"][aria-hidden="false"]`) -> confirmation_required
    const ageGateRt = new Fc2SourceRuntime({
      fetchImpl: async () =>
        htmlResponse(
          '<html><body><div data-modal="agecheck" aria-hidden="false"><button data-button="yes">はい</button></div><div class="c-rankbox-100"><a class="c-ranklist-110" href="/article_search.php?id=4567890"><div class="c-ranklist-110_info"><h3>背景卡片</h3></div></a></div></body></html>',
        ),
    });
    expect(
      await ageGateRt.refresh(
        {
          mode: 'baseline',
          kind: 'ranking',
          account_ref: null,
          params: { term: 'daily', limit_pages: 1 },
          checkpoint: null,
        },
        createCollectorCtx().ctx,
      ),
    ).toMatchObject({ type: 'error', code: 'confirmation_required', scope: 'source' });
    expect(
      await ageGateRt.refresh(
        {
          mode: 'baseline',
          kind: 'search',
          account_ref: null,
          params: { keyword: 'test', sort: 'date', limit_pages: 1 },
          checkpoint: null,
        },
        createCollectorCtx().ctx,
      ),
    ).toMatchObject({ type: 'error', code: 'confirmation_required', scope: 'source' });

    // 3. HTTP 403 -> limited (NEVER auth_required!)
    const forbiddenRt = new Fc2SourceRuntime({
      fetchImpl: async () => htmlResponse('Forbidden', { status: 403 }),
    });
    expect(
      await forbiddenRt.refresh(
        {
          mode: 'baseline',
          kind: 'search',
          account_ref: null,
          params: { keyword: 'test', sort: 'date', limit_pages: 1 },
          checkpoint: null,
        },
        createCollectorCtx().ctx,
      ),
    ).toMatchObject({ type: 'error', code: 'limited', scope: 'source' });

    // 4. Structural break (no search container and no empty notice) -> parse_failed
    const brokenRt = new Fc2SourceRuntime({
      fetchImpl: async () => htmlResponse('<html><body><div class="redesigned">oops</div></body></html>'),
    });
    expect(
      await brokenRt.refresh(
        {
          mode: 'baseline',
          kind: 'search',
          account_ref: null,
          params: { keyword: 'test', sort: 'date', limit_pages: 1 },
          checkpoint: null,
        },
        createCollectorCtx().ctx,
      ),
    ).toMatchObject({ type: 'error', code: 'parse_failed' });

    // 5. Partial page failure preserves page 1
    let pageCalls = 0;
    const partialRt = new Fc2SourceRuntime({
      fetchImpl: async () => {
        pageCalls += 1;
        if (pageCalls === 1) {
          return htmlResponse(`
            <div class="c-rankbox-100">
              <a class="c-ranklist-110" href="/article_search.php?id=4567890">
                <div class="c-ranklabel-100">1</div>
                <div class="c-ranklist-110_info"><h3>第一页条目</h3></div>
              </a>
            </div>
            <div class="c-pager-100"><a href="/ranking/article/daily?page=2" rel="next">次へ</a></div>
          `);
        }
        return htmlResponse('Server Error', { status: 503 });
      },
    });
    const partialCol = createCollectorCtx();
    const partialRes = await partialRt.refresh(
      {
        mode: 'baseline',
        kind: 'ranking',
        account_ref: null,
        params: { term: 'daily', limit_pages: 2 },
        checkpoint: null,
      },
      partialCol.ctx,
    );
    expect(partialCol.pages).toHaveLength(1);
    expect(partialRes).toMatchObject({ type: 'error', code: 'unreachable' });
  });
});

// -----------------------------------------------------------------------------
// 4. MGStage (mgstage) — real HTML ranking selectors + channel prefixes + JSON catalog
// -----------------------------------------------------------------------------

describe('MGStage source (mgstage)', () => {
  it('parses real MGStage HTML ranking (#center_column .rank_list_detail & #rank_list .ranking-content, /monthly/shiroutotv/video/ links) and sp.mgstage.com JSON catalog/search with unified SKU IDs', async () => {
    const seenRequests: string[] = [];

    const fetchImpl: typeof fetch = async (input) => {
      const url = new URL(String(input));
      seenRequests.push(`${url.hostname}${url.pathname}${url.search}`);

      if (url.hostname === 'www.mgstage.com' && url.pathname === '/ranking/ranking.php') {
        expect(url.searchParams.get('id')).toBe('shiroutotv_week');
        return htmlResponse(`
          <html><body>
            <div id="center_column">
              <ul class="rank_list_detail">
                <li>
                  <span class="ranking_1">1位</span>
                  <h5><a href="/product/product_detail/300MIUM-1024/">虚构素人周榜第一</a></h5>
                </li>
                <li>
                  <span class="ranking_2">2位</span>
                  <h5><a href="/monthly/shiroutotv/video/SIRO-5123/">虚构シロウトTV月额周榜第二</a></h5>
                </li>
              </ul>
            </div>
          </body></html>
        `);
      }

      if (url.hostname === 'sp.mgstage.com' && url.pathname === '/api/n/search/index.php') {
        const page = Number(url.searchParams.get('page') ?? '1');
        const keyword = url.searchParams.get('search_word');
        if (keyword === 'NONE') {
          return jsonResponse({ all_pages_count: 0, search_result: [] });
        }
        if (page === 1) {
          return jsonResponse({
            all_pages_count: 2,
            search_result: [
              {
                // Real sp.mgstage.com field names: `sku` and `name`
                sku: '300mium-1024',
                name: '虚构素人 JSON 目录第一页',
              },
            ],
          });
        }
        return jsonResponse({
          all_pages_count: 2,
          search_result: [
            {
              sku: '259LUXU-1888',
              name: '虚构素人 JSON 目录第二页',
            },
          ],
        });
      }

      return htmlResponse('not found', { status: 404 });
    };

    const runtime = new MgstageSourceRuntime({ fetchImpl });

    // 1. HTML Ranking (`shirouto` -> `shiroutotv_week`)
    const rankCol = createCollectorCtx();
    const rankRes = await runtime.refresh(
      {
        mode: 'baseline',
        kind: 'ranking',
        account_ref: null,
        params: { term: 'weekly', category: 'shirouto', limit_pages: 2 },
        checkpoint: null,
      },
      rankCol.ctx,
    );
    expect(rankRes).toEqual({ type: 'done', coverage: 'window', checkpoint: null });
    expect(rankCol.pages).toHaveLength(1);
    expect(rankCol.pages[0]!.items[0]!.id).toBe('mgstage:300MIUM-1024');
    expect(rankCol.pages[0]!.items[0]!.refs[0]!.key).toEqual({
      namespace: 'av.code',
      value: '300MIUM-1024',
    });
    expect(rankCol.pages[0]!.items[1]!.id).toBe('mgstage:SIRO-5123');
    expect(rankCol.pages[0]!.items[1]!.refs[0]!.key).toEqual({
      namespace: 'av.code',
      value: 'SIRO-5123',
    });

    // 2. JSON Catalog across 2 pages (`sku`/`name` schema)
    const catCol = createCollectorCtx();
    const catRes = await runtime.refresh(
      {
        mode: 'baseline',
        kind: 'catalog',
        account_ref: null,
        params: { category: 'shirouto', sort: 'new', limit_pages: 2 },
        checkpoint: null,
      },
      catCol.ctx,
    );
    expect(catRes).toEqual({ type: 'done', coverage: 'end', checkpoint: null });
    expect(catCol.pages).toHaveLength(2);
    expect(catCol.pages[0]!.items[0]!.id).toBe('mgstage:300MIUM-1024');
    expect(catCol.pages[0]!.items[0]!.refs[0]!.key).toEqual({
      namespace: 'av.code',
      value: '300MIUM-1024',
    });
    expect(catCol.pages[1]!.items[0]!.refs[0]!.key).toEqual({
      namespace: 'av.code',
      value: '259LUXU-1888',
    });

    // 3. Valid empty JSON search
    const emptyCol = createCollectorCtx();
    const emptyRes = await runtime.refresh(
      {
        mode: 'baseline',
        kind: 'search',
        account_ref: null,
        params: { keyword: 'NONE', limit_pages: 1 },
        checkpoint: null,
      },
      emptyCol.ctx,
    );
    expect(emptyRes).toEqual({ type: 'done', coverage: 'end', checkpoint: null });
    expect(emptyCol.pages).toEqual([
      { type: 'page', number: 1, scanned: 0, items: [] },
    ]);

    expect(seenRequests.some((r) => r.startsWith('www.mgstage.com/ranking/ranking.php?id=shiroutotv_week'))).toBe(true);
    expect(seenRequests.some((r) => r.startsWith('sp.mgstage.com/api/n/search/index.php'))).toBe(true);
  });

  it('enforces HTTP 403 -> limited with scope: source, detects real MGStage age gate (#entry_column #AC and body#entry goSite) on HTML & JSON, catches malformed JSON, preserves page 1 on partial failure, and blocks disallowed hosts', async () => {
    // HTTP 403 on BOTH ranking and catalog MUST have scope: 'source'
    const forbiddenRt = new MgstageSourceRuntime({
      fetchImpl: async () => htmlResponse('403 Forbidden', { status: 403 }),
    });
    expect(
      await forbiddenRt.refresh(
        {
          mode: 'baseline',
          kind: 'ranking',
          account_ref: null,
          params: { term: 'daily', category: 'haishin', limit_pages: 1 },
          checkpoint: null,
        },
        createCollectorCtx().ctx,
      ),
    ).toEqual(
      expect.objectContaining({
        type: 'error',
        code: 'limited',
        scope: 'source',
      }),
    );
    expect(
      await forbiddenRt.refresh(
        {
          mode: 'baseline',
          kind: 'catalog',
          account_ref: null,
          params: { category: 'all', sort: 'new', limit_pages: 1 },
          checkpoint: null,
        },
        createCollectorCtx().ctx,
      ),
    ).toEqual(
      expect.objectContaining({
        type: 'error',
        code: 'limited',
        scope: 'source',
      }),
    );

    // Real MGStage entry age gate returned on HTML ranking and JSON catalog -> confirmation_required
    const ageGateRt = new MgstageSourceRuntime({
      fetchImpl: async () =>
        htmlResponse(
          '<html><body id="entry"><div id="entry_column"><a id="AC" href="javascript:goSite();">ENTER</a></div></body></html>',
        ),
    });
    expect(
      await ageGateRt.refresh(
        {
          mode: 'baseline',
          kind: 'ranking',
          account_ref: null,
          params: { term: 'daily', category: 'all', limit_pages: 1 },
          checkpoint: null,
        },
        createCollectorCtx().ctx,
      ),
    ).toMatchObject({ type: 'error', code: 'confirmation_required', scope: 'source' });
    expect(
      await ageGateRt.refresh(
        {
          mode: 'baseline',
          kind: 'catalog',
          account_ref: null,
          params: { category: 'all', sort: 'new', limit_pages: 1 },
          checkpoint: null,
        },
        createCollectorCtx().ctx,
      ),
    ).toMatchObject({ type: 'error', code: 'confirmation_required', scope: 'source' });

    // Malformed JSON missing all_pages_count -> parse_failed
    const badJsonRt = new MgstageSourceRuntime({
      fetchImpl: async () => jsonResponse({ search_result: [] }),
    });
    expect(
      await badJsonRt.refresh(
        {
          mode: 'baseline',
          kind: 'catalog',
          account_ref: null,
          params: { category: 'all', sort: 'popular', limit_pages: 1 },
          checkpoint: null,
        },
        createCollectorCtx().ctx,
      ),
    ).toMatchObject({ type: 'error', code: 'parse_failed' });

    // Partial page failure: page 1 succeeds & emits, page 2 gets 403 -> limited scope: 'source'
    let mgsPage = 0;
    const mgsPartialRt = new MgstageSourceRuntime({
      fetchImpl: async () => {
        mgsPage += 1;
        if (mgsPage === 1) {
          return jsonResponse({
            all_pages_count: 2,
            search_result: [
              { sku: '300MIUM-1024', name: 'MGStage 第一页条目' },
            ],
          });
        }
        return htmlResponse('Forbidden', { status: 403 });
      },
    });
    const mgsPartialCol = createCollectorCtx();
    const mgsPartialRes = await mgsPartialRt.refresh(
      {
        mode: 'baseline',
        kind: 'catalog',
        account_ref: null,
        params: { category: 'all', sort: 'new', limit_pages: 2 },
        checkpoint: null,
      },
      mgsPartialCol.ctx,
    );
    expect(mgsPartialCol.pages).toHaveLength(1);
    expect(mgsPartialRes).toMatchObject({
      type: 'error',
      code: 'limited',
      scope: 'source',
    });

    // Disallowed host blocked before fetch
    let mgsLeaked = false;
    const mgsBlockedRt = new MgstageSourceRuntime({
      baseUrlOverride: 'https://evil-mgs.example',
      allowLoopbackForTests: true,
      fetchImpl: async () => {
        mgsLeaked = true;
        return jsonResponse({});
      },
    });
    expect(
      await mgsBlockedRt.refresh(
        {
          mode: 'baseline',
          kind: 'ranking',
          account_ref: null,
          params: { term: 'daily', category: 'all', limit_pages: 1 },
          checkpoint: null,
        },
        createCollectorCtx().ctx,
      ),
    ).toMatchObject({ type: 'error', code: 'invalid_query' });
    expect(mgsLeaked).toBe(false);
  });
});

// -----------------------------------------------------------------------------
// 5. D2Pass Studios (1pondo, 10musume, pacopacomama)
// -----------------------------------------------------------------------------

describe('D2Pass studio sources (1pondo, 10musume, pacopacomama)', () => {
  it('separates single-page ranking (50 rows without TotalRows) from bounded chunked catalog, preserves site-owned category IDs, enforces limit_chunks cap, and prefixes studio WorkKeys consistently', async () => {
    const requestedPaths: string[] = [];

    const makeRows = (prefixDate: string, count: number, padLen: number, matchCategory: boolean) =>
      Array.from({ length: count }, (_, idx) => {
        const seq = String(idx + 1).padStart(padLen, '0');
        return {
          MovieID: `${prefixDate}_${seq}`,
          Title: `虚构原厂影片 ${prefixDate}_${seq}`,
          Release: '2026-12-10',
          UC: matchCategory && idx === 0 ? ['24', '105'] : ['105'],
          UCNAME: matchCategory && idx === 0 ? ['分类24', '通用'] : ['通用'],
          ActressesJa: ['虚构女优甲'],
          AvgRating: 4.5,
        };
      });

    // 1pondo: ranking returns 50 rows with NO TotalRows -> must NOT try list_weekly_50.json even with limit_pages: 2!
    const onePondoRt = new OnePondoSourceRuntime({
      fetchImpl: async (input) => {
        const url = new URL(String(input));
        expect(url.hostname).toBe('www.1pondo.tv');
        requestedPaths.push(url.pathname);

        if (url.pathname === '/dyn/phpauto/movie_lists/list_weekly_0.json') {
          return jsonResponse({
            Rows: makeRows('011525', 50, 3, true),
          });
        }
        if (url.pathname === '/dyn/phpauto/movie_lists/list_newest_0.json') {
          return jsonResponse({
            TotalRows: 250,
            SplitSize: 50,
            Rows: makeRows('011525', 50, 3, true),
          });
        }
        if (url.pathname === '/dyn/phpauto/movie_lists/list_newest_50.json') {
          return jsonResponse({
            TotalRows: 250,
            SplitSize: 50,
            Rows: makeRows('011425', 50, 3, false),
          });
        }
        return jsonResponse({}, { status: 404 });
      },
    });

    // Ranking with limit_pages: 2 on real 50-item ranking JSON stops cleanly after page 1
    const rankCol = createCollectorCtx();
    const rankRes = await onePondoRt.refresh(
      {
        mode: 'baseline',
        kind: 'ranking',
        account_ref: null,
        params: { period: 'weekly', limit_pages: 2 },
        checkpoint: null,
      },
      rankCol.ctx,
    );
    expect(rankRes).toEqual({ type: 'done', coverage: 'window', checkpoint: null });
    expect(rankCol.pages).toHaveLength(1);
    expect(rankCol.pages[0]!.items).toHaveLength(50);
    expect(rankCol.pages[0]!.items[0]!.id).toBe('1pondo:011525_001');
    expect(rankCol.pages[0]!.items[0]!.refs[0]!.key).toEqual({
      namespace: 'av.code',
      value: '1PONDO-011525_001',
    });

    // Catalog with category_id=24 & limit_chunks=2 (bounded scan!)
    const catCol = createCollectorCtx();
    const catRes = await onePondoRt.refresh(
      {
        mode: 'baseline',
        kind: 'catalog',
        account_ref: null,
        params: { category_id: '24', limit_chunks: 2 },
        checkpoint: null,
      },
      catCol.ctx,
    );
    expect(catRes).toEqual({ type: 'done', coverage: 'window', checkpoint: null });
    expect(catCol.pages).toHaveLength(2);
    expect(catCol.pages[0]!.scanned).toBe(50);
    expect(catCol.pages[0]!.items).toHaveLength(1);
    expect(catCol.pages[0]!.items[0]!.id).toBe('1pondo:011525_001');
    expect(catCol.pages[0]!.items[0]!.refs[0]!.key).toEqual({
      namespace: 'av.code',
      value: '1PONDO-011525_001',
    });
    expect(catCol.pages[0]!.items[0]!.refs[0]!.metadata?.category_ids).toEqual([
      '1pondo:24',
      '1pondo:105',
    ]);
    expect(catCol.pages[1]!.scanned).toBe(50);
    expect(catCol.pages[1]!.items).toEqual([]);
    expect(requestedPaths).toEqual([
      '/dyn/phpauto/movie_lists/list_weekly_0.json',
      '/dyn/phpauto/movie_lists/list_newest_0.json',
      '/dyn/phpauto/movie_lists/list_newest_50.json',
    ]);

    // 10musume & pacopacomama independent hosts + studio prefixes (same date never collides!)
    const tenRt = new TenMusumeSourceRuntime({
      fetchImpl: async (input) => {
        expect(new URL(String(input)).hostname).toBe('www.10musume.com');
        return jsonResponse({
          TotalRows: 1,
          SplitSize: 50,
          Rows: [{ MovieID: '011525_01', Title: '天然むすめ虚构作品', UC: ['24'] }],
        });
      },
    });
    const tenCol = createCollectorCtx();
    expect(
      await tenRt.refresh(
        {
          mode: 'baseline',
          kind: 'catalog',
          account_ref: null,
          params: { category_id: '24', limit_chunks: 1 },
          checkpoint: null,
        },
        tenCol.ctx,
      ),
    ).toEqual({ type: 'done', coverage: 'end', checkpoint: null });
    expect(tenCol.pages[0]!.items[0]!.id).toBe('10musume:011525_01');
    expect(tenCol.pages[0]!.items[0]!.refs[0]!.key).toEqual({
      namespace: 'av.code',
      value: '10MUSUME-011525_01',
    });
    expect(tenCol.pages[0]!.items[0]!.refs[0]!.metadata?.category_ids).toEqual([
      '10musume:24',
    ]);

    const pacoRt = new PacoPacoMamaSourceRuntime({
      fetchImpl: async (input) => {
        expect(new URL(String(input)).hostname).toBe('www.pacopacomama.com');
        return jsonResponse({
          Rows: [{ MovieID: '011525_001', Title: 'パコパコママ虚构作品', UC: ['10'] }],
        });
      },
    });
    const pacoCol = createCollectorCtx();
    expect(
      await pacoRt.refresh(
        {
          mode: 'baseline',
          kind: 'ranking',
          account_ref: null,
          params: { period: 'monthly', limit_pages: 1 },
          checkpoint: null,
        },
        pacoCol.ctx,
      ),
    ).toEqual({ type: 'done', coverage: 'window', checkpoint: null });
    expect(pacoCol.pages[0]!.items[0]!.id).toBe('pacopacomama:011525_001');
    expect(pacoCol.pages[0]!.items[0]!.refs[0]!.key).toEqual({
      namespace: 'av.code',
      value: 'PACO-011525_001',
    });
    expect(pacoCol.pages[0]!.items[0]!.refs[0]!.key?.value).not.toBe(
      rankCol.pages[0]!.items[0]!.refs[0]!.key?.value,
    );
  });

  it('clearly distinguishes missing mid-scan chunk (404 -> unreachable, preserving chunk 1), initial endpoint 404 (invalid_query), truncated chunk (parse_failed), valid empty catalog, and age gate', async () => {
    const missingChunkRt = new OnePondoSourceRuntime({
      fetchImpl: async (input) => {
        const pathname = new URL(String(input)).pathname;
        if (pathname.endsWith('_0.json')) {
          return jsonResponse({
            TotalRows: 4,
            SplitSize: 2,
            Rows: [
              { MovieID: '011525_001', Title: '分片一作品甲' },
              { MovieID: '011525_002', Title: '分片一作品乙' },
            ],
          });
        }
        return new Response('Chunk Not Found', { status: 404 });
      },
    });
    const missingCol = createCollectorCtx();
    const missingRes = await missingChunkRt.refresh(
      {
        mode: 'baseline',
        kind: 'catalog',
        account_ref: null,
        params: { limit_chunks: 2 },
        checkpoint: null,
      },
      missingCol.ctx,
    );
    expect(missingCol.pages).toHaveLength(1);
    expect(missingRes).toMatchObject({ type: 'error', code: 'unreachable' });
    if (missingRes.type === 'error') {
      expect(missingRes.message).toContain('404');
    }

    const truncatedRt = new TenMusumeSourceRuntime({
      fetchImpl: async () =>
        jsonResponse({
          TotalRows: 50,
          SplitSize: 50,
          Rows: [
            { MovieID: '022025_01', Title: '残缺分片一' },
            { MovieID: '022025_02', Title: '残缺分片二' },
          ],
        }),
    });
    expect(
      await truncatedRt.refresh(
        {
          mode: 'baseline',
          kind: 'catalog',
          account_ref: null,
          params: { limit_chunks: 1 },
          checkpoint: null,
        },
        createCollectorCtx().ctx,
      ),
    ).toMatchObject({ type: 'error', code: 'parse_failed' });

    const initial404Rt = new PacoPacoMamaSourceRuntime({
      fetchImpl: async () => new Response('Not Found', { status: 404 }),
    });
    expect(
      await initial404Rt.refresh(
        {
          mode: 'baseline',
          kind: 'ranking',
          account_ref: null,
          params: { period: 'daily', limit_pages: 1 },
          checkpoint: null,
        },
        createCollectorCtx().ctx,
      ),
    ).toMatchObject({ type: 'error', code: 'invalid_query' });

    const validEmptyRt = new OnePondoSourceRuntime({
      fetchImpl: async () =>
        jsonResponse({ TotalRows: 0, SplitSize: 50, Rows: [] }),
    });
    const emptyCol = createCollectorCtx();
    expect(
      await validEmptyRt.refresh(
        {
          mode: 'baseline',
          kind: 'catalog',
          account_ref: null,
          params: { limit_chunks: 2 },
          checkpoint: null,
        },
        emptyCol.ctx,
      ),
    ).toEqual({ type: 'done', coverage: 'end', checkpoint: null });
    expect(emptyCol.pages).toEqual([
      { type: 'page', number: 1, scanned: 0, items: [] },
    ]);

    const ageGateRt = new OnePondoSourceRuntime({
      fetchImpl: async () =>
        htmlResponse('<html><body><h1>年齢確認</h1><p>18歳以上の方のみ入場できます</p></body></html>'),
    });
    expect(
      await ageGateRt.refresh(
        {
          mode: 'baseline',
          kind: 'catalog',
          account_ref: null,
          params: { limit_chunks: 1 },
          checkpoint: null,
        },
        createCollectorCtx().ctx,
      ),
    ).toMatchObject({ type: 'error', code: 'confirmation_required', scope: 'source' });
  });
});

// -----------------------------------------------------------------------------
// 6. Caribbeancom (caribbeancom) — EUC-JP encoding/decoding + ranking/catalog/search
// -----------------------------------------------------------------------------

describe('Caribbeancom source (caribbeancom) with EUC-JP encoding & decoding', () => {
  it('encodes and decodes EUC-JP accurately via TextDecoder("euc-jp") and rejects unencodable characters', () => {
    const sample = '人妻 浴衣 ABC-123';
    const encoded = encodeEucJpBytes(sample);
    expect(encoded).not.toBeNull();
    expect(decodeEucJpBytes(encoded!)).toBe(sample);

    // Canonical EUC-JP bytes for 人妻: BF CD BA CA
    expect(encodeEucJpQueryComponent('人妻')).toBe('%BF%CD%BA%CA');
    expect(encodeEucJpQueryComponent('carib 01')).toBe('carib%2001');

    // Emoji and non-JIS characters cannot be represented in EUC-JP -> null
    expect(encodeEucJpBytes('人妻🔥')).toBeNull();
    expect(encodeEucJpQueryComponent('🔥')).toBeNull();
    expect(encodeEucJpQueryComponent('简体')).toBeNull();
  });

  it('decodes raw EUC-JP HTML pages (with and without charset header), parses .ranking-number and /2.html search pagination, and separates ranking/catalog/search with CARIB- WorkKey', async () => {
    const observedRawUrls: string[] = [];

    const server = await startLoopbackServer((req, res) => {
      const rawUrl = req.url ?? '/';
      observedRawUrls.push(rawUrl);

      if (rawUrl === '/ranking/weekly.html') {
        const html = `
          <html><head><meta charset="euc-jp"><title>週間ランキング</title></head>
          <body>
            <div class="is-movie-ranking">
              <a class="entry" href="/moviepages/041025-001/index.html">
                <span class="ranking-number">1</span>
                <span class="meta-title">架空週間ランキング・浴衣美人</span>
                <span class="meta-actor">架空女優花子</span>
                <span class="meta-data">2026-12-10</span>
              </a>
            </div>
          </body></html>
        `;
        const eucBytes = encodeEucJpBytes(html);
        if (!eucBytes) throw new Error('Test fixture must be valid EUC-JP');
        res.writeHead(200, { 'content-type': 'text/html; charset=euc-jp' });
        res.end(Buffer.from(eucBytes));
        return;
      }

      if (rawUrl === '/listpages/category12_1.htm') {
        const html = `
          <html><head><meta http-equiv="Content-Type" content="text/html; charset=EUC-JP"></head>
          <body>
            <div class="grid is-movie">
              <div class="entry">
                <div class="meta-title"><a href="/moviepages/041025-001/index.html">架空カテゴリ第一頁・浴衣美人</a></div>
                <span class="meta-data">2026-12-10</span>
              </div>
            </div>
            <div class="pagination"><a href="/listpages/category12_2.htm">2</a></div>
          </body></html>
        `;
        const eucBytes = encodeEucJpBytes(html);
        if (!eucBytes) throw new Error('Test fixture must be valid EUC-JP');
        // Deliberately omit charset parameter to prove EUC-JP fallback decoding works cleanly
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(Buffer.from(eucBytes));
        return;
      }

      if (rawUrl === '/listpages/category12_2.htm') {
        const html = `
          <html><body>
            <div class="grid is-movie">
              <div class="entry">
                <div class="meta-title"><a href="/moviepages/040925-002/index.html">架空カテゴリ第二頁・温泉旅行</a></div>
                <span class="meta-data">2026-12-09</span>
              </div>
            </div>
          </body></html>
        `;
        const eucBytes = encodeEucJpBytes(html);
        if (!eucBytes) throw new Error('Test fixture must be valid EUC-JP');
        res.writeHead(200, { 'content-type': 'text/html; charset=euc-jp' });
        res.end(Buffer.from(eucBytes));
        return;
      }

      if (rawUrl === '/search/?q=%BF%CD%BA%CA') {
        const html = `
          <html><body>
            <div class="grid is-movie">
              <div class="entry">
                <div class="meta-title"><a href="/moviepages/041025-001/index.html">人妻検索ヒット作品一</a></div>
                <span class="meta-data">2026-12-10</span>
              </div>
            </div>
            <div class="pagination"><a href="/search/%BF%CD%BA%CA/2.html">2</a></div>
          </body></html>
        `;
        res.writeHead(200, { 'content-type': 'text/html; charset=euc-jp' });
        res.end(Buffer.from(encodeEucJpBytes(html)!));
        return;
      }

      if (rawUrl === '/search/%BF%CD%BA%CA/2.html') {
        const html = `
          <html><body>
            <div class="grid is-movie">
              <div class="entry">
                <div class="meta-title"><a href="/moviepages/040825-003/index.html">人妻検索ヒット作品二</a></div>
                <span class="meta-data">2026-12-08</span>
              </div>
            </div>
          </body></html>
        `;
        res.writeHead(200, { 'content-type': 'text/html; charset=euc-jp' });
        res.end(Buffer.from(encodeEucJpBytes(html)!));
        return;
      }

      if (rawUrl === '/search/?q=empty') {
        const html = `
          <html><body>
            <div class="search-result"><p>検索結果 (0件)</p></div>
          </body></html>
        `;
        res.writeHead(200, { 'content-type': 'text/html; charset=euc-jp' });
        res.end(Buffer.from(encodeEucJpBytes(html)!));
        return;
      }

      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('Not Found');
    });

    const runtime = new CaribbeancomSourceRuntime({
      baseUrlOverride: server.baseUrl,
      allowLoopbackForTests: true,
    });

    // 1. Ranking (verifies `.ranking-number` extraction)
    const rankCol = createCollectorCtx();
    const rankRes = await runtime.refresh(
      {
        mode: 'baseline',
        kind: 'ranking',
        account_ref: null,
        params: { period: 'weekly', limit_pages: 1 },
        checkpoint: null,
      },
      rankCol.ctx,
    );
    expect(rankRes).toEqual({ type: 'done', coverage: 'window', checkpoint: null });
    expect(rankCol.pages[0]!.items[0]!.id).toBe('caribbeancom:041025-001');
    expect(rankCol.pages[0]!.items[0]!.refs[0]!.title).toBe(
      '架空週間ランキング・浴衣美人',
    );
    expect(rankCol.pages[0]!.items[0]!.refs[0]!.metadata?.rank).toBe(1);
    expect(rankCol.pages[0]!.items[0]!.refs[0]!.metadata?.actors).toEqual([
      '架空女優花子',
    ]);
    expect(rankCol.pages[0]!.items[0]!.refs[0]!.key).toEqual({
      namespace: 'av.code',
      value: 'CARIB-041025-001',
    });

    // 2. Category catalog across 2 pages (including header-less EUC-JP response!)
    const catCol = createCollectorCtx();
    const catRes = await runtime.refresh(
      {
        mode: 'baseline',
        kind: 'catalog',
        account_ref: null,
        params: { category_id: '12', limit_pages: 2 },
        checkpoint: null,
      },
      catCol.ctx,
    );
    expect(catRes).toEqual({ type: 'done', coverage: 'end', checkpoint: null });
    expect(catCol.pages).toHaveLength(2);
    expect(catCol.pages[0]!.items[0]!.refs[0]!.title).toBe(
      '架空カテゴリ第一頁・浴衣美人',
    );
    expect(catCol.pages[0]!.items[0]!.refs[0]!.metadata?.category_id).toBe(
      'caribbeancom:12',
    );
    expect(catCol.pages[1]!.items[0]!.refs[0]!.title).toBe(
      '架空カテゴリ第二頁・温泉旅行',
    );
    expect(catCol.pages[1]!.items[0]!.refs[0]!.key).toEqual({
      namespace: 'av.code',
      value: 'CARIB-040925-002',
    });

    // 3. EUC-JP search across 2 pages via `/2.html` pagination
    const searchCol = createCollectorCtx();
    const searchRes = await runtime.refresh(
      {
        mode: 'baseline',
        kind: 'search',
        account_ref: null,
        params: { keyword: '人妻', limit_pages: 2 },
        checkpoint: null,
      },
      searchCol.ctx,
    );
    expect(searchRes).toEqual({ type: 'done', coverage: 'end', checkpoint: null });
    expect(observedRawUrls).toContain('/search/?q=%BF%CD%BA%CA');
    expect(observedRawUrls).toContain('/search/%BF%CD%BA%CA/2.html');
    expect(searchCol.pages).toHaveLength(2);
    expect(searchCol.pages[0]!.items[0]!.refs[0]!.title).toBe('人妻検索ヒット作品一');
    expect(searchCol.pages[1]!.items[0]!.id).toBe('caribbeancom:040825-003');

    // 4. Valid empty search `(0件)`
    const emptyCol = createCollectorCtx();
    expect(
      await runtime.refresh(
        {
          mode: 'baseline',
          kind: 'search',
          account_ref: null,
          params: { keyword: 'empty', limit_pages: 1 },
          checkpoint: null,
        },
        emptyCol.ctx,
      ),
    ).toEqual({ type: 'done', coverage: 'end', checkpoint: null });
    expect(emptyCol.pages).toEqual([
      { type: 'page', number: 1, scanned: 0, items: [] },
    ]);

    // 5. Unencodable search keyword -> invalid_query
    expect(
      await runtime.refresh(
        {
          mode: 'baseline',
          kind: 'search',
          account_ref: null,
          params: { keyword: '人妻🔥', limit_pages: 1 },
          checkpoint: null,
        },
        createCollectorCtx().ctx,
      ),
    ).toMatchObject({ type: 'error', code: 'invalid_query' });

    // 6. Category 404 -> invalid_query (never swallowed as empty!)
    expect(
      await runtime.refresh(
        {
          mode: 'baseline',
          kind: 'catalog',
          account_ref: null,
          params: { category_id: '999', limit_pages: 1 },
          checkpoint: null,
        },
        createCollectorCtx().ctx,
      ),
    ).toMatchObject({ type: 'error', code: 'invalid_query' });
  });

  it('handles Caribbeancom age gate, 403 limited, structural change, partial page failure, and allowlist rejection', async () => {
    const ageRt = new CaribbeancomSourceRuntime({
      fetchImpl: async () =>
        htmlResponse('<html><head><title>年齢確認</title></head><body>18歳以上の方のみ入場できます</body></html>'),
    });
    expect(
      await ageRt.refresh(
        {
          mode: 'baseline',
          kind: 'ranking',
          account_ref: null,
          params: { limit_pages: 1 },
          checkpoint: null,
        },
        createCollectorCtx().ctx,
      ),
    ).toMatchObject({ type: 'error', code: 'confirmation_required', scope: 'source' });

    const skeletonRt = new CaribbeancomSourceRuntime({
      fetchImpl: async () =>
        htmlResponse('<html><body><div class="grid is-movie"></div></body></html>'),
    });
    expect(
      await skeletonRt.refresh(
        {
          mode: 'baseline',
          kind: 'catalog',
          account_ref: null,
          params: { limit_pages: 1 },
          checkpoint: null,
        },
        createCollectorCtx().ctx,
      ),
    ).toMatchObject({ type: 'error', code: 'parse_failed' });

    const blocked403Rt = new CaribbeancomSourceRuntime({
      fetchImpl: async () => htmlResponse('Forbidden', { status: 403 }),
    });
    expect(
      await blocked403Rt.refresh(
        {
          mode: 'baseline',
          kind: 'catalog',
          account_ref: null,
          params: { limit_pages: 1 },
          checkpoint: null,
        },
        createCollectorCtx().ctx,
      ),
    ).toMatchObject({ type: 'error', code: 'limited', scope: 'source' });

    let reqCount = 0;
    const partialRt = new CaribbeancomSourceRuntime({
      fetchImpl: async () => {
        reqCount += 1;
        if (reqCount === 1) {
          return htmlResponse(`
            <div class="grid is-movie">
              <div class="entry"><div class="meta-title"><a href="/moviepages/041025-001/index.html">Page 1</a></div></div>
            </div>
            <div class="pagination"><a href="/listpages/all2.htm" rel="next">Next</a></div>
          `);
        }
        return htmlResponse('Bad Gateway', { status: 502 });
      },
    });
    const partialCol = createCollectorCtx();
    const partialRes = await partialRt.refresh(
      {
        mode: 'baseline',
        kind: 'catalog',
        account_ref: null,
        params: { limit_pages: 2 },
        checkpoint: null,
      },
      partialCol.ctx,
    );
    expect(partialCol.pages).toHaveLength(1);
    expect(partialRes).toMatchObject({ type: 'error', code: 'unreachable' });

    let leaked = false;
    const evilRt = new CaribbeancomSourceRuntime({
      baseUrlOverride: 'https://not-caribbeancom.example',
      allowLoopbackForTests: true,
      fetchImpl: async () => {
        leaked = true;
        return htmlResponse('');
      },
    });
    expect(
      await evilRt.refresh(
        {
          mode: 'baseline',
          kind: 'ranking',
          account_ref: null,
          params: { limit_pages: 1 },
          checkpoint: null,
        },
        createCollectorCtx().ctx,
      ),
    ).toMatchObject({ type: 'error', code: 'invalid_query' });
    expect(leaked).toBe(false);
  });
});
