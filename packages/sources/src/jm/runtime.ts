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
  detectPageBlockOrChallenge,
  isLoopbackHostname,
  normalizeHostname,
  type SafeHttpResponse,
} from '../shared/index.js';
import {
  JM_ALLOWED_HOSTS,
  JM_DEFAULT_MIRROR,
  JM_SOURCE_DESCRIPTOR,
} from './descriptor.js';
import { parseJmListHtml } from './parser.js';

const JM_ALLOWED_HOST_SET = new Set<string>(JM_ALLOWED_HOSTS);

const JM_RANKING_ORDER_MAP: Record<string, string> = {
  daily: 'mv_t',
  weekly: 'mv_w',
  monthly: 'mv_m',
  all: 'mv',
};

const JM_ALLOWED_CATEGORIES = new Set<string>([
  'all',
  'doujin',
  'single',
  'short',
  'another',
  'hanman',
  'meiman',
]);

const JM_SEARCH_ORDERS = new Set<string>(['mr', 'mv']);

export interface JmRuntimeOptions {
  fetchImpl?: typeof fetch;
  allowLoopbackForTests?: boolean;
  baseUrlOverride?: string;
  minIntervalMs?: number;
  timeoutMs?: number;
}

function buildEffectiveAllowedHosts(
  baseHosts: readonly string[],
  options: JmRuntimeOptions,
): string[] {
  const hosts = new Set<string>(baseHosts);
  if (options.allowLoopbackForTests === true && options.baseUrlOverride) {
    try {
      const parsed = new URL(options.baseUrlOverride);
      const normalized = normalizeHostname(parsed.hostname);
      if (isLoopbackHostname(normalized)) {
        hosts.add(normalized);
      }
    } catch {
      // Invalid baseUrlOverride will be rejected by SafeHttpClient.assertAllowed.
    }
  }
  return Array.from(hosts);
}

function classifyJmHttpResponse(res: SafeHttpResponse): RefreshError | null {
  // Cloudflare challenge occasionally arrives with HTTP 503 + cf-mitigated / Just a moment
  if (res.status === 503) {
    const blocked503 = detectPageBlockOrChallenge(res);
    if (blocked503?.reason === 'cloudflare_challenge') {
      return {
        type: 'error',
        code: 'limited',
        scope: 'source',
        message: blocked503.message,
      };
    }
  }

  // On HTTP 2xx, map interactive human CAPTCHA challenges (non-Cloudflare) to confirmation_required
  if (res.status >= 200 && res.status < 300 && res.kind === 'text') {
    const detected = detectPageBlockOrChallenge(res);
    if (detected?.reason === 'captcha_challenge') {
      return {
        type: 'error',
        code: 'confirmation_required',
        scope: 'source',
        message: '18comic / JM 要求完成人机验证码确认（Shiome 不会自动绕过）',
      };
    }
  }

  return classifyHttpResponse(res, {
    authScope: 'query',
    rateLimitScope: 'source',
    forbiddenScope: 'source',
    confirmationScope: 'source',
    notFoundCode: 'invalid_query',
    sadPandaAsAuthRequired: false,
  });
}

export class JmSourceRuntime implements SourceRuntime {
  public readonly id = 'jm';
  private readonly baseUrlOverride?: string;
  private readonly allowLoopbackForTests: boolean;
  private readonly allowedHosts: readonly string[];
  private readonly httpClient: SafeHttpClient;

  public constructor(options: JmRuntimeOptions = {}) {
    this.allowLoopbackForTests = options.allowLoopbackForTests === true;
    this.allowedHosts = buildEffectiveAllowedHosts(JM_ALLOWED_HOSTS, options);
    this.baseUrlOverride = options.baseUrlOverride
      ? options.baseUrlOverride.replace(/\/+$/, '')
      : undefined;
    const defaultInterval =
      options.fetchImpl || this.allowLoopbackForTests ? 0 : 250;
    this.httpClient = new SafeHttpClient({
      allowedHosts: this.allowedHosts,
      allowLoopbackForTests: this.allowLoopbackForTests,
      fetchImpl: options.fetchImpl,
      minIntervalMs: options.minIntervalMs ?? defaultInterval,
      timeoutMs: options.timeoutMs,
    });
  }

