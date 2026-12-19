import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AuthStepSchema,
  PageBatchSchema,
  SourceDescriptorSchema,
  type AuthStatus,
  type PageBatchInput,
  type SourceContextBase,
  type SourceRefreshContext,
} from '../packages/shared/src/index.js';
import {
  EHENTAI_ALLOWED_HOSTS,
  EHENTAI_SOURCE_DESCRIPTOR,
  EhentaiSourceRuntime,
} from '../packages/sources/src/ehentai/index.js';
import {
  EXHENTAI_ALLOWED_HOSTS,
  EXHENTAI_SOURCE_DESCRIPTOR,
  ExhentaiCredentialSchema,
  ExhentaiSourceRuntime,
} from '../packages/sources/src/exhentai/index.js';
import {
  JM_ALLOWED_HOSTS,
  JM_SOURCE_DESCRIPTOR,
  JmSourceRuntime,
} from '../packages/sources/src/jm/index.js';
import {
  LocalCredentialStore,
  extractMessageReferences,
} from '../packages/sources/src/shared/index.js';

const tempDirs: string[] = [];
const openServers: http.Server[] = [];

function makePrivateTempDir(prefix = 'shiome-comic-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(dir, 0o700);
  tempDirs.push(dir);
  return dir;
}

async function startLoopbackServer(
  handler: http.RequestListener,
): Promise<{ server: http.Server; baseUrl: string }> {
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
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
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

interface RecordedContext {
  ctx: SourceRefreshContext;
  pages: PageBatchInput[];
  accountStatuses: Array<{
    accountRef: string;
    status: AuthStatus;
    reason?: string;
  }>;
  abortController: AbortController;
}

function createRefreshContext(stateDir: string): RecordedContext {
  const pages: PageBatchInput[] = [];
  const accountStatuses: Array<{
    accountRef: string;
    status: AuthStatus;
    reason?: string;
  }> = [];
  const abortController = new AbortController();

  const ctx: SourceRefreshContext = {
    stateDir,
    signal: abortController.signal,
    reportAccountStatus(accountRef, status, reason) {
      accountStatuses.push({ accountRef, status, reason });
    },
    async emitPage(batch) {
      const validated = PageBatchSchema.parse({ type: 'page', ...batch });
      pages.push(validated);
    },
  };

  return { ctx, pages, accountStatuses, abortController };
}

function createBaseContext(stateDir: string): {
  ctx: SourceContextBase;
  accountStatuses: Array<{
    accountRef: string;
    status: AuthStatus;
    reason?: string;
  }>;
} {
  const accountStatuses: Array<{
    accountRef: string;
    status: AuthStatus;
    reason?: string;
  }> = [];
  return {
    ctx: {
      stateDir,
      reportAccountStatus(accountRef, status, reason) {
        accountStatuses.push({ accountRef, status, reason });
      },
    },
    accountStatuses,
  };
}

function htmlResponse(
  body: string,
  status = 200,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(body, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      ...extraHeaders,
    },
  });
}

function redirectResponse(location: string, status = 302): Response {
  return new Response(null, {
    status,
    headers: { location },
  });
}

// -----------------------------------------------------------------------------
// Fictional HTML Fixtures (zero real subscriptions, tokens, or credentials)
// -----------------------------------------------------------------------------

const EH_TOPLIST_PAGE1 = `<!doctype html>
<html>
<head><title>Galleries Yesterday - E-Hentai.org</title></head>
<body>
<div class="ido">
  <table class="ptt">
    <tr>
      <td class="ptdd">&lt;</td>
      <td class="ptds"><a href="https://e-hentai.org/toplist.php?tl=15&amp;p=0">1</a></td>
      <td><a href="https://e-hentai.org/toplist.php?tl=15&amp;p=1">2</a></td>
      <td><a href="https://e-hentai.org/toplist.php?tl=15&amp;p=1">&gt;</a></td>
    </tr>
  </table>
  <table class="itg gltc">
    <tr><th>Rank</th><th>Cat</th><th>Published</th><th>Name</th><th>Uploader</th></tr>
    <tr>
      <td class="glrank">#1</td>
      <td class="gl1c"><div class="cn">Doujinshi</div></td>
      <td class="gl2c"><div id="posted_2900101">2026-12-12 08:15</div></td>
      <td class="gl3c glname">
        <a href="https://e-hentai.org/g/2900101/a1b2c3d4e5/">
          <div class="glink">[Fictional Harbor] Tidal Sketchbook Vol.1</div>
          <div>
            <div class="gt" title="language:chinese">chinese</div>
            <div class="gtl" title="misc:full color">full color</div>
          </div>
        </a>
      </td>
      <td class="gl4c">
        <div><a href="https://e-hentai.org/uploader/demo_harbor">demo_harbor</a></div>
        <div>42 pages</div>
      </td>
    </tr>
    <tr>
      <td class="glrank">#2</td>
      <td class="gl1c"><div class="cn">Manga</div></td>
      <td class="gl2c"><div id="posted_2900102">2026-12-11 22:30</div></td>
      <td class="gl3c glname">
        <a href="https://e-hentai.org/g/2900102/f9e8d7c6b5/">
          <div class="glink">[Fictional Reef] Lighthouse Atlas</div>
        </a>
      </td>
      <td class="gl4c">
        <div><a href="https://e-hentai.org/uploader/demo_reef">demo_reef</a></div>
        <div>28 pages</div>
      </td>
    </tr>
  </table>
</div>
</body>
</html>`;

const EH_TOPLIST_PAGE2 = `<!doctype html>
<html>
<head><title>Galleries Yesterday - Page 2</title></head>
<body>
<div class="ido">
  <table class="ptt">
    <tr>
      <td><a href="https://e-hentai.org/toplist.php?tl=15&amp;p=0">&lt;</a></td>
      <td><a href="https://e-hentai.org/toplist.php?tl=15&amp;p=0">1</a></td>
      <td class="ptds"><a href="https://e-hentai.org/toplist.php?tl=15&amp;p=1">2</a></td>
      <td><a href="https://e-hentai.org/toplist.php?tl=15&amp;p=2">&gt;</a></td>
    </tr>
  </table>
  <table class="itg gltc">
    <tr><th>Rank</th><th>Cat</th><th>Published</th><th>Name</th><th>Uploader</th></tr>
    <tr>
      <td class="glrank">#51</td>
      <td class="gl1c"><div class="cn">Artist CG</div></td>
      <td class="gl2c"><div id="posted_2900103">2026-12-10 17:00</div></td>
      <td class="gl3c glname">
        <a href="https://e-hentai.org/g/2900103/0123456789/">
          <div class="glink">[Fictional Dock] Breakwater Notes</div>
        </a>
      </td>
      <td class="gl4c">
        <div><a href="https://e-hentai.org/uploader/demo_dock">demo_dock</a></div>
        <div>16 pages</div>
      </td>
    </tr>
  </table>
</div>
</body>
</html>`;

const EH_EXTENDED_HTML = `<!doctype html>
<html>
<body>
<div class="ido">
  <table class="itg glte">
    <tr>
      <td class="gl1e">
        <a href="https://e-hentai.org/g/2900201/deadbeef01/"><img alt="Thumb" /></a>
      </td>
      <td class="gl2e">
        <div>
          <div class="gl3e">
            <div class="cn">Game CG</div>
            <div id="posted_2900201">2026-12-09 12:00</div>
            <div><a href="https://e-hentai.org/uploader/ext_demo">ext_demo</a></div>
            <div>80 pages</div>
          </div>
          <a href="https://e-hentai.org/g/2900201/deadbeef01/">
            <div class="gl4e glname">
              <div class="glink">Extended Layout Fictional CG</div>
              <div>
                <table>
                  <tr><td class="tc">artist:</td><td><div class="gt" title="artist:fictional_one">fictional_one</div></td></tr>
                </table>
              </div>
            </div>
          </a>
        </div>
      </td>
    </tr>
  </table>
</div>
</body>
</html>`;

const EH_THUMBNAIL_HTML = `<!doctype html>
<html>
<body>
<div class="ido">
  <div class="itg gld">
    <div class="gl1t">
      <a href="https://e-hentai.org/g/2900202/cafe123456/"><div class="gl4t glname glink">Thumbnail Layout Fictional Book</div></a>
      <div class="gl3t"><a href="https://e-hentai.org/g/2900202/cafe123456/"><img alt="Cover" /></a></div>
      <div class="gl5t">
        <div><div class="cs ct3">Image Set</div><div id="posted_2900202">2026-12-08 09:45</div></div>
        <div><div>24 pages</div></div>
      </div>
      <div class="gl6t"><div class="gt" title="language:english">english</div></div>
    </div>
  </div>
</div>
</body>
</html>`;

const EH_MINIMAL_HTML = `<!doctype html>
<html>
<body>
<div class="ido">
  <div class="searchnav"><span id="dnext">Next &gt;</span></div>
  <table class="itg gltm">
    <tr><th></th><th>Published</th><th>Title</th><th>Uploader</th><th></th></tr>
    <tr>
      <td class="gl1m"><div class="cs ct2">Manga</div></td>
      <td class="gl2m"><div id="posted_2900203">2026-12-07 15:10</div></td>
      <td class="gl3m glname"><a href="https://e-hentai.org/g/2900203/9988776655/"><div class="glink">Minimal Layout Fictional Issue</div></a></td>
      <td class="gl4m"><a href="https://e-hentai.org/uploader/min_demo">min_demo</a></td>
      <td class="gl5m"><div>36 pages</div></td>
    </tr>
  </table>
</div>
</body>
</html>`;

const EH_VALID_EMPTY_HTML = `<!doctype html>
<html>
<body>
<div class="ido">
  <div id="searchbox"></div>
  <div class="searchnav"><span>Showing 0 results</span></div>
  <p class="ip">No hits found</p>
</div>
</body>
</html>`;

const EX_HOME_PAGE1 = `<!doctype html>
<html>
<head><title>ExHentai.org - The X Makes It Sound Cool</title></head>
<body>
<div class="ido">
  <div class="searchnav">
    <a id="dnext" href="https://exhentai.org/?f_search=language%3Achinese&amp;next=2900101">Next &gt;</a>
  </div>
  <table class="itg gltc">
    <tr><th></th><th>Published</th><th>Title</th><th>Uploader</th></tr>
    <tr>
      <td class="gl1c"><div class="cn">Doujinshi</div></td>
      <td class="gl2c"><div id="posted_2900101">2026-12-12 08:15</div></td>
      <td class="gl3c glname">
        <a href="https://exhentai.org/g/2900101/7777888899/">
          <div class="glink">[Fictional Harbor] Tidal Sketchbook Vol.1 (Ex)</div>
          <div><div class="gt" title="language:chinese">chinese</div></div>
        </a>
      </td>
      <td class="gl4c">
        <div><a href="https://exhentai.org/uploader/demo_harbor">demo_harbor</a></div>
        <div>42 pages</div>
      </td>
    </tr>
  </table>
</div>
</body>
</html>`;

const EX_HOME_PAGE2 = `<!doctype html>
<html>
<head><title>ExHentai.org - Next Page</title></head>
<body>
<div class="ido">
  <div class="searchnav">
    <span id="dnext">Next &gt;</span>
  </div>
  <table class="itg gltc">
    <tr><th></th><th>Published</th><th>Title</th><th>Uploader</th></tr>
    <tr>
      <td class="gl1c"><div class="cn">Manga</div></td>
      <td class="gl2c"><div id="posted_2900090">2026-12-11 10:00</div></td>
      <td class="gl3c glname">
        <a href="https://exhentai.org/g/2900090/abcdef1234/">
          <div class="glink">[Fictional Cove] Deepwater Compendium</div>
        </a>
      </td>
      <td class="gl4c">
        <div><a href="https://exhentai.org/uploader/demo_cove">demo_cove</a></div>
        <div>60 pages</div>
      </td>
    </tr>
  </table>
</div>
</body>
</html>`;

const EX_FAVORITES_HTML = `<!doctype html>
<html>
<body>
<div class="ido">
  <form action="https://exhentai.org/favorites.php" method="post"></form>
  <table class="itg gltc">
    <tr><th></th><th>Published</th><th>Title</th><th>Uploader</th></tr>
    <tr>
      <td class="gl1c"><div class="cn">Artist CG</div></td>
      <td class="gl2c"><div id="posted_2900333">2026-12-06 11:00</div></td>
      <td class="gl3c glname">
        <a href="https://exhentai.org/g/2900333/12345abcde/">
          <div class="glink">Fictional Favorite Gallery</div>
        </a>
      </td>
      <td class="gl4c"><div>19 pages</div></td>
    </tr>
  </table>
</div>
</body>
</html>`;

