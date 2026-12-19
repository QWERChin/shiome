import crypto from 'node:crypto';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { RefreshError } from '@shiome/shared';
import {
  MtArgumentError,
  MtInvalidPeerTypeError,
  MtPeerNotFoundError,
  MtTimeoutError,
  TransportError,
  User,
  getMarkedPeerId,
  networkMiddlewares,
  tl,
  type Message,
  type TelegramTransport,
} from '@mtcute/core';
import { BaseTelegramClient, TelegramClient } from '@mtcute/core/client.js';
import {
  parseBasicDcOption,
  serializeBasicDcOption,
  type DcOptions,
} from '@mtcute/core/utils.js';
import { redactError } from '../shared/credentials.js';
import { throwIfAborted } from '../utils.js';
import { NodeWasmCryptoProvider } from './crypto.js';
import { ShiomeNodePlatform } from './platform.js';
import { NodeSqliteStorage } from './storage.js';
import {
  NodeTcpTransport,
  TelegramTransportError,
  type NodeTcpTransportOptions,
} from './transport.js';

const DEFAULT_AUTH_TIMEOUT_MS = 30_000;
const DEFAULT_RPC_TIMEOUT_MS = 30_000;
const MIN_AUTH_KEY_BYTES = 256;

export const TelegramAccountCredentialsSchema = z.object({
  api_id: z.number().int().min(1).max(2_147_483_647),
  api_hash: z.string().regex(/^[0-9a-f]{32}$/i),
  updated_at: z.number().int().nonnegative(),
});
export type TelegramAccountCredentials = z.infer<
  typeof TelegramAccountCredentialsSchema
>;

export type TelegramSendCodeResult =
  | {
      kind: 'already_authorized';
      userId: number;
      username: string | null;
    }
  | {
      kind: 'code_sent';
      phoneCodeHash: string;
      deliveryType: string;
      length?: number;
      timeout?: number;
    };

export interface TelegramAuthorizedUser {
  userId: number;
  username: string | null;
}

export type TelegramResolvedEntityKind =
  | 'broadcast_channel'
  | 'user'
  | 'bot'
  | 'group'
  | 'supergroup'
  | 'gigagroup'
  | 'monoforum'
  | 'community'
  | 'unknown';

export type TelegramRawPeerEntity = tl.TypeUser | tl.TypeChat;

export class TelegramUnsupportedPeerError extends Error {
  public readonly entityKind: Exclude<
    TelegramResolvedEntityKind,
    'broadcast_channel'
  >;

  public constructor(
    entityKind: Exclude<TelegramResolvedEntityKind, 'broadcast_channel'>,
    message?: string,
  ) {
    super(message ?? describeUnsupportedTelegramPeer(entityKind));
    this.name = 'TelegramUnsupportedPeerError';
    this.entityKind = entityKind;
  }
}

export function describeUnsupportedTelegramPeer(
  entityKind: Exclude<TelegramResolvedEntityKind, 'broadcast_channel'>,
): string {
  switch (entityKind) {
    case 'user':
      return '目标标识解析为个人账号/私聊，Shiome Telegram 来源仅支持广播频道，已拒绝读取消息';
    case 'bot':
      return '目标标识解析为机器人账号，Shiome Telegram 来源仅支持广播频道，已拒绝读取消息';
    case 'group':
      return '目标标识解析为普通群组，Shiome Telegram 来源仅支持广播频道，已拒绝读取消息';
    case 'supergroup':
      return '目标标识解析为超级群/讨论群（megagroup），Shiome Telegram 来源仅支持广播频道，已拒绝读取消息';
    case 'gigagroup':
      return '目标标识解析为广播群组（gigagroup），Shiome Telegram 来源仅支持标准广播频道，已拒绝读取消息';
    case 'monoforum':
      return '目标标识解析为频道私信会话（monoforum），Shiome Telegram 来源仅支持广播频道，已拒绝读取消息';
    case 'community':
      return '目标标识解析为社区实体，Shiome Telegram 来源仅支持广播频道，已拒绝读取消息';
    default:
      return '目标标识不是受支持的 Telegram 广播频道，已拒绝读取消息';
  }
}

export function classifyTelegramEntityKind(
  entity: TelegramRawPeerEntity | null | undefined,
): TelegramResolvedEntityKind {
  if (!entity || typeof entity !== 'object') {
    return 'unknown';
  }
  switch (entity._) {
    case 'user':
      return entity.bot ? 'bot' : 'user';
    case 'userEmpty':
      return 'user';
    case 'chat':
    case 'chatForbidden':
    case 'chatEmpty':
      return 'group';
    case 'community':
    case 'communityForbidden':
      return 'community';
    case 'channel':
      if (entity.gigagroup) {
        return 'gigagroup';
      }
      if (entity.monoforum) {
        return 'monoforum';
      }
      if (entity.megagroup || entity.forum) {
        return 'supergroup';
      }
      return entity.broadcast === true ? 'broadcast_channel' : 'supergroup';
    case 'channelForbidden':
      if (entity.monoforum) {
        return 'monoforum';
      }
      if (entity.megagroup) {
        return 'supergroup';
      }
      return entity.broadcast === true ? 'broadcast_channel' : 'supergroup';
    default:
      return 'unknown';
  }
}

