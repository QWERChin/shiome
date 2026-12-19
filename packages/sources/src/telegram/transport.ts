import net from 'node:net';
import { TcpConnection, connectTcp } from '@fuman/node';
import {
  IntermediatePacketCodec,
  type IPacketCodec,
  type ITelegramConnection,
  type TelegramTransport,
} from '@mtcute/core';
import type { BasicDcOption } from '@mtcute/core/utils.js';

const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
const MAX_CONNECT_RESPONSE_BYTES = 16 * 1024;
const UNSAFE_HOST_RE = /[\x00-\x20\x7f]/;

export interface TelegramTransportErrorOptions {
  fatal?: boolean;
  code?: string;
  statusCode?: number;
  cause?: unknown;
}

export class TelegramTransportError extends Error {
  public readonly fatal: boolean;
  public readonly code?: string;
  public readonly statusCode?: number;

  public constructor(
    message: string,
    options: TelegramTransportErrorOptions = {},
  ) {
    super(
      message,
      options.cause !== undefined ? { cause: options.cause } : undefined,
    );
    this.name = 'TelegramTransportError';
    this.fatal = options.fatal ?? false;
    this.code = options.code;
    this.statusCode = options.statusCode;
  }
}

export interface NodeTcpTransportOptions {
  /** Max time (ms) allowed for TCP connect + optional HTTP CONNECT handshake. Default: 15_000. */
  connectTimeoutMs?: number;
  /**
   * Explicit HTTP proxy URL override (e.g. `http://127.0.0.1:8080`), or `null` to disable proxy.
   * When `undefined`, respects standard env vars (`NODE_USE_ENV_PROXY=1`/`true` + `HTTPS_PROXY`/`HTTP_PROXY` + `NO_PROXY`).
   */
  proxyUrl?: string | null;
  /** Explicit `NO_PROXY` rule override (comma-separated). */
  noProxy?: string;
  /** Environment variable map override for offline testing. Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Diagnostic hook invoked when a connection/proxy attempt fails. */
  onConnectError?: (err: Error, fatal: boolean) => void;
}

export interface ResolvedTelegramProxy {
  protocol: 'http:';
  host: string;
  port: number;
  basicAuthHeader?: string;
}

