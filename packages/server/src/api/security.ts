import { BlockList, isIP } from 'node:net';
import type { FastifyRequest } from 'fastify';
import type { ApiSecurityStatus } from '@shiome/shared';

export const AUTH_PRIVATE_NETWORK_ONLY_CODE =
  'AUTH_PRIVATE_NETWORK_ONLY' as const;

export const AUTH_PRIVATE_NETWORK_ONLY_MESSAGE =
  '来源账号授权仅允许本机回环、局域网（RFC1918）或 Tailscale 私网连接完成，已拒绝非私网或未知对端地址请求。';

const LOOPBACK_BLOCK_LIST = new BlockList();
LOOPBACK_BLOCK_LIST.addSubnet('127.0.0.0', 8, 'ipv4');
LOOPBACK_BLOCK_LIST.addAddress('::1', 'ipv6');

const PRIVATE_NETWORK_AUTH_BLOCK_LIST = new BlockList();
PRIVATE_NETWORK_AUTH_BLOCK_LIST.addSubnet('127.0.0.0', 8, 'ipv4');
PRIVATE_NETWORK_AUTH_BLOCK_LIST.addAddress('::1', 'ipv6');
PRIVATE_NETWORK_AUTH_BLOCK_LIST.addSubnet('10.0.0.0', 8, 'ipv4');
PRIVATE_NETWORK_AUTH_BLOCK_LIST.addSubnet('172.16.0.0', 12, 'ipv4');
PRIVATE_NETWORK_AUTH_BLOCK_LIST.addSubnet('192.168.0.0', 16, 'ipv4');
PRIVATE_NETWORK_AUTH_BLOCK_LIST.addSubnet('100.64.0.0', 10, 'ipv4');
PRIVATE_NETWORK_AUTH_BLOCK_LIST.addSubnet('fc00::', 7, 'ipv6');

export type RequestWithSocket = {
  socket?: { remoteAddress?: string | undefined } | null;
  raw?: {
    socket?: { remoteAddress?: string | undefined } | null;
  } | null;
};

function matchesBlockList(
  remoteAddress: string | null | undefined,
  blockList: BlockList,
): boolean {
  if (typeof remoteAddress !== 'string') {
    return false;
  }
  const normalized = remoteAddress.trim();
  if (!normalized) {
    return false;
  }
  const family = isIP(normalized);
  if (family === 4) {
    return blockList.check(normalized, 'ipv4');
  }
  if (family === 6) {
    return blockList.check(normalized, 'ipv6');
  }
  return false;
}

/**
 * Checks whether a TCP socket peer address is local loopback
 * (127.0.0.0/8, ::1, and IPv4-mapped IPv6 forms such as ::ffff:127.0.0.1).
 * NEVER trusts spoofable HTTP headers such as Host, X-Forwarded-For, or Forwarded.
 */
export function isLoopbackRemoteAddress(
  remoteAddress: string | null | undefined,
): boolean {
  return matchesBlockList(remoteAddress, LOOPBACK_BLOCK_LIST);
}

/**
 * Checks whether a TCP socket peer address belongs to an allowed private network
 * for interactive source auth: loopback, RFC1918 LAN, Tailscale CGNAT (100.64.0.0/10),
 * IPv6 ULA (fc00::/7), and IPv4-mapped IPv6 equivalents.
 * Rejects public IPs, link-local, unspecified, missing, or unparseable addresses.
 */
export function isPrivateNetworkAuthAllowed(
  remoteAddress: string | null | undefined,
): boolean {
  return matchesBlockList(remoteAddress, PRIVATE_NETWORK_AUTH_BLOCK_LIST);
}

/**
 * Reads the underlying socket remoteAddress directly, bypassing Fastify's req.ip
 * and ignoring all HTTP headers.
 */
export function getSocketRemoteAddress(
  req: RequestWithSocket | FastifyRequest,
): string | undefined {
  return req.raw?.socket?.remoteAddress ?? req.socket?.remoteAddress;
}