/**
 * Strictly verifies that a resolved Telegram TL peer entity is a genuine broadcast channel
 * (`_ === 'channel'`, `broadcast === true`, and NOT a user/bot/group/supergroup/megagroup/gigagroup/monoforum/forum).
 * Throws `TelegramUnsupportedPeerError` (mapped to `invalid_query`) BEFORE any history request is made.
 */
export function assertBroadcastChannelEntity(
  entity: TelegramRawPeerEntity | null | undefined,
): tl.RawChannel {
  const kind = classifyTelegramEntityKind(entity);
  if (kind !== 'broadcast_channel') {
    throw new TelegramUnsupportedPeerError(kind);
  }
  if (!entity || entity._ !== 'channel') {
    if (entity?._ === 'channelForbidden') {
      throw tl.RpcError.fromTl({
        _: 'mt_rpc_error',
        errorCode: 400,
        errorMessage: 'CHANNEL_PRIVATE',
      });
    }
    throw new TelegramUnsupportedPeerError('unknown');
  }
  return entity;
}

export interface TelegramResolvedChannel {
  peerId: number;
  markedId: string;
  title: string | null;
  username: string | null;
  inputPeer: unknown;
  /** Verified Telegram entity kind; must be `'broadcast_channel'` before reading history. */
  entityKind?: TelegramResolvedEntityKind;
  /** Optional raw TL peer entity for defense-in-depth broadcast-channel assertion. */
  rawEntity?: TelegramRawPeerEntity;
}

export interface TelegramClientAdapter {
  readonly accountRef: string;
  readonly connectionId: string;
  prepare(): Promise<void>;
  isAuthorized(signal?: AbortSignal): Promise<TelegramAuthorizedUser | null>;
  sendCode(phone: string, signal?: AbortSignal): Promise<TelegramSendCodeResult>;
  signIn(
    params: {
      phone: string;
      phoneCodeHash: string;
      phoneCode: string;
    },
    signal?: AbortSignal,
  ): Promise<TelegramAuthorizedUser>;
  getPasswordHint(signal?: AbortSignal): Promise<string | null>;
  checkPassword(
    password: string,
    signal?: AbortSignal,
  ): Promise<TelegramAuthorizedUser>;
  clearAuth(): Promise<void>;
  resolveChannel(
    channel: string | number,
    signal?: AbortSignal,
  ): Promise<TelegramResolvedChannel>;
  getHistoryPage(
    inputPeer: unknown,
    params: { limit: number; offsetId: number },
    signal?: AbortSignal,
  ): Promise<Message[]>;
  saveSession(): Promise<void>;
  verifyPersistedSession?(): Promise<void>;
  destroy(): Promise<void>;
}

export interface TelegramClientFactoryOptions {
  accountRef: string;
  apiId: number;
  apiHash: string;
  sessionDbPath: string;
  stateDir: string;
  /** Optional transport override (useful for offline tests). */
  transport?: TelegramTransport;
  /** Optional options forwarded to `NodeTcpTransport`. */
  transportOptions?: Omit<NodeTcpTransportOptions, 'onConnectError'>;
  /** Optional initial DC options override (useful for offline tests). */
  defaultDcs?: DcOptions;
  /** Bounded timeout (ms) for auth-stage network calls. Default: 30_000. */
  authTimeoutMs?: number;
  /** Bounded timeout (ms) for read-only RPC calls. Default: 30_000. */
  rpcTimeoutMs?: number;
}

export type TelegramClientFactory = (
  options: TelegramClientFactoryOptions,
) => TelegramClientAdapter;

export const AUTH_INVALIDATION_RPC_ERRORS = new Set<string>([
  'AUTH_KEY_UNREGISTERED',
  'AUTH_KEY_INVALID',
  'AUTH_KEY_PERM_EMPTY',
  'AUTH_KEY_DUPLICATED',
  'SESSION_REVOKED',
  'SESSION_EXPIRED',
  'USER_DEACTIVATED',
  'USER_DEACTIVATED_BAN',
  'ACTIVE_USER_REQUIRED',
]);

const ACCOUNT_FLOOD_RPC_ERRORS = new Set<string>([
  'FLOOD_WAIT_%d',
  'FLOOD_PREMIUM_WAIT_%d',
  'FLOOD_TEST_PHONE_WAIT_%d',
  'TAKEOUT_INIT_DELAY_%d',
  'PHONE_NUMBER_FLOOD',
  'PHONE_PASSWORD_FLOOD',
]);