function buildJmPageHtml(opts: {
  items: Array<{
    id: string;
    title: string;
    author?: string;
    category?: string;
    tags?: string[];
    date?: string;
  }>;
  nextHref?: string;
}): string {
  const cards = opts.items
    .map(
      (item) => `
    <div class="list-col">
      <div class="thumb-overlay-albums">
        <a href="/album/${item.id}/fictional-slug">
          <img alt="${item.title}" />
        </a>
        ${item.category ? `<div class="category-icon"><div>${item.category}</div></div>` : ''}
      </div>
      <span class="video-title">${item.title}</span>
      ${item.author ? `<div class="title-truncate"><a href="/search/photos?search_query=${encodeURIComponent(item.author)}">${item.author}</a></div>` : ''}
      ${item.tags && item.tags.length > 0 ? `<div class="tags">${item.tags.map((t) => `<a class="tag" href="/search/photos?search_query=${encodeURIComponent(t)}">${t}</a>`).join('')}</div>` : ''}
      ${item.date ? `<span class="update-time">${item.date}</span>` : ''}
    </div>`,
    )
    .join('\n');

  const pagination = opts.nextHref
    ? `<ul class="pagination"><li class="active"><a href="#">1</a></li><li><a class="prevnext" rel="next" href="${opts.nextHref}">&raquo;</a></li></ul>`
    : `<ul class="pagination"><li class="active"><a href="#">End</a></li></ul>`;

  return `<!doctype html>
<html>
<head><title>18comic Fictional List</title></head>
<body>
<div id="wrapper">
  <div class="albums-list">
    <div class="row m-0">${cards}</div>
  </div>
  ${pagination}
</div>
</body>
</html>`;
}

// -----------------------------------------------------------------------------
// 1. Static Descriptor & Purity Checks
// -----------------------------------------------------------------------------