function stripIpv6Brackets(host: string): string {
  const trimmed = host.trim();
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function decodeCredentialComponent(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function isEnvProxyEnabled(env: NodeJS.ProcessEnv): boolean {
  const raw = env.NODE_USE_ENV_PROXY?.trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

function pickEnvProxyUrl(env: NodeJS.ProcessEnv): string {
  for (const key of [
    'HTTPS_PROXY',
    'https_proxy',
    'HTTP_PROXY',
    'http_proxy',
  ] as const) {
    const val = env[key]?.trim();
    if (val) {
      return val;
    }
  }
  return '';
}

function makeAbortError(reason?: unknown): Error {
  const err = new Error(
    typeof reason === 'string' && reason.length > 0
      ? reason
      : 'Operation aborted',
  );
  err.name = 'AbortError';
  return err;
}

/**
 * Evaluates standard `NO_PROXY` / `no_proxy` rules against a target host and port.
 * Supports `*`, exact IPv4/IPv6 (canonicalized), `host:port` / `[ipv6]:port`,
 * CIDR ranges (`10.0.0.0/8`, `::1/128`), and domain suffix rules.
 */
export function matchesNoProxy(
  targetHost: string,
  targetPort: number,
  noProxyRaw: string,
): boolean {
  if (!noProxyRaw || noProxyRaw.trim().length === 0) {
    return false;
  }

  const normalizedTarget = stripIpv6Brackets(targetHost).toLowerCase();
  if (!normalizedTarget) {
    return false;
  }
  const targetIpVer = net.isIP(normalizedTarget);

  for (const rawEntry of noProxyRaw.split(',')) {
    const token = rawEntry.trim();
    if (!token) {
      continue;
    }
    if (token === '*') {
      return true;
    }

    // CIDR subnet entry (e.g. 192.168.0.0/16 or fc00::/7)
    const slashIdx = token.indexOf('/');
    if (slashIdx !== -1) {
      if (targetIpVer === 0) {
        continue;
      }
      const cidrHost = stripIpv6Brackets(token.slice(0, slashIdx)).toLowerCase();
      const prefixText = token.slice(slashIdx + 1).trim();
      if (!/^\d{1,3}$/.test(prefixText)) {
        continue;
      }
      const cidrVer = net.isIP(cidrHost);
      if (cidrVer !== targetIpVer) {
        continue;
      }
      const prefix = Number(prefixText);
      const maxPrefix = cidrVer === 6 ? 128 : 32;
      if (!Number.isInteger(prefix) || prefix < 0 || prefix > maxPrefix) {
        continue;
      }
      try {
        const blockList = new net.BlockList();
        const family = cidrVer === 6 ? 'ipv6' : 'ipv4';
        blockList.addSubnet(cidrHost, prefix, family);
        if (blockList.check(normalizedTarget, family)) {
          return true;
        }
      } catch {
        // Ignore malformed CIDR entry
      }
      continue;
    }

    // Parse optional port from token
    let entryHost = token;
    let entryPort: number | null = null;
    if (token.startsWith('[')) {
      const m = /^\[([^\]]+)\](?::(\d+))?$/.exec(token);
      if (!m?.[1]) {
        continue;
      }
      entryHost = m[1];
      if (m[2] !== undefined) {
        entryPort = Number(m[2]);
      }
    } else if (net.isIP(token) === 6) {
      entryHost = token;
    } else {
      const colonIdx = token.lastIndexOf(':');
      if (colonIdx !== -1) {
        const maybePort = token.slice(colonIdx + 1);
        if (/^\d{1,5}$/.test(maybePort)) {
          entryHost = token.slice(0, colonIdx);
          entryPort = Number(maybePort);
        }
      }
    }

    if (entryPort !== null && entryPort !== targetPort) {
      continue;
    }

    const normalizedEntry = stripIpv6Brackets(entryHost).toLowerCase();
    if (!normalizedEntry) {
      continue;
    }

    if (targetIpVer !== 0) {
      const entryIpVer = net.isIP(normalizedEntry);
      if (entryIpVer === targetIpVer) {
        try {
          const blockList = new net.BlockList();
          const family = targetIpVer === 6 ? 'ipv6' : 'ipv4';
          blockList.addAddress(normalizedEntry, family);
          if (blockList.check(normalizedTarget, family)) {
            return true;
          }
        } catch {
          if (normalizedTarget === normalizedEntry) {
            return true;
          }
        }
      }
      continue;
    }

    // Domain matching
    const suffix = normalizedEntry.startsWith('.')
      ? normalizedEntry.slice(1)
      : normalizedEntry;
    if (
      suffix.length > 0 &&
      (normalizedTarget === suffix || normalizedTarget.endsWith(`.${suffix}`))
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Resolves the effective HTTP CONNECT proxy configuration for a target DC.
 * - Never hardcodes any host/IP/proxy address.
 * - Never echoes proxy URLs or embedded credentials in thrown errors.
 */
export function resolveTelegramProxyConfig(
  dc: Pick<BasicDcOption, 'ipAddress' | 'port'>,
  options: Pick<
    NodeTcpTransportOptions,
    'proxyUrl' | 'noProxy' | 'env'
  > = {},
): ResolvedTelegramProxy | null {
  if (options.proxyUrl === null) {
    return null;
  }

  let rawProxyUrl: string;
  let rawNoProxy: string;

  if (options.proxyUrl !== undefined) {
    rawProxyUrl = options.proxyUrl.trim();
    rawNoProxy = options.noProxy ?? '';
  } else {
    const env = options.env ?? process.env;
    if (!isEnvProxyEnabled(env)) {
      return null;
    }
    rawProxyUrl = pickEnvProxyUrl(env);
    rawNoProxy = options.noProxy ?? env.NO_PROXY ?? env.no_proxy ?? '';
  }

  if (!rawProxyUrl) {
    return null;
  }

  if (matchesNoProxy(dc.ipAddress, dc.port, rawNoProxy)) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(rawProxyUrl);
  } catch {
    throw new TelegramTransportError(
      '系统代理地址格式无效，请检查 HTTP_PROXY / HTTPS_PROXY 配置（需为标准 http://host:port URL）',
      { fatal: true, code: 'PROXY_URL_INVALID' },
    );
  }

  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== 'http:') {
    const safeProto = protocol.replace(/:$/, '') || 'unknown';
    throw new TelegramTransportError(
      `Telegram 暂不支持 ${safeProto} 代理协议，仅支持基于 HTTP CONNECT 的 http:// 代理`,
      { fatal: true, code: 'PROXY_PROTOCOL_UNSUPPORTED' },
    );
  }

  const host = stripIpv6Brackets(parsed.hostname);
  if (!host || UNSAFE_HOST_RE.test(host)) {
    throw new TelegramTransportError(
      '系统代理主机名无效，请检查 HTTP_PROXY / HTTPS_PROXY 配置',
      { fatal: true, code: 'PROXY_URL_INVALID' },
    );
  }

  const port = parsed.port ? Number(parsed.port) : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new TelegramTransportError(
      '系统代理端口无效，请检查 HTTP_PROXY / HTTPS_PROXY 配置',
      { fatal: true, code: 'PROXY_URL_INVALID' },
    );
  }

  let basicAuthHeader: string | undefined;
  if (parsed.username !== '' || parsed.password !== '') {
    const username = decodeCredentialComponent(parsed.username);
    const password = decodeCredentialComponent(parsed.password);
    const encoded = Buffer.from(`${username}:${password}`, 'utf8').toString(
      'base64',
    );
    basicAuthHeader = `Basic ${encoded}`;
  }

  return {
    protocol: 'http:',
    host,
    port,
    ...(basicAuthHeader ? { basicAuthHeader } : {}),
  };
}

/**
 * Wraps a `TcpConnection` when extra tunnel payload bytes arrived in the same
 * TCP segment immediately after the HTTP CONNECT `\r\n\r\n` response header.
 */
class BufferedPrefixConnection implements ITelegramConnection {
  readonly #inner: TcpConnection;
  #prefix: Uint8Array | null;
  #prefixOffset = 0;

  public constructor(inner: TcpConnection, prefix: Uint8Array) {
    this.#inner = inner;
    this.#prefix = prefix.byteLength > 0 ? prefix : null;
  }

  public get localAddress(): { address: string; port: number } {
    return this.#inner.localAddress;
  }

  public get remoteAddress(): { address: string; port: number } {
    return this.#inner.remoteAddress;
  }

  public setKeepAlive(keepAlive: boolean): void {
    this.#inner.setKeepAlive(keepAlive);
  }

  public setNoDelay(noDelay: boolean): void {
    this.#inner.setNoDelay(noDelay);
  }

  public async read(into: Uint8Array): Promise<number> {
    if (this.#prefix !== null) {
      const remaining = this.#prefix.byteLength - this.#prefixOffset;
      if (remaining > 0) {
        const count = Math.min(remaining, into.byteLength);
        into.set(
          this.#prefix.subarray(this.#prefixOffset, this.#prefixOffset + count),
          0,
        );
        this.#prefixOffset += count;
        if (this.#prefixOffset >= this.#prefix.byteLength) {
          this.#prefix = null;
          this.#prefixOffset = 0;
        }
        return count;
      }
      this.#prefix = null;
      this.#prefixOffset = 0;
    }
    return await this.#inner.read(into);
  }

  public async write(bytes: Uint8Array): Promise<void> {
    await this.#inner.write(bytes);
  }

  public close(): void {
    this.#prefix = null;
    this.#prefixOffset = 0;
    this.#inner.close();
  }
}

async function connectDirectWithTimeout(
  dc: BasicDcOption,
  abortSignal: AbortSignal,
  connectTimeoutMs: number,
  onConnectError?: (err: Error, fatal: boolean) => void,
): Promise<ITelegramConnection> {
  if (abortSignal.aborted) {
    throw makeAbortError(abortSignal.reason);
  }

  const targetHost = stripIpv6Brackets(dc.ipAddress);
  if (
    !targetHost ||
    UNSAFE_HOST_RE.test(targetHost) ||
    !Number.isInteger(dc.port) ||
    dc.port < 1 ||
    dc.port > 65535
  ) {
    const err = new TelegramTransportError(
      `Telegram 目标地址无效（DC ${dc.id}）`,
      { fatal: true, code: 'DC_ADDRESS_INVALID' },
    );
    onConnectError?.(err, true);
    throw err;
  }

  const connectCtrl = new AbortController();
  let timedOut = false;
  let timer: NodeJS.Timeout | undefined;

  const onCallerAbort = (): void => {
    connectCtrl.abort(abortSignal.reason);
  };
  abortSignal.addEventListener('abort', onCallerAbort, { once: true });

  const timeoutErr = new TelegramTransportError(
    `直连 Telegram DC ${dc.id} 超时（${connectTimeoutMs}ms），若当前网络无法直连请配置 HTTP_PROXY / HTTPS_PROXY 与 NODE_USE_ENV_PROXY=1`,
    { fatal: false, code: 'CONNECT_TIMEOUT' },
  );

  if (Number.isFinite(connectTimeoutMs) && connectTimeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      connectCtrl.abort(timeoutErr);
    }, connectTimeoutMs);
    timer.unref?.();
  }

  try {
    const conn = await connectTcp(
      { address: targetHost, port: dc.port },
      connectCtrl.signal,
    );
    conn.setNoDelay(true);
    conn.setKeepAlive(true);
    return conn;
  } catch (err) {
    if (timedOut) {
      onConnectError?.(timeoutErr, false);
      throw timeoutErr;
    }
    if (abortSignal.aborted) {
      throw makeAbortError(abortSignal.reason);
    }
    const normErr = err instanceof Error ? err : new Error(String(err));
    onConnectError?.(normErr, false);
    throw normErr;
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    abortSignal.removeEventListener('abort', onCallerAbort);
  }
}