const INVALID_QUERY_RPC_ERRORS = new Set<string>([
  'USERNAME_NOT_OCCUPIED',
  'USERNAME_INVALID',
  'CHANNEL_INVALID',
  'CHANNEL_ID_INVALID',
  'PEER_ID_INVALID',
  'CHAT_INVALID',
  'CHAT_ID_INVALID',
  'BROADCAST_ID_INVALID',
  'MSG_ID_INVALID',
  'OFFSET_INVALID',
]);

const CHANNEL_FORBIDDEN_RPC_ERRORS = new Set<string>([
  'CHANNEL_PRIVATE',
  'USER_BANNED_IN_CHANNEL',
  'CHAT_FORBIDDEN',
  'USER_NOT_PARTICIPANT',
  'BROADCAST_FORBIDDEN',
  'CHAT_RESTRICTED',
]);

const NETWORK_ERRNO_CODES = new Set<string>([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ECONNABORTED',
]);

export function isTelegramAuthInvalidationError(err: unknown): boolean {
  if (!tl.RpcError.is(err)) {
    return false;
  }
  return (
    AUTH_INVALIDATION_RPC_ERRORS.has(err.text) ||
    (err.code === tl.RpcError.UNAUTHORIZED &&
      err.text !== 'SESSION_PASSWORD_NEEDED')
  );
}

export function extractTelegramFloodSeconds(
  err: unknown,
  fallbackSeconds = 60,
): number {
  if (tl.RpcError.is(err)) {
    const withSeconds = err as tl.RpcError & { seconds?: unknown };
    if (
      typeof withSeconds.seconds === 'number' &&
      Number.isFinite(withSeconds.seconds) &&
      withSeconds.seconds >= 0
    ) {
      return Math.ceil(withSeconds.seconds);
    }
    const m = /_(\d+)$/.exec(err.text);
    if (m?.[1]) {
      const parsed = Number(m[1]);
      if (Number.isFinite(parsed) && parsed >= 0) {
        return Math.ceil(parsed);
      }
    }
  }
  return fallbackSeconds;
}

export interface ClassifiedTelegramError {
  result: RefreshError;
  invalidateSession: boolean;
  requiresConfirmation: boolean;
}

