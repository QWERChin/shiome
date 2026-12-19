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
  type SafeHttpResponse,
} from '../shared/index.js';
import {
  MGSTAGE_ALLOWED_HOSTS,
  MGSTAGE_SOURCE_DESCRIPTOR,
} from './descriptor.js';
import {
  detectMgstageHtmlRestriction,
  parseMgstageCatalogJson,
  parseMgstageRankingHtml,
  type MgstageCatalogSort,
  type MgstageCategory,
  type MgstageRankingTerm,
} from './parser.js';

export interface MgstageRuntimeOptions {
  fetchImpl?: typeof fetch;
  allowLoopbackForTests?: boolean;
  baseUrlOverride?: string;
  rankingBaseUrlOverride?: string;
  catalogBaseUrlOverride?: string;
  minIntervalMs?: number;
  timeoutMs?: number;
}

const DEFAULT_RANKING_BASE_URL = 'https://www.mgstage.com';
const DEFAULT_CATALOG_BASE_URL = 'https://sp.mgstage.com';

const RANKING_TERM_MAP: Record<MgstageRankingTerm, string> = {
  daily: 'day',
  weekly: 'week',
  monthly: 'month',
};

const RANKING_CATEGORY_PREFIX_MAP: Record<MgstageCategory, string> = {
  all: '',
  shirouto: 'shiroutotv_',
  haishin: 'mgs_',
  rental: 'rental_',
};

const CATALOG_CATEGORY_TYPE_MAP: Record<MgstageCategory, string> = {
  all: 'top',
  shirouto: 'shirouto',
  haishin: 'haishin',
  rental: 'rental',
};

function addLoopbackHostIfAllowed(
  rawUrl: string | undefined,
  allowLoopbackForTests: boolean,
  allowedHosts: string[],
): void {
  if (!rawUrl || !allowLoopbackForTests) {
    return;
  }
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'http:' && isLoopbackHostname(parsed.hostname)) {
      const host = normalizeHostname(parsed.hostname);
      if (!allowedHosts.includes(host)) {
        allowedHosts.push(host);
      }
    }
  } catch {
    // Let SafeHttpClient reject malformed URLs
  }
}

function buildMgstageClient(options: MgstageRuntimeOptions): {
  rankingBaseUrl: string;
  catalogBaseUrl: string;
  allowedHosts: string[];
  client: SafeHttpClient;
} {
  const allowedHosts = [...MGSTAGE_ALLOWED_HOSTS];
  const allowLoopback = Boolean(options.allowLoopbackForTests);

  const rawRanking =
    options.rankingBaseUrlOverride?.trim() ||
    options.baseUrlOverride?.trim() ||
    DEFAULT_RANKING_BASE_URL;
  const rawCatalog =
    options.catalogBaseUrlOverride?.trim() ||
    options.baseUrlOverride?.trim() ||
    DEFAULT_CATALOG_BASE_URL;

  const rankingBaseUrl = rawRanking.replace(/\/+$/, '');
  const catalogBaseUrl = rawCatalog.replace(/\/+$/, '');

  addLoopbackHostIfAllowed(options.baseUrlOverride, allowLoopback, allowedHosts);
  addLoopbackHostIfAllowed(
    options.rankingBaseUrlOverride,
    allowLoopback,
    allowedHosts,
  );
  addLoopbackHostIfAllowed(
    options.catalogBaseUrlOverride,
    allowLoopback,
    allowedHosts,
  );

  const client = new SafeHttpClient({
    allowedHosts,
    allowLoopbackForTests: allowLoopback,
    fetchImpl: options.fetchImpl,
    minIntervalMs:
      options.minIntervalMs ??
      (options.fetchImpl || allowLoopback ? 0 : 250),
    timeoutMs: options.timeoutMs,
  });

  return { rankingBaseUrl, catalogBaseUrl, allowedHosts, client };
}

export class MgstageSourceRuntime implements SourceRuntime {
  public readonly id = 'mgstage';
  private readonly rankingBaseUrl: string;
  private readonly catalogBaseUrl: string;
  private readonly allowedHosts: string[];
  private readonly allowLoopbackForTests: boolean;
  private readonly client: SafeHttpClient;

  public constructor(options: MgstageRuntimeOptions = {}) {
    this.allowLoopbackForTests = Boolean(options.allowLoopbackForTests);
    const setup = buildMgstageClient(options);
    this.rankingBaseUrl = setup.rankingBaseUrl;
    this.catalogBaseUrl = setup.catalogBaseUrl;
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

    const queryDesc = MGSTAGE_SOURCE_DESCRIPTOR.queries.find(
      (q) => q.kind === input.kind,
    );
    if (!queryDesc) {
      return {
        type: 'error',
        code: 'invalid_query',
        scope: 'query',
        message: `MGStage 不支持查询类型：${input.kind}`,
      };
    }

    if (input.checkpoint !== null) {
      return {
        type: 'error',
        code: 'invalid_checkpoint',
        scope: 'query',
        message: 'MGStage 仅支持无游标窗口扫描，无法识别现有进度格式',
      };
    }

    const validation = validateQueryParams(queryDesc, input.params);
    if (!validation.ok) {
      return {
        type: 'error',
        code: 'invalid_query',
        scope: 'query',
        message: `MGStage 查询条件无效：${Object.values(validation.errors).join('；')}`,
      };
    }

    if (input.kind === 'ranking') {
      const term = String(validation.value.term) as MgstageRankingTerm;
      const category = String(validation.value.category) as MgstageCategory;
      const limitPages = Number(validation.value.limit_pages ?? 2);
      return await this.runRanking(term, category, limitPages, ctx);
    }

    if (input.kind === 'catalog') {
      const category = String(validation.value.category) as MgstageCategory;
      const sort = String(validation.value.sort) as MgstageCatalogSort;
      const limitPages = Number(validation.value.limit_pages ?? 2);
      return await this.runJsonApi(
        { kind: 'catalog', category, sort, limitPages },
        ctx,
      );
    }

    const keyword = String(validation.value.keyword);
    const limitPages = Number(validation.value.limit_pages ?? 2);
    return await this.runJsonApi(
      { kind: 'search', category: 'all', sort: 'new', keyword, limitPages },
      ctx,
    );
  }

