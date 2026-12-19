import {
  validateQueryParams,
  type RefreshInput,
  type RefreshResult,
  type SourceRefreshContext,
  type SourceRuntime,
} from '@shiome/shared';
import {
  SUWAYOMI_SOURCE_DESCRIPTOR,
  SUWAYOMI_SOURCE_ID,
} from './descriptor.js';
import {
  parseSuwayomiCategoryId,
  parseSuwayomiChaptersResponse,
  parseSuwayomiMangaId,
  type SuwayomiOrderBy,
} from './parser.js';

export interface SuwayomiRuntimeOptions {
  fetchImpl?: typeof fetch;
  baseUrlOverride?: string;
  webUrlOverride?: string;
  tokenOverride?: string;
  timeoutMs?: number;
}

const PAGE_SIZE = 50;
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

const LIBRARY_UPDATES_QUERY = `
query ShiomeLibraryUpdates($first: Int!, $offset: Int!, $orderBy: ChapterOrderBy!) {
  chapters(
    first: $first
    offset: $offset
    orderBy: $orderBy
    orderByType: DESC
    filter: { inLibrary: { equalTo: true } }
  ) {
    nodes {
      id
      name
      chapterNumber
      uploadDate
      fetchedAt
      scanlator
      mangaId
      manga {
        id
        title
        source {
          name
          lang
          displayName
        }
        categories {
          nodes {
            id
            name
          }
        }
      }
    }
    pageInfo {
      hasNextPage
    }
  }
}
`.trim();

const MANGA_CHAPTERS_QUERY = `
query ShiomeMangaChapters($first: Int!, $offset: Int!, $mangaId: Int!) {
  chapters(
    first: $first
    offset: $offset
    orderBy: SOURCE_ORDER
    orderByType: DESC
    condition: { mangaId: $mangaId }
  ) {
    nodes {
      id
      name
      chapterNumber
      uploadDate
      fetchedAt
      scanlator
      mangaId
      manga {
        id
        title
        source {
          name
          lang
          displayName
        }
        categories {
          nodes {
            id
            name
          }
        }
      }
    }
    pageInfo {
      hasNextPage
    }
  }
}
`.trim();

