import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  EntryItemSchema,
  PageBatchSchema,
  SourceDescriptorSchema,
  type PageBatch,
  type SourceRefreshContext,
} from '../packages/shared/src/index.js';
import {
  GIGAVIEWER_ALLOWED_HOSTS,
  GIGAVIEWER_DEFAULT_MIN_INTERVAL_MS,
  GIGAVIEWER_SITES,
  GIGAVIEWER_SOURCE_DESCRIPTOR,
  GigaViewerSourceRuntime,
  getGigaViewerSiteConfig,
  parseGigaViewerFeedXml,
} from '../packages/sources/src/gigaviewer/index.js';
import {
  GIGAVIEWER_HOST_TO_SITE,
  extractGigaViewerEpisodeKey,
} from '../packages/sources/src/shared/index.js';
import { getSafePublicSourceUrl } from '../packages/web/src/utils/format.js';

const tempDirs: string[] = [];
const openServers: http.Server[] = [];

function makePrivateTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shiome-gigaviewer-test-'));
  fs.chmodSync(dir, 0o700);
  tempDirs.push(dir);
  return dir;
}

function createRefreshContext(
  stateDir: string,
  signal?: AbortSignal,
): {
  ctx: SourceRefreshContext;
  pages: PageBatch[];
} {
  const pages: PageBatch[] = [];
  const ctx: SourceRefreshContext = {
    sourceId: 'gigaviewer',
    stateDir,
    signal: signal ?? new AbortController().signal,
    reportAccountStatus() {
      // Public source; should never report account status.
    },
    async emitPage(page) {
      const parsed = PageBatchSchema.parse({ type: 'page', ...page });
      pages.push(parsed);
    },
  };
  return { ctx, pages };
}

function xmlResponse(
  body: string,
  status = 200,
  contentType = 'application/rss+xml; charset=utf-8',
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(body, {
    status,
    headers: {
      'content-type': contentType,
      ...extraHeaders,
    },
  });
}

function redirectResponse(location: string, status = 302): Response {
  return new Response('', {
    status,
    headers: { location },
  });
}