describe('Comic source descriptors (static metadata & host allowlists)', () => {
  it('validates all three descriptors against SourceDescriptorSchema and host rules', () => {
    const eh = SourceDescriptorSchema.parse(EHENTAI_SOURCE_DESCRIPTOR);
    const ex = SourceDescriptorSchema.parse(EXHENTAI_SOURCE_DESCRIPTOR);
    const jm = SourceDescriptorSchema.parse(JM_SOURCE_DESCRIPTOR);

    expect(eh.id).toBe('ehentai');
    expect(eh.category).toBe('comic');
    expect(eh.is_fictional).toBe(false);
    expect(eh.access).toBe('public');
    expect(eh.processModel).toBe('ordinary');
    expect(eh.allowed_hosts).toEqual(['e-hentai.org']);
    expect(eh.queries.map((q) => q.kind)).toEqual(['toplist', 'popular', 'search']);

    expect(ex.id).toBe('exhentai');
    expect(ex.category).toBe('comic');
    expect(ex.is_fictional).toBe(false);
    expect(ex.access).toBe('account');
    expect(ex.processModel).toBe('ordinary');
    expect(ex.allowed_hosts).toEqual(['exhentai.org']);
    expect(ex.allowed_hosts).not.toContain('e-hentai.org');
    expect(ex.queries.map((q) => q.kind)).toEqual([
      'search',
      'popular',
      'watched',
      'favorites',
    ]);
    expect(ex.queries.some((q) => q.kind === 'toplist')).toBe(false);

    expect(jm.id).toBe('jm');
    expect(jm.category).toBe('comic');
    expect(jm.is_fictional).toBe(false);
    expect(jm.access).toBe('public');
    expect(jm.processModel).toBe('ordinary');
    expect(jm.allowed_hosts).toEqual([...JM_ALLOWED_HOSTS]);
    expect(jm.queries.map((q) => q.kind)).toEqual(['ranking', 'catalog', 'search']);
    expect(EHENTAI_ALLOWED_HOSTS).toEqual(['e-hentai.org']);
    expect(EXHENTAI_ALLOWED_HOSTS).toEqual(['exhentai.org']);
  });

  it('keeps descriptor.ts files purely static with zero runtime or cheerio imports', () => {
    const descriptorPaths = [
      path.resolve('packages/sources/src/ehentai/descriptor.ts'),
      path.resolve('packages/sources/src/exhentai/descriptor.ts'),
      path.resolve('packages/sources/src/jm/descriptor.ts'),
    ];
    for (const filePath of descriptorPaths) {
      const src = fs.readFileSync(filePath, 'utf8');
      expect(src).not.toMatch(/from\s+['"]cheerio['"]/);
      expect(src).not.toMatch(/runtime\.js/);
      expect(src).not.toMatch(/parser\.js/);
      expect(src).not.toMatch(/node:/);
    }
  });
});

// -----------------------------------------------------------------------------
// 2. E-Hentai (Public Surface Site)
// -----------------------------------------------------------------------------

describe('EhentaiSourceRuntime', () => {
  it('fetches toplist pages with pure list HTML parsing (zero gdata POST) and strips access tokens', async () => {
    const requests: Array<{ url: string; method: string }> = [];
    const runtime = new EhentaiSourceRuntime({
      fetchImpl: async (input, init) => {
        const url = String(input);
        requests.push({ url, method: init?.method ?? 'GET' });
        if (url === 'https://e-hentai.org/toplist.php?tl=15&p=0') {
          return htmlResponse(EH_TOPLIST_PAGE1);
        }
        if (url === 'https://e-hentai.org/toplist.php?tl=15&p=1') {
          return htmlResponse(EH_TOPLIST_PAGE2);
        }
        return htmlResponse('Not Found', 404);
      },
    });

    const stateDir = makePrivateTempDir();
    const { ctx, pages } = createRefreshContext(stateDir);
    const result = await runtime.refresh(
      {
        mode: 'baseline',
        kind: 'toplist',
        account_ref: null,
        params: { tl: '15', limit_pages: 2 },
        checkpoint: null,
      },
      ctx,
    );

    expect(result).toEqual({
      type: 'done',
      coverage: 'window',
      checkpoint: null,
    });
    expect(requests).toEqual([
      { url: 'https://e-hentai.org/toplist.php?tl=15&p=0', method: 'GET' },
      { url: 'https://e-hentai.org/toplist.php?tl=15&p=1', method: 'GET' },
    ]);
    // Zero gdata POST or detail-page fetches!
    expect(requests.every((r) => r.method === 'GET' && !r.url.includes('api.php'))).toBe(true);

    expect(pages).toHaveLength(2);
    expect(pages[0]?.scanned).toBe(2);
    expect(pages[0]?.items[0]).toMatchObject({
      id: 'ehentai:g:2900101',
      published: '2026-12-12 08:15',
      refs: [
        {
          id: 'main',
          title: '[Fictional Harbor] Tidal Sketchbook Vol.1',
          key: { namespace: 'ehentai.gallery', value: '2900101' },
          metadata: {
            gid: '2900101',
            site: 'ehentai',
            category: 'Doujinshi',
            uploader: 'demo_harbor',
            pages: 42,
            rank: 1,
            tags: ['language:chinese', 'misc:full color'],
          },
        },
      ],
    });
    expect(pages[1]?.items[0]?.id).toBe('ehentai:g:2900103');

    // Access tokens MUST NEVER appear in any key or public metadata!
    const serialized = JSON.stringify(pages);
    expect(serialized).not.toContain('a1b2c3d4e5');
    expect(serialized).not.toContain('f9e8d7c6b5');
    expect(serialized).not.toContain('0123456789');
  });

  it('supports extended, thumbnail, and minimal E-Hentai list layouts across popular and search', async () => {
    const stateDir = makePrivateTempDir();

    // Extended via /popular
    const extRuntime = new EhentaiSourceRuntime({
      fetchImpl: async (input) => {
        expect(String(input)).toBe('https://e-hentai.org/popular');
        return htmlResponse(EH_EXTENDED_HTML);
      },
    });
    const rec1 = createRefreshContext(stateDir);
    const res1 = await extRuntime.refresh(
      { mode: 'baseline', kind: 'popular', account_ref: null, params: {}, checkpoint: null },
      rec1.ctx,
    );
    expect(res1).toEqual({ type: 'done', coverage: 'window', checkpoint: null });
    expect(rec1.pages[0]?.items).toHaveLength(1);
    expect(rec1.pages[0]?.items[0]?.id).toBe('ehentai:g:2900201');
    expect(rec1.pages[0]?.items[0]?.refs[0]?.title).toBe('Extended Layout Fictional CG');
    expect(rec1.pages[0]?.items[0]?.refs[0]?.metadata?.tags).toEqual([
      'artist:fictional_one',
    ]);
    expect(JSON.stringify(rec1.pages)).not.toContain('deadbeef01');

    // Thumbnail via /popular
    const thumbRuntime = new EhentaiSourceRuntime({
      fetchImpl: async () => htmlResponse(EH_THUMBNAIL_HTML),
    });
    const rec2 = createRefreshContext(stateDir);
    const res2 = await thumbRuntime.refresh(
      { mode: 'baseline', kind: 'popular', account_ref: null, params: {}, checkpoint: null },
      rec2.ctx,
    );
    expect(res2.type).toBe('done');
    expect(rec2.pages[0]?.items[0]?.id).toBe('ehentai:g:2900202');
    expect(rec2.pages[0]?.items[0]?.refs[0]?.title).toBe('Thumbnail Layout Fictional Book');
    expect(JSON.stringify(rec2.pages)).not.toContain('cafe123456');

    // Minimal via /?f_search=...&page=0
    const minRuntime = new EhentaiSourceRuntime({
      fetchImpl: async (input) => {
        const u = new URL(String(input));
        expect(u.hostname).toBe('e-hentai.org');
        expect(u.searchParams.get('f_search')).toBe('harbor');
        expect(u.searchParams.get('page')).toBe('0');
        return htmlResponse(EH_MINIMAL_HTML);
      },
    });
    const rec3 = createRefreshContext(stateDir);
    const res3 = await minRuntime.refresh(
      {
        mode: 'incremental',
        kind: 'search',
        account_ref: null,
        params: { keyword: 'harbor', limit_pages: 3 },
        checkpoint: null,
      },
      rec3.ctx,
    );
    expect(res3).toEqual({ type: 'done', coverage: 'end', checkpoint: null });
    expect(rec3.pages[0]?.items[0]?.id).toBe('ehentai:g:2900203');
    expect(rec3.pages[0]?.items[0]?.refs[0]?.metadata?.pages).toBe(36);
  });

  it('distinguishes valid empty list vs structure change vs empty skeleton vs HTTP 404', async () => {
    const stateDir = makePrivateTempDir();

    // 1. Valid empty list ("No hits found" inside valid shell)
    const emptyRuntime = new EhentaiSourceRuntime({
      fetchImpl: async () => htmlResponse(EH_VALID_EMPTY_HTML),
    });
    const recEmpty = createRefreshContext(stateDir);
    const resEmpty = await emptyRuntime.refresh(
      {
        mode: 'incremental',
        kind: 'search',
        account_ref: null,
        params: { keyword: 'nonexistent_fictional_tag', limit_pages: 2 },
        checkpoint: null,
      },
      recEmpty.ctx,
    );
    expect(resEmpty).toEqual({ type: 'done', coverage: 'end', checkpoint: null });
    expect(recEmpty.pages).toEqual([
      { type: 'page', number: 1, scanned: 0, items: [] },
    ]);

    // 2. Structure change (200 HTML without gallery container or empty hint -> parse_failed)
    const changedRuntime = new EhentaiSourceRuntime({
      fetchImpl: async () =>
        htmlResponse('<html><body><div class="new-v2-layout">Hello</div></body></html>'),
    });
    const recChanged = createRefreshContext(stateDir);
    const resChanged = await changedRuntime.refresh(
      { mode: 'baseline', kind: 'popular', account_ref: null, params: {}, checkpoint: null },
      recChanged.ctx,
    );
    expect(resChanged.type).toBe('error');
    if (resChanged.type === 'error') {
      expect(resChanged.code).toBe('parse_failed');
    }
    expect(recChanged.pages).toHaveLength(0);

    // 3. Empty skeleton table.itg WITHOUT empty message -> parse_failed
    const skeletonRuntime = new EhentaiSourceRuntime({
      fetchImpl: async () =>
        htmlResponse('<html><body><table class="itg"><tr><th>Title</th></tr></table></body></html>'),
    });
    const recSkeleton = createRefreshContext(stateDir);
    const resSkeleton = await skeletonRuntime.refresh(
      { mode: 'baseline', kind: 'popular', account_ref: null, params: {}, checkpoint: null },
      recSkeleton.ctx,
    );
    expect(resSkeleton.type).toBe('error');
    if (resSkeleton.type === 'error') {
      expect(resSkeleton.code).toBe('parse_failed');
    }

    // 4. HTTP 404 -> invalid_query (never empty list)
    const notFoundRuntime = new EhentaiSourceRuntime({
      fetchImpl: async () => htmlResponse('Not Found', 404),
    });
    const rec404 = createRefreshContext(stateDir);
    const res404 = await notFoundRuntime.refresh(
      { mode: 'baseline', kind: 'popular', account_ref: null, params: {}, checkpoint: null },
      rec404.ctx,
    );
    expect(res404.type).toBe('error');
    if (res404.type === 'error') {
      expect(res404.code).toBe('invalid_query');
    }
  });

  it('reports IP ban, 429, 403 as limited and retains page 1 on partial page 2 failure', async () => {
    const stateDir = makePrivateTempDir();

    // IP temporary ban page (HTTP 200 text) -> limited + parsed retry_after_s
    const banRuntime = new EhentaiSourceRuntime({
      fetchImpl: async () =>
        new Response(
          'Your IP address has been temporarily banned for excessive pageloads. The ban expires in 1 hours and 30 minutes.',
          { status: 200, headers: { 'content-type': 'text/plain' } },
        ),
    });
    const recBan = createRefreshContext(stateDir);
    const resBan = await banRuntime.refresh(
      { mode: 'baseline', kind: 'popular', account_ref: null, params: {}, checkpoint: null },
      recBan.ctx,
    );
    expect(resBan.type).toBe('error');
    if (resBan.type === 'error') {
      expect(resBan.code).toBe('limited');
      expect(resBan.retry_after_s).toBe(5400);
    }

    // HTTP 403 -> limited
    const forbiddenRuntime = new EhentaiSourceRuntime({
      fetchImpl: async () => htmlResponse('Forbidden', 403),
    });
    const res403 = await forbiddenRuntime.refresh(
      { mode: 'baseline', kind: 'popular', account_ref: null, params: {}, checkpoint: null },
      createRefreshContext(stateDir).ctx,
    );
    expect(res403.type).toBe('error');
    if (res403.type === 'error') {
      expect(res403.code).toBe('limited');
    }

    // Partial page failure: Page 1 succeeds & emitted, Page 2 hits 429 -> error returned (no done)
    const partialRuntime = new EhentaiSourceRuntime({
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes('p=0')) {
          return htmlResponse(EH_TOPLIST_PAGE1);
        }
        return htmlResponse('Too Many Requests', 429, { 'retry-after': '120' });
      },
    });
    const recPartial = createRefreshContext(stateDir);
    const resPartial = await partialRuntime.refresh(
      {
        mode: 'baseline',
        kind: 'toplist',
        account_ref: null,
        params: { tl: '15', limit_pages: 2 },
        checkpoint: null,
      },
      recPartial.ctx,
    );
    expect(recPartial.pages).toHaveLength(1);
    expect(recPartial.pages[0]?.scanned).toBe(2);
    expect(resPartial.type).toBe('error');
    if (resPartial.type === 'error') {
      expect(resPartial.code).toBe('limited');
      expect(resPartial.retry_after_s).toBe(120);
    }
  });

  it('blocks off-whitelist baseUrlOverride / redirects and works against loopback server in test mode', async () => {
    const stateDir = makePrivateTempDir();
    let fetchCalled = false;

    const evilBaseRuntime = new EhentaiSourceRuntime({
      baseUrlOverride: 'https://evil.example.com',
      fetchImpl: async () => {
        fetchCalled = true;
        return htmlResponse(EH_TOPLIST_PAGE1);
      },
    });
    const resEvil = await evilBaseRuntime.refresh(
      { mode: 'baseline', kind: 'popular', account_ref: null, params: {}, checkpoint: null },
      createRefreshContext(stateDir).ctx,
    );
    expect(fetchCalled).toBe(false);
    expect(resEvil.type).toBe('error');
    if (resEvil.type === 'error') {
      expect(resEvil.code).toBe('invalid_query');
    }

    // Loopback server test
    const { baseUrl } = await startLoopbackServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      if (req.url?.startsWith('/toplist.php?tl=13&p=0')) {
        res.end(`<html><body><div class="ido">
          <table class="itg"><tr><td class="glrank">#1</td><td class="gl3c glname"><a href="/g/2900999/11aa22bb33/"><div class="glink">Loopback Fictional Gallery</div></a></td></tr></table>
        </div></body></html>`);
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });

    const loopbackRuntime = new EhentaiSourceRuntime({
      allowLoopbackForTests: true,
      baseUrlOverride: baseUrl,
    });
    const recLoop = createRefreshContext(stateDir);
    const resLoop = await loopbackRuntime.refresh(
      {
        mode: 'baseline',
        kind: 'toplist',
        account_ref: null,
        params: { tl: '13', limit_pages: 1 },
        checkpoint: null,
      },
      recLoop.ctx,
    );
    expect(resLoop).toEqual({ type: 'done', coverage: 'window', checkpoint: null });
    expect(recLoop.pages[0]?.items[0]?.id).toBe('ehentai:g:2900999');
    expect(recLoop.pages[0]?.items[0]?.refs[0]?.key).toEqual({
      namespace: 'ehentai.gallery',
      value: '2900999',
    });
    expect(JSON.stringify(recLoop.pages)).not.toContain('11aa22bb33');
  });

  it('extracts explicit toplist rank cells reliably and NEVER fabricates rank from row index or non-toplist pages', async () => {
    const stateDir = makePrivateTempDir();

    // 1. Realistic toplist.php?tl=15 table.itg.gltc with NO rank column/class in DOM
    //    (4 standard gallery columns only) -> rank must stay undefined, never fabricated as 1, 2
    const noRankToplistHtml = `<!doctype html>
    <html>
    <body>
    <div class="ido">
      <table class="itg gltc">
        <tr><th></th><th>Published</th><th>Title</th><th>Uploader</th></tr>
        <tr>
          <td class="gl1c glcat"><div class="cn">Doujinshi</div></td>
          <td class="gl2c"><div id="posted_2900401">2026-12-12 08:00</div></td>
          <td class="gl3c glname"><a href="https://e-hentai.org/g/2900401/1111222233/"><div class="glink">[Fictional #1] No-Rank-Column Gallery A</div></a></td>
          <td class="gl4c glhide"><div><a href="https://e-hentai.org/uploader/up_a">up_a</a></div><div>30 pages</div></td>
        </tr>
        <tr>
          <td class="gl1c glcat"><div class="cn">Manga</div></td>
          <td class="gl2c"><div id="posted_2900402">2026-12-12 07:00</div></td>
          <td class="gl3c glname"><a href="https://e-hentai.org/g/2900402/4444555566/"><div class="glink">No-Rank-Column Gallery B</div></a></td>
          <td class="gl4c glhide"><div><a href="https://e-hentai.org/uploader/up_b">up_b</a></div><div>18 pages</div></td>
        </tr>
      </table>
    </div>
    </body>
    </html>`;

    const noRankRuntime = new EhentaiSourceRuntime({
      fetchImpl: async () => htmlResponse(noRankToplistHtml),
    });
    const recNoRank = createRefreshContext(stateDir);
    const resNoRank = await noRankRuntime.refresh(
      {
        mode: 'baseline',
        kind: 'toplist',
        account_ref: null,
        params: { tl: '15', limit_pages: 1 },
        checkpoint: null,
      },
      recNoRank.ctx,
    );
    expect(resNoRank).toEqual({ type: 'done', coverage: 'window', checkpoint: null });
    expect(recNoRank.pages[0]?.items).toHaveLength(2);
    expect(recNoRank.pages[0]?.items[0]?.refs[0]?.metadata?.rank).toBeUndefined();
    expect(recNoRank.pages[0]?.items[1]?.refs[0]?.metadata?.rank).toBeUndefined();

    // 2. Explicit toplist rank cells (leading #N / N / N. / Rank #N / data-rank) vs unreliable rows
    const explicitRankToplistHtml = `<!doctype html>
    <html>
    <body>
    <div class="ido">
      <table class="itg">
        <tr><td>#1</td><td class="gl3c glname"><a href="https://e-hentai.org/g/2900501/aa11bb22cc/"><div class="glink">Explicit Hash Rank</div></a></td></tr>
        <tr><td>50</td><td class="gl3c glname"><a href="https://e-hentai.org/g/2900502/dd33ee44ff/"><div class="glink">Explicit Numeric Rank</div></a></td></tr>
        <tr><td>2.</td><td class="gl3c glname"><a href="https://e-hentai.org/g/2900503/1122aabbcc/"><div class="glink">Explicit Dotted Rank</div></a></td></tr>
        <tr><td>Rank #12</td><td class="gl3c glname"><a href="https://e-hentai.org/g/2900504/2233bbccdd/"><div class="glink">Explicit Labelled Rank</div></a></td></tr>
        <tr data-rank="7"><td class="gl1c glcat"><div class="cn">Manga</div></td><td class="gl3c glname"><a href="https://e-hentai.org/g/2900505/3344ccddee/"><div class="glink">Data Attr Rank</div></a></td></tr>
        <tr><td>-</td><td class="gl3c glname"><a href="https://e-hentai.org/g/2900506/4455ddeeff/"><div class="glink">Dash Placeholder Row</div></a></td><td>99</td></tr>
        <tr><td>9999999</td><td class="gl3c glname"><a href="https://e-hentai.org/g/2900507/5566eeff00/"><div class="glink">Out-of-Range Number Row</div></a></td></tr>
      </table>
    </div>
    </body>
    </html>`;

    const explicitRuntime = new EhentaiSourceRuntime({
      fetchImpl: async () => htmlResponse(explicitRankToplistHtml),
    });
    const recExplicit = createRefreshContext(stateDir);
    const resExplicit = await explicitRuntime.refresh(
      {
        mode: 'baseline',
        kind: 'toplist',
        account_ref: null,
        params: { tl: '15', limit_pages: 1 },
        checkpoint: null,
      },
      recExplicit.ctx,
    );
    expect(resExplicit.type).toBe('done');
    const explicitRanks = recExplicit.pages[0]?.items.map(
      (item) => item.refs[0]?.metadata?.rank,
    );
    expect(explicitRanks).toEqual([1, 50, 2, 12, 7, undefined, undefined]);

    // 3. Header-identified non-first Rank column (<th>Rank</th>)
    const headerRankToplistHtml = `<!doctype html>
    <html>
    <body>
    <div class="ido">
      <table class="itg">
        <thead><tr><th>Cat</th><th>Rank</th><th>Title</th></tr></thead>
        <tbody>
          <tr>
            <td class="gl1c glcat"><div class="cn">Doujinshi</div></td>
            <td>23</td>
            <td class="gl3c glname"><a href="https://e-hentai.org/g/2900510/aabb112233/"><div class="glink">Header Guided Rank Gallery</div></a></td>
          </tr>
        </tbody>
      </table>
    </div>
    </body>
    </html>`;

    const headerRankRuntime = new EhentaiSourceRuntime({
      fetchImpl: async () => htmlResponse(headerRankToplistHtml),
    });
    const recHeaderRank = createRefreshContext(stateDir);
    await headerRankRuntime.refresh(
      {
        mode: 'baseline',
        kind: 'toplist',
        account_ref: null,
        params: { tl: '15', limit_pages: 1 },
        checkpoint: null,
      },
      recHeaderRank.ctx,
    );
    expect(recHeaderRank.pages[0]?.items[0]?.refs[0]?.metadata?.rank).toBe(23);

    // 4. Non-toplist queries (popular & search) MUST NEVER emit metadata.rank even if HTML contains rank cells
    const nonToplistRuntime = new EhentaiSourceRuntime({
      fetchImpl: async () => htmlResponse(EH_TOPLIST_PAGE1),
    });
    const recPop = createRefreshContext(stateDir);
    await nonToplistRuntime.refresh(
      { mode: 'baseline', kind: 'popular', account_ref: null, params: {}, checkpoint: null },
      recPop.ctx,
    );
    expect(recPop.pages[0]?.items.every((item) => item.refs[0]?.metadata?.rank === undefined)).toBe(
      true,
    );

    const recSearch = createRefreshContext(stateDir);
    await nonToplistRuntime.refresh(
      {
        mode: 'incremental',
        kind: 'search',
        account_ref: null,
        params: { keyword: 'harbor', limit_pages: 1 },
        checkpoint: null,
      },
      recSearch.ctx,
    );
    expect(
      recSearch.pages[0]?.items.every((item) => item.refs[0]?.metadata?.rank === undefined),
    ).toBe(true);
  });
});

// -----------------------------------------------------------------------------
// 3. ExHentai (Account-Gated Back Site, Strictly Isolated from E-Hentai)
// -----------------------------------------------------------------------------

