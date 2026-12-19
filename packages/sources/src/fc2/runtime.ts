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
  SafeHttpError,
  classifyHttpError,
  classifyHttpResponse,
  isLoopbackHostname,
  normalizeHostname,
  type SafeHttpResponse,
} from '../shared/index.js';
import { FC2_ALLOWED_HOSTS, FC2_SOURCE_DESCRIPTOR } from './descriptor.js';
import {
  classifyFc2RedirectLocation,
  parseFc2RankingHtml,
  parseFc2SearchHtml,
  type Fc2RankingTerm,
  type Fc2SearchSort,
} from './parser.js';

export interface Fc2RuntimeOptions {
  fetchImpl?: typeof fetch;
  allowLoopbackForTests?: boolean;
  baseUrlOverride?: string;
  minIntervalMs?: number;
  timeoutMs?: number;
}

const DEFAULT_BASE_URL = 'https://adult.contents.fc2.com';
const MAX_REDIRECT_HOPS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function buildFc2Client(options: Fc2RuntimeOptions): {
  baseUrl: string;
  allowedHosts: string[];
  client: SafeHttpClient;
} {
  const allowedHosts = [...FC2_ALLOWED_HOSTS];
  const rawBase = options.baseUrlOverride?.trim() || DEFAULT_BASE_URL;
  const baseUrl = rawBase.replace(/\/+$/, '');

  if (options.baseUrlOverride && options.allowLoopbackForTests === true) {
    try {
      const parsed = new URL(baseUrl);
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
      // Let SafeHttpClient reject malformed URLs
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
  });

  return { baseUrl, allowedHosts, client };
}

export class Fc2SourceRuntime implements SourceRuntime {
  public readonly id = 'fc2';
  private readonly baseUrl: string;
  private readonly allowedHosts: string[];
  private readonly allowLoopbackForTests: boolean;
  private readonly client: SafeHttpClient;

  public constructor(options: Fc2RuntimeOptions = {}) {
    this.allowLoopbackForTests = Boolean(options.allowLoopbackForTests);
    const setup = buildFc2Client(options);
    this.baseUrl = setup.baseUrl;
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

    const queryDesc = FC2_SOURCE_DESCRIPTOR.queries.find(
      (q) => q.kind === input.kind,
    );
    if (!queryDesc) {
      return {
        type: 'error',
        code: 'invalid_query',
        scope: 'query',
        message: `FC2 不支持查询类型：${input.kind}（FC2 仅提供真实销量榜 ranking 与搜索 search，不虚构最新目录）`,
      };
    }

    if (input.checkpoint !== null) {
      return {
        type: 'error',
        code: 'invalid_checkpoint',
        scope: 'query',
        message: 'FC2 仅支持无游标窗口扫描，无法识别现有进度格式',
      };
    }

    const validation = validateQueryParams(queryDesc, input.params);
    if (!validation.ok) {
      return {
        type: 'error',
        code: 'invalid_query',
        scope: 'query',
        message: `FC2 查询条件无效：${Object.values(validation.errors).join('；')}`,
      };
    }

    if (input.kind === 'ranking') {
      const term = String(validation.value.term) as Fc2RankingTerm;
      const limitPages = Number(validation.value.limit_pages ?? 2);
      return await this.runRanking(term, limitPages, ctx);
    }

    const keyword = String(validation.value.keyword);
    const sort = String(validation.value.sort) as Fc2SearchSort;
    const limitPages = Number(validation.value.limit_pages ?? 2);
    return await this.runSearch(keyword, sort, limitPages, ctx);
  }

