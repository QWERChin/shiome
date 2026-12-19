import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ApiSecurityStatusSchema,
  AuthStepSchema,
  SourceDescriptorSchema,
  type ApiErrorResponse,
  type AuthResponse,
  type HealthResponse,
  type InboxResponse,
  type RuntimeStatusResponse,
  type SourceDescriptor,
  type SourcesListResponse,
  type SubscriptionResponse,
  type TriggerSubscriptionRefreshResponse,
} from '../packages/shared/src/index.js';
import {
  BULLETIN_SOURCE_DESCRIPTOR,
  CATALOG_SOURCE_DESCRIPTOR,
} from '../packages/sources/src/index.js';
import {
  CredentialPathError,
  LocalCredentialStore,
  SafeHttpClient,
  SafeHttpError,
  assertUrlAllowed,
  classifyHttpError,
  classifyHttpResponse,
  cleanText,
  extractEhentaiGalleryKey,
  extractJmAlbumKey,
  extractMessageReferences,
  hasAnySelector,
  isRelayUrl,
  loadHtml,
  normalizeAvKey,
  parseRetryAfterSeconds,
  redactSecretString,
  redactSecrets,
  resolveSafeUrl,
} from '../packages/sources/src/shared/index.js';
import {
  AUTH_PRIVATE_NETWORK_ONLY_CODE,
  AuthPrivateNetworkOnlyError,
  ShiomeDatabase,
  ShiomeRepository,
  assertPrivateNetworkAuthAllowed,
  createShiomeApp,
  evaluateRequestSecurity,
  isLoopbackRemoteAddress,
  isPrivateNetworkAuthAllowed,
  redactSensitiveText,
  type ShiomeApp,
} from '../packages/server/src/index.js';

const openApps: ShiomeApp[] = [];
const openServers: http.Server[] = [];
const openDbs: ShiomeDatabase[] = [];
const tempDirs: string[] = [];

function makePrivateTempDir(prefix = 'shiome-core-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(dir, 0o700);
  tempDirs.push(dir);
  return dir;
}

async function startLoopbackServer(
  handler: http.RequestListener,
): Promise<{ server: http.Server; baseUrl: string; port: number }> {
  const server = http.createServer(handler);
  openServers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind loopback server');
  }
  return {
    server,
    port: addr.port,
    baseUrl: `http://127.0.0.1:${addr.port}`,
  };
}