async function connectViaHttpProxy(
  dc: BasicDcOption,
  proxy: ResolvedTelegramProxy,
  abortSignal: AbortSignal,
  connectTimeoutMs: number,
  onConnectError?: (err: Error, fatal: boolean) => void,
): Promise<ITelegramConnection> {
  if (abortSignal.aborted) {
    throw makeAbortError(abortSignal.reason);
  }

  const targetHost = stripIpv6Brackets(dc.ipAddress);
  if (
    !targetHost ||
    UNSAFE_HOST_RE.test(targetHost) ||
    !Number.isInteger(dc.port) ||
    dc.port < 1 ||
    dc.port > 65535
  ) {
    const err = new TelegramTransportError(
      `Telegram 目标地址无效（DC ${dc.id}）`,
      { fatal: true, code: 'DC_ADDRESS_INVALID' },
    );
    onConnectError?.(err, true);
    throw err;
  }

  const targetAuthority = targetHost.includes(':')
    ? `[${targetHost}]:${dc.port}`
    : `${targetHost}:${dc.port}`;

  return await new Promise<ITelegramConnection>((resolve, reject) => {
    const socket = net.createConnection({
      host: proxy.host,
      port: proxy.port,
    });

    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const headerChunks: Buffer[] = [];
    let headerTotalBytes = 0;

    const cleanupHandshake = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      abortSignal.removeEventListener('abort', onAbort);
      socket.off('connect', onConnect);
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('close', onClose);
    };

    const fail = (err: Error, fatal: boolean, notify = true): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanupHandshake();
      socket.destroy();
      if (notify) {
        onConnectError?.(err, fatal);
      }
      reject(err);
    };

    const onAbort = (): void => {
      fail(makeAbortError(abortSignal.reason), false, false);
    };

    const onError = (err: Error): void => {
      const code = (err as NodeJS.ErrnoException).code;
      const wrapped = new TelegramTransportError(
        `连接 HTTP 代理失败${code ? `（${code}）` : ''}，无法建立到 Telegram DC ${dc.id} 的隧道`,
        { fatal: false, code: code ?? 'PROXY_SOCKET_ERROR', cause: err },
      );
      fail(wrapped, false);
    };

    const onClose = (): void => {
      fail(
        new TelegramTransportError(
          `HTTP 代理在 CONNECT 握手完成前关闭了连接（DC ${dc.id}）`,
          { fatal: false, code: 'PROXY_CLOSED' },
        ),
        false,
      );
    };

    const onConnect = (): void => {
      if (settled) {
        return;
      }
      const lines = [
        `CONNECT ${targetAuthority} HTTP/1.1`,
        `Host: ${targetAuthority}`,
        'Proxy-Connection: Keep-Alive',
      ];
      if (proxy.basicAuthHeader) {
        lines.push(`Proxy-Authorization: ${proxy.basicAuthHeader}`);
      }
      lines.push('', '');
      socket.write(lines.join('\r\n'), 'latin1');
    };

    const onData = (chunk: Buffer): void => {
      if (settled) {
        return;
      }
      headerChunks.push(chunk);
      headerTotalBytes += chunk.length;

      const combined =
        headerChunks.length === 1
          ? headerChunks[0]!
          : Buffer.concat(headerChunks, headerTotalBytes);
      const headerEnd = combined.indexOf('\r\n\r\n');

      if (headerEnd === -1) {
        if (headerTotalBytes > MAX_CONNECT_RESPONSE_BYTES) {
          fail(
            new TelegramTransportError(
              'HTTP 代理返回的 CONNECT 响应头过长或格式异常',
              { fatal: false, code: 'PROXY_RESPONSE_TOO_LARGE' },
            ),
            false,
          );
        }
        return;
      }

      if (headerEnd > MAX_CONNECT_RESPONSE_BYTES) {
        fail(
          new TelegramTransportError(
            'HTTP 代理返回的 CONNECT 响应头过长或格式异常',
            { fatal: false, code: 'PROXY_RESPONSE_TOO_LARGE' },
          ),
          false,
        );
        return;
      }

      const headerBlock = combined.subarray(0, headerEnd).toString('latin1');
      const statusLine = headerBlock.split('\r\n', 1)[0] ?? '';
      const statusMatch = /^HTTP\/1\.[01]\s+(\d{3})(?:\s+(.*))?$/i.exec(
        statusLine,
      );
      if (!statusMatch?.[1]) {
        fail(
          new TelegramTransportError(
            'HTTP 代理返回了无法识别的 CONNECT 状态行',
            { fatal: false, code: 'PROXY_BAD_RESPONSE' },
          ),
          false,
        );
        return;
      }

      const statusCode = Number(statusMatch[1]);
      if (statusCode !== 200) {
        let fatal = false;
        let message: string;
        if (statusCode === 407) {
          fatal = true;
          message = 'HTTP 代理拒绝连接（407 代理认证失败），请检查代理凭据配置';
        } else if (statusCode === 403) {
          fatal = true;
          message =
            'HTTP 代理拒绝 CONNECT 隧道请求（403 Forbidden），请检查代理允许的目标端口规则';
        } else if (statusCode === 400 || statusCode === 405) {
          fatal = true;
          message = `HTTP 代理不支持 CONNECT 隧道（HTTP ${statusCode}）`;
        } else {
          message = `HTTP 代理转发至 Telegram DC ${dc.id} 失败（HTTP ${statusCode}）`;
        }
        fail(
          new TelegramTransportError(message, {
            fatal,
            statusCode,
            code: `PROXY_HTTP_${statusCode}`,
          }),
          fatal,
        );
        return;
      }

      // Handshake succeeded: hand over the live socket synchronously inside onData
      // so zero events can be dropped before TcpConnection attaches its own listeners.
      settled = true;
      cleanupHandshake();

      const leftoverStart = headerEnd + 4;
      const leftover =
        leftoverStart < combined.length
          ? Uint8Array.from(combined.subarray(leftoverStart))
          : null;

      try {
        const tcpConn = new TcpConnection(socket);
        tcpConn.setNoDelay(true);
        tcpConn.setKeepAlive(true);
        if (leftover && leftover.byteLength > 0) {
          resolve(new BufferedPrefixConnection(tcpConn, leftover));
        } else {
          resolve(tcpConn);
        }
      } catch (err) {
        socket.destroy();
        const wrapped =
          err instanceof Error
            ? err
            : new TelegramTransportError('HTTP 代理隧道移交失败', {
                fatal: false,
                code: 'PROXY_HANDOFF_FAILED',
                cause: err,
              });
        onConnectError?.(wrapped, false);
        reject(wrapped);
      }
    };

    if (Number.isFinite(connectTimeoutMs) && connectTimeoutMs > 0) {
      timer = setTimeout(() => {
        fail(
          new TelegramTransportError(
            `通过 HTTP 代理连接 Telegram DC ${dc.id} 超时（${connectTimeoutMs}ms）`,
            { fatal: false, code: 'PROXY_CONNECT_TIMEOUT' },
          ),
          false,
        );
      }, connectTimeoutMs);
      timer.unref?.();
    }

    abortSignal.addEventListener('abort', onAbort, { once: true });
    socket.on('connect', onConnect);
    socket.on('data', onData);
    socket.on('error', onError);
    socket.on('close', onClose);
  });
}

