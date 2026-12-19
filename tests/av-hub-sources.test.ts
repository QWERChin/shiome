import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  PageBatchSchema,
  SourceDescriptorSchema,
  type PageBatch,
  type SourceRefreshContext,
} from '../packages/shared/src/index.js';
import {
  SafeHttpError,
} from '../packages/sources/src/shared/index.js';
import {
  JAVBUS_SOURCE_DESCRIPTOR,
  JavBusSourceRuntime,
  buildJavBusPageUrl,
  validateJavBusQueryParams,
} from '../packages/sources/src/javbus/index.js';
import {
  JAVDB_SOURCE_DESCRIPTOR,
  JavDbSourceRuntime,
  buildJavDbPageUrl,
  parseJavDbCParams,
  validateJavDbQueryParams,
} from '../packages/sources/src/javdb/index.js';
import {
  JAVMENU_SOURCE_DESCRIPTOR,
  JavMenuSourceRuntime,
  buildJavMenuPageUrl,
  validateJavMenuQueryParams,
} from '../packages/sources/src/javmenu/index.js';

const openServers: http.Server[] = [];
const tempDirs: string[] = [];

function makePrivateTempDir(prefix = 'shiome-av-hub-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(dir, 0o700);
  tempDirs.push(dir);
  return dir;
}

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

function createRefreshRecorder(signal?: AbortSignal): {
  ctx: SourceRefreshContext;
  batches: PageBatch[];
} {
  const stateDir = makePrivateTempDir();
  const batches: PageBatch[] = [];
  const controller = new AbortController();
  const ctx: SourceRefreshContext = {
    stateDir,
    signal: signal ?? controller.signal,
    reportAccountStatus: () => undefined,
    emitPage: async (batch) => {
      const validated = PageBatchSchema.parse({
        type: 'page',
        ...batch,
      });
      batches.push(validated);
    },
  };
  return { ctx, batches };
}

function makeHtmlResponse(
  body: string,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(body, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      ...headers,
    },
  });
}

function makeMockFetch(
  routes: Record<string, (url: string, req?: RequestInit) => Response | Promise<Response>>,
): { fetchImpl: typeof fetch; requestedUrls: string[] } {
  const requestedUrls: string[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    requestedUrls.push(url);
    const handler = routes[url];
    if (!handler) {
      return makeHtmlResponse(`<html><body>404 Not Found: ${url}</body></html>`, 404);
    }
    return await handler(url, init);
  };
  return { fetchImpl, requestedUrls };
}