  /**
   * Fetches an FC2 page without following redirects to login hosts/paths or age gates;
   * allowlisted non-restricted redirects are verified hop-by-hop up to 5 hops.
   */
  private async fetchPage(
    initialUrl: string,
    signal: AbortSignal,
    notFoundCode: 'invalid_query' | 'parse_failed',
  ): Promise<{ ok: true; response: SafeHttpResponse } | { ok: false; error: RefreshError }> {
    let currentUrl = initialUrl;

    for (let hop = 0; ; hop += 1) {
      let res: SafeHttpResponse;
      try {
        res = await this.client.get(currentUrl, {
          followRedirects: false,
          signal,
        });
      } catch (err) {
        return { ok: false, error: classifyHttpError(err, { scope: 'source' }) };
      }

      if (REDIRECT_STATUSES.has(res.status)) {
        const location = res.headers.get('location') ?? '';
        const redirectRestriction = classifyFc2RedirectLocation(location);
        if (redirectRestriction) {
          return { ok: false, error: redirectRestriction };
        }

        if (!location) {
          return {
            ok: false,
            error: {
              type: 'error',
              code: 'parse_failed',
              scope: 'query',
              message: `FC2 返回缺少 Location 的重定向响应（HTTP ${res.status}）`,
            },
          };
        }

        if (hop >= MAX_REDIRECT_HOPS) {
          return {
            ok: false,
            error: {
              type: 'error',
              code: 'parse_failed',
              scope: 'query',
              message: `FC2 重定向次数超过上限（${MAX_REDIRECT_HOPS} 次）`,
            },
          };
        }

        let nextUrl: URL;
        try {
          nextUrl = new URL(location, currentUrl);
        } catch {
          return {
            ok: false,
            error: {
              type: 'error',
              code: 'limited',
              scope: 'source',
              message: 'FC2 返回无法解析的重定向地址',
            },
          };
        }

        try {
          this.client.assertAllowed(nextUrl);
        } catch (err) {
          if (err instanceof SafeHttpError) {
            return {
              ok: false,
              error: {
                type: 'error',
                code: 'limited',
                scope: 'source',
                message: `FC2 重定向目标主机不在白名单中，已拦截（${nextUrl.hostname}）`,
              },
            };
          }
          return { ok: false, error: classifyHttpError(err, { scope: 'source' }) };
        }

        currentUrl = nextUrl.toString();
        continue;
      }

      const httpErr = classifyHttpResponse(res, {
        authScope: 'query',
        forbiddenScope: 'source',
        rateLimitScope: 'source',
        confirmationScope: 'source',
        notFoundCode,
      });
      if (httpErr) {
        return { ok: false, error: httpErr };
      }

      return { ok: true, response: res };
    }
  }

  private async runRanking(
    term: Fc2RankingTerm,
    limitPages: number,
    ctx: SourceRefreshContext,
  ): Promise<RefreshResult> {
    for (let page = 1; page <= limitPages; page += 1) {
      if (ctx.signal.aborted) {
        return {
          type: 'error',
          code: 'cancelled',
          scope: 'query',
          message: '请求已取消',
        };
      }

      const url = `${this.baseUrl}/ranking/article/${encodeURIComponent(term)}?page=${page}`;
      const fetched = await this.fetchPage(url, ctx.signal, 'invalid_query');
      if (!fetched.ok) {
        return fetched.error;
      }

      const parsed = parseFc2RankingHtml(fetched.response.body, {
        baseUrl: this.baseUrl,
        pageNumber: page,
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

  private async runSearch(
    keyword: string,
    sort: Fc2SearchSort,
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

      const searchParams = new URLSearchParams({
        q: keyword,
        page: String(page),
        sort,
      });
      const url = `${this.baseUrl}/search/?${searchParams.toString()}`;
      const fetched = await this.fetchPage(url, ctx.signal, 'parse_failed');
      if (!fetched.ok) {
        return fetched.error;
      }

      const parsed = parseFc2SearchHtml(fetched.response.body, {
        baseUrl: this.baseUrl,
        pageNumber: page,
        allowedHosts: this.allowedHosts,
        allowLoopbackForTests: this.allowLoopbackForTests,
        expectedKeyword: keyword,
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