export function classifyTelegramError(
  err: unknown,
  extraSecrets: readonly string[] = [],
): ClassifiedTelegramError {
  const safeDetail = redactError(err, extraSecrets);

  if (tl.RpcError.is(err)) {
    if (
      ACCOUNT_FLOOD_RPC_ERRORS.has(err.text) ||
      (err.code === tl.RpcError.FLOOD && err.text !== 'SLOWMODE_WAIT_%d')
    ) {
      const retryAfter = extractTelegramFloodSeconds(err, 60);
      return {
        result: {
          type: 'error',
          code: 'limited',
          scope: 'account',
          retry_after_s: retryAfter,
          message: `Telegram 账号触发限流（${err.text}），请至少等待 ${retryAfter} 秒后再试`,
        },
        invalidateSession: false,
        requiresConfirmation: false,
      };
    }

    if (err.text === 'SLOWMODE_WAIT_%d') {
      const retryAfter = extractTelegramFloodSeconds(err, 30);
      return {
        result: {
          type: 'error',
          code: 'limited',
          scope: 'query',
          retry_after_s: retryAfter,
          message: `Telegram 频道触发慢速限制，请等待 ${retryAfter} 秒后再试`,
        },
        invalidateSession: false,
        requiresConfirmation: false,
      };
    }

    if (err.text === 'SESSION_PASSWORD_NEEDED') {
      return {
        result: {
          type: 'error',
          code: 'confirmation_required',
          scope: 'account',
          message: 'Telegram 账号需要完成两步验证密码确认，请前往“来源与账号”完成授权',
        },
        invalidateSession: false,
        requiresConfirmation: true,
      };
    }

    if (isTelegramAuthInvalidationError(err)) {
      return {
        result: {
          type: 'error',
          code: 'auth_required',
          scope: 'account',
          message: `Telegram 会话已失效（${err.text}），请前往“来源与账号”重新授权`,
        },
        invalidateSession: true,
        requiresConfirmation: false,
      };
    }

    if (INVALID_QUERY_RPC_ERRORS.has(err.text)) {
      return {
        result: {
          type: 'error',
          code: 'invalid_query',
          scope: 'query',
          message: `Telegram 频道标识无效或不存在（${err.text}）`,
        },
        invalidateSession: false,
        requiresConfirmation: false,
      };
    }

    if (CHANNEL_FORBIDDEN_RPC_ERRORS.has(err.text)) {
      return {
        result: {
          type: 'error',
          code: 'limited',
          scope: 'query',
          message: `无权读取该 Telegram 频道（${err.text}），请确认账号已加入该频道`,
        },
        invalidateSession: false,
        requiresConfirmation: false,
      };
    }

    if (
      err.code >= 500 ||
      err.text === 'Timeout' ||
      err.text === 'TIMEOUT' ||
      err.text === 'MSG_WAIT_TIMEOUT' ||
      err.text.startsWith('INTERDC_')
    ) {
      return {
        result: {
          type: 'error',
          code: 'unreachable',
          scope: 'account',
          message: `Telegram 服务暂时不可达（${err.text}）`,
        },
        invalidateSession: false,
        requiresConfirmation: false,
      };
    }

    return {
      result: {
        type: 'error',
        code: 'internal_error',
        scope: 'query',
        message: `Telegram API 返回错误（${err.code} ${err.text}）`,
      },
      invalidateSession: false,
      requiresConfirmation: false,
    };
  }

  if (err instanceof TelegramUnsupportedPeerError) {
    return {
      result: {
        type: 'error',
        code: 'invalid_query',
        scope: 'query',
        message: err.message,
      },
      invalidateSession: false,
      requiresConfirmation: false,
    };
  }

  if (err instanceof MtInvalidPeerTypeError) {
    return {
      result: {
        type: 'error',
        code: 'invalid_query',
        scope: 'query',
        message:
          '目标标识不是 Telegram 广播频道（不支持个人账号、机器人、私聊或群组），已拒绝读取消息',
      },
      invalidateSession: false,
      requiresConfirmation: false,
    };
  }

  if (err instanceof MtPeerNotFoundError || err instanceof MtArgumentError) {
    return {
      result: {
        type: 'error',
        code: 'invalid_query',
        scope: 'query',
        message: `无法解析 Telegram 频道：${safeDetail}`,
      },
      invalidateSession: false,
      requiresConfirmation: false,
    };
  }

  if (
    err instanceof MtTimeoutError ||
    err instanceof TransportError ||
    err instanceof TelegramTransportError
  ) {
    return {
      result: {
        type: 'error',
        code: 'unreachable',
        scope: 'account',
        message:
          err instanceof TelegramTransportError
            ? safeDetail
            : `Telegram 网络连接异常或超时：${safeDetail}`,
      },
      invalidateSession: false,
      requiresConfirmation: false,
    };
  }

  const errno = (err as NodeJS.ErrnoException | null)?.code;
  if (typeof errno === 'string' && NETWORK_ERRNO_CODES.has(errno)) {
    return {
      result: {
        type: 'error',
        code: 'unreachable',
        scope: 'account',
        message: `Telegram 网络不可达（${errno}）：${safeDetail}`,
      },
      invalidateSession: false,
      requiresConfirmation: false,
    };
  }

  return {
    result: {
      type: 'error',
      code: 'internal_error',
      scope: 'query',
      message: `Telegram 采集内部错误：${safeDetail}`,
    },
    invalidateSession: false,
    requiresConfirmation: false,
  };
}

/**
 * Production mtcute adapter using Option B:
 * `@mtcute/core@0.32.9` + `@mtcute/wasm@0.32.9` + `@fuman/node@0.0.24` + `NodeSqliteStorage` (`node:sqlite`).
 *
 * Strictly read-only for channel discovery:
 * - Never downloads media files.
 * - Never marks messages as read, sends posts, or mutates account profile.
 * - Uses `NodeTcpTransport`, supporting direct TCP or standard env-based `HTTP CONNECT` tunneling
 *   when `NODE_USE_ENV_PROXY=1`/`true` + `HTTPS_PROXY`/`HTTP_PROXY` (respecting `NO_PROXY`) are set.
 */
export class MtcuteTelegramClientAdapter implements TelegramClientAdapter {
  public readonly accountRef: string;
  public readonly connectionId: string;
  readonly #options: TelegramClientFactoryOptions;
  readonly #authTimeoutMs: number;
  readonly #rpcTimeoutMs: number;
  #storage!: NodeSqliteStorage;
  #baseClient!: BaseTelegramClient;
  #client!: TelegramClient;
  #lastTransportError: Error | null = null;
  #fatalTransportError: Error | null = null;
  #fatalAbortController = new AbortController();
  #destroyed = false;

  public constructor(options: TelegramClientFactoryOptions) {
    this.#options = options;
    this.accountRef = options.accountRef;
    this.connectionId = `telegram:${crypto.randomBytes(6).toString('hex')}`;
    this.#authTimeoutMs = options.authTimeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS;
    this.#rpcTimeoutMs = options.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
    this.#createClientStack();
  }

  public get storage(): NodeSqliteStorage {
    return this.#storage;
  }

  public get client(): TelegramClient {
    return this.#client;
  }