afterEach(async () => {
  while (openServers.length > 0) {
    const srv = openServers.pop();
    if (srv) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

// -----------------------------------------------------------------------------
// Fictional Offline HTML Fixture Builders
// -----------------------------------------------------------------------------

function renderJavBusPage(
  items: Array<{
    href: string;
    code: string;
    title: string;
    date?: string;
    badges?: string[];
  }>,
  opts: { nextHref?: string } = {},
): string {
  const cards = items
    .map((item) => {
      const badgesHtml = (item.badges ?? [])
        .map((b) => `<button class="btn btn-xs">${b}</button>`)
        .join('');
      const dateHtml = item.date ? ` / <date>${item.date}</date>` : '';
      return `
        <div class="item">
          <a class="movie-box" href="${item.href}">
            <div class="photo-frame">
              <img src="/pics/mock.jpg" title="${item.title}">
            </div>
            <div class="photo-info">
              <span>
                ${item.title}<br>
                <div class="item-tag">${badgesHtml}</div>
                <date>${item.code}</date>${dateHtml}
              </span>
            </div>
          </a>
        </div>
      `;
    })
    .join('\n');

  const pagination = opts.nextHref
    ? `<ul class="pagination"><li class="active"><a href="#">1</a></li><li><a id="next" href="${opts.nextHref}">下一頁</a></li></ul>`
    : `<ul class="pagination"><li class="active"><a href="#">1</a></li></ul>`;

  return `<!doctype html><html><head><title>JavBus Mock</title></head><body><div id="waterfall">${cards}</div>${pagination}</body></html>`;
}

function renderJavDbPage(
  items: Array<{
    vid: string;
    code: string;
    title: string;
    score?: string;
    date?: string;
    tags?: string[];
    hrefOverride?: string;
  }>,
  opts: { nextHref?: string } = {},
): string {
  const cards = items
    .map((item) => {
      const href = item.hrefOverride ?? `/v/${item.vid}`;
      const tagsHtml = (item.tags ?? [])
        .map((t) => `<span class="tag is-warning">${t}</span>`)
        .join('');
      return `
        <div class="item">
          <a href="${href}" class="box" title="${item.title}">
            <div class="video-title">
              <strong>${item.code}</strong> ${item.title}
            </div>
            ${item.score ? `<div class="score"><span class="value">${item.score}</span></div>` : ''}
            ${item.date ? `<div class="meta">${item.date}</div>` : ''}
            ${tagsHtml ? `<div class="tags has-addons">${tagsHtml}</div>` : ''}
          </a>
        </div>
      `;
    })
    .join('\n');

  const pagination = opts.nextHref
    ? `<nav class="pagination"><a class="pagination-next" href="${opts.nextHref}">下一頁</a></nav>`
    : `<nav class="pagination"><a class="pagination-next" disabled>下一頁</a></nav>`;

  return `<!doctype html><html><head><title>JavDB Mock</title></head><body><div class="movie-list h cols-4">${cards}</div>${pagination}</body></html>`;
}

function renderJavMenuPage(
  items: Array<{
    href: string;
    code: string;
    title: string;
    date?: string;
    rank?: number;
    actors?: string[];
  }>,
  opts: {
    nextHref?: string;
    recommendItems?: Array<{
      href: string;
      code: string;
      title: string;
      date?: string;
    }>;
  } = {},
): string {
  const renderCard = (item: {
    href: string;
    code: string;
    title: string;
    date?: string;
    rank?: number;
    actors?: string[];
  }) => {
    const actorsHtml = (item.actors ?? [])
      .map((a) => `<span class="actor">${a}</span>`)
      .join('');
    return `
      <div class="card video-card" data-video-code="${item.code}">
        <a href="${item.href}" title="${item.title}">
          ${item.rank !== undefined ? `<span class="rank-badge">#${item.rank}</span>` : ''}
          <h5 class="card-title"><span class="video-code">${item.code}</span> ${item.title}</h5>
          ${item.date ? `<p class="card-text release-date">${item.date}</p>` : ''}
          ${actorsHtml}
        </a>
      </div>
    `;
  };

  const mainCards = items.map(renderCard).join('\n');
  const recommendSection = opts.recommendItems?.length
    ? `<section class="recommend-section"><h3>最新推荐</h3><div class="row">${opts.recommendItems.map(renderCard).join('\n')}</div></section>`
    : '';
  const pagination = opts.nextHref
    ? `<ul class="pagination"><li class="active"><a href="#">1</a></li><li><a rel="next" href="${opts.nextHref}">下一页</a></li></ul>`
    : `<ul class="pagination"><li class="active"><a href="#">1</a></li></ul>`;

  return `<!doctype html><html><head><title>JavMenu Mock</title></head><body><main><div class="video-list row">${mainCards}</div>${recommendSection}${pagination}</main></body></html>`;
}

// -----------------------------------------------------------------------------
// 1. Static Descriptors & Security Boundary Contracts
// -----------------------------------------------------------------------------

describe('AV Hub static descriptors & security boundaries', () => {
  it('validates all three SourceDescriptors with strict metadata and expected query kinds', () => {
    for (const desc of [
      JAVBUS_SOURCE_DESCRIPTOR,
      JAVDB_SOURCE_DESCRIPTOR,
      JAVMENU_SOURCE_DESCRIPTOR,
    ]) {
      expect(() => SourceDescriptorSchema.parse(desc)).not.toThrow();
      expect(desc.category).toBe('av');
      expect(desc.is_fictional).toBe(false);
      expect(desc.access).toBe('public');
      expect(desc.processModel).toBe('ordinary');
    }

    expect(JAVBUS_SOURCE_DESCRIPTOR.allowed_hosts).toEqual(['www.javbus.com']);
    expect(JAVBUS_SOURCE_DESCRIPTOR.queries.map((q) => q.kind)).toEqual([
      'latest',
      'search',
      'entity',
    ]);

    expect(JAVDB_SOURCE_DESCRIPTOR.allowed_hosts).toEqual(['javdb.com']);
    expect(JAVDB_SOURCE_DESCRIPTOR.queries.map((q) => q.kind)).toEqual([
      'tags',
      'video_code',
      'maker',
      'series',
      'ranking',
      'home',
      'search',
    ]);

    expect(JAVMENU_SOURCE_DESCRIPTOR.allowed_hosts).toEqual(['javmenu.com']);
    expect(JAVMENU_SOURCE_DESCRIPTOR.queries.map((q) => q.kind)).toEqual([
      'ranking',
      'latest',
      'search',
    ]);
  });

  it('rejects non-allowlisted baseUrlOverride and requires allowLoopbackForTests for loopback HTTP', () => {
    expect(
      () => new JavBusSourceRuntime({ baseUrlOverride: 'https://evil.example' }),
    ).toThrow(SafeHttpError);
    expect(
      () => new JavDbSourceRuntime({ baseUrlOverride: 'https://evil.example', allowLoopbackForTests: true }),
    ).toThrow(SafeHttpError);
    expect(
      () => new JavMenuSourceRuntime({ baseUrlOverride: 'http://127.0.0.1:9999' }),
    ).toThrow(SafeHttpError);
    expect(
      () =>
        new JavMenuSourceRuntime({
          baseUrlOverride: 'http://127.0.0.1:9999',
          allowLoopbackForTests: true,
        }),
    ).not.toThrow();
  });

  it('rejects non-null checkpoints with invalid_checkpoint across all three sources', async () => {
    const { fetchImpl } = makeMockFetch({});
    const { ctx } = createRefreshRecorder();

    const javbusRes = await new JavBusSourceRuntime({ fetchImpl }).refresh(
      { mode: 'incremental', kind: 'latest', account_ref: null, params: {}, checkpoint: { cursor: '1' } },
      ctx,
    );
    expect(javbusRes).toMatchObject({ type: 'error', code: 'invalid_checkpoint' });

    const javdbRes = await new JavDbSourceRuntime({ fetchImpl }).refresh(
      { mode: 'incremental', kind: 'home', account_ref: null, params: {}, checkpoint: { cursor: '1' } },
      ctx,
    );
    expect(javdbRes).toMatchObject({ type: 'error', code: 'invalid_checkpoint' });

    const javmenuRes = await new JavMenuSourceRuntime({ fetchImpl }).refresh(
      { mode: 'incremental', kind: 'latest', account_ref: null, params: {}, checkpoint: { cursor: '1' } },
      ctx,
    );
    expect(javmenuRes).toMatchObject({ type: 'error', code: 'invalid_checkpoint' });
  });
});

// -----------------------------------------------------------------------------
// 2. JavBus Source Tests
// -----------------------------------------------------------------------------

describe('JavBus source (javbus)', () => {
  it('fetches latest censored/uncensored pages, enforces limit_pages, and emits normalized keys & IDs', async () => {
    const { fetchImpl, requestedUrls } = makeMockFetch({
      'https://www.javbus.com/': () =>
        makeHtmlResponse(
          renderJavBusPage(
            [
              {
                href: 'https://www.javbus.com/SSIS-001',
                code: 'SSIS-001',
                title: '虚构海港新作第一集',
                date: '2026-12-10',
                badges: ['高清', '字幕'],
              },
              {
                href: '/300MIUM-1024',
                code: '300MIUM-1024',
                title: '虚构都市观测录',
                date: '2026-12-09',
              },
            ],
            { nextHref: '/page/2' },
          ),
        ),
      'https://www.javbus.com/page/2': () =>
        makeHtmlResponse(
          renderJavBusPage(
            [
              {
                href: 'https://www.javbus.com/ABP-009',
                code: 'ABP-009',
                title: '虚构灯塔特辑',
                date: '2026-12-08',
              },
            ],
            { nextHref: '/page/3' },
          ),
        ),
      'https://www.javbus.com/uncensored': () =>
        makeHtmlResponse(
          renderJavBusPage([
            {
              href: 'https://www.javbus.com/1pondo-010126_001',
              code: '1pondo-010126_001',
              title: '虚构无码样品',
              date: '2026-12-07',
            },
            {
              href: 'https://www.javbus.com/FC2-PPV-4567890',
              code: 'FC2-PPV-4567890',
              title: '虚构个人摄影作品',
              date: '2026-12-06',
            },
          ]),
        ),
    });

    const runtime = new JavBusSourceRuntime({ fetchImpl });

    // Censored 2-page window (has page 3 available -> stops at limit_pages=2 with coverage: 'window')
    const rec1 = createRefreshRecorder();
    const res1 = await runtime.refresh(
      {
        mode: 'baseline',
        kind: 'latest',
        account_ref: null,
        params: { catalog: 'censored', limit_pages: 2 },
        checkpoint: null,
      },
      rec1.ctx,
    );
    expect(res1).toEqual({ type: 'done', coverage: 'window', checkpoint: null });
    expect(requestedUrls).toEqual([
      'https://www.javbus.com/',
      'https://www.javbus.com/page/2',
    ]);
    expect(rec1.batches).toHaveLength(2);
    expect(rec1.batches[0]!.items[0]).toMatchObject({
      id: 'javbus:censored:SSIS-001',
      published: '2026-12-10',
      refs: [
        {
          id: 'main',
          title: '虚构海港新作第一集',
          key: { namespace: 'av.code', value: 'SSIS-001' },
          metadata: {
            site: 'javbus',
            catalog: 'censored',
            code: 'SSIS-001',
            badges: ['高清', '字幕'],
          },
        },
      ],
    });
    expect(rec1.batches[0]!.items[1]!.refs[0]!.key).toEqual({
      namespace: 'av.code',
      value: '300MIUM-1024',
    });

    // Uncensored single page (no next page -> coverage: 'end')
    const rec2 = createRefreshRecorder();
    const res2 = await runtime.refresh(
      {
        mode: 'baseline',
        kind: 'latest',
        account_ref: null,
        params: { catalog: 'uncensored', limit_pages: 3 },
        checkpoint: null,
      },
      rec2.ctx,
    );
    expect(res2).toEqual({ type: 'done', coverage: 'end', checkpoint: null });
    expect(rec2.batches[0]!.items[0]!.id).toBe('javbus:uncensored:1PONDO-010126_001');
    expect(rec2.batches[0]!.items[0]!.refs[0]!.key).toEqual({
      namespace: 'av.code',
      value: '1PONDO-010126_001',
    });
    expect(rec2.batches[0]!.items[1]!.refs[0]!.key).toEqual({
      namespace: 'fc2.ppv',
      value: '4567890',
    });
  });

  it('supports search and all 6 entity types while strictly rejecting path traversal / injection', async () => {
    // Check URL construction for all 6 entity types
    const entityTypes = ['genre', 'star', 'series', 'studio', 'label', 'director'] as const;
    for (const entityType of entityTypes) {
      const v = validateJavBusQueryParams('entity', {
        entity_type: entityType,
        entity_id: 'id_01-A',
        catalog: 'censored',
        limit_pages: 2,
      });
      expect(v.ok).toBe(true);
      if (v.ok) {
        expect(buildJavBusPageUrl('https://www.javbus.com', v.value, 1)).toBe(
          `https://www.javbus.com/${entityType}/id_01-A`,
        );
        expect(buildJavBusPageUrl('https://www.javbus.com', v.value, 2)).toBe(
          `https://www.javbus.com/${entityType}/id_01-A/2`,
        );
      }
    }

    const { fetchImpl, requestedUrls } = makeMockFetch({
      'https://www.javbus.com/search/SSIS-001': () =>
        makeHtmlResponse(
          renderJavBusPage([
            { href: '/SSIS-001', code: 'SSIS-001', title: '搜索命中作品', date: '2026-12-10' },
          ]),
        ),
      'https://www.javbus.com/uncensored/star/abc_9': () =>
        makeHtmlResponse(
          renderJavBusPage([
            { href: '/HEYZO-3210', code: 'HEYZO-3210', title: '无码女优作品', date: '2026-12-01' },
          ]),
        ),
    });

    const runtime = new JavBusSourceRuntime({ fetchImpl });

    // Valid search & entity
    const recSearch = createRefreshRecorder();
    expect(
      await runtime.refresh(
        { mode: 'baseline', kind: 'search', account_ref: null, params: { keyword: 'SSIS-001', catalog: 'censored' }, checkpoint: null },
        recSearch.ctx,
      ),
    ).toEqual({ type: 'done', coverage: 'end', checkpoint: null });

    const recEntity = createRefreshRecorder();
    expect(
      await runtime.refresh(
        {
          mode: 'baseline',
          kind: 'entity',
          account_ref: null,
          params: { entity_type: 'star', entity_id: 'abc_9', catalog: 'uncensored' },
          checkpoint: null,
        },
        recEntity.ctx,
      ),
    ).toEqual({ type: 'done', coverage: 'end', checkpoint: null });
    expect(requestedUrls).toEqual([
      'https://www.javbus.com/search/SSIS-001',
      'https://www.javbus.com/uncensored/star/abc_9',
    ]);

    // Invalid inputs must return invalid_query with ZERO HTTP requests
    const badInputs = [
      { kind: 'ranking', params: {} },
      { kind: 'entity', params: { entity_type: 'genre', entity_id: '../admin', catalog: 'censored' } },
      { kind: 'entity', params: { entity_type: 'star', entity_id: 'foo/bar', catalog: 'censored' } },
      { kind: 'entity', params: { entity_type: 'studio', entity_id: 'id?x=1', catalog: 'censored' } },
      { kind: 'entity', params: { entity_type: 'label', entity_id: 'a'.repeat(65), catalog: 'censored' } },
      { kind: 'search', params: { keyword: '../etc/passwd', catalog: 'censored' } },
      { kind: 'search', params: { keyword: 'https://www.javbus.com/SSIS-001', catalog: 'censored' } },
    ];
    for (const bad of badInputs) {
      const rec = createRefreshRecorder();
      const res = await runtime.refresh(
        { mode: 'baseline', kind: bad.kind, account_ref: null, params: bad.params, checkpoint: null },
        rec.ctx,
      );
      expect(res).toMatchObject({ type: 'error', code: 'invalid_query', scope: 'query' });
    }
    expect(requestedUrls).toHaveLength(2);
  });

  it('honestly returns confirmation_required on driving-test / age verification pages without bypassing', async () => {
    const { fetchImpl, requestedUrls } = makeMockFetch({
      // 1. Redirect to driver-verify path
      'https://www.javbus.com/': () =>
        new Response(null, { status: 302, headers: { location: '/doc/driver-verify' } }),
      'https://www.javbus.com/doc/driver-verify': () =>
        makeHtmlResponse(
          '<html><head><title>老司机驾考验证</title></head><body><form action="/doc/driver-verify"><h3>请回答以下问题完成驾考验证</h3></form></body></html>',
        ),
      // 2. Direct 200 driving-test page containing "安全验证" phrase
      'https://www.javbus.com/genre/4k': () =>
        makeHtmlResponse(
          '<html><head><title>访问验证 - JavBus</title></head><body><div class="verify-box">老司机驾考：请完成安全验证后继续访问</div><form action="/driver-verify"><input name="answer"></form></body></html>',
        ),
      // 3. Direct 200 age confirmation page
      'https://www.javbus.com/uncensored': () =>
        makeHtmlResponse(
          '<html><head><title>Age Verification</title></head><body><p>您是否已满 18 周岁？Are you at least 18 years of age?</p><button>确认进入</button></body></html>',
        ),
    });

    const runtime = new JavBusSourceRuntime({ fetchImpl });

    const r1 = await runtime.refresh(
      { mode: 'baseline', kind: 'latest', account_ref: null, params: { catalog: 'censored' }, checkpoint: null },
      createRefreshRecorder().ctx,
    );
    expect(r1).toMatchObject({ type: 'error', code: 'confirmation_required', scope: 'source' });

    const r2 = await runtime.refresh(
      { mode: 'baseline', kind: 'entity', account_ref: null, params: { entity_type: 'genre', entity_id: '4k' }, checkpoint: null },
      createRefreshRecorder().ctx,
    );
    expect(r2).toMatchObject({ type: 'error', code: 'confirmation_required', scope: 'source' });

    const r3 = await runtime.refresh(
      { mode: 'baseline', kind: 'latest', account_ref: null, params: { catalog: 'uncensored' }, checkpoint: null },
      createRefreshRecorder().ctx,
    );
    expect(r3).toMatchObject({ type: 'error', code: 'confirmation_required', scope: 'source' });

    // Confirm zero POST / bypass attempts were sent
    expect(requestedUrls).toEqual([
      'https://www.javbus.com/',
      'https://www.javbus.com/doc/driver-verify',
      'https://www.javbus.com/genre/4k',
      'https://www.javbus.com/uncensored',
    ]);
  });

  it('distinguishes 403/429 limited, 404 invalid_query, empty #waterfall parse_failed, explicit empty, and page-2 failure', async () => {
    const { fetchImpl } = makeMockFetch({
      'https://www.javbus.com/genre/forbidden': () => makeHtmlResponse('Forbidden', 403),
      'https://www.javbus.com/genre/ratelimited': () =>
        makeHtmlResponse('Too Many Requests', 429, { 'retry-after': '120' }),
      'https://www.javbus.com/genre/missing404': () => makeHtmlResponse('Not Found', 404),
      'https://www.javbus.com/genre/skeleton': () =>
        makeHtmlResponse('<html><body><div id="waterfall"></div></body></html>'),
      'https://www.javbus.com/genre/broken_cards': () =>
        makeHtmlResponse(
          '<html><body><div id="waterfall"><div class="item"><a class="movie-box" href="https://evil.example/SSIS-001"><span>坏卡片</span></a></div></div></body></html>',
        ),
      'https://www.javbus.com/search/nohit': () =>
        makeHtmlResponse(
          '<html><body><div class="alert alert-danger"><h4>沒有您要的結果！</h4></div><div id="waterfall"></div></body></html>',
        ),
      'https://www.javbus.com/': () =>
        makeHtmlResponse(
          renderJavBusPage(
            [{ href: '/SSIS-001', code: 'SSIS-001', title: '第一页有效作品', date: '2026-12-10' }],
            { nextHref: '/page/2' },
          ),
        ),
      'https://www.javbus.com/page/2': () => makeHtmlResponse('Internal Error', 502),
    });

    const runtime = new JavBusSourceRuntime({ fetchImpl });

    // 403 -> limited
    expect(
      await runtime.refresh(
        { mode: 'baseline', kind: 'entity', account_ref: null, params: { entity_type: 'genre', entity_id: 'forbidden' }, checkpoint: null },
        createRefreshRecorder().ctx,
      ),
    ).toMatchObject({ type: 'error', code: 'limited', scope: 'query' });

    // 429 -> limited with retry_after_s
    expect(
      await runtime.refresh(
        { mode: 'baseline', kind: 'entity', account_ref: null, params: { entity_type: 'genre', entity_id: 'ratelimited' }, checkpoint: null },
        createRefreshRecorder().ctx,
      ),
    ).toMatchObject({ type: 'error', code: 'limited', scope: 'source', retry_after_s: 120 });

    // 404 on page 1 -> invalid_query (NOT valid empty)
    expect(
      await runtime.refresh(
        { mode: 'baseline', kind: 'entity', account_ref: null, params: { entity_type: 'genre', entity_id: 'missing404' }, checkpoint: null },
        createRefreshRecorder().ctx,
      ),
    ).toMatchObject({ type: 'error', code: 'invalid_query', scope: 'query' });

    // Empty #waterfall skeleton without explicit empty notice -> parse_failed
    expect(
      await runtime.refresh(
        { mode: 'baseline', kind: 'entity', account_ref: null, params: { entity_type: 'genre', entity_id: 'skeleton' }, checkpoint: null },
        createRefreshRecorder().ctx,
      ),
    ).toMatchObject({ type: 'error', code: 'parse_failed', scope: 'query' });

    // Cards present but all invalid/external -> parse_failed
    expect(
      await runtime.refresh(
        { mode: 'baseline', kind: 'entity', account_ref: null, params: { entity_type: 'genre', entity_id: 'broken_cards' }, checkpoint: null },
        createRefreshRecorder().ctx,
      ),
    ).toMatchObject({ type: 'error', code: 'parse_failed', scope: 'query' });

    // Explicit empty notice -> valid empty list
    const recEmpty = createRefreshRecorder();
    expect(
      await runtime.refresh(
        { mode: 'baseline', kind: 'search', account_ref: null, params: { keyword: 'nohit' }, checkpoint: null },
        recEmpty.ctx,
      ),
    ).toEqual({ type: 'done', coverage: 'end', checkpoint: null });
    expect(recEmpty.batches).toEqual([
      { type: 'page', number: 1, scanned: 0, items: [] },
    ]);

    // Page 2 fails -> page 1 emitted, returns error without advancing progress
    const recPartial = createRefreshRecorder();
    const partialRes = await runtime.refresh(
      { mode: 'baseline', kind: 'latest', account_ref: null, params: { catalog: 'censored', limit_pages: 2 }, checkpoint: null },
      recPartial.ctx,
    );
    expect(partialRes).toMatchObject({ type: 'error', code: 'unreachable' });
    expect(recPartial.batches).toHaveLength(1);
    expect(recPartial.batches[0]!.items[0]!.id).toBe('javbus:censored:SSIS-001');
  });

  it('works over loopback HTTP server and intercepts disallowed external redirects', async () => {
    const server = await startLoopbackServer((req, res) => {
      if (req.url === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(
          renderJavBusPage([
            { href: '/SSIS-001', code: 'SSIS-001', title: '回环服务作品', date: '2026-12-10' },
          ]),
        );
        return;
      }
      if (req.url === '/genre/escape') {
        res.writeHead(302, { location: 'https://evil.example/hijack' });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });

    const runtime = new JavBusSourceRuntime({
      allowLoopbackForTests: true,
      baseUrlOverride: server.baseUrl,
    });

    const recOk = createRefreshRecorder();
    expect(
      await runtime.refresh(
        { mode: 'baseline', kind: 'latest', account_ref: null, params: { limit_pages: 1 }, checkpoint: null },
        recOk.ctx,
      ),
    ).toEqual({ type: 'done', coverage: 'end', checkpoint: null });
    expect(recOk.batches[0]!.items[0]!.refs[0]!.key).toEqual({
      namespace: 'av.code',
      value: 'SSIS-001',
    });

    // External redirect blocked by SafeHttpClient
    const resEscape = await runtime.refresh(
      { mode: 'baseline', kind: 'entity', account_ref: null, params: { entity_type: 'genre', entity_id: 'escape' }, checkpoint: null },
      createRefreshRecorder().ctx,
    );
    expect(resEscape).toMatchObject({ type: 'error', code: 'limited' });
  });
});