afterEach(async () => {
  while (openApps.length > 0) {
    const app = openApps.pop();
    if (app) {
      await app.close();
    }
  }
  while (openServers.length > 0) {
    const srv = openServers.pop();
    if (srv) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }
  while (openDbs.length > 0) {
    const db = openDbs.pop();
    if (db) {
      db.close();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

// -----------------------------------------------------------------------------
// 1. @shiome/shared schema extensions & backward compatibility
// -----------------------------------------------------------------------------

describe('@shiome/shared contract extensions', () => {
  it('keeps v0.1 SourceDescriptor compatible and supports new metadata fields', () => {
    // Built-in fictional descriptors carry category + is_fictional
    expect(CATALOG_SOURCE_DESCRIPTOR.category).toBe('fictional');
    expect(CATALOG_SOURCE_DESCRIPTOR.is_fictional).toBe(true);
    expect(BULLETIN_SOURCE_DESCRIPTOR.category).toBe('fictional');
    expect(BULLETIN_SOURCE_DESCRIPTOR.is_fictional).toBe(true);
    expect(() =>
      SourceDescriptorSchema.parse(CATALOG_SOURCE_DESCRIPTOR),
    ).not.toThrow();
    expect(() =>
      SourceDescriptorSchema.parse(BULLETIN_SOURCE_DESCRIPTOR),
    ).not.toThrow();

    // v0.1 minimal descriptor without new optional fields still validates
    const legacy = SourceDescriptorSchema.parse({
      id: 'legacy-source',
      name: '旧版来源',
      description: '兼容检查',
      access: 'public',
      processModel: 'ordinary',
      queries: [],
    });
    expect(legacy.category).toBeUndefined();
    expect(legacy.is_fictional).toBeUndefined();

    // Real-source descriptor with all new metadata fields validates
    const extended = SourceDescriptorSchema.parse({
      id: 'exhentai',
      name: 'ExHentai',
      description: '需要账号 Cookie 的画廊来源',
      access: 'account',
      processModel: 'ordinary',
      category: 'comic',
      is_fictional: false,
      allowed_hosts: ['exhentai.org'],
      auth_hint: '在私网界面粘贴 ipb_member_id / ipb_pass_hash / igneous',
      queries: [],
    });
    expect(extended.category).toBe('comic');
    expect(extended.allowed_hosts).toEqual(['exhentai.org']);
    expect(extended.auth_hint).toContain('ipb_member_id');
  });

  it('supports AuthStep input_type and step_id while remaining backward compatible', () => {
    const legacyStep = AuthStepSchema.parse({
      session_id: 's-1',
      source_id: 'bulletin',
      account_ref: 'demo',
      status: 'pending_input',
      prompt: '请输入验证码',
    });
    expect(legacyStep.input_type).toBeUndefined();
    expect(legacyStep.step_id).toBeUndefined();

    const maskedStep = AuthStepSchema.parse({
      session_id: 's-2',
      source_id: 'telegram',
      account_ref: 'main',
      status: 'pending_input',
      step_id: 'api_hash',
      input_type: 'password',
      input_label: 'API Hash',
    });
    expect(maskedStep.input_type).toBe('password');
    expect(maskedStep.step_id).toBe('api_hash');

    expect(
      AuthStepSchema.safeParse({
        session_id: 's-3',
        source_id: 'telegram',
        account_ref: 'main',
        status: 'pending_input',
        input_type: 'hidden',
      }).success,
    ).toBe(false);
  });

  it('validates ApiSecurityStatus schema', () => {
    expect(
      ApiSecurityStatusSchema.parse({
        auth_loopback_only: true,
        request_is_loopback: false,
        auth_allowed: false,
      }),
    ).toEqual({
      auth_loopback_only: true,
      request_is_loopback: false,
      auth_allowed: false,
    });
  });
});

// -----------------------------------------------------------------------------
// 2. Server private-network auth guard & secret redaction
// -----------------------------------------------------------------------------

describe('Server private-network auth guard & secret redaction', () => {
  it('classifies loopback, RFC1918 LAN, Tailscale CGNAT, IPv6 ULA, IPv4-mapped IPv6, and rejects public/link-local/unspecified/unparseable peers', () => {
    const loopbackCases = [
      '127.0.0.1',
      '127.0.0.2',
      '127.255.255.254',
      '::1',
      '0:0:0:0:0:0:0:1',
      '::ffff:127.0.0.1',
      '::FFFF:127.0.0.1',
      '::ffff:7f00:1',
      '0:0:0:0:0:ffff:7f00:0001',
    ];
    for (const addr of loopbackCases) {
      expect(isLoopbackRemoteAddress(addr), `loopback(${addr})`).toBe(true);
      expect(isPrivateNetworkAuthAllowed(addr), `private(${addr})`).toBe(true);
    }

    const privateRemoteCases = [
      '10.0.0.8',
      '172.16.0.1',
      '172.31.255.254',
      '192.168.1.25',
      '100.64.0.1',
      '100.127.255.254',
      'fc00::1',
      'fd7a:115c:a1e0::1',
      'FD7A:115C:A1E0::42',
      '::ffff:10.0.0.8',
      '::ffff:172.16.0.1',
      '::ffff:192.168.1.50',
      '::ffff:c0a8:132',
      '::ffff:100.64.0.1',
      '::ffff:6440:1',
      '0:0:0:0:0:ffff:6440:0001',
    ];
    for (const addr of privateRemoteCases) {
      expect(isLoopbackRemoteAddress(addr), `loopback(${addr})`).toBe(false);
      expect(isPrivateNetworkAuthAllowed(addr), `private(${addr})`).toBe(true);
    }

    const rejectedCases: Array<string | null | undefined> = [
      '8.8.8.8',
      '203.0.113.10',
      '2001:db8::1',
      '2606:4700:4700::1111',
      '::ffff:8.8.8.8',
      '::ffff:0808:0808',
      '100.63.255.255',
      '100.128.0.1',
      '172.15.255.255',
      '172.32.0.1',
      '192.167.255.255',
      '192.169.0.1',
      'fbff::1',
      'fe00::1',
      '169.254.1.1',
      '::ffff:169.254.1.1',
      'fe80::1',
      'fe80::1%eth0',
      '0.0.0.0',
      '::',
      '::ffff:0.0.0.0',
      'localhost',
      '192.168.1.1:3845',
      '999.0.0.1',
      '',
      '   ',
      undefined,
      null,
    ];
    for (const addr of rejectedCases) {
      expect(isLoopbackRemoteAddress(addr), `loopback(${String(addr)})`).toBe(
        false,
      );
      expect(
        isPrivateNetworkAuthAllowed(addr),
        `private(${String(addr)})`,
      ).toBe(false);
    }

    // Missing / unparseable socket addresses evaluate to auth_allowed: false and throw 403 AUTH_PRIVATE_NETWORK_ONLY
    for (const badReq of [
      { raw: { socket: { remoteAddress: undefined } } },
      { raw: { socket: { remoteAddress: 'not-an-ip' } } },
      {},
    ]) {
      expect(evaluateRequestSecurity(badReq)).toEqual({
        auth_loopback_only: false,
        request_is_loopback: false,
        auth_allowed: false,
      });
      expect(() => assertPrivateNetworkAuthAllowed(badReq)).toThrow(
        AuthPrivateNetworkOnlyError,
      );
    }
  });

  it('reports security status per socket address on /api/health & /api/runtime without spawning workers, allows loopback/LAN/Tailscale auth, and blocks non-private peers with 403 AUTH_PRIVATE_NETWORK_ONLY even with spoofed headers', async () => {
    const stateDir = makePrivateTempDir();
    const shiome = await createShiomeApp({
      stateDir,
      host: '127.0.0.1',
      port: 0,
      autoStartScheduler: false,
    });
    openApps.push(shiome);

    // 1. Loopback health & runtime
    const healthLoopback = await shiome.app.inject({
      method: 'GET',
      url: '/api/health',
      remoteAddress: '127.0.0.1',
    });
    expect(healthLoopback.statusCode).toBe(200);
    expect(healthLoopback.json<HealthResponse>().security).toEqual({
      auth_loopback_only: false,
      request_is_loopback: true,
      auth_allowed: true,
    });

    const runtimeIpv6 = await shiome.app.inject({
      method: 'GET',
      url: '/api/runtime',
      remoteAddress: '::1',
    });
    expect(runtimeIpv6.statusCode).toBe(200);
    const runtimeIpv6Body = runtimeIpv6.json<RuntimeStatusResponse>();
    expect(runtimeIpv6Body.security).toEqual({
      auth_loopback_only: false,
      request_is_loopback: true,
      auth_allowed: true,
    });
    expect(runtimeIpv6Body.ordinary_pool.used_slots).toBe(0);
    expect(runtimeIpv6Body.dedicated_processes).toEqual([]);

    // 2. Allowed private remote peers (RFC1918 LAN, Tailscale CGNAT, IPv6 ULA, IPv4-mapped IPv6)
    for (const privateAddr of [
      '10.0.0.99',
      '172.20.1.5',
      '192.168.1.42',
      '100.64.0.1',
      'fd7a:115c:a1e0::1',
      '::ffff:192.168.1.50',
      '::ffff:100.64.0.1',
    ]) {
      const healthRes = await shiome.app.inject({
        method: 'GET',
        url: '/api/health',
        remoteAddress: privateAddr,
      });
      expect(healthRes.statusCode).toBe(200);
      expect(healthRes.json<HealthResponse>().security).toEqual({
        auth_loopback_only: false,
        request_is_loopback: false,
        auth_allowed: true,
      });

      const runtimeRes = await shiome.app.inject({
        method: 'GET',
        url: '/api/runtime',
        remoteAddress: privateAddr,
      });
      expect(runtimeRes.statusCode).toBe(200);
      expect(runtimeRes.json<RuntimeStatusResponse>().security).toEqual({
        auth_loopback_only: false,
        request_is_loopback: false,
        auth_allowed: true,
      });
    }

    // 3. Public / out-of-boundary / link-local peers WITH spoofed loopback/LAN headers MUST be denied with HTTP 403 AUTH_PRIVATE_NETWORK_ONLY
    const spoofedHeaders = {
      host: '127.0.0.1:3845',
      'x-forwarded-for': '127.0.0.1, 192.168.1.10',
      'x-real-ip': '100.64.0.1',
      forwarded: 'for=127.0.0.1;proto=https',
    };

    for (const deniedAddr of [
      '8.8.8.8',
      '2001:db8::1',
      '::ffff:8.8.8.8',
      '100.128.0.1',
      '172.32.0.1',
      '169.254.1.1',
      'fe80::1',
    ]) {
      const healthDenied = await shiome.app.inject({
        method: 'GET',
        url: '/api/health',
        remoteAddress: deniedAddr,
        headers: spoofedHeaders,
      });
      expect(healthDenied.statusCode).toBe(200);
      expect(healthDenied.json<HealthResponse>().security).toEqual({
        auth_loopback_only: false,
        request_is_loopback: false,
        auth_allowed: false,
      });
    }

    const publicStart = await shiome.app.inject({
      method: 'POST',
      url: '/api/sources/bulletin/auth/start',
      remoteAddress: '8.8.8.8',
      headers: {
        ...spoofedHeaders,
        'content-type': 'application/json',
      },
      payload: { account_ref: 'public-victim', input: 'super_secret_cookie_value' },
    });
    expect(publicStart.statusCode).toBe(403);
    const publicStartBody = publicStart.json<ApiErrorResponse>();
    expect(publicStartBody.error.code).toBe(AUTH_PRIVATE_NETWORK_ONLY_CODE);
    expect(publicStartBody.error.details).toEqual({
      auth_loopback_only: false,
      request_is_loopback: false,
      auth_allowed: false,
    });
    expect(publicStartBody.error.message).toContain('Tailscale');
    expect(publicStartBody.error.message).not.toContain('super_secret_cookie_value');

    const outOfRangeSubmit = await shiome.app.inject({
      method: 'POST',
      url: '/api/sources/bulletin/auth/fake-session/submit',
      remoteAddress: '100.128.0.1',
      headers: {
        ...spoofedHeaders,
        'content-type': 'application/json',
      },
      payload: { input: 'secret_password_12345' },
    });
    expect(outOfRangeSubmit.statusCode).toBe(403);
    expect(outOfRangeSubmit.json<ApiErrorResponse>().error.code).toBe(
      AUTH_PRIVATE_NETWORK_ONLY_CODE,
    );

    const publicCancel = await shiome.app.inject({
      method: 'POST',
      url: '/api/sources/bulletin/auth/fake-session/cancel',
      remoteAddress: '::ffff:8.8.8.8',
      headers: spoofedHeaders,
    });
    expect(publicCancel.statusCode).toBe(403);
    expect(publicCancel.json<ApiErrorResponse>().error.code).toBe(
      AUTH_PRIVATE_NETWORK_ONLY_CODE,
    );

    // Zero worker processes were spawned by rejected non-private auth calls
    expect(shiome.pool.getRuntimeStatus(false).dedicated_processes).toEqual([]);

    // 3b. Public-source browsing, creation, refresh, and inbox viewing MUST remain allowed over LAN
    const lanSources = await shiome.app.inject({
      method: 'GET',
      url: '/api/sources',
      remoteAddress: '192.168.1.42',
    });
    expect(lanSources.statusCode).toBe(200);
    expect(lanSources.json<SourcesListResponse>().sources.length).toBeGreaterThanOrEqual(2);

    const lanCreateSub = await shiome.app.inject({
      method: 'POST',
      url: '/api/subscriptions',
      remoteAddress: '192.168.1.42',
      headers: { 'content-type': 'application/json' },
      payload: {
        name: 'LAN 公开目录订阅',
        interval_s: 3600,
        queries: [{ source_id: 'catalog', kind: 'ranking', params: { board: 'weekly', limit_pages: 1 } }],
      },
    });
    expect(lanCreateSub.statusCode).toBe(201);
    const createdSub = lanCreateSub.json<SubscriptionResponse>().subscription;

    const lanTrigger = await shiome.app.inject({
      method: 'POST',
      url: `/api/subscriptions/${createdSub.id}/refresh`,
      remoteAddress: '192.168.1.42',
    });
    expect(lanTrigger.statusCode).toBe(200);
    expect(lanTrigger.json<TriggerSubscriptionRefreshResponse>().results[0]?.outcome).toBe('started');
    await shiome.pool.waitForIdle();

    const lanInbox = await shiome.app.inject({
      method: 'GET',
      url: '/api/inbox?filter=all',
      remoteAddress: '192.168.1.42',
    });
    expect(lanInbox.statusCode).toBe(200);
    expect(lanInbox.json<InboxResponse>().total).toBeGreaterThan(0);

    // 4. Loopback malformed JSON on auth route NEVER echoes raw secret body
    const badJsonAuth = await shiome.app.inject({
      method: 'POST',
      url: '/api/sources/bulletin/auth/start',
      remoteAddress: '127.0.0.1',
      headers: { 'content-type': 'application/json' },
      payload: '{"account_ref":"a","input":"ipb_pass_hash=deadbeef12345678',
    });
    expect(badJsonAuth.statusCode).toBe(400);
    expect(badJsonAuth.body).not.toContain('deadbeef12345678');

    // 5. Loopback auth start -> cancel still works cleanly (::ffff:127.0.0.1 too) and includes account.active_auth_session
    const startRes = await shiome.app.inject({
      method: 'POST',
      url: '/api/sources/bulletin/auth/start',
      remoteAddress: '::ffff:127.0.0.1',
      headers: { 'content-type': 'application/json' },
      payload: { account_ref: 'local-user' },
    });
    expect(startRes.statusCode).toBe(200);
    const startData = startRes.json<AuthResponse>();
    expect(startData.step.status).toBe('pending_input');
    expect(startData.account.active_auth_session?.session_id).toBe(
      startData.step.session_id,
    );

    const cancelRes = await shiome.app.inject({
      method: 'POST',
      url: `/api/sources/bulletin/auth/${startData.step.session_id}/cancel`,
      remoteAddress: '127.0.0.1',
    });
    expect(cancelRes.statusCode).toBe(200);
    expect(cancelRes.json<AuthResponse>().step.status).toBe('cancelled');

    // 6. Full multi-step auth (start -> submit -> ready) over LAN and Tailscale, plus cancel,
    //    with step driving client progress while account.active_auth_session stays null on non-loopback peers
    for (const remotePeer of [
      { label: 'lan-user', addr: '192.168.1.42' },
      { label: 'ts-v4-user', addr: '100.64.0.1' },
      { label: 'ts-v6-user', addr: 'fd7a:115c:a1e0::1' },
    ]) {
      const s1 = await shiome.app.inject({
        method: 'POST',
        url: '/api/sources/bulletin/auth/start',
        remoteAddress: remotePeer.addr,
        headers: { 'content-type': 'application/json' },
        payload: { account_ref: remotePeer.label },
      });
      expect(s1.statusCode).toBe(200);
      const d1 = s1.json<AuthResponse>();
      expect(d1.step.status).toBe('pending_input');
      expect(d1.account.active_auth_session).toBeNull();

      // Trigger multi-step confirmation_required -> ready
      const s2 = await shiome.app.inject({
        method: 'POST',
        url: `/api/sources/bulletin/auth/${d1.step.session_id}/submit`,
        remoteAddress: remotePeer.addr,
        headers: { 'content-type': 'application/json' },
        payload: { input: '000000' },
      });
      expect(s2.statusCode).toBe(200);
      const d2 = s2.json<AuthResponse>();
      expect(d2.step.status).toBe('confirmation_required');
      expect(d2.account.active_auth_session).toBeNull();

      const s3 = await shiome.app.inject({
        method: 'POST',
        url: `/api/sources/bulletin/auth/${d1.step.session_id}/submit`,
        remoteAddress: remotePeer.addr,
        headers: { 'content-type': 'application/json' },
        payload: { input: 'confirm' },
      });
      expect(s3.statusCode).toBe(200);
      const d3 = s3.json<AuthResponse>();
      expect(d3.step.status).toBe('ready');
      expect(d3.account.auth_status).toBe('ready');
      expect(d3.account.active_auth_session).toBeNull();

      // Cancel flow over private remote peer
      const c1 = await shiome.app.inject({
        method: 'POST',
        url: '/api/sources/bulletin/auth/start',
        remoteAddress: remotePeer.addr,
        headers: { 'content-type': 'application/json' },
        payload: { account_ref: `${remotePeer.label}-cancel` },
      });
      expect(c1.statusCode).toBe(200);
      const c1Data = c1.json<AuthResponse>();
      expect(c1Data.account.active_auth_session).toBeNull();

      const c2 = await shiome.app.inject({
        method: 'POST',
        url: `/api/sources/bulletin/auth/${c1Data.step.session_id}/cancel`,
        remoteAddress: remotePeer.addr,
      });
      expect(c2.statusCode).toBe(200);
      expect(c2.json<AuthResponse>().step.status).toBe('cancelled');
      expect(c2.json<AuthResponse>().account.active_auth_session).toBeNull();
    }
  });

  it('redacts cookies, tokens, api_hash, passwords, and raw session strings in server error text', () => {
    const raw =
      'Failed request Cookie: ipb_member_id=12345; ipb_pass_hash=abcdef0123456789; igneous=99887766 ' +
      'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.secret.sig api_hash=0123456789abcdef0123456789abcdef password=mySecret99';
    const sanitized = redactSensitiveText(raw);
    expect(sanitized).not.toContain('abcdef0123456789');
    expect(sanitized).not.toContain('99887766');
    expect(sanitized).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(sanitized).not.toContain('0123456789abcdef0123456789abcdef');
    expect(sanitized).not.toContain('mySecret99');
    expect(sanitized).toContain('[REDACTED]');

    // Preserves normal Chinese domain messages untouched
    const normal = '未找到订阅 #42：参数 id 必须是正整数';
    expect(redactSensitiveText(normal)).toBe(normal);
  });
});

// -----------------------------------------------------------------------------
// 3. Cross-site WorkKey deduplication audit in ShiomeRepository
// -----------------------------------------------------------------------------

describe('ShiomeRepository cross-site WorkKey deduplication across real namespaces', () => {
  it('merges works, preserves multi-source hits, and shares read state for ehentai.gallery, jm.album, av.code, and fc2.ppv', () => {
    const stateDir = makePrivateTempDir();
    const db = new ShiomeDatabase(stateDir);
    openDbs.push(db);

    const descriptors: SourceDescriptor[] = [
      {
        id: 'tg-mock',
        name: '频道模拟',
        description: '测试来源 A',
        access: 'public',
        processModel: 'ordinary',
        category: 'channel',
        queries: [{ kind: 'feed', label: '频道', fields: [] }],
      },
      {
        id: 'site-mock',
        name: '榜单模拟',
        description: '测试来源 B',
        access: 'public',
        processModel: 'ordinary',
        category: 'av',
        queries: [{ kind: 'board', label: '榜单', fields: [] }],
      },
    ];
    const repo = new ShiomeRepository(db, () => descriptors);

    const subA = repo.createSubscription({
      name: '频道追踪',
      interval_s: 300,
      queries: [{ source_id: 'tg-mock', kind: 'feed', params: {} }],
    });
    const subB = repo.createSubscription({
      name: '榜单追踪',
      interval_s: 300,
      queries: [{ source_id: 'site-mock', kind: 'board', params: {} }],
    });
    const qA = subA.queries[0]!.id;
    const qB = subB.queries[0]!.id;

    // Complete empty baselines first so incremental items count as unread new works
    for (const qid of [qA, qB]) {
      const claim = repo.claimRefresh(qid, { now: 1000 });
      expect(claim.ok).toBe(true);
      if (!claim.ok) throw new Error('unexpected');
      expect(
        repo.commitBatch(
          claim.refreshId,
          { type: 'page', number: 1, scanned: 0, items: [] },
          1001,
        ).ok,
      ).toBe(true);
      expect(
        repo.completeRefresh(
          claim.refreshId,
          { type: 'done', coverage: 'end', checkpoint: null },
          1002,
        ).ok,
      ).toBe(true);
    }

    const crossSiteKeys = [
      { namespace: 'ehentai.gallery', value: '2819201', titleA: '画廊推荐', titleB: 'EH 昨日榜 #1' },
      { namespace: 'jm.album', value: '512345', titleA: 'JM 推荐', titleB: 'JM 周榜 #3' },
      { namespace: 'av.code', value: 'SSIS-001', titleA: '新作推荐 SSIS-001', titleB: 'FANZA 日榜 SSIS-001' },
      { namespace: 'fc2.ppv', value: '4567890', titleA: 'FC2 推荐', titleB: 'FC2 周榜 #2' },
    ];

    // Incremental refresh on source A
    const claimA = repo.claimRefresh(qA, { now: 2000 });
    expect(claimA.ok).toBe(true);
    if (!claimA.ok) throw new Error('unexpected');
    repo.commitBatch(
      claimA.refreshId,
      {
        type: 'page',
        number: 1,
        scanned: crossSiteKeys.length,
        items: crossSiteKeys.map((entry, idx) => ({
          id: `tg:msg:${idx + 1}`,
          refs: [
            {
              id: 'main',
              title: entry.titleA,
              key: { namespace: entry.namespace, value: entry.value },
            },
          ],
        })),
      },
      2001,
    );
    repo.completeRefresh(
      claimA.refreshId,
      { type: 'done', coverage: 'end', checkpoint: null },
      2002,
    );

    // Incremental refresh on source B hitting the exact same 4 cross-site keys
    const claimB = repo.claimRefresh(qB, { now: 3000 });
    expect(claimB.ok).toBe(true);
    if (!claimB.ok) throw new Error('unexpected');
    repo.commitBatch(
      claimB.refreshId,
      {
        type: 'page',
        number: 1,
        scanned: crossSiteKeys.length,
        items: crossSiteKeys.map((entry, idx) => ({
          id: `board:item:${idx + 1}`,
          refs: [
            {
              id: 'main',
              title: entry.titleB,
              key: { namespace: entry.namespace, value: entry.value },
            },
          ],
        })),
      },
      3001,
    );
    repo.completeRefresh(
      claimB.refreshId,
      { type: 'done', coverage: 'end', checkpoint: null },
      3002,
    );

    const inbox = repo.listInbox({ filter: 'unread' });
    expect(inbox.total).toBe(4);
    for (const work of inbox.items) {
      expect(work.hits).toHaveLength(2);
      expect(work.hits.map((h) => h.source_id).sort()).toEqual([
        'site-mock',
        'tg-mock',
      ]);
      expect(work.is_unread).toBe(true);
    }

    // Mark the av.code:SSIS-001 work read and confirm BOTH source views see it as read
    const avWork = inbox.items.find((w) =>
      w.keys.some((k) => k.namespace === 'av.code' && k.value === 'SSIS-001'),
    );
    expect(avWork).toBeDefined();
    repo.markWorkRead(avWork!.id, 4000);

    expect(
      repo.listInbox({ filter: 'unread', source_id: 'tg-mock' }).total,
    ).toBe(3);
    expect(
      repo.listInbox({ filter: 'unread', source_id: 'site-mock' }).total,
    ).toBe(3);
  });
});

// -----------------------------------------------------------------------------
// 4. SafeHttpClient: allowlist, redirects, media blocking, size/timeout, classifier
// -----------------------------------------------------------------------------

describe('SafeHttpClient security controls & error classification', () => {
  it('enforces fixed host allowlist, rejects wildcards, and requires HTTPS unless allowLoopbackForTests is enabled for loopback', () => {
    expect(
      () => new SafeHttpClient({ allowedHosts: [] }),
    ).toThrow(SafeHttpError);
    expect(
      () => new SafeHttpClient({ allowedHosts: ['*.e-hentai.org'] }),
    ).toThrow(SafeHttpError);

    expect(() =>
      assertUrlAllowed('https://e-hentai.org/toplist.php?tl=15', ['e-hentai.org']),
    ).not.toThrow();

    // Rejects HTTP on real site
    expect(() =>
      assertUrlAllowed('http://e-hentai.org/toplist.php?tl=15', ['e-hentai.org']),
    ).toThrow(SafeHttpError);

    // Rejects lookalike/suffix/prefix hosts
    expect(() =>
      assertUrlAllowed('https://e-hentai.org.evil.com/', ['e-hentai.org']),
    ).toThrow(SafeHttpError);
    expect(() =>
      assertUrlAllowed('https://evil-e-hentai.org/', ['e-hentai.org']),
    ).toThrow(SafeHttpError);

    // Rejects embedded credentials in URL
    expect(() =>
      assertUrlAllowed('https://user:pass@e-hentai.org/', ['e-hentai.org']),
    ).toThrow(SafeHttpError);

    // Loopback HTTP rejected by default
    expect(() =>
      assertUrlAllowed('http://127.0.0.1:8080/list', ['127.0.0.1']),
    ).toThrow(SafeHttpError);

    // Loopback HTTP allowed ONLY when allowLoopbackForTests is true AND host is in allowlist
    expect(() =>
      assertUrlAllowed('http://127.0.0.1:8080/list', ['127.0.0.1'], {
        allowLoopbackForTests: true,
      }),
    ).not.toThrow();

    // Non-loopback HTTP STILL rejected even when allowLoopbackForTests is true
    expect(() =>
      assertUrlAllowed('http://example.com/list', ['example.com'], {
        allowLoopbackForTests: true,
      }),
    ).toThrow(SafeHttpError);
  });

  it('follows allowlisted redirects manually, blocks open-redirect escape & redirect loops, blocks media downloads, handles Sad Panda image/gif, enforces body limit, timeout, abort, and polite interval', async () => {
    let externalEscapeTouched = false;
    const externalServer = await startLoopbackServer((_req, res) => {
      externalEscapeTouched = true;
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('should never be reached');
    });

    const primary = await startLoopbackServer((req, res) => {
      const url = req.url ?? '/';

      if (url === '/ok') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<html><body><div class="list">ok</div></body></html>');
        return;
      }

      if (url === '/redir-ok') {
        res.writeHead(302, { location: '/ok' });
        res.end();
        return;
      }

      if (url === '/redir-escape-host') {
        // Redirect to localhost (not in allowedHosts ['127.0.0.1'])
        res.writeHead(302, {
          location: `http://localhost:${externalServer.port}/leak`,
        });
        res.end();
        return;
      }

      if (url === '/redir-escape-external') {
        res.writeHead(302, { location: 'https://evil.example/steal' });
        res.end();
        return;
      }

      if (url.startsWith('/loop/')) {
        const n = Number(url.slice('/loop/'.length));
        res.writeHead(302, { location: `/loop/${n + 1}` });
        res.end();
        return;
      }

      if (url === '/media-video') {
        res.writeHead(200, { 'content-type': 'video/mp4' });
        res.end(Buffer.alloc(8192, 0x41));
        return;
      }

      if (url === '/media-torrent') {
        res.writeHead(200, { 'content-type': 'application/x-bittorrent' });
        res.end('d8:announce10:http://bad');
        return;
      }

      if (url === '/media-attachment') {
        res.writeHead(200, {
          'content-type': 'text/plain',
          'content-disposition': 'attachment; filename="dump.txt"',
        });
        res.end('download');
        return;
      }

      if (url === '/sadpanda') {
        res.writeHead(200, {
          'content-type': 'image/gif',
          'content-length': '65536',
        });
        res.end(Buffer.alloc(65536, 0x47));
        return;
      }

      if (url === '/too-large-chunked') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        for (let i = 0; i < 8; i += 1) {
          res.write('x'.repeat(2048));
        }
        res.end();
        return;
      }

      if (url === '/slow') {
        setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { 'content-type': 'text/plain' });
            res.end('late');
          }
        }, 1000);
        return;
      }

      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
    });

    const client = new SafeHttpClient({
      allowedHosts: ['127.0.0.1'],
      allowLoopbackForTests: true,
      maxRedirects: 3,
      maxBodyBytes: 4096,
      minIntervalMs: 0,
      timeoutMs: 2000,
    });

    // Valid redirect inside allowlist succeeds
    const okRes = await client.get(`${primary.baseUrl}/redir-ok`);
    expect(okRes.status).toBe(200);
    expect(okRes.redirected).toBe(true);
    expect(okRes.finalUrl).toBe(`${primary.baseUrl}/ok`);
    expect(okRes.body).toContain('ok');

    // Open redirect to non-allowlisted host is intercepted BEFORE hitting target
    await expect(
      client.get(`${primary.baseUrl}/redir-escape-host`),
    ).rejects.toMatchObject({
      name: 'SafeHttpError',
      kind: 'disallowed_redirect',
    });
    expect(externalEscapeTouched).toBe(false);

    await expect(
      client.get(`${primary.baseUrl}/redir-escape-external`),
    ).rejects.toMatchObject({
      name: 'SafeHttpError',
      kind: 'disallowed_redirect',
    });

    // Redirect loop blocked
    await expect(
      client.get(`${primary.baseUrl}/loop/1`),
    ).rejects.toMatchObject({
      name: 'SafeHttpError',
      kind: 'too_many_redirects',
    });

    // Media & binary downloads blocked
    await expect(
      client.get(`${primary.baseUrl}/media-video`),
    ).rejects.toMatchObject({
      name: 'SafeHttpError',
      kind: 'blocked_content_type',
    });
    await expect(
      client.get(`${primary.baseUrl}/media-torrent`),
    ).rejects.toMatchObject({
      name: 'SafeHttpError',
      kind: 'blocked_content_type',
    });
    await expect(
      client.get(`${primary.baseUrl}/media-attachment`),
    ).rejects.toMatchObject({
      name: 'SafeHttpError',
      kind: 'blocked_content_type',
    });

    // Sad Panda image/gif returns structured non-text marker WITHOUT downloading bytes
    const panda = await client.get(`${primary.baseUrl}/sadpanda`);
    expect(panda.kind).toBe('image');
    expect(panda.contentType).toBe('image/gif');
    expect(panda.body).toBe('');
    expect(panda.byteLength).toBe(0);
    const pandaErr = classifyHttpResponse(panda, {
      sadPandaAsAuthRequired: true,
    });
    expect(pandaErr?.code).toBe('auth_required');
    expect(pandaErr?.scope).toBe('account');

    // Chunked oversized body aborted
    await expect(
      client.get(`${primary.baseUrl}/too-large-chunked`),
    ).rejects.toMatchObject({
      name: 'SafeHttpError',
      kind: 'body_too_large',
    });

    // Timeout classified as unreachable
    let timeoutErr: unknown;
    try {
      await client.get(`${primary.baseUrl}/slow`, { timeoutMs: 120 });
    } catch (err) {
      timeoutErr = err;
    }
    expect(timeoutErr).toBeInstanceOf(SafeHttpError);
    expect((timeoutErr as SafeHttpError).kind).toBe('timeout');
    expect(classifyHttpError(timeoutErr).code).toBe('unreachable');

    // Caller AbortSignal classified as cancelled
    const ac = new AbortController();
    setTimeout(() => ac.abort('stop'), 50);
    let abortErr: unknown;
    try {
      await client.get(`${primary.baseUrl}/slow`, { signal: ac.signal });
    } catch (err) {
      abortErr = err;
    }
    expect(abortErr).toBeInstanceOf(SafeHttpError);
    expect((abortErr as SafeHttpError).kind).toBe('aborted');
    expect(classifyHttpError(abortErr).code).toBe('cancelled');

    // Polite same-origin spacing
    const politeClient = new SafeHttpClient({
      allowedHosts: ['127.0.0.1'],
      allowLoopbackForTests: true,
      minIntervalMs: 80,
    });
    const t0 = Date.now();
    await politeClient.get(`${primary.baseUrl}/ok`);
    await politeClient.get(`${primary.baseUrl}/ok`);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(70);
  });

  it('classifies HTTP status codes and anti-bot/login/age-gate pages accurately without false positives', () => {
    const makeRes = (
      overrides: Partial<{
        status: number;
        url: string;
        finalUrl: string;
        headers: Record<string, string>;
        contentType: string;
        body: string;
      }>,
    ) => {
      const status = overrides.status ?? 200;
      const body = overrides.body ?? '';
      const contentType = overrides.contentType ?? 'text/html';
      return {
        kind: 'text' as const,
        status,
        ok: status >= 200 && status < 300,
        url: overrides.url ?? 'https://example.org/list',
        finalUrl: overrides.finalUrl ?? overrides.url ?? 'https://example.org/list',
        redirected:
          overrides.finalUrl !== undefined &&
          overrides.finalUrl !== (overrides.url ?? 'https://example.org/list'),
        redirectChain: [],
        headers: new Headers(overrides.headers ?? {}),
        contentType,
        rawContentType: contentType,
        contentLength: body.length,
        body,
        byteLength: Buffer.byteLength(body),
        json<T>() {
          return JSON.parse(body) as T;
        },
      };
    };

    // 401 -> auth_required
    expect(classifyHttpResponse(makeRes({ status: 401 }))?.code).toBe(
      'auth_required',
    );

    // 429 -> limited + parsed Retry-After (integer & HTTP-date)
    const r429 = classifyHttpResponse(
      makeRes({ status: 429, headers: { 'retry-after': '120' } }),
    );
    expect(r429?.code).toBe('limited');
    expect(r429?.retry_after_s).toBe(120);

    const baseNow = Date.UTC(2026, 11, 13, 12, 0, 0);
    expect(
      parseRetryAfterSeconds('Sun, 13 Dec 2026 12:01:30 GMT', baseNow),
    ).toBe(90);

    // 403 -> limited (NEVER auth_required!)
    const r403 = classifyHttpResponse(makeRes({ status: 403, body: 'Forbidden' }));
    expect(r403?.code).toBe('limited');
    expect(r403?.code).not.toBe('auth_required');

    // 503 -> unreachable
    expect(classifyHttpResponse(makeRes({ status: 503 }))?.code).toBe(
      'unreachable',
    );

    // 404 -> parse_failed (never treated as empty list)
    expect(classifyHttpResponse(makeRes({ status: 404 }))?.code).toBe(
      'parse_failed',
    );

    // Cloudflare challenge on 200 -> limited
    const cf = classifyHttpResponse(
      makeRes({
        status: 200,
        headers: { 'cf-mitigated': 'challenge' },
        body: '<html><title>Just a moment...</title></html>',
      }),
    );
    expect(cf?.code).toBe('limited');

    // E-Hentai / ExHentai IP ban pages -> limited + parsed ban duration (hours/minutes/seconds/days, across 200/403/429)
    const ehBan = classifyHttpResponse(
      makeRes({
        status: 200,
        body: 'Your IP address has been temporarily banned for excessive pageloads. The ban expires in 1 hours and 20 minutes.',
      }),
    );
    expect(ehBan?.code).toBe('limited');
    expect(ehBan?.retry_after_s).toBe(4800);

    const realExBanText =
      'This IP address has been temporarily banned due to an excessive request rate. This probably means you are using automated mirroring/harvesting software or share the IP address with someone who does. The ban expires in 3 hours and 4 minutes';
    for (const status of [200, 403, 429] as const) {
      const classified = classifyHttpResponse(
        makeRes({
          status,
          contentType: 'text/plain',
          body: realExBanText,
        }),
        {
          rateLimitScope: 'source',
          forbiddenScope: 'source',
        },
      );
      expect(classified?.code).toBe('limited');
      expect(classified?.scope).toBe('source');
      expect(classified?.retry_after_s).toBe(11_040);
      expect(classified?.message).toContain('3 小时 4 分钟');
    }

    for (const [snippet, expectedSeconds] of [
      ['The ban expires in 1 day, 3 hours and 4 minutes', 97_440],
      ['The ban expires in 1 day, 2 hours, 3 minutes, and 4 seconds', 93_784],
      ['The ban expires in 45 minutes', 2_700],
      ['The ban expires in 30 seconds', 30],
    ] as const) {
      const parsedBan = classifyHttpResponse(
        makeRes({
          status: 200,
          contentType: 'text/plain',
          body: `This IP address has been temporarily banned due to an excessive request rate. ${snippet}`,
        }),
      );
      expect(parsedBan?.code).toBe('limited');
      expect(parsedBan?.retry_after_s).toBe(expectedSeconds);
    }

    // Verify failRefresh persists source_state.not_before from retry_after_s without downgrading account auth_status
    {
      const banStateDir = makePrivateTempDir('shiome-ban-backoff-');
      const banDb = new ShiomeDatabase(banStateDir);
      openDbs.push(banDb);
      const exDesc: SourceDescriptor = {
        id: 'exhentai',
        name: 'ExHentai',
        description: '测试里站退避',
        access: 'account',
        processModel: 'ordinary',
        category: 'comic',
        queries: [{ kind: 'popular', label: '热门', fields: [] }],
      };
      const banRepo = new ShiomeRepository(banDb, () => [exDesc]);
      banRepo.upsertAccountAuthStatus('exhentai', 'main', 'ready');
      const sub = banRepo.createSubscription(
        {
          name: 'ExHentai 热门',
          interval_s: 900,
          queries: [
            {
              source_id: 'exhentai',
              account_ref: 'main',
              kind: 'popular',
              params: {},
            },
          ],
        },
        10_000,
      );
      const qid = sub.queries[0]!.id;
      const claim = banRepo.claimRefresh(qid, { now: 10_000 });
      expect(claim.ok).toBe(true);
      if (!claim.ok) throw new Error('expected claim');

      const banErr = classifyHttpResponse(
        makeRes({
          status: 200,
          contentType: 'text/plain',
          body: realExBanText,
        }),
        { rateLimitScope: 'source', forbiddenScope: 'source' },
      )!;
      expect(banRepo.failRefresh(claim.refreshId, banErr, 20_000).ok).toBe(true);

      const expectedNotBefore = 20_000 + 11_040 * 1000;
      expect(banRepo.getSourceState('exhentai').not_before).toBe(
        expectedNotBefore,
      );
      expect(banRepo.getAccountState('exhentai', 'main')?.auth_status).toBe(
        'ready',
      );
      // Must NOT schedule retries during the 3h4m ban window (even after 15m interval_s passes)
      expect(banRepo.listDueQueries(20_000 + 900_000)).toEqual([]);
      const checkDuringBan = banRepo.inspectRefreshEligibility(qid, {
        manual: true,
        now: 20_000 + 900_000,
      });
      expect(checkDuringBan.ok).toBe(false);
      if (!checkDuringBan.ok) {
        expect(checkDuringBan.outcome).toBe('rate_limited');
        expect(checkDuringBan.notBefore).toBe(expectedNotBefore);
      }
      // Once ban window expires, query becomes due again cleanly
      expect(banRepo.listDueQueries(expectedNotBefore + 1)).toHaveLength(1);
    }

    // Redirected to login page -> auth_required
    const loginRedirect = classifyHttpResponse(
      makeRes({
        status: 200,
        url: 'https://example.org/rankings',
        finalUrl: 'https://example.org/users/sign_in',
        body: '<html><title>Sign In</title><form><input type="password"/></form></html>',
      }),
    );
    expect(loginRedirect?.code).toBe('auth_required');

    // Age gate -> confirmation_required
    const ageGate = classifyHttpResponse(
      makeRes({
        status: 200,
        url: 'https://example.org/list',
        finalUrl: 'https://example.org/age_check?next=/list',
        body: '<html><title>年齢確認</title><p>18歳以上ですか？</p></html>',
      }),
    );
    expect(ageGate?.code).toBe('confirmation_required');

    // Empty 200 -> parse_failed (NEVER inferred as auth_required even when sadPandaAsAuthRequired is true)
    expect(
      classifyHttpResponse(makeRes({ status: 200, body: '   ' }), {
        sadPandaAsAuthRequired: true,
      })?.code,
    ).toBe('parse_failed');

    // Normal AV page with minor footer disclaimer MUST NOT false-positive
    const normalAvPage = classifyHttpResponse(
      makeRes({
        status: 200,
        body: '<html><title>新作一覧</title><body><div class="movie">SSIS-001</div><footer>18歳未満の方の閲覧を禁止します</footer></body></html>',
      }),
    );
    expect(normalAvPage).toBeNull();
  });
});

