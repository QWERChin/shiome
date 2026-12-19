import {
  validateQueryParams,
  type RefreshError,
  type RefreshInput,
  type RefreshResult,
  type SourceRefreshContext,
  type SourceRuntime,
} from '@shiome/shared';
import {
  SafeHttpClient,
  classifyHttpError,
  classifyHttpResponse,
  isLoopbackHostname,
  normalizeHostname,
} from '../shared/index.js';
import {
  MANGADEX_ALLOWED_HOSTS,
  MANGADEX_API_HOSTS,
  MANGADEX_SOURCE_DESCRIPTOR,
  MANGADEX_SOURCE_ID,
  type MangaDexContentRatingMode,
  type MangaDexLanguage,
  type MangaDexListOrder,
} from './descriptor.js';
import {
  parseMangaDexChaptersPage,
  parseMangaDexLanguages,
  parseMangaDexMangaListPage,
  parseMangaDexUuidParam,
  resolveMangaDexContentRatings,
  type MangaDexAllowedContentRating,
} from './parser.js';

export interface MangaDexRuntimeOptions {
  fetchImpl?: typeof fetch;
  allowLoopbackForTests?: boolean;
  baseUrlOverride?: string;
  minIntervalMs?: number;
  timeoutMs?: number;
  userAgent?: string;
}

const DEFAULT_API_BASE_URL = 'https://api.mangadex.org';
const DEFAULT_WEB_BASE_URL = 'https://mangadex.org';
const DEFAULT_USER_AGENT =
  'Shiome/0.1.0 (+https://github.com/shiome; read-only-manga-discovery)';
const CHAPTERS_PAGE_SIZE = 50;
const MANGA_LIST_PAGE_SIZE = 30;
const MAX_RETRY_AFTER_SECONDS = 86_400;

function parseRateLimitResetHeader(
  headerValue: string | null,
  nowMs: number,
): number | undefined {
  if (!headerValue) {
    return undefined;
  }
  const trimmed = headerValue.trim();
  if (!/^\d{9,12}$/.test(trimmed)) {
    return undefined;
  }
  const resetEpochSec = Number(trimmed);
  if (!Number.isSafeInteger(resetEpochSec)) {
    return undefined;
  }
  const delta = Math.ceil(resetEpochSec - nowMs / 1000);
  if (delta <= 0) {
    return undefined;
  }
  return Math.min(delta, MAX_RETRY_AFTER_SECONDS);
}

function buildMangaDexClient(options: MangaDexRuntimeOptions): {
  apiBaseUrl: string;
  webBaseUrl: string;
  webAllowedHosts: string[];
  client: SafeHttpClient;
} {
  // Outbound API requests and redirects are strictly locked to api.mangadex.org
  const apiAllowedHosts = [...MANGADEX_API_HOSTS];
  const webAllowedHosts = [...MANGADEX_ALLOWED_HOSTS];
  const rawBase = options.baseUrlOverride?.trim() || DEFAULT_API_BASE_URL;
  const apiBaseUrl = rawBase.replace(/\/+$/, '');

  if (options.baseUrlOverride && options.allowLoopbackForTests === true) {
    try {
      const parsed = new URL(apiBaseUrl);
      if (
        parsed.protocol === 'http:' &&
        isLoopbackHostname(parsed.hostname)
      ) {
        const host = normalizeHostname(parsed.hostname);
        if (!apiAllowedHosts.includes(host)) {
          apiAllowedHosts.push(host);
        }
      }
    } catch {
      // Let SafeHttpClient validate and reject malformed baseUrlOverride
    }
  }

  const client = new SafeHttpClient({
    allowedHosts: apiAllowedHosts,
    allowLoopbackForTests: options.allowLoopbackForTests ?? false,
    fetchImpl: options.fetchImpl,
    minIntervalMs:
      options.minIntervalMs ??
      (options.fetchImpl || options.allowLoopbackForTests ? 0 : 400),
    timeoutMs: options.timeoutMs,
    userAgent: options.userAgent ?? DEFAULT_USER_AGENT,
    defaultHeaders: {
      accept: 'application/json',
    },
  });

  return {
    apiBaseUrl,
    webBaseUrl: DEFAULT_WEB_BASE_URL,
    webAllowedHosts,
    client,
  };
}

export class MangaDexSourceRuntime implements SourceRuntime {
  public readonly id = MANGADEX_SOURCE_ID;
  private readonly apiBaseUrl: string;
  private readonly webBaseUrl: string;
  private readonly webAllowedHosts: string[];
  private readonly allowLoopbackForTests: boolean;
  private readonly client: SafeHttpClient;