// -----------------------------------------------------------------------------
// 3. JavDB Source Tests (All 6 + 1 Query Kinds & Error Semantics)
// -----------------------------------------------------------------------------

describe('JavDB source (javdb)', () => {
  it('constructs canonical URLs for all 6+1 query kinds including sorted c_params across & / comma / newline', async () => {
    // 1. tags: unsorted c_params separated by &, comma, or newline -> stably sorted by numeric key
    expect(parseJavDbCParams('c10=1&c1=23&c7=28')).toEqual({
      ok: true,
      pairs: [
        ['c1', '23'],
        ['c7', '28'],
        ['c10', '1'],
      ],
    });
    expect(parseJavDbCParams('c7=28, c1=23\nc10=1\n')).toEqual({
      ok: true,
      pairs: [
        ['c1', '23'],
        ['c7', '28'],
        ['c10', '1'],
      ],
    });

    const expectedCases: Array<{
      kind: string;
      params: Record<string, unknown>;
      page1Url: string;
      page2Url: string;
    }> = [
      {
        kind: 'tags',
        params: { section: 'censored', c_params: 'c10=1&c1=23&c7=28' },
        page1Url: 'https://javdb.com/tags?c1=23&c7=28&c10=1',
        page2Url: 'https://javdb.com/tags?c1=23&c7=28&c10=1&page=2',
      },
      {
        kind: 'tags',
        params: { section: 'uncensored', c_params: 'c7=28, c1=23' },
        page1Url: 'https://javdb.com/tags/uncensored?c1=23&c7=28',
        page2Url: 'https://javdb.com/tags/uncensored?c1=23&c7=28&page=2',
      },
      {
        kind: 'tags',
        params: { section: 'fc2', c_params: 'c2=5\nc1=9' },
        page1Url: 'https://javdb.com/tags/fc2?c1=9&c2=5',
        page2Url: 'https://javdb.com/tags/fc2?c1=9&c2=5&page=2',
      },
      {
        kind: 'tags',
        params: { section: 'western', c_params: 'c3=ab_1' },
        page1Url: 'https://javdb.com/tags/western?c3=ab_1',
        page2Url: 'https://javdb.com/tags/western?c3=ab_1&page=2',
      },
      {
        kind: 'video_code',
        params: { prefix: 'SSIS', f: 'cnsub' },
        page1Url: 'https://javdb.com/video_codes/SSIS?f=cnsub',
        page2Url: 'https://javdb.com/video_codes/SSIS?f=cnsub&page=2',
      },
      {
        kind: 'maker',
        params: { maker_id: 'Mk01', f: 'download' },
        page1Url: 'https://javdb.com/makers/Mk01?f=download',
        page2Url: 'https://javdb.com/makers/Mk01?f=download&page=2',
      },
      {
        kind: 'series',
        params: { series_id: 'Sr09', f: 'single' },
        page1Url: 'https://javdb.com/series/Sr09?f=single',
        page2Url: 'https://javdb.com/series/Sr09?f=single&page=2',
      },
      {
        kind: 'ranking',
        params: { rank_type: 'movies', p: 'daily', t: 'censored' },
        page1Url: 'https://javdb.com/rankings/movies?p=daily&t=censored',
        page2Url: 'https://javdb.com/rankings/movies?p=daily&t=censored&page=2',
      },
      {
        kind: 'ranking',
        params: { rank_type: 'playback', p: 'monthly', t: 'fc2' },
        page1Url: 'https://javdb.com/rankings/playback?p=monthly&t=fc2',
        page2Url: 'https://javdb.com/rankings/playback?p=monthly&t=fc2&page=2',
      },
      {
        kind: 'home',
        params: { vft: '4', vst: '1' },
        page1Url: 'https://javdb.com/?vft=4&vst=1',
        page2Url: 'https://javdb.com/?vft=4&vst=1&page=2',
      },
      {
        kind: 'search',
        params: { keyword: 'SSIS-001', f: 'all' },
        page1Url: 'https://javdb.com/search?q=SSIS-001&f=all',
        page2Url: 'https://javdb.com/search?q=SSIS-001&f=all&page=2',
      },
    ];

    for (const c of expectedCases) {
      const validated = validateJavDbQueryParams(c.kind, c.params);
      expect(validated.ok, `failed validating ${c.kind}`).toBe(true);
      if (validated.ok) {
        expect(buildJavDbPageUrl('https://javdb.com', validated.value, 1)).toBe(c.page1Url);
        expect(buildJavDbPageUrl('https://javdb.com', validated.value, 2)).toBe(c.page2Url);
      }
    }
  });

  it('strictly rejects non-c<digits> parameter injection, arbitrary URLs, and path traversal', async () => {
    const { fetchImpl, requestedUrls } = makeMockFetch({});
    const runtime = new JavDbSourceRuntime({ fetchImpl });

    const invalidCases: Array<{ kind: string; params: Record<string, unknown> }> = [
      // c_params injection / malformed
      { kind: 'tags', params: { section: 'censored', c_params: 'c1=23&f=download' } },
      { kind: 'tags', params: { section: 'censored', c_params: 'c1=23&page=5' } },
      { kind: 'tags', params: { section: 'censored', c_params: 'c1=23&redirect=https://evil.com' } },
      { kind: 'tags', params: { section: 'censored', c_params: 'https://javdb.com/tags?c1=23' } },
      { kind: 'tags', params: { section: 'censored', c_params: 'c=23' } },
      { kind: 'tags', params: { section: 'censored', c_params: 'c1=' } },
      { kind: 'tags', params: { section: 'censored', c_params: 'c1=23&&c2=4' } },
      { kind: 'tags', params: { section: 'censored', c_params: 'c1=23&c1=99' } },
      { kind: 'tags', params: { section: 'censored', c_params: 'c1=23/../admin' } },
      // path traversal in video_code / maker / series
      { kind: 'video_code', params: { prefix: '../admin', f: 'all' } },
      { kind: 'video_code', params: { prefix: 'SSIS/evil', f: 'all' } },
      { kind: 'video_code', params: { prefix: 'SSIS?x=1', f: 'all' } },
      { kind: 'video_code', params: { prefix: 'A'.repeat(33), f: 'all' } },
      { kind: 'maker', params: { maker_id: '../secret', f: 'all' } },
      { kind: 'series', params: { series_id: 'sr/01', f: 'all' } },
      // invalid filter / URL in search
      { kind: 'video_code', params: { prefix: 'SSIS', f: 'hacked' } },
      { kind: 'search', params: { keyword: 'https://javdb.com/search?q=x', f: 'all' } },
      { kind: 'ranking', params: { rank_type: 'actors', p: 'daily', t: 'censored' } },
    ];

    for (const bad of invalidCases) {
      const res = await runtime.refresh(
        { mode: 'baseline', kind: bad.kind, account_ref: null, params: bad.params, checkpoint: null },
        createRefreshRecorder().ctx,
      );
      expect(res, `expected invalid_query for ${JSON.stringify(bad)}`).toMatchObject({
        type: 'error',
        code: 'invalid_query',
        scope: 'query',
      });
    }
    expect(requestedUrls).toHaveLength(0);
  });

  it('parses JavDB cards with ratings, dates, FC2/AV keys, and isolates search 403 to scope: query without breaking rankings', async () => {
    const { fetchImpl, requestedUrls } = makeMockFetch({
      'https://javdb.com/search?q=SSIS-001&f=all': () =>
        makeHtmlResponse('<html><body>403 Forbidden</body></html>', 403),
      'https://javdb.com/rankings/movies?p=weekly&t=censored': () =>
        makeHtmlResponse(
          renderJavDbPage(
            [
              {
                vid: 'vA1001',
                code: 'SSIS-001',
                title: '虚构海港周榜第一',
                score: '4.68分, 由312人評價',
                date: '2026-12-10',
                tags: ['含中字', '可播放'],
              },
              {
                vid: 'vF4567',
                code: 'FC2-4567890',
                title: '虚构个人影像周榜',
                score: '4.35分, 由88人评价',
                date: '2026-12-09',
              },
            ],
            { nextHref: '/rankings/movies?p=weekly&t=censored&page=2' },
          ),
        ),
      'https://javdb.com/rankings/movies?p=weekly&t=censored&page=2': () =>
        makeHtmlResponse(
          renderJavDbPage([
            {
              vid: 'vM1024',
              code: '300MIUM-1024',
              title: '虚构都市观测录',
              score: '4.20, by 50 users',
              date: '2026-12-08',
            },
          ]),
        ),
      'https://javdb.com/tags?c1=23&c7=28&c10=1': () =>
        makeHtmlResponse(
          renderJavDbPage([
            {
              vid: 'vA1001',
              code: 'SSIS-001',
              title: '虚构海港周榜第一',
              score: '4.68分, 由312人評價',
              date: '2026-12-10',
            },
          ]),
        ),
    });

    const runtime = new JavDbSourceRuntime({ fetchImpl });

    // Search returns 403 -> MUST be limited with scope: 'query' (never auth_required or source-wide block)
    const searchRes = await runtime.refresh(
      { mode: 'baseline', kind: 'search', account_ref: null, params: { keyword: 'SSIS-001', f: 'all' }, checkpoint: null },
      createRefreshRecorder().ctx,
    );
    expect(searchRes).toMatchObject({
      type: 'error',
      code: 'limited',
      scope: 'query',
    });

    // Ranking on the same runtime succeeds across 2 pages!
    const recRank = createRefreshRecorder();
    const rankRes = await runtime.refresh(
      {
        mode: 'baseline',
        kind: 'ranking',
        account_ref: null,
        params: { rank_type: 'movies', p: 'weekly', t: 'censored', limit_pages: 2 },
        checkpoint: null,
      },
      recRank.ctx,
    );
    expect(rankRes).toEqual({ type: 'done', coverage: 'window', checkpoint: null });
    expect(recRank.batches).toHaveLength(2);
    expect(recRank.batches[0]!.items[0]).toMatchObject({
      id: 'javdb:vA1001',
      published: '2026-12-10',
      refs: [
        {
          id: 'main',
          title: '虚构海港周榜第一',
          key: { namespace: 'av.code', value: 'SSIS-001' },
          metadata: {
            site: 'javdb',
            vid: 'vA1001',
            code: 'SSIS-001',
            rating: 4.68,
            rating_count: 312,
            release_date: '2026-12-10',
            tags: ['含中字', '可播放'],
          },
        },
      ],
    });
    expect(recRank.batches[0]!.items[1]!.refs[0]!.key).toEqual({
      namespace: 'fc2.ppv',
      value: '4567890',
    });
    expect(recRank.batches[1]!.items[0]!.refs[0]!.metadata).toMatchObject({
      rating: 4.2,
      rating_count: 50,
    });

    // Tags entry yields exact same stable entry.id as ranking for the same vid
    const recTags = createRefreshRecorder();
    const tagsRes = await runtime.refresh(
      {
        mode: 'baseline',
        kind: 'tags',
        account_ref: null,
        params: { section: 'censored', c_params: 'c10=1&c1=23&c7=28', limit_pages: 1 },
        checkpoint: null,
      },
      recTags.ctx,
    );
    expect(tagsRes).toEqual({ type: 'done', coverage: 'end', checkpoint: null });
    expect(recTags.batches[0]!.items[0]!.id).toBe('javdb:vA1001');
    expect(requestedUrls).toContain('https://javdb.com/tags?c1=23&c7=28&c10=1');
  });

  it('handles login redirect/form (auth_required scope: query), over-18 modal, Cloudflare, 404, skeleton, explicit empty, and page-2 failure', async () => {
    const { fetchImpl } = makeMockFetch({
      // Login redirect
      'https://javdb.com/makers/needlogin?f=all': () =>
        new Response(null, { status: 302, headers: { location: '/login' } }),
      'https://javdb.com/login': () =>
        makeHtmlResponse('<html><head><title>登入 - JavDB</title></head><body><form action="/login"><input type="password" name="pw"></form></body></html>'),
      // Direct 200 login form without login title
      'https://javdb.com/series/formlogin?f=all': () =>
        makeHtmlResponse('<html><head><title>JavDB</title></head><body><form action="/login"><input type="text" name="user"><input type="password" name="pw"></form></body></html>'),
      // Active over-18 modal blocking access
      'https://javdb.com/?vft=0&vst=0': () =>
        makeHtmlResponse(
          '<html><head><title>JavDB</title></head><body><div class="modal over18-modal is-active"><p>未滿18歲請勿進入</p><a href="?over18=1">我已滿18歲</a></div></body></html>',
        ),
      // Cloudflare challenge
      'https://javdb.com/video_codes/CF01?f=all': () =>
        makeHtmlResponse('<html><head><title>Just a moment...</title></head><body>_cf_chl_opt</body></html>', 200, {
          'cf-mitigated': 'challenge',
        }),
      // 404
      'https://javdb.com/video_codes/NOPE?f=all': () => makeHtmlResponse('Not Found', 404),
      // Empty .movie-list skeleton without explicit empty message
      'https://javdb.com/video_codes/SKEL?f=all': () =>
        makeHtmlResponse('<html><body><div class="movie-list h cols-4"></div></body></html>'),
      // Explicit empty message
      'https://javdb.com/video_codes/EMPTY?f=all': () =>
        makeHtmlResponse(
          '<html><body><div class="empty-message">暫無內容</div><div class="movie-list"></div></body></html>',
        ),
      // Page 2 failure
      'https://javdb.com/video_codes/PARTIAL?f=all': () =>
        makeHtmlResponse(
          renderJavDbPage(
            [{ vid: 'vP1', code: 'PART-001', title: '第一页作品', date: '2026-12-10' }],
            { nextHref: '/video_codes/PARTIAL?f=all&page=2' },
          ),
        ),
      'https://javdb.com/video_codes/PARTIAL?f=all&page=2': () =>
        makeHtmlResponse('Forbidden page 2', 403),
    });

    const runtime = new JavDbSourceRuntime({ fetchImpl });

    // 302 -> /login
    expect(
      await runtime.refresh(
        { mode: 'baseline', kind: 'maker', account_ref: null, params: { maker_id: 'needlogin', f: 'all' }, checkpoint: null },
        createRefreshRecorder().ctx,
      ),
    ).toMatchObject({ type: 'error', code: 'auth_required', scope: 'query' });

    // 200 login form
    expect(
      await runtime.refresh(
        { mode: 'baseline', kind: 'series', account_ref: null, params: { series_id: 'formlogin', f: 'all' }, checkpoint: null },
        createRefreshRecorder().ctx,
      ),
    ).toMatchObject({ type: 'error', code: 'auth_required', scope: 'query' });

    // Over-18 modal -> confirmation_required
    expect(
      await runtime.refresh(
        { mode: 'baseline', kind: 'home', account_ref: null, params: { vft: '0', vst: '0' }, checkpoint: null },
        createRefreshRecorder().ctx,
      ),
    ).toMatchObject({ type: 'error', code: 'confirmation_required', scope: 'source' });

    // Cloudflare -> limited
    expect(
      await runtime.refresh(
        { mode: 'baseline', kind: 'video_code', account_ref: null, params: { prefix: 'CF01', f: 'all' }, checkpoint: null },
        createRefreshRecorder().ctx,
      ),
    ).toMatchObject({ type: 'error', code: 'limited' });

    // 404 -> invalid_query (NOT empty)
    expect(
      await runtime.refresh(
        { mode: 'baseline', kind: 'video_code', account_ref: null, params: { prefix: 'NOPE', f: 'all' }, checkpoint: null },
        createRefreshRecorder().ctx,
      ),
    ).toMatchObject({ type: 'error', code: 'invalid_query', scope: 'query' });

    // Empty .movie-list skeleton -> parse_failed
    expect(
      await runtime.refresh(
        { mode: 'baseline', kind: 'video_code', account_ref: null, params: { prefix: 'SKEL', f: 'all' }, checkpoint: null },
        createRefreshRecorder().ctx,
      ),
    ).toMatchObject({ type: 'error', code: 'parse_failed', scope: 'query' });

    // Explicit empty -> valid empty
    const recEmpty = createRefreshRecorder();
    expect(
      await runtime.refresh(
        { mode: 'baseline', kind: 'video_code', account_ref: null, params: { prefix: 'EMPTY', f: 'all' }, checkpoint: null },
        recEmpty.ctx,
      ),
    ).toEqual({ type: 'done', coverage: 'end', checkpoint: null });
    expect(recEmpty.batches).toEqual([
      { type: 'page', number: 1, scanned: 0, items: [] },
    ]);

    // Page 2 failure preserves page 1 and returns error without advancing progress
    const recPartial = createRefreshRecorder();
    const partialRes = await runtime.refresh(
      {
        mode: 'baseline',
        kind: 'video_code',
        account_ref: null,
        params: { prefix: 'PARTIAL', f: 'all', limit_pages: 2 },
        checkpoint: null,
      },
      recPartial.ctx,
    );
    expect(partialRes).toMatchObject({ type: 'error', code: 'limited', scope: 'query' });
    expect(recPartial.batches).toHaveLength(1);
    expect(recPartial.batches[0]!.items[0]!.id).toBe('javdb:vP1');
  });
});

