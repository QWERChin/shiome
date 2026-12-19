import type { ErrorCode, ErrorScope, RefreshError } from '@shiome/shared';
import { sleepWithSignal } from '../utils.js';
import { redactSecretString } from './credentials.js';

export type SafeHttpErrorKind =
  | 'disallowed_url'
  | 'disallowed_redirect'
  | 'too_many_redirects'
  | 'blocked_content_type'
  | 'body_too_large'
  | 'timeout'
  | 'aborted'
  | 'network_error';

export class SafeHttpError extends Error {
  public readonly kind: SafeHttpErrorKind;
  public readonly status?: number;
  public readonly url?: string;
  public readonly contentType?: string;

  public constructor(
    kind: SafeHttpErrorKind,
    message: string,
    opts?: {
      status?: number;
      url?: string;
      contentType?: string;
      cause?: unknown;
    },
  ) {
    super(redactSecretString(message), opts?.cause ? { cause: opts.cause } : undefined);
    this.name = 'SafeHttpError';
    this.kind = kind;
    this.status = opts?.status;
    this.url = opts?.url ? redactSecretString(opts.url) : undefined;
    this.contentType = opts?.contentType;
  }
}

export interface SafeHttpClientOptions {
  /** Fixed allowlist of exact hostnames (no wildcards). */
  allowedHosts: readonly string[];
  /**
   * Explicitly allows http: ONLY for loopback hosts (127.0.0.1 / ::1 / localhost)
   * that are also listed in allowedHosts. Intended strictly for offline tests.
   */
  allowLoopbackForTests?: boolean;
  /** Default per-request timeout in milliseconds (default: 20_000). */
  timeoutMs?: number;
  /** Maximum response body size in bytes (default: 4 MiB). */
  maxBodyBytes?: number;
  /** Maximum manual redirect hops (default: 5, capped at 10). */
  maxRedirects?: number;
  /** Polite minimum interval between requests to the same origin in ms (default: 250). */
  minIntervalMs?: number;
  /** Default User-Agent header. */
  userAgent?: string;
  /** Default request headers. */
  defaultHeaders?: Record<string, string>;
  /** Optional fetch implementation override for unit tests. */
  fetchImpl?: typeof fetch;
}

export interface SafeHttpRequestOptions {
  method?: 'GET' | 'HEAD' | 'POST';
  headers?: Record<string, string>;
  cookie?: string;
  body?: string | URLSearchParams;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxBodyBytes?: number;
  maxRedirects?: number;
  followRedirects?: boolean;
  minIntervalMs?: number;
  /**
   * Forward Cookie header across redirects to another host in allowedHosts
   * sharing the same registrable domain suffix (default: false; only exact host).
   */
  forwardCookieOnSubdomainRedirect?: boolean;
}

export interface SafeHttpResponse {
  readonly kind: 'text' | 'image';
  readonly status: number;
  readonly ok: boolean;
  readonly url: string;
  readonly finalUrl: string;
  readonly redirected: boolean;
  readonly redirectChain: readonly string[];
  readonly headers: Headers;
  readonly contentType: string;
  readonly rawContentType: string;
  readonly contentLength: number | null;
  readonly body: string;
  readonly byteLength: number;
  json<T = unknown>(): T;
}

export interface PageBlockDetection {
  code: Extract<
    ErrorCode,
    'limited' | 'auth_required' | 'confirmation_required' | 'parse_failed'
  >;
  reason: string;
  message: string;
  retryAfterSeconds?: number;
}

export interface ClassifyHttpResponseOptions {
  /** Scope for auth_required errors (default: 'account'). */
  authScope?: ErrorScope;
  /** Scope for 429 / anti-bot rate limits (default: 'source'). */
  rateLimitScope?: ErrorScope;
  /** Scope for HTTP 403 forbidden errors (default: 'query'). */
  forbiddenScope?: ErrorScope;
  /** Scope for confirmation_required age/content gates (default: 'source'). */
  confirmationScope?: ErrorScope;
  /** Error code for 404/410 responses (default: 'parse_failed', NEVER treated as valid empty list). */
  notFoundCode?: Extract<ErrorCode, 'parse_failed' | 'unreachable' | 'invalid_query'>;
  /** Treat non-text image/* responses (e.g. ExHentai Sad Panda image/gif) as auth_required. */
  sadPandaAsAuthRequired?: boolean;
  /** Validate that a 2xx text body is valid JSON. */
  expectJson?: boolean;
  /** Current timestamp override for deterministic Retry-After date parsing in tests. */
  nowMs?: number;
}

export interface ClassifyHttpErrorOptions {
  scope?: ErrorScope;
}

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_BODY_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_REDIRECTS = 5;
const HARD_MAX_REDIRECTS = 10;
const DEFAULT_MIN_INTERVAL_MS = 250;
const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const BLOCKED_EXACT_CONTENT_TYPES = new Set([
  'application/octet-stream',
  'application/x-bittorrent',
  'application/zip',
  'application/x-zip-compressed',
  'application/x-rar-compressed',
  'application/vnd.rar',
  'application/x-7z-compressed',
  'application/gzip',
  'application/x-gzip',
  'application/x-tar',
  'application/pdf',
  'application/x-msdownload',
  'application/vnd.microsoft.portable-executable',
  'application/x-shockwave-flash',
  'application/wasm',
]);

const ALLOWED_TEXT_EXACT_TYPES = new Set([
  'application/json',
  'application/xml',
  'application/xhtml+xml',
  'application/rss+xml',
  'application/atom+xml',
  'application/javascript',
  'application/x-javascript',
  'application/ld+json',
]);

