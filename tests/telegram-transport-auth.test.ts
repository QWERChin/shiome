import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  AuthStatus,
  SourceContextBase,
} from '../packages/shared/src/index.js';
import { LocalCredentialStore } from '../packages/sources/src/shared/index.js';
import {
  Long,
  MtPeerNotFoundError,
  MtcuteTelegramClientAdapter,
  NodeTcpTransport,
  TelegramSourceRuntime,
  TelegramTransportError,
  TelegramUnsupportedPeerError,
  classifyTelegramError,
  matchesNoProxy,
  parseBasicDcOption,
  resolveTelegramProxyConfig,
  tl,
  type TelegramAuthorizedUser,
  type TelegramClientAdapter,
  type TelegramClientFactoryOptions,
  type TelegramSendCodeResult,
} from '../packages/sources/src/telegram/index.js';

const TEST_API_ID = 24681357;
const TEST_API_HASH = '0123456789abcdef0123456789abcdef';
const TEST_PHONE = '+8613800138000';

const tempDirs: string[] = [];
const activeServers: net.Server[] = [];
const activeSockets: Set<net.Socket> = new Set();

function makePrivateTmpDir(prefix = 'shiome-tg-auth-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(dir, 0o700);
  tempDirs.push(dir);
  return dir;
}

async function listenLoopback(
  handler: (socket: net.Socket) => void,
): Promise<{ server: net.Server; port: number }> {
  const server = net.createServer((socket) => {
    activeSockets.add(socket);
    socket.on('close', () => {
      activeSockets.delete(socket);
    });
    handler(socket);
  });
  activeServers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to obtain loopback port');
  }
  return { server, port: addr.port };
}

async function readExact(
  conn: { read(into: Uint8Array): Promise<number> },
  totalBytes: number,
  chunkSize = 64,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let collected = 0;
  while (collected < totalBytes) {
    const buf = new Uint8Array(Math.min(chunkSize, totalBytes - collected));
    const n = await conn.read(buf);
    if (n <= 0) {
      throw new Error(`Unexpected EOF after ${collected}/${totalBytes} bytes`);
    }
    chunks.push(Buffer.from(buf.subarray(0, n)));
    collected += n;
  }
  return Buffer.concat(chunks, totalBytes);
}

function makeBaseContext(stateDir: string): {
  ctx: SourceContextBase;
  statuses: Array<{ accountRef: string; status: AuthStatus; reason?: string }>;
} {
  const statuses: Array<{
    accountRef: string;
    status: AuthStatus;
    reason?: string;
  }> = [];
  return {
    statuses,
    ctx: {
      stateDir,
      reportAccountStatus(accountRef, status, reason) {
        statuses.push({ accountRef, status, reason });
      },
    },
  };
}

