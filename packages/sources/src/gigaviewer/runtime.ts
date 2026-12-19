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
  GIGAVIEWER_SOURCE_DESCRIPTOR,
  getGigaViewerSiteConfig,
  type GigaViewerSiteConfig,
} from './descriptor.js';
import { parseGigaViewerFeedXml } from './parser.js';

export const GIGAVIEWER_DEFAULT_MIN_INTERVAL_MS = 1_000;

const SERIES_ID_RE = /^\d{1,25}$/;
const MAX_KEYWORD_LENGTH = 200;

export interface GigaViewerRuntimeOptions {
  fetchImpl?: typeof fetch;
  allowLoopbackForTests?: boolean;
  baseUrlOverride?: string;
  minIntervalMs?: number;
  timeoutMs?: number;
}

function normalizeBaseUrlOverride(rawOverride?: string): string | undefined {
  if (!rawOverride) {
    return undefined;
  }
  return rawOverride.replace(/\/+$/, '');
}

function buildSiteAllowedHosts(
  siteConfig: GigaViewerSiteConfig,
  options: GigaViewerRuntimeOptions,
): string[] {
  const hosts = new Set<string>(siteConfig.hosts);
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

export class GigaViewerSourceRuntime implements SourceRuntime {
  public readonly id = 'gigaviewer';
  public readonly minIntervalMs: number;
  private readonly options: GigaViewerRuntimeOptions;
  private readonly allowLoopbackForTests: boolean;
  private readonly baseUrlOverride?: string;
  private readonly siteClients = new Map<string, SafeHttpClient>();

  public constructor(options: GigaViewerRuntimeOptions = {}) {
    this.options = options;
    this.allowLoopbackForTests = options.allowLoopbackForTests === true;
    this.baseUrlOverride = normalizeBaseUrlOverride(options.baseUrlOverride);
    const defaultInterval =
      options.fetchImpl || this.allowLoopbackForTests
        ? 0
        : GIGAVIEWER_DEFAULT_MIN_INTERVAL_MS;
    this.minIntervalMs = Math.max(
      0,
      Math.floor(options.minIntervalMs ?? defaultInterval),
    );
  }

  private getClientForSite(siteConfig: GigaViewerSiteConfig): SafeHttpClient {
    const existing = this.siteClients.get(siteConfig.site);
    if (existing) {
      return existing;
    }

    const client = new SafeHttpClient({
      allowedHosts: buildSiteAllowedHosts(siteConfig, this.options),
      allowLoopbackForTests: this.allowLoopbackForTests,
      fetchImpl: this.options.fetchImpl,
      minIntervalMs: this.minIntervalMs,
      timeoutMs: this.options.timeoutMs,
      defaultHeaders: {
        accept:
          'application/rss+xml, application/atom+xml, application/xml;q=0.9, text/xml;q=0.8, */*;q=0.1',
      },
    });
    this.siteClients.set(siteConfig.site, client);
    return client;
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

    const queryDesc = GIGAVIEWER_SOURCE_DESCRIPTOR.queries.find(
      (q) => q.kind === input.kind,
    );
    if (!queryDesc) {
      return {
        type: 'error',
        code: 'invalid_query',
        scope: 'query',
        message: `GigaViewer 不支持查询类型：${input.kind}`,
      };
    }

    if (input.checkpoint !== null) {
      return {
        type: 'error',
        code: 'invalid_checkpoint',
        scope: 'query',
        message: 'GigaViewer 官方 Feed 快照不支持跨轮游标进度，无法识别现有 checkpoint',
      };
    }

    const validation = validateQueryParams(queryDesc, input.params);
    if (!validation.ok) {
      const detail = Object.values(validation.errors).join('；');
      return {
        type: 'error',
        code: 'invalid_query',
        scope: 'query',
        message: `GigaViewer 查询参数无效：${detail}`,
      };
    }

    const params = validation.value;
    const siteSlug = String(params.site ?? '');
    const siteConfig = getGigaViewerSiteConfig(siteSlug);
    if (!siteConfig) {
      return {
        type: 'error',
        code: 'invalid_query',
        scope: 'query',
        message: `GigaViewer 不支持的官方站点：${siteSlug}`,
      };
    }

    const rawKeyword =
      typeof params.keyword === 'string' ? params.keyword.trim() : '';
    if (rawKeyword.length > MAX_KEYWORD_LENGTH) {
      return {
        type: 'error',
        code: 'invalid_query',
        scope: 'query',
        message: `关键词长度不能超过 ${MAX_KEYWORD_LENGTH} 个字符`,
      };
    }
    const keyword = rawKeyword.length > 0 ? rawKeyword : undefined;

    const origin = this.baseUrlOverride ?? `https://${siteConfig.host}`;
    let feedUrl: string;
    let queryKind: 'site_feed' | 'series_feed';
    let seriesId: string | undefined;

    if (input.kind === 'site_feed') {
      queryKind = 'site_feed';
      feedUrl = `${origin}/rss`;
    } else {
      queryKind = 'series_feed';
      const rawSeriesId = String(params.series_id ?? '').trim();
      if (!SERIES_ID_RE.test(rawSeriesId) || /^0+$/.test(rawSeriesId)) {
        return {
          type: 'error',
          code: 'invalid_query',
          scope: 'query',
          message:
            'series_id 必须是 1 至 25 位纯正整数字符串（禁止粘贴 URL、路径片段或非数字字符）',
        };
      }
      seriesId = rawSeriesId;
      const feedFormat = String(params.feed_format ?? 'rss');
      if (feedFormat !== 'rss' && feedFormat !== 'atom') {
        return {
          type: 'error',
          code: 'invalid_query',
          scope: 'query',
          message: `不支持的 Feed 格式：${feedFormat}`,
        };
      }
      feedUrl = `${origin}/${feedFormat}/series/${seriesId}`;
    }

    const httpClient = this.getClientForSite(siteConfig);
    let response;
    try {
      response = await httpClient.get(feedUrl, {
        signal: ctx.signal,
      });
    } catch (err) {
      return classifyHttpError(err, { scope: 'source' });
    }

    const httpError = classifyHttpResponse(response, {
      authScope: 'query',
      rateLimitScope: 'source',
      forbiddenScope: 'source',
      confirmationScope: 'source',
      notFoundCode: 'invalid_query',
      sadPandaAsAuthRequired: false,
    });
    if (httpError) {
      if (response.status === 404 || response.status === 410) {
        return {
          ...httpError,
          code: 'invalid_query',
          scope: 'query',
          message:
            queryKind === 'series_feed' && seriesId
              ? `GigaViewer 官站未找到连载 Feed（site=${siteConfig.site}, series_id=${seriesId}, HTTP ${response.status}），请核对站点与连载 ID`
              : `GigaViewer 官站 Feed 路径不可用（site=${siteConfig.site}, HTTP ${response.status}）`,
        };
      }
      return httpError;
    }

    const parsed = parseGigaViewerFeedXml(response.body, {
      siteConfig,
      queryKind,
      pageUrl: response.finalUrl,
      seriesId,
      keyword,
      allowLoopbackForTests: this.allowLoopbackForTests,
    });

    if (!parsed.ok) {
      return {
        type: 'error',
        code: parsed.code,
        scope: 'query',
        message: parsed.message,
      };
    }

    await ctx.emitPage({
      number: 1,
      scanned: parsed.scannedCount,
      items: parsed.items,
    });

    return {
      type: 'done',
      coverage: 'window',
      checkpoint: null,
    };
  }
}