export function normalizeHostname(host: string): string {
  let trimmed = host.trim().toLowerCase();
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    trimmed = trimmed.slice(1, -1);
  }
  while (trimmed.endsWith('.')) {
    trimmed = trimmed.slice(0, -1);
  }
  return trimmed;
}

export function isLoopbackHostname(host: string): boolean {
  const normalized = normalizeHostname(host);
  return (
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized === 'localhost'
  );
}

function buildAllowedHostSet(allowedHosts: readonly string[]): Set<string> {
  if (!Array.isArray(allowedHosts) || allowedHosts.length === 0) {
    throw new SafeHttpError(
      'disallowed_url',
      'SafeHttpClient 必须声明非空的固定域名白名单 allowedHosts',
    );
  }
  const set = new Set<string>();
  for (const rawHost of allowedHosts) {
    if (typeof rawHost !== 'string') {
      throw new SafeHttpError('disallowed_url', 'allowedHosts 包含非法域名项');
    }
    const normalized = normalizeHostname(rawHost);
    if (
      normalized.length === 0 ||
      normalized.includes('*') ||
      normalized.includes('/') ||
      normalized.includes(':') && normalized !== '::1' ||
      /\s/.test(normalized)
    ) {
      throw new SafeHttpError(
        'disallowed_url',
        `allowedHosts 仅支持固定主机名，拒绝通配符或非法项：${rawHost}`,
      );
    }
    set.add(normalized);
  }
  return set;
}

/**
 * Validates that a URL uses an allowed protocol (strictly https:, or loopback http:
 * when allowLoopbackForTests is explicitly enabled) and an exact host in allowedHosts.
 */
export function assertUrlAllowed(
  rawUrl: string | URL,
  allowedHosts: readonly string[] | ReadonlySet<string>,
  options?: { allowLoopbackForTests?: boolean; isRedirect?: boolean },
): URL {
  const errorKind: SafeHttpErrorKind = options?.isRedirect
    ? 'disallowed_redirect'
    : 'disallowed_url';

  let parsed: URL;
  try {
    parsed = rawUrl instanceof URL ? new URL(rawUrl.toString()) : new URL(rawUrl);
  } catch {
    throw new SafeHttpError(errorKind, '目标地址不是合法的 URL');
  }

  if (parsed.username || parsed.password) {
    throw new SafeHttpError(
      errorKind,
      '拒绝包含内嵌凭据的 URL',
      { url: `${parsed.protocol}//${parsed.host}${parsed.pathname}` },
    );
  }

  const host = normalizeHostname(parsed.hostname);
  const hostSet = Array.isArray(allowedHosts)
    ? buildAllowedHostSet(allowedHosts)
    : (allowedHosts as ReadonlySet<string>);

  if (!hostSet.has(host)) {
    throw new SafeHttpError(
      errorKind,
      options?.isRedirect
        ? `重定向目标主机 ${host} 不在来源允许的白名单中，已拦截`
        : `目标主机 ${host} 不在来源允许的白名单中，已拦截`,
      { url: `${parsed.protocol}//${parsed.host}${parsed.pathname}` },
    );
  }

  if (parsed.protocol === 'https:') {
    return parsed;
  }

  if (
    parsed.protocol === 'http:' &&
    options?.allowLoopbackForTests === true &&
    isLoopbackHostname(host)
  ) {
    return parsed;
  }

  throw new SafeHttpError(
    errorKind,
    options?.isRedirect
      ? `重定向协议 ${parsed.protocol} 不受允许（仅允许 HTTPS）`
      : `目标协议 ${parsed.protocol} 不受允许（仅允许 HTTPS）`,
    { url: `${parsed.protocol}//${parsed.host}${parsed.pathname}` },
  );
}

export function parseContentType(rawHeader: string | null | undefined): {
  mime: string;
  charset: string | null;
} {
  if (!rawHeader) {
    return { mime: '', charset: null };
  }
  const parts = rawHeader.split(';').map((part) => part.trim());
  const mime = (parts[0] ?? '').toLowerCase();
  let charset: string | null = null;
  for (const part of parts.slice(1)) {
    const match = /^charset\s*=\s*"?([^"\s;]+)"?$/i.exec(part);
    if (match?.[1]) {
      charset = match[1].toLowerCase();
      break;
    }
  }
  return { mime, charset };
}

export function isImageContentType(contentType: string): boolean {
  const { mime } = parseContentType(contentType);
  return mime.startsWith('image/');
}

export function isBlockedContentType(
  contentType: string,
  contentDisposition?: string | null,
): boolean {
  if (
    contentDisposition &&
    /^\s*attachment\b/i.test(contentDisposition)
  ) {
    return true;
  }

  const { mime } = parseContentType(contentType);
  if (!mime) {
    return false;
  }
  if (mime.startsWith('video/') || mime.startsWith('audio/')) {
    return true;
  }
  if (mime.startsWith('font/') || mime.startsWith('model/')) {
    return true;
  }
  if (BLOCKED_EXACT_CONTENT_TYPES.has(mime)) {
    return true;
  }
  if (mime.startsWith('image/')) {
    return false;
  }
  if (mime.startsWith('text/')) {
    return false;
  }
  if (
    ALLOWED_TEXT_EXACT_TYPES.has(mime) ||
    mime.endsWith('+json') ||
    mime.endsWith('+xml')
  ) {
    return false;
  }
  // Reject unknown binary application/* or non-text MIME types conservatively.
  return true;
}

export function parseRetryAfterSeconds(
  raw: string | null | undefined,
  nowMs = Date.now(),
): number | undefined {
  if (!raw) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(seconds, 86400 * 7);
    }
    return undefined;
  }
  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    const diffSeconds = Math.ceil((parsedDate - nowMs) / 1000);
    return Math.min(Math.max(0, diffSeconds), 86400 * 7);
  }
  return undefined;
}