/**
 * Computes per-request security status from the TCP socket peer address.
 * Purely synchronous, never spawns child processes, and never mutates state.
 */
export function evaluateRequestSecurity(
  req: RequestWithSocket | FastifyRequest,
): ApiSecurityStatus {
  const remoteAddress = getSocketRemoteAddress(req);
  return {
    auth_loopback_only: false,
    request_is_loopback: isLoopbackRemoteAddress(remoteAddress),
    auth_allowed: isPrivateNetworkAuthAllowed(remoteAddress),
  };
}

export class AuthPrivateNetworkOnlyError extends Error {
  public readonly statusCode = 403;
  public readonly code = AUTH_PRIVATE_NETWORK_ONLY_CODE;
  public readonly details: Record<string, unknown> = {
    auth_loopback_only: false,
    request_is_loopback: false,
    auth_allowed: false,
  };

  public constructor(message = AUTH_PRIVATE_NETWORK_ONLY_MESSAGE) {
    super(message);
    this.name = 'AuthPrivateNetworkOnlyError';
  }
}

export function assertPrivateNetworkAuthAllowed(
  req: RequestWithSocket | FastifyRequest,
): void {
  const security = evaluateRequestSecurity(req);
  if (!security.auth_allowed) {
    throw new AuthPrivateNetworkOnlyError();
  }
}

export function isAuthRouteUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl) {
    return false;
  }
  const pathname = rawUrl.split('?')[0] ?? rawUrl;
  return /^\/api\/sources\/[^/]+\/auth(?:\/|$)/.test(pathname);
}

const SENSITIVE_KEY_NAMES =
  'ipb_pass_hash|ipb_member_id|igneous|hath_perks|cf_clearance|phpsessid|_jdb_session|remember_token|api_hash|apihash|password|passwd|passhash|access_token|refresh_token|auth_key|session_string|session_id|phone_code|cookie|cookies|set-cookie|authorization|token|secret';

const SENSITIVE_KEY_EXACT_RE = new RegExp(
  `^(?:${SENSITIVE_KEY_NAMES}|sk|pass|session|mfa|2fa)$`,
  'i',
);

const HEADER_SECRET_RE =
  /\b(authorization|proxy-authorization|cookie|set-cookie|x-api-key)\s*:\s*([^\r\n]+)/gi;

const BEARER_RE = /\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi;

const JSON_SECRET_RE = new RegExp(
  `("(?:${SENSITIVE_KEY_NAMES}|sk|pass|session)"\\s*:\\s*")([^"\\\\]*(?:\\\\.[^"\\\\]*)*)(")`,
  'gi',
);

const KV_SECRET_RE = new RegExp(
  `((?:^|[\\s&?;,])(?:${SENSITIVE_KEY_NAMES}|sk)\\s*[:=]\\s*)([^\\s&;,\\r\\n"'\\]}]+)`,
  'gi',
);

/**
 * Redacts credentials, cookies, tokens, api_hash, passwords, and raw session strings
 * from error messages and log text without altering normal domain messages.
 */
export function redactSensitiveText(text: string): string {
  if (!text) {
    return text;
  }
  return text
    .replace(HEADER_SECRET_RE, (_m, header: string) => `${header}: [REDACTED]`)
    .replace(BEARER_RE, (_m, scheme: string) => `${scheme} [REDACTED]`)
    .replace(
      JSON_SECRET_RE,
      (_m, prefix: string, _val: string, suffix: string) =>
        `${prefix}[REDACTED]${suffix}`,
    )
    .replace(KV_SECRET_RE, (_m, prefix: string) => `${prefix}[REDACTED]`);
}

export function redactSensitiveValue(value: unknown, depth = 0): unknown {
  if (depth > 8) {
    return '[REDACTED]';
  }
  if (typeof value === 'string') {
    return redactSensitiveText(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactSensitiveValue(item, depth + 1));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_EXACT_RE.test(key)) {
        out[key] = '[REDACTED]';
      } else {
        out[key] = redactSensitiveValue(val, depth + 1);
      }
    }
    return out;
  }
  return value;
}
