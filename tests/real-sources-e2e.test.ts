import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SourceDescriptorSchema,
  type ApiErrorResponse,
  type AuthResponse,
  type HealthResponse,
  type InboxResponse,
  type ReadonlySummaryResponse,
  type RuntimeStatusResponse,
  type SourceResponse,
  type SourcesListResponse,
  type SubscriptionResponse,
  type SubscriptionsListResponse,
  type TriggerSubscriptionRefreshResponse,
  type WorkActionResponse,
} from '../packages/shared/src/index.js';
import {
  BANGUMI_SOURCE_DESCRIPTOR,
  BUILTIN_SOURCES,
  CARIBBEANCOM_SOURCE_DESCRIPTOR,
  EHENTAI_SOURCE_DESCRIPTOR,
  EXHENTAI_SOURCE_DESCRIPTOR,
  FANZA_SOURCE_DESCRIPTOR,
  FC2_SOURCE_DESCRIPTOR,
  GIGAVIEWER_SOURCE_DESCRIPTOR,
  JAVBUS_SOURCE_DESCRIPTOR,
  JAVDB_SOURCE_DESCRIPTOR,
  JAVMENU_SOURCE_DESCRIPTOR,
  JM_SOURCE_DESCRIPTOR,
  MANGADEX_SOURCE_DESCRIPTOR,
  MGSTAGE_SOURCE_DESCRIPTOR,
  ONEPONDO_SOURCE_DESCRIPTOR,
  PACOPACOMAMA_SOURCE_DESCRIPTOR,
  SUWAYOMI_SOURCE_DESCRIPTOR,
  TELEGRAM_SOURCE_DESCRIPTOR,
  TENMUSUME_SOURCE_DESCRIPTOR,
} from '../packages/sources/src/index.js';
import {
  BUILTIN_RUNTIME_IDS,
  createSourceRuntime,
  listRegisteredSourceIds,
} from '../packages/sources/src/registry.js';
import { LocalCredentialStore } from '../packages/sources/src/shared/index.js';
import { encodeEucJpBytes } from '../packages/sources/src/studios/index.js';
import {
  Message,
  PeersIndex,
  TelegramSourceRuntime,
  tl,
  type TelegramAuthorizedUser,
  type TelegramClientAdapter,
  type TelegramClientFactoryOptions,
  type TelegramResolvedChannel,
  type TelegramSendCodeResult,
} from '../packages/sources/src/telegram/index.js';
import {
  AUTH_PRIVATE_NETWORK_ONLY_CODE,
  createShiomeApp,
  type ShiomeApp,
} from '../packages/server/src/index.js';

const openApps: ShiomeApp[] = [];
const openServers: http.Server[] = [];
const tempDirs: string[] = [];

function makePrivateTempDir(prefix = 'shiome-real-e2e-'): string {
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
    throw new Error('Failed to bind loopback fixture server');
  }
  return {
    server,
    port: addr.port,
    baseUrl: `http://127.0.0.1:${addr.port}`,
  };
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

async function readRequestBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function httpJson<T>(
  baseUrl: string,
  method: string,
  pathname: string,
  body?: unknown,
): Promise<{ status: number; data: T; raw: string }> {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers:
      body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const raw = await res.text();
  return {
    status: res.status,
    data: (raw ? JSON.parse(raw) : null) as T,
    raw,
  };
}