  private async fetchRaw(
    url: string,
    signal: AbortSignal,
    headers?: Record<string, string>,
  ): Promise<{ ok: true; response: SafeHttpResponse } | { ok: false; error: RefreshError }> {
    try {
      const res = await this.client.get(url, { signal, headers });
      const httpErr = classifyHttpResponse(res, {
        authScope: 'query',
        // CRITICAL: MGStage HTTP 403 (geo-block / anti-bot) MUST be limited with scope: 'source'
        forbiddenScope: 'source',
        rateLimitScope: 'source',
        confirmationScope: 'source',
        notFoundCode: 'invalid_query',
      });
      if (httpErr) {
        return { ok: false, error: httpErr };
      }
      return { ok: true, response: res };
    } catch (err) {
      return { ok: false, error: classifyHttpError(err, { scope: 'source' }) };
    }
  }

  private async runRanking(
    term: MgstageRankingTerm,
    category: MgstageCategory,
    limitPages: number,
    ctx: SourceRefreshContext,
  ): Promise<RefreshResult> {
    const idParam = `${RANKING_CATEGORY_PREFIX_MAP[category]}${RANKING_TERM_MAP[term]}`;

    for (let page = 1; page <= limitPages; page += 1) {
      if (ctx.signal.aborted) {
        return {
          type: 'error',
          code: 'cancelled',
          scope: 'query',
          message: '请求已取消',
        };
      }

      const query = new URLSearchParams({ id: idParam });
      if (page > 1) {
        query.set('page', String(page));
      }
      const url = `${this.rankingBaseUrl}/ranking/ranking.php?${query.toString()}`;
      const fetched = await this.fetchRaw(url, ctx.signal);
      if (!fetched.ok) {
        return fetched.error;
      }

      const parsed = parseMgstageRankingHtml(
        fetched.response.body,
        {
          baseWebUrl: this.rankingBaseUrl,
          pageNumber: page,
          category,
          kind: 'ranking',
          allowedHosts: this.allowedHosts,
          allowLoopbackForTests: this.allowLoopbackForTests,
        },
        fetched.response.finalUrl,
      );
      if (!parsed.ok) {
        return parsed.error;
      }

      await ctx.emitPage({
        number: page,
        scanned: parsed.page.scanned,
        items: parsed.page.items,
      });

      if (!parsed.page.hasNext) {
        break;
      }
    }

    return {
      type: 'done',
      coverage: 'window',
      checkpoint: null,
    };
  }

  private async runJsonApi(
    params: {
      kind: 'catalog' | 'search';
      category: MgstageCategory;
      sort: MgstageCatalogSort;
      keyword?: string;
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

      const query = new URLSearchParams({
        type: CATALOG_CATEGORY_TYPE_MAP[params.category],
        page: String(page),
        sort: params.sort,
      });
      if (params.keyword !== undefined) {
        query.set('search_word', params.keyword);
      }
      const url = `${this.catalogBaseUrl}/api/n/search/index.php?${query.toString()}`;

      const fetched = await this.fetchRaw(url, ctx.signal, {
        accept: 'application/json, text/html;q=0.8',
      });
      if (!fetched.ok) {
        return fetched.error;
      }

      // Check MGStage HTML age-gate / geo-block BEFORE attempting JSON.parse,
      // because sp.mgstage.com may return an HTML age gate with HTTP 200.
      const trimmed = fetched.response.body.trimStart();
      if (
        fetched.response.contentType.includes('html') ||
        trimmed.startsWith('<')
      ) {
        const htmlRestriction = detectMgstageHtmlRestriction(
          fetched.response.body,
          fetched.response.finalUrl,
          false,
        );
        if (htmlRestriction) {
          return htmlRestriction;
        }
        return {
          type: 'error',
          code: 'parse_failed',
          scope: 'query',
          message: 'MGStage JSON 目录接口返回了非 JSON 的 HTML 内容',
        };
      }

      let jsonPayload: unknown;
      try {
        jsonPayload = fetched.response.json();
      } catch {
        return {
          type: 'error',
          code: 'parse_failed',
          scope: 'query',
          message: 'MGStage JSON 目录响应不是合法的 JSON 数据',
        };
      }

      const parsed = parseMgstageCatalogJson(jsonPayload, {
        baseWebUrl: this.rankingBaseUrl,
        pageNumber: page,
        category: params.category,
        kind: params.kind,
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
}
