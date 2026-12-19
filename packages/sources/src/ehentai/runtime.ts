import {
  validateQueryParams,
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
  EHENTAI_ALLOWED_HOSTS,
  EHENTAI_SOURCE_DESCRIPTOR,
} from './descriptor.js';
import { parseEhentaiListHtml } from './parser.js';

export interface EhentaiRuntimeOptions {
  fetchImpl?: typeof fetch;
  allowLoopbackForTests?: boolean;
  baseUrlOverride?: string;
  minIntervalMs?: number;
  timeoutMs?: number;
}

function buildEffectiveAllowedHosts(
  baseHosts: readonly string[],
  options: EhentaiRuntimeOptions,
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
      // Invalid baseUrlOverride will be caught and rejected by SafeHttpClient.assertAllowed.
    }
  }
  return Array.from(hosts);
}

function normalizeBaseUrl(rawOverride?: string): string {
  if (!rawOverride) {
    return 'https://e-hentai.org';
  }
  return rawOverride.replace(/\/+$/, '');
}

const EHENTAI_DEFAULT_MIN_INTERVAL_MS = 4_000;

export class EhentaiSourceRuntime implements SourceRuntime {
  public readonly id = 'ehentai';
  public readonly minIntervalMs: number;
  private readonly baseUrl: string;
  private readonly allowLoopbackForTests: boolean;
  private readonly allowedHosts: readonly string[];
  private readonly httpClient: SafeHttpClient;

  public constructor(options: EhentaiRuntimeOptions = {}) {
    this.allowLoopbackForTests = options.allowLoopbackForTests === true;
    this.allowedHosts = buildEffectiveAllowedHosts(EHENTAI_ALLOWED_HOSTS, options);
    this.baseUrl = normalizeBaseUrl(options.baseUrlOverride);
    const defaultInterval =
      options.fetchImpl || this.allowLoopbackForTests
        ? 0
        : EHENTAI_DEFAULT_MIN_INTERVAL_MS;
    this.minIntervalMs = Math.max(
      0,
      Math.floor(options.minIntervalMs ?? defaultInterval),
    );
    this.httpClient = new SafeHttpClient({
      allowedHosts: this.allowedHosts,
      allowLoopbackForTests: this.allowLoopbackForTests,
      fetchImpl: options.fetchImpl,
      minIntervalMs: this.minIntervalMs,
      timeoutMs: options.timeoutMs,
    });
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

    const queryDesc = EHENTAI_SOURCE_DESCRIPTOR.queries.find(
      (q) => q.kind === input.kind,
    );
    if (!queryDesc) {
      return {
        type: 'error',
        code: 'invalid_query',
        scope: 'query',
        message: `E-Hentai 不支持查询类型：${input.kind}`,
      };
    }

    if (input.checkpoint !== null) {
      return {
        type: 'error',
        code: 'invalid_checkpoint',
        scope: 'query',
        message: 'E-Hentai 列表与榜单不支持跨轮游标进度，无法识别现有 checkpoint',
      };
    }

    const validation = validateQueryParams(queryDesc, input.params);
    if (!validation.ok) {
      const detail = Object.values(validation.errors).join('；');
      return {
        type: 'error',
        code: 'invalid_query',
        scope: 'query',
        message: `E-Hentai 查询参数无效：${detail}`,
      };
    }

    const params = validation.value;

    if (input.kind === 'popular') {
      return await this.runPagedScan({
        initialUrl: `${this.baseUrl}/popular`,
        limitPages: 1,
        isToplist: false,
        alwaysWindowCoverage: true,
        ctx,
      });
    }

    if (input.kind === 'toplist') {
      const tl = String(params.tl ?? '15');
      const limitPages = Number(params.limit_pages ?? 2);
      return await this.runPagedScan({
        initialUrl: `${this.baseUrl}/toplist.php?tl=${encodeURIComponent(tl)}&p=0`,
        limitPages,
        isToplist: true,
        alwaysWindowCoverage: true,
        ctx,
      });
    }

    // search
    const keyword =
      typeof params.keyword === 'string' ? params.keyword.trim() : '';
    const limitPages = Number(params.limit_pages ?? 2);
    const searchParams = new URLSearchParams();
    searchParams.set('f_search', keyword);
    searchParams.set('page', '0');

    return await this.runPagedScan({
      initialUrl: `${this.baseUrl}/?${searchParams.toString()}`,
      limitPages,
      isToplist: false,
      alwaysWindowCoverage: false,
      ctx,
    });
  }

  private async runPagedScan(opts: {
    initialUrl: string;
    limitPages: number;
    isToplist: boolean;
    alwaysWindowCoverage: boolean;
    ctx: SourceRefreshContext;
  }): Promise<RefreshResult> {
    const visitedUrls = new Set<string>();
    let currentUrl: string | null = opts.initialUrl;
    let reachedNaturalEnd = false;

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

      let response;
      try {
        response = await this.httpClient.get(currentUrl, {
          signal: opts.ctx.signal,
        });
      } catch (err) {
        return classifyHttpError(err, { scope: 'source' });
      }

      visitedUrls.add(response.finalUrl);

      const httpError = classifyHttpResponse(response, {
        authScope: 'query',
        rateLimitScope: 'source',
        forbiddenScope: 'source',
        confirmationScope: 'source',
        notFoundCode: 'invalid_query',
        sadPandaAsAuthRequired: false,
      });
      if (httpError) {
        return httpError;
      }

      const parsed = parseEhentaiListHtml(response.body, {
        sourceId: 'ehentai',
        canonicalHost: 'e-hentai.org',
        pageUrl: response.finalUrl,
        allowedHosts: this.allowedHosts,
        allowLoopbackForTests: this.allowLoopbackForTests,
        isToplist: opts.isToplist,
      });

      if (!parsed.ok) {
        return {
          type: 'error',
          code: parsed.code,
          scope: parsed.code === 'limited' ? 'source' : 'query',
          ...(parsed.retryAfterSeconds !== undefined
            ? { retry_after_s: parsed.retryAfterSeconds }
            : {}),
          message: parsed.message,
        };
      }

      await opts.ctx.emitPage({
        number: pageNumber,
        scanned: parsed.items.length,
        items: parsed.items,
      });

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