afterEach(async () => {
  while (openApps.length > 0) {
    const app = openApps.pop();
    if (app) {
      await app.close();
    }
  }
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
// Fictional Offline Fixture Helpers
// -----------------------------------------------------------------------------

function renderEhentaiTableHtml(
  origin: string,
  rows: Array<{
    gid: string;
    token: string;
    title: string;
    category?: string;
    published?: string;
    uploader?: string;
    tags?: string[];
  }>,
): string {
  const trs = rows
    .map((r) => {
      const tagHtml = (r.tags ?? [])
        .map((t) => `<div class="gt" title="${t}">${t}</div>`)
        .join('');
      return `
        <tr>
          <td class="gl1c"><div class="cn">${r.category ?? 'Doujinshi'}</div></td>
          <td class="gl2c"><div id="posted_${r.gid}">${r.published ?? '2026-12-12 09:00'}</div></td>
          <td class="gl3c glname">
            <a href="${origin}/g/${r.gid}/${r.token}/">
              <div class="glink">${r.title}</div>
              <div>${tagHtml}</div>
            </a>
          </td>
          <td class="gl4c">
            <div><a href="${origin}/uploader/${r.uploader ?? 'demo_uploader'}">${r.uploader ?? 'demo_uploader'}</a></div>
            <div>36 pages</div>
          </td>
        </tr>
      `;
    })
    .join('\n');

  return `<!doctype html><html><head><title>Fictional Gallery List</title></head><body>
    <div class="ido">
      <table class="itg gltc">
        <tr><th>Cat</th><th>Published</th><th>Name</th><th>Uploader</th></tr>
        ${trs}
      </table>
    </div>
  </body></html>`;
}

function renderJavDbPage(
  items: Array<{
    vid: string;
    code: string;
    title: string;
    score?: string;
    date?: string;
    tags?: string[];
  }>,
): string {
  const cards = items
    .map((item) => {
      const tagsHtml = (item.tags ?? [])
        .map((t) => `<span class="tag is-warning">${t}</span>`)
        .join('');
      return `
        <div class="item">
          <a href="/v/${item.vid}" class="box" title="${item.title}">
            <div class="video-title"><strong>${item.code}</strong> ${item.title}</div>
            ${item.score ? `<div class="score"><span class="value">${item.score}</span></div>` : ''}
            ${item.date ? `<div class="meta">${item.date}</div>` : ''}
            ${tagsHtml ? `<div class="tags has-addons">${tagsHtml}</div>` : ''}
          </a>
        </div>
      `;
    })
    .join('\n');

  return `<!doctype html><html><head><title>JavDB Fictional</title></head><body>
    <div class="movie-list h cols-4">${cards}</div>
    <nav class="pagination"><a class="pagination-next" disabled>下一頁</a></nav>
  </body></html>`;
}

function renderJavBusPage(
  items: Array<{
    href: string;
    code: string;
    title: string;
    date?: string;
  }>,
): string {
  const cards = items
    .map(
      (item) => `
        <div class="item">
          <a class="movie-box" href="${item.href}">
            <div class="photo-frame"><img src="/pics/mock.jpg" title="${item.title}"></div>
            <div class="photo-info">
              <span>${item.title}<br><date>${item.code}</date>${item.date ? ` / <date>${item.date}</date>` : ''}</span>
            </div>
          </a>
        </div>
      `,
    )
    .join('\n');
  return `<!doctype html><html><head><title>JavBus Fictional</title></head><body>
    <div id="waterfall">${cards}</div>
    <ul class="pagination"><li class="active"><a href="#">1</a></li></ul>
  </body></html>`;
}

function renderJavMenuRankingPage(
  items: Array<{
    href: string;
    code: string;
    title: string;
    rank: number;
    date?: string;
  }>,
): string {
  const cards = items
    .map(
      (item) => `
        <div class="card">
          <span class="badge-rank">${item.rank}</span>
          <div class="card-body">
            <a href="${item.href}" title="${item.title}">${item.code}</a>
            <p class="card-text" title="${item.title}">${item.title}</p>
            ${item.date ? `<p class="card-text">${item.date}</p>` : ''}
          </div>
        </div>
      `,
    )
    .join('\n');
  return `<!doctype html><html><head><title>JavMenu Fictional Ranking</title></head><body>
    <div class="row">${cards}</div>
  </body></html>`;
}

// -----------------------------------------------------------------------------
// Fake Telegram Adapter (offline broadcast channel fixture for cross-site dedup)
// -----------------------------------------------------------------------------

function makeFakeTelegramMessage(spec: {
  id: number;
  channelBareId: number;
  text: string;
  entities?: tl.TypeMessageEntity[];
  dateSec?: number;
}): Message {
  const peers = new PeersIndex();
  const raw = {
    _: 'message',
    id: spec.id,
    peerId: { _: 'peerChannel', channelId: spec.channelBareId },
    date: spec.dateSec ?? 1_765_600_000,
    message: spec.text,
    ...(spec.entities ? { entities: spec.entities } : {}),
  } as unknown as tl.RawMessage;
  return new Message(raw, peers);
}

class FakeTelegramClientAdapter implements TelegramClientAdapter {
  public readonly sessionDbPath: string;
  private authorizedUser: TelegramAuthorizedUser | null = null;
  private readonly messagesByPeer: Map<string, { bareId: number; username: string; title: string; messages: Message[] }>;

  public constructor(
    options: TelegramClientFactoryOptions,
    channels: Array<{ bareId: number; username: string; title: string; messages: Message[] }>,
  ) {
    this.sessionDbPath = options.sessionDbPath;
    this.messagesByPeer = new Map();
    for (const ch of channels) {
      this.messagesByPeer.set(ch.username.toLowerCase(), ch);
    }
  }

  public async prepare(): Promise<void> {
    if (fs.existsSync(this.sessionDbPath)) {
      this.authorizedUser = { userId: 888001, username: 'fictional_tg_user' };
    }
  }

  public async isAuthorized(): Promise<TelegramAuthorizedUser | null> {
    return this.authorizedUser;
  }

  public async sendCode(): Promise<TelegramSendCodeResult> {
    return {
      kind: 'code_sent',
      phoneCodeHash: 'fictional_code_hash',
      deliveryType: 'app',
      length: 5,
    };
  }

  public async signIn(): Promise<TelegramAuthorizedUser> {
    this.authorizedUser = { userId: 888001, username: 'fictional_tg_user' };
    return this.authorizedUser;
  }

  public async getPasswordHint(): Promise<string | null> {
    return null;
  }

  public async checkPassword(): Promise<TelegramAuthorizedUser> {
    this.authorizedUser = { userId: 888001, username: 'fictional_tg_user' };
    return this.authorizedUser;
  }

  public async clearAuth(): Promise<void> {
    this.authorizedUser = null;
  }

  public async resolveChannel(peer: string | number): Promise<TelegramResolvedChannel> {
    const key = typeof peer === 'string' ? peer.toLowerCase() : String(peer);
    const ch = this.messagesByPeer.get(key);
    if (!ch) {
      throw new Error(`Channel not found: ${key}`);
    }
    const markedNum = Number(`-100${ch.bareId}`);
    return {
      peerId: markedNum,
      markedId: String(markedNum),
      title: ch.title,
      username: ch.username,
      inputPeer: { bareId: ch.bareId },
      entityKind: 'broadcast_channel',
    };
  }

  public async getHistoryPage(
    inputPeer: unknown,
    params: { limit: number; offsetId: number },
  ): Promise<Message[]> {
    const bareId = (inputPeer as { bareId?: number })?.bareId ?? -1;
    const ch = Array.from(this.messagesByPeer.values()).find(
      (c) => c.bareId === bareId,
    );
    if (!ch) {
      return [];
    }
    const filtered =
      params.offsetId > 0
        ? ch.messages.filter((m) => m.id < params.offsetId)
        : ch.messages;
    return filtered.slice(0, params.limit);
  }

  public async saveSession(): Promise<void> {
    fs.mkdirSync(path.dirname(this.sessionDbPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(this.sessionDbPath, JSON.stringify({ user: this.authorizedUser }), {
      mode: 0o600,
    });
  }

  public async destroy(): Promise<void> {
    // no-op
  }
}

// -----------------------------------------------------------------------------
// 1. Static Registration, Purity & Empty-DB Zero-Process Guarantee
// -----------------------------------------------------------------------------

describe('Stage 3: 20-source registry, static purity & empty-DB startup', () => {
  const EXPECTED_BUILTIN_IDS = [
    'telegram',
    'mangadex',
    'gigaviewer',
    'bangumi',
    'suwayomi',
    'exhentai',
    'ehentai',
    'jm',
    'javdb',
    'javbus',
    'javmenu',
    'fanza',
    'fc2',
    'mgstage',
    '1pondo',
    '10musume',
    'pacopacomama',
    'caribbeancom',
    'catalog',
    'bulletin',
  ] as const;

  it('exports all 20 built-in descriptors cleanly with zero runtime/mtcute/cheerio/shared transitive imports across index.ts and all descriptor files', () => {
    const repoRoot = path.resolve(import.meta.dirname, '..');
    const sourcesSrcDir = path.join(repoRoot, 'packages/sources/src');
    const indexSrc = fs.readFileSync(
      path.join(sourcesSrcDir, 'index.ts'),
      'utf8',
    );
    expect(indexSrc).not.toMatch(/runtime/i);
    expect(indexSrc).not.toMatch(/cheerio/i);
    expect(indexSrc).not.toMatch(/@mtcute/i);
    expect(indexSrc).not.toMatch(/parser\.js/);
    expect(indexSrc).not.toMatch(/from\s+['"]\.\/shared/);

    // Guard against transitive runtime/cheerio/@mtcute/shared pollution via any descriptor file
    const descriptorFiles: string[] = [];
    for (const dirent of fs.readdirSync(sourcesSrcDir, { withFileTypes: true })) {
      if (!dirent.isDirectory()) continue;
      for (const filename of ['descriptor.ts', 'descriptors.ts']) {
        const candidate = path.join(sourcesSrcDir, dirent.name, filename);
        if (fs.existsSync(candidate)) {
          descriptorFiles.push(candidate);
        }
      }
    }
    expect(descriptorFiles.length).toBeGreaterThanOrEqual(14);
    for (const filePath of descriptorFiles) {
      const relPath = path.relative(repoRoot, filePath);
      const src = fs.readFileSync(filePath, 'utf8');
      const code = src
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/[^\n]*/g, '');

      expect(
        code,
        `${relPath} must not contain dynamic import(), require(), or ../shared / cheerio / @mtcute / runtime / parser imports`,
      ).not.toMatch(
        /\b(?:require|import)\s*\(|\.\.\/shared|cheerio|@mtcute|runtime\.js|parser\.js/i,
      );

      // Disallow side-effect imports (e.g. `import '...'`)
      expect(
        code,
        `${relPath} must not contain side-effect imports`,
      ).not.toMatch(/\bimport\s+['"]/);

      // Every import/export-from in static descriptor files must be type-only from '@shiome/shared'
      const fromMatches = Array.from(
        code.matchAll(
          /\b(import|export)\s+(type\s+)?[\s\S]*?\bfrom\s+['"]([^'"]+)['"]/g,
        ),
      );
      for (const match of fromMatches) {
        const keyword = match[1];
        const isTypeOnly = Boolean(match[2]);
        const spec = match[3]!;
        expect(
          spec,
          `${relPath} imports disallowed module "${spec}"`,
        ).toBe('@shiome/shared');
        if (keyword === 'import') {
          expect(
            isTypeOnly,
            `${relPath} must only use \`import type\` from '${spec}'`,
          ).toBe(true);
        }
      }
    }

    expect(BUILTIN_SOURCES).toHaveLength(20);
    expect(BUILTIN_SOURCES.map((s) => s.id)).toEqual([...EXPECTED_BUILTIN_IDS]);
    expect(listRegisteredSourceIds()).toEqual([...EXPECTED_BUILTIN_IDS]);
    expect([...BUILTIN_RUNTIME_IDS]).toEqual([...EXPECTED_BUILTIN_IDS]);

    // Verify all named descriptor exports exist and match SourceDescriptorSchema
    const namedReal = [
      TELEGRAM_SOURCE_DESCRIPTOR,
      MANGADEX_SOURCE_DESCRIPTOR,
      GIGAVIEWER_SOURCE_DESCRIPTOR,
      BANGUMI_SOURCE_DESCRIPTOR,
      SUWAYOMI_SOURCE_DESCRIPTOR,
      EXHENTAI_SOURCE_DESCRIPTOR,
      EHENTAI_SOURCE_DESCRIPTOR,
      JM_SOURCE_DESCRIPTOR,
      JAVDB_SOURCE_DESCRIPTOR,
      JAVBUS_SOURCE_DESCRIPTOR,
      JAVMENU_SOURCE_DESCRIPTOR,
      FANZA_SOURCE_DESCRIPTOR,
      FC2_SOURCE_DESCRIPTOR,
      MGSTAGE_SOURCE_DESCRIPTOR,
      ONEPONDO_SOURCE_DESCRIPTOR,
      TENMUSUME_SOURCE_DESCRIPTOR,
      PACOPACOMAMA_SOURCE_DESCRIPTOR,
      CARIBBEANCOM_SOURCE_DESCRIPTOR,
    ];
    expect(namedReal).toHaveLength(18);
    for (const desc of BUILTIN_SOURCES) {
      expect(() => SourceDescriptorSchema.parse(desc)).not.toThrow();
    }
    expect(BUILTIN_SOURCES.filter((s) => !s.is_fictional)).toHaveLength(18);
    expect(BUILTIN_SOURCES.filter((s) => s.is_fictional)).toHaveLength(2);
    expect(
      BUILTIN_SOURCES.filter((s) => s.category === 'manga').map((s) => s.id),
    ).toEqual(['mangadex', 'gigaviewer', 'bangumi', 'suwayomi']);

    // Every registered built-in ID instantiates cleanly with zero test config
    for (const id of EXPECTED_BUILTIN_IDS) {
      const rt = createSourceRuntime(id);
      expect(rt.id).toBe(id);
    }
  });

  it('starts on an empty DB with all 20 sources (18 real + 2 fictional), 0 subscriptions, and 0 spawned workers across all read-only endpoints', async () => {
    const stateDir = makePrivateTempDir();
    const shiome = await createTrackedApp({ stateDir });
    const { url } = await shiome.start();

    const health = await httpJson<HealthResponse>(url, 'GET', '/api/health');
    expect(health.status).toBe(200);
    expect(health.data.ok).toBe(true);
    expect(health.data.security).toEqual({
      auth_loopback_only: false,
      request_is_loopback: true,
      auth_allowed: true,
    });

    const sources = await httpJson<SourcesListResponse>(url, 'GET', '/api/sources');
    expect(sources.status).toBe(200);
    expect(sources.data.sources).toHaveLength(20);
    expect(sources.data.sources.map((s) => s.descriptor.id)).toEqual([
      ...EXPECTED_BUILTIN_IDS,
    ]);
    const mangaSources = sources.data.sources.filter(
      (s) => s.descriptor.category === 'manga',
    );
    expect(mangaSources.map((s) => s.descriptor.id)).toEqual([
      'mangadex',
      'gigaviewer',
      'bangumi',
      'suwayomi',
    ]);
    for (const s of sources.data.sources) {
      expect(s.process_state).toBe('stopped');
      expect(s.subscription_count).toBe(0);
      expect(s.query_count).toBe(0);
    }

    const subs = await httpJson<SubscriptionsListResponse>(url, 'GET', '/api/subscriptions');
    expect(subs.status).toBe(200);
    expect(subs.data.subscriptions).toEqual([]);

    const inbox = await httpJson<InboxResponse>(url, 'GET', '/api/inbox?filter=all');
    expect(inbox.status).toBe(200);
    expect(inbox.data.total).toBe(0);

    const readonly = await httpJson<ReadonlySummaryResponse>(
      url,
      'GET',
      '/api/readonly/summary',
    );
    expect(readonly.status).toBe(200);
    expect(readonly.data.counts.all).toBe(0);
    expect(readonly.data.queries).toEqual([]);

    const runtime = await httpJson<RuntimeStatusResponse>(url, 'GET', '/api/runtime');
    expect(runtime.status).toBe(200);
    expect(runtime.data.ordinary_pool.used_slots).toBe(0);
    expect(runtime.data.dedicated_processes).toEqual([]);
    expect(runtime.data.active_refreshes).toEqual([]);
  });

  it('ignores base_url_overrides in createSourceRuntime unless allow_loopback_for_tests is strictly true', async () => {
    let hitCount = 0;
    const srv = await startLoopbackServer((_req, res) => {
      hitCount += 1;
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html><body>should not be reached</body></html>');
    });

    // Without allow_loopback_for_tests: true, base_url_overrides MUST be ignored.
    const rt = createSourceRuntime('ehentai', {
      config: {
        base_url_overrides: { ehentai: srv.baseUrl },
      },
    });
    // Use an already-aborted signal so zero real external request is ever attempted
    const controller = new AbortController();
    controller.abort('test-no-network');
    const res = await rt.refresh(
      {
        mode: 'baseline',
        kind: 'toplist',
        account_ref: null,
        params: { tl: '15', limit_pages: 1 },
        checkpoint: null,
      },
      {
        stateDir: makePrivateTempDir(),
        signal: controller.signal,
        reportAccountStatus: () => undefined,
        emitPage: async () => undefined,
      },
    );
    expect(res).toMatchObject({ type: 'error', code: 'cancelled' });
    expect(hitCount).toBe(0);
  });
});

// -----------------------------------------------------------------------------
// 2. Real Child Process Pool + SQLite Cross-Site Dedup: E-Hentai + ExHentai + Telegram
// -----------------------------------------------------------------------------

describe('Stage 3 E2E: Comic & Channel cross-site dedup (ehentai + exhentai + telegram)', () => {
  it('merges ehentai toplist, authenticated exhentai search (0600 cookie, zero web leak), and telegram broadcast channel on ehentai.gallery:<gid> while keeping telegra.ph relay-only messages separate', async () => {
    const FAKE_MEMBER_ID = '9123456';
    const FAKE_PASS_HASH = 'deadbeefcafebabe0123456789abcdef';
    const FAKE_IGNEOUS = 'fictionaligneous7788';
    const EXPECTED_COOKIE = `ipb_member_id=${FAKE_MEMBER_ID}; ipb_pass_hash=${FAKE_PASS_HASH}; igneous=${FAKE_IGNEOUS}`;

    const observedEhUrls: string[] = [];
    const observedExRequests: Array<{ url: string; cookie: string | undefined }> = [];

    const ehServer = await startLoopbackServer((req, res) => {
      const url = req.url ?? '/';
      observedEhUrls.push(url);
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        renderEhentaiTableHtml(ehServer.baseUrl, [
          {
            gid: '2900101',
            token: 'a1b2c3d4e5',
            title: '[Fictional Harbor] Tidal Compendium Vol.1',
            tags: ['language:chinese', 'misc:full color'],
          },
          {
            gid: '2900102',
            token: '1122334455',
            title: '[Fictional Reef] Beacon Guide',
          },
        ]),
      );
    });

    const exServer = await startLoopbackServer((req, res) => {
      const url = req.url ?? '/';
      const cookie = req.headers.cookie;
      observedExRequests.push({ url, cookie });
      if (cookie !== EXPECTED_COOKIE) {
        // Sad Panda image/* for unauthenticated requests
        res.writeHead(200, { 'content-type': 'image/gif' });
        res.end(Buffer.from('GIF89a', 'ascii'));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        renderEhentaiTableHtml(exServer.baseUrl, [
          {
            gid: '2900101',
            token: '9988776655',
            title: '[Fictional Harbor] Tidal Compendium Vol.1 (EX)',
            tags: ['language:chinese'],
          },
        ]),
      );
    });

    const stateDir = makePrivateTempDir();
    const shiome = await createTrackedApp({
      stateDir,
      poolOptions: {
        ordinaryMaxSlots: 3,
        workerConfig: {
          allow_loopback_for_tests: true,
          base_url_overrides: {
            ehentai: ehServer.baseUrl,
            exhentai: exServer.baseUrl,
          },
        },
      },
    });
    const { url } = await shiome.start();

    // 1) Authorize ExHentai over loopback 3-step flow (real child worker process!)
    const s1 = await httpJson<AuthResponse>(
      url,
      'POST',
      '/api/sources/exhentai/auth/start',
      { account_ref: 'ex-demo' },
    );
    expect(s1.status).toBe(200);
    expect(s1.data.step.step_id).toBe('ipb_member_id');

    const s2 = await httpJson<AuthResponse>(
      url,
      'POST',
      `/api/sources/exhentai/auth/${s1.data.step.session_id}/submit`,
      { input: FAKE_MEMBER_ID },
    );
    expect(s2.status).toBe(200);
    expect(s2.data.step.step_id).toBe('ipb_pass_hash');
    expect(s2.data.step.input_type).toBe('password');
    expect(s2.raw).not.toContain(FAKE_MEMBER_ID);

    const s3 = await httpJson<AuthResponse>(
      url,
      'POST',
      `/api/sources/exhentai/auth/${s1.data.step.session_id}/submit`,
      { input: FAKE_PASS_HASH },
    );
    expect(s3.status).toBe(200);
    expect(s3.data.step.step_id).toBe('igneous');
    expect(s3.data.step.input_type).toBe('password');
    expect(s3.raw).not.toContain(FAKE_PASS_HASH);

    const s4 = await httpJson<AuthResponse>(
      url,
      'POST',
      `/api/sources/exhentai/auth/${s1.data.step.session_id}/submit`,
      { input: FAKE_IGNEOUS },
    );
    expect(s4.status).toBe(200);
    expect(s4.data.step.status).toBe('ready');
    expect(s4.data.account.auth_status).toBe('ready');
    expect(s4.raw).not.toContain(FAKE_MEMBER_ID);
    expect(s4.raw).not.toContain(FAKE_PASS_HASH);
    expect(s4.raw).not.toContain(FAKE_IGNEOUS);

    // Verify 0o600 local credential file permissions on disk
    const credStore = new LocalCredentialStore(stateDir);
    const credPath = credStore.getCredentialPath('exhentai', 'ex-demo');
    expect(fs.statSync(credPath).mode & 0o777).toBe(0o600);

    // 2) Create E-Hentai yesterday toplist & ExHentai search subscriptions
    const subEh = (
      await httpJson<SubscriptionResponse>(url, 'POST', '/api/subscriptions', {
        name: 'E-Hentai 昨日榜',
        interval_s: 3600,
        queries: [
          {
            source_id: 'ehentai',
            kind: 'toplist',
            params: { tl: '15', limit_pages: 1 },
          },
        ],
      })
    ).data.subscription;

    const subEx = (
      await httpJson<SubscriptionResponse>(url, 'POST', '/api/subscriptions', {
        name: 'ExHentai 里站搜索',
        interval_s: 3600,
        queries: [
          {
            source_id: 'exhentai',
            account_ref: 'ex-demo',
            kind: 'search',
            params: { keyword: 'language:chinese', limit_pages: 1 },
          },
        ],
      })
    ).data.subscription;

    // 3) Complete empty baseline? First run establishes baseline; let's trigger incremental after a baseline
    //    or directly verify merged work + shared read on incremental hits.
    //    Complete a baseline first by making server return empty? No, simpler: run refresh on subEh & subEx
    //    (baseline produces baseline=true works; then trigger mark-read or run incremental via a new work).
    //    Wait: to test unread + shared read cleanly, let's first complete empty baselines on the two queries,
    //    then run real child-process pool refreshes!
    for (const qId of [subEh.queries[0]!.id, subEx.queries[0]!.id]) {
      const claim = shiome.repo.claimRefresh(qId, { manual: true, now: Date.now() - 5000 });
      expect(claim.ok).toBe(true);
      if (!claim.ok) throw new Error('expected baseline claim');
      shiome.repo.commitBatch(
        claim.refreshId,
        { type: 'page', number: 1, scanned: 0, items: [] },
        Date.now() - 4900,
      );
      shiome.repo.completeRefresh(
        claim.refreshId,
        { type: 'done', coverage: 'window', checkpoint: null },
        Date.now() - 4800,
      );
    }

    // Trigger BOTH real child-process pool refreshes!
    const trigEh = await httpJson<TriggerSubscriptionRefreshResponse>(
      url,
      'POST',
      `/api/subscriptions/${subEh.id}/refresh`,
    );
    const trigEx = await httpJson<TriggerSubscriptionRefreshResponse>(
      url,
      'POST',
      `/api/subscriptions/${subEx.id}/refresh`,
    );
    expect(trigEh.status).toBe(200);
    expect(trigEx.status).toBe(200);
    await shiome.pool.waitForIdle();

    expect(observedEhUrls.some((u) => u.startsWith('/toplist.php?tl=15'))).toBe(true);
    expect(observedExRequests.some((r) => r.url.includes('f_search=language%3Achinese'))).toBe(
      true,
    );

    // Verify 2900101 merged into 1 work with 2 hits (ehentai + exhentai) and stripped token!
    const inboxMerged = await httpJson<InboxResponse>(url, 'GET', '/api/inbox?filter=all');
    expect(inboxMerged.status).toBe(200);
    const sharedWorks = inboxMerged.data.items.filter((w) =>
      w.keys.some((k) => k.namespace === 'ehentai.gallery' && k.value === '2900101'),
    );
    expect(sharedWorks).toHaveLength(1);
    const mergedGallery = sharedWorks[0]!;
    expect(mergedGallery.is_unread).toBe(true);
    expect(mergedGallery.hits).toHaveLength(2);
    expect(mergedGallery.hits.map((h) => h.source_id).sort()).toEqual([
      'ehentai',
      'exhentai',
    ]);
    // Gallery tokens MUST NOT leak into keys or metadata
    expect(JSON.stringify(mergedGallery.keys)).not.toContain('a1b2c3d4e5');
    expect(JSON.stringify(mergedGallery.keys)).not.toContain('9988776655');

    // Mark read via API -> shared read across BOTH ehentai and exhentai views!
    const markRes = await httpJson<WorkActionResponse>(
      url,
      'POST',
      `/api/works/${mergedGallery.id}/read`,
    );
    expect(markRes.status).toBe(200);
    expect(markRes.data.work.is_unread).toBe(false);

    const exView = await httpJson<InboxResponse>(
      url,
      'GET',
      `/api/inbox?filter=all&source_id=exhentai`,
    );
    expect(exView.data.items).toHaveLength(1);
    expect(exView.data.items[0]!.id).toBe(mergedGallery.id);
    expect(exView.data.items[0]!.is_unread).toBe(false);

    // Web endpoints MUST NEVER leak ExHentai cookies anywhere!
    const leakChecks = await Promise.all([
      httpJson(url, 'GET', '/api/sources'),
      httpJson(url, 'GET', '/api/inbox?filter=all'),
      httpJson(url, 'GET', '/api/subscriptions'),
      httpJson(url, 'GET', '/api/runtime'),
      httpJson(url, 'GET', '/api/readonly/summary'),
    ]);
    for (const check of leakChecks) {
      expect(check.raw).not.toContain(FAKE_MEMBER_ID);
      expect(check.raw).not.toContain(FAKE_PASS_HASH);
      expect(check.raw).not.toContain(FAKE_IGNEOUS);
    }

    // 4) Drive TelegramSourceRuntime with FakeTelegramClientAdapter into the SAME ShiomeRepository:
    //    - Msg #101 links directly to exhentai.org/g/2900101/<token>/ -> merges into mergedGallery (3 hits total) & preserves shared read!
    //    - Msg #100 has ONLY a telegra.ph relay link -> stays separate work, NEVER wrongly merged!
    const tgChannelBareId = 2000123456;
    const directUrl = 'https://exhentai.org/g/2900101/fedcba9876/';
    const directText = `今日精选 #汉化 推荐画廊：Tidal Compendium ${directUrl}`;
    const relayText =
      '合集速览（仅中转链接，待手动查看）：https://telegra.ph/Fictional-Tidal-Relay-12-13';

    const fakeChannel = {
      bareId: tgChannelBareId,
      username: 'fictional_gallery_feed',
      title: '虚构画廊速报频道',
      messages: [
        makeFakeTelegramMessage({
          id: 101,
          channelBareId: tgChannelBareId,
          text: directText,
          entities: [
            {
              _: 'messageEntityTextUrl',
              offset: directText.indexOf('Tidal Compendium'),
              length: 'Tidal Compendium'.length,
              url: directUrl,
            },
          ],
        }),
        makeFakeTelegramMessage({
          id: 100,
          channelBareId: tgChannelBareId,
          text: relayText,
        }),
      ],
    };

    const tgRuntime = new TelegramSourceRuntime({
      clientFactory: (opts) => new FakeTelegramClientAdapter(opts, [fakeChannel]),
    });

    // Authorize fake Telegram account cleanly (writes 0600 credentials + session.db)
    const tgBaseCtx = {
      stateDir,
      reportAccountStatus: (
        accountRef: string,
        status: 'ready' | 'auth_required' | 'confirmation_required',
      ) => {
        shiome.repo.upsertAccountAuthStatus('telegram', accountRef, status);
      },
    };
    const tgStart = await tgRuntime.authStart(
      { session_id: 'tg-e2e-1', account_ref: 'tg-demo' },
      tgBaseCtx,
    );
    expect(tgStart.step_id).toBe('api_id');
    await tgRuntime.authSubmit(
      { session_id: 'tg-e2e-1', account_ref: 'tg-demo', input: '24681357' },
      tgBaseCtx,
    );
    await tgRuntime.authSubmit(
      {
        session_id: 'tg-e2e-1',
        account_ref: 'tg-demo',
        input: '0123456789abcdef0123456789abcdef',
      },
      tgBaseCtx,
    );
    await tgRuntime.authSubmit(
      { session_id: 'tg-e2e-1', account_ref: 'tg-demo', input: '+8613800138000' },
      tgBaseCtx,
    );
    const tgReady = await tgRuntime.authSubmit(
      { session_id: 'tg-e2e-1', account_ref: 'tg-demo', input: '54321' },
      tgBaseCtx,
    );
    expect(tgReady.status).toBe('ready');

    const subTg = (
      await httpJson<SubscriptionResponse>(url, 'POST', '/api/subscriptions', {
        name: 'Telegram 画廊频道',
        interval_s: 3600,
        queries: [
          {
            source_id: 'telegram',
            account_ref: 'tg-demo',
            kind: 'channel',
            params: {
              channel: '@fictional_gallery_feed',
              include_text_only: true,
              max_pages: 2,
              page_size: 50,
            },
          },
        ],
      })
    ).data.subscription;
    const tgQueryId = subTg.queries[0]!.id;

    // Complete empty baseline first so the next Telegram refresh is incremental
    const tgBaseClaim = shiome.repo.claimRefresh(tgQueryId, { manual: true });
    expect(tgBaseClaim.ok).toBe(true);
    if (!tgBaseClaim.ok) throw new Error('expected tg baseline claim');
    shiome.repo.commitBatch(tgBaseClaim.refreshId, {
      type: 'page',
      number: 1,
      scanned: 0,
      items: [],
    });
    shiome.repo.completeRefresh(tgBaseClaim.refreshId, {
      type: 'done',
      coverage: 'end',
      checkpoint: { after_id: '90' },
    });

    // Execute real TelegramSourceRuntime.refresh -> commit directly into ShiomeRepository
    const tgIncClaim = shiome.repo.claimRefresh(tgQueryId, { manual: true });
    expect(tgIncClaim.ok).toBe(true);
    if (!tgIncClaim.ok) throw new Error('expected tg incremental claim');
    const tgRefreshRes = await tgRuntime.refresh(
      {
        mode: 'incremental',
        kind: 'channel',
        account_ref: 'tg-demo',
        params: {
          channel: '@fictional_gallery_feed',
          include_text_only: true,
          max_pages: 2,
          page_size: 50,
        },
        checkpoint: { after_id: '90' },
      },
      {
        ...tgBaseCtx,
        signal: new AbortController().signal,
        emitPage: async (batch) => {
          const commit = shiome.repo.commitBatch(tgIncClaim.refreshId, {
            type: 'page',
            ...batch,
          });
          expect(commit.ok).toBe(true);
        },
      },
    );
    expect(tgRefreshRes.type).toBe('done');
    if (tgRefreshRes.type === 'done') {
      shiome.repo.completeRefresh(tgIncClaim.refreshId, tgRefreshRes);
    }
    await tgRuntime.shutdown();

    // Verify cross-site SQLite result:
    // 1) ehentai.gallery:2900101 now has 3 hits (ehentai + exhentai + telegram) and stays READ!
    const inboxAfterTg = await httpJson<InboxResponse>(url, 'GET', '/api/inbox?filter=all');
    const gallery2900101 = inboxAfterTg.data.items.filter((w) =>
      w.keys.some((k) => k.namespace === 'ehentai.gallery' && k.value === '2900101'),
    );
    expect(gallery2900101).toHaveLength(1);
    expect(gallery2900101[0]!.id).toBe(mergedGallery.id);
    expect(gallery2900101[0]!.hits.map((h) => h.source_id).sort()).toEqual([
      'ehentai',
      'exhentai',
      'telegram',
    ]);
    expect(gallery2900101[0]!.is_unread).toBe(false);

    // 2) telegra.ph relay-only message stays a SEPARATE unread work with match_kind='relay_only' & relay_urls!
    const relayWorks = inboxAfterTg.data.items.filter((w) =>
      w.hits.some(
        (h) =>
          h.source_id === 'telegram' &&
          h.metadata?.match_kind === 'relay_only',
      ),
    );
    expect(relayWorks).toHaveLength(1);
    expect(relayWorks[0]!.id).not.toBe(mergedGallery.id);
    expect(relayWorks[0]!.keys).toEqual([]);
    expect(relayWorks[0]!.hits[0]!.metadata?.relay_urls).toEqual([
      'https://telegra.ph/Fictional-Tidal-Relay-12-13',
    ]);
    expect(shiome.db.checkIntegrity()).toBe(true);
  });
});

// -----------------------------------------------------------------------------
// 3. Real Child Process Pool + SQLite Cross-Site Dedup: AV Core + FANZA + FC2 + Studios
// -----------------------------------------------------------------------------

describe('Stage 3 E2E: AV cross-site dedup & studio ranking/catalog separation via real child processes', () => {
  it('merges javdb (tags cN + ranking), javbus, fanza (verified GraphQL CID ssis00001), and javmenu (.badge-rank) on av.code:SSIS-001 with shared read, merges javdb+fc2 on fc2.ppv:4567890, and keeps studio ranking/catalog distinct', async () => {
    const observedJavDbUrls: string[] = [];
    const observedFanzaBodies: Array<{ query: string; variables: Record<string, unknown> }> = [];

    const javdbServer = await startLoopbackServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      observedJavDbUrls.push(`${url.pathname}${url.search}`);
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });

      if (url.pathname === '/tags') {
        res.end(
          renderJavDbPage([
            {
              vid: 'JdbSsis001',
              code: 'SSIS-001',
              title: '虚构多标签合集作品 SSIS-001',
              score: '4.62分, 由310人評價',
              date: '2026-12-12',
              tags: ['含中字'],
            },
          ]),
        );
        return;
      }
      if (url.pathname === '/rankings/movies' && url.searchParams.get('t') === 'fc2') {
        res.end(
          renderJavDbPage([
            {
              vid: 'JdbFc24567890',
              code: 'FC2-4567890',
              title: '虚构 JavDB FC2 榜单作品',
              score: '4.40分, 由85人評價',
              date: '2026-12-12',
            },
          ]),
        );
        return;
      }
      if (url.pathname === '/rankings/movies') {
        res.end(
          renderJavDbPage([
            {
              vid: 'JdbSsis001',
              code: 'SSIS-001',
              title: '虚构 JavDB 日榜第一 SSIS-001',
              score: '4.62分, 由310人評價',
              date: '2026-12-12',
            },
          ]),
        );
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });

    const javbusServer = await startLoopbackServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        renderJavBusPage([
          {
            href: `${javbusServer.baseUrl}/SSIS-001`,
            code: 'SSIS-001',
            title: '虚构 JavBus 新作 SSIS-001',
            date: '2026-12-12',
          },
        ]),
      );
    });

    const javmenuServer = await startLoopbackServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        renderJavMenuRankingPage([
          {
            href: '/zh/ssis-001',
            code: 'SSIS-001',
            title: '虚构 JavMenu 日榜第一 SSIS-001',
            rank: 1,
            date: '2026-12-12',
          },
        ]),
      );
    });

    const fanzaServer = await startLoopbackServer(async (req, res) => {
      const rawBody = await readRequestBody(req);
      const parsed = JSON.parse(rawBody || '{}') as {
        query: string;
        variables: Record<string, unknown>;
      };
      observedFanzaBodies.push(parsed);
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          data: {
            ppvContentRanking: {
              items: [
                {
                  id: 'ssis00001',
                  rank: 1,
                  content: {
                    title: '虚构 FANZA 销量日榜第一 ssis00001',
                    actresses: [{ name: '虚构女优甲' }],
                  },
                },
              ],
            },
          },
        }),
      );
    });

    const fc2Server = await startLoopbackServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/ranking/article/daily') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><body>
          <div class="c-rankbox-100">
            <a class="c-ranklist-110" href="/article_search.php?id=4567890">
              <div class="c-ranklabel-100">1位</div>
              <div class="c-ranklist-110_info">
                <h3>虚构 FC2 销量日榜第一</h3>
                <div class="c-ranklist-110_own">虚构卖家A</div>
              </div>
            </a>
          </div>
        </body></html>`);
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });

    const onePondoServer = await startLoopbackServer((req, res) => {
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      if (pathname === '/dyn/phpauto/movie_lists/list_weekly_0.json') {
        res.end(
          JSON.stringify({
            Rows: [
              {
                MovieID: '011525_001',
                Title: '虚构一本道周榜第一',
                Release: '2026-12-12',
                UC: ['24'],
              },
            ],
          }),
        );
        return;
      }
      if (pathname === '/dyn/phpauto/movie_lists/list_newest_0.json') {
        res.end(
          JSON.stringify({
            TotalRows: 2,
            SplitSize: 50,
            Rows: [
              {
                MovieID: '011525_001',
                Title: '虚构一本道目录同作品',
                Release: '2026-12-12',
                UC: ['24'],
              },
              {
                MovieID: '011425_002',
                Title: '虚构一本道目录独有作品',
                Release: '2026-12-11',
                UC: ['24'],
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end('{}');
    });

    const caribServer = await startLoopbackServer((req, res) => {
      const rawUrl = req.url ?? '/';
      if (rawUrl === '/ranking/weekly.html') {
        const html = `<html><head><meta charset="euc-jp"></head><body>
          <div class="is-movie-ranking">
            <a class="entry" href="/moviepages/041025-001/index.html">
              <span class="ranking-number">1</span>
              <span class="meta-title">架空カリビアン週間一位</span>
              <span class="meta-data">2026-12-12</span>
            </a>
          </div>
        </body></html>`;
        res.writeHead(200, { 'content-type': 'text/html; charset=euc-jp' });
        res.end(Buffer.from(encodeEucJpBytes(html)!));
        return;
      }
      if (rawUrl === '/listpages/category12_1.htm') {
        const html = `<html><body>
          <div class="grid is-movie">
            <div class="entry">
              <div class="meta-title"><a href="/moviepages/041025-001/index.html">架空カリビアン分類目録</a></div>
              <span class="meta-data">2026-12-12</span>
            </div>
          </div>
        </body></html>`;
        res.writeHead(200, { 'content-type': 'text/html; charset=euc-jp' });
        res.end(Buffer.from(encodeEucJpBytes(html)!));
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });

    const stateDir = makePrivateTempDir();
    const shiome = await createTrackedApp({
      stateDir,
      poolOptions: {
        ordinaryMaxSlots: 4,
        workerConfig: {
          allow_loopback_for_tests: true,
          base_url_overrides: {
            javdb: javdbServer.baseUrl,
            javbus: javbusServer.baseUrl,
            javmenu: javmenuServer.baseUrl,
            fanza: fanzaServer.baseUrl,
            fc2: fc2Server.baseUrl,
            '1pondo': onePondoServer.baseUrl,
            caribbeancom: caribServer.baseUrl,
          },
        },
      },
    });
    const { url } = await shiome.start();

    const subAv = (
      await httpJson<SubscriptionResponse>(url, 'POST', '/api/subscriptions', {
        name: '跨站 AV 聚合订阅',
        interval_s: 3600,
        queries: [
          {
            source_id: 'javdb',
            kind: 'tags',
            params: {
              section: 'censored',
              c_params: 'c10=1&c1=23&c7=28',
              limit_pages: 1,
            },
          },
          {
            source_id: 'javdb',
            kind: 'ranking',
            params: {
              rank_type: 'movies',
              p: 'daily',
              t: 'censored',
              limit_pages: 1,
            },
          },
          {
            source_id: 'javbus',
            kind: 'latest',
            params: { catalog: 'censored', limit_pages: 1 },
          },
          {
            source_id: 'fanza',
            kind: 'ranking',
            params: { floor: 'av', term: 'daily', limit_pages: 1 },
          },
          {
            source_id: 'javmenu',
            kind: 'ranking',
            params: { category: 'censored', period: 'day', limit_pages: 1 },
          },
          {
            source_id: 'javdb',
            kind: 'ranking',
            params: {
              rank_type: 'movies',
              p: 'daily',
              t: 'fc2',
              limit_pages: 1,
            },
          },
          {
            source_id: 'fc2',
            kind: 'ranking',
            params: { term: 'daily', limit_pages: 1 },
          },
          {
            source_id: '1pondo',
            kind: 'ranking',
            params: { period: 'weekly', limit_pages: 1 },
          },
          {
            source_id: '1pondo',
            kind: 'catalog',
            params: { category_id: '24', limit_chunks: 1 },
          },
          {
            source_id: 'caribbeancom',
            kind: 'ranking',
            params: { period: 'weekly', limit_pages: 1 },
          },
          {
            source_id: 'caribbeancom',
            kind: 'catalog',
            params: { category_id: '12', limit_pages: 1 },
          },
        ],
      })
    ).data.subscription;

    // Complete empty baselines so the real worker refreshes create unread incremental works
    for (const q of subAv.queries) {
      const claim = shiome.repo.claimRefresh(q.id, { manual: true });
      expect(claim.ok).toBe(true);
      if (!claim.ok) throw new Error('expected baseline claim');
      shiome.repo.commitBatch(claim.refreshId, {
        type: 'page',
        number: 1,
        scanned: 0,
        items: [],
      });
      shiome.repo.completeRefresh(claim.refreshId, {
        type: 'done',
        coverage: 'window',
        checkpoint: null,
      });
    }

    // Trigger ALL 11 queries through the real Simplified-C process pool (maxSlots=4 -> tests queueing & fairness too!)
    const trig = await httpJson<TriggerSubscriptionRefreshResponse>(
      url,
      'POST',
      `/api/subscriptions/${subAv.id}/refresh`,
    );
    expect(trig.status).toBe(200);
    expect(trig.data.results).toHaveLength(11);
    await shiome.pool.waitForIdle();

    // Verify all 11 queries succeeded cleanly
    const subsAfter = await httpJson<SubscriptionsListResponse>(
      url,
      'GET',
      '/api/subscriptions',
    );
    for (const q of subsAfter.data.subscriptions[0]!.queries) {
      expect(
        q.last_refresh?.status,
        `Query ${q.source_id}/${q.kind} failed: ${q.last_refresh?.error_code} ${q.last_refresh?.error_message}`,
      ).toBe('ok');
    }

    // Verify JavDB tags query sorted cN parameters stably (`c1=23&c7=28&c10=1`)
    expect(
      observedJavDbUrls.some((u) => u.startsWith('/tags?c1=23&c7=28&c10=1')),
    ).toBe(true);

    // Verify FANZA sent real PPVContentRankingFilterInput schema
    expect(observedFanzaBodies).toHaveLength(1);
    expect(observedFanzaBodies[0]!.query).toContain('PPVContentRankingFilterInput');
    expect(observedFanzaBodies[0]!.variables).toMatchObject({
      filter: { daily: { floor: 'AV' } },
      limit: 20,
      offset: 0,
      amateur: false,
    });

    const inbox = await httpJson<InboxResponse>(url, 'GET', '/api/inbox?filter=all');
    expect(inbox.status).toBe(200);

    // 1) SSIS-001 merged across javdb (tags + ranking), javbus, fanza (ssis00001), javmenu!
    const ssisWorks = inbox.data.items.filter((w) =>
      w.keys.some((k) => k.namespace === 'av.code' && k.value === 'SSIS-001'),
    );
    expect(ssisWorks).toHaveLength(1);
    const ssis = ssisWorks[0]!;
    expect(ssis.is_unread).toBe(true);
    expect(ssis.hits).toHaveLength(5);
    expect(ssis.hits.map((h) => h.source_id).sort()).toEqual([
      'fanza',
      'javbus',
      'javdb',
      'javdb',
      'javmenu',
    ]);
    const javmenuHit = ssis.hits.find((h) => h.source_id === 'javmenu')!;
    expect(javmenuHit.metadata?.rank).toBe(1);
    const fanzaHit = ssis.hits.find((h) => h.source_id === 'fanza')!;
    expect(fanzaHit.metadata?.rank).toBe(1);

    // Shared read across all 4 AV sources!
    await httpJson<WorkActionResponse>(url, 'POST', `/api/works/${ssis.id}/read`);
    for (const srcId of ['javdb', 'javbus', 'fanza', 'javmenu']) {
      const srcInbox = await httpJson<InboxResponse>(
        url,
        'GET',
        `/api/inbox?filter=all&source_id=${srcId}`,
      );
      const found = srcInbox.data.items.find((w) => w.id === ssis.id);
      expect(found, `SSIS-001 missing from ${srcId}`).toBeDefined();
      expect(found!.is_unread).toBe(false);
    }

    // 2) FC2-4567890 merged across javdb (fc2 ranking) + fc2 (daily sales ranking)!
    const fc2Works = inbox.data.items.filter((w) =>
      w.keys.some((k) => k.namespace === 'fc2.ppv' && k.value === '4567890'),
    );
    expect(fc2Works).toHaveLength(1);
    expect(fc2Works[0]!.hits.map((h) => h.source_id).sort()).toEqual([
      'fc2',
      'javdb',
    ]);

    // 3) Studio sources: 1pondo & caribbeancom keep distinct prefixes & separate ranking vs catalog query_kind!
    const pondoShared = inbox.data.items.filter((w) =>
      w.keys.some(
        (k) => k.namespace === 'av.code' && k.value === '1PONDO-011525_001',
      ),
    );
    expect(pondoShared).toHaveLength(1);
    expect(pondoShared[0]!.hits.map((h) => h.query_kind).sort()).toEqual([
      'catalog',
      'ranking',
    ]);

    const pondoCatalogOnly = inbox.data.items.filter((w) =>
      w.keys.some(
        (k) => k.namespace === 'av.code' && k.value === '1PONDO-011425_002',
      ),
    );
    expect(pondoCatalogOnly).toHaveLength(1);
    expect(pondoCatalogOnly[0]!.hits.map((h) => h.query_kind)).toEqual(['catalog']);

    const caribWork = inbox.data.items.filter((w) =>
      w.keys.some(
        (k) => k.namespace === 'av.code' && k.value === 'CARIB-041025-001',
      ),
    );
    expect(caribWork).toHaveLength(1);
    expect(caribWork[0]!.hits.map((h) => h.query_kind).sort()).toEqual([
      'catalog',
      'ranking',
    ]);
    expect(shiome.db.checkIntegrity()).toBe(true);
  });
});

// -----------------------------------------------------------------------------
// 4. LAN Security Boundary & Active Auth Session Redaction (incl. #35 regression)
// -----------------------------------------------------------------------------

describe('Stage 3 E2E: Private-network security boundary & non-loopback auth-session redaction', () => {
  it('blocks non-private peers from telegram/exhentai auth with 403 AUTH_PRIVATE_NETWORK_ONLY (0 workers spawned), allows LAN/Tailscale auth, and redacts active_auth_session & active_auth_session_id from ALL non-loopback peers (LAN/Tailscale/public) across GET /api/sources, PATCH /api/sources/:id, GET /api/runtime, and GET /api/readonly/summary', async () => {
    const ehServer = await startLoopbackServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        renderEhentaiTableHtml(ehServer.baseUrl, [
          {
            gid: '2999001',
            token: 'abcdef1234',
            title: '[LAN Public] Fictional EH Entry',
          },
        ]),
      );
    });

    const javdbServer = await startLoopbackServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        renderJavDbPage([
          {
            vid: 'LanJdb01',
            code: 'ABC-123',
            title: '虚构 LAN JavDB 公开作品',
            date: '2026-12-12',
          },
        ]),
      );
    });

    const stateDir = makePrivateTempDir();
    const shiome = await createTrackedApp({
      stateDir,
      poolOptions: {
        ordinaryMaxSlots: 3,
        workerConfig: {
          allow_loopback_for_tests: true,
          base_url_overrides: {
            ehentai: ehServer.baseUrl,
            javdb: javdbServer.baseUrl,
          },
        },
      },
    });

    const lanAddress = '192.168.1.50';
    const tailscaleV4Address = '100.64.0.50';
    const tailscaleV6Address = 'fd7a:115c:a1e0::50';
    const publicAddress = '203.0.113.10';
    const spoofedHeaders = {
      host: '127.0.0.1:3845',
      'x-forwarded-for': '127.0.0.1, 192.168.1.50',
      'x-real-ip': '100.64.0.1',
      forwarded: 'for=127.0.0.1;proto=https',
    };

    // 1) Non-private auth/start on real account sources (telegram & exhentai) -> HTTP 403 AUTH_PRIVATE_NETWORK_ONLY, ZERO workers spawned!
    for (const deniedAddr of [
      publicAddress,
      '2001:db8::10',
      '::ffff:203.0.113.10',
      '100.128.0.1',
      '172.32.0.1',
    ]) {
      for (const sourceId of ['telegram', 'exhentai'] as const) {
        const res = await shiome.app.inject({
          method: 'POST',
          url: `/api/sources/${sourceId}/auth/start`,
          remoteAddress: deniedAddr,
          headers: { ...spoofedHeaders, 'content-type': 'application/json' },
          payload: { account_ref: 'public-blocked-acc' },
        });
        expect(res.statusCode).toBe(403);
        const body = res.json<ApiErrorResponse>();
        expect(body.error.code).toBe(AUTH_PRIVATE_NETWORK_ONLY_CODE);
        expect(body.error.details).toEqual({
          auth_loopback_only: false,
          request_is_loopback: false,
          auth_allowed: false,
        });
      }
    }
    expect(shiome.pool.getRuntimeStatus(false).ordinary_pool.used_slots).toBe(0);
    expect(shiome.pool.getRuntimeStatus(false).dedicated_processes).toEqual([]);

    // 2) LAN public sources (ehentai + javdb): create subscription & trigger refresh MUST succeed!
    const lanSubRes = await shiome.app.inject({
      method: 'POST',
      url: '/api/subscriptions',
      remoteAddress: lanAddress,
      headers: { 'content-type': 'application/json' },
      payload: {
        name: 'LAN 公开订阅',
        interval_s: 3600,
        queries: [
          { source_id: 'ehentai', kind: 'toplist', params: { tl: '15', limit_pages: 1 } },
          {
            source_id: 'javdb',
            kind: 'ranking',
            params: { rank_type: 'movies', p: 'daily', t: 'censored', limit_pages: 1 },
          },
        ],
      },
    });
    expect(lanSubRes.statusCode).toBe(201);
    const lanSub = lanSubRes.json<SubscriptionResponse>().subscription;

    const lanRefreshRes = await shiome.app.inject({
      method: 'POST',
      url: `/api/subscriptions/${lanSub.id}/refresh`,
      remoteAddress: lanAddress,
    });
    expect(lanRefreshRes.statusCode).toBe(200);
    expect(
      lanRefreshRes
        .json<TriggerSubscriptionRefreshResponse>()
        .results.every((r) => r.outcome === 'started' || r.outcome === 'queued'),
    ).toBe(true);
    await shiome.pool.waitForIdle();

    const lanInbox = await shiome.app.inject({
      method: 'GET',
      url: '/api/inbox?filter=all',
      remoteAddress: lanAddress,
    });
    expect(lanInbox.statusCode).toBe(200);
    expect(lanInbox.json<InboxResponse>().total).toBe(2);

    // 3) #35 regression: Active loopback auth sessions MUST be visible on 127.0.0.1
    //    and completely redacted (null, zero session_id / prompt / hint leak) on non-loopback 192.168.1.50!
    //    Seed account rows as auth_required so GET /api/sources & PATCH /api/sources/:id include the accounts.
    shiome.repo.upsertAccountAuthStatus('telegram', 'tg-local-auth', 'auth_required');
    shiome.repo.upsertAccountAuthStatus('exhentai', 'ex-local-auth', 'auth_required');

    const tgAuthStart = await shiome.app.inject({
      method: 'POST',
      url: '/api/sources/telegram/auth/start',
      remoteAddress: '127.0.0.1',
      headers: { 'content-type': 'application/json' },
      payload: { account_ref: 'tg-local-auth' },
    });
    expect(tgAuthStart.statusCode).toBe(200);
    const tgStep = tgAuthStart.json<AuthResponse>().step;
    expect(tgStep.status).toBe('pending_input');
    expect(tgStep.session_id).toBeTruthy();
    expect(tgStep.hint).toBeTruthy();

    const exAuthStart = await shiome.app.inject({
      method: 'POST',
      url: '/api/sources/exhentai/auth/start',
      remoteAddress: '127.0.0.1',
      headers: { 'content-type': 'application/json' },
      payload: { account_ref: 'ex-local-auth' },
    });
    expect(exAuthStart.statusCode).toBe(200);
    const exStep = exAuthStart.json<AuthResponse>().step;
    expect(exStep.status).toBe('pending_input');
    expect(exStep.session_id).toBeTruthy();
    expect(exStep.hint).toBeTruthy();

    // 3a) Loopback 127.0.0.1 STILL sees active_auth_session & active_auth_session_id
    const localSourcesRes = await shiome.app.inject({
      method: 'GET',
      url: '/api/sources',
      remoteAddress: '127.0.0.1',
    });
    expect(localSourcesRes.statusCode).toBe(200);
    const localSources = localSourcesRes.json<SourcesListResponse>().sources;
    const localTgAcc = localSources
      .find((s) => s.descriptor.id === 'telegram')!
      .accounts.find((a) => a.account_ref === 'tg-local-auth')!;
    const localExAcc = localSources
      .find((s) => s.descriptor.id === 'exhentai')!
      .accounts.find((a) => a.account_ref === 'ex-local-auth')!;
    expect(localTgAcc.active_auth_session?.session_id).toBe(tgStep.session_id);
    expect(localTgAcc.active_auth_session?.hint).toBe(tgStep.hint);
    expect(localExAcc.active_auth_session?.session_id).toBe(exStep.session_id);
    expect(localExAcc.active_auth_session?.hint).toBe(exStep.hint);

    const localPatchEx = await shiome.app.inject({
      method: 'PATCH',
      url: '/api/sources/exhentai',
      remoteAddress: '127.0.0.1',
      headers: { 'content-type': 'application/json' },
      payload: { paused: false },
    });
    expect(localPatchEx.statusCode).toBe(200);
    expect(
      localPatchEx
        .json<SourceResponse>()
        .source.accounts.find((a) => a.account_ref === 'ex-local-auth')!
        .active_auth_session?.session_id,
    ).toBe(exStep.session_id);

    const localRuntimeRes = await shiome.app.inject({
      method: 'GET',
      url: '/api/runtime',
      remoteAddress: '127.0.0.1',
    });
    expect(localRuntimeRes.statusCode).toBe(200);
    const localRuntime = localRuntimeRes.json<RuntimeStatusResponse>();
    expect(
      localRuntime.dedicated_processes.find((s) => s.source_id === 'telegram')
        ?.active_auth_session_id,
    ).toBe(tgStep.session_id);
    expect(
      localRuntime.ordinary_pool.slots.find((s) => s.source_id === 'exhentai')
        ?.active_auth_session_id,
    ).toBe(exStep.session_id);

    // 3b) ALL non-loopback peers (allowed LAN, allowed Tailscale IPv4/ULA, AND blocked public)
    //     MUST receive ZERO session_id / prompt / hint leak across all read/patch endpoints!
    for (const nonLoopbackPeer of [
      lanAddress,
      tailscaleV4Address,
      tailscaleV6Address,
      publicAddress,
    ]) {
      const peerSourcesRes = await shiome.app.inject({
        method: 'GET',
        url: '/api/sources',
        remoteAddress: nonLoopbackPeer,
        headers: spoofedHeaders,
      });
      expect(peerSourcesRes.statusCode).toBe(200);
      const peerSourcesBody = peerSourcesRes.body;
      expect(peerSourcesBody).not.toContain(tgStep.session_id);
      expect(peerSourcesBody).not.toContain(exStep.session_id);
      expect(peerSourcesBody).not.toContain(tgStep.prompt!);
      expect(peerSourcesBody).not.toContain(exStep.prompt!);
      expect(peerSourcesBody).not.toContain(tgStep.hint!);
      expect(peerSourcesBody).not.toContain(exStep.hint!);
      const peerSources = peerSourcesRes.json<SourcesListResponse>().sources;
      const peerTgAcc = peerSources
        .find((s) => s.descriptor.id === 'telegram')!
        .accounts.find((a) => a.account_ref === 'tg-local-auth')!;
      const peerExAcc = peerSources
        .find((s) => s.descriptor.id === 'exhentai')!
        .accounts.find((a) => a.account_ref === 'ex-local-auth')!;
      expect(peerTgAcc.auth_status).toBe('auth_required');
      expect(peerTgAcc.active_auth_session).toBeNull();
      expect(peerExAcc.auth_status).toBe('auth_required');
      expect(peerExAcc.active_auth_session).toBeNull();

      const peerPatchEx = await shiome.app.inject({
        method: 'PATCH',
        url: '/api/sources/exhentai',
        remoteAddress: nonLoopbackPeer,
        headers: { ...spoofedHeaders, 'content-type': 'application/json' },
        payload: { paused: false },
      });
      expect(peerPatchEx.statusCode).toBe(200);
      expect(peerPatchEx.body).not.toContain(exStep.session_id);
      expect(peerPatchEx.body).not.toContain(exStep.prompt!);
      expect(peerPatchEx.body).not.toContain(exStep.hint!);
      expect(
        peerPatchEx
          .json<SourceResponse>()
          .source.accounts.find((a) => a.account_ref === 'ex-local-auth')!
          .active_auth_session,
      ).toBeNull();

      const peerPatchTg = await shiome.app.inject({
        method: 'PATCH',
        url: '/api/sources/telegram',
        remoteAddress: nonLoopbackPeer,
        headers: { ...spoofedHeaders, 'content-type': 'application/json' },
        payload: { paused: false },
      });
      expect(peerPatchTg.statusCode).toBe(200);
      expect(peerPatchTg.body).not.toContain(tgStep.session_id);
      expect(peerPatchTg.body).not.toContain(tgStep.prompt!);
      expect(peerPatchTg.body).not.toContain(tgStep.hint!);
      expect(
        peerPatchTg
          .json<SourceResponse>()
          .source.accounts.find((a) => a.account_ref === 'tg-local-auth')!
          .active_auth_session,
      ).toBeNull();

      const peerRuntimeRes = await shiome.app.inject({
        method: 'GET',
        url: '/api/runtime',
        remoteAddress: nonLoopbackPeer,
        headers: spoofedHeaders,
      });
      expect(peerRuntimeRes.statusCode).toBe(200);
      expect(peerRuntimeRes.body).not.toContain(tgStep.session_id);
      expect(peerRuntimeRes.body).not.toContain(exStep.session_id);
      const peerRuntime = peerRuntimeRes.json<RuntimeStatusResponse>();
      for (const slot of [
        ...peerRuntime.ordinary_pool.slots,
        ...peerRuntime.dedicated_processes,
      ]) {
        expect(slot.active_auth_session_id).toBeNull();
      }

      const peerSummaryRes = await shiome.app.inject({
        method: 'GET',
        url: '/api/readonly/summary',
        remoteAddress: nonLoopbackPeer,
        headers: spoofedHeaders,
      });
      expect(peerSummaryRes.statusCode).toBe(200);
      expect(peerSummaryRes.body).not.toContain(tgStep.session_id);
      expect(peerSummaryRes.body).not.toContain(exStep.session_id);
      expect(peerSummaryRes.body).not.toContain(tgStep.prompt!);
      expect(peerSummaryRes.body).not.toContain(exStep.prompt!);
      expect(peerSummaryRes.body).not.toContain(tgStep.hint!);
      expect(peerSummaryRes.body).not.toContain(exStep.hint!);
      expect(peerSummaryRes.body).not.toContain('active_auth_session');
    }

    // Cleanly cancel loopback sessions before checking private-network real-source auth
    await shiome.app.inject({
      method: 'POST',
      url: `/api/sources/telegram/auth/${tgStep.session_id}/cancel`,
      remoteAddress: '127.0.0.1',
    });
    await shiome.app.inject({
      method: 'POST',
      url: `/api/sources/exhentai/auth/${exStep.session_id}/cancel`,
      remoteAddress: '127.0.0.1',
    });

    // 4) Real account source auth start -> cancel works over LAN & Tailscale, returning progress in step only (account.active_auth_session === null)
    for (const [sourceId, remoteAddr] of [
      ['exhentai', lanAddress],
      ['telegram', tailscaleV4Address],
    ] as const) {
      const startRes = await shiome.app.inject({
        method: 'POST',
        url: `/api/sources/${sourceId}/auth/start`,
        remoteAddress: remoteAddr,
        headers: { 'content-type': 'application/json' },
        payload: { account_ref: `remote-${sourceId}` },
      });
      expect(startRes.statusCode).toBe(200);
      const started = startRes.json<AuthResponse>();
      expect(started.step.status).toBe('pending_input');
      expect(started.account.active_auth_session).toBeNull();

      const cancelRes = await shiome.app.inject({
        method: 'POST',
        url: `/api/sources/${sourceId}/auth/${started.step.session_id}/cancel`,
        remoteAddress: remoteAddr,
      });
      expect(cancelRes.statusCode).toBe(200);
      const cancelled = cancelRes.json<AuthResponse>();
      expect(cancelled.step.status).toBe('cancelled');
      expect(cancelled.account.active_auth_session).toBeNull();
    }
  });
});

// -----------------------------------------------------------------------------
// 5. Strict Parameter Validation & Allowlist Guards E2E
// -----------------------------------------------------------------------------

describe('Stage 3 E2E: Strict parameter & allowlist rejection', () => {
  it('rejects non-cN JavDB tag params, arbitrary URLs as Telegram channel, and non-allowlisted JM mirror URLs with zero outbound requests', async () => {
    let unexpectedHits = 0;
    const canaryServer = await startLoopbackServer((_req, res) => {
      unexpectedHits += 1;
      res.writeHead(200);
      res.end('canary');
    });

    const stateDir = makePrivateTempDir();
    const shiome = await createTrackedApp({
      stateDir,
      poolOptions: {
        workerConfig: {
          allow_loopback_for_tests: true,
          base_url_overrides: {
            javdb: canaryServer.baseUrl,
            jm: canaryServer.baseUrl,
          },
        },
      },
    });
    const { url } = await shiome.start();

    // 1) JM arbitrary mirror URL rejected at HTTP API schema level (400) AND at runtime level (invalid_query)
    const badJmMirrorRes = await httpJson<ApiErrorResponse>(
      url,
      'POST',
      '/api/subscriptions',
      {
        name: '非法 JM 镜像',
        interval_s: 3600,
        queries: [
          {
            source_id: 'jm',
            kind: 'ranking',
            params: {
              period: 'weekly',
              category: 'all',
              mirror: 'https://evil.example.com',
              limit_pages: 1,
            },
          },
        ],
      },
    );
    expect(badJmMirrorRes.status).toBe(400);

    const jmRuntime = createSourceRuntime('jm', {
      config: {
        allow_loopback_for_tests: true,
        base_url_overrides: { jm: canaryServer.baseUrl },
      },
    });
    const jmBadRuntimeRes = await jmRuntime.refresh(
      {
        mode: 'baseline',
        kind: 'ranking',
        account_ref: null,
        params: {
          period: 'weekly',
          category: 'all',
          mirror: 'evil.example.com',
          limit_pages: 1,
        },
        checkpoint: null,
      },
      {
        stateDir,
        signal: new AbortController().signal,
        reportAccountStatus: () => undefined,
        emitPage: async () => undefined,
      },
    );
    expect(jmBadRuntimeRes).toMatchObject({
      type: 'error',
      code: 'invalid_query',
    });

    // 2) Illegal JavDB non-cN parameters rejected cleanly inside real child worker with zero HTTP requests
    const badJavDbSub = (
      await httpJson<SubscriptionResponse>(url, 'POST', '/api/subscriptions', {
        name: '非法 JavDB 参数',
        interval_s: 3600,
        queries: [
          {
            source_id: 'javdb',
            kind: 'tags',
            params: {
              section: 'censored',
              c_params: 'c1=23&evil_param=1',
              limit_pages: 1,
            },
          },
          {
            source_id: 'javdb',
            kind: 'tags',
            params: {
              section: 'censored',
              c_params: 'https://evil.example/tags?c1=1',
              limit_pages: 1,
            },
          },
        ],
      })
    ).data.subscription;

    await httpJson(url, 'POST', `/api/subscriptions/${badJavDbSub.id}/refresh`);
    await shiome.pool.waitForIdle();

    const subsView = await httpJson<SubscriptionsListResponse>(
      url,
      'GET',
      '/api/subscriptions',
    );
    const javDbQueries = subsView.data.subscriptions.find(
      (s) => s.id === badJavDbSub.id,
    )!.queries;
    expect(javDbQueries).toHaveLength(2);
    for (const q of javDbQueries) {
      expect(q.last_refresh?.status).toBe('failed');
      expect(q.last_refresh?.error_code).toBe('invalid_query');
    }

    // 3) Arbitrary URL as Telegram channel rejected inside real dedicated child worker with invalid_query
    shiome.repo.upsertAccountAuthStatus('telegram', 'tg-check', 'ready');
    const badTgSub = (
      await httpJson<SubscriptionResponse>(url, 'POST', '/api/subscriptions', {
        name: '非法 Telegram 频道 URL',
        interval_s: 3600,
        queries: [
          {
            source_id: 'telegram',
            account_ref: 'tg-check',
            kind: 'channel',
            params: {
              channel: 'https://t.me/some_channel',
              include_text_only: true,
              max_pages: 1,
              page_size: 20,
            },
          },
        ],
      })
    ).data.subscription;

    await httpJson(url, 'POST', `/api/subscriptions/${badTgSub.id}/refresh`);
    await shiome.pool.waitForIdle();

    const subsAfterTg = await httpJson<SubscriptionsListResponse>(
      url,
      'GET',
      '/api/subscriptions',
    );
    const badTgQ = subsAfterTg.data.subscriptions.find(
      (s) => s.id === badTgSub.id,
    )!.queries[0]!;
    expect(badTgQ.last_refresh?.status).toBe('failed');
    expect(badTgQ.last_refresh?.error_code).toBe('invalid_query');

    // Zero outbound HTTP requests hit the canary server across all rejected queries!
    expect(unexpectedHits).toBe(0);
  });
});