  #recordTransportError(err: Error, fatal: boolean): void {
    this.#lastTransportError = err;
    if (fatal && this.#fatalTransportError === null) {
      this.#fatalTransportError = err;
      if (!this.#fatalAbortController.signal.aborted) {
        this.#fatalAbortController.abort(err);
      }
    }
  }

  #createClientStack(): void {
    this.#lastTransportError = null;
    this.#fatalTransportError = null;
    this.#fatalAbortController = new AbortController();

    const storage = new NodeSqliteStorage(this.#options.sessionDbPath);
    const transport: TelegramTransport =
      this.#options.transport ??
      new NodeTcpTransport({
        ...this.#options.transportOptions,
        onConnectError: (err, fatal) => {
          this.#recordTransportError(err, fatal);
        },
      });

    const baseClient = new BaseTelegramClient({
      apiId: this.#options.apiId,
      apiHash: this.#options.apiHash,
      storage,
      storageOptions: { cleanup: false },
      crypto: new NodeWasmCryptoProvider(),
      transport,
      ...(this.#options.defaultDcs
        ? { defaultDcs: this.#options.defaultDcs }
        : {}),
      platform: new ShiomeNodePlatform(),
      disableUpdates: true,
      updates: false,
      reconnectionStrategy: ({ previousWait, lastError }) => {
        if (
          this.#destroyed ||
          this.#fatalTransportError !== null ||
          (lastError instanceof TelegramTransportError && lastError.fatal)
        ) {
          return false;
        }
        if (previousWait === null) {
          return 0;
        }
        if (previousWait === 0) {
          return 1_000;
        }
        if (previousWait >= 5_000) {
          return 5_000;
        }
        return Math.min(5_000, previousWait + 1_000);
      },
      network: {
        middlewares: networkMiddlewares.basic({
          floodWaiter: {
            maxWait: 0,
            maxRetries: 0,
            store: false,
          },
        }),
      },
    });

    const client = new TelegramClient({
      client: baseClient,
      disableUpdates: true,
    });

    baseClient.onError.add((err) => {
      if (err instanceof TelegramTransportError) {
        this.#recordTransportError(err, err.fatal);
      } else if (err instanceof Error && this.#lastTransportError === null) {
        this.#lastTransportError = err;
      }
    });

    baseClient.mt.onUsable.add(() => {
      this.#lastTransportError = null;
    });

    this.#storage = storage;
    this.#baseClient = baseClient;
    this.#client = client;
  }

  #scoped(signal?: AbortSignal, timeoutMs?: number): TelegramClient {
    return this.#client.withParams({
      ...(signal ? { abortSignal: signal } : {}),
      ...(timeoutMs !== undefined &&
      Number.isFinite(timeoutMs) &&
      timeoutMs > 0
        ? { timeout: timeoutMs }
        : {}),
      floodSleepThreshold: 0,
      maxRetryCount: 0,
    });
  }

  #makeTimeoutError(timeoutMs: number): MtTimeoutError {
    const timeoutErr = new MtTimeoutError(timeoutMs);
    if (this.#lastTransportError) {
      const detail = redactError(this.#lastTransportError, [
        this.#options.apiHash,
      ]);
      timeoutErr.message = `Telegram 请求超时（${timeoutMs}ms）；最近连接异常：${detail}`;
    } else {
      timeoutErr.message = `Telegram 请求超时（${timeoutMs}ms），请检查网络连接或系统代理配置`;
    }
    return timeoutErr;
  }

  async #runBoundedCall<T>(
    timeoutMs: number,
    callerSignal: AbortSignal | undefined,
    fn: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    throwIfAborted(callerSignal);
    if (this.#fatalTransportError) {
      throw this.#fatalTransportError;
    }

    const callCtrl = new AbortController();
    const fatalSignal = this.#fatalAbortController.signal;
    let settled = false;
    let timedOut = false;
    let fatalErr: Error | null = null;
    let timer: NodeJS.Timeout | undefined;

    return await new Promise<T>((resolve, reject) => {
      const cleanup = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        callerSignal?.removeEventListener('abort', onCallerAbort);
        fatalSignal.removeEventListener('abort', onFatalAbort);
      };

      const finishResolve = (value: T): void => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        resolve(value);
      };

      const finishReject = (err: unknown): void => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        reject(err);
      };

      const onCallerAbort = (): void => {
        callCtrl.abort(callerSignal?.reason);
        const abortErr = new Error('Operation aborted');
        abortErr.name = 'AbortError';
        finishReject(abortErr);
      };

      const onFatalAbort = (): void => {
        fatalErr =
          this.#fatalTransportError ??
          new TelegramTransportError('Telegram 传输配置无效，无法建立连接', {
            fatal: true,
          });
        callCtrl.abort(fatalErr);
        finishReject(fatalErr);
      };

      if (callerSignal) {
        if (callerSignal.aborted) {
          onCallerAbort();
          return;
        }
        callerSignal.addEventListener('abort', onCallerAbort, { once: true });
      }

      if (fatalSignal.aborted) {
        onFatalAbort();
        return;
      }
      fatalSignal.addEventListener('abort', onFatalAbort, { once: true });

      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timer = setTimeout(() => {
          timedOut = true;
          const timeoutErr = this.#makeTimeoutError(timeoutMs);
          callCtrl.abort(timeoutErr);
          finishReject(timeoutErr);
        }, timeoutMs);
        timer.unref?.();
      }

      Promise.resolve()
        .then(() => fn(callCtrl.signal))
        .then(
          (res) => {
            finishResolve(res);
          },
          (err) => {
            if (settled) {
              return;
            }
            if (fatalErr) {
              finishReject(fatalErr);
              return;
            }
            if (timedOut) {
              finishReject(this.#makeTimeoutError(timeoutMs));
              return;
            }
            if (callerSignal?.aborted) {
              const abortErr = new Error('Operation aborted');
              abortErr.name = 'AbortError';
              finishReject(abortErr);
              return;
            }
            if (this.#fatalTransportError) {
              finishReject(this.#fatalTransportError);
              return;
            }
            finishReject(err);
          },
        );
    });
  }

  #getActivePrimaryDcs(): DcOptions {
    const network = this.#baseClient.mt.network as unknown as {
      _primaryDc?: { _dcs?: DcOptions };
    };
    return network._primaryDc?._dcs ?? this.#baseClient.mt._defaultDcs;
  }

  async #ensurePrimaryDcStored(): Promise<DcOptions> {
    const activeDcs = this.#getActivePrimaryDcs();
    const existingMain = this.#storage.kv.get('dc_main');
    const existingParsed = existingMain
      ? parseBasicDcOption(existingMain)
      : null;

    if (
      !existingParsed ||
      existingParsed.id !== activeDcs.main.id ||
      existingParsed.ipAddress !== activeDcs.main.ipAddress ||
      existingParsed.port !== activeDcs.main.port
    ) {
      await this.#baseClient.mt.storage.dcs.store(activeDcs);
      this.#storage.driver.save();

      // Defense-in-depth: if DefaultDcsService._cached hid an empty kv table, write dc_main directly
      if (!this.#storage.kv.get('dc_main')) {
        this.#storage.kv.set(
          'dc_main',
          serializeBasicDcOption(activeDcs.main),
        );
        if (activeDcs.media !== activeDcs.main) {
          this.#storage.kv.set(
            'dc_media',
            serializeBasicDcOption(activeDcs.media),
          );
        } else {
          this.#storage.kv.delete('dc_media');
        }
        this.#storage.driver.save();
      }
    }

    return activeDcs;
  }

  public async prepare(): Promise<void> {
    await this.#client.prepare();
  }

  public async isAuthorized(
    signal?: AbortSignal,
  ): Promise<TelegramAuthorizedUser | null> {
    throwIfAborted(signal);
    if (this.#storage.isLoaded() && !this.#baseClient.isConnected) {
      const activeDcs = this.#getActivePrimaryDcs();
      const storedKey = this.#storage.authKeys.get(activeDcs.main.id);
      if (!storedKey || storedKey.byteLength < MIN_AUTH_KEY_BYTES) {
        return null;
      }
    }
    return await this.#runBoundedCall(
      this.#authTimeoutMs,
      signal,
      async (callSignal) => {
        try {
          const me = await this.#scoped(
            callSignal,
            this.#authTimeoutMs,
          ).getMe();
          return {
            userId: me.id,
            username: me.username ?? null,
          };
        } catch (err) {
          if (isTelegramAuthInvalidationError(err)) {
            return null;
          }
          throw err;
        }
      },
    );
  }

  public async sendCode(
    phone: string,
    signal?: AbortSignal,
  ): Promise<TelegramSendCodeResult> {
    return await this.#runBoundedCall(
      this.#authTimeoutMs,
      signal,
      async (callSignal) => {
        const res = await this.#scoped(
          callSignal,
          this.#authTimeoutMs,
        ).sendCode({
          phone,
          abortSignal: callSignal,
        });
        if (res instanceof User) {
          return {
            kind: 'already_authorized',
            userId: res.id,
            username: res.username ?? null,
          };
        }
        return {
          kind: 'code_sent',
          phoneCodeHash: res.phoneCodeHash,
          deliveryType: res.type,
          length: res.length,
          timeout: res.timeout,
        };
      },
    );
  }

  public async signIn(
    params: {
      phone: string;
      phoneCodeHash: string;
      phoneCode: string;
    },
    signal?: AbortSignal,
  ): Promise<TelegramAuthorizedUser> {
    return await this.#runBoundedCall(
      this.#authTimeoutMs,
      signal,
      async (callSignal) => {
        const user = await this.#scoped(
          callSignal,
          this.#authTimeoutMs,
        ).signIn({
          phone: params.phone,
          phoneCodeHash: params.phoneCodeHash,
          phoneCode: params.phoneCode,
          abortSignal: callSignal,
        });
        return {
          userId: user.id,
          username: user.username ?? null,
        };
      },
    );
  }

  public async getPasswordHint(signal?: AbortSignal): Promise<string | null> {
    return await this.#runBoundedCall(
      this.#authTimeoutMs,
      signal,
      async (callSignal) =>
        await this.#scoped(
          callSignal,
          this.#authTimeoutMs,
        ).getPasswordHint(),
    );
  }

  public async checkPassword(
    password: string,
    signal?: AbortSignal,
  ): Promise<TelegramAuthorizedUser> {
    return await this.#runBoundedCall(
      this.#authTimeoutMs,
      signal,
      async (callSignal) => {
        const user = await this.#scoped(
          callSignal,
          this.#authTimeoutMs,
        ).checkPassword({
          password,
          abortSignal: callSignal,
        });
        return {
          userId: user.id,
          username: user.username ?? null,
        };
      },
    );
  }

  public async clearAuth(): Promise<void> {
    if (this.#destroyed) {
      throw new Error('Telegram 客户端已销毁，无法重置会话');
    }
    if (this.#baseClient.isConnected) {
      await this.#client.notifyLoggedOut().catch(() => {
        // Ignore logout notification error while tearing down stale/revoked session
      });
    }
    try {
      await this.#client.destroy();
    } catch {
      // Best-effort teardown so in-memory _primaryDc auth keys and DefaultDcsService cache are completely dropped
    }
    if (this.#options.sessionDbPath !== ':memory:') {
      for (const suffix of ['', '-wal', '-shm']) {
        try {
          fs.rmSync(`${this.#options.sessionDbPath}${suffix}`, { force: true });
        } catch {
          // Ignore absent companion files
        }
      }
    }
    this.#createClientStack();
    await this.#client.prepare();
  }

  public async resolveChannel(
    channel: string | number,
    signal?: AbortSignal,
  ): Promise<TelegramResolvedChannel> {
    return await this.#runBoundedCall(
      this.#rpcTimeoutMs,
      signal,
      async (callSignal) => {
        const scoped = this.#scoped(callSignal, this.#rpcTimeoutMs);

        let inputPeer: tl.TypeInputPeer;
        try {
          inputPeer = await scoped.resolvePeer(channel);
        } catch (err) {
          if (
            typeof channel === 'number' &&
            err instanceof MtPeerNotFoundError
          ) {
            // Cold peer cache after fresh login/restart: warm unarchived dialogs first (read-only, bounded)
            for await (const _dialog of scoped.iterDialogs({ limit: 200 })) {
              throwIfAborted(callSignal);
            }
            try {
              inputPeer = await scoped.resolvePeer(channel);
            } catch (retryErr) {
              if (retryErr instanceof MtPeerNotFoundError) {
                // Fallback: warm archived dialogs in case the private broadcast channel is archived
                for await (const _dialog of scoped.iterDialogs({
                  limit: 200,
                  archived: 'only',
                })) {
                  throwIfAborted(callSignal);
                }
                inputPeer = await scoped.resolvePeer(channel);
              } else {
                throw retryErr;
              }
            }
          } else {
            throw err;
          }
        }

        // Reject non-channel input peers immediately BEFORE fetching full entity or reading any history
        if (
          inputPeer._ === 'inputPeerUser' ||
          inputPeer._ === 'inputPeerSelf' ||
          inputPeer._ === 'inputPeerUserFromMessage'
        ) {
          let kind: 'user' | 'bot' = 'user';
          try {
            const peerIdGuess =
              inputPeer._ === 'inputPeerSelf'
                ? null
                : getMarkedPeerId(inputPeer);
            if (peerIdGuess !== null) {
              const cached = await this.#client.storage.peers.getCompleteById(
                peerIdGuess,
              );
              if (cached?._ === 'user' && cached.bot) {
                kind = 'bot';
              }
            }
          } catch {
            // Keep conservative 'user' classification
          }
          throw new TelegramUnsupportedPeerError(kind);
        }

        if (inputPeer._ === 'inputPeerChat') {
          throw new TelegramUnsupportedPeerError('group');
        }

        if (
          inputPeer._ !== 'inputPeerChannel' &&
          inputPeer._ !== 'inputPeerChannelFromMessage'
        ) {
          throw new TelegramUnsupportedPeerError('unknown');
        }

        // Fetch authoritative full channel entity to reject supergroups/megagroups/gigagroups/monoforums
        // strictly BEFORE calling messages.getHistory.
        const chat = await scoped.getChat(inputPeer);
        const verifiedChannel = assertBroadcastChannelEntity(chat.raw);

        const peerId = getMarkedPeerId(inputPeer);
        const username =
          chat.username ??
          (typeof channel === 'string' ? channel.replace(/^@/, '') : null);
        const title = verifiedChannel.title ?? chat.title ?? null;

        return {
          peerId,
          markedId: String(peerId),
          title,
          username,
          inputPeer,
          entityKind: 'broadcast_channel',
          rawEntity: verifiedChannel,
        };
      },
    );
  }

  public async getHistoryPage(
    inputPeer: unknown,
    params: { limit: number; offsetId: number },
    signal?: AbortSignal,
  ): Promise<Message[]> {
    return await this.#runBoundedCall(
      this.#rpcTimeoutMs,
      signal,
      async (callSignal) => {
        const page = await this.#scoped(
          callSignal,
          this.#rpcTimeoutMs,
        ).getHistory(inputPeer as tl.TypeInputPeer, {
          limit: params.limit,
          offset: { id: params.offsetId, date: 0 },
          reverse: false,
        });
        return Array.from(page);
      },
    );
  }

  public async saveSession(): Promise<void> {
    if (!this.#storage.isLoaded()) {
      return;
    }
    const activeDcs = this.#getActivePrimaryDcs();
    const primaryKey = this.#storage.authKeys.get(activeDcs.main.id);
    if (primaryKey && primaryKey.byteLength >= MIN_AUTH_KEY_BYTES) {
      await this.#ensurePrimaryDcStored();
    }
    this.#storage.driver.save();
    this.#storage.checkpoint();
  }

  public async verifyPersistedSession(): Promise<void> {
    if (!this.#storage.isLoaded()) {
      throw new Error('Telegram 会话存储未加载，无法确认会话已持久化');
    }

    const activeDcs = this.#getActivePrimaryDcs();
    const authKey = this.#storage.authKeys.get(activeDcs.main.id);
    if (!authKey || authKey.byteLength < MIN_AUTH_KEY_BYTES) {
      throw new Error(
        `Telegram 主数据中心（DC ${activeDcs.main.id}）会话密钥尚未写入本地会话库，已拒绝标记就绪`,
      );
    }

    await this.#ensurePrimaryDcStored();
    this.#storage.driver.save();
    this.#storage.checkpoint();

    const storedMain = this.#storage.kv.get('dc_main');
    const parsedMain = storedMain ? parseBasicDcOption(storedMain) : null;
    if (!parsedMain || parsedMain.id !== activeDcs.main.id) {
      throw new Error(
        `Telegram 主数据中心信息（dc_main）未正确落盘（期望 DC ${activeDcs.main.id}）`,
      );
    }

    if (this.#options.sessionDbPath === ':memory:') {
      return;
    }

    if (!fs.existsSync(this.#options.sessionDbPath)) {
      throw new Error('Telegram 本地会话文件不存在，无法确认持久化状态');
    }

    // Independent read-only reopen verifies committed SQLite rows survive process restart
    const reader = new DatabaseSync(this.#options.sessionDbPath, {
      readOnly: true,
    });
    try {
      const dcRow = reader
        .prepare("SELECT value FROM key_value WHERE key = 'dc_main'")
        .get() as { value?: unknown } | undefined;
      const dcBlob = dcRow?.value;
      const diskDc =
        dcBlob instanceof Uint8Array ? parseBasicDcOption(dcBlob) : null;
      if (!diskDc || diskDc.id !== activeDcs.main.id) {
        throw new Error(
          `独立只读校验失败：磁盘会话库缺少有效 dc_main（期望 DC ${activeDcs.main.id}）`,
        );
      }

      const keyRow = reader
        .prepare('SELECT key FROM auth_keys WHERE dc = ?')
        .get(activeDcs.main.id) as { key?: unknown } | undefined;
      const keyBlob = keyRow?.key;
      if (
        !(keyBlob instanceof Uint8Array) ||
        keyBlob.byteLength < MIN_AUTH_KEY_BYTES
      ) {
        throw new Error(
          `独立只读校验失败：磁盘会话库缺少有效 auth_keys（DC ${activeDcs.main.id}）`,
        );
      }
    } finally {
      reader.close();
    }
  }

  public async destroy(): Promise<void> {
    if (this.#destroyed) {
      return;
    }
    this.#destroyed = true;
    try {
      if (this.#storage.isLoaded()) {
        this.#storage.driver.save();
        this.#storage.checkpoint();
      }
    } catch {
      // Best-effort flush before teardown
    }
    await this.#client.destroy();
  }
}

export function createMtcuteTelegramClientAdapter(
  options: TelegramClientFactoryOptions,
): TelegramClientAdapter {
  return new MtcuteTelegramClientAdapter(options);
}
