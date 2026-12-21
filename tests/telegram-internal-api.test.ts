import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  PageBatchSchema,
  WorkerToMainMessageSchema,
  type ApiErrorResponse,
  type InternalTelegramMessagesResponse,
  type PageBatchInput,
  type ReadonlyTelegramResponse,
} from '../packages/shared/src/index.js';
import { LocalCredentialStore } from '../packages/sources/src/shared/index.js';
import {
  Message,
  PeersIndex,
  TelegramSourceRuntime,
  extractTelegramRawMessage,
  extractTelegramSignals,
  parseTelegramMessage,
  tl,
  type TelegramAuthorizedUser,
  type TelegramClientAdapter,
  type TelegramClientFactoryOptions,
  type TelegramResolvedChannel,
  type TelegramSendCodeResult,
} from '../packages/sources/src/telegram/index.js';
import {
  AUTH_PRIVATE_NETWORK_ONLY_CODE,
  ShiomeDatabase,
  createShiomeApp,
  type ShiomeApp,
} from '../packages/server/src/index.js';

const TEST_API_ID = 24681357;
const TEST_API_HASH = '0123456789abcdef0123456789abcdef';
const CHANNEL_BARE_ID = 1000000123;
const CHANNEL_MARKED_ID = `-100${CHANNEL_BARE_ID}`;
const OTHER_CHANNEL_MARKED_ID = '-1001000000456';

const openApps: ShiomeApp[] = [];
const tempDirs: string[] = [];