  private resolveOrigin(mirror: string): string {
    if (this.baseUrlOverride) {
      return this.baseUrlOverride;
    }
    return `https://${mirror}`;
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
        message: '刷新已取消',
      };
    }

    const queryDesc = JM_SOURCE_DESCRIPTOR.queries.find(
      (q) => q.kind === input.kind,
    );
    if (!queryDesc) {
      return {
        type: 'error',
        code: 'invalid_query',
        scope: 'query',
        message: `18comic / JM 不支持查询类型：${input.kind}`,
      };
    }

    if (input.checkpoint !== null) {
      return {
        type: 'error',
        code: 'invalid_checkpoint',
        scope: 'query',
        message: '18comic / JM 列表与榜单仅支持窗口或全量扫页，无法识别现有 checkpoint',
      };
    }

    const validation = validateQueryParams(queryDesc, input.params);
    if (!validation.ok) {
      const detail = Object.values(validation.errors).join('；');
      return {
        type: 'error',
        code: 'invalid_query',
        scope: 'query',
        message: `18comic / JM 查询参数无效：${detail}`,
      };
    }

    const params = validation.value;
    const mirror = String(params.mirror ?? JM_DEFAULT_MIRROR);
    if (!JM_ALLOWED_HOST_SET.has(mirror)) {
      return {
        type: 'error',
        code: 'invalid_query',
        scope: 'query',
        message: `镜像域名 ${mirror} 不在 18comic / JM 固定白名单中，已拒绝`,
      };
    }

    const limitPages = Number(params.limit_pages ?? 2);
    const origin = this.resolveOrigin(mirror);

    if (input.kind === 'ranking') {
      const period = String(params.period ?? 'weekly');
      const orderParam = JM_RANKING_ORDER_MAP[period];
      const category = String(params.category ?? 'all');
      if (!orderParam || !JM_ALLOWED_CATEGORIES.has(category)) {
        return {
          type: 'error',
          code: 'invalid_query',
          scope: 'query',
          message: '榜单周期或分类参数无效',
        };
      }
      const pathName = category === 'all' ? '/albums' : `/albums/${category}`;
      const query = new URLSearchParams({ o: orderParam, page: '1' });
      return await this.runPagedScan({
        initialUrl: `${origin}${pathName}?${query.toString()}`,
        mirror,
        limitPages,
        queryKind: 'ranking',
        period,
        alwaysWindowCoverage: true,
        ctx,
      });
    }

    if (input.kind === 'catalog') {
      const category = String(params.category ?? 'all');
      if (!JM_ALLOWED_CATEGORIES.has(category)) {
        return {
          type: 'error',
          code: 'invalid_query',
          scope: 'query',
          message: '作品分类参数无效',
        };
      }
      const pathName = category === 'all' ? '/albums' : `/albums/${category}`;
      const query = new URLSearchParams({ o: 'mr', page: '1' });
      return await this.runPagedScan({
        initialUrl: `${origin}${pathName}?${query.toString()}`,
        mirror,
        limitPages,
        queryKind: 'catalog',
        alwaysWindowCoverage: false,
        ctx,
      });
    }

    // search
    const keyword = String(params.keyword ?? '').trim();
    const order = String(params.order ?? 'mr');
    if (keyword.length === 0 || !JM_SEARCH_ORDERS.has(order)) {
      return {
        type: 'error',
        code: 'invalid_query',
        scope: 'query',
        message: '搜索关键词或排序参数无效',
      };
    }

    const query = new URLSearchParams({
      main_tag: '0',
      search_query: keyword,
      o: order,
      page: '1',
    });

    return await this.runPagedScan({
      initialUrl: `${origin}/search/photos?${query.toString()}`,
      mirror,
      limitPages,
      queryKind: 'search',
      alwaysWindowCoverage: false,
      ctx,
    });
  }

  private async runPagedScan(opts: {
    initialUrl: string;
    mirror: string;
    limitPages: number;
    queryKind: 'ranking' | 'catalog' | 'search';
    period?: string;
    alwaysWindowCoverage: boolean;
    ctx: SourceRefreshContext;
  }): Promise<RefreshResult> {
    const visitedUrls = new Set<string>();
    let currentUrl: string | null = opts.initialUrl;
    let reachedNaturalEnd = false;
    let emittedItemCount = 0;

    for (let pageNumber = 1; pageNumber <= opts.limitPages; pageNumber += 1) {
      if (opts.ctx.signal.aborted) {
        return {
          type: 'error',
          code: 'cancelled',
          scope: 'query',
          message: '刷新已取消',
        };
      }

      if (!currentUrl) {
        reachedNaturalEnd = true;
        break;
      }

      let response: SafeHttpResponse;
      try {
        response = await this.httpClient.get(currentUrl, {
          signal: opts.ctx.signal,
        });
      } catch (err) {
        return classifyHttpError(err, { scope: 'source' });
      }

      visitedUrls.add(response.finalUrl);

      const httpError = classifyJmHttpResponse(response);
      if (httpError) {
        return httpError;
      }

      const parsed = parseJmListHtml(response.body, {
        mirror: opts.mirror,
        pageUrl: response.finalUrl,
        allowedHosts: this.allowedHosts,
        allowLoopbackForTests: this.allowLoopbackForTests,
        queryKind: opts.queryKind,
        period: opts.period,
        rankOffset: opts.queryKind === 'ranking' ? emittedItemCount : undefined,
      });

      if (!parsed.ok) {
        return {
          type: 'error',
          code: parsed.code,
          scope: parsed.code === 'limited' || parsed.code === 'confirmation_required'
            ? 'source'
            : 'query',
          message: parsed.message,
        };
      }

      await opts.ctx.emitPage({
        number: pageNumber,
        scanned: parsed.items.length,
        items: parsed.items,
      });
      emittedItemCount += parsed.items.length;

      if (parsed.isEmpty || !parsed.nextHref) {
        reachedNaturalEnd = true;
        break;
      }

      if (pageNumber >= opts.limitPages) {
        break;
      }

      let nextResolved: URL;
      try {
        nextResolved = new URL(parsed.nextHref, response.finalUrl);
      } catch {
        return {
          type: 'error',
          code: 'parse_failed',
          scope: 'query',
          message: '下一页链接格式无效，无法继续翻页',
        };
      }

      try {
        nextResolved = this.httpClient.assertAllowed(nextResolved);
      } catch (err) {
        return classifyHttpError(err, { scope: 'query' });
      }

      const nextUrlStr = nextResolved.toString();
      if (visitedUrls.has(nextUrlStr)) {
        return {
          type: 'error',
          code: 'parse_failed',
          scope: 'query',
          message: '分页链接指向已访问页面，翻页未推进',
        };
      }

      currentUrl = nextUrlStr;
    }

    return {
      type: 'done',
      coverage: opts.alwaysWindowCoverage
        ? 'window'
        : reachedNaturalEnd
          ? 'end'
          : 'window',
      checkpoint: null,
    };
  }
}
