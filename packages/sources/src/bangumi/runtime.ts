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
  BANGUMI_ALLOWED_HOSTS,
  BANGUMI_SOURCE_DESCRIPTOR,
} from './descriptor.js';
import {
  parseBangumiSubjectId,
  parseBangumiSubjectListPage,
  parseBangumiTags,
  parseBangumiVolumesResponse,
  type BangumiCatalogSort,
  type BangumiSearchSort,
} from './parser.js';

export interface BangumiRuntimeOptions {
  fetchImpl?: typeof fetch;
  allowLoopbackForTests?: boolean;
  baseUrlOverride?: string;
  minIntervalMs?: number;
  timeoutMs?: number;
  userAgent?: string;
}

const DEFAULT_API_BASE_URL = 'https://api.bgm.tv';
const DEFAULT_WEB_BASE_URL = 'https://bgm.tv';
const DEFAULT_USER_AGENT =
  'Shiome/0.1.0 (https://github.com/QWERChin/shiome; read-only manga discovery)';

const CATALOG_PAGE_SIZE = 30;
const SEARCH_PAGE_SIZE = 20;
// Bangumi v0 book subcategory for manga (type=1, cat=1001)
const BANGUMI_BOOK_TYPE = 1;
const BANGUMI_MANGA_CAT = 1001;

function buildBangumiClient(options: BangumiRuntimeOptions): {
  apiBaseUrl: string;
  webBaseUrl: string;
  allowedHosts: string[];
  client: SafeHttpClient;
} {
  const allowedHosts = [...BANGUMI_ALLOWED_HOSTS];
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
        if (!allowedHosts.includes(host)) {
          allowedHosts.push(host);
        }
      }
    } catch {
      // Let SafeHttpClient validate and reject malformed baseUrlOverride
    }
  }

  const client = new SafeHttpClient({
    allowedHosts,
    allowLoopbackForTests: options.allowLoopbackForTests ?? false,
    fetchImpl: options.fetchImpl,
    minIntervalMs:
      options.minIntervalMs ??
      (options.fetchImpl || options.allowLoopbackForTests ? 0 : 1000),
    timeoutMs: options.timeoutMs,
    userAgent: options.userAgent ?? DEFAULT_USER_AGENT,
    defaultHeaders: {
      accept: 'application/json',
    },
  });

  return {
    apiBaseUrl,
    webBaseUrl: DEFAULT_WEB_BASE_URL,
    allowedHosts,
    client,
  };
}

export class BangumiSourceRuntime implements SourceRuntime {
  public readonly id = 'bangumi';
  private readonly apiBaseUrl: string;
  private readonly webBaseUrl: string;
  private readonly allowedHosts: string[];
  private readonly allowLoopbackForTests: boolean;
  private readonly client: SafeHttpClient;

  public constructor(options: BangumiRuntimeOptions = {}) {
    this.allowLoopbackForTests = Boolean(options.allowLoopbackForTests);
    const setup = buildBangumiClient(options);
    this.apiBaseUrl = setup.apiBaseUrl;
    this.webBaseUrl = setup.webBaseUrl;
    this.allowedHosts = setup.allowedHosts;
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

    const queryDesc = BANGUMI_SOURCE_DESCRIPTOR.queries.find(
      (q) => q.kind === input.kind,
    );
    if (!queryDesc) {
      return {
        type: 'error',
        code: 'invalid_query',
        scope: 'query',
        message: `Bangumi 不支持查询类型：${input.kind}`,
      };
    }

    if (input.checkpoint !== null) {
      return {
        type: 'error',
        code: 'invalid_checkpoint',
        scope: 'query',
        message: 'Bangumi 公开只读接口仅支持无游标扫描，无法识别现有进度格式',
      };
    }

    const validation = validateQueryParams(queryDesc, input.params);
    if (!validation.ok) {
      return {
        type: 'error',
        code: 'invalid_query',
        scope: 'query',
        message: `Bangumi 查询条件无效：${Object.values(validation.errors).join('；')}`,
      };
    }

    if (input.kind === 'catalog') {
      const sort = String(validation.value.sort) as BangumiCatalogSort;
      const limitPages = Number(validation.value.limit_pages ?? 1);
      return await this.runCatalog(sort, limitPages, ctx);
    }

    if (input.kind === 'search') {
      const keyword =
        typeof validation.value.keyword === 'string'
          ? validation.value.keyword.trim()
          : '';
      const rawTag =
        typeof validation.value.tag === 'string'
          ? validation.value.tag
          : undefined;
      const parsedTags = parseBangumiTags(rawTag);
      if (!parsedTags.ok) {
        return {
          type: 'error',
          code: 'invalid_query',
          scope: 'query',
          message: `Bangumi 标签条件无效：${parsedTags.message}`,
        };
      }
      if (keyword.length === 0 && parsedTags.tags.length === 0) {
        return {
          type: 'error',
          code: 'invalid_query',
          scope: 'query',
          message: 'Bangumi 检索需要至少填写搜索关键词或标签之一',
        };
      }
      const sort = String(validation.value.sort) as BangumiSearchSort;
      const limitPages = Number(validation.value.limit_pages ?? 1);
      return await this.runSearch(
        { keyword, tags: parsedTags.tags, sort, limitPages },
        ctx,
      );
    }

    const rawSubjectId =
      typeof validation.value.subject_id === 'string'
        ? validation.value.subject_id
        : undefined;
    const parsedId = parseBangumiSubjectId(rawSubjectId);
    if (!parsedId.ok) {
      return {
        type: 'error',
        code: 'invalid_query',
        scope: 'query',
        message: `Bangumi 条目 ID 无效：${parsedId.message}`,
      };
    }
    return await this.runVolumes(parsedId.subjectId, ctx);
  }

