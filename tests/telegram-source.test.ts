import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  AuthStatus,
  PageBatchInput,
  SourceContextBase,
  SourceRefreshContext,
} from '../packages/shared/src/index.js';
import { LocalCredentialStore } from '../packages/sources/src/shared/index.js';
import {
  Message,
  MtPeerNotFoundError,
  MtTimeoutError,
  MtcuteTelegramClientAdapter,
  NodeWasmCryptoProvider,
  PeersIndex,
  SIMD_AVAILABLE,
  TELEGRAM_SOURCE_DESCRIPTOR,
  TelegramSourceRuntime,
  TelegramUnsupportedPeerError,
  TransportError,
  assertBroadcastChannelEntity,
  classifyTelegramEntityKind,
  classifyTelegramError,
  parseTelegramChannelIdentifier,
  parseTelegramMessage,
  tl,
  type TelegramAuthorizedUser,
  type TelegramClientAdapter,
  type TelegramClientFactoryOptions,
  type TelegramRawPeerEntity,
  type TelegramResolvedChannel,
  type TelegramResolvedEntityKind,
  type TelegramSendCodeResult,
} from '../packages/sources/src/telegram/index.js';

const TEST_API_ID = 24681357;
const TEST_API_HASH = '0123456789abcdef0123456789abcdef';
const TEST_PHONE = '+8613800138000';
const TEST_CODE = '54321';
const TEST_2FA_PASS = 'cloud-2fa-secret-99';

const tempDirs: string[] = [];