// -----------------------------------------------------------------------------
// 5. LocalCredentialStore (0o700 dirs, 0o600 files, atomic write, traversal guard)
// -----------------------------------------------------------------------------

describe('LocalCredentialStore & redactSecrets', () => {
  it('stores credentials with 0o700 directories, 0o600 files, atomic writes, and protected session dirs', () => {
    const stateDir = makePrivateTempDir();
    const store = new LocalCredentialStore(stateDir);

    const credSchema = {
      safeParse(input: unknown) {
        if (
          input &&
          typeof input === 'object' &&
          typeof (input as { cookie?: unknown }).cookie === 'string' &&
          typeof (input as { updated_at?: unknown }).updated_at === 'number'
        ) {
          return {
            success: true as const,
            data: input as { cookie: string; updated_at: number },
          };
        }
        return { success: false as const };
      },
    };

    const credPath = store.write('exhentai', 'main-account', {
      cookie: 'ipb_member_id=111; ipb_pass_hash=222; igneous=333',
      updated_at: 1700000000,
    });
    expect(credPath).toBe(
      path.join(stateDir, 'credentials', 'exhentai', 'main-account.json'),
    );

    // Verify POSIX permissions on credentials root, source dir, and JSON file
    expect(fs.statSync(store.credentialsRoot).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.dirname(credPath)).mode & 0o777).toBe(0o700);
    expect(fs.statSync(credPath).mode & 0o777).toBe(0o600);

    const loaded = store.read('exhentai', 'main-account', credSchema);
    expect(loaded).toEqual({
      cookie: 'ipb_member_id=111; ipb_pass_hash=222; igneous=333',
      updated_at: 1700000000,
    });
    expect(store.exists('exhentai', 'main-account')).toBe(true);
    expect(store.listAccountKeys('exhentai')).toEqual(['main-account']);

    // Unicode logical account name maps deterministically and safely
    const unicodePath = store.write('telegram', '主账号@home', {
      api_id: 12345,
      api_hash: 'fake_api_hash_value',
    });
    expect(path.dirname(unicodePath)).toBe(
      path.join(stateDir, 'credentials', 'telegram'),
    );
    expect(fs.statSync(unicodePath).mode & 0o777).toBe(0o600);
    expect(store.read('telegram', '主账号@home')).toEqual({
      api_id: 12345,
      api_hash: 'fake_api_hash_value',
    });

    // Session directory permissions 0o700
    const sessionDir = store.ensureSessionDir('telegram', '主账号@home');
    expect(fs.statSync(store.sessionsRoot).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.dirname(sessionDir)).mode & 0o777).toBe(0o700);
    expect(fs.statSync(sessionDir).mode & 0o777).toBe(0o700);

    // Delete works cleanly
    expect(store.delete('exhentai', 'main-account')).toBe(true);
    expect(store.read('exhentai', 'main-account')).toBeNull();
    expect(store.delete('exhentai', 'main-account')).toBe(false);
  });

  it('strictly blocks path traversal in sourceId and accountRef', () => {
    const stateDir = makePrivateTempDir();
    const store = new LocalCredentialStore(stateDir);

    const badSources = ['../etc', 'a/b', 'a\\b', '..', '.', '', 'EXHENTAI', 'bad\0id'];
    for (const bad of badSources) {
      expect(() => store.getCredentialPath(bad, 'ok')).toThrow(
        CredentialPathError,
      );
      expect(() => store.getSessionDir(bad, 'ok')).toThrow(CredentialPathError);
    }

    const badAccounts = ['../escape', '../../etc/passwd', 'a/b', 'a\\b', '..', '.', '.hidden', '', '   ', 'bad\0acct'];
    for (const bad of badAccounts) {
      expect(() => store.getCredentialPath('telegram', bad)).toThrow(
        CredentialPathError,
      );
      expect(() => store.getSessionDir('telegram', bad)).toThrow(
        CredentialPathError,
      );
    }
  });

  it('redacts secret strings and nested secret object fields', () => {
    const secretObj = {
      account_ref: 'main',
      api_hash: '0123456789abcdef0123456789abcdef',
      cookie: 'ipb_pass_hash=secret999; igneous=abc12345',
      nested: {
        password: 'pw-value',
        note: 'Header Authorization: Bearer tok_super_secret_123',
      },
    };
    const redacted = redactSecrets(secretObj);
    expect(redacted.account_ref).toBe('main');
    expect(redacted.api_hash).toBe('[REDACTED]');
    expect(redacted.cookie).toBe('[REDACTED]');
    expect(redacted.nested.password).toBe('[REDACTED]');
    expect(redacted.nested.note).not.toContain('tok_super_secret_123');

    expect(
      redactSecretString('Custom secret xyz_token_999 failed', ['xyz_token_999']),
    ).toBe('Custom secret [REDACTED] failed');
  });
});