describe('ExhentaiSourceRuntime', () => {
  const FAKE_MEMBER_ID = '9876543';
  const FAKE_PASS_HASH = '0123456789abcdef0123456789abcdef';
  const FAKE_IGNEOUS = 'f1c710na19';

  async function authorizeExAccount(
    runtime: ExhentaiSourceRuntime,
    stateDir: string,
    accountRef = 'ex-demo-acct',
  ) {
    const { ctx, accountStatuses } = createBaseContext(stateDir);
    const step1 = AuthStepSchema.parse(
      await runtime.authStart({ session_id: 'sess-1', account_ref: accountRef }, ctx),
    );
    expect(step1.status).toBe('pending_input');
    expect(step1.step_id).toBe('ipb_member_id');

    const step2 = AuthStepSchema.parse(
      await runtime.authSubmit(
        { session_id: 'sess-1', account_ref: accountRef, input: FAKE_MEMBER_ID },
        ctx,
      ),
    );
    expect(step2.status).toBe('pending_input');
    expect(step2.step_id).toBe('ipb_pass_hash');
    expect(step2.input_type).toBe('password');

    const step3 = AuthStepSchema.parse(
      await runtime.authSubmit(
        { session_id: 'sess-1', account_ref: accountRef, input: FAKE_PASS_HASH },
        ctx,
      ),
    );
    expect(step3.status).toBe('pending_input');
    expect(step3.step_id).toBe('igneous');
    expect(step3.input_type).toBe('password');

    const step4 = AuthStepSchema.parse(
      await runtime.authSubmit(
        { session_id: 'sess-1', account_ref: accountRef, input: FAKE_IGNEOUS },
        ctx,
      ),
    );
    return { step1, step2, step3, step4, accountStatuses };
  }

  it('requires local credentials before refresh and runs 3-step protected local auth (0o600, never echoes secrets)', async () => {
    const stateDir = makePrivateTempDir();
    const seenRequests: Array<{ url: string; cookie: string | null }> = [];

    const runtime = new ExhentaiSourceRuntime({
      fetchImpl: async (input, init) => {
        const headers = new Headers(init?.headers);
        seenRequests.push({
          url: String(input),
          cookie: headers.get('cookie'),
        });
        return htmlResponse(EX_HOME_PAGE1);
      },
    });

    // 1. Refresh without local credentials -> auth_required + reportAccountStatus
    const unauthRec = createRefreshContext(stateDir);
    const unauthRes = await runtime.refresh(
      {
        mode: 'baseline',
        kind: 'popular',
        account_ref: 'ex-demo-acct',
        params: {},
        checkpoint: null,
      },
      unauthRec.ctx,
    );
    expect(unauthRes.type).toBe('error');
    if (unauthRes.type === 'error') {
      expect(unauthRes.code).toBe('auth_required');
      expect(unauthRes.scope).toBe('account');
    }
    expect(unauthRec.accountStatuses).toEqual([
      expect.objectContaining({
        accountRef: 'ex-demo-acct',
        status: 'auth_required',
      }),
    ]);
    expect(seenRequests).toHaveLength(0);

    // 2. Step-by-step validation rejects bad inputs without echoing them
    const { ctx: authCtx } = createBaseContext(stateDir);
    await runtime.authStart({ session_id: 'sess-bad', account_ref: 'ex-demo-acct' }, authCtx);
    const badMember = await runtime.authSubmit(
      { session_id: 'sess-bad', account_ref: 'ex-demo-acct', input: 'not_a_number;secret=1' },
      authCtx,
    );
    expect(badMember.status).toBe('pending_input');
    expect(badMember.error).toBeDefined();
    expect(JSON.stringify(badMember)).not.toContain('not_a_number');

    await runtime.authSubmit(
      { session_id: 'sess-bad', account_ref: 'ex-demo-acct', input: FAKE_MEMBER_ID },
      authCtx,
    );
    const badHash = await runtime.authSubmit(
      { session_id: 'sess-bad', account_ref: 'ex-demo-acct', input: 'short_bad' },
      authCtx,
    );
    expect(badHash.status).toBe('pending_input');
    expect(badHash.input_type).toBe('password');
    expect(JSON.stringify(badHash)).not.toContain('short_bad');

    await runtime.authSubmit(
      { session_id: 'sess-bad', account_ref: 'ex-demo-acct', input: FAKE_PASS_HASH },
      authCtx,
    );
    const mysteryIgneous = await runtime.authSubmit(
      { session_id: 'sess-bad', account_ref: 'ex-demo-acct', input: 'mystery' },
      authCtx,
    );
    expect(mysteryIgneous.status).toBe('pending_input');
    expect(mysteryIgneous.error).toBeDefined();

    const cancelled = await runtime.authCancel(
      { session_id: 'sess-bad', account_ref: 'ex-demo-acct' },
      authCtx,
    );
    expect(cancelled.status).toBe('cancelled');

    // 3. Complete valid 3-step auth -> live read-only GET https://exhentai.org/ -> saves 0o600 JSON
    const { step1, step2, step3, step4, accountStatuses } = await authorizeExAccount(
      runtime,
      stateDir,
    );
    expect(step4.status).toBe('ready');
    expect(accountStatuses).toEqual([{ accountRef: 'ex-demo-acct', status: 'ready', reason: undefined }]);
    expect(seenRequests).toHaveLength(1);
    expect(seenRequests[0]?.url).toBe('https://exhentai.org/');
    expect(seenRequests[0]?.cookie).toBe(
      `ipb_member_id=${FAKE_MEMBER_ID}; ipb_pass_hash=${FAKE_PASS_HASH}; igneous=${FAKE_IGNEOUS}`,
    );

    // Zero secrets echoed in ANY AuthStep payload
    const allStepsJson = JSON.stringify([step1, step2, step3, step4]);
    expect(allStepsJson).not.toContain(FAKE_MEMBER_ID);
    expect(allStepsJson).not.toContain(FAKE_PASS_HASH);
    expect(allStepsJson).not.toContain(FAKE_IGNEOUS);

    // Verify 0o600 file permissions & 0o700 directory permissions
    const store = new LocalCredentialStore(stateDir);
    const credPath = store.getCredentialPath('exhentai', 'ex-demo-acct');
    expect(fs.statSync(credPath).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(credPath)).mode & 0o777).toBe(0o700);
  });

  it('rejects Sad Panda during auth without saving invalid creds, and preserves valid creds on 403/network errors', async () => {
    const stateDir = makePrivateTempDir();
    const store = new LocalCredentialStore(stateDir);

    // 1. Sad Panda (image/gif) during auth -> auth_required, NOT saved
    const sadRuntime = new ExhentaiSourceRuntime({
      fetchImpl: async () =>
        new Response(new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]), {
          status: 200,
          headers: { 'content-type': 'image/gif' },
        }),
    });
    const sadAuth = await authorizeExAccount(sadRuntime, stateDir, 'sad-acct');
    expect(sadAuth.step4.status).toBe('auth_required');
    expect(store.exists('exhentai', 'sad-acct')).toBe(false);
    expect(sadAuth.accountStatuses).toEqual([
      expect.objectContaining({ accountRef: 'sad-acct', status: 'auth_required' }),
    ]);

    // 2. Establish valid credentials first, then test 403 & network error during re-auth
    const okRuntime = new ExhentaiSourceRuntime({
      fetchImpl: async () => htmlResponse(EX_HOME_PAGE1),
    });
    const okAuth = await authorizeExAccount(okRuntime, stateDir, 'keep-acct');
    expect(okAuth.step4.status).toBe('ready');
    const savedBefore = fs.readFileSync(
      store.getCredentialPath('exhentai', 'keep-acct'),
      'utf8',
    );

    // 403 during re-auth -> failed (not auth_required), existing valid credentials preserved
    const forbiddenRuntime = new ExhentaiSourceRuntime({
      fetchImpl: async () => htmlResponse('Forbidden', 403),
    });
    const res403 = await authorizeExAccount(forbiddenRuntime, stateDir, 'keep-acct');
    expect(res403.step4.status).toBe('failed');
    expect(res403.accountStatuses).toHaveLength(0);
    expect(
      fs.readFileSync(store.getCredentialPath('exhentai', 'keep-acct'), 'utf8'),
    ).toBe(savedBefore);

    // Network error during re-auth -> failed, existing valid credentials preserved, secrets scrubbed
    const netErrRuntime = new ExhentaiSourceRuntime({
      fetchImpl: async () => {
        throw new Error(`ECONNRESET cookie=${FAKE_PASS_HASH} igneous=${FAKE_IGNEOUS}`);
      },
    });
    const resNet = await authorizeExAccount(netErrRuntime, stateDir, 'keep-acct');
    expect(resNet.step4.status).toBe('failed');
    expect(resNet.accountStatuses).toHaveLength(0);
    expect(resNet.step4.error).not.toContain(FAKE_PASS_HASH);
    expect(resNet.step4.error).not.toContain(FAKE_IGNEOUS);
    expect(
      fs.readFileSync(store.getCredentialPath('exhentai', 'keep-acct'), 'utf8'),
    ).toBe(savedBefore);
  });

  it('supports search (next= cursor pagination), popular, watched, and favorites with strict error semantics', async () => {
    const stateDir = makePrivateTempDir();
    const seenUrls: string[] = [];

    const runtime = new ExhentaiSourceRuntime({
      fetchImpl: async (input) => {
        const url = String(input);
        seenUrls.push(url);
        if (url === 'https://exhentai.org/') {
          return htmlResponse(EX_HOME_PAGE1);
        }
        if (url === 'https://exhentai.org/?f_search=language%3Achinese') {
          return htmlResponse(EX_HOME_PAGE1);
        }
        if (url === 'https://exhentai.org/?f_search=language%3Achinese&next=2900101') {
          return htmlResponse(EX_HOME_PAGE2);
        }
        if (url === 'https://exhentai.org/popular') {
          return htmlResponse(EX_HOME_PAGE2);
        }
        if (url === 'https://exhentai.org/watched') {
          return htmlResponse(
            '<html><body><div class="ido"><p class="ip">No watched galleries</p></div></body></html>',
          );
        }
        if (url === 'https://exhentai.org/favorites.php?favcat=3') {
          return htmlResponse(EX_FAVORITES_HTML);
        }
        return htmlResponse('Not Found', 404);
      },
    });

    await authorizeExAccount(runtime, stateDir);

    // Search with next= cursor pagination across 2 pages
    const recSearch = createRefreshContext(stateDir);
    const resSearch = await runtime.refresh(
      {
        mode: 'baseline',
        kind: 'search',
        account_ref: 'ex-demo-acct',
        params: { keyword: 'language:chinese', limit_pages: 2 },
        checkpoint: null,
      },
      recSearch.ctx,
    );
    expect(resSearch).toEqual({ type: 'done', coverage: 'end', checkpoint: null });
    expect(recSearch.pages).toHaveLength(2);
    expect(recSearch.pages[0]?.items[0]?.id).toBe('exhentai:g:2900101');
    expect(recSearch.pages[0]?.items[0]?.refs[0]?.key).toEqual({
      namespace: 'ehentai.gallery',
      value: '2900101',
    });
    expect(recSearch.pages[1]?.items[0]?.id).toBe('exhentai:g:2900090');
    expect(JSON.stringify(recSearch.pages)).not.toContain('7777888899');
    expect(JSON.stringify(recSearch.pages)).not.toContain('abcdef1234');

    // Popular
    const recPopular = createRefreshContext(stateDir);
    const resPopular = await runtime.refresh(
      {
        mode: 'baseline',
        kind: 'popular',
        account_ref: 'ex-demo-acct',
        params: {},
        checkpoint: null,
      },
      recPopular.ctx,
    );
    expect(resPopular).toEqual({ type: 'done', coverage: 'window', checkpoint: null });
    expect(recPopular.pages[0]?.items[0]?.id).toBe('exhentai:g:2900090');

    // Watched (valid empty)
    const recWatched = createRefreshContext(stateDir);
    const resWatched = await runtime.refresh(
      {
        mode: 'incremental',
        kind: 'watched',
        account_ref: 'ex-demo-acct',
        params: { limit_pages: 2 },
        checkpoint: null,
      },
      recWatched.ctx,
    );
    expect(resWatched).toEqual({ type: 'done', coverage: 'end', checkpoint: null });
    expect(recWatched.pages).toEqual([
      { type: 'page', number: 1, scanned: 0, items: [] },
    ]);

    // Favorites (read-only favcat=3)
    const recFav = createRefreshContext(stateDir);
    const resFav = await runtime.refresh(
      {
        mode: 'baseline',
        kind: 'favorites',
        account_ref: 'ex-demo-acct',
        params: { favcat: '3', limit_pages: 2 },
        checkpoint: null,
      },
      recFav.ctx,
    );
    expect(resFav).toEqual({ type: 'done', coverage: 'end', checkpoint: null });
    expect(recFav.pages[0]?.items[0]?.id).toBe('exhentai:g:2900333');
    expect(seenUrls.every((u) => new URL(u).hostname === 'exhentai.org')).toBe(true);
  });

  it('enforces exact ExHentai error semantics: Sad Panda -> auth_required, HTTP 403 -> limited, blank 200 -> parse_failed', async () => {
    const stateDir = makePrivateTempDir();
    // Authorize once using valid response
    const setupRuntime = new ExhentaiSourceRuntime({
      fetchImpl: async () => htmlResponse(EX_HOME_PAGE1),
    });
    await authorizeExAccount(setupRuntime, stateDir);

    // 1. Sad Panda (image/gif) -> auth_required + reportAccountStatus('auth_required')
    const sadRuntime = new ExhentaiSourceRuntime({
      fetchImpl: async () =>
        new Response(new Uint8Array([0x47, 0x49, 0x46]), {
          status: 200,
          headers: { 'content-type': 'image/gif' },
        }),
    });
    const recSad = createRefreshContext(stateDir);
    const resSad = await sadRuntime.refresh(
      {
        mode: 'incremental',
        kind: 'popular',
        account_ref: 'ex-demo-acct',
        params: {},
        checkpoint: null,
      },
      recSad.ctx,
    );
    expect(resSad.type).toBe('error');
    if (resSad.type === 'error') {
      expect(resSad.code).toBe('auth_required');
      expect(resSad.scope).toBe('account');
    }
    expect(recSad.accountStatuses).toEqual([
      expect.objectContaining({ accountRef: 'ex-demo-acct', status: 'auth_required' }),
    ]);

    // 2. Ordinary HTTP 403 -> limited (NEVER auth_required, NEVER reportAccountStatus('auth_required'))
    const runtime403 = new ExhentaiSourceRuntime({
      fetchImpl: async () => htmlResponse('Access Forbidden', 403),
    });
    const rec403 = createRefreshContext(stateDir);
    const res403 = await runtime403.refresh(
      {
        mode: 'incremental',
        kind: 'popular',
        account_ref: 'ex-demo-acct',
        params: {},
        checkpoint: null,
      },
      rec403.ctx,
    );
    expect(res403.type).toBe('error');
    if (res403.type === 'error') {
      expect(res403.code).toBe('limited');
    }
    expect(rec403.accountStatuses).toHaveLength(0);

    // 3. Blank 200 body -> parse_failed (NEVER auth_required, NEVER reportAccountStatus('auth_required'))
    const blankRuntime = new ExhentaiSourceRuntime({
      fetchImpl: async () => htmlResponse('   \n\t  ', 200),
    });
    const recBlank = createRefreshContext(stateDir);
    const resBlank = await blankRuntime.refresh(
      {
        mode: 'incremental',
        kind: 'popular',
        account_ref: 'ex-demo-acct',
        params: {},
        checkpoint: null,
      },
      recBlank.ctx,
    );
    expect(resBlank.type).toBe('error');
    if (resBlank.type === 'error') {
      expect(resBlank.code).toBe('parse_failed');
    }
    expect(recBlank.accountStatuses).toHaveLength(0);

    // 4. Partial page failure: Page 1 succeeds, Page 2 gets Sad Panda -> Page 1 retained, returns auth_required
    const partialSadRuntime = new ExhentaiSourceRuntime({
      fetchImpl: async (input) => {
        const url = String(input);
        if (!url.includes('next=')) {
          return htmlResponse(EX_HOME_PAGE1);
        }
        return new Response(new Uint8Array([0x47, 0x49, 0x46]), {
          status: 200,
          headers: { 'content-type': 'image/gif' },
        });
      },
    });
    const recPartial = createRefreshContext(stateDir);
    const resPartial = await partialSadRuntime.refresh(
      {
        mode: 'incremental',
        kind: 'search',
        account_ref: 'ex-demo-acct',
        params: { keyword: 'language:chinese', limit_pages: 2 },
        checkpoint: null,
      },
      recPartial.ctx,
    );
    expect(recPartial.pages).toHaveLength(1);
    expect(resPartial.type).toBe('error');
    if (resPartial.type === 'error') {
      expect(resPartial.code).toBe('auth_required');
      expect(resPartial.scope).toBe('account');
    }
  });

  it('NEVER falls back to e-hentai.org (rejects toplist, e-hentai baseUrl, and redirects to e-hentai.org)', async () => {
    const stateDir = makePrivateTempDir();
    const setupRuntime = new ExhentaiSourceRuntime({
      fetchImpl: async () => htmlResponse(EX_HOME_PAGE1),
    });
    await authorizeExAccount(setupRuntime, stateDir);

    // 1. toplist query is rejected
    const resToplist = await setupRuntime.refresh(
      {
        mode: 'baseline',
        kind: 'toplist',
        account_ref: 'ex-demo-acct',
        params: { tl: '15' },
        checkpoint: null,
      },
      createRefreshContext(stateDir).ctx,
    );
    expect(resToplist.type).toBe('error');
    if (resToplist.type === 'error') {
      expect(resToplist.code).toBe('invalid_query');
    }

    // 2. baseUrlOverride pointing to e-hentai.org is blocked before any fetch
    let ehFetched = false;
    const ehOverrideRuntime = new ExhentaiSourceRuntime({
      baseUrlOverride: 'https://e-hentai.org',
      fetchImpl: async () => {
        ehFetched = true;
        return htmlResponse(EH_TOPLIST_PAGE1);
      },
    });
    const resOverride = await ehOverrideRuntime.refresh(
      {
        mode: 'baseline',
        kind: 'popular',
        account_ref: 'ex-demo-acct',
        params: {},
        checkpoint: null,
      },
      createRefreshContext(stateDir).ctx,
    );
    expect(ehFetched).toBe(false);
    expect(resOverride.type).toBe('error');
    if (resOverride.type === 'error') {
      expect(resOverride.code).toBe('invalid_query');
    }

    // 3. Redirect from exhentai.org -> e-hentai.org is blocked and NEVER sends cookie to e-hentai.org
    const contactedHosts: string[] = [];
    const redirectRuntime = new ExhentaiSourceRuntime({
      fetchImpl: async (input) => {
        const u = new URL(String(input));
        contactedHosts.push(u.hostname);
        return redirectResponse('https://e-hentai.org/popular', 302);
      },
    });
    const resRedirect = await redirectRuntime.refresh(
      {
        mode: 'baseline',
        kind: 'popular',
        account_ref: 'ex-demo-acct',
        params: {},
        checkpoint: null,
      },
      createRefreshContext(stateDir).ctx,
    );
    expect(contactedHosts).toEqual(['exhentai.org']);
    expect(resRedirect.type).toBe('error');
    if (resRedirect.type === 'error') {
      expect(resRedirect.code).toBe('limited');
    }

    // 4. Pagination next link pointing to e-hentai.org is blocked
    const badNextHtml = EX_HOME_PAGE1.replace(
      'https://exhentai.org/?f_search=language%3Achinese&amp;next=2900101',
      'https://e-hentai.org/?next=2900101',
    );
    const nextHosts: string[] = [];
    const badNextRuntime = new ExhentaiSourceRuntime({
      fetchImpl: async (input) => {
        nextHosts.push(new URL(String(input)).hostname);
        return htmlResponse(badNextHtml);
      },
    });
    const recBadNext = createRefreshContext(stateDir);
    const resBadNext = await badNextRuntime.refresh(
      {
        mode: 'baseline',
        kind: 'search',
        account_ref: 'ex-demo-acct',
        params: { keyword: 'language:chinese', limit_pages: 2 },
        checkpoint: null,
      },
      recBadNext.ctx,
    );
    expect(nextHosts).toEqual(['exhentai.org']);
    expect(recBadNext.pages).toHaveLength(1);
    expect(resBadNext.type).toBe('error');
    if (resBadNext.type === 'error') {
      expect(resBadNext.code).toBe('invalid_query');
    }
  });

  it('classifies cross-host forums.e-hentai.org/remoteapi.php 302 as auth_required without following or leaking cookies', async () => {
    const stateDir = makePrivateTempDir();
    const store = new LocalCredentialStore(stateDir);
    const contactedHosts: string[] = [];

    const forumBounceRuntime = new ExhentaiSourceRuntime({
      fetchImpl: async (input) => {
        contactedHosts.push(new URL(String(input)).hostname);
        return redirectResponse(
          'https://forums.e-hentai.org/remoteapi.php?ex=abc123',
          302,
        );
      },
    });

    // 1. First-time auth hitting 302 -> forums.e-hentai.org/remoteapi.php -> auth_required, never followed, not saved
    const authRes = await authorizeExAccount(
      forumBounceRuntime,
      stateDir,
      'forum-bounce-acct',
    );
    expect(contactedHosts).toEqual(['exhentai.org']);
    expect(authRes.step4.status).toBe('auth_required');
    expect(authRes.step4.error).toContain('forums.e-hentai.org');
    expect(JSON.stringify(authRes.step4)).not.toContain(FAKE_PASS_HASH);
    expect(JSON.stringify(authRes.step4)).not.toContain(FAKE_IGNEOUS);
    expect(store.exists('exhentai', 'forum-bounce-acct')).toBe(false);
    expect(authRes.accountStatuses).toEqual([
      expect.objectContaining({
        accountRef: 'forum-bounce-acct',
        status: 'auth_required',
      }),
    ]);

    // 2. Refresh on an already-authorized account hitting 302 -> forums.e-hentai.org/remoteapi.php -> auth_required
    const setupRuntime = new ExhentaiSourceRuntime({
      fetchImpl: async () => htmlResponse(EX_HOME_PAGE1),
    });
    await authorizeExAccount(setupRuntime, stateDir, 'refresh-bounce-acct');

    const refreshHosts: string[] = [];
    const refreshBounceRuntime = new ExhentaiSourceRuntime({
      fetchImpl: async (input) => {
        refreshHosts.push(new URL(String(input)).hostname);
        return redirectResponse(
          'https://forums.e-hentai.org/remoteapi.php?ex=expired',
          302,
        );
      },
    });
    const rec = createRefreshContext(stateDir);
    const refreshRes = await refreshBounceRuntime.refresh(
      {
        mode: 'incremental',
        kind: 'popular',
        account_ref: 'refresh-bounce-acct',
        params: {},
        checkpoint: null,
      },
      rec.ctx,
    );
    expect(refreshHosts).toEqual(['exhentai.org']);
    expect(refreshRes.type).toBe('error');
    if (refreshRes.type === 'error') {
      expect(refreshRes.code).toBe('auth_required');
      expect(refreshRes.scope).toBe('account');
      expect(refreshRes.message).not.toContain(FAKE_PASS_HASH);
      expect(refreshRes.message).not.toContain(FAKE_IGNEOUS);
    }
    expect(rec.accountStatuses).toEqual([
      expect.objectContaining({
        accountRef: 'refresh-bounce-acct',
        status: 'auth_required',
      }),
    ]);
  });

  it('classifies blank 200 or non-gallery 200 with Set-Cookie igneous=mystery/expired/empty as auth_required while keeping bare blank 200 as parse_failed', async () => {
    const stateDir = makePrivateTempDir();
    const store = new LocalCredentialStore(stateDir);

    // 1. Auth: blank 200 + Set-Cookie: igneous=mystery -> auth_required, not saved, zero cookie echo
    const mysteryHeaders = new Headers({
      'content-type': 'text/html; charset=utf-8',
    });
    mysteryHeaders.append(
      'set-cookie',
      'igneous=mystery; expires=Fri, 01 Jan 2027 00:00:00 GMT; path=/; domain=.exhentai.org',
    );
    const mysteryAuthRuntime = new ExhentaiSourceRuntime({
      fetchImpl: async () =>
        new Response('', { status: 200, headers: mysteryHeaders }),
    });
    const authRes = await authorizeExAccount(
      mysteryAuthRuntime,
      stateDir,
      'mystery-cookie-acct',
    );
    expect(authRes.step4.status).toBe('auth_required');
    expect(authRes.step4.error).toContain('Set-Cookie');
    expect(JSON.stringify(authRes.step4)).not.toContain(FAKE_IGNEOUS);
    expect(store.exists('exhentai', 'mystery-cookie-acct')).toBe(false);
    expect(authRes.accountStatuses).toEqual([
      expect.objectContaining({
        accountRef: 'mystery-cookie-acct',
        status: 'auth_required',
      }),
    ]);

    // 2. Refresh: blank 200 + Set-Cookie: igneous=expired / Max-Age=0 / non-gallery HTML + igneous=mystery -> auth_required
    const setupRuntime = new ExhentaiSourceRuntime({
      fetchImpl: async () => htmlResponse(EX_HOME_PAGE1),
    });
    await authorizeExAccount(setupRuntime, stateDir, 'refresh-cookie-acct');

    for (const scHeader of [
      'igneous=mystery; path=/; domain=.exhentai.org',
      'igneous=expired; path=/',
      'igneous=; Max-Age=0; path=/',
    ]) {
      const headers = new Headers({ 'content-type': 'text/html; charset=utf-8' });
      headers.append('set-cookie', scHeader);
      const rt = new ExhentaiSourceRuntime({
        fetchImpl: async () => new Response('', { status: 200, headers }),
      });
      const rec = createRefreshContext(stateDir);
      const res = await rt.refresh(
        {
          mode: 'incremental',
          kind: 'popular',
          account_ref: 'refresh-cookie-acct',
          params: {},
          checkpoint: null,
        },
        rec.ctx,
      );
      expect(res.type).toBe('error');
      if (res.type === 'error') {
        expect(res.code).toBe('auth_required');
        expect(res.scope).toBe('account');
      }
      expect(rec.accountStatuses).toEqual([
        expect.objectContaining({
          accountRef: 'refresh-cookie-acct',
          status: 'auth_required',
        }),
      ]);
    }

    // Non-gallery HTML 200 + Set-Cookie: igneous=mystery -> auth_required
    const nonGalleryHeaders = new Headers({
      'content-type': 'text/html; charset=utf-8',
    });
    nonGalleryHeaders.append('set-cookie', 'igneous=mystery; path=/');
    const nonGalleryRuntime = new ExhentaiSourceRuntime({
      fetchImpl: async () =>
        new Response('<html><body><div>unexpected</div></body></html>', {
          status: 200,
          headers: nonGalleryHeaders,
        }),
    });
    const recNonGallery = createRefreshContext(stateDir);
    const resNonGallery = await nonGalleryRuntime.refresh(
      {
        mode: 'incremental',
        kind: 'popular',
        account_ref: 'refresh-cookie-acct',
        params: {},
        checkpoint: null,
      },
      recNonGallery.ctx,
    );
    expect(resNonGallery.type).toBe('error');
    if (resNonGallery.type === 'error') {
      expect(resNonGallery.code).toBe('auth_required');
      expect(resNonGallery.scope).toBe('account');
    }
  });

  it('atomically persists rotated valid igneous from Set-Cookie on successful auth and refresh (0o600, zero echo)', async () => {
    const stateDir = makePrivateTempDir();
    const store = new LocalCredentialStore(stateDir);
    const ROTATED_AUTH_IGNEOUS = 'rotAuth99887766';
    const ROTATED_REFRESH_IGNEOUS = 'rotRefr11223344';

    // 1. Successful auth where ExHentai rotates igneous via Set-Cookie
    const authRuntime = new ExhentaiSourceRuntime({
      fetchImpl: async () => {
        const headers = new Headers({
          'content-type': 'text/html; charset=utf-8',
        });
        headers.append('set-cookie', 'sk=ignored_settings_key; path=/');
        headers.append(
          'set-cookie',
          `igneous=${ROTATED_AUTH_IGNEOUS}; expires=Sat, 01 Jan 2033 00:00:00 GMT; path=/; domain=.exhentai.org; HttpOnly`,
        );
        return new Response(EX_HOME_PAGE1, { status: 200, headers });
      },
    });

    const authRes = await authorizeExAccount(
      authRuntime,
      stateDir,
      'rotate-acct',
    );
    expect(authRes.step4.status).toBe('ready');
    expect(JSON.stringify(authRes.step4)).not.toContain(ROTATED_AUTH_IGNEOUS);
    expect(JSON.stringify(authRes.step4)).not.toContain(FAKE_IGNEOUS);

    const credPath = store.getCredentialPath('exhentai', 'rotate-acct');
    expect(fs.statSync(credPath).mode & 0o777).toBe(0o600);
    const savedAfterAuth = store.read(
      'exhentai',
      'rotate-acct',
      ExhentaiCredentialSchema,
    );
    expect(savedAfterAuth?.igneous).toBe(ROTATED_AUTH_IGNEOUS);

    // 2. Multi-page refresh where page 1 rotates igneous -> persisted 0o600 AND used on page 2
    const seenCookies: string[] = [];
    const refreshRuntime = new ExhentaiSourceRuntime({
      fetchImpl: async (input, init) => {
        const url = String(input);
        const cookie = new Headers(init?.headers).get('cookie') ?? '';
        seenCookies.push(cookie);
        if (!url.includes('next=')) {
          const headers = new Headers({
            'content-type': 'text/html; charset=utf-8',
          });
          headers.append(
            'set-cookie',
            `igneous=${ROTATED_REFRESH_IGNEOUS}; path=/; domain=.exhentai.org`,
          );
          // Foreign domain Set-Cookie MUST be ignored!
          headers.append(
            'set-cookie',
            'igneous=evilDomainValue999; path=/; domain=evil.example',
          );
          return new Response(EX_HOME_PAGE1, { status: 200, headers });
        }
        return htmlResponse(EX_HOME_PAGE2);
      },
    });

    const rec = createRefreshContext(stateDir);
    const res = await refreshRuntime.refresh(
      {
        mode: 'baseline',
        kind: 'search',
        account_ref: 'rotate-acct',
        params: { keyword: 'language:chinese', limit_pages: 2 },
        checkpoint: null,
      },
      rec.ctx,
    );
    expect(res).toEqual({ type: 'done', coverage: 'end', checkpoint: null });
    expect(seenCookies).toHaveLength(2);
    expect(seenCookies[0]).toContain(`igneous=${ROTATED_AUTH_IGNEOUS}`);
    expect(seenCookies[1]).toContain(`igneous=${ROTATED_REFRESH_IGNEOUS}`);

    expect(fs.statSync(credPath).mode & 0o777).toBe(0o600);
    const savedAfterRefresh = store.read(
      'exhentai',
      'rotate-acct',
      ExhentaiCredentialSchema,
    );
    expect(savedAfterRefresh?.igneous).toBe(ROTATED_REFRESH_IGNEOUS);
    expect(JSON.stringify(rec.pages)).not.toContain(ROTATED_REFRESH_IGNEOUS);
  });

  it('preserves existing valid creds & ready status on bad re-auth, avoids dead confirmation_required auth state, and aborts in-flight step 3 on cancel without writing disk', async () => {
    const stateDir = makePrivateTempDir();
    const store = new LocalCredentialStore(stateDir);

    // Seed valid ready account on disk
    const okRuntime = new ExhentaiSourceRuntime({
      fetchImpl: async () => htmlResponse(EX_HOME_PAGE1),
    });
    const okAuth = await authorizeExAccount(okRuntime, stateDir, 'existing-ready');
    expect(okAuth.step4.status).toBe('ready');
    const savedBefore = fs.readFileSync(
      store.getCredentialPath('exhentai', 'existing-ready'),
      'utf8',
    );

    // 1. Re-auth with Sad Panda / 401 / forums bounce -> returns terminal 'failed', NEVER overwrites file or reports auth_required!
    const badScenarios: Array<() => Promise<Response>> = [
      async () =>
        new Response(new Uint8Array([0x47, 0x49, 0x46]), {
          status: 200,
          headers: { 'content-type': 'image/gif' },
        }),
      async () => htmlResponse('Unauthorized', 401),
      async () =>
        redirectResponse(
          'https://forums.e-hentai.org/remoteapi.php?ex=bad',
          302,
        ),
    ];

    for (const fetchImpl of badScenarios) {
      const rt = new ExhentaiSourceRuntime({ fetchImpl });
      const res = await authorizeExAccount(rt, stateDir, 'existing-ready');
      expect(res.step4.status).toBe('failed');
      expect(res.accountStatuses).toHaveLength(0);
      expect(
        fs.readFileSync(
          store.getCredentialPath('exhentai', 'existing-ready'),
          'utf8',
        ),
      ).toBe(savedBefore);
    }

    // 2. Content warning / confirmation page during Step 3 auth -> returns terminal 'failed' (NEVER dead 'confirmation_required' form!)
    const warningHtml =
      '<html><head><title>Content Warning</title></head><body><p>Content Warning: This gallery has been flagged. Never Warn Me Again / View Gallery</p></body></html>';
    const warningRuntime = new ExhentaiSourceRuntime({
      fetchImpl: async () => htmlResponse(warningHtml),
    });
    const warnNew = await authorizeExAccount(
      warningRuntime,
      stateDir,
      'warn-new-acct',
    );
    expect(warnNew.step4.status).toBe('failed');
    expect(warnNew.step4.status).not.toBe('confirmation_required');
    expect(store.exists('exhentai', 'warn-new-acct')).toBe(false);
    expect(warnNew.accountStatuses).toHaveLength(0);

    // 3. Step 3 live verification receives AbortSignal and aborts cleanly on authCancel without saving credentials
    let observedAborted = false;
    let fetchStartedResolve!: () => void;
    const fetchStarted = new Promise<void>((resolve) => {
      fetchStartedResolve = resolve;
    });

    const slowRuntime = new ExhentaiSourceRuntime({
      fetchImpl: async (_input, init) => {
        fetchStartedResolve();
        return await new Promise<Response>((resolve, reject) => {
          const signal = init?.signal;
          const onAbort = () => {
            observedAborted = true;
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          };
          if (signal?.aborted) {
            onAbort();
            return;
          }
          signal?.addEventListener('abort', onAbort, { once: true });
          const timer = setTimeout(() => {
            resolve(htmlResponse(EX_HOME_PAGE1));
          }, 5000);
          timer.unref();
        });
      },
    });

    const { ctx: cancelCtx, accountStatuses: cancelStatuses } =
      createBaseContext(stateDir);
    await slowRuntime.authStart(
      { session_id: 'sess-abort', account_ref: 'abort-acct' },
      cancelCtx,
    );
    await slowRuntime.authSubmit(
      {
        session_id: 'sess-abort',
        account_ref: 'abort-acct',
        input: FAKE_MEMBER_ID,
      },
      cancelCtx,
    );
    await slowRuntime.authSubmit(
      {
        session_id: 'sess-abort',
        account_ref: 'abort-acct',
        input: FAKE_PASS_HASH,
      },
      cancelCtx,
    );

    const step3Promise = slowRuntime.authSubmit(
      {
        session_id: 'sess-abort',
        account_ref: 'abort-acct',
        input: FAKE_IGNEOUS,
      },
      cancelCtx,
    );
    await fetchStarted;

    const cancelStep = await slowRuntime.authCancel(
      { session_id: 'sess-abort', account_ref: 'abort-acct' },
      cancelCtx,
    );
    expect(cancelStep.status).toBe('cancelled');

    const step3Res = await step3Promise;
    expect(observedAborted).toBe(true);
    expect(step3Res.status).toBe('cancelled');
    expect(store.exists('exhentai', 'abort-acct')).toBe(false);
    expect(cancelStatuses).toHaveLength(0);
  });

  it('recognizes real ExHentai empty favorites/watched prompts and avoids Cloudflare false-positives on large gallery pages containing "Just a moment..."', async () => {
    const stateDir = makePrivateTempDir();
    const setupRuntime = new ExhentaiSourceRuntime({
      fetchImpl: async () => htmlResponse(EX_HOME_PAGE1),
    });
    await authorizeExAccount(setupRuntime, stateDir, 'empty-cf-acct');

    // 1. Real ExHentai empty favorites wording: "You do not currently have any favorites."
    const emptyFavRuntime = new ExhentaiSourceRuntime({
      fetchImpl: async () =>
        htmlResponse(`<!doctype html><html><body>
          <div class="ido">
            <form action="https://exhentai.org/favorites.php" method="post"></form>
            <p class="ip">You do not currently have any favorites.</p>
          </div>
        </body></html>`),
    });
    const recFav = createRefreshContext(stateDir);
    const resFav = await emptyFavRuntime.refresh(
      {
        mode: 'baseline',
        kind: 'favorites',
        account_ref: 'empty-cf-acct',
        params: { favcat: 'all', limit_pages: 2 },
        checkpoint: null,
      },
      recFav.ctx,
    );
    expect(resFav).toEqual({ type: 'done', coverage: 'end', checkpoint: null });
    expect(recFav.pages).toEqual([
      { type: 'page', number: 1, scanned: 0, items: [] },
    ]);

    // 2. Real ExHentai empty watched wording: "You do not currently have any watched tags..." / "You are not currently watching any tags."
    for (const watchedMsg of [
      'You do not currently have any watched tags.',
      'You are not currently watching any tags.',
    ]) {
      const emptyWatchedRuntime = new ExhentaiSourceRuntime({
        fetchImpl: async () =>
          htmlResponse(`<!doctype html><html><body>
            <div class="ido">
              <form action="https://exhentai.org/watched" method="get"></form>
              <p class="ip">${watchedMsg}</p>
            </div>
          </body></html>`),
      });
      const recWatched = createRefreshContext(stateDir);
      const resWatched = await emptyWatchedRuntime.refresh(
        {
          mode: 'baseline',
          kind: 'watched',
          account_ref: 'empty-cf-acct',
          params: { limit_pages: 2 },
          checkpoint: null,
        },
        recWatched.ctx,
      );
      expect(resWatched).toEqual({
        type: 'done',
        coverage: 'end',
        checkpoint: null,
      });
      expect(recWatched.pages).toEqual([
        { type: 'page', number: 1, scanned: 0, items: [] },
      ]);
    }

    // 3. Normal gallery list (both compact AND >64 KiB large page) containing gallery title "Just a moment..." MUST NOT trigger Cloudflare limited!
    const largePadding = `<!-- ${'x'.repeat(70_000)} -->`;
    const justAMomentGalleryHtml = `<!doctype html>
    <html>
    <head><title>ExHentai.org - The X Makes It Sound Cool</title></head>
    <body>
    <div class="ido">
      <table class="itg gltc">
        <tr><th></th><th>Published</th><th>Title</th><th>Uploader</th></tr>
        <tr>
          <td class="gl1c"><div class="cn">Doujinshi</div></td>
          <td class="gl2c"><div id="posted_2900777">2026-12-15 12:00</div></td>
          <td class="gl3c glname">
            <a href="https://exhentai.org/g/2900777/aa11bb22cc/">
              <div class="glink">[Fictional Circle] Just a moment... Please Wait!</div>
            </a>
          </td>
          <td class="gl4c"><div>20 pages</div></td>
        </tr>
      </table>
      ${largePadding}
    </div>
    </body>
    </html>`;

    for (const htmlBody of [
      justAMomentGalleryHtml.replace(largePadding, ''),
      justAMomentGalleryHtml,
    ]) {
      const titleRuntime = new ExhentaiSourceRuntime({
        fetchImpl: async () => htmlResponse(htmlBody),
      });
      const recTitle = createRefreshContext(stateDir);
      const resTitle = await titleRuntime.refresh(
        {
          mode: 'baseline',
          kind: 'popular',
          account_ref: 'empty-cf-acct',
          params: {},
          checkpoint: null,
        },
        recTitle.ctx,
      );
      expect(resTitle).toEqual({
        type: 'done',
        coverage: 'window',
        checkpoint: null,
      });
      expect(recTitle.pages[0]?.items).toHaveLength(1);
      expect(recTitle.pages[0]?.items[0]?.id).toBe('exhentai:g:2900777');
    }

    // Genuine compact Cloudflare interstitial (<title>Just a moment...</title>) STILL classifies as limited
    const genuineCfRuntime = new ExhentaiSourceRuntime({
      fetchImpl: async () =>
        htmlResponse(
          '<!doctype html><html><head><title>Just a moment...</title></head><body><p>Checking your browser...</p></body></html>',
          200,
        ),
    });
    const resCf = await genuineCfRuntime.refresh(
      {
        mode: 'baseline',
        kind: 'popular',
        account_ref: 'empty-cf-acct',
        params: {},
        checkpoint: null,
      },
      createRefreshContext(stateDir).ctx,
    );
    expect(resCf.type).toBe('error');
    if (resCf.type === 'error') {
      expect(resCf.code).toBe('limited');
    }
  });

  it('recognizes real ExHentai/E-Hentai "This IP address has been temporarily banned due to an excessive request rate" across HTTP 200/403/429, extracts retry_after_s (incl. days), keeps auth_status ready, and defaults production minIntervalMs to 4000ms', async () => {
    const REAL_EX_BAN_BODY =
      'This IP address has been temporarily banned due to an excessive request rate. This probably means you are using automated mirroring/harvesting software or share the IP address with someone who does. The ban expires in 3 hours and 4 minutes';
    const MULTIDAY_BAN_BODY =
      'This IP address has been temporarily banned due to an excessive request rate. The ban expires in 1 day, 3 hours and 4 minutes';

    // 1. Default production minIntervalMs is 4000ms (4s/page), while test modes keep 0ms
    expect(new ExhentaiSourceRuntime().minIntervalMs).toBe(4_000);
    expect(new EhentaiSourceRuntime().minIntervalMs).toBe(4_000);
    expect(
      new ExhentaiSourceRuntime({ fetchImpl: async () => htmlResponse(EX_HOME_PAGE1) })
        .minIntervalMs,
    ).toBe(0);
    expect(
      new EhentaiSourceRuntime({ allowLoopbackForTests: true }).minIntervalMs,
    ).toBe(0);
    expect(
      new ExhentaiSourceRuntime({
        fetchImpl: async () => htmlResponse(EX_HOME_PAGE1),
        minIntervalMs: 5_000,
      }).minIntervalMs,
    ).toBe(5_000);

    const stateDir = makePrivateTempDir();
    const store = new LocalCredentialStore(stateDir);
    const setupRuntime = new ExhentaiSourceRuntime({
      fetchImpl: async () => htmlResponse(EX_HOME_PAGE1),
    });
    await authorizeExAccount(setupRuntime, stateDir, 'ban-acct');
    const savedBefore = fs.readFileSync(
      store.getCredentialPath('exhentai', 'ban-acct'),
      'utf8',
    );

    // 2. ExHentai & E-Hentai refresh on HTTP 200, 403, and 429 (without Retry-After header)
    for (const status of [200, 403, 429] as const) {
      const exBanRuntime = new ExhentaiSourceRuntime({
        fetchImpl: async () =>
          new Response(REAL_EX_BAN_BODY, {
            status,
            headers: { 'content-type': 'text/plain; charset=utf-8' },
          }),
      });
      const recEx = createRefreshContext(stateDir);
      const resEx = await exBanRuntime.refresh(
        {
          mode: 'incremental',
          kind: 'popular',
          account_ref: 'ban-acct',
          params: {},
          checkpoint: null,
        },
        recEx.ctx,
      );
      expect(resEx.type).toBe('error');
      if (resEx.type === 'error') {
        expect(resEx.code).toBe('limited');
        expect(resEx.scope).toBe('source');
        expect(resEx.retry_after_s).toBe(11_040);
        expect(resEx.message).toContain('3 小时 4 分钟');
      }
      // CRITICAL: IP ban MUST NEVER downgrade exhentai account auth_status to auth_required!
      expect(recEx.accountStatuses).toHaveLength(0);

      const ehBanRuntime = new EhentaiSourceRuntime({
        fetchImpl: async () =>
          new Response(REAL_EX_BAN_BODY, {
            status,
            headers: { 'content-type': 'text/plain; charset=utf-8' },
          }),
      });
      const resEh = await ehBanRuntime.refresh(
        {
          mode: 'baseline',
          kind: 'toplist',
          account_ref: null,
          params: { tl: '15', limit_pages: 1 },
          checkpoint: null,
        },
        createRefreshContext(stateDir).ctx,
      );
      expect(resEh.type).toBe('error');
      if (resEh.type === 'error') {
        expect(resEh.code).toBe('limited');
        expect(resEh.scope).toBe('source');
        expect(resEh.retry_after_s).toBe(11_040);
      }
    }

    // 3. Multi-day ban duration parsing (1 day, 3 hours and 4 minutes -> 97440s)
    const multidayRuntime = new ExhentaiSourceRuntime({
      fetchImpl: async () =>
        new Response(MULTIDAY_BAN_BODY, {
          status: 200,
          headers: { 'content-type': 'text/plain' },
        }),
    });
    const resMultiday = await multidayRuntime.refresh(
      {
        mode: 'incremental',
        kind: 'popular',
        account_ref: 'ban-acct',
        params: {},
        checkpoint: null,
      },
      createRefreshContext(stateDir).ctx,
    );
    expect(resMultiday.type).toBe('error');
    if (resMultiday.type === 'error') {
      expect(resMultiday.code).toBe('limited');
      expect(resMultiday.scope).toBe('source');
      expect(resMultiday.retry_after_s).toBe(97_440);
      expect(resMultiday.message).toContain('1 天 3 小时 4 分钟');
    }

    // 4. Step 3 auth against real IP ban page -> terminal 'failed' with remaining duration,
    //    preserves existing valid creds & never marks account auth_required!
    const banAuthRuntime = new ExhentaiSourceRuntime({
      fetchImpl: async () =>
        new Response(REAL_EX_BAN_BODY, {
          status: 200,
          headers: { 'content-type': 'text/plain' },
        }),
    });
    const reAuthBan = await authorizeExAccount(
      banAuthRuntime,
      stateDir,
      'ban-acct',
    );
    expect(reAuthBan.step4.status).toBe('failed');
    expect(reAuthBan.step4.error).toContain('3 小时 4 分钟');
    expect(reAuthBan.step4.error).toContain('保留原有本地凭据');
    expect(reAuthBan.accountStatuses).toHaveLength(0);
    expect(
      fs.readFileSync(store.getCredentialPath('exhentai', 'ban-acct'), 'utf8'),
    ).toBe(savedBefore);

    const newAuthBan = await authorizeExAccount(
      banAuthRuntime,
      stateDir,
      'ban-new-acct',
    );
    expect(newAuthBan.step4.status).toBe('failed');
    expect(newAuthBan.step4.error).toContain('3 小时 4 分钟');
    expect(newAuthBan.accountStatuses).toHaveLength(0);
    expect(store.exists('exhentai', 'ban-new-acct')).toBe(false);
  });
});

