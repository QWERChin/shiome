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
  FANZA_ALLOWED_HOSTS,
  FANZA_SOURCE_DESCRIPTOR,
} from './descriptor.js';
import {
  mapFanzaCatalogSortToGraphql,
  parseFanzaGenreIds,
  parseFanzaGraphqlPage,
  type FanzaCatalogSort,
  type FanzaFloor,
  type FanzaRankingTerm,
} from './parser.js';

export interface FanzaRuntimeOptions {
  fetchImpl?: typeof fetch;
  allowLoopbackForTests?: boolean;
  baseUrlOverride?: string;
  minIntervalMs?: number;
  timeoutMs?: number;
}

const DEFAULT_API_BASE_URL = 'https://api.video.dmm.co.jp';
const DEFAULT_WEB_BASE_URL = 'https://video.dmm.co.jp';
const RANKING_PAGE_SIZE = 20;
const CATALOG_PAGE_SIZE = 24;

// Verified live FANZA GraphQL schema (metadata-only, zero image URL fields).
const RANKING_GRAPHQL_QUERY = `
query Ranking($filter: PPVContentRankingFilterInput, $limit: Int!, $offset: Int!, $amateur: Boolean!) {
  ppvContentRanking(limit: $limit, offset: $offset, filter: $filter) {
    items {
      id
      rank
      content {
        title
        actresses @skip(if: $amateur) { name }
      }
    }
  }
}
`.trim();

const CATALOG_GRAPHQL_QUERY = `
query CatalogBrowse($floor: PPVFloor!, $sort: ContentSearchPPVSort!, $limit: Int!, $offset: Int!, $amateur: Boolean!) {
  legacySearchPPV(limit: $limit, offset: $offset, floor: $floor, sort: $sort, facetLimit: 1, includeExplicit: true, excludeUndelivered: true) {
    result {
      contents {
        id
        title
        actresses @skip(if: $amateur) { name }
      }
    }
  }
}
`.trim();

const CATALOG_FILTERED_GRAPHQL_QUERY = `
query CatalogFiltered($floor: PPVFloor!, $sort: ContentSearchPPVSort!, $filter: ContentSearchPPVFilterInput, $limit: Int!, $offset: Int!, $amateur: Boolean!) {
  legacySearchPPV(limit: $limit, offset: $offset, floor: $floor, sort: $sort, filter: $filter, facetLimit: 1, includeExplicit: true, excludeUndelivered: true) {
    result {
      contents {
        id
        title
        actresses @skip(if: $amateur) { name }
      }
    }
  }
}
`.trim();

const SEARCH_GRAPHQL_QUERY = `
query SearchPPV($queryWord: String!, $floor: PPVFloor!, $sort: ContentSearchPPVSort!, $limit: Int!, $offset: Int!, $amateur: Boolean!) {
  legacySearchPPV(queryWord: $queryWord, limit: $limit, offset: $offset, floor: $floor, sort: $sort, facetLimit: 1, includeExplicit: true, excludeUndelivered: true) {
    result {
      contents {
        id
        title
        actresses @skip(if: $amateur) { name }
      }
    }
  }
}
`.trim();

function buildFanzaClient(options: FanzaRuntimeOptions): {
  apiBaseUrl: string;
  webBaseUrl: string;
  allowedHosts: string[];
  client: SafeHttpClient;
} {
  const allowedHosts = [...FANZA_ALLOWED_HOSTS];
  const rawBase = options.baseUrlOverride?.trim() || DEFAULT_API_BASE_URL;
  const apiBaseUrl = rawBase.replace(/\/+$/, '');
  const webBaseUrl = options.baseUrlOverride?.trim()
    ? apiBaseUrl
    : DEFAULT_WEB_BASE_URL;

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
      (options.fetchImpl || options.allowLoopbackForTests ? 0 : 250),
    timeoutMs: options.timeoutMs,
    defaultHeaders: {
      accept: 'application/json',
      origin: DEFAULT_WEB_BASE_URL,
      referer: `${DEFAULT_WEB_BASE_URL}/`,
      'fanza-device': 'BROWSER',
    },
  });

  return { apiBaseUrl, webBaseUrl, allowedHosts, client };
}

export class FanzaSourceRuntime implements SourceRuntime {
  public readonly id = 'fanza';
  private readonly apiBaseUrl: string;
  private readonly webBaseUrl: string;
  private readonly allowedHosts: string[];
  private readonly allowLoopbackForTests: boolean;
  private readonly client: SafeHttpClient;

  public constructor(options: FanzaRuntimeOptions = {}) {
    this.allowLoopbackForTests = Boolean(options.allowLoopbackForTests);
    const setup = buildFanzaClient(options);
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

    const queryDesc = FANZA_SOURCE_DESCRIPTOR.queries.find(
      (q) => q.kind === input.kind,
    );
    if (!queryDesc) {
      return {
        type: 'error',
        code: 'invalid_query',
        scope: 'query',
        message: `FANZA 不支持查询类型：${input.kind}`,
      };
    }

    if (input.checkpoint !== null) {
      return {
        type: 'error',
        code: 'invalid_checkpoint',
        scope: 'query',
        message: 'FANZA 仅支持无游标窗口扫描，无法识别现有进度格式',
      };
    }

    const validation = validateQueryParams(queryDesc, input.params);
    if (!validation.ok) {
      return {
        type: 'error',
        code: 'invalid_query',
        scope: 'query',
        message: `FANZA 查询条件无效：${Object.values(validation.errors).join('；')}`,
      };
    }

    const floor = String(validation.value.floor) as FanzaFloor;

    if (input.kind === 'ranking') {
      const term = String(validation.value.term) as FanzaRankingTerm;
      const limitPages = Number(validation.value.limit_pages ?? 2);
      return await this.runRanking(floor, term, limitPages, ctx);
    }

    if (input.kind === 'catalog') {
      const rawGenreIds =
        typeof validation.value.genre_ids === 'string'
          ? validation.value.genre_ids
          : undefined;
      const parsedGenres = parseFanzaGenreIds(rawGenreIds);
      if (!parsedGenres.ok) {
        return {
          type: 'error',
          code: 'invalid_query',
          scope: 'query',
          message: `FANZA 分类条件无效：${parsedGenres.message}`,
        };
      }
      const sort = String(validation.value.sort) as FanzaCatalogSort;
      const limitPages = Number(validation.value.limit_pages ?? 2);
      return await this.runCatalogOrSearch(
        {
          kind: 'catalog',
          floor,
          sort,
          genreIds: parsedGenres.ids,
          limitPages,
        },
        ctx,
      );
    }

    const keyword = String(validation.value.keyword);
    const limitPages = Number(validation.value.limit_pages ?? 2);
    return await this.runCatalogOrSearch(
      {
        kind: 'search',
        floor,
        sort: 'POPULAR',
        genreIds: [],
        keyword,
        limitPages,
      },
      ctx,
    );
  }

