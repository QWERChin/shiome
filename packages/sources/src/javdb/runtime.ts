import type {
  RefreshInput,
  RefreshResult,
  SourceRefreshContext,
  SourceRuntime,
} from '@shiome/shared';
import {
  SafeHttpClient,
  SafeHttpError,
  assertUrlAllowed,
  classifyHttpError,
  classifyHttpResponse,
  isLoopbackHostname,
  normalizeHostname,
  type SafeHttpResponse,
} from '../shared/index.js';
import {
  JAVDB_ALLOWED_HOSTS,
  JAVDB_DEFAULT_BASE_URL,
  JAVDB_SOURCE_ID,
} from './descriptor.js';
import {
  buildJavDbPageUrl,
  detectJavDbBlock,
  parseJavDbListPage,
  validateJavDbQueryParams,
} from './parser.js';

export interface JavDbRuntimeOptions {
  fetchImpl?: typeof fetch;
  allowLoopbackForTests?: boolean;
  baseUrlOverride?: string;
  minIntervalMs?: number;
  timeoutMs?: number;
}

function resolveJavDbEndpoint(options: JavDbRuntimeOptions): {
  baseUrl: string;
  allowedHosts: readonly string[];
} {
  if (!options.baseUrlOverride) {
    return {
      baseUrl: JAVDB_DEFAULT_BASE_URL,
      allowedHosts: [...JAVDB_ALLOWED_HOSTS],
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(options.baseUrlOverride);
  } catch {
    throw new SafeHttpError('disallowed_url', 'JavDB baseUrlOverride 不是合法的 URL');
  }

  const host = normalizeHostname(parsed.hostname);
  if (
    options.allowLoopbackForTests === true &&
    isLoopbackHostname(host) &&
    (parsed.protocol === 'http:' || parsed.protocol === 'https:')
  ) {
    return {
      baseUrl: parsed.origin,
      allowedHosts: Array.from(new Set([...JAVDB_ALLOWED_HOSTS, host])),
    };
  }

  const checked = assertUrlAllowed(parsed, JAVDB_ALLOWED_HOSTS, {
    allowLoopbackForTests: false,
  });
  return {
    baseUrl: checked.origin,
    allowedHosts: [...JAVDB_ALLOWED_HOSTS],
  };
}

export class JavDbSourceRuntime implements SourceRuntime {
  public readonly id = JAVDB_SOURCE_ID;
  private readonly baseUrl: string;
  private readonly allowedHosts: readonly string[];
  private readonly allowLoopbackForTests: boolean;
  private readonly client: SafeHttpClient;

  public constructor(options: JavDbRuntimeOptions = {}) {
    const endpoint = resolveJavDbEndpoint(options);
    this.baseUrl = endpoint.baseUrl;
    this.allowedHosts = endpoint.allowedHosts;
    this.allowLoopbackForTests = Boolean(options.allowLoopbackForTests);
    this.client = new SafeHttpClient({
      allowedHosts: this.allowedHosts,
      allowLoopbackForTests: this.allowLoopbackForTests,
      fetchImpl: options.fetchImpl,
      timeoutMs: options.timeoutMs,
      minIntervalMs:
        options.minIntervalMs ??
        (options.fetchImpl || options.allowLoopbackForTests ? 0 : 250),
      defaultHeaders: {
        'accept-language': 'zh-CN,zh;q=0.9,zh-TW;q=0.8,en;q=0.7',
      },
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
        message: '请求已取消',
      };
    }

    if (input.checkpoint !== null) {
      return {
        type: 'error',
        code: 'invalid_checkpoint',
        scope: 'query',
        message: 'JavDB 仅支持无游标窗口刷新，无法识别现有进度格式',
      };
    }

    const validated = validateJavDbQueryParams(input.kind, input.params);
    if (!validated.ok) {
      return validated.error;
    }

    const query = validated.value;
    let reachedEnd = false;

    for (let page = 1; page <= query.limitPages; page += 1) {
      if (ctx.signal.aborted) {
        return {
          type: 'error',
          code: 'cancelled',
          scope: 'query',
          message: '请求已取消',
        };
      }

      const targetUrl = buildJavDbPageUrl(this.baseUrl, query, page);
      let res: SafeHttpResponse;
      try {
        res = await this.client.get(targetUrl, {
          signal: ctx.signal,
          headers: {
            referer: `${this.baseUrl}/`,
          },
        });
      } catch (err) {
        return classifyHttpError(err, { scope: 'source' });
      }

      // HTTP 403 MUST be isolated to scope: 'query' (e.g. search 403 never stalls rankings),
      // and login redirects/forms MUST be scope: 'query'.
      const httpErr = classifyHttpResponse(res, {
        authScope: 'query',
        forbiddenScope: 'query',
        rateLimitScope: 'source',
        confirmationScope: 'source',
        notFoundCode: page === 1 ? 'invalid_query' : 'parse_failed',
      });
      if (httpErr) {
        return httpErr;
      }

      const blockErr = detectJavDbBlock(res);
      if (blockErr) {
        return blockErr;
      }

      const parsed = parseJavDbListPage(res.body, {
        pageUrl: res.finalUrl,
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

      if (!parsed.page.hasNext || parsed.page.isExplicitEmpty) {
        reachedEnd = true;
        break;
      }
    }

    return {
      type: 'done',
      coverage: query.kind === 'ranking' ? 'window' : reachedEnd ? 'end' : 'window',
      checkpoint: null,
    };
  }
}