afterEach(async () => {
  for (const socket of Array.from(activeSockets)) {
    socket.destroy();
  }
  activeSockets.clear();

  while (activeServers.length > 0) {
    const server = activeServers.pop()!;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }

  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Telegram proxy env resolution and NO_PROXY rules', () => {
  it('matches NO_PROXY rules across wildcard, exact IPv4/IPv6, CIDR, host:port, and domains', () => {
    expect(matchesNoProxy('127.0.0.1', 443, '')).toBe(false);
    expect(matchesNoProxy('149.154.167.50', 443, '*')).toBe(true);
    expect(matchesNoProxy('127.0.0.1', 443, 'localhost,127.0.0.1,::1')).toBe(
      true,
    );
    expect(matchesNoProxy('10.20.30.40', 443, '10.0.0.0/8')).toBe(true);
    expect(matchesNoProxy('11.20.30.40', 443, '10.0.0.0/8')).toBe(false);
    expect(matchesNoProxy('127.0.0.1', 443, '127.0.0.1:443')).toBe(true);
    expect(matchesNoProxy('127.0.0.1', 80, '127.0.0.1:443')).toBe(false);
    expect(matchesNoProxy('0:0:0:0:0:0:0:1', 443, '::1')).toBe(true);
    expect(matchesNoProxy('::1', 443, '[::1]:443')).toBe(true);
    expect(matchesNoProxy('::1', 80, '[::1]:443')).toBe(false);
    expect(matchesNoProxy('fd7a:115c:a1e0::1', 443, 'fc00::/7')).toBe(true);
    expect(matchesNoProxy('sub.example.com', 443, '.example.com')).toBe(true);
    expect(matchesNoProxy('example.com', 443, '.example.com')).toBe(true);
    expect(matchesNoProxy('notexample.com', 443, '.example.com')).toBe(false);
  });

  it('respects NODE_USE_ENV_PROXY, proxy precedence, NO_PROXY bypass, and rejects unsupported protocols without leaking credentials', () => {
    const dc = { ipAddress: '198.51.100.10', port: 443 };

    // Disabled without NODE_USE_ENV_PROXY
    expect(
      resolveTelegramProxyConfig(dc, {
        env: { HTTPS_PROXY: 'http://127.0.0.1:8080' },
      }),
    ).toBeNull();

    // Enabled with NODE_USE_ENV_PROXY=1 and HTTPS_PROXY precedence over HTTP_PROXY
    const resolved = resolveTelegramProxyConfig(dc, {
      env: {
        NODE_USE_ENV_PROXY: '1',
        HTTP_PROXY: 'http://127.0.0.1:8081',
        HTTPS_PROXY: 'http://alice:s3cr%40t@127.0.0.1:8080',
      },
    });
    expect(resolved).toEqual({
      protocol: 'http:',
      host: '127.0.0.1',
      port: 8080,
      basicAuthHeader: `Basic ${Buffer.from('alice:s3cr@t').toString('base64')}`,
    });

    // Also accepts NODE_USE_ENV_PROXY=true and falls back to HTTP_PROXY
    const resolvedFallback = resolveTelegramProxyConfig(dc, {
      env: {
        NODE_USE_ENV_PROXY: 'true',
        HTTP_PROXY: 'http://127.0.0.1:8082',
      },
    });
    expect(resolvedFallback).toMatchObject({
      protocol: 'http:',
      host: '127.0.0.1',
      port: 8082,
    });

    // Respects NO_PROXY
    expect(
      resolveTelegramProxyConfig(dc, {
        env: {
          NODE_USE_ENV_PROXY: '1',
          HTTPS_PROXY: 'http://127.0.0.1:8080',
          NO_PROXY: '198.51.100.0/24',
        },
      }),
    ).toBeNull();

    // Explicitly disabled via proxyUrl: null
    expect(
      resolveTelegramProxyConfig(dc, {
        proxyUrl: null,
        env: {
          NODE_USE_ENV_PROXY: '1',
          HTTPS_PROXY: 'http://127.0.0.1:8080',
        },
      }),
    ).toBeNull();

    // Rejects socks5:// as fatal error and NEVER echoes embedded credentials
    const secretUser = 'secret_user_99';
    const secretPass = 'ultra_secret_pw_42';
    let socksErr: unknown;
    try {
      resolveTelegramProxyConfig(dc, {
        env: {
          NODE_USE_ENV_PROXY: '1',
          HTTPS_PROXY: `socks5://${secretUser}:${secretPass}@127.0.0.1:1080`,
        },
      });
    } catch (err) {
      socksErr = err;
    }
    expect(socksErr).toBeInstanceOf(TelegramTransportError);
    expect((socksErr as TelegramTransportError).fatal).toBe(true);
    expect((socksErr as TelegramTransportError).message).toContain('socks5');
    expect((socksErr as TelegramTransportError).message).not.toContain(
      secretUser,
    );
    expect((socksErr as TelegramTransportError).message).not.toContain(
      secretPass,
    );

    // Rejects malformed URL as fatal without echoing raw value
    let badUrlErr: unknown;
    try {
      resolveTelegramProxyConfig(dc, {
        proxyUrl: `not-a-valid-url://${secretUser}:${secretPass}`,
      });
    } catch (err) {
      badUrlErr = err;
    }
    expect(badUrlErr).toBeInstanceOf(TelegramTransportError);
    expect((badUrlErr as TelegramTransportError).fatal).toBe(true);
    expect((badUrlErr as TelegramTransportError).message).not.toContain(
      secretPass,
    );
  });
});

