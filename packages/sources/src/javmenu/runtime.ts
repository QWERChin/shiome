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
  JAVMENU_ALLOWED_HOSTS,
  JAVMENU_DEFAULT_BASE_URL,
  JAVMENU_SOURCE_ID,
} from './descriptor.js';
import {
  buildJavMenuPageUrl,
  detectJavMenuGate,
  parseJavMenuListPage,
  validateJavMenuQueryParams,
} from './parser.js';

export interface JavMenuRuntimeOptions {
  fetchImpl?: typeof fetch;
  allowLoopbackForTests?: boolean;
  baseUrlOverride?: string;
  minIntervalMs?: number;
  timeoutMs?: number;
}

function resolveJavMenuEndpoint(options: JavMenuRuntimeOptions): {
  baseUrl: string;
  allowedHosts: readonly string[];
} {
  if (!options.baseUrlOverride) {
    return {
      baseUrl: JAVMENU_DEFAULT_BASE_URL,
      allowedHosts: [...JAVMENU_ALLOWED_HOSTS],
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(options.baseUrlOverride);
  } catch {
    throw new SafeHttpError('disallowed_url', 'JavMenu baseUrlOverride 不是合法的 URL');
  }

  const host = normalizeHostname(parsed.hostname);
  if (
    options.allowLoopbackForTests === true &&
    isLoopbackHostname(host) &&
    (parsed.protocol === 'http:' || parsed.protocol === 'https:')
  ) {
    return {
      baseUrl: parsed.origin,
      allowedHosts: Array.from(new Set([...JAVMENU_ALLOWED_HOSTS, host])),
    };
  }

  const checked = assertUrlAllowed(parsed, JAVMENU_ALLOWED_HOSTS, {
    allowLoopbackForTests: false,
  });
  return {
    baseUrl: checked.origin,
    allowedHosts: [...JAVMENU_ALLOWED_HOSTS],
  };
}

export class JavMenuSourceRuntime implements SourceRuntime {
  public readonly id = JAVMENU_SOURCE_ID;
  private readonly baseUrl: string;
  private readonly allowedHosts: readonly string[];
  private readonly allowLoopbackForTests: boolean;
  private readonly client: SafeHttpClient;

  public constructor(options: JavMenuRuntimeOptions = {}) {
    const endpoint = resolveJavMenuEndpoint(options);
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
        'accept-language': 'zh-CN,zh;q=0.9,ja;q=0.8,en;q=0.7',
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
        message: 'JavMenu 仅支持无游标窗口刷新，无法识别现有进度格式',
      };
    }

    const validated = validateJavMenuQueryParams(input.kind, input.params);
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

      const targetUrl = buildJavMenuPageUrl(this.baseUrl, query, page);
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

      const gateErr = detectJavMenuGate(res);
      if (gateErr) {
        return gateErr;
      }

      const parsed = parseJavMenuListPage(res.body, {
        pageUrl: res.finalUrl,
        mode: query.kind,
        allowedHosts: this.allowedHosts,
        allowLoopbackForTests: this.allowLoopbackForTests,
        ...(query.kind === 'search' ? { searchKeyword: query.keyword } : {}),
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