export function parseConfiguredSuwayomiBaseUrl(
  raw: string | undefined,
): { ok: true; graphqlUrl: string } | { ok: false; message: string } {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed) {
    return {
      ok: false,
      message:
        '未配置 Suwayomi 服务地址：请通过实例级环境变量 SHIOME_SUWAYOMI_URL 注入（例如 http://127.0.0.1:4567），本来源不从网页表单接收任意 URL',
    };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      ok: false,
      message: '环境变量 SHIOME_SUWAYOMI_URL 不是有效的 HTTP(S) URL',
    };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      ok: false,
      message: '环境变量 SHIOME_SUWAYOMI_URL 仅支持 http: 或 https: 协议',
    };
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return {
      ok: false,
      message: '环境变量 SHIOME_SUWAYOMI_URL 不应内嵌凭据，请使用独立环境变量配置鉴权',
    };
  }
  const base = `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
  const graphqlUrl = base.endsWith('/api/graphql') ? base : `${base}/api/graphql`;
  return { ok: true, graphqlUrl };
}

export function parseConfiguredSuwayomiWebUrl(raw: string | undefined): string | null {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    if (parsed.username !== '' || parsed.password !== '') return null;
    if (parsed.port !== '') return null;
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
  } catch {
    return null;
  }
}

export class SuwayomiSourceRuntime implements SourceRuntime {
  public readonly id = SUWAYOMI_SOURCE_ID;
  private readonly fetchImpl: typeof fetch;
  private readonly baseUrlOverride?: string;
  private readonly webUrlOverride?: string;
  private readonly tokenOverride?: string;
  private readonly timeoutMs: number;

  public constructor(options: SuwayomiRuntimeOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.baseUrlOverride = options.baseUrlOverride;
    this.webUrlOverride = options.webUrlOverride;
    this.tokenOverride = options.tokenOverride;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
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

    const queryDesc = SUWAYOMI_SOURCE_DESCRIPTOR.queries.find(
      (q) => q.kind === input.kind,
    );
    if (!queryDesc) {
      return {
        type: 'error',
        code: 'invalid_query',
        scope: 'query',
        message: `Suwayomi 不支持查询类型：${input.kind}`,
      };
    }

    if (input.checkpoint !== null) {
      return {
        type: 'error',
        code: 'invalid_checkpoint',
        scope: 'query',
        message: 'Suwayomi 只读窗口查询不支持旧游标格式',
      };
    }

    const validation = validateQueryParams(queryDesc, input.params);
    if (!validation.ok) {
      return {
        type: 'error',
        code: 'invalid_query',
        scope: 'query',
        message: Object.values(validation.errors).join('；'),
      };
    }

    const endpoint = parseConfiguredSuwayomiBaseUrl(
      this.baseUrlOverride ?? process.env.SHIOME_SUWAYOMI_URL,
    );
    if (!endpoint.ok) {
      return {
        type: 'error',
        code: 'invalid_query',
        scope: 'source',
        message: endpoint.message,
      };
    }

    const webBaseUrl = parseConfiguredSuwayomiWebUrl(
      this.webUrlOverride ?? process.env.SHIOME_SUWAYOMI_WEB_URL,
    );
    const bearerToken = (
      this.tokenOverride ??
      process.env.SHIOME_SUWAYOMI_TOKEN ??
      ''
    ).trim();

    const params = validation.value;
    const limitPages = Number(params.limit_pages ?? 1);

    let queryDoc: string;
    let baseVars: Record<string, unknown>;
    let categoryId: number | null = null;
    let keyword: string | null = null;

    if (input.kind === 'library_updates') {
      const orderBy = String(params.order_by ?? 'FETCHED_AT') as SuwayomiOrderBy;
      if (orderBy !== 'FETCHED_AT' && orderBy !== 'UPLOAD_DATE') {
        return {
          type: 'error',
          code: 'invalid_query',
          scope: 'query',
          message: `不支持的排序字段：${orderBy}`,
        };
      }
      const parsedCat = parseSuwayomiCategoryId(params.category_id);
      if (!parsedCat.ok) {
        return {
          type: 'error',
          code: 'invalid_query',
          scope: 'query',
          message: parsedCat.message,
        };
      }
      categoryId = parsedCat.id;
      keyword = typeof params.keyword === 'string' && params.keyword.trim() ? params.keyword.trim() : null;
      queryDoc = LIBRARY_UPDATES_QUERY;
      baseVars = { orderBy };
    } else {
      const parsedManga = parseSuwayomiMangaId(params.manga_id);
      if (!parsedManga.ok) {
        return {
          type: 'error',
          code: 'invalid_query',
          scope: 'query',
          message: parsedManga.message,
        };
      }
      queryDoc = MANGA_CHAPTERS_QUERY;
      baseVars = { mangaId: parsedManga.id };
    }

    let reachedEnd = false;
    for (let pageIndex = 0; pageIndex < limitPages; pageIndex++) {
      if (ctx.signal.aborted) {
        return {
          type: 'error',
          code: 'cancelled',
          scope: 'query',
          message: '刷新已取消',
        };
      }

      const fetchRes = await this.#postGraphql(
        endpoint.graphqlUrl,
        {
          query: queryDoc,
          variables: {
            ...baseVars,
            first: PAGE_SIZE,
            offset: pageIndex * PAGE_SIZE,
          },
        },
        bearerToken,
        ctx.signal,
      );

      if (!fetchRes.ok) {
        return fetchRes.error;
      }

      const parsed = parseSuwayomiChaptersResponse(fetchRes.json, {
        webBaseUrl,
        categoryId,
        keyword,
      });
      if (!parsed.ok) {
        return {
          type: 'error',
          code: 'parse_failed',
          scope: 'query',
          message: parsed.message,
        };
      }

      await ctx.emitPage({
        number: pageIndex + 1,
        items: parsed.page.items,
        scanned: parsed.page.scanned,
      });

      if (!parsed.page.hasNext || parsed.page.scanned < PAGE_SIZE) {
        reachedEnd = true;
        break;
      }
    }

    return {
      type: 'done',
      checkpoint: null,
      coverage: reachedEnd ? 'end' : 'window',
    };
  }

  async #postGraphql(
    url: string,
    body: Record<string, unknown>,
    bearerToken: string,
    signal: AbortSignal,
  ): Promise<
    | { ok: true; json: unknown }
    | { ok: false; error: Extract<RefreshResult, { type: 'error' }> }
  > {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('timeout')), this.timeoutMs);
    const onParentAbort = () => controller.abort(signal.reason);
    signal.addEventListener('abort', onParentAbort, { once: true });

    try {
      const headers: Record<string, string> = {
        'content-type': 'application/json',
        accept: 'application/json',
        'user-agent': 'Shiome/0.1.0 (read-only suwayomi bridge)',
      };
      if (bearerToken) {
        headers.authorization = `Bearer ${bearerToken}`;
      }

      const res = await this.fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        redirect: 'error',
        signal: controller.signal,
      });

      if (res.status === 401) {
        return {
          ok: false,
          error: {
            type: 'error',
            code: 'auth_required',
            scope: 'source',
            message: 'Suwayomi 服务要求鉴权（HTTP 401），请检查实例环境变量 SHIOME_SUWAYOMI_TOKEN',
          },
        };
      }
      if (res.status === 403 || res.status === 429) {
        return {
          ok: false,
          error: {
            type: 'error',
            code: 'limited',
            scope: 'source',
            message: `Suwayomi 接口返回受限状态（HTTP ${res.status}）`,
          },
        };
      }
      if (res.status >= 500) {
        return {
          ok: false,
          error: {
            type: 'error',
            code: 'unreachable',
            scope: 'source',
            message: `Suwayomi 服务暂时不可用（HTTP ${res.status}）`,
          },
        };
      }
      if (!res.ok) {
        return {
          ok: false,
          error: {
            type: 'error',
            code: 'parse_failed',
            scope: 'query',
            message: `Suwayomi 接口返回异常状态（HTTP ${res.status}）`,
          },
        };
      }

      const text = await res.text();
      if (Buffer.byteLength(text, 'utf8') > MAX_RESPONSE_BYTES) {
        return {
          ok: false,
          error: {
            type: 'error',
            code: 'parse_failed',
            scope: 'query',
            message: 'Suwayomi GraphQL 响应超过大小上限',
          },
        };
      }

      try {
        return { ok: true, json: JSON.parse(text) };
      } catch {
        return {
          ok: false,
          error: {
            type: 'error',
            code: 'parse_failed',
            scope: 'query',
            message: 'Suwayomi 接口返回的不是有效 JSON',
          },
        };
      }
    } catch (err) {
      if (signal.aborted) {
        return {
          ok: false,
          error: {
            type: 'error',
            code: 'cancelled',
            scope: 'query',
            message: '刷新已取消',
          },
        };
      }
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        error: {
          type: 'error',
          code: 'unreachable',
          scope: 'source',
          message: `无法连接 Suwayomi 服务（${msg.includes('timeout') ? '请求超时' : '网络不可达'}）`,
        },
      };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onParentAbort);
    }
  }
}
