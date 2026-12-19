import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import {
  EntryItemSchema,
  SourceDescriptorSchema,
  type PageBatchInput,
  type SourceRefreshContext,
} from '../packages/shared/src/index.js';
import {
  MANGADEX_ALLOWED_HOSTS,
  MANGADEX_API_HOSTS,
  MANGADEX_SOURCE_DESCRIPTOR,
  MangaDexSourceRuntime,
  parseMangaDexChaptersPage,
  parseMangaDexLanguages,
  parseMangaDexMangaListPage,
  parseMangaDexUuidParam,
  pickLocalizedMangaDexText,
  resolveMangaDexContentRatings,
} from '../packages/sources/src/mangadex/index.js';
import { decodeMangaUpdatesBase36 } from '../packages/sources/src/shared/index.js';

const MANGA_UUID_1 = 'a1c7c817-4e59-43b7-9365-09675a149a6f';
const MANGA_UUID_2 = 'b2d8d928-5f6a-44c8-a476-10786b250b70';
const CHAPTER_UUID_1 = '11111111-2222-3333-4444-555555555555';
const CHAPTER_UUID_2 = '22222222-3333-4444-5555-666666666666';
const CHAPTER_UUID_3 = '33333333-4444-5555-6666-777777777777';
const CHAPTER_UUID_4 = '44444444-5555-6666-7777-888888888888';

const activeServers: http.Server[] = [];

async function startHttpServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ server: http.Server; baseUrl: string }> {
  const server = http.createServer(handler);
  activeServers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to get loopback port');
  }
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

function makeRefreshContext(
  signal: AbortSignal = new AbortController().signal,
): { ctx: SourceRefreshContext; pages: PageBatchInput[] } {
  const pages: PageBatchInput[] = [];
  return {
    pages,
    ctx: {
      stateDir: '/tmp/shiome-mangadex-test-unused',
      signal,
      reportAccountStatus() {},
      async emitPage(batch) {
        pages.push(batch);
      },
    },
  };
}