/**
 * MTProto TCP transport backed by `@fuman/node` (zero native C++ addons).
 * Supports direct TCP and optional `HTTP/1.1 CONNECT` tunneling when
 * `NODE_USE_ENV_PROXY=1`/`true` + `HTTPS_PROXY`/`HTTP_PROXY` (respecting `NO_PROXY`)
 * or explicit constructor proxy options are provided.
 */
export class NodeTcpTransport implements TelegramTransport {
  readonly #options: NodeTcpTransportOptions;

  public constructor(options: NodeTcpTransportOptions = {}) {
    this.#options = options;
  }

  public async connect(
    dc: BasicDcOption,
    abortSignal: AbortSignal,
  ): Promise<ITelegramConnection> {
    const connectTimeoutMs =
      this.#options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;

    let proxy: ResolvedTelegramProxy | null;
    try {
      proxy = resolveTelegramProxyConfig(dc, this.#options);
    } catch (err) {
      const normErr = err instanceof Error ? err : new Error(String(err));
      const fatal =
        normErr instanceof TelegramTransportError ? normErr.fatal : true;
      this.#options.onConnectError?.(normErr, fatal);
      throw normErr;
    }

    if (proxy) {
      return await connectViaHttpProxy(
        dc,
        proxy,
        abortSignal,
        connectTimeoutMs,
        this.#options.onConnectError,
      );
    }

    return await connectDirectWithTimeout(
      dc,
      abortSignal,
      connectTimeoutMs,
      this.#options.onConnectError,
    );
  }

  public packetCodec(): IPacketCodec {
    return new IntermediatePacketCodec();
  }
}