describe('NodeTcpTransport loopback HTTP CONNECT proxy and timeout handling', () => {
  it('tunnels bidirectional bytes over HTTP CONNECT with Basic Auth via standard env vars', async () => {
    // Echo target server on loopback
    const target = await listenLoopback((socket) => {
      socket.on('data', (chunk) => {
        socket.write(Buffer.concat([Buffer.from('ECHO:'), chunk]));
      });
    });

    const expectedAuth = `Basic ${Buffer.from('proxyuser:p@ss-secret-1').toString('base64')}`;
    const observedRequests: string[] = [];

    // Minimal loopback HTTP CONNECT proxy
    const proxy = await listenLoopback((clientSocket) => {
      let reqBuf = Buffer.alloc(0);
      const onReq = (chunk: Buffer): void => {
        reqBuf = Buffer.concat([reqBuf, chunk]);
        const endIdx = reqBuf.indexOf('\r\n\r\n');
        if (endIdx === -1) return;
        clientSocket.off('data', onReq);

        const headerText = reqBuf.subarray(0, endIdx).toString('latin1');
        observedRequests.push(headerText);
        const lines = headerText.split('\r\n');
        const reqLine = lines[0] ?? '';
        const authLine = lines.find((l) =>
          l.toLowerCase().startsWith('proxy-authorization:'),
        );
        if (authLine?.split(':').slice(1).join(':').trim() !== expectedAuth) {
          clientSocket.end(
            'HTTP/1.1 407 Proxy Authentication Required\r\n\r\n',
          );
          return;
        }

        const m = /^CONNECT\s+([^:\s]+):(\d+)\s+HTTP\/1\.1$/i.exec(reqLine);
        if (!m?.[1] || !m[2]) {
          clientSocket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
          return;
        }

        const upstream = net.createConnection({
          host: m[1],
          port: Number(m[2]),
        });
        activeSockets.add(upstream);
        upstream.on('close', () => activeSockets.delete(upstream));
        upstream.on('connect', () => {
          clientSocket.write('HTTP/1.1 200 Connection established\r\n\r\n');
          const leftover = reqBuf.subarray(endIdx + 4);
          if (leftover.length > 0) {
            upstream.write(leftover);
          }
          clientSocket.pipe(upstream);
          upstream.pipe(clientSocket);
        });
        upstream.on('error', () => {
          clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
        });
      };
      clientSocket.on('data', onReq);
    });

    const transport = new NodeTcpTransport({
      connectTimeoutMs: 5_000,
      env: {
        NODE_USE_ENV_PROXY: '1',
        HTTPS_PROXY: `http://proxyuser:p%40ss-secret-1@127.0.0.1:${proxy.port}`,
      },
    });

    const conn = await transport.connect(
      { id: 2, ipAddress: '127.0.0.1', port: target.port },
      new AbortController().signal,
    );
    try {
      expect(observedRequests).toHaveLength(1);
      expect(observedRequests[0]).toContain(
        `CONNECT 127.0.0.1:${target.port} HTTP/1.1`,
      );
      expect(observedRequests[0]).toContain(`Host: 127.0.0.1:${target.port}`);

      const payload = Buffer.from([0xee, 0xee, 0xee, 0xee, 1, 2, 3, 4]);
      await conn.write(payload);
      const reply = await readExact(conn, 5 + payload.length);
      expect(reply).toEqual(Buffer.concat([Buffer.from('ECHO:'), payload]));
    } finally {
      conn.close();
    }
  });

  it('preserves coalesced binary bytes arriving in the same packet right after \\r\\n\\r\\n without corrupting framing', async () => {
    const prefixPayload = Buffer.from(
      'MTPROTO-PREFIX-BYTES-0123456789-ABCDEF',
      'utf8',
    );
    const tailPayload = Buffer.from('-TAIL-STREAM-BYTES-XYZ', 'utf8');

    // Proxy writes 200 headers + prefixPayload in a SINGLE TCP write, then sends tailPayload after client writes 1 byte
    const coalescedProxy = await listenLoopback((socket) => {
      let reqBuf = Buffer.alloc(0);
      let handshaken = false;
      socket.on('data', (chunk) => {
        if (!handshaken) {
          reqBuf = Buffer.concat([reqBuf, chunk]);
          if (reqBuf.indexOf('\r\n\r\n') === -1) return;
          handshaken = true;
          socket.write(
            Buffer.concat([
              Buffer.from(
                'HTTP/1.1 200 Connection established\r\nProxy-Agent: test\r\n\r\n',
                'latin1',
              ),
              prefixPayload,
            ]),
          );
          return;
        }
        // After receiving client trigger byte, emit tail bytes
        socket.write(tailPayload);
      });
    });

    const transport = new NodeTcpTransport({
      proxyUrl: `http://127.0.0.1:${coalescedProxy.port}`,
      connectTimeoutMs: 5_000,
    });

    const conn = await transport.connect(
      { id: 2, ipAddress: '198.51.100.2', port: 443 },
      new AbortController().signal,
    );
    try {
      // Read prefix using tiny 7-byte chunks to exercise BufferedPrefixConnection partial draining
      const gotPrefix = await readExact(conn, prefixPayload.length, 7);
      expect(gotPrefix).toEqual(prefixPayload);

      // Now send a byte and read live stream bytes from the underlying TcpConnection
      await conn.write(new Uint8Array([0x42]));
      const gotTail = await readExact(conn, tailPayload.length, 9);
      expect(gotTail).toEqual(tailPayload);
    } finally {
      conn.close();
    }
  });

  it('handles split \\r\\n\\r\\n header boundaries with trailing bytes in the second chunk', async () => {
    const prefixPayload = Buffer.from([0x10, 0x20, 0x30, 0x40, 0x50, 0x60]);

    const splitProxy = await listenLoopback((socket) => {
      let reqBuf = Buffer.alloc(0);
      socket.on('data', (chunk) => {
        reqBuf = Buffer.concat([reqBuf, chunk]);
        if (reqBuf.indexOf('\r\n\r\n') === -1) return;
        socket.write(
          Buffer.from('HTTP/1.1 200 Connection established\r\n', 'latin1'),
        );
        setTimeout(() => {
          socket.write(
            Buffer.concat([Buffer.from('\r\n', 'latin1'), prefixPayload]),
          );
        }, 15);
      });
    });

    const transport = new NodeTcpTransport({
      proxyUrl: `http://127.0.0.1:${splitProxy.port}`,
      connectTimeoutMs: 5_000,
    });
    const conn = await transport.connect(
      { id: 2, ipAddress: '198.51.100.3', port: 443 },
      new AbortController().signal,
    );
    try {
      const got = await readExact(conn, prefixPayload.length, 3);
      expect(got).toEqual(prefixPayload);
    } finally {
      conn.close();
    }
  });

  it('classifies HTTP 407/403 as fatal and 502 as transient without ever echoing Basic Auth credentials', async () => {
    const secretUser = 'secret_proxy_user';
    const secretPass = 'very_secret_proxy_pass';
    const secretB64 = Buffer.from(`${secretUser}:${secretPass}`).toString(
      'base64',
    );

    const makeRejectProxy = (statusLine: string) =>
      listenLoopback((socket) => {
        socket.once('data', () => {
          socket.end(`${statusLine}\r\n\r\n`);
        });
      });

    const p407 = await makeRejectProxy(
      'HTTP/1.1 407 Proxy Authentication Required',
    );
    const p403 = await makeRejectProxy('HTTP/1.1 403 Forbidden');
    const p502 = await makeRejectProxy('HTTP/1.1 502 Bad Gateway');

    const cases = [
      { port: p407.port, statusCode: 407, fatal: true },
      { port: p403.port, statusCode: 403, fatal: true },
      { port: p502.port, statusCode: 502, fatal: false },
    ] as const;

    for (const c of cases) {
      const transport = new NodeTcpTransport({
        proxyUrl: `http://${secretUser}:${secretPass}@127.0.0.1:${c.port}`,
        connectTimeoutMs: 5_000,
      });
      let caught: unknown;
      try {
        await transport.connect(
          { id: 2, ipAddress: '198.51.100.4', port: 443 },
          new AbortController().signal,
        );
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(TelegramTransportError);
      const tErr = caught as TelegramTransportError;
      expect(tErr.statusCode).toBe(c.statusCode);
      expect(tErr.fatal).toBe(c.fatal);
      expect(tErr.message).not.toContain(secretUser);
      expect(tErr.message).not.toContain(secretPass);
      expect(tErr.message).not.toContain(secretB64);
    }
  });

  it('bypasses proxy completely when NO_PROXY matches the target DC address', async () => {
    let proxyHits = 0;
    const proxy = await listenLoopback((socket) => {
      proxyHits += 1;
      socket.destroy();
    });
    const directTarget = await listenLoopback((socket) => {
      socket.write(Buffer.from('DIRECT-OK'));
    });

    const transport = new NodeTcpTransport({
      connectTimeoutMs: 5_000,
      env: {
        NODE_USE_ENV_PROXY: '1',
        HTTPS_PROXY: `http://127.0.0.1:${proxy.port}`,
        NO_PROXY: '127.0.0.1',
      },
    });

    const conn = await transport.connect(
      { id: 2, ipAddress: '127.0.0.1', port: directTarget.port },
      new AbortController().signal,
    );
    try {
      const got = await readExact(conn, 9);
      expect(got.toString('utf8')).toBe('DIRECT-OK');
      expect(proxyHits).toBe(0);
    } finally {
      conn.close();
    }
  });

  it('enforces finite connectTimeoutMs and abortSignal against a silent proxy without hanging', async () => {
    const silentProxy = await listenLoopback((_socket) => {
      // Intentionally accept TCP and never respond
    });

    // 1. Finite connectTimeoutMs
    const t0 = Date.now();
    const transport = new NodeTcpTransport({
      proxyUrl: `http://127.0.0.1:${silentProxy.port}`,
      connectTimeoutMs: 120,
    });
    let timeoutErr: unknown;
    try {
      await transport.connect(
        { id: 2, ipAddress: '198.51.100.5', port: 443 },
        new AbortController().signal,
      );
    } catch (err) {
      timeoutErr = err;
    }
    const elapsed = Date.now() - t0;
    expect(timeoutErr).toBeInstanceOf(TelegramTransportError);
    expect((timeoutErr as TelegramTransportError).code).toBe(
      'PROXY_CONNECT_TIMEOUT',
    );
    expect(elapsed).toBeLessThan(1500);

    // 2. Caller abortSignal cancels immediately
    const ctrl = new AbortController();
    const transportLong = new NodeTcpTransport({
      proxyUrl: `http://127.0.0.1:${silentProxy.port}`,
      connectTimeoutMs: 10_000,
    });
    const tAbort = Date.now();
    setTimeout(() => ctrl.abort('user cancelled'), 40);
    let abortErr: unknown;
    try {
      await transportLong.connect(
        { id: 2, ipAddress: '198.51.100.5', port: 443 },
        ctrl.signal,
      );
    } catch (err) {
      abortErr = err;
    }
    expect((abortErr as Error).name).toBe('AbortError');
    expect(Date.now() - tAbort).toBeLessThan(1000);
  });
});

describe('MtcuteTelegramClientAdapter bounded auth failure, clearAuth rebuild, and persistence verification', () => {
  it('fails fast on unsupported socks5 proxy and unresponsive proxy during authSubmit without hanging or reporting cancelled', async () => {
    const stateDir = makePrivateTmpDir();
    const { ctx } = makeBaseContext(stateDir);

    // 1. Unsupported socks5 proxy fails immediately with redacted unreachable message
    const secretPw = 'socks_secret_password_77';
    const runtimeSocks = new TelegramSourceRuntime({
      clientFactory: (opts) =>
        new MtcuteTelegramClientAdapter({
          ...opts,
          authTimeoutMs: 5_000,
          transportOptions: {
            proxyUrl: `socks5://u:${secretPw}@127.0.0.1:1080`,
          },
        }),
    });
    await runtimeSocks.authStart(
      { session_id: 'socks-s', account_ref: 'acct-socks' },
      ctx,
    );
    await runtimeSocks.authSubmit(
      {
        session_id: 'socks-s',
        account_ref: 'acct-socks',
        input: String(TEST_API_ID),
      },
      ctx,
    );
    await runtimeSocks.authSubmit(
      {
        session_id: 'socks-s',
        account_ref: 'acct-socks',
        input: TEST_API_HASH,
      },
      ctx,
    );
    const t0 = Date.now();
    const socksStep = await runtimeSocks.authSubmit(
      { session_id: 'socks-s', account_ref: 'acct-socks', input: TEST_PHONE },
      ctx,
    );
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(socksStep.status).toBe('failed');
    expect(socksStep.error).toContain('socks5');
    expect(socksStep.error).not.toContain(secretPw);
    await runtimeSocks.shutdown();

    // 2. Silent proxy receives CONNECT and hangs -> adapter authTimeoutMs breaks infinite reconnect loop and returns 'failed' (NOT 'cancelled')
    const receivedConnectLines: string[] = [];
    const silentProxy = await listenLoopback((socket) => {
      socket.once('data', (chunk) => {
        receivedConnectLines.push(chunk.toString('latin1'));
      });
      // Intentionally never reply to CONNECT
    });
    const runtimeTimeout = new TelegramSourceRuntime({
      clientFactory: (opts) =>
        new MtcuteTelegramClientAdapter({
          ...opts,
          authTimeoutMs: 350,
          defaultDcs: {
            main: { id: 2, ipAddress: '198.51.100.20', port: 443 },
            media: { id: 2, ipAddress: '198.51.100.20', port: 443 },
          },
          transportOptions: {
            proxyUrl: `http://127.0.0.1:${silentProxy.port}`,
            connectTimeoutMs: 120,
          },
        }),
    });

    await runtimeTimeout.authStart(
      { session_id: 'to-s', account_ref: 'acct-timeout' },
      ctx,
    );
    await runtimeTimeout.authSubmit(
      {
        session_id: 'to-s',
        account_ref: 'acct-timeout',
        input: String(TEST_API_ID),
      },
      ctx,
    );
    await runtimeTimeout.authSubmit(
      {
        session_id: 'to-s',
        account_ref: 'acct-timeout',
        input: TEST_API_HASH,
      },
      ctx,
    );
    const t1 = Date.now();
    const timeoutStep = await runtimeTimeout.authSubmit(
      { session_id: 'to-s', account_ref: 'acct-timeout', input: TEST_PHONE },
      ctx,
    );
    expect(Date.now() - t1).toBeLessThan(2000);
    expect(receivedConnectLines.length).toBeGreaterThanOrEqual(1);
    expect(receivedConnectLines[0]).toContain(
      'CONNECT 198.51.100.20:443 HTTP/1.1',
    );
    expect(timeoutStep.status).toBe('failed');
    expect(timeoutStep.error).toContain('超时');
    await runtimeTimeout.shutdown();
  });

  it('rebuilds client/storage on clearAuth(), rejects empty session verification, and persists same-DC DC 2 auth_key + dc_main across restart', async () => {
    const tmpDir = makePrivateTmpDir();
    const sessionDbPath = path.join(
      tmpDir,
      'sessions',
      'telegram',
      'acct-clear',
      'session.db',
    );

    const adapter = new MtcuteTelegramClientAdapter({
      accountRef: 'acct-clear',
      apiId: TEST_API_ID,
      apiHash: TEST_API_HASH,
      sessionDbPath,
      stateDir: tmpDir,
    });
    await adapter.prepare();

    // Seed stale DC 2 auth key and stale kv entry
    const staleKey = new Uint8Array(256).fill(0x11);
    adapter.storage.authKeys.set(2, staleKey);
    adapter.storage.kv.set('stale_marker', new Uint8Array([9, 9, 9]));
    await adapter.saveSession();

    const oldClient = adapter.client;
    const oldStorage = adapter.storage;

    // clearAuth() MUST destroy the old client stack (dropping any in-memory _primaryDc key & DefaultDcsService cache)
    // and wipe session.db cleanly before rebuilding a fresh client stack.
    await adapter.clearAuth();

    expect(adapter.client).not.toBe(oldClient);
    expect(adapter.storage).not.toBe(oldStorage);
    expect(adapter.storage.authKeys.get(2)).toBeNull();
    expect(adapter.storage.kv.get('dc_main')).toBeNull();
    expect(adapter.storage.kv.get('stale_marker')).toBeNull();

    // Empty session DB must short-circuit isAuthorized() -> null without hanging,
    // and MUST fail verifyPersistedSession() to prevent false 'ready'
    expect(await adapter.isAuthorized()).toBeNull();
    await expect(adapter.verifyPersistedSession()).rejects.toThrow(
      /会话密钥尚未写入/,
    );

    // Simulate same-DC (DC 2, no PHONE_MIGRATE_X) fresh DH auth key persisted after clearAuth()
    // Note: mtcute does NOT write dc_main on DC 2 unless saveSession/verifyPersistedSession ensures it
    const freshKey = crypto.randomBytes(256);
    adapter.storage.authKeys.set(2, new Uint8Array(freshKey));
    await adapter.saveSession();
    await adapter.verifyPersistedSession();

    // Independent read-only SQLite open BEFORE destroy() confirms WAL checkpoint & durability on disk
    const roDb = new DatabaseSync(sessionDbPath, { readOnly: true });
    try {
      const dcRow = roDb
        .prepare("SELECT value FROM key_value WHERE key = 'dc_main'")
        .get() as { value?: Uint8Array } | undefined;
      expect(dcRow?.value).toBeInstanceOf(Uint8Array);
      expect(parseBasicDcOption(dcRow!.value!)?.id).toBe(2);

      const keyRow = roDb
        .prepare('SELECT key FROM auth_keys WHERE dc = 2')
        .get() as { key?: Uint8Array } | undefined;
      expect(Buffer.from(keyRow!.key!)).toEqual(freshKey);
    } finally {
      roDb.close();
    }

    expect(fs.statSync(path.dirname(sessionDbPath)).mode & 0o777).toBe(0o700);
    expect(fs.statSync(sessionDbPath).mode & 0o777).toBe(0o600);

    await adapter.destroy();

    // Reopen fresh adapter (simulating service restart) -> session loads & exports cleanly
    const restarted = new MtcuteTelegramClientAdapter({
      accountRef: 'acct-clear',
      apiId: TEST_API_ID,
      apiHash: TEST_API_HASH,
      sessionDbPath,
      stateDir: tmpDir,
    });
    await restarted.prepare();
    expect(Buffer.from(restarted.storage.authKeys.get(2)!)).toEqual(freshKey);
    const exported = await restarted.client.exportSession();
    expect(exported.length).toBeGreaterThan(50);
    await restarted.destroy();
  });

  it('falls back to archived dialogs for numeric -100... channel IDs while still rejecting archived supergroups', async () => {
    const tmpDir = makePrivateTmpDir();
    const adapter = new MtcuteTelegramClientAdapter({
      accountRef: 'acct-arch',
      apiId: TEST_API_ID,
      apiHash: TEST_API_HASH,
      sessionDbPath: path.join(tmpDir, 'session.db'),
      stateDir: tmpDir,
    });
    await adapter.prepare();

    const iterCalls: Array<{ limit?: number; archived?: string }> = [];
    let archivedWarmed = false;
    let returnSupergroup = false;

    const fakeScoped = {
      async resolvePeer(peer: string | number): Promise<tl.TypeInputPeer> {
        if (peer === -1001999888777 && !archivedWarmed) {
          throw new MtPeerNotFoundError('peer not in cache yet');
        }
        return {
          _: 'inputPeerChannel',
          channelId: 1999888777,
          accessHash: Long.fromNumber(123456),
        };
      },
      async *iterDialogs(params?: { limit?: number; archived?: string }) {
        iterCalls.push(params ?? {});
        if (params?.archived === 'only') {
          archivedWarmed = true;
        }
        return;
        yield undefined;
      },
      async getChat() {
        return {
          username: null,
          title: returnSupergroup ? 'Archived Supergroup' : 'Archived Channel',
          raw: {
            _: 'channel',
            id: 1999888777,
            title: returnSupergroup
              ? 'Archived Supergroup'
              : 'Archived Channel',
            broadcast: !returnSupergroup,
            megagroup: returnSupergroup,
          } as unknown as tl.RawChannel,
        };
      },
    };

    // Stub client.withParams to exercise MtcuteTelegramClientAdapter.resolveChannel() directly
    (
      adapter.client as unknown as { withParams: () => unknown }
    ).withParams = () => fakeScoped;

    const resolved = await adapter.resolveChannel(-1001999888777);
    expect(iterCalls).toEqual([
      { limit: 200 },
      { limit: 200, archived: 'only' },
    ]);
    expect(resolved.peerId).toBe(-1001999888777);
    expect(resolved.entityKind).toBe('broadcast_channel');
    expect(resolved.title).toBe('Archived Channel');

    // Archived megagroup/supergroup MUST still be rejected before any getHistory
    archivedWarmed = false;
    returnSupergroup = true;
    await expect(adapter.resolveChannel(-1001999888777)).rejects.toBeInstanceOf(
      TelegramUnsupportedPeerError,
    );

    await adapter.destroy();
  });

  it('classifies uppercase RpcError TIMEOUT and TelegramTransportError as unreachable', () => {
    const rpcTimeout = classifyTelegramError(
      tl.RpcError.fromTl({
        _: 'mt_rpc_error',
        errorCode: 400,
        errorMessage: 'TIMEOUT',
      }),
    );
    expect(rpcTimeout.result).toMatchObject({
      type: 'error',
      code: 'unreachable',
      scope: 'account',
    });
    expect(rpcTimeout.invalidateSession).toBe(false);

    const proxyErr = classifyTelegramError(
      new TelegramTransportError(
        'Telegram 暂不支持 socks5 代理协议，仅支持基于 HTTP CONNECT 的 http:// 代理',
        { fatal: true, code: 'PROXY_PROTOCOL_UNSUPPORTED' },
      ),
    );
    expect(proxyErr.result).toMatchObject({
      type: 'error',
      code: 'unreachable',
      scope: 'account',
    });
    expect(proxyErr.result.message).toContain('socks5');
  });
});

describe('TelegramSourceRuntime edge-case regressions', () => {
  class ScriptedAdapter implements TelegramClientAdapter {
    public readonly accountRef: string;
    public readonly connectionId = 'scripted:1';
    public destroyed = false;
    public signedInCodes: string[] = [];

    readonly #handlers: {
      sendCode?: () => Promise<TelegramSendCodeResult>;
      signIn?: (phoneCode: string) => Promise<TelegramAuthorizedUser>;
      verifyPersistedSession?: () => Promise<void>;
    };

    public constructor(
      opts: TelegramClientFactoryOptions,
      handlers: {
        sendCode?: () => Promise<TelegramSendCodeResult>;
        signIn?: (phoneCode: string) => Promise<TelegramAuthorizedUser>;
        verifyPersistedSession?: () => Promise<void>;
      },
    ) {
      this.accountRef = opts.accountRef;
      this.#handlers = handlers;
    }

    public async prepare(): Promise<void> {}
    public async isAuthorized(): Promise<TelegramAuthorizedUser | null> {
      return null;
    }
    public async sendCode(): Promise<TelegramSendCodeResult> {
      if (this.#handlers.sendCode) {
        return await this.#handlers.sendCode();
      }
      return {
        kind: 'code_sent',
        phoneCodeHash: 'hash-1',
        deliveryType: 'app',
        length: 5,
      };
    }
    public async signIn(params: {
      phone: string;
      phoneCodeHash: string;
      phoneCode: string;
    }): Promise<TelegramAuthorizedUser> {
      this.signedInCodes.push(params.phoneCode);
      if (this.#handlers.signIn) {
        return await this.#handlers.signIn(params.phoneCode);
      }
      return { userId: 123, username: 'tester' };
    }
    public async getPasswordHint(): Promise<string | null> {
      return null;
    }
    public async checkPassword(): Promise<TelegramAuthorizedUser> {
      return { userId: 123, username: 'tester' };
    }
    public async clearAuth(): Promise<void> {}
    public async resolveChannel(): Promise<never> {
      throw new Error('not used');
    }
    public async getHistoryPage(): Promise<never> {
      throw new Error('not used');
    }
    public async saveSession(): Promise<void> {}
    public async verifyPersistedSession(): Promise<void> {
      if (this.#handlers.verifyPersistedSession) {
        await this.#handlers.verifyPersistedSession();
      }
    }
    public async destroy(): Promise<void> {
      this.destroyed = true;
    }
  }

  it('deletes invalid persisted credentials JSON and destroys adapter on API_ID_INVALID', async () => {
    const stateDir = makePrivateTmpDir();
    const { ctx } = makeBaseContext(stateDir);
    const created: ScriptedAdapter[] = [];

    const runtime = new TelegramSourceRuntime({
      clientFactory: (opts) => {
        const a = new ScriptedAdapter(opts, {
          sendCode: async () => {
            throw tl.RpcError.fromTl({
              _: 'mt_rpc_error',
              errorCode: 400,
              errorMessage: 'API_ID_INVALID',
            });
          },
        });
        created.push(a);
        return a;
      },
    });

    await runtime.authStart(
      { session_id: 'bad-api', account_ref: 'acct-bad-api' },
      ctx,
    );
    await runtime.authSubmit(
      {
        session_id: 'bad-api',
        account_ref: 'acct-bad-api',
        input: String(TEST_API_ID),
      },
      ctx,
    );
    await runtime.authSubmit(
      {
        session_id: 'bad-api',
        account_ref: 'acct-bad-api',
        input: TEST_API_HASH,
      },
      ctx,
    );

    const store = new LocalCredentialStore(stateDir);
    const credPath = store.getCredentialPath('telegram', 'acct-bad-api');
    expect(fs.existsSync(credPath)).toBe(true);

    const step = await runtime.authSubmit(
      { session_id: 'bad-api', account_ref: 'acct-bad-api', input: TEST_PHONE },
      ctx,
    );
    expect(step.status).toBe('pending_input');
    expect(step.step_id).toBe('api_id');
    expect(step.error).toContain('API_ID_INVALID');
    expect(fs.existsSync(credPath)).toBe(false);
    expect(created[0]?.destroyed).toBe(true);

    // Subsequent fresh authStart MUST ask for api_id instead of reusing deleted invalid creds
    const restartStep = await runtime.authStart(
      { session_id: 'bad-api-2', account_ref: 'acct-bad-api' },
      ctx,
    );
    expect(restartStep.step_id).toBe('api_id');
    await runtime.shutdown();
  });

  it('handles email_required / firebase as clear failed steps, and supports fragment + sms_phrase hints cleanly', async () => {
    const stateDir = makePrivateTmpDir();
    const { ctx } = makeBaseContext(stateDir);

    // 1. email_required -> failed (no dead code input box)
    for (const unsupportedType of ['email_required', 'firebase'] as const) {
      const created: ScriptedAdapter[] = [];
      const runtime = new TelegramSourceRuntime({
        clientFactory: (opts) => {
          const a = new ScriptedAdapter(opts, {
            sendCode: async () => ({
              kind: 'code_sent',
              phoneCodeHash: 'hash-u',
              deliveryType: unsupportedType,
              length: 0,
            }),
          });
          created.push(a);
          return a;
        },
      });
      const acct = `acct-${unsupportedType}`;
      await runtime.authStart({ session_id: 's', account_ref: acct }, ctx);
      await runtime.authSubmit(
        { session_id: 's', account_ref: acct, input: String(TEST_API_ID) },
        ctx,
      );
      await runtime.authSubmit(
        { session_id: 's', account_ref: acct, input: TEST_API_HASH },
        ctx,
      );
      const step = await runtime.authSubmit(
        { session_id: 's', account_ref: acct, input: TEST_PHONE },
        ctx,
      );
      expect(step.status).toBe('failed');
      expect(step.error).toBeTruthy();
      expect(created[0]?.destroyed).toBe(true);
      await runtime.shutdown();
    }

    // 2. fragment -> code step with explicit fragment.com hint
    const runtimeFrag = new TelegramSourceRuntime({
      clientFactory: (opts) =>
        new ScriptedAdapter(opts, {
          sendCode: async () => ({
            kind: 'code_sent',
            phoneCodeHash: 'hash-frag',
            deliveryType: 'fragment',
            length: 5,
          }),
        }),
    });
    await runtimeFrag.authStart(
      { session_id: 'sf', account_ref: 'acct-frag' },
      ctx,
    );
    await runtimeFrag.authSubmit(
      { session_id: 'sf', account_ref: 'acct-frag', input: String(TEST_API_ID) },
      ctx,
    );
    await runtimeFrag.authSubmit(
      { session_id: 'sf', account_ref: 'acct-frag', input: TEST_API_HASH },
      ctx,
    );
    const fragStep = await runtimeFrag.authSubmit(
      { session_id: 'sf', account_ref: 'acct-frag', input: TEST_PHONE },
      ctx,
    );
    expect(fragStep.status).toBe('pending_input');
    expect(fragStep.step_id).toBe('code');
    expect(fragStep.hint).toContain('fragment.com');
    await runtimeFrag.shutdown();

    // 3. sms_phrase preserves spaces in submitted phrase
    const phraseAdapters: ScriptedAdapter[] = [];
    const runtimePhrase = new TelegramSourceRuntime({
      clientFactory: (opts) => {
        const a = new ScriptedAdapter(opts, {
          sendCode: async () => ({
            kind: 'code_sent',
            phoneCodeHash: 'hash-phrase',
            deliveryType: 'sms_phrase',
          }),
        });
        phraseAdapters.push(a);
        return a;
      },
    });
    await runtimePhrase.authStart(
      { session_id: 'sp', account_ref: 'acct-phrase' },
      ctx,
    );
    await runtimePhrase.authSubmit(
      {
        session_id: 'sp',
        account_ref: 'acct-phrase',
        input: String(TEST_API_ID),
      },
      ctx,
    );
    await runtimePhrase.authSubmit(
      { session_id: 'sp', account_ref: 'acct-phrase', input: TEST_API_HASH },
      ctx,
    );
    await runtimePhrase.authSubmit(
      { session_id: 'sp', account_ref: 'acct-phrase', input: TEST_PHONE },
      ctx,
    );
    const donePhrase = await runtimePhrase.authSubmit(
      {
        session_id: 'sp',
        account_ref: 'acct-phrase',
        input: 'blue river moon',
      },
      ctx,
    );
    expect(donePhrase.status).toBe('ready');
    expect(phraseAdapters[0]?.signedInCodes).toEqual(['blue river moon']);
    await runtimePhrase.shutdown();
  });

  it('refuses to mark account ready when verifyPersistedSession fails', async () => {
    const stateDir = makePrivateTmpDir();
    const { ctx, statuses } = makeBaseContext(stateDir);
    const created: ScriptedAdapter[] = [];

    const runtime = new TelegramSourceRuntime({
      clientFactory: (opts) => {
        const a = new ScriptedAdapter(opts, {
          verifyPersistedSession: async () => {
            throw new Error('磁盘会话库缺少有效 auth_keys');
          },
        });
        created.push(a);
        return a;
      },
    });

    await runtime.authStart(
      { session_id: 'sv', account_ref: 'acct-verify-fail' },
      ctx,
    );
    await runtime.authSubmit(
      {
        session_id: 'sv',
        account_ref: 'acct-verify-fail',
        input: String(TEST_API_ID),
      },
      ctx,
    );
    await runtime.authSubmit(
      {
        session_id: 'sv',
        account_ref: 'acct-verify-fail',
        input: TEST_API_HASH,
      },
      ctx,
    );
    await runtime.authSubmit(
      {
        session_id: 'sv',
        account_ref: 'acct-verify-fail',
        input: TEST_PHONE,
      },
      ctx,
    );
    const res = await runtime.authSubmit(
      { session_id: 'sv', account_ref: 'acct-verify-fail', input: '12345' },
      ctx,
    );
    expect(res.status).toBe('failed');
    expect(res.error).toContain('auth_keys');
    expect(statuses.some((s) => s.status === 'ready')).toBe(false);
    expect(runtime.getManagedAccount('acct-verify-fail')).toBeUndefined();
    expect(created[0]?.destroyed).toBe(true);
    await runtime.shutdown();
  });
});