  private async requestJson(
    req: {
      method: 'GET' | 'POST';
      url: string;
      body?: string;
      notFoundCode: 'invalid_query' | 'parse_failed';
    },
    signal: AbortSignal,
  ): Promise<
    { ok: true; payload: unknown } | { ok: false; error: RefreshError }
  > {
    try {
      const res =
        req.method === 'POST'
          ? await this.client.post(req.url, {
              headers: { 'content-type': 'application/json' },
              body: req.body,
              signal,
            })
          : await this.client.get(req.url, { signal });

      const httpErr = classifyHttpResponse(res, {
        authScope: 'source',
        forbiddenScope: 'source',
        rateLimitScope: 'source',
        confirmationScope: 'source',
        notFoundCode: req.notFoundCode,
        expectJson: true,
      });
      if (httpErr) {
        return { ok: false, error: httpErr };
      }

      try {
        return { ok: true, payload: res.json() };
      } catch {
        return {
          ok: false,
          error: {
            type: 'error',
            code: 'parse_failed',
            scope: 'query',
            message: 'Bangumi API 返回无法解析的 JSON 响应',
          },
        };
      }
    } catch (err) {
      return { ok: false, error: classifyHttpError(err, { scope: 'source' }) };
    }
  }

  private async runCatalog(
    sort: BangumiCatalogSort,
    limitPages: number,
    ctx: SourceRefreshContext,
  ): Promise<RefreshResult> {
    let reachedNaturalEnd = false;

    for (let page = 1; page <= limitPages; page += 1) {
      if (ctx.signal.aborted) {
        return {
          type: 'error',
          code: 'cancelled',
          scope: 'query',
          message: '请求已取消',
        };
      }

      const offset = (page - 1) * CATALOG_PAGE_SIZE;
      const params = new URLSearchParams({
        type: String(BANGUMI_BOOK_TYPE),
        cat: String(BANGUMI_MANGA_CAT),
        sort,
        limit: String(CATALOG_PAGE_SIZE),
        offset: String(offset),
      });
      const url = `${this.apiBaseUrl}/v0/subjects?${params.toString()}`;

      const response = await this.requestJson(
        { method: 'GET', url, notFoundCode: 'parse_failed' },
        ctx.signal,
      );
      if (!response.ok) {
        return response.error;
      }

      const parsed = parseBangumiSubjectListPage(response.payload, {
        kind: 'catalog',
        offset,
        pageSize: CATALOG_PAGE_SIZE,
        webBaseUrl: this.webBaseUrl,
        allowedHosts: this.allowedHosts,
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

  private async runSearch(
    params: {
      keyword: string;
      tags: string[];
      sort: BangumiSearchSort;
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

      const offset = (page - 1) * SEARCH_PAGE_SIZE;
      const qs = new URLSearchParams({
        limit: String(SEARCH_PAGE_SIZE),
        offset: String(offset),
      });
      const url = `${this.apiBaseUrl}/v0/search/subjects?${qs.toString()}`;
      const bodyPayload = {
        keyword: params.keyword,
        sort: params.sort,
        filter: {
          type: [BANGUMI_BOOK_TYPE],
          ...(params.tags.length > 0 ? { tag: params.tags } : {}),
          nsfw: false,
        },
      };

      const response = await this.requestJson(
        {
          method: 'POST',
          url,
          body: JSON.stringify(bodyPayload),
          notFoundCode: 'parse_failed',
        },
        ctx.signal,
      );
      if (!response.ok) {
        return response.error;
      }

      const parsed = parseBangumiSubjectListPage(response.payload, {
        kind: 'search',
        offset,
        pageSize: SEARCH_PAGE_SIZE,
        webBaseUrl: this.webBaseUrl,
        allowedHosts: this.allowedHosts,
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

  private async runVolumes(
    subjectId: string,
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

    // Single read-only request only — strictly zero N+1 per-volume detail fan-out.
    const url = `${this.apiBaseUrl}/v0/subjects/${subjectId}/subjects`;
    const response = await this.requestJson(
      { method: 'GET', url, notFoundCode: 'invalid_query' },
      ctx.signal,
    );
    if (!response.ok) {
      return response.error;
    }

    const parsed = parseBangumiVolumesResponse(response.payload, {
      parentSubjectId: subjectId,
      webBaseUrl: this.webBaseUrl,
      allowedHosts: this.allowedHosts,
      allowLoopbackForTests: this.allowLoopbackForTests,
    });
    if (!parsed.ok) {
      return parsed.error;
    }

    await ctx.emitPage({
      number: 1,
      scanned: parsed.page.scanned,
      items: parsed.page.items,
    });

    return {
      type: 'done',
      coverage: 'end',
      checkpoint: null,
    };
  }
}