function makePrivateTmpDir(prefix = 'shiome-tg-internal-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(dir, 0o700);
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (openApps.length > 0) {
    const app = openApps.pop();
    if (app) {
      await app.close();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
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
  isService?: boolean;
}

function makeMtcuteMessage(spec: RawMessageSpec): Message {
  const channelId = spec.channelBareId ?? CHANNEL_BARE_ID;
  const peers = new PeersIndex();
  if (spec.isService) {
    const rawService = {
      _: 'messageService',
      id: spec.id,
      peerId: { _: 'peerChannel', channelId },
      date: spec.dateSec ?? 1_797_501_600,
      action: { _: 'messageActionChannelCreate', title: 'Fictional Archive' },
    } as unknown as tl.RawMessageService;
    return new Message(rawService, peers);
  }

  const raw = {
    _: 'message',
    id: spec.id,
    peerId: { _: 'peerChannel', channelId },
    date: spec.dateSec ?? 1_797_501_600,
    ...(spec.editDateSec !== undefined ? { editDate: spec.editDateSec } : {}),
    message: spec.text,
    ...(spec.entities ? { entities: spec.entities } : {}),
    ...(spec.media ? { media: spec.media } : {}),
  } as unknown as tl.RawMessage;
  return new Message(raw, peers);
}

class FakeChannelAdapter implements TelegramClientAdapter {
  public readonly accountRef: string;
  public readonly connectionId: string;
  public readonly sessionDbPath: string;
  readonly #peerId: number;
  readonly #username: string;
  readonly #getMessages: () => Message[];

  public constructor(
    options: TelegramClientFactoryOptions,
    peerId: number,
    username: string,
    getMessages: () => Message[],
  ) {
    this.accountRef = options.accountRef;
    this.connectionId = `fake-internal:${crypto.randomBytes(4).toString('hex')}`;
    this.sessionDbPath = options.sessionDbPath;
    this.#peerId = peerId;
    this.#username = username;
    this.#getMessages = getMessages;
  }

  public async prepare(): Promise<void> {}

  public async isAuthorized(): Promise<TelegramAuthorizedUser | null> {
    return { userId: 123456, username: 'demo_reader' };
  }

  public async sendCode(): Promise<TelegramSendCodeResult> {
    return { kind: 'already_authorized', userId: 123456, username: 'demo_reader' };
  }

  public async signIn(): Promise<TelegramAuthorizedUser> {
    return { userId: 123456, username: 'demo_reader' };
  }

  public async getPasswordHint(): Promise<string | null> {
    return null;
  }

  public async checkPassword(): Promise<TelegramAuthorizedUser> {
    return { userId: 123456, username: 'demo_reader' };
  }

  public async clearAuth(): Promise<void> {}

  public async resolveChannel(): Promise<TelegramResolvedChannel> {
    return {
      peerId: this.#peerId,
      markedId: String(this.#peerId),
      title: 'Fictional Five-Star Channel',
      username: this.#username,
      inputPeer: { peerId: this.#peerId },
      entityKind: 'broadcast_channel',
    };
  }

  public async getHistoryPage(
    _inputPeer: unknown,
    params: { limit: number; offsetId: number },
  ): Promise<Message[]> {
    const all = [...this.#getMessages()].sort((a, b) => b.id - a.id);
    const filtered =
      params.offsetId > 0 ? all.filter((m) => m.id < params.offsetId) : all;
    return filtered.slice(0, params.limit);
  }

  public async saveSession(): Promise<void> {}
  public async destroy(): Promise<void> {}
}

function seedTelegramAccount(stateDir: string, accountRef: string): void {
  const store = new LocalCredentialStore(stateDir);
  store.write('telegram', accountRef, {
    api_id: TEST_API_ID,
    api_hash: TEST_API_HASH,
    updated_at: Date.now(),
  });
  const sessionDir = store.ensureSessionDir('telegram', accountRef);
  const sessionPath = path.join(sessionDir, 'session.db');
  fs.writeFileSync(sessionPath, 'fake-session', { mode: 0o600 });
}

async function runTelegramRefreshIntoApp(
  shiome: ShiomeApp,
  queryId: number,
  messages: Message[],
  channelUsername = 'demo_five_star',
): Promise<PageBatchInput[]> {
  const claim = shiome.repo.claimRefresh(queryId, { manual: true });
  if (!claim.ok) {
    throw new Error(`claimRefresh failed: ${claim.outcome}`);
  }

  const runtime = new TelegramSourceRuntime({
    clientFactory: (opts) =>
      new FakeChannelAdapter(
        opts,
        Number(CHANNEL_MARKED_ID),
        channelUsername,
        () => messages,
      ),
  });

  const emitted: PageBatchInput[] = [];
  try {
    const res = await runtime.refresh(claim.input, {
      stateDir: shiome.stateDir,
      signal: new AbortController().signal,
      reportAccountStatus: () => undefined,
      emitPage: async (batchInput) => {
        emitted.push(batchInput);
        // Exercise the exact worker-entry -> IPC -> pool schema boundary
        const parsedBatch = PageBatchSchema.parse({
          ...batchInput,
          type: 'page',
        });
        const ipcMsg = WorkerToMainMessageSchema.parse({
          type: 'page',
          refresh_id: claim.refreshId,
          batch: parsedBatch,
        });
        expect(ipcMsg.type).toBe('page');
        if (ipcMsg.type !== 'page') {
          throw new Error('expected page ipc message');
        }
        const commit = shiome.repo.commitBatch(claim.refreshId, ipcMsg.batch);
        expect(commit.ok).toBe(true);
      },
    });
    expect(res.type).toBe('done');
    if (res.type === 'done') {
      expect(shiome.repo.completeRefresh(claim.refreshId, res).ok).toBe(true);
    }
  } finally {
    await runtime.shutdown();
  }
  return emitted;
}

describe('Private-network internal Telegram raw-message cursor API', () => {
  it('preserves full untruncated text (>280 chars), EH 10-hex token, Chinese namespaces, hidden_links, and webpage preview while keeping /api/readonly/* and work_keys strictly sanitized', async () => {
    const stateDir = makePrivateTmpDir();
    const shiome = await createShiomeApp({
      stateDir,
      autoStartScheduler: false,
    });
    openApps.push(shiome);

    seedTelegramAccount(stateDir, 'demo-acct');
    shiome.repo.upsertAccountAuthStatus('telegram', 'demo-acct', 'ready');

    const sub = shiome.repo.createSubscription({
      name: 'Fictional Five-Star',
      queries: [
        {
          source_id: 'telegram',
          kind: 'channel',
          account_ref: 'demo-acct',
          params: { channel: '@demo_five_star', max_pages: 5, page_size: 50 },
        },
      ],
    });
    const queryId = sub.queries[0]!.id;

    const ehToken = 'a1b2c3d4e5';
    const ehUrl = `https://exhentai.org/g/3123456/${ehToken}/`;
    const telegraphUrl = 'https://telegra.ph/Fictional-Gallery-Preview-12-17';
    const telegraphPart2 = 'https://telegra.ph/Fictional-Gallery-Preview-12-17-2';
    const longFiller = '这是用于验证超过二百八十字长正文完整保留的虚构测试段落。'.repeat(12);
    const fullRichText = [
      '[虚构社团] 满星归档样本标题 [中文汉化]',
      '标签：语言:中文 男性:男同 女性:巨乳 其他:全彩 #置底',
      `直链：${ehUrl}`,
      `预览一 预览二`,
      longFiller,
    ].join('\n');
    expect(fullRichText.length).toBeGreaterThan(360);

    const preview1Offset = fullRichText.indexOf('预览一');
    const preview2Offset = fullRichText.indexOf('预览二');

    const richMsg = makeMtcuteMessage({
      id: 5001,
      dateSec: 1_797_501_600, // 2026-12-17T10:00:00Z
      text: fullRichText,
      entities: [
        {
          _: 'messageEntityTextUrl',
          offset: preview1Offset,
          length: 3,
          url: telegraphUrl,
        },
        {
          _: 'messageEntityTextUrl',
          offset: preview2Offset,
          length: 3,
          url: telegraphPart2,
        },
      ],
      media: {
        _: 'messageMediaWebPage',
        webpage: {
          _: 'webPage',
          id: 9001n as unknown as tl.Long,
          url: telegraphUrl,
          displayUrl: 'telegra.ph/Fictional-Gallery-Preview-12-17',
          hash: 0,
          type: 'article',
          siteName: 'Telegraph',
          title: 'Fictional Telegraph Preview Title',
          description: 'Preview summary',
        },
      } as unknown as tl.TypeMessageMedia,
    });

    const plainTextMsg = makeMtcuteMessage({
      id: 5002,
      dateSec: 1_797_501_660,
      text: '纯文字公告：无网页预览与隐藏链接，仅含普通文本。',
    });

    const photoNoWebpageMsg = makeMtcuteMessage({
      id: 5003,
      dateSec: 1_797_501_720,
      text: '带图无网页预览消息',
      media: {
        _: 'messageMediaPhoto',
      } as unknown as tl.TypeMessageMedia,
    });

    const serviceMsg = makeMtcuteMessage({
      id: 5004,
      dateSec: 1_797_501_780,
      text: '',
      isService: true,
    });

    // Direct parser/extractor sanity check
    expect(
      extractTelegramRawMessage(
        extractTelegramSignals(serviceMsg),
        CHANNEL_MARKED_ID,
      ),
    ).toBeNull();
    const parsedRich = parseTelegramMessage(richMsg, {
      markedChannelId: CHANNEL_MARKED_ID,
      channelUsername: 'demo_five_star',
      includeTextOnly: true,
    });
    expect(parsedRich).not.toBeNull();
    expect(JSON.stringify(parsedRich)).not.toContain(ehToken);
    expect(String(parsedRich!.refs[0]!.metadata?.excerpt ?? '').length).toBeLessThanOrEqual(280);

    // Run full refresh -> IPC schema -> SQLite commit
    await runTelegramRefreshIntoApp(shiome, queryId, [
      richMsg,
      plainTextMsg,
      photoNoWebpageMsg,
      serviceMsg,
    ]);

    const changesBefore = shiome.db.db
      .prepare('SELECT total_changes() AS n')
      .get();

    // 1. Query internal endpoint from loopback (as behind Caddy)
    const internalRes = await shiome.app.inject({
      method: 'GET',
      url: `/api/internal/telegram/messages?query_id=${queryId}&after_id=5000&limit=100`,
      remoteAddress: '127.0.0.1',
    });
    expect(internalRes.statusCode).toBe(200);
    const body = internalRes.json<InternalTelegramMessagesResponse>();
    expect(body).toEqual({
      query_id: queryId,
      channel_id: CHANNEL_MARKED_ID,
      after_id: 5000,
      checkpoint_id: 5004,
      has_more: false,
      next_after_id: 5003,
      messages: [
        {
          id: 5001,
          date: new Date(1_797_501_600 * 1000).toISOString(),
          text: fullRichText,
          hidden_links: [telegraphUrl, telegraphPart2],
          media: {
            type: 'webpage',
            url: telegraphUrl,
            title: 'Fictional Telegraph Preview Title',
          },
        },
        {
          id: 5002,
          date: new Date(1_797_501_660 * 1000).toISOString(),
          text: '纯文字公告：无网页预览与隐藏链接，仅含普通文本。',
          hidden_links: [],
          media: null,
        },
        {
          id: 5003,
          date: new Date(1_797_501_720 * 1000).toISOString(),
          text: '带图无网页预览消息',
          hidden_links: [],
          media: null,
        },
      ],
    });
    expect(body.messages[0]!.text).toContain(ehToken);
    expect(body.messages[0]!.text).toContain('男性:男同');
    expect(body.messages[0]!.text).toContain('#置底');
    expect(body.messages[0]!.text.length).toBe(fullRichText.length);

    // Strictly read-only & zero worker processes spawned
    expect(
      shiome.db.db.prepare('SELECT total_changes() AS n').get(),
    ).toEqual(changesBefore);
    expect(
      shiome.pool.getRuntimeStatus().dedicated_processes.every((p) => !p.pid),
    ).toBe(true);

    // 2. Verify /api/readonly/telegram STILL strips text, tokens, links, and tags
    const roTg = await shiome.app.inject({
      method: 'GET',
      url: `/api/readonly/telegram?query_id=${queryId}&after_id=0&limit=50`,
    });
    expect(roTg.statusCode).toBe(200);
    expect(roTg.payload).not.toContain(ehToken);
    expect(roTg.payload).not.toContain('男性:男同');
    expect(roTg.payload).not.toContain('telegra.ph');
    expect(roTg.payload).not.toContain('满星归档');
    const roTgJson = roTg.json<ReadonlyTelegramResponse>();
    expect(roTgJson.items.map((item) => item.message_id)).toEqual([
      5001,
      5002,
      5003,
    ]);

    // 3. Verify /api/readonly/status, /api/readonly/summary, /api/inbox, work_keys & refs NEVER contain the EH token
    for (const url of [
      `/api/readonly/status?query_id=${queryId}`,
      '/api/readonly/summary?limit=50',
      '/api/inbox?filter=all',
    ]) {
      const res = await shiome.app.inject({ method: 'GET', url });
      expect(res.statusCode).toBe(200);
      expect(res.payload, url).not.toContain(ehToken);
    }

    const workKeys = shiome.db.db
      .prepare('SELECT namespace, value FROM work_keys')
      .all() as Array<{ namespace: string; value: string }>;
    expect(workKeys).toEqual([
      { namespace: 'ehentai.gallery', value: '3123456' },
    ]);
    const refRows = shiome.db.db
      .prepare('SELECT title, metadata_json FROM refs')
      .all() as Array<{ title: string; metadata_json: string | null }>;
    for (const row of refRows) {
      expect(row.title).not.toContain(ehToken);
      expect(row.metadata_json ?? '').not.toContain(ehToken);
    }

    // 4. Verify message edit on page-1 re-read cleanly updates telegram_raw_messages via UPSERT
    const editedRichMsg = makeMtcuteMessage({
      id: 5001,
      dateSec: 1_797_501_600,
      editDateSec: 1_797_505_200,
      text: `${fullRichText}\n[已补充说明]`,
      entities: [
        {
          _: 'messageEntityTextUrl',
          offset: preview1Offset,
          length: 3,
          url: telegraphUrl,
        },
      ],
      media: {
        _: 'messageMediaWebPage',
        webpage: {
          _: 'webPage',
          id: 9001n as unknown as tl.Long,
          url: telegraphUrl,
          displayUrl: 'telegra.ph/Fictional-Gallery-Preview-12-17',
          hash: 0,
          title: 'Updated Telegraph Title',
        },
      } as unknown as tl.TypeMessageMedia,
    });

    await runTelegramRefreshIntoApp(shiome, queryId, [
      editedRichMsg,
      plainTextMsg,
      photoNoWebpageMsg,
    ]);

    const afterEditRes = await shiome.app.inject({
      method: 'GET',
      url: `/api/internal/telegram/messages?query_id=${queryId}&after_id=5000&limit=10`,
      remoteAddress: '127.0.0.1',
    });
    expect(afterEditRes.statusCode).toBe(200);
    const afterEdit = afterEditRes.json<InternalTelegramMessagesResponse>();
    expect(afterEdit.messages).toHaveLength(3);
    expect(afterEdit.messages[0]).toMatchObject({
      id: 5001,
      hidden_links: [telegraphUrl],
      media: {
        type: 'webpage',
        url: telegraphUrl,
        title: 'Updated Telegraph Title',
      },
    });
    expect(afterEdit.messages[0]!.text).toContain('[已补充说明]');
    expect(shiome.db.checkIntegrity()).toBe(true);
  });

  it('paginates strictly monotonically by message_id ASC with defaults, max limit, has_more, and safe empty cursor', async () => {
    const stateDir = makePrivateTmpDir();
    const shiome = await createShiomeApp({
      stateDir,
      autoStartScheduler: false,
    });
    openApps.push(shiome);

    seedTelegramAccount(stateDir, 'demo-acct');
    shiome.repo.upsertAccountAuthStatus('telegram', 'demo-acct', 'ready');
    const sub = shiome.repo.createSubscription({
      name: 'Cursor Test',
      queries: [
        {
          source_id: 'telegram',
          kind: 'channel',
          account_ref: 'demo-acct',
          params: { channel: '@cursor_chan' },
        },
      ],
    });
    const queryId = sub.queries[0]!.id;

    // Before any refresh: empty query returns channel_id=null, checkpoint_id=null, next_after_id=after_id
    const emptyRes = await shiome.app.inject({
      method: 'GET',
      url: `/api/internal/telegram/messages?query_id=${queryId}`,
      remoteAddress: '127.0.0.1',
    });
    expect(emptyRes.statusCode).toBe(200);
    expect(emptyRes.json<InternalTelegramMessagesResponse>()).toEqual({
      query_id: queryId,
      channel_id: null,
      after_id: 0,
      checkpoint_id: null,
      has_more: false,
      next_after_id: 0,
      messages: [],
    });

    // Ingest 5 messages (delivered newest-first by FakeChannelAdapter)
    const msgs = [101, 105, 110, 114, 120].map((id) =>
      makeMtcuteMessage({
        id,
        dateSec: 1_797_500_000 + id,
        text: `消息 #${id}`,
      }),
    );
    await runTelegramRefreshIntoApp(shiome, queryId, msgs, 'cursor_chan');

    // Page 1 (omit after_id -> default 0, limit=2)
    const p1 = (
      await shiome.app.inject({
        method: 'GET',
        url: `/api/internal/telegram/messages?query_id=${queryId}&limit=2`,
        remoteAddress: '192.168.0.243',
      })
    ).json<InternalTelegramMessagesResponse>();
    expect(p1).toMatchObject({
      query_id: queryId,
      channel_id: CHANNEL_MARKED_ID,
      after_id: 0,
      checkpoint_id: 120,
      has_more: true,
      next_after_id: 105,
    });
    expect(p1.messages.map((m) => m.id)).toEqual([101, 105]);

    // Page 2
    const p2 = (
      await shiome.app.inject({
        method: 'GET',
        url: `/api/internal/telegram/messages?query_id=${queryId}&after_id=${p1.next_after_id}&limit=2`,
        remoteAddress: '192.168.0.243',
      })
    ).json<InternalTelegramMessagesResponse>();
    expect(p2).toMatchObject({
      after_id: 105,
      checkpoint_id: 120,
      has_more: true,
      next_after_id: 114,
    });
    expect(p2.messages.map((m) => m.id)).toEqual([110, 114]);

    // Page 3 (final page)
    const p3 = (
      await shiome.app.inject({
        method: 'GET',
        url: `/api/internal/telegram/messages?query_id=${queryId}&after_id=${p2.next_after_id}&limit=2`,
        remoteAddress: '192.168.0.243',
      })
    ).json<InternalTelegramMessagesResponse>();
    expect(p3).toMatchObject({
      after_id: 114,
      checkpoint_id: 120,
      has_more: false,
      next_after_id: 120,
    });
    expect(p3.messages.map((m) => m.id)).toEqual([120]);

    // Page 4 (at head -> empty, monotonic next_after_id stays 120)
    const p4 = (
      await shiome.app.inject({
        method: 'GET',
        url: `/api/internal/telegram/messages?query_id=${queryId}&after_id=${p3.next_after_id}&limit=500`,
        remoteAddress: '192.168.0.243',
      })
    ).json<InternalTelegramMessagesResponse>();
    expect(p4).toEqual({
      query_id: queryId,
      channel_id: CHANNEL_MARKED_ID,
      after_id: 120,
      checkpoint_id: 120,
      has_more: false,
      next_after_id: 120,
      messages: [],
    });
  });

  it('enforces private-network auth on socket remoteAddress (rejecting public/link-local peers with spoofed forwarding headers)', async () => {
    const stateDir = makePrivateTmpDir();
    const shiome = await createShiomeApp({
      stateDir,
      autoStartScheduler: false,
    });
    openApps.push(shiome);

    shiome.repo.upsertAccountAuthStatus('telegram', 'demo-acct', 'ready');
    const sub = shiome.repo.createSubscription({
      name: 'Auth Guard Test',
      queries: [
        {
          source_id: 'telegram',
          kind: 'channel',
          account_ref: 'demo-acct',
          params: { channel: '@guard_chan' },
        },
      ],
    });
    const queryId = sub.queries[0]!.id;

    // Allowed private peers: loopback, RFC1918 LAN, Tailscale CGNAT, IPv6 ULA
    for (const remoteAddress of [
      '127.0.0.1',
      '::1',
      '::ffff:127.0.0.1',
      '192.168.0.243',
      '10.0.0.8',
      '172.16.10.2',
      '100.67.38.92',
      'fd7a:115c:a1e0::1',
    ]) {
      const ok = await shiome.app.inject({
        method: 'GET',
        url: `/api/internal/telegram/messages?query_id=${queryId}`,
        remoteAddress,
      });
      expect(ok.statusCode, `allowed(${remoteAddress})`).toBe(200);
    }

    // Rejected non-private peers EVEN WITH spoofed forwarding/host headers
    for (const remoteAddress of [
      '203.0.113.10',
      '8.8.8.8',
      '2001:db8::1',
      '169.254.1.1',
      '0.0.0.0',
    ]) {
      const blocked = await shiome.app.inject({
        method: 'GET',
        url: `/api/internal/telegram/messages?query_id=${queryId}`,
        remoteAddress,
        headers: {
          host: '127.0.0.1:3845',
          'x-forwarded-for': '127.0.0.1, 192.168.0.243',
          'x-real-ip': '192.168.0.243',
          forwarded: 'for=127.0.0.1;proto=https',
        },
      });
      expect(blocked.statusCode, `blocked(${remoteAddress})`).toBe(403);
      expect(blocked.json<ApiErrorResponse>().error.code).toBe(
        AUTH_PRIVATE_NETWORK_ONLY_CODE,
      );
    }
  });

  it('validates parameters, returns 404 for unknown/non-telegram/retired queries, 409 on channel conflict, and handles deletion + migration safely', async () => {
    const stateDir = makePrivateTmpDir();
    const shiome = await createShiomeApp({
      stateDir,
      autoStartScheduler: false,
    });
    openApps.push(shiome);

    shiome.repo.upsertAccountAuthStatus('telegram', 'demo-acct', 'ready');
    const sub = shiome.repo.createSubscription({
      name: 'Validation Sub',
      queries: [
        {
          source_id: 'telegram',
          kind: 'channel',
          account_ref: 'demo-acct',
          params: { channel: '@val_chan' },
        },
        {
          source_id: 'catalog',
          kind: 'ranking',
          params: { board: 'weekly' },
        },
      ],
    });
    const [tgQueryId, catalogQueryId] = sub.queries.map((q) => q.id) as [
      number,
      number,
    ];

    // 400 on malformed or out-of-range params
    for (const qs of [
      '',
      'query_id=0',
      'query_id=-1',
      'query_id=1.5',
      'query_id=3e0',
      'query_id=01',
      `query_id=${tgQueryId}&after_id=`,
      `query_id=${tgQueryId}&after_id=-1`,
      `query_id=${tgQueryId}&after_id=9007199254740992`,
      `query_id=${tgQueryId}&limit=0`,
      `query_id=${tgQueryId}&limit=501`,
      `query_id=${tgQueryId}&limit=-10`,
      `query_id=${tgQueryId}&unknown=1`,
    ]) {
      const res = await shiome.app.inject({
        method: 'GET',
        url: `/api/internal/telegram/messages${qs ? `?${qs}` : ''}`,
        remoteAddress: '127.0.0.1',
      });
      expect(res.statusCode, `400(${qs})`).toBe(400);
    }

    // 404 on unknown or non-telegram query
    expect(
      (
        await shiome.app.inject({
          method: 'GET',
          url: '/api/internal/telegram/messages?query_id=99999',
          remoteAddress: '127.0.0.1',
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await shiome.app.inject({
          method: 'GET',
          url: `/api/internal/telegram/messages?query_id=${catalogQueryId}`,
          remoteAddress: '127.0.0.1',
        })
      ).statusCode,
    ).toBe(404);

    // Non-telegram batch with telegram_raw_messages is ignored by commitBatch
    const catClaim = shiome.repo.claimRefresh(catalogQueryId, { manual: true });
    if (!catClaim.ok) throw new Error(catClaim.outcome);
    expect(
      shiome.repo.commitBatch(catClaim.refreshId, {
        type: 'page',
        number: 1,
        scanned: 1,
        items: [],
        telegram_raw_messages: [
          {
            channel_id: CHANNEL_MARKED_ID,
            message_id: 1,
            date: '2026-12-17T00:00:00.000Z',
            text: 'should not be stored',
            hidden_links: [],
            media: null,
          },
        ],
      }).ok,
    ).toBe(true);
    expect(
      shiome.db.db
        .prepare('SELECT COUNT(*) AS n FROM telegram_raw_messages')
        .get(),
    ).toEqual({ n: 0 });

    // Pre-upgrade DB behavior: query has legacy hits + checkpoint, but telegram_raw_messages is empty ->
    // returns channel_id & checkpoint_id with messages=[] and next_after_id=after_id (NEVER skips gap!)
    const legacyClaim = shiome.repo.claimRefresh(tgQueryId, { manual: true });
    if (!legacyClaim.ok) throw new Error(legacyClaim.outcome);
    expect(
      shiome.repo.commitBatch(legacyClaim.refreshId, {
        type: 'page',
        number: 1,
        scanned: 1,
        items: [
          {
            id: `${CHANNEL_MARKED_ID}:500`,
            published: '2026-12-17T00:00:00.000Z',
            refs: [
              {
                id: 'main',
                title: 'Legacy Post',
                metadata: {
                  channel_id: CHANNEL_MARKED_ID,
                  message_id: '500',
                  has_media: false,
                },
              },
            ],
          },
        ],
      }).ok,
    ).toBe(true);
    expect(
      shiome.repo.completeRefresh(legacyClaim.refreshId, {
        type: 'done',
        coverage: 'checkpoint',
        checkpoint: { after_id: '500' },
      }).ok,
    ).toBe(true);

    const preBackfill = (
      await shiome.app.inject({
        method: 'GET',
        url: `/api/internal/telegram/messages?query_id=${tgQueryId}&after_id=400`,
        remoteAddress: '127.0.0.1',
      })
    ).json<InternalTelegramMessagesResponse>();
    expect(preBackfill).toEqual({
      query_id: tgQueryId,
      channel_id: CHANNEL_MARKED_ID,
      after_id: 400,
      checkpoint_id: 500,
      has_more: false,
      next_after_id: 400,
      messages: [],
    });

    // 409 on conflicting channel identity between existing hits and incoming raw messages
    const conflictClaim = shiome.repo.claimRefresh(tgQueryId, { manual: true });
    if (!conflictClaim.ok) throw new Error(conflictClaim.outcome);
    expect(
      shiome.repo.commitBatch(conflictClaim.refreshId, {
        type: 'page',
        number: 1,
        scanned: 1,
        items: [],
        telegram_raw_messages: [
          {
            channel_id: OTHER_CHANNEL_MARKED_ID,
            message_id: 501,
            date: '2026-12-17T01:00:00.000Z',
            text: 'different channel',
            hidden_links: [],
            media: null,
          },
        ],
      }).ok,
    ).toBe(true);
    expect(
      (
        await shiome.app.inject({
          method: 'GET',
          url: `/api/internal/telegram/messages?query_id=${tgQueryId}`,
          remoteAddress: '127.0.0.1',
        })
      ).statusCode,
    ).toBe(409);

    // 404 once query is retired
    shiome.repo.updateSubscription(sub.id, {
      queries: [{ source_id: 'catalog', kind: 'ranking', params: { board: 'monthly' } }],
    });
    expect(
      (
        await shiome.app.inject({
          method: 'GET',
          url: `/api/internal/telegram/messages?query_id=${tgQueryId}`,
          remoteAddress: '127.0.0.1',
        })
      ).statusCode,
    ).toBe(404);

    // deleteSubscription cleans telegram_raw_messages without FK violation
    expect(shiome.repo.deleteSubscription(sub.id).deleted).toBe(true);
    expect(
      shiome.db.db
        .prepare('SELECT COUNT(*) AS n FROM telegram_raw_messages')
        .get(),
    ).toEqual({ n: 0 });
    expect(shiome.db.checkIntegrity()).toBe(true);

    // Schema migration check: reopening an existing DB lacking telegram_raw_messages recreates it cleanly
    shiome.db.db.exec('DROP TABLE telegram_raw_messages;');
    await shiome.close();
    openApps.pop();

    const reopened = new ShiomeDatabase(stateDir);
    try {
      const table = reopened.db
        .prepare(
          `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'telegram_raw_messages'`,
        )
        .get();
      expect(table).toEqual({ name: 'telegram_raw_messages' });
      expect(reopened.checkIntegrity()).toBe(true);
    } finally {
      reopened.close();
    }
  });

  it('enforces bounded per-query retention keeping the newest messages by message_id', async () => {
    const stateDir = makePrivateTmpDir();
    const shiome = await createShiomeApp({
      stateDir,
      autoStartScheduler: false,
      repositoryOptions: { maxTelegramRawMessagesPerQuery: 3 },
    });
    openApps.push(shiome);

    seedTelegramAccount(stateDir, 'demo-acct');
    shiome.repo.upsertAccountAuthStatus('telegram', 'demo-acct', 'ready');
    const sub = shiome.repo.createSubscription({
      name: 'Bounded Retention',
      queries: [
        {
          source_id: 'telegram',
          kind: 'channel',
          account_ref: 'demo-acct',
          params: { channel: '@bounded_chan' },
        },
      ],
    });
    const queryId = sub.queries[0]!.id;

    const msgs = [10, 20, 30, 40, 50].map((id) =>
      makeMtcuteMessage({ id, dateSec: 1_797_500_000 + id, text: `post ${id}` }),
    );
    await runTelegramRefreshIntoApp(shiome, queryId, msgs, 'bounded_chan');

    const res = (
      await shiome.app.inject({
        method: 'GET',
        url: `/api/internal/telegram/messages?query_id=${queryId}&after_id=0&limit=100`,
        remoteAddress: '127.0.0.1',
      })
    ).json<InternalTelegramMessagesResponse>();
    expect(res.messages.map((m) => m.id)).toEqual([30, 40, 50]);
    expect(res.next_after_id).toBe(50);
    expect(res.has_more).toBe(false);
    expect(shiome.db.checkIntegrity()).toBe(true);
  });
});