afterEach(async () => {
  while (openServers.length > 0) {
    const server = openServers.pop()!;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const SHONENJUMPPLUS_SITE_RSS = `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <channel>
    <title>少年ジャンプ＋</title>
    <link>https://shonenjumpplus.com/</link>
    <description>少年ジャンプ＋ 公式RSS</description>
    <item>
      <title>[第125話] 海潮灯塔录</title>
      <link>https://shonenjumpplus.com/episode/17106567262583675948</link>
      <guid isPermaLink="false">https://shonenjumpplus.com/episode/17106567262583675948</guid>
      <pubDate>Thu, 17 Dec 2026 15:00:00 +0000</pubDate>
      <author>潮见星野</author>
      <description><![CDATA[<p>灯塔守望者与冬季潮汐的约定</p>]]></description>
    </item>
    <item>
      <title>[第125話] 海潮灯塔录（重复条目测试）</title>
      <link>https://shonenjumpplus.com/episode/17106567262583675948</link>
      <guid isPermaLink="false">https://shonenjumpplus.com/episode/17106567262583675948</guid>
      <pubDate>Thu, 17 Dec 2026 15:00:00 +0000</pubDate>
    </item>
    <item>
      <title>[第42話] 港湾气象观测部</title>
      <link>https://shonenjumpplus.com/episode/1710656726258367594812345?utm_source=rss</link>
      <guid isPermaLink="false">1710656726258367594812345</guid>
      <pubDate>Wed, 16 Dec 2026 15:00:00 +0000</pubDate>
      <dc:creator>白波悠真</dc:creator>
      <description>&lt;div&gt;记录海风与气压变化的校园喜剧&lt;/div&gt;</description>
    </item>
  </channel>
</rss>`;

const SERIES_ATOM_FEED = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>少年ジャンプ＋（海潮灯塔录）</title>
  <link href="https://shonenjumpplus.com/atom/series/13932016480028799982" rel="self" type="application/atom+xml" />
  <link href="https://shonenjumpplus.com/episode/17106567262583675948" rel="alternate" type="text/html" />
  <id>https://shonenjumpplus.com/atom/series/13932016480028799982</id>
  <updated>2026-12-17T15:00:00Z</updated>
  <author>
    <name>潮见星野</name>
  </author>
  <entry>
    <title>第1話</title>
    <link href="https://shonenjumpplus.com/atom/series/13932016480028799982" rel="self" />
    <link href="https://shonenjumpplus.com/episode/17106567262583675948" rel="alternate" type="text/html" />
    <id>https://shonenjumpplus.com/episode/17106567262583675948</id>
    <published>2026-12-17T15:00:00Z</published>
    <updated>2026-12-17T15:05:00Z</updated>
    <summary>海雾中的第一声汽笛</summary>
  </entry>
  <entry>
    <title>[第2話] 海潮灯塔录：冬季航标</title>
    <link href="https://shonenjumpplus.com/episode/17106567262583675949" rel="alternate" />
    <id>https://shonenjumpplus.com/episode/17106567262583675949</id>
    <published>2026-12-24T15:00:00+09:00</published>
    <author>
      <name>潮见星野（作画协力）</name>
    </author>
    <content type="html"><![CDATA[<p>冬季航标点亮之夜</p>]]></content>
  </entry>
</feed>`;

describe('GigaViewerSourceRuntime', () => {
  it('declares valid manga descriptor aligned 1:1 with GIGAVIEWER_HOST_TO_SITE and production minIntervalMs=1000', () => {
    const descriptor = SourceDescriptorSchema.parse(GIGAVIEWER_SOURCE_DESCRIPTOR);
    expect(descriptor.id).toBe('gigaviewer');
    expect(descriptor.name).toBe('GigaViewer 日漫官站');
    expect(descriptor.category).toBe('manga');
    expect(descriptor.access).toBe('public');
    expect(descriptor.processModel).toBe('ordinary');
    expect(descriptor.is_fictional).toBe(false);

    // Exact 1-to-1 alignment with shared/keys.ts GIGAVIEWER_HOST_TO_SITE
    expect(new Set(GIGAVIEWER_ALLOWED_HOSTS)).toEqual(
      new Set(Object.keys(GIGAVIEWER_HOST_TO_SITE)),
    );
    expect(new Set(descriptor.allowed_hosts)).toEqual(
      new Set(GIGAVIEWER_ALLOWED_HOSTS),
    );
    expect(new Set(GIGAVIEWER_SITES.map((s) => s.site))).toEqual(
      new Set(Object.values(GIGAVIEWER_HOST_TO_SITE)),
    );

    // Top 5 flagship sites + remaining official sites present in select options
    const siteField = descriptor.queries[0]!.fields.find((f) => f.key === 'site');
    const optionValues = new Set((siteField?.options ?? []).map((o) => o.value));
    for (const requiredSite of [
      'shonenjumpplus',
      'tonarinoyj',
      'comic-days',
      'sunday-webry',
      'kuragebunch',
      'heros-web',
      'magapoke',
    ]) {
      expect(optionValues.has(requiredSite)).toBe(true);
    }

    // Default production interval is 1000ms, test modes default to 0ms, explicit override honored
    expect(GIGAVIEWER_DEFAULT_MIN_INTERVAL_MS).toBe(1_000);
    expect(new GigaViewerSourceRuntime().minIntervalMs).toBe(1_000);
    expect(
      new GigaViewerSourceRuntime({
        fetchImpl: async () => xmlResponse(SHONENJUMPPLUS_SITE_RSS),
      }).minIntervalMs,
    ).toBe(0);
    expect(
      new GigaViewerSourceRuntime({ allowLoopbackForTests: true }).minIntervalMs,
    ).toBe(0);
    expect(
      new GigaViewerSourceRuntime({
        fetchImpl: async () => xmlResponse(SHONENJUMPPLUS_SITE_RSS),
        minIntervalMs: 2_500,
      }).minIntervalMs,
    ).toBe(2_500);
  });

  it('parses RSS 2.0 site_feed preserving 20-digit and 25-digit episode_id strings without precision loss', async () => {
    const stateDir = makePrivateTempDir();
    const seenUrls: string[] = [];
    let seenAccept = '';

    const runtime = new GigaViewerSourceRuntime({
      fetchImpl: async (input, init) => {
        seenUrls.push(String(input));
        seenAccept = new Headers(init?.headers).get('accept') ?? '';
        return xmlResponse(SHONENJUMPPLUS_SITE_RSS);
      },
    });

    const rec = createRefreshContext(stateDir);
    const res = await runtime.refresh(
      {
        mode: 'baseline',
        kind: 'site_feed',
        account_ref: null,
        params: { site: 'shonenjumpplus' },
        checkpoint: null,
      },
      rec.ctx,
    );

    expect(res).toEqual({ type: 'done', coverage: 'window', checkpoint: null });
    expect(seenUrls).toEqual(['https://shonenjumpplus.com/rss']);
    expect(seenAccept).toContain('application/rss+xml');
    expect(seenAccept).toContain('application/atom+xml');

    expect(rec.pages).toHaveLength(1);
    expect(rec.pages[0]!.scanned).toBe(2);
    expect(rec.pages[0]!.items).toHaveLength(2);

    const first = EntryItemSchema.parse(rec.pages[0]!.items[0]);
    const second = EntryItemSchema.parse(rec.pages[0]!.items[1]);

    // Exact 20-digit string preservation (exceeds Number.MAX_SAFE_INTEGER: 9007199254740991)
    expect(first.id).toBe('gigaviewer:shonenjumpplus:17106567262583675948');
    expect(first.published).toBe('2026-12-17T15:00:00.000Z');
    expect(first.refs[0]!.title).toBe('[第125話] 海潮灯塔录');
    expect(first.refs[0]!.key).toEqual({
      namespace: 'gigaviewer.episode',
      value: 'shonenjumpplus:17106567262583675948',
    });
    expect(first.refs[0]!.metadata).toEqual({
      site: 'shonenjumpplus',
      series_title: '海潮灯塔录',
      episode_id: '17106567262583675948',
      unit_kind: 'chapter',
      author: '潮见星野',
      published_at: '2026-12-17T15:00:00.000Z',
      url: 'https://shonenjumpplus.com/episode/17106567262583675948',
    });

    // Exact 25-digit string preservation + query params stripped from canonical URL
    expect(second.id).toBe('gigaviewer:shonenjumpplus:1710656726258367594812345');
    expect(second.refs[0]!.key).toEqual({
      namespace: 'gigaviewer.episode',
      value: 'shonenjumpplus:1710656726258367594812345',
    });
    expect(second.refs[0]!.metadata).toEqual({
      site: 'shonenjumpplus',
      series_title: '港湾气象观测部',
      episode_id: '1710656726258367594812345',
      unit_kind: 'chapter',
      author: '白波悠真',
      published_at: '2026-12-16T15:00:00.000Z',
      url: 'https://shonenjumpplus.com/episode/1710656726258367594812345',
    });

    // Cross-site WorkKey alignment and Web click-only URL allowlist pass
    for (const item of [first, second]) {
      const url = String(item.refs[0]!.metadata!.url);
      expect(extractGigaViewerEpisodeKey(url)).toEqual(item.refs[0]!.key);
      expect(
        getSafePublicSourceUrl(
          { metadata: item.refs[0]!.metadata ?? null },
          GIGAVIEWER_SOURCE_DESCRIPTOR,
        ),
      ).toBe(url);
    }
  });

  it('parses Atom 1.0 series_feed, preserves 20-digit series_id, inherits feed author, and prefixes bare episode titles cleanly', async () => {
    const stateDir = makePrivateTempDir();
    const seenUrls: string[] = [];

    const runtime = new GigaViewerSourceRuntime({
      fetchImpl: async (input) => {
        seenUrls.push(String(input));
        return xmlResponse(
          SERIES_ATOM_FEED,
          200,
          'application/atom+xml; charset=utf-8',
        );
      },
    });

    const rec = createRefreshContext(stateDir);
    const res = await runtime.refresh(
      {
        mode: 'incremental',
        kind: 'series_feed',
        account_ref: null,
        params: {
          site: 'shonenjumpplus',
          series_id: '13932016480028799982',
          feed_format: 'atom',
        },
        checkpoint: null,
      },
      rec.ctx,
    );

    expect(res).toEqual({ type: 'done', coverage: 'window', checkpoint: null });
    expect(seenUrls).toEqual([
      'https://shonenjumpplus.com/atom/series/13932016480028799982',
    ]);
    expect(rec.pages[0]!.items).toHaveLength(2);

    const ep1 = rec.pages[0]!.items[0]!;
    const ep2 = rec.pages[0]!.items[1]!;

    // Bare "第1話" is concatenated with extracted series title "海潮灯塔录" -> "海潮灯塔录 · 第1話"
    expect(ep1.refs[0]!.title).toBe('海潮灯塔录 · 第1話');
    expect(ep1.refs[0]!.metadata).toEqual({
      site: 'shonenjumpplus',
      series_title: '海潮灯塔录',
      series_id: '13932016480028799982',
      episode_id: '17106567262583675948',
      unit_kind: 'chapter',
      author: '潮见星野',
      published_at: '2026-12-17T15:00:00.000Z',
      url: 'https://shonenjumpplus.com/episode/17106567262583675948',
    });

    // Entry whose title already contains series title is NOT duplicated
    expect(ep2.refs[0]!.title).toBe('[第2話] 海潮灯塔录：冬季航标');
    expect(ep2.refs[0]!.metadata?.author).toBe('潮见星野（作画协力）');
    expect(ep2.refs[0]!.metadata?.series_id).toBe('13932016480028799982');
    expect(ep2.refs[0]!.metadata?.published_at).toBe('2026-12-24T06:00:00.000Z');
  });

  it('switches cleanly across official GigaViewer sites and defaults series_feed to RSS 2.0', async () => {
    const stateDir = makePrivateTempDir();
    const seenUrls: string[] = [];

    const cases = [
      {
        site: 'tonarinoyj',
        expectedUrl: 'https://tonarinoyj.jp/rss',
        kind: 'site_feed' as const,
        params: { site: 'tonarinoyj' },
        episodeLink: 'https://tonarinoyj.jp/episode/10834108156629713666',
        expectedCanonicalUrl: 'https://tonarinoyj.jp/episode/10834108156629713666',
        episodeId: '10834108156629713666',
        channelTitle: 'となりのヤングジャンプ',
        itemTitle: '[第7話] 邻座星图手记',
        expectedTitle: '[第7話] 邻座星图手记',
      },
      {
        site: 'comic-days',
        expectedUrl: 'https://comic-days.com/rss/series/13933686331663410001',
        kind: 'series_feed' as const,
        params: { site: 'comic-days', series_id: '13933686331663410001' },
        // www. subdomain on same site canonicalizes cleanly to comic-days.com
        episodeLink: 'https://www.comic-days.com/episode/13933686331663413918',
        expectedCanonicalUrl: 'https://comic-days.com/episode/13933686331663413918',
        episodeId: '13933686331663413918',
        channelTitle: '深海漫步 | コミックDAYS',
        itemTitle: '第14话',
        expectedTitle: '深海漫步 · 第14话',
      },
      {
        site: 'sunday-webry',
        expectedUrl: 'https://sunday-webry.com/rss',
        kind: 'site_feed' as const,
        params: { site: 'sunday-webry' },
        episodeLink: 'https://sunday-webry.com/episode/3269754496551508999',
        expectedCanonicalUrl: 'https://sunday-webry.com/episode/3269754496551508999',
        episodeId: '3269754496551508999',
        channelTitle: 'サンデーうぇぶり',
        itemTitle: '[第3話] 晴空电车日记',
        expectedTitle: '[第3話] 晴空电车日记',
      },
      {
        site: 'kuragebunch',
        expectedUrl: 'https://kuragebunch.com/rss',
        kind: 'site_feed' as const,
        params: { site: 'kuragebunch' },
        episodeLink: 'https://kuragebunch.com/episode/4856001361029485192',
        expectedCanonicalUrl: 'https://kuragebunch.com/episode/4856001361029485192',
        episodeId: '4856001361029485192',
        channelTitle: 'くらげバンチ',
        itemTitle: '[第19話] 水母书店物语',
        expectedTitle: '[第19話] 水母书店物语',
      },
      {
        site: 'heros-web',
        expectedUrl: 'https://viewer.heros-web.com/rss',
        kind: 'site_feed' as const,
        params: { site: 'heros-web' },
        episodeLink: 'https://viewer.heros-web.com/episode/55667788990011223344',
        expectedCanonicalUrl: 'https://viewer.heros-web.com/episode/55667788990011223344',
        episodeId: '55667788990011223344',
        channelTitle: 'コミプレ',
        itemTitle: '[第5話] 铁道模型社',
        expectedTitle: '[第5話] 铁道模型社',
      },
      {
        site: 'magapoke',
        expectedUrl: 'https://pocket.shonenmagazine.com/rss',
        kind: 'site_feed' as const,
        params: { site: 'magapoke' },
        episodeLink: 'https://pocket.shonenmagazine.com/episode/3269754496551508448',
        expectedCanonicalUrl: 'https://pocket.shonenmagazine.com/episode/3269754496551508448',
        episodeId: '3269754496551508448',
        channelTitle: 'マガポケ',
        itemTitle: '[第8話] 海风咖啡馆',
        expectedTitle: '[第8話] 海风咖啡馆',
      },
    ];

    let activeCase = cases[0]!;
    const runtime = new GigaViewerSourceRuntime({
      fetchImpl: async (input) => {
        seenUrls.push(String(input));
        return xmlResponse(`<?xml version="1.0" encoding="utf-8"?>
          <rss version="2.0">
            <channel>
              <title>${activeCase.channelTitle}</title>
              <item>
                <title>${activeCase.itemTitle}</title>
                <link>${activeCase.episodeLink}</link>
                <pubDate>Thu, 17 Dec 2026 12:00:00 +0000</pubDate>
              </item>
            </channel>
          </rss>`);
      },
    });

    for (const c of cases) {
      activeCase = c;
      const rec = createRefreshContext(stateDir);
      const res = await runtime.refresh(
        {
          mode: 'baseline',
          kind: c.kind,
          account_ref: null,
          params: c.params,
          checkpoint: null,
        },
        rec.ctx,
      );
      expect(res).toEqual({ type: 'done', coverage: 'window', checkpoint: null });
      const item = rec.pages[0]!.items[0]!;
      expect(item.id).toBe(`gigaviewer:${c.site}:${c.episodeId}`);
      expect(item.refs[0]!.title).toBe(c.expectedTitle);
      expect(item.refs[0]!.key).toEqual({
        namespace: 'gigaviewer.episode',
        value: `${c.site}:${c.episodeId}`,
      });
      expect(item.refs[0]!.metadata?.url).toBe(c.expectedCanonicalUrl);
      expect(
        getSafePublicSourceUrl(
          { metadata: item.refs[0]!.metadata ?? null },
          GIGAVIEWER_SOURCE_DESCRIPTOR,
        ),
      ).toBe(c.expectedCanonicalUrl);
    }

    expect(seenUrls).toEqual(cases.map((c) => c.expectedUrl));
  });

  it('filters locally by keyword across title, author, and plain description (NFKC, ignoring HTML tags)', async () => {
    const stateDir = makePrivateTempDir();
    const runtime = new GigaViewerSourceRuntime({
      fetchImpl: async () => xmlResponse(SHONENJUMPPLUS_SITE_RSS),
    });

    // 1. Match by full-width NFKC number in title ("１２５" -> "125")
    const recTitle = createRefreshContext(stateDir);
    await runtime.refresh(
      {
        mode: 'baseline',
        kind: 'site_feed',
        account_ref: null,
        params: { site: 'shonenjumpplus', keyword: '１２５' },
        checkpoint: null,
      },
      recTitle.ctx,
    );
    expect(recTitle.pages[0]!.scanned).toBe(2);
    expect(recTitle.pages[0]!.items.map((i) => i.id)).toEqual([
      'gigaviewer:shonenjumpplus:17106567262583675948',
    ]);

    // 2. Match by author (<dc:creator>)
    const recAuthor = createRefreshContext(stateDir);
    await runtime.refresh(
      {
        mode: 'baseline',
        kind: 'site_feed',
        account_ref: null,
        params: { site: 'shonenjumpplus', keyword: '白波悠真' },
        checkpoint: null,
      },
      recAuthor.ctx,
    );
    expect(recAuthor.pages[0]!.items.map((i) => i.id)).toEqual([
      'gigaviewer:shonenjumpplus:1710656726258367594812345',
    ]);

    // 3. Match by plain text inside HTML description
    const recDesc = createRefreshContext(stateDir);
    await runtime.refresh(
      {
        mode: 'baseline',
        kind: 'site_feed',
        account_ref: null,
        params: { site: 'shonenjumpplus', keyword: '气压变化' },
        checkpoint: null,
      },
      recDesc.ctx,
    );
    expect(recDesc.pages[0]!.items.map((i) => i.id)).toEqual([
      'gigaviewer:shonenjumpplus:1710656726258367594812345',
    ]);

    // 4. HTML tag names inside <description> (e.g. "div") must NOT cause false-positive matches
    const recTagName = createRefreshContext(stateDir);
    const resTagName = await runtime.refresh(
      {
        mode: 'baseline',
        kind: 'site_feed',
        account_ref: null,
        params: { site: 'shonenjumpplus', keyword: 'div' },
        checkpoint: null,
      },
      recTagName.ctx,
    );
    expect(resTagName).toEqual({
      type: 'done',
      coverage: 'window',
      checkpoint: null,
    });
    expect(recTagName.pages[0]!.scanned).toBe(2);
    expect(recTagName.pages[0]!.items).toEqual([]);
  });

  it('treats valid empty RSS 2.0 and Atom 1.0 feeds as empty lists (0 items), never parse_failed', async () => {
    const stateDir = makePrivateTempDir();
    const emptyFeeds = [
      {
        format: 'rss',
        contentType: 'application/rss+xml; charset=utf-8',
        xml: `<?xml version="1.0" encoding="utf-8"?><rss version="2.0"><channel><title>少年ジャンプ＋（新连载预告）</title></channel></rss>`,
      },
      {
        format: 'atom',
        contentType: 'application/atom+xml; charset=utf-8',
        xml: `<?xml version="1.0" encoding="utf-8"?><feed xmlns="http://www.w3.org/2005/Atom"><title>少年ジャンプ＋（新连载预告）</title></feed>`,
      },
    ];

    for (const sample of emptyFeeds) {
      const runtime = new GigaViewerSourceRuntime({
        fetchImpl: async () => xmlResponse(sample.xml, 200, sample.contentType),
      });
      const rec = createRefreshContext(stateDir);
      const res = await runtime.refresh(
        {
          mode: 'baseline',
          kind: 'series_feed',
          account_ref: null,
          params: {
            site: 'shonenjumpplus',
            series_id: '13932016480028799982',
            feed_format: sample.format,
          },
          checkpoint: null,
        },
        rec.ctx,
      );
      expect(res).toEqual({ type: 'done', coverage: 'window', checkpoint: null });
      expect(rec.pages).toEqual([
        { type: 'page', number: 1, scanned: 0, items: [] },
      ]);
    }
  });

  it('returns parse_failed for HTML error pages, malformed/truncated XML, and feeds with zero valid allowlisted episodes', async () => {
    const stateDir = makePrivateTempDir();
    const brokenBodies: Array<{ label: string; body: string; contentType?: string }> = [
      {
        label: 'HTML error page',
        body: '<!doctype html><html><head><title>Error</title></head><body><h1>Something went wrong</h1></body></html>',
        contentType: 'text/html; charset=utf-8',
      },
      {
        label: 'JSON response',
        body: '{"error":"bad_gateway"}',
        contentType: 'application/json',
      },
      {
        label: 'Plain text garbage',
        body: 'not xml at all',
        contentType: 'text/plain',
      },
      {
        label: 'Truncated RSS without closing tags',
        body: '<?xml version="1.0"?><rss version="2.0"><channel><title>X</title><item><title>Half',
      },
      {
        label: 'Truncated Atom without </feed>',
        body: '<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>X</title><entry><title>Half',
      },
      {
        label: 'RSS missing <channel>',
        body: '<?xml version="1.0"?><rss version="2.0"><title>No Channel</title></rss>',
      },
      {
        label: 'Wrong XML root element',
        body: '<?xml version="1.0"?><error><code>500</code></error>',
      },
      {
        label: 'Garbage text outside XML root',
        body: 'unexpected prefix <rss version="2.0"><channel></channel></rss>',
      },
      {
        label: 'Items with foreign-host links (poisoned feed)',
        body: `<?xml version="1.0"?><rss version="2.0"><channel><title>少年ジャンプ＋</title>
          <item>
            <title>Foreign Evil</title>
            <link>https://evil.example/episode/17106567262583675948</link>
            <guid>https://shonenjumpplus.com/episode/17106567262583675948</guid>
          </item>
          <item>
            <title>Wrong GigaViewer Site</title>
            <link>https://comic-days.com/episode/17106567262583675949</link>
          </item>
          <item>
            <title>Insecure HTTP Link</title>
            <link>http://shonenjumpplus.com/episode/17106567262583675950</link>
          </item>
        </channel></rss>`,
      },
      {
        label: 'Items missing valid episode_id',
        body: `<?xml version="1.0"?><rss version="2.0"><channel><title>少年ジャンプ＋</title>
          <item>
            <title>Announcement Only</title>
            <link>https://shonenjumpplus.com/info/campaign</link>
          </item>
        </channel></rss>`,
      },
    ];

    for (const sample of brokenBodies) {
      const runtime = new GigaViewerSourceRuntime({
        fetchImpl: async () =>
          xmlResponse(sample.body, 200, sample.contentType ?? 'application/xml'),
      });
      const rec = createRefreshContext(stateDir);
      const res = await runtime.refresh(
        {
          mode: 'baseline',
          kind: 'site_feed',
          account_ref: null,
          params: { site: 'shonenjumpplus' },
          checkpoint: null,
        },
        rec.ctx,
      );
      expect(res.type, sample.label).toBe('error');
      if (res.type === 'error') {
        expect(res.code, sample.label).toBe('parse_failed');
      }
      expect(rec.pages, sample.label).toHaveLength(0);
    }

    // Mixed feed: skips non-episode / foreign-host items while keeping valid same-site episodes
    const mixedParsed = parseGigaViewerFeedXml(
      `<?xml version="1.0"?><rss version="2.0"><channel><title>少年ジャンプ＋</title>
        <item>
          <title>Foreign Item Must Be Dropped</title>
          <link>https://evil.example/episode/17106567262583675999</link>
        </item>
        <item>
          <title>Notice Without Episode</title>
          <link>https://shonenjumpplus.com/info/notice</link>
        </item>
        <item>
          <title>[第10話] 有效官方连载</title>
          <link>https://shonenjumpplus.com/episode/17106567262583675948</link>
        </item>
      </channel></rss>`,
      {
        siteConfig: getGigaViewerSiteConfig('shonenjumpplus')!,
        queryKind: 'site_feed',
        pageUrl: 'https://shonenjumpplus.com/rss',
      },
    );
    expect(mixedParsed.ok).toBe(true);
    if (mixedParsed.ok) {
      expect(mixedParsed.rawItemCount).toBe(3);
      expect(mixedParsed.scannedCount).toBe(1);
      expect(mixedParsed.skippedCount).toBe(2);
      expect(mixedParsed.items.map((i) => i.id)).toEqual([
        'gigaviewer:shonenjumpplus:17106567262583675948',
      ]);
    }
  });

  it('classifies HTTP 404/410 as invalid_query, 429/403 as limited (with Retry-After), 5xx/network as unreachable, and abort as cancelled', async () => {
    const stateDir = makePrivateTempDir();

    // 404 on invalid series_id -> invalid_query
    const r404 = await new GigaViewerSourceRuntime({
      fetchImpl: async () => xmlResponse('Not Found', 404, 'text/plain'),
    }).refresh(
      {
        mode: 'baseline',
        kind: 'series_feed',
        account_ref: null,
        params: { site: 'shonenjumpplus', series_id: '99999999999999999999' },
        checkpoint: null,
      },
      createRefreshContext(stateDir).ctx,
    );
    expect(r404.type).toBe('error');
    if (r404.type === 'error') {
      expect(r404.code).toBe('invalid_query');
      expect(r404.scope).toBe('query');
      expect(r404.message).toContain('99999999999999999999');
    }

    // 429 with Retry-After -> limited + retry_after_s + source scope
    const r429 = await new GigaViewerSourceRuntime({
      fetchImpl: async () =>
        xmlResponse('Too Many Requests', 429, 'text/plain', {
          'retry-after': '120',
        }),
    }).refresh(
      {
        mode: 'baseline',
        kind: 'site_feed',
        account_ref: null,
        params: { site: 'shonenjumpplus' },
        checkpoint: null,
      },
      createRefreshContext(stateDir).ctx,
    );
    expect(r429.type).toBe('error');
    if (r429.type === 'error') {
      expect(r429.code).toBe('limited');
      expect(r429.scope).toBe('source');
      expect(r429.retry_after_s).toBe(120);
    }

    // 403 -> limited (NEVER auth_required)
    const r403 = await new GigaViewerSourceRuntime({
      fetchImpl: async () => xmlResponse('Forbidden', 403, 'text/plain'),
    }).refresh(
      {
        mode: 'baseline',
        kind: 'site_feed',
        account_ref: null,
        params: { site: 'shonenjumpplus' },
        checkpoint: null,
      },
      createRefreshContext(stateDir).ctx,
    );
    expect(r403.type).toBe('error');
    if (r403.type === 'error') {
      expect(r403.code).toBe('limited');
      expect(r403.scope).toBe('source');
    }

    // 503 -> unreachable
    const r503 = await new GigaViewerSourceRuntime({
      fetchImpl: async () => xmlResponse('Service Unavailable', 503, 'text/plain'),
    }).refresh(
      {
        mode: 'baseline',
        kind: 'site_feed',
        account_ref: null,
        params: { site: 'shonenjumpplus' },
        checkpoint: null,
      },
      createRefreshContext(stateDir).ctx,
    );
    expect(r503.type).toBe('error');
    if (r503.type === 'error') {
      expect(r503.code).toBe('unreachable');
      expect(r503.scope).toBe('source');
    }

    // Network failure -> unreachable
    const rNet = await new GigaViewerSourceRuntime({
      fetchImpl: async () => {
        throw new Error('ECONNRESET');
      },
    }).refresh(
      {
        mode: 'baseline',
        kind: 'site_feed',
        account_ref: null,
        params: { site: 'shonenjumpplus' },
        checkpoint: null,
      },
      createRefreshContext(stateDir).ctx,
    );
    expect(rNet.type).toBe('error');
    if (rNet.type === 'error') {
      expect(rNet.code).toBe('unreachable');
      expect(rNet.scope).toBe('source');
    }

    // Aborted signal -> cancelled
    const ac = new AbortController();
    ac.abort();
    const rCancel = await new GigaViewerSourceRuntime({
      fetchImpl: async () => xmlResponse(SHONENJUMPPLUS_SITE_RSS),
    }).refresh(
      {
        mode: 'baseline',
        kind: 'site_feed',
        account_ref: null,
        params: { site: 'shonenjumpplus' },
        checkpoint: null,
      },
      createRefreshContext(stateDir, ac.signal).ctx,
    );
    expect(rCancel.type).toBe('error');
    if (rCancel.type === 'error') {
      expect(rCancel.code).toBe('cancelled');
    }
  });

  it('rejects parameter/URL/path injection and blocks non-allowlisted or cross-site redirects (including loopback HTTP)', async () => {
    const stateDir = makePrivateTempDir();
    let fetchCalls = 0;

    const strictRuntime = new GigaViewerSourceRuntime({
      fetchImpl: async () => {
        fetchCalls += 1;
        return xmlResponse(SHONENJUMPPLUS_SITE_RSS);
      },
    });

    // 1. Non-null checkpoint -> invalid_checkpoint
    const badCp = await strictRuntime.refresh(
      {
        mode: 'incremental',
        kind: 'site_feed',
        account_ref: null,
        params: { site: 'shonenjumpplus' },
        checkpoint: { cursor: '1' },
      },
      createRefreshContext(stateDir).ctx,
    );
    expect(badCp.type === 'error' && badCp.code).toBe('invalid_checkpoint');

    // 2. Unknown query kind & injected/malformed parameters -> invalid_query with 0 network requests
    const invalidInputs: Array<{ kind: string; params: Record<string, unknown> }> = [
      { kind: 'arbitrary_url', params: { url: 'https://evil.example/rss' } },
      { kind: 'site_feed', params: { site: 'https://evil.example' } },
      { kind: 'site_feed', params: { site: 'evil-site' } },
      { kind: 'site_feed', params: { site: 'shonenjumpplus', extra: '1' } },
      { kind: 'site_feed', params: { site: 'shonenjumpplus', keyword: 'a'.repeat(201) } },
      { kind: 'series_feed', params: { site: 'shonenjumpplus' } },
      {
        kind: 'series_feed',
        params: {
          site: 'shonenjumpplus',
          series_id: 'https://shonenjumpplus.com/rss/series/12345',
        },
      },
      {
        kind: 'series_feed',
        params: { site: 'shonenjumpplus', series_id: '12345/../../admin' },
      },
      {
        kind: 'series_feed',
        params: { site: 'shonenjumpplus', series_id: '12345?evil=1' },
      },
      { kind: 'series_feed', params: { site: 'shonenjumpplus', series_id: '0' } },
      { kind: 'series_feed', params: { site: 'shonenjumpplus', series_id: '0000' } },
      { kind: 'series_feed', params: { site: 'shonenjumpplus', series_id: '-123' } },
      { kind: 'series_feed', params: { site: 'shonenjumpplus', series_id: '123abc' } },
      {
        kind: 'series_feed',
        params: { site: 'shonenjumpplus', series_id: '1'.repeat(26) },
      },
      {
        kind: 'series_feed',
        params: {
          site: 'shonenjumpplus',
          series_id: '13932016480028799982',
          feed_format: 'json',
        },
      },
    ];

    for (const bad of invalidInputs) {
      const res = await strictRuntime.refresh(
        {
          mode: 'baseline',
          kind: bad.kind,
          account_ref: null,
          params: bad.params,
          checkpoint: null,
        },
        createRefreshContext(stateDir).ctx,
      );
      expect(res.type, JSON.stringify(bad)).toBe('error');
      if (res.type === 'error') {
        expect(res.code, JSON.stringify(bad)).toBe('invalid_query');
      }
    }
    expect(fetchCalls).toBe(0);

    // 3. Disallowed redirects (external evil host AND cross-site redirect to another GigaViewer host) are blocked
    for (const redirectTarget of [
      'https://evil.example/rss',
      'https://comic-days.com/rss',
      'http://shonenjumpplus.com/rss',
    ]) {
      const requested: string[] = [];
      const redirectRuntime = new GigaViewerSourceRuntime({
        fetchImpl: async (input) => {
          requested.push(String(input));
          return redirectResponse(redirectTarget, 302);
        },
      });
      const res = await redirectRuntime.refresh(
        {
          mode: 'baseline',
          kind: 'site_feed',
          account_ref: null,
          params: { site: 'shonenjumpplus' },
          checkpoint: null,
        },
        createRefreshContext(stateDir).ctx,
      );
      expect(res.type, redirectTarget).toBe('error');
      if (res.type === 'error') {
        expect(res.code, redirectTarget).toBe('limited');
      }
      // Must stop at hop 0 and NEVER issue a request to the redirect target
      expect(requested, redirectTarget).toEqual(['https://shonenjumpplus.com/rss']);
    }

    // 4. Real local loopback HTTP server verifies live fetch + redirect interception
    const server = http.createServer((req, res) => {
      if (req.url === '/rss/series/13932016480028799982') {
        res.writeHead(200, { 'content-type': 'application/rss+xml; charset=utf-8' });
        res.end(`<?xml version="1.0" encoding="utf-8"?>
          <rss version="2.0">
            <channel>
              <title>少年ジャンプ＋（本地回环连载）</title>
              <item>
                <title>第99話</title>
                <link>https://shonenjumpplus.com/episode/17106567262583679999</link>
                <pubDate>Thu, 17 Dec 2026 10:00:00 +0000</pubDate>
              </item>
            </channel>
          </rss>`);
        return;
      }
      if (req.url === '/rss') {
        res.writeHead(302, { location: 'https://evil.example/hijack.xml' });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    openServers.push(server);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('failed to bind loopback test server');
    }

    const loopbackRuntime = new GigaViewerSourceRuntime({
      allowLoopbackForTests: true,
      baseUrlOverride: `http://127.0.0.1:${addr.port}`,
    });

    const recLoopback = createRefreshContext(stateDir);
    const okLoopback = await loopbackRuntime.refresh(
      {
        mode: 'baseline',
        kind: 'series_feed',
        account_ref: null,
        params: {
          site: 'shonenjumpplus',
          series_id: '13932016480028799982',
        },
        checkpoint: null,
      },
      recLoopback.ctx,
    );
    expect(okLoopback).toEqual({
      type: 'done',
      coverage: 'window',
      checkpoint: null,
    });
    expect(recLoopback.pages[0]!.items[0]!.refs[0]!.title).toBe(
      '本地回环连载 · 第99話',
    );
    expect(recLoopback.pages[0]!.items[0]!.id).toBe(
      'gigaviewer:shonenjumpplus:17106567262583679999',
    );

    const blockedLoopback = await loopbackRuntime.refresh(
      {
        mode: 'baseline',
        kind: 'site_feed',
        account_ref: null,
        params: { site: 'shonenjumpplus' },
        checkpoint: null,
      },
      createRefreshContext(stateDir).ctx,
    );
    expect(blockedLoopback.type).toBe('error');
    if (blockedLoopback.type === 'error') {
      expect(blockedLoopback.code).toBe('limited');
      expect(blockedLoopback.message).toContain('evil.example');
    }
  });
});