// -----------------------------------------------------------------------------
// 4. JavMenu Source Tests (Ranking vs Latest vs Search Unrelated Filtering)
// -----------------------------------------------------------------------------

describe('JavMenu source (javmenu)', () => {
  it('separates ranking (day/week/month) from latest directory and produces consistent IDs & WorkKeys', async () => {
    const vRank = validateJavMenuQueryParams('ranking', {
      category: 'censored',
      period: 'week',
      limit_pages: 2,
    });
    expect(vRank.ok).toBe(true);
    if (vRank.ok) {
      expect(buildJavMenuPageUrl('https://javmenu.com', vRank.value, 1)).toBe(
        'https://javmenu.com/zh/rank/censored/week',
      );
      expect(buildJavMenuPageUrl('https://javmenu.com', vRank.value, 2)).toBe(
        'https://javmenu.com/zh/rank/censored/week?page=2',
      );
    }

    const vLatest = validateJavMenuQueryParams('latest', {
      category: 'uncensored',
      limit_pages: 2,
    });
    expect(vLatest.ok).toBe(true);
    if (vLatest.ok) {
      expect(buildJavMenuPageUrl('https://javmenu.com', vLatest.value, 1)).toBe(
        'https://javmenu.com/zh/uncensored/filter?page=1&order=date&sort=desc',
      );
    }

    const { fetchImpl } = makeMockFetch({
      'https://javmenu.com/zh/rank/censored/week': () =>
        makeHtmlResponse(
          renderJavMenuPage([
            {
              href: '/zh/SSIS-001',
              code: 'SSIS-001',
              title: '虚构海港周榜冠军',
              date: '2026-12-10',
              rank: 1,
              actors: ['虚构演员甲'],
            },
            {
              href: 'https://javmenu.com/zh/300MIUM-1024',
              code: '300MIUM-1024',
              title: '虚构都市观测录',
              date: '2026-12-09',
              rank: 2,
            },
          ]),
        ),
      'https://javmenu.com/zh/censored/filter?page=1&order=date&sort=desc': () =>
        makeHtmlResponse(
          renderJavMenuPage(
            [
              {
                href: '/zh/ssis-001',
                code: 'ssis-001',
                title: '虚构海港周榜冠军',
                date: '2026-12-10',
              },
            ],
            { nextHref: '/zh/censored/filter?page=2&order=date&sort=desc' },
          ),
        ),
      'https://javmenu.com/zh/censored/filter?page=2&order=date&sort=desc': () =>
        makeHtmlResponse(
          renderJavMenuPage([
            {
              href: '/zh/FC2-PPV-4567890',
              code: 'FC2-PPV-4567890',
              title: '虚构最新目录条',
              date: '2026-12-08',
            },
          ]),
        ),
    });

    const runtime = new JavMenuSourceRuntime({ fetchImpl });

    // Ranking returns coverage: 'window' with rank metadata
    const recRank = createRefreshRecorder();
    expect(
      await runtime.refresh(
        {
          mode: 'baseline',
          kind: 'ranking',
          account_ref: null,
          params: { category: 'censored', period: 'week', limit_pages: 2 },
          checkpoint: null,
        },
        recRank.ctx,
      ),
    ).toEqual({ type: 'done', coverage: 'window', checkpoint: null });
    expect(recRank.batches).toHaveLength(1);
    expect(recRank.batches[0]!.items[0]).toMatchObject({
      id: 'javmenu:SSIS-001',
      published: '2026-12-10',
      refs: [
        {
          id: 'main',
          title: '虚构海港周榜冠军',
          key: { namespace: 'av.code', value: 'SSIS-001' },
          metadata: {
            site: 'javmenu',
            mode: 'ranking',
            rank: 1,
            actors: ['虚构演员甲'],
          },
        },
      ],
    });

    // Latest directory produces exact same canonical entry.id (javmenu:SSIS-001) despite lowercase href/code
    const recLatest = createRefreshRecorder();
    expect(
      await runtime.refresh(
        {
          mode: 'baseline',
          kind: 'latest',
          account_ref: null,
          params: { category: 'censored', limit_pages: 2 },
          checkpoint: null,
        },
        recLatest.ctx,
      ),
    ).toEqual({ type: 'done', coverage: 'end', checkpoint: null });
    expect(recLatest.batches).toHaveLength(2);
    expect(recLatest.batches[0]!.items[0]!.id).toBe('javmenu:SSIS-001');
    expect(recLatest.batches[1]!.items[0]!.id).toBe('javmenu:FC2-PPV-4567890');
    expect(recLatest.batches[1]!.items[0]!.refs[0]!.key).toEqual({
      namespace: 'fc2.ppv',
      value: '4567890',
    });
  });

  it('strictly filters out unrelated latest recommendations on search pages and stops pagination on 0 matches', async () => {
    const { fetchImpl, requestedUrls } = makeMockFetch({
      // Mixed search page: 2 real hits + 2 unrelated cards in main grid + 2 cards in recommend section
      'https://javmenu.com/zh/search?wd=SSIS&page=1&order=date&sort=desc': () =>
        makeHtmlResponse(
          renderJavMenuPage(
            [
              { href: '/zh/SSIS-001', code: 'SSIS-001', title: '海港观测第一作', date: '2026-12-10' },
              { href: '/zh/SSIS-002', code: 'SSIS-002', title: '海港观测第二作', date: '2026-12-09' },
              { href: '/zh/WXYZ-901', code: 'WXYZ-901', title: '无关最新推荐作品甲', date: '2026-12-10' },
              { href: '/zh/ABCD-802', code: 'ABCD-802', title: '无关最新推荐作品乙', date: '2026-12-10' },
            ],
            {
              recommendItems: [
                { href: '/zh/SSIS-999', code: 'SSIS-999', title: '推荐区混入项不应保留', date: '2026-12-10' },
                { href: '/zh/ZZZ-111', code: 'ZZZ-111', title: '推荐区无关项', date: '2026-12-10' },
              ],
            },
          ),
        ),
      // Fallback-only search page: 0 matching hits, only unrelated latest videos + a next-page link that MUST NOT be fetched!
      'https://javmenu.com/zh/search?wd=NOMATCH-999&page=1&order=date&sort=desc': () =>
        makeHtmlResponse(
          renderJavMenuPage(
            [
              { href: '/zh/WXYZ-901', code: 'WXYZ-901', title: '最新上架回落片甲', date: '2026-12-10' },
              { href: '/zh/ABCD-802', code: 'ABCD-802', title: '最新上架回落片乙', date: '2026-12-10' },
            ],
            { nextHref: '/zh/search?wd=NOMATCH-999&page=2&order=date&sort=desc' },
          ),
        ),
      'https://javmenu.com/zh/search?wd=NOMATCH-999&page=2&order=date&sort=desc': () =>
        makeHtmlResponse('Should never be fetched when page 1 filtered to 0 items', 500),
      // Broken structure on search page MUST still trigger parse_failed (pre-filter structural validation)
      'https://javmenu.com/zh/search?wd=BROKEN&page=1&order=date&sort=desc': () =>
        makeHtmlResponse(
          '<html><body><div class="video-list"><div class="card video-card"><a href="https://evil.example/zh/SSIS-001"><h5>损坏卡片</h5></a></div></div></body></html>',
        ),
    });

    const runtime = new JavMenuSourceRuntime({ fetchImpl });

    // 1. Mixed search keeps ONLY the 2 matching main-grid cards
    const recMixed = createRefreshRecorder();
    expect(
      await runtime.refresh(
        { mode: 'baseline', kind: 'search', account_ref: null, params: { keyword: 'SSIS', limit_pages: 2 }, checkpoint: null },
        recMixed.ctx,
      ),
    ).toEqual({ type: 'done', coverage: 'end', checkpoint: null });
    expect(recMixed.batches).toHaveLength(1);
    expect(recMixed.batches[0]!.scanned).toBe(6);
    expect(recMixed.batches[0]!.items.map((i) => i.id)).toEqual([
      'javmenu:SSIS-001',
      'javmenu:SSIS-002',
    ]);

    // 2. Fallback-only search filters out all unrelated cards and forces hasNext=false (zero page 2 request!)
    const recFallback = createRefreshRecorder();
    expect(
      await runtime.refresh(
        { mode: 'baseline', kind: 'search', account_ref: null, params: { keyword: 'NOMATCH-999', limit_pages: 3 }, checkpoint: null },
        recFallback.ctx,
      ),
    ).toEqual({ type: 'done', coverage: 'end', checkpoint: null });
    expect(recFallback.batches).toEqual([
      { type: 'page', number: 1, scanned: 2, items: [] },
    ]);
    expect(requestedUrls).not.toContain(
      'https://javmenu.com/zh/search?wd=NOMATCH-999&page=2&order=date&sort=desc',
    );

    // 3. Broken card structure on search page reports parse_failed
    expect(
      await runtime.refresh(
        { mode: 'baseline', kind: 'search', account_ref: null, params: { keyword: 'BROKEN', limit_pages: 1 }, checkpoint: null },
        createRefreshRecorder().ctx,
      ),
    ).toMatchObject({ type: 'error', code: 'parse_failed', scope: 'query' });
  });

  it('handles age gate, 403/429, 404, empty skeleton vs explicit empty, and page-2 failure on JavMenu', async () => {
    const { fetchImpl } = makeMockFetch({
      'https://javmenu.com/zh/rank/censored/day': () =>
        makeHtmlResponse(
          '<html><head><title>JavMenu</title></head><body><div class="age-modal is-active"><p>您是否已满18岁？</p></div></body></html>',
        ),
      'https://javmenu.com/zh/rank/uncensored/day': () =>
        makeHtmlResponse('Forbidden', 403),
      'https://javmenu.com/zh/rank/uncensored/week': () =>
        makeHtmlResponse('Rate limited', 429, { 'retry-after': '45' }),
      'https://javmenu.com/zh/rank/uncensored/month': () =>
        makeHtmlResponse('Not found', 404),
      'https://javmenu.com/zh/uncensored/filter?page=1&order=date&sort=desc': () =>
        makeHtmlResponse('<html><body><div class="video-list"></div></body></html>'),
      'https://javmenu.com/zh/search?wd=emptyok&page=1&order=date&sort=desc': () =>
        makeHtmlResponse('<html><body><div class="no-result">没有找到相关影片</div></body></html>'),
      'https://javmenu.com/zh/censored/filter?page=1&order=date&sort=desc': () =>
        makeHtmlResponse(
          renderJavMenuPage(
            [{ href: '/zh/SSIS-001', code: 'SSIS-001', title: '第一页作品', date: '2026-12-10' }],
            { nextHref: '/zh/censored/filter?page=2&order=date&sort=desc' },
          ),
        ),
      'https://javmenu.com/zh/censored/filter?page=2&order=date&sort=desc': () =>
        makeHtmlResponse('Not Found on page 2', 404),
    });

    const runtime = new JavMenuSourceRuntime({ fetchImpl });

    // Age gate -> confirmation_required
    expect(
      await runtime.refresh(
        { mode: 'baseline', kind: 'ranking', account_ref: null, params: { category: 'censored', period: 'day' }, checkpoint: null },
        createRefreshRecorder().ctx,
      ),
    ).toMatchObject({ type: 'error', code: 'confirmation_required', scope: 'source' });

    // 403 -> limited (query)
    expect(
      await runtime.refresh(
        { mode: 'baseline', kind: 'ranking', account_ref: null, params: { category: 'uncensored', period: 'day' }, checkpoint: null },
        createRefreshRecorder().ctx,
      ),
    ).toMatchObject({ type: 'error', code: 'limited', scope: 'query' });

    // 429 -> limited + retry_after_s
    expect(
      await runtime.refresh(
        { mode: 'baseline', kind: 'ranking', account_ref: null, params: { category: 'uncensored', period: 'week' }, checkpoint: null },
        createRefreshRecorder().ctx,
      ),
    ).toMatchObject({ type: 'error', code: 'limited', scope: 'source', retry_after_s: 45 });

    // 404 on page 1 -> invalid_query
    expect(
      await runtime.refresh(
        { mode: 'baseline', kind: 'ranking', account_ref: null, params: { category: 'uncensored', period: 'month' }, checkpoint: null },
        createRefreshRecorder().ctx,
      ),
    ).toMatchObject({ type: 'error', code: 'invalid_query', scope: 'query' });

    // Empty skeleton without notice -> parse_failed
    expect(
      await runtime.refresh(
        { mode: 'baseline', kind: 'latest', account_ref: null, params: { category: 'uncensored' }, checkpoint: null },
        createRefreshRecorder().ctx,
      ),
    ).toMatchObject({ type: 'error', code: 'parse_failed', scope: 'query' });

    // Explicit empty -> valid empty
    const recEmpty = createRefreshRecorder();
    expect(
      await runtime.refresh(
        { mode: 'baseline', kind: 'search', account_ref: null, params: { keyword: 'emptyok' }, checkpoint: null },
        recEmpty.ctx,
      ),
    ).toEqual({ type: 'done', coverage: 'end', checkpoint: null });
    expect(recEmpty.batches).toEqual([
      { type: 'page', number: 1, scanned: 0, items: [] },
    ]);

    // Page 2 404 -> parse_failed, page 1 preserved without advancing progress
    const recPartial = createRefreshRecorder();
    expect(
      await runtime.refresh(
        { mode: 'baseline', kind: 'latest', account_ref: null, params: { category: 'censored', limit_pages: 2 }, checkpoint: null },
        recPartial.ctx,
      ),
    ).toMatchObject({ type: 'error', code: 'parse_failed', scope: 'query' });
    expect(recPartial.batches).toHaveLength(1);
  });

  it('extracts metadata.rank from explicit .badge-rank / .rank-badge ranking badges and NEVER fabricates rank when absent or in latest/search', async () => {
    const { fetchImpl } = makeMockFetch({
      // Real-style JavMenu ranking HTML using .card + .badge-rank + .card-body a[href] + .card-text
      'https://javmenu.com/zh/rank/censored/day': () =>
        makeHtmlResponse(`<!doctype html>
          <html>
            <head><title>JavMenu 日榜</title></head>
            <body>
              <div class="row">
                <div class="card">
                  <span class="badge badge-rank">1</span>
                  <img class="card-img-top" data-src="/mock/1.jpg" alt="SSIS-001">
                  <div class="card-body">
                    <a href="https://javmenu.com/zh/SSIS-001">SSIS-001</a>
                    <p class="card-text" title="虚构日榜第一名作品">虚构日榜第一名作品</p>
                  </div>
                </div>
                <div class="card">
                  <span class="badge-rank">#12</span>
                  <div class="card-body">
                    <a href="/zh/ABP-009">ABP-009</a>
                    <p class="card-text">虚构日榜第十二名作品</p>
                  </div>
                </div>
                <div class="card">
                  <span class="badge-rank">No. 25</span>
                  <div class="card-body">
                    <a href="/zh/300MIUM-1024">300MIUM-1024</a>
                    <p class="card-text">虚构日榜第二十五名作品</p>
                  </div>
                </div>
                <div class="card">
                  <div class="card-body">
                    <a href="/zh/MIDV-321">MIDV-321</a>
                    <p class="card-text">无名次徽章的榜单卡片不应伪造名次</p>
                  </div>
                </div>
                <div class="card">
                  <span class="badge-rank">HOT</span>
                  <div class="card-body">
                    <a href="/zh/PRED-456">PRED-456</a>
                    <p class="card-text">非数字徽章不应伪造名次</p>
                  </div>
                </div>
              </div>
            </body>
          </html>`),
      // Latest catalog cards without rank badges (and even a stray badge-rank) must NEVER emit rank
      'https://javmenu.com/zh/censored/filter?page=1&order=date&sort=desc': () =>
        makeHtmlResponse(`<!doctype html>
          <html>
            <head><title>JavMenu 最新</title></head>
            <body>
              <div class="row">
                <div class="card">
                  <div class="card-body">
                    <a href="/zh/SSIS-001">SSIS-001</a>
                    <p class="card-text" title="普通最新作品甲">普通最新作品甲</p>
                  </div>
                </div>
                <div class="card">
                  <span class="badge-rank">2</span>
                  <div class="card-body">
                    <a href="/zh/ABP-009">ABP-009</a>
                    <p class="card-text" title="普通最新作品乙">普通最新作品乙</p>
                  </div>
                </div>
              </div>
            </body>
          </html>`),
      // Search cards must NEVER emit rank
      'https://javmenu.com/zh/search?wd=SSIS-001&page=1&order=date&sort=desc': () =>
        makeHtmlResponse(`<!doctype html>
          <html>
            <head><title>JavMenu 搜索</title></head>
            <body>
              <div class="row">
                <div class="card">
                  <span class="badge-rank">1</span>
                  <div class="card-body">
                    <a href="/zh/SSIS-001">SSIS-001</a>
                    <p class="card-text" title="搜索命中作品甲">搜索命中作品甲</p>
                  </div>
                </div>
              </div>
            </body>
          </html>`),
    });

    const runtime = new JavMenuSourceRuntime({ fetchImpl });

    // 1. Ranking extracts explicit numeric .badge-rank values accurately and leaves missing/non-numeric rank undefined
    const recRank = createRefreshRecorder();
    expect(
      await runtime.refresh(
        {
          mode: 'baseline',
          kind: 'ranking',
          account_ref: null,
          params: { category: 'censored', period: 'day', limit_pages: 1 },
          checkpoint: null,
        },
        recRank.ctx,
      ),
    ).toEqual({ type: 'done', coverage: 'window', checkpoint: null });

    const rankItems = recRank.batches[0]!.items;
    expect(rankItems).toHaveLength(5);
    expect(rankItems[0]!.refs[0]).toMatchObject({
      title: '虚构日榜第一名作品',
      key: { namespace: 'av.code', value: 'SSIS-001' },
      metadata: { rank: 1, url: 'https://javmenu.com/zh/SSIS-001' },
    });
    expect(rankItems[1]!.refs[0]!.metadata).toMatchObject({ rank: 12 });
    expect(rankItems[2]!.refs[0]!.metadata).toMatchObject({ rank: 25 });
    expect(rankItems[3]!.refs[0]!.metadata).not.toHaveProperty('rank');
    expect(rankItems[4]!.refs[0]!.metadata).not.toHaveProperty('rank');

    // 2. Latest directory NEVER emits metadata.rank
    const recLatest = createRefreshRecorder();
    expect(
      await runtime.refresh(
        {
          mode: 'baseline',
          kind: 'latest',
          account_ref: null,
          params: { category: 'censored', limit_pages: 1 },
          checkpoint: null,
        },
        recLatest.ctx,
      ),
    ).toEqual({ type: 'done', coverage: 'end', checkpoint: null });
    for (const item of recLatest.batches[0]!.items) {
      expect(item.refs[0]!.metadata).not.toHaveProperty('rank');
    }

    // 3. Search NEVER emits metadata.rank
    const recSearch = createRefreshRecorder();
    expect(
      await runtime.refresh(
        {
          mode: 'baseline',
          kind: 'search',
          account_ref: null,
          params: { keyword: 'SSIS-001', limit_pages: 1 },
          checkpoint: null,
        },
        recSearch.ctx,
      ),
    ).toEqual({ type: 'done', coverage: 'end', checkpoint: null });
    expect(recSearch.batches[0]!.items).toHaveLength(1);
    expect(recSearch.batches[0]!.items[0]!.refs[0]!.metadata).not.toHaveProperty('rank');
  });
});