  private async postGraphql(
    query: string,
    variables: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<{ ok: true; payload: unknown } | { ok: false; error: RefreshError }> {
    const endpoint = `${this.apiBaseUrl}/graphql`;
    try {
      const res = await this.client.post(endpoint, {
        headers: {
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          query,
          variables,
        }),
        signal,
      });

      const httpErr = classifyHttpResponse(res, {
        authScope: 'query',
        forbiddenScope: 'source',
        rateLimitScope: 'source',
        confirmationScope: 'source',
        notFoundCode: 'parse_failed',
        expectJson: true,
      });
      if (httpErr) {
        return { ok: false, error: httpErr };
      }

      return { ok: true, payload: res.json() };
    } catch (err) {
      return { ok: false, error: classifyHttpError(err, { scope: 'source' }) };
    }
  }

  private async runRanking(
    floor: FanzaFloor,
    term: FanzaRankingTerm,
    limitPages: number,
    ctx: SourceRefreshContext,
  ): Promise<RefreshResult> {
    const floorEnum = floor.toUpperCase();
    const isAmateur = floor === 'amateur';

    for (let page = 1; page <= limitPages; page += 1) {
      if (ctx.signal.aborted) {
        return {
          type: 'error',
          code: 'cancelled',
          scope: 'query',
          message: '请求已取消',
        };
      }

      const offset = (page - 1) * RANKING_PAGE_SIZE;
      const response = await this.postGraphql(
        RANKING_GRAPHQL_QUERY,
        {
          filter: { [term]: { floor: floorEnum } },
          limit: RANKING_PAGE_SIZE,
          offset,
          amateur: isAmateur,
        },
        ctx.signal,
      );
      if (!response.ok) {
        return response.error;
      }

      const parsed = parseFanzaGraphqlPage(response.payload, {
        kind: 'ranking',
        floor,
        pageNumber: page,
        offset,
        pageSize: RANKING_PAGE_SIZE,
        baseWebUrl: this.webBaseUrl,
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
        break;
      }
    }

    return {
      type: 'done',
      coverage: 'window',
      checkpoint: null,
    };
  }

  private async runCatalogOrSearch(
    params: {
      kind: 'catalog' | 'search';
      floor: FanzaFloor;
      sort: FanzaCatalogSort;
      genreIds: string[];
      keyword?: string;
      limitPages: number;
    },
    ctx: SourceRefreshContext,
  ): Promise<RefreshResult> {
    let reachedNaturalEnd = false;
    const floorEnum = params.floor.toUpperCase();
    const graphqlSort = mapFanzaCatalogSortToGraphql(params.sort);
    const isAmateur = params.floor === 'amateur';

    // IMPORTANT: Never stop early based on item release/delivery dates!
    // Under RELEASE_DATE, page 2 can contain newer entries than page 1.
    for (let page = 1; page <= params.limitPages; page += 1) {
      if (ctx.signal.aborted) {
        return {
          type: 'error',
          code: 'cancelled',
          scope: 'query',
          message: '请求已取消',
        };
      }

      const offset = (page - 1) * CATALOG_PAGE_SIZE;
      let queryStr: string;
      const variables: Record<string, unknown> = {
        floor: floorEnum,
        sort: graphqlSort,
        limit: CATALOG_PAGE_SIZE,
        offset,
        amateur: isAmateur,
      };

      if (params.kind === 'search') {
        queryStr = SEARCH_GRAPHQL_QUERY;
        variables.queryWord = params.keyword ?? '';
      } else if (params.genreIds.length > 0) {
        queryStr = CATALOG_FILTERED_GRAPHQL_QUERY;
        variables.filter = {
          genreIds: {
            ids: params.genreIds.map((id) => ({ id })),
            op: 'AND',
          },
        };
      } else {
        queryStr = CATALOG_GRAPHQL_QUERY;
      }

      const response = await this.postGraphql(queryStr, variables, ctx.signal);
      if (!response.ok) {
        return response.error;
      }

      const parsed = parseFanzaGraphqlPage(response.payload, {
        kind: params.kind,
        floor: params.floor,
        pageNumber: page,
        offset,
        pageSize: CATALOG_PAGE_SIZE,
        baseWebUrl: this.webBaseUrl,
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

    const coverage =
      params.kind === 'catalog' && params.sort === 'RELEASE_DATE'
        ? 'window'
        : reachedNaturalEnd
          ? 'end'
          : 'window';

    return {
      type: 'done',
      coverage,
      checkpoint: null,
    };
  }
}