function makeJsonResponse(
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

afterEach(async () => {
  while (activeServers.length > 0) {
    const server = activeServers.pop()!;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }
});

describe('MangaDex descriptor, parameter validation, and localization helpers', () => {
  it('validates descriptor metadata, manga category, and strict host allowlists', () => {
    const parsed = SourceDescriptorSchema.parse(MANGADEX_SOURCE_DESCRIPTOR);
    expect(parsed.id).toBe('mangadex');
    expect(parsed.name).toBe('MangaDex');
    expect(parsed.category).toBe('manga');
    expect(parsed.access).toBe('public');
    expect(parsed.processModel).toBe('ordinary');
    expect(parsed.is_fictional).toBe(false);
    expect(MANGADEX_API_HOSTS).toEqual(['api.mangadex.org']);
    expect(MANGADEX_ALLOWED_HOSTS).toEqual([
      'api.mangadex.org',
      'mangadex.org',
    ]);
    expect(parsed.allowed_hosts).toEqual(['api.mangadex.org', 'mangadex.org']);
    expect(parsed.queries.map((q) => q.kind)).toEqual([
      'latest_chapters',
      'manga_list',
    ]);
  });

  it('strictly validates language allowlist, content ratings, UUIDs, and localized title priority', () => {
    expect(parseMangaDexLanguages('zh,zh-hk')).toEqual({
      ok: true,
      languages: ['zh', 'zh-hk'],
    });
    expect(parseMangaDexLanguages('zh,zh-hk,ja,en')).toEqual({
      ok: true,
      languages: ['zh', 'zh-hk', 'ja', 'en'],
    });
    expect(parseMangaDexLanguages('zh-tw').ok).toBe(false);
    expect(parseMangaDexLanguages('zh,invalid').ok).toBe(false);
    expect(parseMangaDexLanguages('').ok).toBe(false);

    expect(resolveMangaDexContentRatings('safe_suggestive')).toEqual([
      'safe',
      'suggestive',
    ]);
    expect(resolveMangaDexContentRatings('safe')).toEqual(['safe']);

    expect(parseMangaDexUuidParam(undefined)).toEqual({ ok: true, uuid: null });
    expect(parseMangaDexUuidParam(MANGA_UUID_1.toUpperCase())).toEqual({
      ok: true,
      uuid: MANGA_UUID_1,
    });
    expect(
      parseMangaDexUuidParam(`https://mangadex.org/title/${MANGA_UUID_1}`).ok,
    ).toBe(false);
    expect(parseMangaDexUuidParam('../escape').ok).toBe(false);
    expect(parseMangaDexUuidParam('not-a-uuid').ok).toBe(false);

    // Localization priority: zh > zh-hk > ja-ro > en > ja across title + altTitles
    expect(
      pickLocalizedMangaDexText({ en: 'Frieren', ja: '葬送のフリーレン' }, [
        { 'zh-hk': '葬送的芙莉蓮' },
        { zh: '葬送的芙莉莲' },
      ]),
    ).toBe('葬送的芙莉莲');
    expect(
      pickLocalizedMangaDexText({ en: 'English Title', ja: '日本語' }, [
        { 'zh-hk': '繁中標題' },
      ]),
    ).toBe('繁中標題');
    expect(
      pickLocalizedMangaDexText({ en: 'English Title', ja: '日本語' }, [
        { 'ja-ro': 'Sousou no Frieren' },
      ]),
    ).toBe('Sousou no Frieren');
    expect(
      pickLocalizedMangaDexText({ en: 'English Title', ja: '日本語' }, []),
    ).toBe('English Title');
    expect(pickLocalizedMangaDexText({ ja: '日本語タイトル' }, [])).toBe(
      '日本語タイトル',
    );
  });

  it('rejects invalid query params and non-null checkpoints before making any HTTP call', async () => {
    let fetchCalls = 0;
    const runtime = new MangaDexSourceRuntime({
      fetchImpl: async () => {
        fetchCalls += 1;
        throw new Error('should not fetch');
      },
    });

    const badLang = await runtime.refresh(
      {
        mode: 'baseline',
        kind: 'latest_chapters',
        account_ref: null,
        params: { translated_languages: 'zh-tw' },
        checkpoint: null,
      },
      makeRefreshContext().ctx,
    );
    expect(badLang).toMatchObject({
      type: 'error',
      code: 'invalid_query',
      scope: 'query',
    });

    const badRating = await runtime.refresh(
      {
        mode: 'baseline',
        kind: 'latest_chapters',
        account_ref: null,
        params: { content_rating: 'pornographic' },
        checkpoint: null,
      },
      makeRefreshContext().ctx,
    );
    expect(badRating).toMatchObject({
      type: 'error',
      code: 'invalid_query',
      scope: 'query',
    });

    const badUuid = await runtime.refresh(
      {
        mode: 'baseline',
        kind: 'latest_chapters',
        account_ref: null,
        params: { manga_id: `https://mangadex.org/title/${MANGA_UUID_1}` },
        checkpoint: null,
      },
      makeRefreshContext().ctx,
    );
    expect(badUuid).toMatchObject({
      type: 'error',
      code: 'invalid_query',
      scope: 'query',
    });

    const badCheckpoint = await runtime.refresh(
      {
        mode: 'incremental',
        kind: 'manga_list',
        account_ref: null,
        params: {},
        checkpoint: { cursor: 'abc' },
      },
      makeRefreshContext().ctx,
    );
    expect(badCheckpoint).toMatchObject({
      type: 'error',
      code: 'invalid_checkpoint',
      scope: 'query',
    });

    const badKind = await runtime.refresh(
      {
        mode: 'baseline',
        kind: 'unknown_kind',
        account_ref: null,
        params: {},
        checkpoint: null,
      },
      makeRefreshContext().ctx,
    );
    expect(badKind).toMatchObject({
      type: 'error',
      code: 'invalid_query',
      scope: 'query',
    });

    expect(fetchCalls).toBe(0);
  });
});

describe('MangaDex latest_chapters over loopback HTTP server', () => {
  it('fetches zh/zh-hk chapters with safe+suggestive isolation, decodes base36 mu into cross-site keys, and filters out 18x leakage', async () => {
    const muBase36 = '7c3c68x';
    const expectedMuNumeric = decodeMangaUpdatesBase36(muBase36);
    expect(expectedMuNumeric).toBeTruthy();

    const receivedRequests: Array<{
      url: string;
      userAgent: string | undefined;
    }> = [];

    const { baseUrl } = await startHttpServer((req, res) => {
      receivedRequests.push({
        url: req.url ?? '',
        userAgent: req.headers['user-agent'],
      });
      const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
      const offset = Number(parsed.searchParams.get('offset') ?? '0');

      res.statusCode = 200;
      res.setHeader('content-type', 'application/json');

      if (offset === 0) {
        res.end(
          JSON.stringify({
            result: 'ok',
            response: 'collection',
            limit: 50,
            offset: 0,
            total: 51,
            data: [
              {
                id: CHAPTER_UUID_1,
                type: 'chapter',
                attributes: {
                  volume: '12',
                  chapter: '125.0',
                  title: '星海的彼岸',
                  translatedLanguage: 'zh',
                  publishAt: '2026-12-17T08:00:00+00:00',
                },
                relationships: [
                  {
                    id: MANGA_UUID_1,
                    type: 'manga',
                    attributes: {
                      title: { en: 'Starlight Journey' },
                      altTitles: [
                        { 'zh-hk': '星海旅途' },
                        { zh: '星海旅途（简）' },
                      ],
                      links: {
                        mu: muBase36,
                        al: '118586',
                        mal: '126287',
                      },
                      contentRating: 'safe',
                    },
                  },
                  {
                    id: '99999999-1111-2222-3333-444444444444',
                    type: 'scanlation_group',
                    attributes: { name: '潮目汉化组' },
                  },
                ],
              },
              // Non-numeric / range chapter -> falls back to mangadex.chapter:<uuid>
              {
                id: CHAPTER_UUID_2,
                type: 'chapter',
                attributes: {
                  volume: '12',
                  chapter: '125-126',
                  title: '合刊特别篇',
                  translatedLanguage: 'zh-hk',
                  publishAt: '2026-12-17T07:00:00+00:00',
                },
                relationships: [
                  {
                    id: MANGA_UUID_1,
                    type: 'manga',
                    attributes: {
                      title: { en: 'Starlight Journey' },
                      altTitles: [{ zh: '星海旅途（简）' }],
                      links: { mu: muBase36 },
                      contentRating: 'suggestive',
                    },
                  },
                ],
              },
              // Defense-in-depth: unexpected pornographic item must be filtered out
              {
                id: CHAPTER_UUID_3,
                type: 'chapter',
                attributes: {
                  chapter: '1',
                  translatedLanguage: 'zh',
                  publishAt: '2026-12-17T06:00:00+00:00',
                },
                relationships: [
                  {
                    id: MANGA_UUID_2,
                    type: 'manga',
                    attributes: {
                      title: { zh: '不应出现的18x作品' },
                      contentRating: 'pornographic',
                    },
                  },
                ],
              },
            ],
          }),
        );
        return;
      }

      // Page 2 (offset=50)
      res.end(
        JSON.stringify({
          result: 'ok',
          response: 'collection',
          limit: 50,
          offset: 50,
          total: 51,
          data: [
            {
              id: CHAPTER_UUID_4,
              type: 'chapter',
              attributes: {
                volume: null,
                chapter: null,
                title: '冬日短篇',
                translatedLanguage: 'zh',
                publishAt: '2026-12-16T12:00:00+00:00',
              },
              relationships: [
                {
                  id: MANGA_UUID_2,
                  type: 'manga',
                  attributes: {
                    title: { ja: '冬の短編' },
                    contentRating: 'safe',
                  },
                },
              ],
            },
          ],
        }),
      );
    });

    const runtime = new MangaDexSourceRuntime({
      baseUrlOverride: baseUrl,
      allowLoopbackForTests: true,
    });

    const { ctx, pages } = makeRefreshContext();
    const result = await runtime.refresh(
      {
        mode: 'baseline',
        kind: 'latest_chapters',
        account_ref: null,
        params: {
          translated_languages: 'zh,zh-hk',
          content_rating: 'safe_suggestive',
          limit_pages: 2,
        },
        checkpoint: null,
      },
      ctx,
    );

    expect(result).toEqual({
      type: 'done',
      coverage: 'end',
      checkpoint: null,
    });
    expect(receivedRequests).toHaveLength(2);
    expect(receivedRequests[0]?.userAgent).toContain('Shiome/');

    const firstUrl = new URL(receivedRequests[0]!.url, baseUrl);
    expect(firstUrl.pathname).toBe('/chapter');
    expect(firstUrl.searchParams.get('limit')).toBe('50');
    expect(firstUrl.searchParams.get('offset')).toBe('0');
    expect(firstUrl.searchParams.get('order[publishAt]')).toBe('desc');
    expect(firstUrl.searchParams.getAll('includes[]')).toEqual([
      'manga',
      'scanlation_group',
    ]);
    expect(firstUrl.searchParams.getAll('translatedLanguage[]')).toEqual([
      'zh',
      'zh-hk',
    ]);
    expect(firstUrl.searchParams.getAll('contentRating[]')).toEqual([
      'safe',
      'suggestive',
    ]);

    expect(pages).toHaveLength(2);
    expect(pages[0]?.scanned).toBe(3);
    // Pornographic entry was dropped -> 2 items remain on page 1
    expect(pages[0]?.items).toHaveLength(2);

    const ch1 = EntryItemSchema.parse(pages[0]!.items[0]!);
    expect(ch1.id).toBe(`mangadex:chapter:${CHAPTER_UUID_1}`);
    expect(ch1.published).toBe('2026-12-17T08:00:00+00:00');
    expect(ch1.refs).toHaveLength(1);
    expect(ch1.refs[0]?.id).toBe('main');
    expect(ch1.refs[0]?.title).toBe('星海旅途（简） 第125话 · 星海的彼岸');
    expect(ch1.refs[0]?.key).toEqual({
      namespace: 'manga.chapter',
      value: `manga.mangadex=${MANGA_UUID_1}#ch:125`,
    });
    expect(ch1.refs[0]?.metadata).toMatchObject({
      series_title: '星海旅途（简）',
      series_key: `manga.mangadex:${MANGA_UUID_1}`,
      unit_kind: 'chapter',
      chapter: '125.0',
      volume: '12',
      chapter_title: '星海的彼岸',
      language: 'zh',
      scanlation_group: '潮目汉化组',
      content_rating: 'safe',
      url: `https://mangadex.org/chapter/${CHAPTER_UUID_1}`,
    });
    expect(ch1.refs[0]?.metadata?.alternate_keys).toEqual([
      `mangadex.chapter:${CHAPTER_UUID_1}`,
      `manga.chapter:manga.mu=${expectedMuNumeric}#ch:125`,
      `manga.mu:${expectedMuNumeric}`,
      'manga.chapter:manga.anilist=118586#ch:125',
      'manga.anilist:118586',
      'manga.chapter:manga.mal=126287#ch:125',
      'manga.mal:126287',
    ]);

    // Range chapter "125-126" MUST NOT fabricate manga.chapter key -> falls back to mangadex.chapter:<uuid>
    const ch2 = EntryItemSchema.parse(pages[0]!.items[1]!);
    expect(ch2.refs[0]?.key).toEqual({
      namespace: 'mangadex.chapter',
      value: CHAPTER_UUID_2,
    });
    expect(ch2.refs[0]?.metadata?.alternate_keys).toEqual([
      `manga.mu:${expectedMuNumeric}`,
    ]);

    // Page 2 oneshot chapter without chapter/volume falls back to mangadex.chapter:<uuid>
    const ch4 = EntryItemSchema.parse(pages[1]!.items[0]!);
    expect(ch4.id).toBe(`mangadex:chapter:${CHAPTER_UUID_4}`);
    expect(ch4.refs[0]?.title).toBe('冬の短編 · 冬日短篇');
    expect(ch4.refs[0]?.key).toEqual({
      namespace: 'mangadex.chapter',
      value: CHAPTER_UUID_4,
    });

    // Window-capped scan (limit_pages=1 while total=51) reports coverage: 'window'
    const { ctx: winCtx, pages: winPages } = makeRefreshContext();
    const winRes = await runtime.refresh(
      {
        mode: 'baseline',
        kind: 'latest_chapters',
        account_ref: null,
        params: {
          translated_languages: 'zh,zh-hk',
          content_rating: 'safe_suggestive',
          limit_pages: 1,
        },
        checkpoint: null,
      },
      winCtx,
    );
    expect(winRes).toEqual({
      type: 'done',
      coverage: 'window',
      checkpoint: null,
    });
    expect(winPages).toHaveLength(1);
  });

  it('supports single-series tracking with manga_id and maps 404 on explicit manga_id to invalid_query', async () => {
    const seenUrls: string[] = [];
    const runtime = new MangaDexSourceRuntime({
      fetchImpl: async (input) => {
        const url = String(input);
        seenUrls.push(url);
        return makeJsonResponse(
          {
            result: 'error',
            errors: [{ status: 404, title: 'not_found_http_exception' }],
          },
          { status: 404 },
        );
      },
    });

    const { ctx } = makeRefreshContext();
    const res = await runtime.refresh(
      {
        mode: 'baseline',
        kind: 'latest_chapters',
        account_ref: null,
        params: {
          translated_languages: 'zh',
          content_rating: 'safe',
          manga_id: MANGA_UUID_1,
          limit_pages: 1,
        },
        checkpoint: null,
      },
      ctx,
    );

    expect(res).toMatchObject({
      type: 'error',
      code: 'invalid_query',
      scope: 'query',
    });
    expect(seenUrls).toHaveLength(1);
    const parsedUrl = new URL(seenUrls[0]!);
    expect(parsedUrl.hostname).toBe('api.mangadex.org');
    expect(parsedUrl.pathname).toBe('/chapter');
    expect(parsedUrl.searchParams.get('manga')).toBe(MANGA_UUID_1);
    expect(parsedUrl.searchParams.getAll('contentRating[]')).toEqual(['safe']);
  });
});

describe('MangaDex manga_list, error semantics, empty lists, and security boundaries', () => {
  it('fetches series discovery via GET /manga with external keys and never fabricates metadata.rank', async () => {
    const muBase36 = '4g5k92a';
    const expectedMu = decodeMangaUpdatesBase36(muBase36);
    const seenUrls: string[] = [];

    const runtime = new MangaDexSourceRuntime({
      fetchImpl: async (input) => {
        seenUrls.push(String(input));
        return makeJsonResponse({
          result: 'ok',
          response: 'collection',
          limit: 30,
          offset: 0,
          total: 1,
          data: [
            {
              id: MANGA_UUID_1,
              type: 'manga',
              attributes: {
                title: { en: 'Dungeon Explorer' },
                altTitles: [{ zh: '迷宫探险记' }],
                contentRating: 'safe',
                status: 'ongoing',
                updatedAt: '2026-12-17T09:30:00+00:00',
                links: {
                  mu: muBase36,
                  al: '30001',
                  mal: '40002',
                },
                tags: [
                  {
                    id: 'tag-1',
                    type: 'tag',
                    attributes: {
                      name: { en: 'Adventure', zh: '冒险' },
                    },
                  },
                  {
                    id: 'tag-2',
                    type: 'tag',
                    attributes: {
                      name: { en: 'Comedy' },
                    },
                  },
                ],
              },
            },
          ],
        });
      },
    });

    const { ctx, pages } = makeRefreshContext();
    const res = await runtime.refresh(
      {
        mode: 'baseline',
        kind: 'manga_list',
        account_ref: null,
        params: {
          order: 'followedCount',
          keyword: '迷宫',
          content_rating: 'safe',
          available_language: 'zh',
          limit_pages: 2,
        },
        checkpoint: null,
      },
      ctx,
    );

    expect(res).toEqual({
      type: 'done',
      coverage: 'end',
      checkpoint: null,
    });
    expect(seenUrls).toHaveLength(1);
    const reqUrl = new URL(seenUrls[0]!);
    expect(reqUrl.hostname).toBe('api.mangadex.org');
    expect(reqUrl.pathname).toBe('/manga');
    expect(reqUrl.searchParams.get('limit')).toBe('30');
    expect(reqUrl.searchParams.get('order[followedCount]')).toBe('desc');
    expect(reqUrl.searchParams.get('title')).toBe('迷宫');
    expect(reqUrl.searchParams.getAll('contentRating[]')).toEqual(['safe']);
    expect(
      reqUrl.searchParams.getAll('availableTranslatedLanguage[]'),
    ).toEqual(['zh']);

    expect(pages).toHaveLength(1);
    const item = EntryItemSchema.parse(pages[0]!.items[0]!);
    expect(item.id).toBe(`mangadex:manga:${MANGA_UUID_1}`);
    expect(item.refs).toHaveLength(1);
    expect(item.refs[0]?.title).toBe('迷宫探险记');
    expect(item.refs[0]?.key).toEqual({
      namespace: 'manga.mangadex',
      value: MANGA_UUID_1,
    });
    expect(item.refs[0]?.metadata).toEqual({
      unit_kind: 'series',
      content_rating: 'safe',
      status: 'ongoing',
      tags: ['冒险', 'Comedy'],
      alternate_keys: [
        `manga.mu:${expectedMu}`,
        'manga.anilist:30001',
        'manga.mal:40002',
      ],
      url: `https://mangadex.org/title/${MANGA_UUID_1}`,
    });
    expect(item.refs[0]?.metadata?.rank).toBeUndefined();
  });

  it('classifies HTTP 429 (with Retry-After and X-RateLimit-Retry-After) and HTTP 403 as limited, and 5xx as unreachable', async () => {
    // 1. Standard Retry-After
    const rt429 = new MangaDexSourceRuntime({
      fetchImpl: async () =>
        makeJsonResponse(
          { result: 'error' },
          { status: 429, headers: { 'retry-after': '45' } },
        ),
    });
    const res429 = await rt429.refresh(
      {
        mode: 'baseline',
        kind: 'latest_chapters',
        account_ref: null,
        params: { limit_pages: 1 },
        checkpoint: null,
      },
      makeRefreshContext().ctx,
    );
    expect(res429).toMatchObject({
      type: 'error',
      code: 'limited',
      scope: 'source',
      retry_after_s: 45,
    });

    // 2. MangaDex X-RateLimit-Retry-After epoch fallback
    const futureEpoch = Math.floor(Date.now() / 1000) + 30;
    const rtReset = new MangaDexSourceRuntime({
      fetchImpl: async () =>
        makeJsonResponse(
          { result: 'error' },
          {
            status: 429,
            headers: { 'x-ratelimit-retry-after': String(futureEpoch) },
          },
        ),
    });
    const resReset = await rtReset.refresh(
      {
        mode: 'baseline',
        kind: 'latest_chapters',
        account_ref: null,
        params: { limit_pages: 1 },
        checkpoint: null,
      },
      makeRefreshContext().ctx,
    );
    expect(resReset).toMatchObject({
      type: 'error',
      code: 'limited',
      scope: 'source',
    });
    expect(
      resReset.type === 'error' ? resReset.retry_after_s : 0,
    ).toBeGreaterThanOrEqual(20);

    // 3. HTTP 403 -> limited (never auth_required)
    const rt403 = new MangaDexSourceRuntime({
      fetchImpl: async () => makeJsonResponse({ result: 'error' }, { status: 403 }),
    });
    const res403 = await rt403.refresh(
      {
        mode: 'baseline',
        kind: 'manga_list',
        account_ref: null,
        params: { limit_pages: 1 },
        checkpoint: null,
      },
      makeRefreshContext().ctx,
    );
    expect(res403).toMatchObject({
      type: 'error',
      code: 'limited',
      scope: 'source',
    });

    // 4. HTTP 503 -> unreachable
    const rt503 = new MangaDexSourceRuntime({
      fetchImpl: async () =>
        makeJsonResponse({ result: 'error' }, { status: 503 }),
    });
    const res503 = await rt503.refresh(
      {
        mode: 'baseline',
        kind: 'manga_list',
        account_ref: null,
        params: { limit_pages: 1 },
        checkpoint: null,
      },
      makeRefreshContext().ctx,
    );
    expect(res503).toMatchObject({
      type: 'error',
      code: 'unreachable',
      scope: 'source',
    });
  });

  it('treats result="ok" with empty data[] as valid empty list, and malformed responses as parse_failed', async () => {
    // Valid empty collection
    const rtEmpty = new MangaDexSourceRuntime({
      fetchImpl: async () =>
        makeJsonResponse({
          result: 'ok',
          response: 'collection',
          data: [],
          limit: 50,
          offset: 0,
          total: 0,
        }),
    });
    const { ctx: emptyCtx, pages: emptyPages } = makeRefreshContext();
    const emptyRes = await rtEmpty.refresh(
      {
        mode: 'baseline',
        kind: 'latest_chapters',
        account_ref: null,
        params: { limit_pages: 2 },
        checkpoint: null,
      },
      emptyCtx,
    );
    expect(emptyRes).toEqual({
      type: 'done',
      coverage: 'end',
      checkpoint: null,
    });
    expect(emptyPages).toEqual([{ number: 1, scanned: 0, items: [] }]);

    // Non-JSON HTML body -> parse_failed
    const rtHtml = new MangaDexSourceRuntime({
      fetchImpl: async () =>
        new Response('<html><body>Maintenance</body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        }),
    });
    const htmlRes = await rtHtml.refresh(
      {
        mode: 'baseline',
        kind: 'latest_chapters',
        account_ref: null,
        params: { limit_pages: 1 },
        checkpoint: null,
      },
      makeRefreshContext().ctx,
    );
    expect(htmlRes).toMatchObject({
      type: 'error',
      code: 'parse_failed',
      scope: 'query',
    });

    // Direct parser checks for result !== 'ok', non-array data, and all-malformed rows
    const commonOpts = {
      offset: 0,
      pageSize: 50,
      allowedContentRatings: ['safe', 'suggestive'] as const,
      webBaseUrl: 'https://mangadex.org',
      webAllowedHosts: MANGADEX_ALLOWED_HOSTS,
    };
    expect(
      parseMangaDexChaptersPage({ result: 'error', data: [] }, commonOpts),
    ).toMatchObject({ ok: false, error: { code: 'parse_failed' } });
    expect(
      parseMangaDexChaptersPage({ result: 'ok', data: {} }, commonOpts),
    ).toMatchObject({ ok: false, error: { code: 'parse_failed' } });
    expect(
      parseMangaDexChaptersPage(
        { result: 'ok', data: [{ id: 'bad-id', attributes: {} }] },
        commonOpts,
      ),
    ).toMatchObject({ ok: false, error: { code: 'parse_failed' } });
    expect(
      parseMangaDexMangaListPage(
        { result: 'ok', data: [{ id: 'not-uuid', attributes: {} }] },
        commonOpts,
      ),
    ).toMatchObject({ ok: false, error: { code: 'parse_failed' } });
  });

  it('blocks cross-host redirects away from api.mangadex.org (even to mangadex.org or third-party hosts)', async () => {
    const { baseUrl } = await startHttpServer((_req, res) => {
      res.statusCode = 302;
      res.setHeader('location', 'https://mangadex.org/chapter/redirected');
      res.end();
    });

    const runtime = new MangaDexSourceRuntime({
      baseUrlOverride: baseUrl,
      allowLoopbackForTests: true,
    });

    const res = await runtime.refresh(
      {
        mode: 'baseline',
        kind: 'latest_chapters',
        account_ref: null,
        params: { limit_pages: 1 },
        checkpoint: null,
      },
      makeRefreshContext().ctx,
    );
    expect(res).toMatchObject({
      type: 'error',
      code: 'limited',
    });
  });
});