  public constructor(options: MangaDexRuntimeOptions = {}) {
    this.allowLoopbackForTests = Boolean(options.allowLoopbackForTests);
    const setup = buildMangaDexClient(options);
    this.apiBaseUrl = setup.apiBaseUrl;
    this.webBaseUrl = setup.webBaseUrl;
    this.webAllowedHosts = setup.webAllowedHosts;
    this.client = setup.client;
  }

  public async refresh(
    input: RefreshInput,
    ctx: SourceRefreshContext,
  ): Promise<RefreshResult> {
    if (ctx.signal.aborted) {
      return {
        type: 'error',
        code: 'cancelled',
        scope: 'query',
        message: '请求已取消',
      };
    }

    const queryDesc = MANGADEX_SOURCE_DESCRIPTOR.queries.find(
      (q) => q.kind === input.kind,
    );
    if (!queryDesc) {
      return {
        type: 'error',
        code: 'invalid_query',
        scope: 'query',
        message: `MangaDex 不支持查询类型：${input.kind}`,
      };
    }

    if (input.checkpoint !== null) {
      return {
        type: 'error',
        code: 'invalid_checkpoint',
        scope: 'query',
        message: 'MangaDex 仅支持无游标窗口扫描，无法识别现有进度格式',
      };
    }

    const validation = validateQueryParams(queryDesc, input.params);
    if (!validation.ok) {
      return {
        type: 'error',
        code: 'invalid_query',
        scope: 'query',
        message: `MangaDex 查询条件无效：${Object.values(validation.errors).join('；')}`,
      };
    }

    const contentRatingMode = String(
      validation.value.content_rating,
    ) as MangaDexContentRatingMode;
    const allowedContentRatings =
      resolveMangaDexContentRatings(contentRatingMode);

    if (input.kind === 'latest_chapters') {
      const langRes = parseMangaDexLanguages(
        String(validation.value.translated_languages ?? 'zh,zh-hk'),
      );
      if (!langRes.ok) {
        return {
          type: 'error',
          code: 'invalid_query',
          scope: 'query',
          message: `MangaDex 语言参数无效：${langRes.message}`,
        };
      }

      const rawMangaId =
        typeof validation.value.manga_id === 'string'
          ? validation.value.manga_id
          : undefined;
      const mangaIdRes = parseMangaDexUuidParam(rawMangaId);
      if (!mangaIdRes.ok) {
        return {
          type: 'error',
          code: 'invalid_query',
          scope: 'query',
          message: `MangaDex 作品 ID 无效：${mangaIdRes.message}`,
        };
      }

      const limitPages = Number(validation.value.limit_pages ?? 2);
      return await this.runLatestChapters(
        {
          languages: langRes.languages,
          allowedContentRatings,
          mangaId: mangaIdRes.uuid,
          limitPages,
        },
        ctx,
      );
    }

    const order = String(validation.value.order) as MangaDexListOrder;
    const keyword =
      typeof validation.value.keyword === 'string'
        ? validation.value.keyword
        : undefined;
    const availableLanguage = String(
      validation.value.available_language ?? 'any',
    );
    const limitPages = Number(validation.value.limit_pages ?? 2);

    return await this.runMangaList(
      {
        order,
        keyword,
        allowedContentRatings,
        availableLanguage,
        limitPages,
      },
      ctx,
    );
  }

  private async fetchJson(
    url: string,
    opts: { notFoundCode: 'invalid_query' | 'parse_failed' },
    signal: AbortSignal,
  ): Promise<
    { ok: true; payload: unknown } | { ok: false; error: RefreshError }
  > {
    try {
      const res = await this.client.get(url, { signal });
      const httpErr = classifyHttpResponse(res, {
        authScope: 'query',
        forbiddenScope: 'source',
        rateLimitScope: 'source',
        confirmationScope: 'source',
        notFoundCode: opts.notFoundCode,
        expectJson: true,
      });

      if (httpErr) {
        if (
          res.status === 429 &&
          httpErr.code === 'limited' &&
          httpErr.retry_after_s === undefined
        ) {
          const resetSeconds = parseRateLimitResetHeader(
            res.headers.get('x-ratelimit-retry-after'),
            Date.now(),
          );
          if (resetSeconds !== undefined) {
            return {
              ok: false,
              error: {
                ...httpErr,
                retry_after_s: resetSeconds,
              },
            };
          }
        }
        return { ok: false, error: httpErr };
      }

      return { ok: true, payload: res.json() };
    } catch (err) {
      return {
        ok: false,
        error: classifyHttpError(err, { scope: 'source' }),
      };
    }
  }