// -----------------------------------------------------------------------------
// 4. 18comic / JM (Public Web HTML Only — Zero Private API / Zero Bypass)
// -----------------------------------------------------------------------------

describe('JmSourceRuntime', () => {
  it('supports daily/weekly/monthly/all rankings distinctly from latest catalog and search across allowlisted mirrors', async () => {
    const stateDir = makePrivateTempDir();
    const seenUrls: string[] = [];

    const runtime = new JmSourceRuntime({
      fetchImpl: async (input) => {
        const url = String(input);
        seenUrls.push(url);
        if (url === 'https://18comic.vip/albums?o=mv_t&page=1') {
          return htmlResponse(
            buildJmPageHtml({
              items: [
                {
                  id: '512345',
                  title: 'Fictional Daily #1 Album',
                  author: 'DemoAuthorA',
                  category: '同人',
                  tags: ['汉化', '全彩'],
                  date: '2026-12-12',
                },
              ],
            }),
          );
        }
        if (url === 'https://18comic.org/albums/doujin?o=mv_w&page=1') {
          return htmlResponse(
            buildJmPageHtml({
              items: [{ id: '512345', title: 'Fictional Weekly #1 Album', category: '同人' }],
              nextHref: '/albums/doujin?o=mv_w&page=2',
            }),
          );
        }
        if (url === 'https://18comic.org/albums/doujin?o=mv_w&page=2') {
          return htmlResponse(
            buildJmPageHtml({
              items: [{ id: '512346', title: 'Fictional Weekly #2 Album', category: '同人' }],
            }),
          );
        }
        if (url === 'https://jmcomic.me/albums?o=mv_m&page=1') {
          return htmlResponse(
            buildJmPageHtml({
              items: [{ id: '512347', title: 'Fictional Monthly #1 Album' }],
            }),
          );
        }
        if (url === 'https://18comic.vip/albums/hanman?o=mr&page=1') {
          return htmlResponse(
            buildJmPageHtml({
              items: [{ id: '512345', title: 'Fictional Latest Catalog Album', category: '韩漫' }],
            }),
          );
        }
        if (url === 'https://18comic.vip/search/photos?main_tag=0&search_query=harbor&o=mv&page=1') {
          return htmlResponse(
            buildJmPageHtml({
              items: [{ id: '512345', title: 'Fictional Search Hit Album' }],
            }),
          );
        }
        return htmlResponse('Not Found', 404);
      },
    });

    // Daily ranking (o=mv_t)
    const recDaily = createRefreshContext(stateDir);
    const resDaily = await runtime.refresh(
      {
        mode: 'baseline',
        kind: 'ranking',
        account_ref: null,
        params: { period: 'daily', category: 'all', mirror: '18comic.vip', limit_pages: 1 },
        checkpoint: null,
      },
      recDaily.ctx,
    );
    expect(resDaily).toEqual({ type: 'done', coverage: 'window', checkpoint: null });
    expect(recDaily.pages[0]?.items[0]).toMatchObject({
      id: 'jm:album:512345',
      published: '2026-12-12',
      refs: [
        {
          id: 'main',
          title: 'Fictional Daily #1 Album',
          key: { namespace: 'jm.album', value: '512345' },
          metadata: {
            album_id: '512345',
            mirror: '18comic.vip',
            query_kind: 'ranking',
            period: 'daily',
            category: '同人',
            author: 'DemoAuthorA',
            tags: ['汉化', '全彩'],
            rank: 1,
          },
        },
      ],
    });

    // Weekly ranking across 2 pages on 18comic.org (o=mv_w)
    const recWeekly = createRefreshContext(stateDir);
    const resWeekly = await runtime.refresh(
      {
        mode: 'baseline',
        kind: 'ranking',
        account_ref: null,
        params: { period: 'weekly', category: 'doujin', mirror: '18comic.org', limit_pages: 2 },
        checkpoint: null,
      },
      recWeekly.ctx,
    );
    expect(resWeekly).toEqual({ type: 'done', coverage: 'window', checkpoint: null });
    expect(recWeekly.pages).toHaveLength(2);
    expect(recWeekly.pages[1]?.items[0]?.id).toBe('jm:album:512346');
    expect(recWeekly.pages[1]?.items[0]?.refs[0]?.metadata?.rank).toBe(2);

    // Monthly ranking on jmcomic.me (o=mv_m)
    const recMonthly = createRefreshContext(stateDir);
    const resMonthly = await runtime.refresh(
      {
        mode: 'baseline',
        kind: 'ranking',
        account_ref: null,
        params: { period: 'monthly', category: 'all', mirror: 'jmcomic.me', limit_pages: 1 },
        checkpoint: null,
      },
      recMonthly.ctx,
    );
    expect(resMonthly).toEqual({ type: 'done', coverage: 'window', checkpoint: null });
    expect(recMonthly.pages[0]?.items[0]?.id).toBe('jm:album:512347');

    // Latest catalog (o=mr, strictly distinct from ranking o=mv_*)
    const recCatalog = createRefreshContext(stateDir);
    const resCatalog = await runtime.refresh(
      {
        mode: 'incremental',
        kind: 'catalog',
        account_ref: null,
        params: { category: 'hanman', mirror: '18comic.vip', limit_pages: 2 },
        checkpoint: null,
      },
      recCatalog.ctx,
    );
    expect(resCatalog).toEqual({ type: 'done', coverage: 'end', checkpoint: null });
    expect(recCatalog.pages[0]?.items[0]?.id).toBe('jm:album:512345');
    expect(recCatalog.pages[0]?.items[0]?.refs[0]?.metadata?.query_kind).toBe('catalog');

    // Search (o=mv)
    const recSearch = createRefreshContext(stateDir);
    const resSearch = await runtime.refresh(
      {
        mode: 'incremental',
        kind: 'search',
        account_ref: null,
        params: { keyword: 'harbor', order: 'mv', mirror: '18comic.vip', limit_pages: 1 },
        checkpoint: null,
      },
      recSearch.ctx,
    );
    expect(resSearch).toEqual({ type: 'done', coverage: 'end', checkpoint: null });
    expect(recSearch.pages[0]?.items[0]?.id).toBe('jm:album:512345');

    expect(seenUrls).toEqual([
      'https://18comic.vip/albums?o=mv_t&page=1',
      'https://18comic.org/albums/doujin?o=mv_w&page=1',
      'https://18comic.org/albums/doujin?o=mv_w&page=2',
      'https://jmcomic.me/albums?o=mv_m&page=1',
      'https://18comic.vip/albums/hanman?o=mr&page=1',
      'https://18comic.vip/search/photos?main_tag=0&search_query=harbor&o=mv&page=1',
    ]);
  });

  it('honestly classifies Cloudflare/403/429 as limited, age gate/CAPTCHA as confirmation_required, login wall as auth_required, and structure changes as parse_failed', async () => {
    const stateDir = makePrivateTempDir();
    const baseInput = {
      mode: 'incremental' as const,
      kind: 'ranking',
      account_ref: null,
      params: { period: 'daily', category: 'all', mirror: '18comic.vip', limit_pages: 1 },
      checkpoint: null,
    };

    // 1. Cloudflare challenge (HTTP 503 + cf-mitigated) -> limited
    const cfRuntime = new JmSourceRuntime({
      fetchImpl: async () =>
        htmlResponse(
          '<html><head><title>Just a moment...</title></head><body>Checking your browser before accessing</body></html>',
          503,
          { 'cf-mitigated': 'challenge' },
        ),
    });
    const resCf = await cfRuntime.refresh(baseInput, createRefreshContext(stateDir).ctx);
    expect(resCf.type).toBe('error');
    if (resCf.type === 'error') {
      expect(resCf.code).toBe('limited');
    }

    // 2. HTTP 403 -> limited
    const runtime403 = new JmSourceRuntime({
      fetchImpl: async () => htmlResponse('Forbidden', 403),
    });
    const res403 = await runtime403.refresh(baseInput, createRefreshContext(stateDir).ctx);
    expect(res403.type).toBe('error');
    if (res403.type === 'error') {
      expect(res403.code).toBe('limited');
    }

    // 3. HTTP 429 -> limited + retry_after_s
    const runtime429 = new JmSourceRuntime({
      fetchImpl: async () =>
        htmlResponse('Too Many Requests', 429, { 'retry-after': '90' }),
    });
    const res429 = await runtime429.refresh(baseInput, createRefreshContext(stateDir).ctx);
    expect(res429.type).toBe('error');
    if (res429.type === 'error') {
      expect(res429.code).toBe('limited');
      expect(res429.retry_after_s).toBe(90);
    }

    // 4. Traditional Chinese age gate -> confirmation_required
    const ageGateRuntime = new JmSourceRuntime({
      fetchImpl: async () =>
        htmlResponse(
          '<html><head><title>年齡確認 - 18comic</title></head><body><p>本網站包含成人內容，請確認您已年滿 18 歲</p></body></html>',
        ),
    });
    const resAge = await ageGateRuntime.refresh(
      baseInput,
      createRefreshContext(stateDir).ctx,
    );
    expect(resAge.type).toBe('error');
    if (resAge.type === 'error') {
      expect(resAge.code).toBe('confirmation_required');
    }

    // 5. Interactive CAPTCHA page (HTTP 200) -> confirmation_required
    const captchaRuntime = new JmSourceRuntime({
      fetchImpl: async () =>
        htmlResponse(
          '<html><head><title>安全驗證</title></head><body><div class="g-recaptcha"></div><p>請完成驗證後繼續</p></body></html>',
        ),
    });
    const resCaptcha = await captchaRuntime.refresh(
      baseInput,
      createRefreshContext(stateDir).ctx,
    );
    expect(resCaptcha.type).toBe('error');
    if (resCaptcha.type === 'error') {
      expect(resCaptcha.code).toBe('confirmation_required');
    }

    // 6. Login wall -> auth_required
    const loginRuntime = new JmSourceRuntime({
      fetchImpl: async () =>
        htmlResponse(
          '<html><head><title>會員登入</title></head><body><p>請先登入後查看</p><form><input type="password" name="pw" /></form></body></html>',
        ),
    });
    const resLogin = await loginRuntime.refresh(
      baseInput,
      createRefreshContext(stateDir).ctx,
    );
    expect(resLogin.type).toBe('error');
    if (resLogin.type === 'error') {
      expect(resLogin.code).toBe('auth_required');
    }

    // 7. Valid empty search list -> done with scanned: 0, items: []
    const emptyRuntime = new JmSourceRuntime({
      fetchImpl: async () =>
        htmlResponse(
          '<html><body><div id="wrapper"><div class="albums-list"><p>沒有找到相關漫畫</p></div></div></body></html>',
        ),
    });
    const recEmpty = createRefreshContext(stateDir);
    const resEmpty = await emptyRuntime.refresh(
      {
        mode: 'incremental',
        kind: 'search',
        account_ref: null,
        params: { keyword: 'nonexistent', order: 'mr', mirror: '18comic.vip', limit_pages: 2 },
        checkpoint: null,
      },
      recEmpty.ctx,
    );
    expect(resEmpty).toEqual({ type: 'done', coverage: 'end', checkpoint: null });
    expect(recEmpty.pages).toEqual([
      { type: 'page', number: 1, scanned: 0, items: [] },
    ]);

    // 8. Empty skeleton without empty message -> parse_failed
    const skeletonRuntime = new JmSourceRuntime({
      fetchImpl: async () =>
        htmlResponse(
          '<html><body><div id="wrapper"><div class="albums-list"><div class="row m-0"></div></div></div></body></html>',
        ),
    });
    const resSkeleton = await skeletonRuntime.refresh(
      baseInput,
      createRefreshContext(stateDir).ctx,
    );
    expect(resSkeleton.type).toBe('error');
    if (resSkeleton.type === 'error') {
      expect(resSkeleton.code).toBe('parse_failed');
    }
  });

  it('rejects arbitrary mirrors/hosts, retains page 1 on page 2 failure, and works over loopback', async () => {
    const stateDir = makePrivateTempDir();
    let fetched = false;

    const runtime = new JmSourceRuntime({
      fetchImpl: async () => {
        fetched = true;
        return htmlResponse('ok');
      },
    });

    // Arbitrary mirror URL rejected before any fetch
    const badMirrorRes = await runtime.refresh(
      {
        mode: 'baseline',
        kind: 'ranking',
        account_ref: null,
        params: {
          period: 'daily',
          category: 'all',
          mirror: 'https://evil.example.com',
          limit_pages: 1,
        },
        checkpoint: null,
      },
      createRefreshContext(stateDir).ctx,
    );
    expect(fetched).toBe(false);
    expect(badMirrorRes.type).toBe('error');
    if (badMirrorRes.type === 'error') {
      expect(badMirrorRes.code).toBe('invalid_query');
    }

    // Partial failure on page 2
    const partialRuntime = new JmSourceRuntime({
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes('page=1')) {
          return htmlResponse(
            buildJmPageHtml({
              items: [{ id: '512901', title: 'Fictional Page 1 Album' }],
              nextHref: '/albums?o=mr&page=2',
            }),
          );
        }
        return htmlResponse('Forbidden', 403);
      },
    });
    const recPartial = createRefreshContext(stateDir);
    const resPartial = await partialRuntime.refresh(
      {
        mode: 'baseline',
        kind: 'catalog',
        account_ref: null,
        params: { category: 'all', mirror: '18comic.vip', limit_pages: 2 },
        checkpoint: null,
      },
      recPartial.ctx,
    );
    expect(recPartial.pages).toHaveLength(1);
    expect(recPartial.pages[0]?.items[0]?.id).toBe('jm:album:512901');
    expect(resPartial.type).toBe('error');
    if (resPartial.type === 'error') {
      expect(resPartial.code).toBe('limited');
    }

    // Loopback server test
    const { baseUrl } = await startLoopbackServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      if (req.url?.startsWith('/albums?o=mv&page=1')) {
        res.end(
          buildJmPageHtml({
            items: [{ id: '612345', title: 'Loopback JM All-Time Album' }],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    const loopbackRuntime = new JmSourceRuntime({
      allowLoopbackForTests: true,
      baseUrlOverride: baseUrl,
    });
    const recLoop = createRefreshContext(stateDir);
    const resLoop = await loopbackRuntime.refresh(
      {
        mode: 'baseline',
        kind: 'ranking',
        account_ref: null,
        params: { period: 'all', category: 'all', mirror: '18comic.vip', limit_pages: 1 },
        checkpoint: null,
      },
      recLoop.ctx,
    );
    expect(resLoop).toEqual({ type: 'done', coverage: 'window', checkpoint: null });
    expect(recLoop.pages[0]?.items[0]?.id).toBe('jm:album:612345');
  });
});

// -----------------------------------------------------------------------------
// 5. Cross-Site Strong Identity Consistency (E-Hentai / ExHentai / JM / Telegram)
// -----------------------------------------------------------------------------

describe('Cross-site strong WorkKey consistency and token stripping', () => {
  it('produces identical ehentai.gallery:<gid> across ehentai, exhentai, and Telegram references without leaking tokens', async () => {
    const stateDir = makePrivateTempDir();

    const ehRuntime = new EhentaiSourceRuntime({
      fetchImpl: async () => htmlResponse(EH_TOPLIST_PAGE1),
    });
    const exRuntime = new ExhentaiSourceRuntime({
      fetchImpl: async () => htmlResponse(EX_HOME_PAGE1),
    });

    // Authorize ExHentai locally
    const { ctx: authCtx } = createBaseContext(stateDir);
    await exRuntime.authStart({ session_id: 's-cross', account_ref: 'cross-acct' }, authCtx);
    await exRuntime.authSubmit(
      { session_id: 's-cross', account_ref: 'cross-acct', input: '1234567' },
      authCtx,
    );
    await exRuntime.authSubmit(
      {
        session_id: 's-cross',
        account_ref: 'cross-acct',
        input: 'abcdef0123456789abcdef0123456789',
      },
      authCtx,
    );
    const doneAuth = await exRuntime.authSubmit(
      { session_id: 's-cross', account_ref: 'cross-acct', input: 'a1b2c3d4e5' },
      authCtx,
    );
    expect(doneAuth.status).toBe('ready');

    const ehRec = createRefreshContext(stateDir);
    await ehRuntime.refresh(
      {
        mode: 'baseline',
        kind: 'toplist',
        account_ref: null,
        params: { tl: '15', limit_pages: 1 },
        checkpoint: null,
      },
      ehRec.ctx,
    );

    const exRec = createRefreshContext(stateDir);
    await exRuntime.refresh(
      {
        mode: 'baseline',
        kind: 'search',
        account_ref: 'cross-acct',
        params: { keyword: 'language:chinese', limit_pages: 1 },
        checkpoint: null,
      },
      exRec.ctx,
    );

    const tgExtracted = extractMessageReferences(
      '虚构频道推荐：https://exhentai.org/g/2900101/ffffffffff/ 以及 JM512345',
    );

    const ehKey = ehRec.pages[0]?.items[0]?.refs[0]?.key;
    const exKey = exRec.pages[0]?.items[0]?.refs[0]?.key;

    expect(ehKey).toEqual({ namespace: 'ehentai.gallery', value: '2900101' });
    expect(exKey).toEqual(ehKey);
    expect(tgExtracted.directKeys).toContainEqual(ehKey);
    expect(tgExtracted.directKeys).toContainEqual({
      namespace: 'jm.album',
      value: '512345',
    });

    // Ensure distinct entry.id per source, stable ref.id='main', and zero leaked access tokens
    expect(ehRec.pages[0]?.items[0]?.id).toBe('ehentai:g:2900101');
    expect(exRec.pages[0]?.items[0]?.id).toBe('exhentai:g:2900101');
    expect(ehRec.pages[0]?.items[0]?.refs[0]?.id).toBe('main');
    expect(exRec.pages[0]?.items[0]?.refs[0]?.id).toBe('main');
    expect(JSON.stringify([ehRec.pages, exRec.pages, tgExtracted])).not.toContain('a1b2c3d4e5');
    expect(JSON.stringify([ehRec.pages, exRec.pages, tgExtracted])).not.toContain('7777888899');
    expect(JSON.stringify([ehRec.pages, exRec.pages, tgExtracted])).not.toContain('ffffffffff');
  });
});