function makePrivateTmpDir(prefix = 'shiome-tg-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(dir, 0o700);
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface RawMessageSpec {
  id: number;
  channelBareId?: number;
  dateSec?: number;
  editDateSec?: number;
  text: string;
  entities?: tl.TypeMessageEntity[];
  media?: tl.TypeMessageMedia;
  replyMarkup?: tl.TypeReplyMarkup;
  isService?: boolean;
}

function makeMtcuteMessage(spec: RawMessageSpec): Message {
  const channelId = spec.channelBareId ?? 1234567890;
  const peers = new PeersIndex();
  if (spec.isService) {
    const rawService = {
      _: 'messageService',
      id: spec.id,
      peerId: { _: 'peerChannel', channelId },
      date: spec.dateSec ?? 1_765_584_000,
      action: { _: 'messageActionChannelCreate', title: 'Demo Channel' },
    } as unknown as tl.RawMessageService;
    return new Message(rawService, peers);
  }

  const raw = {
    _: 'message',
    id: spec.id,
    peerId: { _: 'peerChannel', channelId },
    date: spec.dateSec ?? 1_765_584_000,
    ...(spec.editDateSec !== undefined ? { editDate: spec.editDateSec } : {}),
    message: spec.text,
    ...(spec.entities ? { entities: spec.entities } : {}),
    ...(spec.media ? { media: spec.media } : {}),
    ...(spec.replyMarkup ? { replyMarkup: spec.replyMarkup } : {}),
  } as unknown as tl.RawMessage;
  return new Message(raw, peers);
}

interface FakeChannelState {
  peerId: number;
  username: string | null;
  title: string;
  messages: Message[]; // sorted newest-first
  entityKind?: TelegramResolvedEntityKind;
  rawEntity?: TelegramRawPeerEntity;
}

interface FakeServerState {
  require2fa: boolean;
  passwordHint: string | null;
  expectedCode: string;
  expectedPassword: string;
  revokedAccounts: Set<string>;
  channels: Map<string | number, FakeChannelState>;
  historyHook?: (
    peerId: number,
    params: { limit: number; offsetId: number },
    signal?: AbortSignal,
  ) => Promise<Message[]> | Message[] | null;
}

class FakeTelegramClientAdapter implements TelegramClientAdapter {
  public readonly accountRef: string;
  public readonly connectionId: string;
  public readonly sessionDbPath: string;
  public destroyed = false;
  public historyCalls = 0;

  readonly #server: FakeServerState;
  #authorizedUser: TelegramAuthorizedUser | null = null;
  #pendingCodeHash: string | null = null;
  #awaiting2fa = false;

  public constructor(
    options: TelegramClientFactoryOptions,
    server: FakeServerState,
  ) {
    this.accountRef = options.accountRef;
    this.connectionId = `fake-tg:${crypto.randomBytes(4).toString('hex')}`;
    this.sessionDbPath = options.sessionDbPath;
    this.#server = server;
  }

  public async prepare(): Promise<void> {
    if (fs.existsSync(this.sessionDbPath)) {
      const parsed = JSON.parse(
        fs.readFileSync(this.sessionDbPath, 'utf8'),
      ) as { user?: TelegramAuthorizedUser | null };
      this.#authorizedUser = parsed.user ?? null;
    }
  }

  public async isAuthorized(
    signal?: AbortSignal,
  ): Promise<TelegramAuthorizedUser | null> {
    if (signal?.aborted) {
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    }
    if (this.#server.revokedAccounts.has(this.accountRef)) {
      return null;
    }
    return this.#authorizedUser;
  }

  public async sendCode(
    _phone: string,
    signal?: AbortSignal,
  ): Promise<TelegramSendCodeResult> {
    if (signal?.aborted) {
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    }
    this.#pendingCodeHash = `hash_${crypto.randomBytes(4).toString('hex')}`;
    return {
      kind: 'code_sent',
      phoneCodeHash: this.#pendingCodeHash,
      deliveryType: 'app',
      length: 5,
      timeout: 60,
    };
  }

  public async signIn(
    params: { phone: string; phoneCodeHash: string; phoneCode: string },
    signal?: AbortSignal,
  ): Promise<TelegramAuthorizedUser> {
    if (signal?.aborted) {
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    }
    if (params.phoneCodeHash !== this.#pendingCodeHash) {
      throw tl.RpcError.fromTl({
        _: 'mt_rpc_error',
        errorCode: 400,
        errorMessage: 'PHONE_CODE_EXPIRED',
      });
    }
    if (params.phoneCode !== this.#server.expectedCode) {
      throw tl.RpcError.fromTl({
        _: 'mt_rpc_error',
        errorCode: 400,
        errorMessage: 'PHONE_CODE_INVALID',
      });
    }
    if (this.#server.require2fa) {
      this.#awaiting2fa = true;
      throw tl.RpcError.fromTl({
        _: 'mt_rpc_error',
        errorCode: 401,
        errorMessage: 'SESSION_PASSWORD_NEEDED',
      });
    }
    this.#server.revokedAccounts.delete(this.accountRef);
    this.#authorizedUser = { userId: 777001, username: 'demo_reader' };
    return this.#authorizedUser;
  }

  public async getPasswordHint(): Promise<string | null> {
    return this.#server.passwordHint;
  }

  public async checkPassword(
    password: string,
    signal?: AbortSignal,
  ): Promise<TelegramAuthorizedUser> {
    if (signal?.aborted) {
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    }
    if (!this.#awaiting2fa) {
      throw tl.RpcError.fromTl({
        _: 'mt_rpc_error',
        errorCode: 401,
        errorMessage: 'AUTH_KEY_UNREGISTERED',
      });
    }
    if (password !== this.#server.expectedPassword) {
      throw tl.RpcError.fromTl({
        _: 'mt_rpc_error',
        errorCode: 400,
        errorMessage: 'PASSWORD_HASH_INVALID',
      });
    }
    this.#awaiting2fa = false;
    this.#server.revokedAccounts.delete(this.accountRef);
    this.#authorizedUser = { userId: 777001, username: 'demo_reader' };
    return this.#authorizedUser;
  }

  public async clearAuth(): Promise<void> {
    this.#authorizedUser = null;
    this.#pendingCodeHash = null;
    this.#awaiting2fa = false;
  }

  public async resolveChannel(
    channel: string | number,
    signal?: AbortSignal,
  ): Promise<TelegramResolvedChannel> {
    if (signal?.aborted) {
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    }
    if (this.#server.revokedAccounts.has(this.accountRef)) {
      throw tl.RpcError.fromTl({
        _: 'mt_rpc_error',
        errorCode: 401,
        errorMessage: 'SESSION_REVOKED',
      });
    }
    const found = this.#server.channels.get(channel);
    if (!found) {
      throw new MtPeerNotFoundError(`Channel ${channel} not found`);
    }
    return {
      peerId: found.peerId,
      markedId: String(found.peerId),
      title: found.title,
      username: found.username,
      inputPeer: { peerId: found.peerId },
      entityKind: found.entityKind ?? 'broadcast_channel',
      ...(found.rawEntity ? { rawEntity: found.rawEntity } : {}),
    };
  }

  public async getHistoryPage(
    inputPeer: unknown,
    params: { limit: number; offsetId: number },
    signal?: AbortSignal,
  ): Promise<Message[]> {
    if (signal?.aborted) {
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    }
    this.historyCalls += 1;

    if (this.#server.revokedAccounts.has(this.accountRef)) {
      throw tl.RpcError.fromTl({
        _: 'mt_rpc_error',
        errorCode: 401,
        errorMessage: 'SESSION_REVOKED',
      });
    }

    const peerId = (inputPeer as { peerId: number }).peerId;
    if (this.#server.historyHook) {
      const hooked = await this.#server.historyHook(peerId, params, signal);
      if (hooked !== null) {
        return hooked;
      }
    }

    const channel = Array.from(this.#server.channels.values()).find(
      (c) => c.peerId === peerId,
    );
    if (!channel) {
      return [];
    }

    const filtered =
      params.offsetId > 0
        ? channel.messages.filter((m) => m.id < params.offsetId)
        : channel.messages;
    return filtered.slice(0, params.limit);
  }

  public async saveSession(): Promise<void> {
    fs.mkdirSync(path.dirname(this.sessionDbPath), {
      recursive: true,
      mode: 0o700,
    });
    fs.writeFileSync(
      this.sessionDbPath,
      JSON.stringify({ user: this.#authorizedUser }),
      { encoding: 'utf8', mode: 0o600 },
    );
    fs.chmodSync(this.sessionDbPath, 0o600);
  }

  public async destroy(): Promise<void> {
    this.destroyed = true;
  }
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

function makeRefreshContext(
  stateDir: string,
  signal: AbortSignal = new AbortController().signal,
): {
  ctx: SourceRefreshContext;
  pages: PageBatchInput[];
  statuses: Array<{ accountRef: string; status: AuthStatus; reason?: string }>;
} {
  const pages: PageBatchInput[] = [];
  const { ctx: base, statuses } = makeBaseContext(stateDir);
  return {
    pages,
    statuses,
    ctx: {
      ...base,
      signal,
      async emitPage(batch) {
        pages.push(batch);
      },
    },
  };
}

describe('Telegram descriptor & channel validation', () => {
  it('exposes expected static descriptor metadata and rejects arbitrary URLs', () => {
    expect(TELEGRAM_SOURCE_DESCRIPTOR.id).toBe('telegram');
    expect(TELEGRAM_SOURCE_DESCRIPTOR.category).toBe('channel');
    expect(TELEGRAM_SOURCE_DESCRIPTOR.is_fictional).toBe(false);
    expect(TELEGRAM_SOURCE_DESCRIPTOR.access).toBe('account');
    expect(TELEGRAM_SOURCE_DESCRIPTOR.processModel).toBe('dedicated');
    expect(TELEGRAM_SOURCE_DESCRIPTOR.auth_hint).toContain('my.telegram.org');
    expect(TELEGRAM_SOURCE_DESCRIPTOR.queries[0]?.description).toContain('仅支持广播频道');
    expect(TELEGRAM_SOURCE_DESCRIPTOR.queries[0]?.description).toContain('超级讨论群');

    expect(parseTelegramChannelIdentifier('@Demo_Chan')).toEqual({
      ok: true,
      peer: 'demo_chan',
      canonical: '@demo_chan',
    });
    expect(parseTelegramChannelIdentifier('demo_chan')).toEqual({
      ok: true,
      peer: 'demo_chan',
      canonical: '@demo_chan',
    });
    expect(parseTelegramChannelIdentifier('-1001234567890')).toEqual({
      ok: true,
      peer: -1001234567890,
      canonical: '-1001234567890',
    });

    expect(parseTelegramChannelIdentifier('https://t.me/demo').ok).toBe(false);
    expect(parseTelegramChannelIdentifier('http://127.0.0.1/x').ok).toBe(false);
    expect(parseTelegramChannelIdentifier('../escape').ok).toBe(false);
    expect(parseTelegramChannelIdentifier('12345').ok).toBe(false);
    expect(parseTelegramChannelIdentifier('').ok).toBe(false);
  });
});

describe('Option B real mtcute stack (node:sqlite + @mtcute/wasm + tl.RpcError)', () => {
  it('persists session across restart with 0600 permissions and passes WASM AES-IGE round-trip', async () => {
    const tmpDir = makePrivateTmpDir();
    const sessionDbPath = path.join(tmpDir, 'sessions', 'telegram', 'acct1', 'session.db');

    const adapter1 = new MtcuteTelegramClientAdapter({
      accountRef: 'acct1',
      apiId: TEST_API_ID,
      apiHash: TEST_API_HASH,
      sessionDbPath,
      stateDir: tmpDir,
    });
    await adapter1.prepare();

    // Verify 0700 dir and 0600 file permissions
    const dirMode = fs.statSync(path.dirname(sessionDbPath)).mode & 0o777;
    const fileMode = fs.statSync(sessionDbPath).mode & 0o777;
    expect(dirMode).toBe(0o700);
    expect(fileMode).toBe(0o600);

    // Verify WASM AES-IGE encryption/decryption round-trip
    const cryptoProvider = new NodeWasmCryptoProvider();
    await cryptoProvider.initialize();
    const key = crypto.randomBytes(32);
    const iv = crypto.randomBytes(32);
    const plaintext = crypto.randomBytes(64);
    const ige = cryptoProvider.createAesIge(key, iv);
    expect(Buffer.from(ige.decrypt(ige.encrypt(plaintext)))).toEqual(plaintext);
    expect(typeof SIMD_AVAILABLE).toBe('boolean');

    // Write to all 4 mtcute SQLite repositories
    const fakeAuthKey = new Uint8Array(256).fill(0xab);
    adapter1.storage.authKeys.set(2, fakeAuthKey);
    adapter1.storage.kv.set('custom_k', new Uint8Array([7, 8, 9]));
    adapter1.storage.peers.store({
      id: -1001234567890,
      accessHash: '9876543210123456',
      isMin: false,
      usernames: ['demo_channel', 'demo_alias'],
      updated: Math.floor(Date.now() / 1000),
      phone: undefined,
      complete: new Uint8Array([1, 2, 3]),
    });
    adapter1.storage.refMessages.store(55, -1001234567890, 99);
    await adapter1.saveSession();
    await adapter1.destroy();

    // Reopen fresh adapter on the same SQLite DB (simulating process restart)
    const adapter2 = new MtcuteTelegramClientAdapter({
      accountRef: 'acct1',
      apiId: TEST_API_ID,
      apiHash: TEST_API_HASH,
      sessionDbPath,
      stateDir: tmpDir,
    });
    await adapter2.prepare();

    expect(Buffer.from(adapter2.storage.authKeys.get(2)!)).toEqual(
      Buffer.from(fakeAuthKey),
    );
    expect(Array.from(adapter2.storage.kv.get('custom_k')!)).toEqual([7, 8, 9]);
    expect(adapter2.storage.peers.getById(-1001234567890)?.accessHash).toBe(
      '9876543210123456',
    );
    expect(adapter2.storage.peers.getByUsername('demo_alias')?.id).toBe(
      -1001234567890,
    );
    expect(adapter2.storage.refMessages.getByPeer(55)).toEqual([
      -1001234567890,
      99,
    ]);

    const exported = await adapter2.client.exportSession();
    expect(exported.length).toBeGreaterThan(50);

    await adapter2.destroy();
  });

  it('classifies mtcute tl.RpcError and transport errors accurately and redacts secrets', () => {
    const flood = classifyTelegramError(
      tl.RpcError.fromTl({
        _: 'mt_rpc_error',
        errorCode: 420,
        errorMessage: 'FLOOD_WAIT_73',
      }),
    );
    expect(flood.result).toMatchObject({
      type: 'error',
      code: 'limited',
      scope: 'account',
      retry_after_s: 73,
    });
    expect(flood.invalidateSession).toBe(false);

    const slowmode = classifyTelegramError(
      tl.RpcError.fromTl({
        _: 'mt_rpc_error',
        errorCode: 420,
        errorMessage: 'SLOWMODE_WAIT_15',
      }),
    );
    expect(slowmode.result).toMatchObject({
      code: 'limited',
      scope: 'query',
      retry_after_s: 15,
    });

    for (const code of ['AUTH_KEY_UNREGISTERED', 'SESSION_REVOKED']) {
      const res = classifyTelegramError(
        tl.RpcError.fromTl({
          _: 'mt_rpc_error',
          errorCode: 401,
          errorMessage: code,
        }),
      );
      expect(res.result).toMatchObject({
        code: 'auth_required',
        scope: 'account',
      });
      expect(res.invalidateSession).toBe(true);
    }

    const notFound = classifyTelegramError(
      new MtPeerNotFoundError('missing peer'),
    );
    expect(notFound.result).toMatchObject({
      code: 'invalid_query',
      scope: 'query',
    });

    const privChan = classifyTelegramError(
      tl.RpcError.fromTl({
        _: 'mt_rpc_error',
        errorCode: 400,
        errorMessage: 'CHANNEL_PRIVATE',
      }),
    );
    expect(privChan.result).toMatchObject({
      code: 'limited',
      scope: 'query',
    });
    expect(privChan.invalidateSession).toBe(false);

    const timeout = classifyTelegramError(new MtTimeoutError(5000));
    expect(timeout.result).toMatchObject({
      code: 'unreachable',
      scope: 'account',
    });
    expect(timeout.invalidateSession).toBe(false);

    const transport = classifyTelegramError(new TransportError(404));
    expect(transport.result).toMatchObject({
      code: 'unreachable',
      scope: 'account',
    });

    const leaked = classifyTelegramError(
      new Error(`boom api_hash=${TEST_API_HASH}`),
      [TEST_API_HASH],
    );
    expect(leaked.result.message).not.toContain(TEST_API_HASH);
  });
});

describe('TelegramSourceRuntime full offline lifecycle', () => {
  it('returns explainable auth_required when unconfigured without creating a client', async () => {
    const stateDir = makePrivateTmpDir();
    let factoryCalls = 0;
    const runtime = new TelegramSourceRuntime({
      clientFactory: () => {
        factoryCalls += 1;
        throw new Error('should not instantiate client');
      },
    });

    const { ctx, pages, statuses } = makeRefreshContext(stateDir);
    const result = await runtime.refresh(
      {
        mode: 'baseline',
        kind: 'channel',
        account_ref: 'acct-unconfigured',
        params: { channel: '@demo_chan' },
        checkpoint: null,
      },
      ctx,
    );

    expect(factoryCalls).toBe(0);
    expect(pages).toHaveLength(0);
    expect(result).toMatchObject({
      type: 'error',
      code: 'auth_required',
      scope: 'account',
    });
    expect(statuses[0]).toMatchObject({
      accountRef: 'acct-unconfigured',
      status: 'auth_required',
    });
    await runtime.shutdown();
  });

  it('completes multi-step auth with 2FA, stores 0600 credentials, supports restart & re-auth, and never echoes secrets', async () => {
    const stateDir = makePrivateTmpDir();
    const server: FakeServerState = {
      require2fa: true,
      passwordHint: 'fictional-hint',
      expectedCode: TEST_CODE,
      expectedPassword: TEST_2FA_PASS,
      revokedAccounts: new Set(),
      channels: new Map([
        [
          'demo_chan',
          {
            peerId: -1001234567890,
            username: 'demo_chan',
            title: 'Demo Channel',
            messages: [
              makeMtcuteMessage({
                id: 10,
                text: '纯文字发布 #汉化 评分 4.8/5',
              }),
            ],
          },
        ],
      ]),
    };

    const createdAdapters: FakeTelegramClientAdapter[] = [];
    const clientFactory = (opts: TelegramClientFactoryOptions) => {
      const adapter = new FakeTelegramClientAdapter(opts, server);
      createdAdapters.push(adapter);
      return adapter;
    };

    const runtime1 = new TelegramSourceRuntime({ clientFactory });
    const { ctx: authCtx, statuses } = makeBaseContext(stateDir);

    // Step 1: authStart -> api_id
    const s1 = await runtime1.authStart(
      { session_id: 'sess-1', account_ref: 'main-acct' },
      authCtx,
    );
    expect(s1.status).toBe('pending_input');
    expect(s1.step_id).toBe('api_id');

    // Step 2: submit api_id -> api_hash (masked password field)
    const s2 = await runtime1.authSubmit(
      { session_id: 'sess-1', account_ref: 'main-acct', input: String(TEST_API_ID) },
      authCtx,
    );
    expect(s2.status).toBe('pending_input');
    expect(s2.step_id).toBe('api_hash');
    expect(s2.input_type).toBe('password');

    // Step 3: submit api_hash -> phone (persisted at 0600, never echoed)
    const s3 = await runtime1.authSubmit(
      { session_id: 'sess-1', account_ref: 'main-acct', input: TEST_API_HASH },
      authCtx,
    );
    expect(s3.status).toBe('pending_input');
    expect(s3.step_id).toBe('phone');
    expect(JSON.stringify(s3)).not.toContain(TEST_API_HASH);

    const credStore = new LocalCredentialStore(stateDir);
    const credPath = credStore.getCredentialPath('telegram', 'main-acct');
    expect(fs.statSync(credPath).mode & 0o777).toBe(0o600);

    // Step 4: submit phone -> code
    const s4 = await runtime1.authSubmit(
      { session_id: 'sess-1', account_ref: 'main-acct', input: TEST_PHONE },
      authCtx,
    );
    expect(s4.status).toBe('pending_input');
    expect(s4.step_id).toBe('code');

    // Wrong code -> retries without echoing secret
    const s4Bad = await runtime1.authSubmit(
      { session_id: 'sess-1', account_ref: 'main-acct', input: '99999' },
      authCtx,
    );
    expect(s4Bad.status).toBe('pending_input');
    expect(s4Bad.step_id).toBe('code');
    expect(s4Bad.error).toBeTruthy();
    expect(JSON.stringify(s4Bad)).not.toContain('99999');

    // Step 5: valid code -> triggers 2FA password step
    const s5 = await runtime1.authSubmit(
      { session_id: 'sess-1', account_ref: 'main-acct', input: TEST_CODE },
      authCtx,
    );
    expect(s5.status).toBe('confirmation_required');
    expect(s5.step_id).toBe('2fa_password');
    expect(s5.input_type).toBe('password');
    expect(s5.hint).toContain('fictional-hint');

    // Wrong 2FA password -> retries without echoing password
    const s5Bad = await runtime1.authSubmit(
      { session_id: 'sess-1', account_ref: 'main-acct', input: 'wrong-pass-xyz' },
      authCtx,
    );
    expect(s5Bad.status).toBe('confirmation_required');
    expect(s5Bad.step_id).toBe('2fa_password');
    expect(JSON.stringify(s5Bad)).not.toContain('wrong-pass-xyz');

    // Step 6: valid 2FA password -> ready
    const s6 = await runtime1.authSubmit(
      { session_id: 'sess-1', account_ref: 'main-acct', input: TEST_2FA_PASS },
      authCtx,
    );
    expect(s6.status).toBe('ready');
    expect(JSON.stringify(s6)).not.toContain(TEST_2FA_PASS);
    expect(statuses.some((st) => st.status === 'ready')).toBe(true);

    await runtime1.shutdown();
    expect(createdAdapters[0]?.destroyed).toBe(true);

    // Simulate process restart: brand-new runtime refreshes immediately using persisted session!
    const runtime2 = new TelegramSourceRuntime({ clientFactory });
    const { ctx: rCtx, pages } = makeRefreshContext(stateDir);
    const resAfterRestart = await runtime2.refresh(
      {
        mode: 'baseline',
        kind: 'channel',
        account_ref: 'main-acct',
        params: { channel: '@demo_chan', max_pages: 2 },
        checkpoint: null,
      },
      rCtx,
    );
    expect(resAfterRestart).toEqual({
      type: 'done',
      coverage: 'end',
      checkpoint: { after_id: '10' },
    });
    expect(pages[0]?.items).toHaveLength(1);

    // Simulate SESSION_REVOKED -> refresh reports auth_required -> re-auth skips api_id/api_hash
    server.revokedAccounts.add('main-acct');
    const { ctx: revokedCtx, statuses: revokedStatuses } =
      makeRefreshContext(stateDir);
    const revokedRes = await runtime2.refresh(
      {
        mode: 'incremental',
        kind: 'channel',
        account_ref: 'main-acct',
        params: { channel: '@demo_chan' },
        checkpoint: { after_id: '10' },
      },
      revokedCtx,
    );
    expect(revokedRes).toMatchObject({
      type: 'error',
      code: 'auth_required',
      scope: 'account',
    });
    expect(revokedStatuses[0]?.status).toBe('auth_required');

    // Re-auth starts directly at 'phone' (reusing saved api_id/api_hash)
    server.require2fa = false;
    const reStart = await runtime2.authStart(
      { session_id: 'sess-reauth', account_ref: 'main-acct' },
      authCtx,
    );
    expect(reStart.step_id).toBe('phone');
    const rePhone = await runtime2.authSubmit(
      { session_id: 'sess-reauth', account_ref: 'main-acct', input: TEST_PHONE },
      authCtx,
    );
    expect(rePhone.step_id).toBe('code');
    const reDone = await runtime2.authSubmit(
      { session_id: 'sess-reauth', account_ref: 'main-acct', input: TEST_CODE },
      authCtx,
    );
    expect(reDone.status).toBe('ready');

    await runtime2.shutdown();
  });

  it('extracts pure text, hidden links, tags, rating clues, direct ExHentai keys, and strictly separates telegra.ph relay URLs', () => {
    // 1. Pure text message with hidden ExHentai link, hashtag, rating clue, and webpage preview
    const text1 = '佳作推荐 #汉化 #纯爱 评分 4.85/5 (120人)\n点此直达画廊';
    const anchor = '点此直达画廊';
    const msgDirect = makeMtcuteMessage({
      id: 201,
      text: text1,
      entities: [
        { _: 'messageEntityHashtag', offset: text1.indexOf('#汉化'), length: 3 },
        {
          _: 'messageEntityTextUrl',
          offset: text1.indexOf(anchor),
          length: anchor.length,
          url: 'https://exhentai.org/g/2987654/deadbeef00/',
        },
      ],
    });
    const parsedDirect = parseTelegramMessage(msgDirect, {
      markedChannelId: '-1001234567890',
      channelUsername: 'demo_chan',
      includeTextOnly: true,
    });
    expect(parsedDirect).not.toBeNull();
    expect(parsedDirect!.id).toBe('-1001234567890:201');
    expect(parsedDirect!.refs).toHaveLength(1);
    expect(parsedDirect!.refs[0]!.id).toBe('main');
    expect(parsedDirect!.refs[0]!.key).toEqual({
      namespace: 'ehentai.gallery',
      value: '2987654',
    });
    expect(parsedDirect!.refs[0]!.metadata).toMatchObject({
      match_kind: 'direct',
      has_direct_key: true,
      has_relay_links: false,
      has_media: false,
      hidden_link_count: 1,
    });
    expect(parsedDirect!.refs[0]!.metadata?.tags).toEqual(
      expect.arrayContaining(['汉化', '纯爱']),
    );
    expect(parsedDirect!.refs[0]!.metadata?.rating_clues).toEqual([
      { raw: '评分 4.85/5 (120人)', score: 4.85, scale: 5, votes: 120 },
    ]);
    // Token must never leak
    expect(JSON.stringify(parsedDirect)).not.toContain('deadbeef00');

    // 2. Telegraph relay-only message MUST NOT produce a direct gallery WorkKey
    const textRelay = '合集预览 #短篇 ★4.6\nhttps://telegra.ph/Demo-Gallery-2987654';
    const msgRelay = makeMtcuteMessage({
      id: 202,
      text: textRelay,
      entities: [
        {
          _: 'messageEntityUrl',
          offset: textRelay.indexOf('https://'),
          length: 'https://telegra.ph/Demo-Gallery-2987654'.length,
        },
      ],
    });
    const parsedRelay = parseTelegramMessage(msgRelay, {
      markedChannelId: '-1001234567890',
      includeTextOnly: true,
    });
    expect(parsedRelay).not.toBeNull();
    expect(parsedRelay!.refs).toHaveLength(1);
    expect(parsedRelay!.refs[0]!.id).toBe('main');
    expect(parsedRelay!.refs[0]!.key).toBeUndefined();
    expect(parsedRelay!.refs[0]!.metadata).toMatchObject({
      match_kind: 'relay_only',
      has_direct_key: false,
      has_relay_links: true,
      relay_urls: ['https://telegra.ph/Demo-Gallery-2987654'],
    });

    // 3. Multi-link post (inline URL button + webPagePending) yields stable per-key ref IDs
    const msgMulti = makeMtcuteMessage({
      id: 203,
      text: '双站同步推荐',
      media: {
        _: 'messageMediaWebPage',
        webpage: {
          _: 'webPagePending',
          id: { low: 1, high: 0, unsigned: false },
          date: 1_765_584_000,
          url: 'https://e-hentai.org/g/111222/aabbccddee/',
        },
      } as unknown as tl.TypeMessageMedia,
      replyMarkup: {
        _: 'replyInlineMarkup',
        rows: [
          {
            _: 'keyboardButtonRow',
            buttons: [
              {
                _: 'keyboardButtonUrl',
                text: '打开 JM',
                url: 'https://18comic.vip/album/543210/',
              },
            ],
          },
        ],
      } as unknown as tl.TypeReplyMarkup,
    });
    const parsedMulti = parseTelegramMessage(msgMulti, {
      markedChannelId: '-1001234567890',
      includeTextOnly: true,
    });
    expect(parsedMulti!.refs.map((r) => r.id)).toEqual([
      'ehentai.gallery:111222',
      'jm.album:543210',
    ]);
  });

  it('captures edits on page 1 backfill preserving ref.id = "main", shares account across channels, survives single-refresh abort, and handles FloodWait + gap guard', async () => {
    const stateDir = makePrivateTmpDir();
    const msg105Initial = makeMtcuteMessage({
      id: 105,
      text: '先行预告 https://telegra.ph/Preview-105',
    });
    const msg104 = makeMtcuteMessage({ id: 104, text: '历史条目 104' });

    const server: FakeServerState = {
      require2fa: false,
      passwordHint: null,
      expectedCode: TEST_CODE,
      expectedPassword: TEST_2FA_PASS,
      revokedAccounts: new Set(),
      channels: new Map([
        [
          'chan_a',
          {
            peerId: -1001111111,
            username: 'chan_a',
            title: 'Chan A',
            messages: [msg105Initial, msg104],
          },
        ],
        [
          'chan_b',
          {
            peerId: -1002222222,
            username: 'chan_b',
            title: 'Chan B',
            messages: [
              makeMtcuteMessage({
                id: 50,
                channelBareId: 2222222,
                text: '频道 B 推荐 SSIS-001',
              }),
            ],
          },
        ],
        [
          'chan_empty',
          {
            peerId: -1003333333,
            username: 'chan_empty',
            title: 'Empty Chan',
            messages: [],
          },
        ],
      ]),
    };

    const adapters: FakeTelegramClientAdapter[] = [];
    const runtime = new TelegramSourceRuntime({
      clientFactory: (opts) => {
        const a = new FakeTelegramClientAdapter(opts, server);
        adapters.push(a);
        return a;
      },
    });

    // Authorize account once
    const { ctx: baseCtx } = makeBaseContext(stateDir);
    await runtime.authStart({ session_id: 's', account_ref: 'shared-acct' }, baseCtx);
    await runtime.authSubmit({ session_id: 's', account_ref: 'shared-acct', input: String(TEST_API_ID) }, baseCtx);
    await runtime.authSubmit({ session_id: 's', account_ref: 'shared-acct', input: TEST_API_HASH }, baseCtx);
    await runtime.authSubmit({ session_id: 's', account_ref: 'shared-acct', input: TEST_PHONE }, baseCtx);
    const doneAuth = await runtime.authSubmit({ session_id: 's', account_ref: 'shared-acct', input: TEST_CODE }, baseCtx);
    expect(doneAuth.status).toBe('ready');
    expect(adapters).toHaveLength(1);

    // Baseline on chan_a
    const r1 = makeRefreshContext(stateDir);
    const res1 = await runtime.refresh(
      {
        mode: 'baseline',
        kind: 'channel',
        account_ref: 'shared-acct',
        params: { channel: '@chan_a', max_pages: 3, page_size: 10 },
        checkpoint: null,
      },
      r1.ctx,
    );
    expect(res1).toEqual({
      type: 'done',
      coverage: 'end',
      checkpoint: { after_id: '105' },
    });
    expect(r1.pages[0]?.items[0]?.refs[0]?.id).toBe('main');
    expect(r1.pages[0]?.items[0]?.refs[0]?.key).toBeUndefined();

    // Edit message #105 to add hidden ExHentai gallery link -> incremental refresh re-reads page 1!
    const editText = '先行预告（已补直链）查看画廊';
    const chanA = server.channels.get('chan_a')!;
    chanA.messages[0] = makeMtcuteMessage({
      id: 105,
      editDateSec: 1_765_590_000,
      text: editText,
      entities: [
        {
          _: 'messageEntityTextUrl',
          offset: editText.indexOf('查看画廊'),
          length: 4,
          url: 'https://e-hentai.org/g/888999/1122334455/',
        },
      ],
    });

    const rEdit = makeRefreshContext(stateDir);
    const resEdit = await runtime.refresh(
      {
        mode: 'incremental',
        kind: 'channel',
        account_ref: 'shared-acct',
        params: { channel: '@chan_a', max_pages: 3, page_size: 10 },
        checkpoint: { after_id: '105' },
      },
      rEdit.ctx,
    );
    expect(resEdit).toEqual({
      type: 'done',
      coverage: 'checkpoint',
      checkpoint: { after_id: '105' },
    });
    const editedRef = rEdit.pages[0]?.items[0]?.refs[0];
    expect(editedRef?.id).toBe('main');
    expect(editedRef?.key).toEqual({
      namespace: 'ehentai.gallery',
      value: '888999',
    });
    expect(editedRef?.metadata?.edited).toBe(true);

    // Multi-channel shared account: refresh chan_b reuses exact same adapter instance
    const rB = makeRefreshContext(stateDir);
    const resB = await runtime.refresh(
      {
        mode: 'baseline',
        kind: 'channel',
        account_ref: 'shared-acct',
        params: { channel: '@chan_b', max_pages: 2, page_size: 10 },
        checkpoint: null,
      },
      rB.ctx,
    );
    expect(resB.type).toBe('done');
    expect(adapters).toHaveLength(1);
    expect(runtime.getManagedAccount('shared-acct')?.reuseCount).toBeGreaterThanOrEqual(2);

    // Abort a single refresh mid-flight -> MUST NOT destroy or close the shared account connection!
    const abortCtrl = new AbortController();
    server.historyHook = async (_peerId, _params, signal) => {
      abortCtrl.abort('cancelled by user');
      if (signal?.aborted) {
        const err = new Error('cancelled by user');
        err.name = 'AbortError';
        throw err;
      }
      return [];
    };
    const rAbort = makeRefreshContext(stateDir, abortCtrl.signal);
    await expect(
      runtime.refresh(
        {
          mode: 'incremental',
          kind: 'channel',
          account_ref: 'shared-acct',
          params: { channel: '@chan_a' },
          checkpoint: { after_id: '105' },
        },
        rAbort.ctx,
      ),
    ).rejects.toThrow();

    expect(adapters[0]?.destroyed).toBe(false);
    expect(runtime.getManagedAccount('shared-acct')?.activeRefreshes).toBe(0);

    // Subsequent refresh on chan_b still works on the same connection
    server.historyHook = undefined;
    const rB2 = makeRefreshContext(stateDir);
    const resB2 = await runtime.refresh(
      {
        mode: 'incremental',
        kind: 'channel',
        account_ref: 'shared-acct',
        params: { channel: '@chan_b' },
        checkpoint: { after_id: '50' },
      },
      rB2.ctx,
    );
    expect(resB2.type).toBe('done');
    expect(adapters).toHaveLength(1);

    // FloodWait on page 2 -> page 1 emitted, returns account-scoped limited + retry_after_s
    server.historyHook = (_peerId, params) => {
      if (params.offsetId > 0) {
        throw tl.RpcError.fromTl({
          _: 'mt_rpc_error',
          errorCode: 420,
          errorMessage: 'FLOOD_WAIT_90',
        });
      }
      return null;
    };
    const rFlood = makeRefreshContext(stateDir);
    const resFlood = await runtime.refresh(
      {
        mode: 'baseline',
        kind: 'channel',
        account_ref: 'shared-acct',
        params: { channel: '@chan_a', max_pages: 3, page_size: 10 },
        checkpoint: null,
      },
      rFlood.ctx,
    );
    expect(rFlood.pages).toHaveLength(1);
    expect(resFlood).toMatchObject({
      type: 'error',
      code: 'limited',
      scope: 'account',
      retry_after_s: 90,
    });

    // Incremental pagination gap guard: exhausting max_pages before reaching oldAfterId MUST error (never 'window')
    server.historyHook = undefined;
    chanA.messages = Array.from({ length: 15 }, (_, idx) =>
      makeMtcuteMessage({ id: 200 - idx, text: `帖子 ${200 - idx}` }),
    );
    const rGap = makeRefreshContext(stateDir);
    const resGap = await runtime.refresh(
      {
        mode: 'incremental',
        kind: 'channel',
        account_ref: 'shared-acct',
        params: { channel: '@chan_a', max_pages: 1, page_size: 10 },
        checkpoint: { after_id: '105' },
      },
      rGap.ctx,
    );
    expect(rGap.pages).toHaveLength(1);
    expect(resGap).toMatchObject({
      type: 'error',
      code: 'limited',
      scope: 'query',
    });

    // Empty channel preserves existing checkpoint
    const rEmpty = makeRefreshContext(stateDir);
    const resEmpty = await runtime.refresh(
      {
        mode: 'incremental',
        kind: 'channel',
        account_ref: 'shared-acct',
        params: { channel: '@chan_empty' },
        checkpoint: { after_id: '42' },
      },
      rEmpty.ctx,
    );
    expect(rEmpty.pages).toEqual([{ number: 1, scanned: 0, items: [] }]);
    expect(resEmpty).toEqual({
      type: 'done',
      coverage: 'end',
      checkpoint: { after_id: '42' },
    });

    await runtime.shutdown();
    expect(adapters[0]?.destroyed).toBe(true);
  });

  it('handles authCancel, expired auth TTL, reset credentials, keyword filter, and stalled cursor detection', async () => {
    const stateDir = makePrivateTmpDir();
    const server: FakeServerState = {
      require2fa: false,
      passwordHint: null,
      expectedCode: TEST_CODE,
      expectedPassword: TEST_2FA_PASS,
      revokedAccounts: new Set(),
      channels: new Map([
        [
          'chan_filter',
          {
            peerId: -1004444444,
            username: 'chan_filter',
            title: 'Filter Chan',
            messages: [
              makeMtcuteMessage({ id: 30, text: '普通日常帖' }),
              makeMtcuteMessage({ id: 29, text: '精选推荐 #汉化 评分 4.9/5' }),
            ],
          },
        ],
      ]),
    };

    const adapters: FakeTelegramClientAdapter[] = [];
    const runtime = new TelegramSourceRuntime({
      authTtlMs: 25,
      clientFactory: (opts) => {
        const a = new FakeTelegramClientAdapter(opts, server);
        adapters.push(a);
        return a;
      },
    });
    const { ctx: baseCtx } = makeBaseContext(stateDir);

    // 1. authCancel destroys temporary uncommitted adapter cleanly
    await runtime.authStart({ session_id: 'cancel-sess', account_ref: 'acct-cancel' }, baseCtx);
    await runtime.authSubmit({ session_id: 'cancel-sess', account_ref: 'acct-cancel', input: String(TEST_API_ID) }, baseCtx);
    await runtime.authSubmit({ session_id: 'cancel-sess', account_ref: 'acct-cancel', input: TEST_API_HASH }, baseCtx);
    await runtime.authSubmit({ session_id: 'cancel-sess', account_ref: 'acct-cancel', input: TEST_PHONE }, baseCtx);
    const cancelled = await runtime.authCancel(
      { session_id: 'cancel-sess', account_ref: 'acct-cancel' },
      baseCtx,
    );
    expect(cancelled.status).toBe('cancelled');
    expect(adapters[0]?.destroyed).toBe(true);

    // 2. Expired TTL returns expired & 'reset' on phone step returns to api_id
    await runtime.authStart({ session_id: 'exp-sess', account_ref: 'acct-cancel' }, baseCtx);
    await new Promise((r) => setTimeout(r, 40));
    const expired = await runtime.authSubmit(
      { session_id: 'exp-sess', account_ref: 'acct-cancel', input: TEST_PHONE },
      baseCtx,
    );
    expect(expired.status).toBe('expired');

    const longRuntime = new TelegramSourceRuntime({
      clientFactory: (opts) => new FakeTelegramClientAdapter(opts, server),
    });
    const reStart = await longRuntime.authStart(
      { session_id: 'reset-sess', account_ref: 'acct-cancel' },
      baseCtx,
    );
    expect(reStart.step_id).toBe('phone');
    const resetStep = await longRuntime.authSubmit(
      { session_id: 'reset-sess', account_ref: 'acct-cancel', input: 'reset' },
      baseCtx,
    );
    expect(resetStep.step_id).toBe('api_id');
    await longRuntime.authSubmit({ session_id: 'reset-sess', account_ref: 'acct-cancel', input: String(TEST_API_ID) }, baseCtx);
    await longRuntime.authSubmit({ session_id: 'reset-sess', account_ref: 'acct-cancel', input: TEST_API_HASH }, baseCtx);
    await longRuntime.authSubmit({ session_id: 'reset-sess', account_ref: 'acct-cancel', input: TEST_PHONE }, baseCtx);
    const okStep = await longRuntime.authSubmit({ session_id: 'reset-sess', account_ref: 'acct-cancel', input: TEST_CODE }, baseCtx);
    expect(okStep.status).toBe('ready');

    // 3. Keyword filter keeps only matched items while advancing checkpoint using max scanned msg ID (30)
    const rKw = makeRefreshContext(stateDir);
    const resKw = await longRuntime.refresh(
      {
        mode: 'baseline',
        kind: 'channel',
        account_ref: 'acct-cancel',
        params: { channel: '@chan_filter', keyword: '汉化', max_pages: 2, page_size: 10 },
        checkpoint: null,
      },
      rKw.ctx,
    );
    expect(resKw).toEqual({
      type: 'done',
      coverage: 'end',
      checkpoint: { after_id: '30' },
    });
    expect(rKw.pages[0]?.scanned).toBe(2);
    expect(rKw.pages[0]?.items).toHaveLength(1);
    expect(rKw.pages[0]?.items[0]?.id).toBe('-1004444444:29');

    // 4. Stalled cursor (page 2 repeats page 1 min ID) -> parse_failed
    server.historyHook = () => [makeMtcuteMessage({ id: 29, text: '重复游标页' })];
    const rStall = makeRefreshContext(stateDir);
    const resStall = await longRuntime.refresh(
      {
        mode: 'baseline',
        kind: 'channel',
        account_ref: 'acct-cancel',
        params: { channel: '@chan_filter', max_pages: 3, page_size: 10 },
        checkpoint: null,
      },
      rStall.ctx,
    );
    expect(resStall).toMatchObject({
      type: 'error',
      code: 'parse_failed',
      scope: 'query',
    });

    await runtime.shutdown();
    await longRuntime.shutdown();
  });

  it('strictly validates broadcast-channel entities and rejects user/bot/group/supergroup BEFORE calling getHistory', async () => {
    const rawUser = {
      _: 'user',
      id: 10001,
      bot: false,
      firstName: 'Alice',
    } as unknown as tl.RawUser;
    const rawBot = {
      _: 'user',
      id: 10002,
      bot: true,
      firstName: 'HelperBot',
    } as unknown as tl.RawUser;
    const rawChat = {
      _: 'chat',
      id: 20001,
      title: 'Legacy Group',
    } as unknown as tl.RawChat;
    const rawSupergroup = {
      _: 'channel',
      id: 30001,
      title: 'Discussion Supergroup',
      broadcast: false,
      megagroup: true,
    } as unknown as tl.RawChannel;
    const rawGigagroup = {
      _: 'channel',
      id: 30002,
      title: 'Broadcast Gigagroup',
      broadcast: true,
      megagroup: false,
      gigagroup: true,
    } as unknown as tl.RawChannel;
    const rawMonoforum = {
      _: 'channel',
      id: 30003,
      title: 'Channel DM Monoforum',
      broadcast: false,
      megagroup: false,
      monoforum: true,
    } as unknown as tl.RawChannel;
    const rawBroadcast = {
      _: 'channel',
      id: 40001,
      title: 'Valid Broadcast Channel',
      broadcast: true,
      megagroup: false,
    } as unknown as tl.RawChannel;
    const rawForbiddenBroadcast = {
      _: 'channelForbidden',
      id: 40002,
      title: 'Private Broadcast Channel',
      broadcast: true,
      megagroup: false,
    } as unknown as tl.RawChannelForbidden;
    const rawForbiddenSupergroup = {
      _: 'channelForbidden',
      id: 40003,
      title: 'Private Supergroup',
      broadcast: false,
      megagroup: true,
    } as unknown as tl.RawChannelForbidden;

    // 1. Direct unit tests of classifyTelegramEntityKind & assertBroadcastChannelEntity
    expect(classifyTelegramEntityKind(rawUser)).toBe('user');
    expect(classifyTelegramEntityKind(rawBot)).toBe('bot');
    expect(classifyTelegramEntityKind(rawChat)).toBe('group');
    expect(classifyTelegramEntityKind(rawSupergroup)).toBe('supergroup');
    expect(classifyTelegramEntityKind(rawGigagroup)).toBe('gigagroup');
    expect(classifyTelegramEntityKind(rawMonoforum)).toBe('monoforum');
    expect(classifyTelegramEntityKind(rawBroadcast)).toBe('broadcast_channel');

    for (const [entity, expectedKind] of [
      [rawUser, 'user'],
      [rawBot, 'bot'],
      [rawChat, 'group'],
      [rawSupergroup, 'supergroup'],
      [rawGigagroup, 'gigagroup'],
      [rawMonoforum, 'monoforum'],
      [rawForbiddenSupergroup, 'supergroup'],
    ] as const) {
      let caught: unknown;
      try {
        assertBroadcastChannelEntity(entity);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(TelegramUnsupportedPeerError);
      expect((caught as TelegramUnsupportedPeerError).entityKind).toBe(
        expectedKind,
      );
      expect(classifyTelegramError(caught).result).toMatchObject({
        type: 'error',
        code: 'invalid_query',
        scope: 'query',
      });
    }

    // Forbidden broadcast channel maps to query-scoped limited (CHANNEL_PRIVATE), not invalid_query
    let forbiddenErr: unknown;
    try {
      assertBroadcastChannelEntity(rawForbiddenBroadcast);
    } catch (err) {
      forbiddenErr = err;
    }
    expect(classifyTelegramError(forbiddenErr).result).toMatchObject({
      type: 'error',
      code: 'limited',
      scope: 'query',
    });

    // Valid broadcast channel passes assertion
    expect(assertBroadcastChannelEntity(rawBroadcast)).toBe(rawBroadcast);

    // 2. End-to-end runtime refresh rejects user, bot, basic group, and megagroup with 0 getHistory calls
    const stateDir = makePrivateTmpDir();
    const server: FakeServerState = {
      require2fa: false,
      passwordHint: null,
      expectedCode: TEST_CODE,
      expectedPassword: TEST_2FA_PASS,
      revokedAccounts: new Set(),
      channels: new Map([
        [
          'some_person',
          {
            peerId: 10001,
            username: 'some_person',
            title: 'Alice',
            entityKind: 'user',
            rawEntity: rawUser,
            messages: [makeMtcuteMessage({ id: 1, text: 'private DM' })],
          },
        ],
        [
          'some_bot',
          {
            peerId: 10002,
            username: 'some_bot',
            title: 'HelperBot',
            entityKind: 'bot',
            rawEntity: rawBot,
            messages: [makeMtcuteMessage({ id: 1, text: 'bot chat' })],
          },
        ],
        [
          'legacy_group',
          {
            peerId: -20001,
            username: 'legacy_group',
            title: 'Legacy Group',
            entityKind: 'group',
            rawEntity: rawChat,
            messages: [makeMtcuteMessage({ id: 1, text: 'group chat' })],
          },
        ],
        [
          'discuss_group',
          {
            peerId: -10030001,
            username: 'discuss_group',
            title: 'Discussion Supergroup',
            entityKind: 'supergroup',
            rawEntity: rawSupergroup,
            messages: [makeMtcuteMessage({ id: 1, text: 'supergroup chat' })],
          },
        ],
        [
          'real_broadcast',
          {
            peerId: -10040001,
            username: 'real_broadcast',
            title: 'Valid Broadcast Channel',
            entityKind: 'broadcast_channel',
            rawEntity: rawBroadcast,
            messages: [
              makeMtcuteMessage({
                id: 77,
                channelBareId: 40001,
                text: '广播频道正文 #汉化',
              }),
            ],
          },
        ],
      ]),
    };

    const adapters: FakeTelegramClientAdapter[] = [];
    const runtime = new TelegramSourceRuntime({
      clientFactory: (opts) => {
        const a = new FakeTelegramClientAdapter(opts, server);
        adapters.push(a);
        return a;
      },
    });
    const { ctx: baseCtx } = makeBaseContext(stateDir);
    await runtime.authStart({ session_id: 'scope-s', account_ref: 'scope-acct' }, baseCtx);
    await runtime.authSubmit({ session_id: 'scope-s', account_ref: 'scope-acct', input: String(TEST_API_ID) }, baseCtx);
    await runtime.authSubmit({ session_id: 'scope-s', account_ref: 'scope-acct', input: TEST_API_HASH }, baseCtx);
    await runtime.authSubmit({ session_id: 'scope-s', account_ref: 'scope-acct', input: TEST_PHONE }, baseCtx);
    await runtime.authSubmit({ session_id: 'scope-s', account_ref: 'scope-acct', input: TEST_CODE }, baseCtx);

    const adapter = adapters[0]!;
    expect(adapter.historyCalls).toBe(0);

    for (const target of [
      '@some_person',
      '@some_bot',
      '@legacy_group',
      '@discuss_group',
    ]) {
      const r = makeRefreshContext(stateDir);
      const res = await runtime.refresh(
        {
          mode: 'baseline',
          kind: 'channel',
          account_ref: 'scope-acct',
          params: { channel: target },
          checkpoint: null,
        },
        r.ctx,
      );
      expect(res).toMatchObject({
        type: 'error',
        code: 'invalid_query',
        scope: 'query',
      });
      expect(r.pages).toHaveLength(0);
      expect(adapter.historyCalls).toBe(0);
    }

    // Genuine broadcast channel succeeds and reads history
    const rOk = makeRefreshContext(stateDir);
    const resOk = await runtime.refresh(
      {
        mode: 'baseline',
        kind: 'channel',
        account_ref: 'scope-acct',
        params: { channel: '@real_broadcast' },
        checkpoint: null,
      },
      rOk.ctx,
    );
    expect(resOk).toEqual({
      type: 'done',
      coverage: 'end',
      checkpoint: { after_id: '77' },
    });
    expect(adapter.historyCalls).toBeGreaterThan(0);
    expect(rOk.pages[0]?.items).toHaveLength(1);
    expect(rOk.pages[0]?.items[0]?.id).toBe('-10040001:77');

    await runtime.shutdown();
  });
});