function decodeBytes(bytes: Uint8Array, charset: string | null): string {
  if (bytes.byteLength === 0) {
    return '';
  }
  const candidates = charset ? [charset, 'utf-8'] : ['utf-8'];
  for (const encoding of candidates) {
    try {
      return new TextDecoder(encoding, { fatal: false }).decode(bytes);
    } catch {
      // Fall through to utf-8
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

function shareCookieDomain(hostA: string, hostB: string): boolean {
  const a = normalizeHostname(hostA);
  const b = normalizeHostname(hostB);
  if (a === b) {
    return true;
  }
  const partsA = a.split('.');
  const partsB = b.split('.');
  if (partsA.length < 2 || partsB.length < 2) {
    return false;
  }
  return (
    partsA.slice(-2).join('.') === partsB.slice(-2).join('.')
  );
}

function safeOriginPath(url: URL): string {
  return `${url.protocol}//${url.host}${url.pathname}`;
}

export class SafeHttpClient {
  public readonly allowedHosts: readonly string[];
  public readonly allowLoopbackForTests: boolean;
  private readonly allowedHostSet: Set<string>;
  private readonly timeoutMs: number;
  private readonly maxBodyBytes: number;
  private readonly maxRedirects: number;
  private readonly minIntervalMs: number;
  private readonly userAgent: string;
  private readonly defaultHeaders: Record<string, string>;
  private readonly fetchImpl: typeof fetch;
  private readonly originQueues = new Map<string, Promise<void>>();
  private readonly originLastRequestAt = new Map<string, number>();

  public constructor(options: SafeHttpClientOptions) {
    this.allowedHostSet = buildAllowedHostSet(options.allowedHosts);
    this.allowedHosts = Array.from(this.allowedHostSet);
    this.allowLoopbackForTests = Boolean(options.allowLoopbackForTests);
    this.timeoutMs = Math.max(100, Math.floor(options.timeoutMs ?? DEFAULT_TIMEOUT_MS));
    this.maxBodyBytes = Math.max(
      1024,
      Math.floor(options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES),
    );
    this.maxRedirects = Math.min(
      HARD_MAX_REDIRECTS,
      Math.max(0, Math.floor(options.maxRedirects ?? DEFAULT_MAX_REDIRECTS)),
    );
    this.minIntervalMs = Math.max(
      0,
      Math.floor(options.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS),
    );
    this.userAgent = options.userAgent ?? DEFAULT_USER_AGENT;
    this.defaultHeaders = { ...(options.defaultHeaders ?? {}) };
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  public assertAllowed(rawUrl: string | URL): URL {
    return assertUrlAllowed(rawUrl, this.allowedHostSet, {
      allowLoopbackForTests: this.allowLoopbackForTests,
    });
  }

  private async waitForOriginSlot(
    origin: string,
    minIntervalMs: number,
    signal?: AbortSignal,
  ): Promise<void> {
    if (minIntervalMs <= 0) {
      if (signal?.aborted) {
        throw new SafeHttpError('aborted', '请求已取消');
      }
      return;
    }

    const previous = this.originQueues.get(origin) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const nextChain = previous.then(() => gate);
    this.originQueues.set(origin, nextChain);

    try {
      await previous;
      const lastAt = this.originLastRequestAt.get(origin) ?? 0;
      const waitMs = Math.max(0, lastAt + minIntervalMs - Date.now());
      if (waitMs > 0) {
        await sleepWithSignal(waitMs, signal);
      } else if (signal?.aborted) {
        throw new SafeHttpError('aborted', '请求已取消');
      }
      this.originLastRequestAt.set(origin, Date.now());
    } catch (err) {
      if (err instanceof SafeHttpError) {
        throw err;
      }
      if (err instanceof Error && err.name === 'AbortError') {
        throw new SafeHttpError('aborted', '请求已取消', { cause: err });
      }
      throw err;
    } finally {
      release();
      if (this.originQueues.get(origin) === nextChain) {
        this.originQueues.delete(origin);
      }
    }
  }

  private createHopTimeout(
    url: URL,
    timeoutMs: number,
    externalSignal?: AbortSignal,
  ): {
    signal: AbortSignal;
    isTimedOut: () => boolean;
    cleanup: () => void;
  } {
    if (externalSignal?.aborted) {
      throw new SafeHttpError('aborted', '请求已取消', {
        url: safeOriginPath(url),
      });
    }

    const controller = new AbortController();
    let timedOut = false;

    const onExternalAbort = (): void => {
      controller.abort(externalSignal?.reason);
    };
    externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error(`HTTP timeout after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref();

    return {
      signal: controller.signal,
      isTimedOut: () => timedOut,
      cleanup: () => {
        clearTimeout(timer);
        externalSignal?.removeEventListener('abort', onExternalAbort);
      },
    };
  }

  private async readBoundedText(
    res: Response,
    charset: string | null,
    maxBodyBytes: number,
    url: URL,
    timeoutMs: number,
    isTimedOut: () => boolean,
    externalSignal?: AbortSignal,
  ): Promise<{ body: string; byteLength: number }> {
    const contentLengthHeader = res.headers.get('content-length');
    if (contentLengthHeader && /^\d+$/.test(contentLengthHeader.trim())) {
      const declared = Number(contentLengthHeader.trim());
      if (Number.isFinite(declared) && declared > maxBodyBytes) {
        await res.body?.cancel().catch(() => undefined);
        throw new SafeHttpError(
          'body_too_large',
          `响应体大小（${declared} 字节）超过上限（${maxBodyBytes} 字节），已中止读取`,
          { status: res.status, url: safeOriginPath(url) },
        );
      }
    }

    if (!res.body) {
      return { body: '', byteLength: 0 };
    }

    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;

    try {
      while (true) {
        if (isTimedOut()) {
          await reader.cancel().catch(() => undefined);
          throw new SafeHttpError(
            'timeout',
            `请求超时（${timeoutMs}ms）：${safeOriginPath(url)}`,
            { url: safeOriginPath(url) },
          );
        }
        if (externalSignal?.aborted) {
          await reader.cancel().catch(() => undefined);
          throw new SafeHttpError('aborted', '请求已取消', {
            url: safeOriginPath(url),
          });
        }
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        if (value && value.byteLength > 0) {
          totalBytes += value.byteLength;
          if (totalBytes > maxBodyBytes) {
            await reader.cancel().catch(() => undefined);
            throw new SafeHttpError(
              'body_too_large',
              `响应体超过大小上限（${maxBodyBytes} 字节），已中止读取`,
              { status: res.status, url: safeOriginPath(url) },
            );
          }
          chunks.push(value);
        }
      }
    } catch (err) {
      if (err instanceof SafeHttpError) {
        throw err;
      }
      if (isTimedOut()) {
        throw new SafeHttpError(
          'timeout',
          `请求超时（${timeoutMs}ms）：${safeOriginPath(url)}`,
          { url: safeOriginPath(url), cause: err },
        );
      }
      if (externalSignal?.aborted) {
        throw new SafeHttpError('aborted', '请求已取消', {
          url: safeOriginPath(url),
          cause: err,
        });
      }
      throw new SafeHttpError(
        'network_error',
        `读取响应体失败：${safeOriginPath(url)}`,
        { status: res.status, url: safeOriginPath(url), cause: err },
      );
    }

    const combined = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }

    return {
      body: decodeBytes(combined, charset),
      byteLength: totalBytes,
    };
  }

  public async request(
    rawUrl: string | URL,
    options: SafeHttpRequestOptions = {},
  ): Promise<SafeHttpResponse> {
    const initialUrl = this.assertAllowed(rawUrl);
    const timeoutMs = Math.max(100, Math.floor(options.timeoutMs ?? this.timeoutMs));
    const maxBodyBytes = Math.max(
      1024,
      Math.floor(options.maxBodyBytes ?? this.maxBodyBytes),
    );
    const maxRedirects = Math.min(
      HARD_MAX_REDIRECTS,
      Math.max(0, Math.floor(options.maxRedirects ?? this.maxRedirects)),
    );
    const followRedirects = options.followRedirects ?? true;
    const minIntervalMs = Math.max(
      0,
      Math.floor(options.minIntervalMs ?? this.minIntervalMs),
    );

    let currentUrl = initialUrl;
    let currentMethod: 'GET' | 'HEAD' | 'POST' = options.method ?? 'GET';
    let currentBody: string | URLSearchParams | undefined = options.body;
    const redirectChain: string[] = [];

    const baseHeaders = new Headers({
      'user-agent': this.userAgent,
      accept:
        'text/html,application/xhtml+xml,application/json,application/xml;q=0.9,*/*;q=0.8',
      ...this.defaultHeaders,
      ...(options.headers ?? {}),
    });
    if (options.cookie && options.cookie.trim().length > 0) {
      baseHeaders.set('cookie', options.cookie.trim());
    }

    for (let hop = 0; ; hop += 1) {
      await this.waitForOriginSlot(currentUrl.origin, minIntervalMs, options.signal);

      const hopHeaders = new Headers(baseHeaders);
      if (hop > 0) {
        const hostChanged =
          normalizeHostname(currentUrl.hostname) !==
          normalizeHostname(initialUrl.hostname);
        if (hostChanged) {
          hopHeaders.delete('authorization');
          const keepCookie =
            options.forwardCookieOnSubdomainRedirect === true &&
            shareCookieDomain(initialUrl.hostname, currentUrl.hostname);
          if (!keepCookie) {
            hopHeaders.delete('cookie');
          }
        }
      }

      const hopTimeout = this.createHopTimeout(
        currentUrl,
        timeoutMs,
        options.signal,
      );

      try {
        let res: Response;
        try {
          res = await this.fetchImpl(currentUrl.toString(), {
            method: currentMethod,
            headers: hopHeaders,
            redirect: 'manual',
            signal: hopTimeout.signal,
            ...(currentBody !== undefined && currentMethod === 'POST'
              ? { body: currentBody }
              : {}),
          });
        } catch (err) {
          if (hopTimeout.isTimedOut()) {
            throw new SafeHttpError(
              'timeout',
              `请求超时（${timeoutMs}ms）：${safeOriginPath(currentUrl)}`,
              { url: safeOriginPath(currentUrl), cause: err },
            );
          }
          if (options.signal?.aborted) {
            throw new SafeHttpError('aborted', '请求已取消', {
              url: safeOriginPath(currentUrl),
              cause: err,
            });
          }
          throw new SafeHttpError(
            'network_error',
            `网络请求失败：${safeOriginPath(currentUrl)}（${err instanceof Error ? err.message : String(err)}）`,
            { url: safeOriginPath(currentUrl), cause: err },
          );
        }

        if (REDIRECT_STATUSES.has(res.status)) {
          const location = res.headers.get('location');
          await res.body?.cancel().catch(() => undefined);

          if (!followRedirects || !location) {
            return this.buildResponse({
              kind: 'text',
              res,
              initialUrl,
              finalUrl: currentUrl,
              redirectChain,
              body: '',
              byteLength: 0,
            });
          }

          if (hop >= maxRedirects) {
            throw new SafeHttpError(
              'too_many_redirects',
              `重定向次数超过上限（${maxRedirects} 次）`,
              { status: res.status, url: safeOriginPath(currentUrl) },
            );
          }

          let nextUrl: URL;
          try {
            nextUrl = new URL(location, currentUrl);
          } catch {
            throw new SafeHttpError(
              'disallowed_redirect',
              '收到无法解析的重定向 Location 地址',
              { status: res.status, url: safeOriginPath(currentUrl) },
            );
          }

          // Re-validate every single redirect hop against the exact same allowlist & HTTPS policy!
          nextUrl = assertUrlAllowed(nextUrl, this.allowedHostSet, {
            allowLoopbackForTests: this.allowLoopbackForTests,
            isRedirect: true,
          });

          redirectChain.push(nextUrl.toString());
          currentUrl = nextUrl;

          if (
            res.status === 303 ||
            ((res.status === 301 || res.status === 302) &&
              currentMethod === 'POST')
          ) {
            currentMethod = 'GET';
            currentBody = undefined;
            baseHeaders.delete('content-type');
          }
          continue;
        }

        const rawContentType = res.headers.get('content-type') ?? '';
        const contentDisposition = res.headers.get('content-disposition');
        const { mime, charset } = parseContentType(rawContentType);

        if (isBlockedContentType(rawContentType, contentDisposition)) {
          await res.body?.cancel().catch(() => undefined);
          throw new SafeHttpError(
            'blocked_content_type',
            `拒绝下载媒体或二进制响应（Content-Type: ${mime || 'unknown'}）`,
            {
              status: res.status,
              url: safeOriginPath(currentUrl),
              contentType: mime,
            },
          );
        }

        if (isImageContentType(rawContentType)) {
          // Never download image media bytes; return structured non-text marker (e.g. ExHentai Sad Panda).
          await res.body?.cancel().catch(() => undefined);
          return this.buildResponse({
            kind: 'image',
            res,
            initialUrl,
            finalUrl: currentUrl,
            redirectChain,
            body: '',
            byteLength: 0,
          });
        }

        if (
          currentMethod === 'HEAD' ||
          res.status === 204 ||
          res.status === 304
        ) {
          await res.body?.cancel().catch(() => undefined);
          return this.buildResponse({
            kind: 'text',
            res,
            initialUrl,
            finalUrl: currentUrl,
            redirectChain,
            body: '',
            byteLength: 0,
          });
        }

        const { body, byteLength } = await this.readBoundedText(
          res,
          charset,
          maxBodyBytes,
          currentUrl,
          timeoutMs,
          hopTimeout.isTimedOut,
          options.signal,
        );

        return this.buildResponse({
          kind: 'text',
          res,
          initialUrl,
          finalUrl: currentUrl,
          redirectChain,
          body,
          byteLength,
        });
      } finally {
        hopTimeout.cleanup();
      }
    }
  }

  public get(
    rawUrl: string | URL,
    options?: Omit<SafeHttpRequestOptions, 'method' | 'body'>,
  ): Promise<SafeHttpResponse> {
    return this.request(rawUrl, { ...options, method: 'GET' });
  }

  public head(
    rawUrl: string | URL,
    options?: Omit<SafeHttpRequestOptions, 'method' | 'body'>,
  ): Promise<SafeHttpResponse> {
    return this.request(rawUrl, { ...options, method: 'HEAD' });
  }

  public post(
    rawUrl: string | URL,
    options?: Omit<SafeHttpRequestOptions, 'method'>,
  ): Promise<SafeHttpResponse> {
    return this.request(rawUrl, { ...options, method: 'POST' });
  }

  private buildResponse(params: {
    kind: 'text' | 'image';
    res: Response;
    initialUrl: URL;
    finalUrl: URL;
    redirectChain: string[];
    body: string;
    byteLength: number;
  }): SafeHttpResponse {
    const rawContentType = params.res.headers.get('content-type') ?? '';
    const { mime } = parseContentType(rawContentType);
    const lenHeader = params.res.headers.get('content-length');
    const contentLength =
      lenHeader && /^\d+$/.test(lenHeader.trim())
        ? Number(lenHeader.trim())
        : null;
    const bodyText = params.body;

    return {
      kind: params.kind,
      status: params.res.status,
      ok: params.res.ok,
      url: params.initialUrl.toString(),
      finalUrl: params.finalUrl.toString(),
      redirected: params.redirectChain.length > 0,
      redirectChain: [...params.redirectChain],
      headers: params.res.headers,
      contentType: mime,
      rawContentType,
      contentLength,
      body: bodyText,
      byteLength: params.byteLength,
      json<T = unknown>(): T {
        return JSON.parse(bodyText) as T;
      },
    };
  }
}

const LOGIN_PATH_RE =
  /\/(?:login|signin|sign_in|sign-in|log_in|users\/sign_in|account\/login|member\/login|bounce_login(?:\.php)?)(?:\/|$|\?)/i;

const AGE_GATE_PATH_RE =
  /(?:\/age[_-]?check|\/over18|\/adult[_-]?confirm|\/ageverification|\/r18[_-]?confirm|age_check=|over18=)/i;

const CLOUDFLARE_TITLE_RE =
  /<title[^>]*>\s*(?:just a moment\.\.\.|attention required!\s*\|\s*cloudflare)\s*<\/title>/i;

const CLOUDFLARE_CHALLENGE_RE =
  /(?:attention required!\s*\|\s*cloudflare|cf-browser-verification|_cf_chl_opt|cdn-cgi\/challenge-platform|checking your browser before accessing|challenges\.cloudflare\.com\/turnstile)/i;

const CAPTCHA_CHALLENGE_RE =
  /(?:cf-turnstile|h-captcha|hcaptcha\.com\/1\/api\.js|g-recaptcha|recaptcha\/api\.js|geetest|captcha[_-]?verify|人机验证|安全验证|请完成验证)/i;

const RATE_LIMIT_BODY_RE =
  /(?:(?:your|this)\s+ip\s+address\s+has\s+been\s+temporarily\s+banned|you\s+are\s+opening\s+pages\s+too\s+fast|excessive\s+(?:pageloads|request\s+rate)|the\s+ban\s+expires\s+in\s+\d+|rate\s+limit\s+exceeded|too\s+many\s+requests|访问过于频繁)/i;

const AGE_GATE_TITLE_RE =
  /<title[^>]*>[^<]*(?:age\s*(?:check|verification|gate)|content\s*warning|over\s*18|年齢確認|年齢認証|成人確認|年龄确认|未满\s*18)[^<]*<\/title>/i;

const AGE_GATE_BODY_RE =
  /(?:are you (?:at least )?18 years(?: of age)?(?:\s+or older)?|content warning[\s\S]{0,400}never warn me again|年齢確認(?:ページ)?[\s\S]{0,300}(?:はい|18歳以上|enter|confirm)|您是否已满\s*18\s*(?:周)?岁|over\s*18\s*only[\s\S]{0,200}(?:enter|confirm|agree))/i;

const LOGIN_WALL_TITLE_RE =
  /<title[^>]*>[^<]*(?:sign\s*in|log\s*in|登录|登入|ログイン)[^<]*<\/title>/i;

const LOGIN_WALL_BODY_RE =
  /(?:you must be logged in|please log in|please sign in|login required|需要登录|请先登录|ログインが必要)/i;

const MAX_BAN_RETRY_AFTER_SECONDS = 86400 * 7;

function formatRetryDurationZh(totalSeconds: number): string {
  const safe = Math.max(1, Math.floor(totalSeconds));
  const days = Math.floor(safe / 86400);
  const hours = Math.floor((safe % 86400) / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const seconds = safe % 60;
  const parts: string[] = [];
  if (days > 0) parts.push(`${days} 天`);
  if (hours > 0) parts.push(`${hours} 小时`);
  if (minutes > 0) parts.push(`${minutes} 分钟`);
  if (seconds > 0 && days === 0) parts.push(`${seconds} 秒`);
  return parts.length > 0 ? parts.join(' ') : `${safe} 秒`;
}

function parseEhBanSeconds(body: string): number | undefined {
  // Examples:
  // - "The ban expires in 3 hours and 4 minutes"
  // - "The ban expires in 1 day, 3 hours and 4 minutes"
  // - "The ban expires in 25 minutes and 10 seconds"
  // - "The ban expires in 45 minutes" / "30 seconds"
  const match =
    /ban\s+expires\s+in\s+(?:(\d+)\s+days?)?(?:\s*(?:,\s*)?(?:and\s+)?(\d+)\s+hours?)?(?:\s*(?:,\s*)?(?:and\s+)?(\d+)\s+minutes?)?(?:\s*(?:,\s*)?(?:and\s+)?(\d+)\s+seconds?)?/i.exec(
      body,
    );
  if (!match) {
    return undefined;
  }
  const days = match[1] ? Number(match[1]) : 0;
  const hours = match[2] ? Number(match[2]) : 0;
  const mins = match[3] ? Number(match[3]) : 0;
  const secs = match[4] ? Number(match[4]) : 0;
  const total = days * 86400 + hours * 3600 + mins * 60 + secs;
  return Number.isFinite(total) && total > 0
    ? Math.min(total, MAX_BAN_RETRY_AFTER_SECONDS)
    : undefined;
}

/**
 * Inspects response headers, final URL, and body for Cloudflare/CAPTCHA/rate-limit,
 * login redirects/walls, and age/content confirmation gates. NEVER bypasses challenges.
 */
export function detectPageBlockOrChallenge(
  res: Pick<
    SafeHttpResponse,
    'status' | 'url' | 'finalUrl' | 'redirected' | 'headers' | 'contentType' | 'kind' | 'body'
  >,
  opts: ClassifyHttpResponseOptions = {},
): PageBlockDetection | null {
  const cfMitigated = res.headers.get('cf-mitigated')?.toLowerCase() ?? '';
  const bodySample = res.body.slice(0, 65_536);

  // 1. Cloudflare / CAPTCHA / anti-bot / explicit IP ban
  // Require explicit cf-mitigated header OR compact interstitial shell (< 64 KiB)
  // so normal large gallery/catalog HTML containing phrases like "Just a moment..." in titles never false-positives.
  const isCompactInterstitial = res.body.length < 65_536;
  if (
    cfMitigated.includes('challenge') ||
    (isCompactInterstitial &&
      (CLOUDFLARE_TITLE_RE.test(bodySample) ||
        CLOUDFLARE_CHALLENGE_RE.test(bodySample)))
  ) {
    return {
      code: 'limited',
      reason: 'cloudflare_challenge',
      message: '站点触发 Cloudflare 反爬验证页面，访问受限（Shiome 不会自动绕过挑战）',
    };
  }

  if (RATE_LIMIT_BODY_RE.test(bodySample)) {
    const retryAfterSeconds =
      parseRetryAfterSeconds(res.headers.get('retry-after'), opts.nowMs) ??
      parseEhBanSeconds(bodySample);
    return {
      code: 'limited',
      reason: 'rate_limit_page',
      message:
        retryAfterSeconds !== undefined
          ? `站点返回频率限制或临时 IP 封禁提示，预计 ${formatRetryDurationZh(retryAfterSeconds)} 后解封`
          : '站点返回频率限制或临时封禁提示，请稍后再试',
      ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
    };
  }

  // Check URL redirect to login or age-check
  let initialPathname = '';
  let finalPathnameAndSearch = '';
  try {
    initialPathname = new URL(res.url).pathname;
  } catch {
    initialPathname = res.url;
  }
  try {
    const parsedFinal = new URL(res.finalUrl);
    finalPathnameAndSearch = `${parsedFinal.pathname}${parsedFinal.search}`;
  } catch {
    finalPathnameAndSearch = res.finalUrl;
  }

  // 2. Login redirect or login wall
  const redirectedToLogin =
    !LOGIN_PATH_RE.test(initialPathname) &&
    LOGIN_PATH_RE.test(finalPathnameAndSearch);
  if (redirectedToLogin) {
    return {
      code: 'auth_required',
      reason: 'login_redirect',
      message: '请求被重定向至站点登录页面，需要账号授权或重新登录',
    };
  }

  // 3. Age gate / content confirmation redirect or interstitial
  const redirectedToAgeGate =
    !AGE_GATE_PATH_RE.test(initialPathname) &&
    AGE_GATE_PATH_RE.test(finalPathnameAndSearch);
  if (redirectedToAgeGate) {
    return {
      code: 'confirmation_required',
      reason: 'age_gate_redirect',
      message: '站点跳转至年龄或内容确认页，需要人工确认（Shiome 不会自动绕过）',
    };
  }

  // Only run HTML body heuristics on HTML/text pages (avoid false positives on JSON data)
  const isHtmlLike =
    res.contentType === '' ||
    res.contentType.includes('html') ||
    res.contentType.startsWith('text/');

  if (isHtmlLike && bodySample.trim().length > 0) {
    const hasPasswordInput = /<input[^>]+type\s*=\s*["']?password["']?/i.test(
      bodySample,
    );
    if (
      (LOGIN_WALL_TITLE_RE.test(bodySample) && hasPasswordInput) ||
      (hasPasswordInput && LOGIN_WALL_BODY_RE.test(bodySample))
    ) {
      return {
        code: 'auth_required',
        reason: 'login_wall',
        message: '站点返回登录墙页面，需要账号授权后访问',
      };
    }

    // Only flag CAPTCHA when page looks like an interstitial/challenge rather than a huge content page
    if (
      CAPTCHA_CHALLENGE_RE.test(bodySample) &&
      res.body.length < 32_768
    ) {
      return {
        code: 'limited',
        reason: 'captcha_challenge',
        message: '站点要求完成验证码挑战，访问受限（Shiome 不会自动绕过验证）',
      };
    }

    if (
      (AGE_GATE_TITLE_RE.test(bodySample) || AGE_GATE_BODY_RE.test(bodySample)) &&
      res.body.length < 32_768
    ) {
      return {
        code: 'confirmation_required',
        reason: 'age_gate_page',
        message: '站点返回年龄确认或内容警告页，需要确认后访问（Shiome 不会自动绕过）',
      };
    }
  }

  return null;
}

/**
 * Unified HTTP response classifier aligned with Shiome's source-interface error semantics:
 * - 401 -> auth_required
 * - 429 -> limited (parses Retry-After)
 * - 403 -> limited (NEVER misclassified as auth_required)
 * - 5xx -> unreachable
 * - image/* -> auth_required (when sadPandaAsAuthRequired) or parse_failed
 * - Cloudflare/CAPTCHA/login redirect/age gate -> limited / auth_required / confirmation_required
 * - Empty 200 or invalid JSON (when expectJson) -> parse_failed
 * Returns null if the response is healthy and ready for adapter parsing.
 */
export function classifyHttpResponse(
  res: SafeHttpResponse,
  opts: ClassifyHttpResponseOptions = {},
): RefreshError | null {
  const retryAfter = parseRetryAfterSeconds(
    res.headers.get('retry-after'),
    opts.nowMs,
  );

  if (res.status === 401) {
    return {
      type: 'error',
      code: 'auth_required',
      scope: opts.authScope ?? 'account',
      message: '站点返回 HTTP 401 未授权，请重新授权账号',
    };
  }

  if (res.status === 429) {
    const effectiveRetryAfter =
      retryAfter ?? parseEhBanSeconds(res.body.slice(0, 65_536));
    return {
      type: 'error',
      code: 'limited',
      scope: opts.rateLimitScope ?? 'source',
      ...(effectiveRetryAfter !== undefined
        ? { retry_after_s: effectiveRetryAfter }
        : {}),
      message:
        effectiveRetryAfter !== undefined
          ? `站点触发限流（HTTP 429），预计 ${formatRetryDurationZh(effectiveRetryAfter)} 后重试`
          : '站点触发限流（HTTP 429），请稍后重试',
    };
  }

  if (res.status === 403) {
    // CRITICAL: HTTP 403 must NEVER be misclassified as auth_required!
    const detected = detectPageBlockOrChallenge(res, opts);
    const effectiveRetryAfter =
      retryAfter ??
      detected?.retryAfterSeconds ??
      parseEhBanSeconds(res.body.slice(0, 65_536));
    const isChallenge =
      detected?.reason === 'cloudflare_challenge' ||
      detected?.reason === 'captcha_challenge';
    const isRateLimitPage = detected?.reason === 'rate_limit_page';
    return {
      type: 'error',
      code: 'limited',
      scope: isRateLimitPage
        ? (opts.rateLimitScope ?? 'source')
        : (opts.forbiddenScope ?? 'query'),
      ...(effectiveRetryAfter !== undefined
        ? { retry_after_s: effectiveRetryAfter }
        : {}),
      message: isChallenge
        ? `站点返回 HTTP 403 反爬验证页面，访问受限（不会自动绕过）`
        : isRateLimitPage
          ? effectiveRetryAfter !== undefined
            ? `站点返回 HTTP 403 临时 IP 封禁/频率限制，预计 ${formatRetryDurationZh(effectiveRetryAfter)} 后解封（未将其误判为登录失效）`
            : '站点返回 HTTP 403 临时 IP 封禁/频率限制，请稍后再试（未将其误判为登录失效）'
          : effectiveRetryAfter !== undefined
            ? `站点返回 HTTP 403 访问受限，预计 ${formatRetryDurationZh(effectiveRetryAfter)} 后重试（未将其误判为登录失效）`
            : '站点返回 HTTP 403 访问受限（未将其误判为登录失效）',
    };
  }

  if (res.status >= 500 && res.status <= 599) {
    return {
      type: 'error',
      code: 'unreachable',
      scope: 'source',
      ...(retryAfter !== undefined ? { retry_after_s: retryAfter } : {}),
      message: `站点服务暂时不可用（HTTP ${res.status}）`,
    };
  }

  if (res.status === 451 || res.status === 423 || res.status === 407) {
    return {
      type: 'error',
      code: 'limited',
      scope: opts.forbiddenScope ?? 'query',
      message: `站点限制当前访问（HTTP ${res.status}）`,
    };
  }

  if (res.status === 404 || res.status === 410) {
    return {
      type: 'error',
      code: opts.notFoundCode ?? 'parse_failed',
      scope: 'query',
      message: `目标列表页面不存在或路径已变更（HTTP ${res.status}），未当作空列表`,
    };
  }

  if (res.status >= 400 && res.status < 500) {
    return {
      type: 'error',
      code: 'parse_failed',
      scope: 'query',
      message: `站点拒绝请求（HTTP ${res.status}）`,
    };
  }

  if (res.kind === 'image') {
    if (opts.sadPandaAsAuthRequired) {
      return {
        type: 'error',
        code: 'auth_required',
        scope: opts.authScope ?? 'account',
        message: `站点返回非网页图片响应（${res.contentType || 'image/*'}，例如 Sad Panda），当前账号凭据无效或已过期`,
      };
    }
    return {
      type: 'error',
      code: 'parse_failed',
      scope: 'query',
      message: `收到非文本图片响应（${res.contentType || 'image/*'}），无法按列表解析`,
    };
  }

  if (res.status >= 300 && res.status < 400) {
    const location = res.headers.get('location') ?? '';
    if (LOGIN_PATH_RE.test(location)) {
      return {
        type: 'error',
        code: 'auth_required',
        scope: opts.authScope ?? 'account',
        message: '站点要求重定向至登录页面，需要账号授权',
      };
    }
    if (AGE_GATE_PATH_RE.test(location)) {
      return {
        type: 'error',
        code: 'confirmation_required',
        scope: opts.confirmationScope ?? 'source',
        message: '站点要求重定向至年龄或内容确认页',
      };
    }
    return {
      type: 'error',
      code: 'parse_failed',
      scope: 'query',
      message: `收到未跟随的重定向响应（HTTP ${res.status}）`,
    };
  }

  const blocked = detectPageBlockOrChallenge(res, opts);
  if (blocked) {
    const scope: ErrorScope =
      blocked.code === 'auth_required'
        ? (opts.authScope ?? 'account')
        : blocked.code === 'confirmation_required'
          ? (opts.confirmationScope ?? 'source')
          : (opts.rateLimitScope ?? 'source');
    return {
      type: 'error',
      code: blocked.code,
      scope,
      ...(blocked.retryAfterSeconds !== undefined
        ? { retry_after_s: blocked.retryAfterSeconds }
        : {}),
      message: blocked.message,
    };
  }

  if (res.body.trim().length === 0) {
    return {
      type: 'error',
      code: 'parse_failed',
      scope: 'query',
      message: '站点返回空白响应正文，无法确认列表结构',
    };
  }

  if (opts.expectJson) {
    try {
      JSON.parse(res.body);
    } catch {
      return {
        type: 'error',
        code: 'parse_failed',
        scope: 'query',
        message: '站点返回的正文不是合法的 JSON 数据',
      };
    }
  }

  return null;
}

/**
 * Classifies thrown HTTP/network/SafeHttpClient errors into Shiome RefreshError payloads.
 */
export function classifyHttpError(
  err: unknown,
  opts: ClassifyHttpErrorOptions = {},
): RefreshError {
  if (err instanceof SafeHttpError) {
    switch (err.kind) {
      case 'aborted':
        return {
          type: 'error',
          code: 'cancelled',
          scope: 'query',
          message: err.message,
        };
      case 'timeout':
      case 'network_error':
        return {
          type: 'error',
          code: 'unreachable',
          scope: opts.scope ?? 'source',
          message: err.message,
        };
      case 'disallowed_url':
        return {
          type: 'error',
          code: 'invalid_query',
          scope: 'query',
          message: err.message,
        };
      case 'disallowed_redirect':
        return {
          type: 'error',
          code: 'limited',
          scope: opts.scope ?? 'query',
          message: err.message,
        };
      case 'too_many_redirects':
      case 'blocked_content_type':
      case 'body_too_large':
        return {
          type: 'error',
          code: 'parse_failed',
          scope: opts.scope ?? 'query',
          message: err.message,
        };
    }
  }

  if (err instanceof Error && err.name === 'AbortError') {
    return {
      type: 'error',
      code: 'cancelled',
      scope: 'query',
      message: '请求已取消',
    };
  }

  return {
    type: 'error',
    code: 'unreachable',
    scope: opts.scope ?? 'source',
    message: redactSecretString(
      err instanceof Error ? err.message : String(err),
    ),
  };
}