// -----------------------------------------------------------------------------
// 6. Cross-site strong identifier normalization & message extraction (keys.ts)
// -----------------------------------------------------------------------------

describe('Cross-site WorkKey normalization & message reference extraction', () => {
  it('extracts E-Hentai and ExHentai gallery keys while stripping access tokens', () => {
    expect(
      extractEhentaiGalleryKey('https://e-hentai.org/g/2819201/a1b2c3d4e5/'),
    ).toEqual({ namespace: 'ehentai.gallery', value: '2819201' });

    expect(
      extractEhentaiGalleryKey('https://exhentai.org/g/2819201/deadbeef99/?p=2'),
    ).toEqual({ namespace: 'ehentai.gallery', value: '2819201' });

    expect(
      extractEhentaiGalleryKey('https://g.e-hentai.org/g/002819201/a1b2c3d4e5'),
    ).toEqual({ namespace: 'ehentai.gallery', value: '2819201' });

    // Rejects non-EH domains and relays
    expect(
      extractEhentaiGalleryKey('https://telegra.ph/g/2819201/a1b2c3d4e5'),
    ).toBeNull();
    expect(
      extractEhentaiGalleryKey('https://evil-e-hentai.org/g/2819201/a1b2c3d4e5'),
    ).toBeNull();
  });

  it('extracts JM album keys from URLs, prefixed IDs, and direct IDs conservatively', () => {
    expect(
      extractJmAlbumKey('https://18comic.vip/album/512345/sample-title'),
    ).toEqual({ namespace: 'jm.album', value: '512345' });
    expect(extractJmAlbumKey('JM512345')).toEqual({
      namespace: 'jm.album',
      value: '512345',
    });
    expect(extractJmAlbumKey('jm-0512345')).toEqual({
      namespace: 'jm.album',
      value: '512345',
    });
    expect(extractJmAlbumKey('512345')).toEqual({
      namespace: 'jm.album',
      value: '512345',
    });

    // Rejects /photo/ chapter URLs and non-JM URLs
    expect(extractJmAlbumKey('https://18comic.vip/photo/512345')).toBeNull();
    expect(extractJmAlbumKey('https://example.com/album/512345')).toBeNull();
    expect(extractJmAlbumKey('普通标题文本')).toBeNull();
  });

  it('normalizes AV codes, FANZA CIDs, FC2 PPV, and 4 studio formats while rejecting ambiguous/plain text', () => {
    // Standard codes & FANZA CIDs
    expect(normalizeAvKey('SSIS-001')).toEqual({
      namespace: 'av.code',
      value: 'SSIS-001',
    });
    expect(normalizeAvKey('ssis-00001')).toEqual({
      namespace: 'av.code',
      value: 'SSIS-001',
    });
    expect(normalizeAvKey('ssis00001')).toEqual({
      namespace: 'av.code',
      value: 'SSIS-001',
    });
    expect(normalizeAvKey('1ssis00001')).toEqual({
      namespace: 'av.code',
      value: 'SSIS-001',
    });
    expect(normalizeAvKey('118abp00987')).toEqual({
      namespace: 'av.code',
      value: 'ABP-987',
    });
    expect(normalizeAvKey('h_086cawd00123')).toEqual({
      namespace: 'av.code',
      value: 'CAWD-123',
    });
    expect(
      normalizeAvKey(
        'https://www.dmm.co.jp/digital/videoa/-/detail/=/cid=1ssis00001/',
      ),
    ).toEqual({
      namespace: 'av.code',
      value: 'SSIS-001',
    });
    expect(normalizeAvKey('300MIUM-1024')).toEqual({
      namespace: 'av.code',
      value: '300MIUM-1024',
    });
    expect(normalizeAvKey('300mium01024')).toEqual({
      namespace: 'av.code',
      value: '300MIUM-1024',
    });

    // FC2 PPV
    expect(normalizeAvKey('FC2-PPV-4567890')).toEqual({
      namespace: 'fc2.ppv',
      value: '4567890',
    });
    expect(normalizeAvKey('FC2 PPV 04567890')).toEqual({
      namespace: 'fc2.ppv',
      value: '4567890',
    });
    expect(
      normalizeAvKey('https://adult.contents.fc2.com/article/4567890/'),
    ).toEqual({
      namespace: 'fc2.ppv',
      value: '4567890',
    });

    // 4 Studios (prefix, URL, and explicit hint)
    expect(normalizeAvKey('1pondo-031426_001')).toEqual({
      namespace: 'av.code',
      value: '1PONDO-031426_001',
    });
    expect(normalizeAvKey('031426_001', '1pondo')).toEqual({
      namespace: 'av.code',
      value: '1PONDO-031426_001',
    });
    expect(
      normalizeAvKey('https://www.1pondo.tv/movies/031426_001/'),
    ).toEqual({
      namespace: 'av.code',
      value: '1PONDO-031426_001',
    });

    expect(normalizeAvKey('10musume-031426_01')).toEqual({
      namespace: 'av.code',
      value: '10MUSUME-031426_01',
    });
    expect(normalizeAvKey('031426_01', '10musume')).toEqual({
      namespace: 'av.code',
      value: '10MUSUME-031426_01',
    });

    expect(normalizeAvKey('pacopacomama-031426_002')).toEqual({
      namespace: 'av.code',
      value: 'PACO-031426_002',
    });
    expect(normalizeAvKey('031426_002', 'pacopacomama')).toEqual({
      namespace: 'av.code',
      value: 'PACO-031426_002',
    });

    expect(normalizeAvKey('caribbeancom-031426-003')).toEqual({
      namespace: 'av.code',
      value: 'CARIB-031426-003',
    });
    expect(
      normalizeAvKey('https://www.caribbeancom.com/moviepages/031426-003/index.html'),
    ).toEqual({
      namespace: 'av.code',
      value: 'CARIB-031426-003',
    });

    // Strictly conservative rejections (never fabricate strong keys!)
    expect(normalizeAvKey('031426_001')).toBeNull(); // ambiguous without studio hint
    expect(normalizeAvKey('夏日海风特别篇')).toBeNull();
    expect(normalizeAvKey('Hello World 2026')).toBeNull();
    expect(normalizeAvKey('UTF-8')).toBeNull();
    expect(normalizeAvKey('ISO-8601')).toBeNull();
    expect(normalizeAvKey('SHA-256')).toBeNull();
    expect(normalizeAvKey('HTTP-404')).toBeNull();
    expect(normalizeAvKey('VOL-001')).toBeNull();
    expect(normalizeAvKey('2026-12-13')).toBeNull();
    expect(normalizeAvKey('https://javdb.com/v/AbCdE')).toBeNull();
    expect(normalizeAvKey('https://telegra.ph/SSIS-001-03-14')).toBeNull();
  });

  it('extracts direct keys, tags, and rating clues while strictly separating telegra.ph relay URLs', () => {
    expect(isRelayUrl('https://telegra.ph/Sample-Post-03-14')).toBe(true);
    expect(isRelayUrl('https://graph.org/Sample-Post-03-14')).toBe(true);
    expect(isRelayUrl('https://t.me/iv?url=https%3A%2F%2Fexample.org')).toBe(true);
    expect(isRelayUrl('https://e-hentai.org/g/2819201/a1b2c3d4e5/')).toBe(false);

    // Relay-only message: MUST NOT fabricate directKeys even if relay slug looks like a code!
    const relayOnly = extractMessageReferences(
      '今日搬运预览 #汉化 #全彩 ★4.85 详见 https://telegra.ph/SSIS-001-03-14#sec1',
      ['https://graph.org/preview-JM512345'],
    );
    expect(relayOnly.directKeys).toEqual([]);
    expect(relayOnly.hasUnresolvedRelay).toBe(true);
    expect(relayOnly.relayUrls).toEqual([
      'https://graph.org/preview-JM512345',
      'https://telegra.ph/SSIS-001-03-14#sec1',
    ]);
    expect(relayOnly.tags).toEqual(['汉化', '全彩']);
    expect(relayOnly.ratingClues).toEqual([
      { raw: '★4.85', score: 4.85, scale: 5 },
    ]);

    // Rich message with text codes, hidden URLs, relay link, tags, and rating clues
    const rich = extractMessageReferences(
      '推荐新作：SSIS-001 与 FC2-PPV-4567890，另有 JM512345\n标签：纯爱、单行本\n#汉化 #12\n评分：4.75/5（128人） 日期 12/13',
      [
        'https://exhentai.org/g/2819201/a1b2c3d4e5/',
        'https://telegra.ph/Notes-03-14',
      ],
    );
    expect(rich.directKeys).toEqual([
      { namespace: 'ehentai.gallery', value: '2819201' },
      { namespace: 'jm.album', value: '512345' },
      { namespace: 'fc2.ppv', value: '4567890' },
      { namespace: 'av.code', value: 'SSIS-001' },
    ]);
    // E-Hentai token is stripped even from provenance raw string
    const ehMatch = rich.directMatches.find(
      (m) => m.key.namespace === 'ehentai.gallery',
    );
    expect(ehMatch?.raw).toBe('https://exhentai.org/g/2819201/');
    expect(ehMatch?.raw).not.toContain('a1b2c3d4e5');

    expect(rich.relayUrls).toEqual(['https://telegra.ph/Notes-03-14']);
    expect(rich.hasUnresolvedRelay).toBe(true);
    expect(rich.tags).toEqual(['汉化', '纯爱', '单行本']);
    expect(rich.ratingClues).toEqual([
      { raw: '评分：4.75/5（128人）', score: 4.75, scale: 5, votes: 128 },
    ]);
  });
});