// -----------------------------------------------------------------------------
// 5. Cross-Site WorkKey Consistency Across JavBus / JavDB / JavMenu
// -----------------------------------------------------------------------------

describe('Cross-site WorkKey consistency across javbus, javdb, and javmenu', () => {
  it('normalizes identical AV & FC2 codes to the exact same WorkKeys across all three sources while keeping source-specific IDs and metadata', async () => {
    const javbusFetch = makeMockFetch({
      'https://www.javbus.com/': () =>
        makeHtmlResponse(
          renderJavBusPage([
            { href: '/SSIS-001', code: 'SSIS-001', title: '海港观测记（Bus）', date: '2026-12-10' },
            { href: '/300MIUM-1024', code: '300MIUM-1024', title: '都市记录（Bus）', date: '2026-12-09' },
            { href: '/FC2-PPV-4567890', code: 'FC2-PPV-4567890', title: '个人摄影（Bus）', date: '2026-12-08' },
          ]),
        ),
    }).fetchImpl;

    const javdbFetch = makeMockFetch({
      'https://javdb.com/rankings/movies?p=daily&t=censored': () =>
        makeHtmlResponse(
          renderJavDbPage([
            { vid: 'db1', code: 'SSIS-001', title: '海港观测记（DB）', score: '4.75分, 由200人評價', date: '2026-12-11' },
            { vid: 'db2', code: '300MIUM-1024', title: '都市记录（DB）', score: '4.10分, 由55人評價', date: '2026-12-09' },
            { vid: 'db3', code: 'FC2-4567890', title: '个人摄影（DB）', score: '4.50分, 由90人評價', date: '2026-12-08' },
          ]),
        ),
    }).fetchImpl;

    const javmenuFetch = makeMockFetch({
      'https://javmenu.com/zh/rank/censored/day': () =>
        makeHtmlResponse(
          renderJavMenuPage([
            { href: '/zh/ssis-001', code: 'ssis-001', title: '海港观测记（Menu）', date: '2026-12-10', rank: 1 },
            { href: '/zh/300mium-1024', code: '300mium-1024', title: '都市记录（Menu）', date: '2026-12-09', rank: 2 },
            { href: '/zh/FC2-PPV-4567890', code: 'FC2-PPV-4567890', title: '个人摄影（Menu）', date: '2026-12-08', rank: 3 },
          ]),
        ),
    }).fetchImpl;

    const recBus = createRefreshRecorder();
    const recDb = createRefreshRecorder();
    const recMenu = createRefreshRecorder();

    expect(
      await new JavBusSourceRuntime({ fetchImpl: javbusFetch }).refresh(
        { mode: 'baseline', kind: 'latest', account_ref: null, params: { catalog: 'censored', limit_pages: 1 }, checkpoint: null },
        recBus.ctx,
      ),
    ).toEqual({ type: 'done', coverage: 'end', checkpoint: null });

    expect(
      await new JavDbSourceRuntime({ fetchImpl: javdbFetch }).refresh(
        { mode: 'baseline', kind: 'ranking', account_ref: null, params: { rank_type: 'movies', p: 'daily', t: 'censored', limit_pages: 1 }, checkpoint: null },
        recDb.ctx,
      ),
    ).toEqual({ type: 'done', coverage: 'window', checkpoint: null });

    expect(
      await new JavMenuSourceRuntime({ fetchImpl: javmenuFetch }).refresh(
        { mode: 'baseline', kind: 'ranking', account_ref: null, params: { category: 'censored', period: 'day', limit_pages: 1 }, checkpoint: null },
        recMenu.ctx,
      ),
    ).toEqual({ type: 'done', coverage: 'window', checkpoint: null });

    const busKeys = recBus.batches[0]!.items.map((item) => item.refs[0]!.key);
    const dbKeys = recDb.batches[0]!.items.map((item) => item.refs[0]!.key);
    const menuKeys = recMenu.batches[0]!.items.map((item) => item.refs[0]!.key);

    const expectedKeys = [
      { namespace: 'av.code', value: 'SSIS-001' },
      { namespace: 'av.code', value: '300MIUM-1024' },
      { namespace: 'fc2.ppv', value: '4567890' },
    ];

    expect(busKeys).toEqual(expectedKeys);
    expect(dbKeys).toEqual(expectedKeys);
    expect(menuKeys).toEqual(expectedKeys);

    // Distinct source entry IDs, uniform ref.id === 'main', preserved site-specific metadata
    expect(recBus.batches[0]!.items[0]!.id).toBe('javbus:censored:SSIS-001');
    expect(recDb.batches[0]!.items[0]!.id).toBe('javdb:db1');
    expect(recMenu.batches[0]!.items[0]!.id).toBe('javmenu:SSIS-001');
    expect(recDb.batches[0]!.items[0]!.refs[0]!.metadata).toMatchObject({
      rating: 4.75,
      rating_count: 200,
    });
    expect(recMenu.batches[0]!.items[0]!.refs[0]!.metadata).toMatchObject({
      rank: 1,
    });
  });
});