  private async runLatestChapters(
    params: {
      languages: readonly MangaDexLanguage[];
      allowedContentRatings: readonly MangaDexAllowedContentRating[];
      mangaId: string | null;
      limitPages: number;
    },
    ctx: SourceRefreshContext,
  ): Promise<RefreshResult> {
    let reachedNaturalEnd = false;

    for (let page = 1; page <= params.limitPages; page += 1) {
      if (ctx.signal.aborted) {
        return {
          type: 'error',
          code: 'cancelled',
          scope: 'query',
          message: '请求已取消',
        };
      }

      const offset = (page - 1) * CHAPTERS_PAGE_SIZE;
      const query = new URLSearchParams();
      query.set('limit', String(CHAPTERS_PAGE_SIZE));
      query.set('offset', String(offset));
      query.set('order[publishAt]', 'desc');
      query.append('includes[]', 'manga');
      query.append('includes[]', 'scanlation_group');
      for (const lang of params.languages) {
        query.append('translatedLanguage[]', lang);
      }
      for (const rating of params.allowedContentRatings) {
        query.append('contentRating[]', rating);
      }
      if (params.mangaId) {
        query.set('manga', params.mangaId);
      }

      const endpoint = `${this.apiBaseUrl}/chapter?${query.toString()}`;
      const response = await this.fetchJson(
        endpoint,
        {
          notFoundCode: params.mangaId ? 'invalid_query' : 'parse_failed',
        },
        ctx.signal,
      );
      if (!response.ok) {
        return response.error;
      }

      const parsed = parseMangaDexChaptersPage(response.payload, {
        offset,
        pageSize: CHAPTERS_PAGE_SIZE,
        allowedContentRatings: params.allowedContentRatings,
        webBaseUrl: this.webBaseUrl,
        webAllowedHosts: this.webAllowedHosts,
        allowLoopbackForTests: this.allowLoopbackForTests,
      });
      if (!parsed.ok) {
        return parsed.error;
      }

      await ctx.emitPage({
        number: page,
        scanned: parsed.page.scanned,
        items: parsed.page.items,
      });

      if (!parsed.page.hasNext) {
        reachedNaturalEnd = true;
        break;
      }
    }

    return {
      type: 'done',
      coverage: reachedNaturalEnd ? 'end' : 'window',
      checkpoint: null,
    };
  }

  private async runMangaList(
    params: {
      order: MangaDexListOrder;
      keyword?: string;
      allowedContentRatings: readonly MangaDexAllowedContentRating[];
      availableLanguage: string;
      limitPages: number;
    },
    ctx: SourceRefreshContext,
  ): Promise<RefreshResult> {
    let reachedNaturalEnd = false;

    for (let page = 1; page <= params.limitPages; page += 1) {
      if (ctx.signal.aborted) {
        return {
          type: 'error',
          code: 'cancelled',
          scope: 'query',
          message: '请求已取消',
        };
      }

      const offset = (page - 1) * MANGA_LIST_PAGE_SIZE;
      const query = new URLSearchParams();
      query.set('limit', String(MANGA_LIST_PAGE_SIZE));
      query.set('offset', String(offset));
      query.set(`order[${params.order}]`, 'desc');
      for (const rating of params.allowedContentRatings) {
        query.append('contentRating[]', rating);
      }
      if (params.keyword) {
        query.set('title', params.keyword);
      }
      if (params.availableLanguage !== 'any') {
        query.append('availableTranslatedLanguage[]', params.availableLanguage);
      }

      const endpoint = `${this.apiBaseUrl}/manga?${query.toString()}`;
      const response = await this.fetchJson(
        endpoint,
        { notFoundCode: 'parse_failed' },
        ctx.signal,
      );
      if (!response.ok) {
        return response.error;
      }

      const parsed = parseMangaDexMangaListPage(response.payload, {
        offset,
        pageSize: MANGA_LIST_PAGE_SIZE,
        allowedContentRatings: params.allowedContentRatings,
        webBaseUrl: this.webBaseUrl,
        webAllowedHosts: this.webAllowedHosts,
        allowLoopbackForTests: this.allowLoopbackForTests,
      });
      if (!parsed.ok) {
        return parsed.error;
      }

      await ctx.emitPage({
        number: page,
        scanned: parsed.page.scanned,
        items: parsed.page.items,
      });

      if (!parsed.page.hasNext) {
        reachedNaturalEnd = true;
        break;
      }
    }

    return {
      type: 'done',
      coverage: reachedNaturalEnd ? 'end' : 'window',
      checkpoint: null,
    };
  }
}