// -----------------------------------------------------------------------------
// 7. HTML helper (cheerio)
// -----------------------------------------------------------------------------

describe('HTML helpers (loadHtml, cleanText, resolveSafeUrl, hasAnySelector)', () => {
  it('parses HTML safely, cleans text, checks selectors, and resolves allowlisted URLs', () => {
    const $ = loadHtml(
      '<div class="board"><a class="item" href="/g/2819201/abc123/">  测试\u00a0标题\n\t作品 </a></div>',
    );
    expect(hasAnySelector($, ['.missing', '.board'])).toBe(true);
    expect(hasAnySelector($, ['.missing'])).toBe(false);
    expect(cleanText($('a.item').text())).toBe('测试 标题 作品');

    expect(
      resolveSafeUrl('/g/2819201/abc123/', 'https://e-hentai.org/toplist.php', [
        'e-hentai.org',
      ]),
    ).toBe('https://e-hentai.org/g/2819201/abc123/');

    // Blocks dangerous schemes and external hosts
    expect(
      resolveSafeUrl('javascript:alert(1)', 'https://e-hentai.org/', [
        'e-hentai.org',
      ]),
    ).toBeNull();
    expect(
      resolveSafeUrl('https://evil.example/x', 'https://e-hentai.org/', [
        'e-hentai.org',
      ]),
    ).toBeNull();
    expect(
      resolveSafeUrl('http://e-hentai.org/g/1/a', 'https://e-hentai.org/', [
        'e-hentai.org',
      ]),
    ).toBeNull();
  });
});
