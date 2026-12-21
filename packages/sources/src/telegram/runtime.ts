import fs from 'node:fs';
import path from 'node:path';
import {
  validateQueryParams,
  type AuthStep,
  type EntryItem,
  type RefreshInput,
  type RefreshResult,
  type SourceAuthCancelInput,
  type SourceAuthStartInput,
  type SourceAuthSubmitInput,
  type SourceContextBase,
  type SourceRefreshContext,
  type SourceRuntime,
  type TelegramRawMessageBatchItem,
} from '@shiome/shared';
import { tl } from '@mtcute/core';
import { LocalCredentialStore, redactError } from '../shared/credentials.js';
import { throwIfAborted } from '../utils.js';
import {
  TelegramAccountCredentialsSchema,
  assertBroadcastChannelEntity,
  classifyTelegramError,
  createMtcuteTelegramClientAdapter,
  describeUnsupportedTelegramPeer,
  extractTelegramFloodSeconds,
  type TelegramAccountCredentials,
  type TelegramClientAdapter,
  type TelegramClientFactory,
} from './client.js';
import {
  TELEGRAM_SOURCE_DESCRIPTOR,
  TELEGRAM_SOURCE_ID,
  parseTelegramChannelIdentifier,
} from './descriptor.js';
import {
  extractTelegramRawMessage,
  extractTelegramSignals,
  parseTelegramSignals,
} from './parser.js';

const DEFAULT_AUTH_TTL_MS = 5 * 60 * 1000;
const API_HASH_RE = /^[0-9a-f]{32}$/i;

type TelegramAuthStage =
  | 'api_id'
  | 'api_hash'
  | 'phone'
  | 'code'
  | '2fa_password';

export interface ManagedTelegramAccount {
  readonly accountRef: string;
  readonly adapter: TelegramClientAdapter;
  readonly credentials: TelegramAccountCredentials;
  readonly sessionDbPath: string;
  verified: boolean;
  activeRefreshes: number;
  reuseCount: number;
}

interface PendingTelegramAuth {
  sessionId: string;
  accountRef: string;
  stage: TelegramAuthStage;
  apiId?: number;
  apiHash?: string;
  phone?: string;
  phoneCodeHash?: string;
  deliveryType?: string;
  adapter?: TelegramClientAdapter;
  /** True if this pending session created a temporary adapter not yet in `accounts`. */
  ownsAdapter: boolean;
  createdAt: number;
  expiresAt: number;
  abortController: AbortController;
}

export interface TelegramRuntimeOptions {
  sourceId?: string;
  clientFactory?: TelegramClientFactory;
  authTtlMs?: number;
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

function parseTelegramCheckpoint(
  checkpoint: Record<string, unknown> | null,
): { ok: true; afterId: number | null } | { ok: false; message: string } {
  if (checkpoint === null) {
    return { ok: true, afterId: null };
  }
  const rawAfterId = checkpoint.after_id;
  if (typeof rawAfterId !== 'string' || !/^\d+$/.test(rawAfterId)) {
    return {
      ok: false,
      message: 'Telegram 无法识别旧进度格式（缺少有效的数字字符串 after_id）',
    };
  }
  const parsed = Number(rawAfterId);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    return {
      ok: false,
      message: 'Telegram 进度 after_id 超出有效安全整数范围',
    };
  }
  return { ok: true, afterId: parsed };
}

function normalizePhoneInput(raw: string): string | null {
  const trimmed = raw.trim();
  if (!/^\+?[0-9\s\-()]{6,28}$/.test(trimmed)) {
    return null;
  }
  const digits = trimmed.replace(/\D/g, '');
  if (digits.length < 6 || digits.length > 16) {
    return null;
  }
  return `+${digits}`;
}

function describeDeliveryType(deliveryType: string): string {
  switch (deliveryType) {
    case 'app':
      return 'Telegram 客户端消息';
    case 'sms':
      return '短信（SMS）';
    case 'sms_word':
      return '短信秘密词（SMS Word）';
    case 'sms_phrase':
      return '短信秘密短语（SMS Phrase）';
    case 'fragment':
      return 'Fragment 平台（请前往 fragment.com 查看验证码）';
    case 'call':
      return '语音来电';
    case 'flash_call':
    case 'missed_call':
      return '来电号码';
    case 'email':
      return '绑定邮箱';
    default:
      return deliveryType;
  }
}

function getUnsupportedDeliveryMessage(deliveryType: string): string | null {
  switch (deliveryType) {
    case 'email_required':
      return 'Telegram 要求先为该账号设置登录邮箱（SetUpEmailRequired），当前无可用验证码；请先在官方 Telegram 客户端完成登录邮箱配置后再重新发起授权';
    case 'firebase':
      return 'Telegram 返回了仅限移动端应用完成的 Firebase 短信验证挑战（firebase），当前服务无法直接接收此类验证码；请先在官方 Telegram 客户端保持登录以接收站内验证码，或稍后重试';
    default:
      return null;
  }
}

export class TelegramSourceRuntime implements SourceRuntime {
  public readonly id: string;
  readonly #clientFactory: TelegramClientFactory;
  readonly #authTtlMs: number;
  readonly #accounts = new Map<string, ManagedTelegramAccount>();
  readonly #accountInitInFlight = new Map<
    string,
    Promise<ManagedTelegramAccount>
  >();
  readonly #pendingAuth = new Map<string, PendingTelegramAuth>();

  public constructor(options: TelegramRuntimeOptions = {}) {
    this.id = options.sourceId ?? TELEGRAM_SOURCE_ID;
    this.#clientFactory =
      options.clientFactory ?? createMtcuteTelegramClientAdapter;
    this.#authTtlMs = options.authTtlMs ?? DEFAULT_AUTH_TTL_MS;
  }

  public getManagedAccount(
    accountRef: string,
  ): ManagedTelegramAccount | undefined {
    return this.#accounts.get(accountRef);
  }

  #getCredentialStore(stateDir: string): LocalCredentialStore {
    return new LocalCredentialStore(stateDir);
  }

  #getSessionDbPath(stateDir: string, accountRef: string): string {
    const store = this.#getCredentialStore(stateDir);
    const sessionDir = store.ensureSessionDir(this.id, accountRef);
    return path.join(sessionDir, 'session.db');
  }

  #readCredentials(
    stateDir: string,
    accountRef: string,
  ): TelegramAccountCredentials | null {
    const store = this.#getCredentialStore(stateDir);
    return store.read(this.id, accountRef, TelegramAccountCredentialsSchema);
  }

  #writeCredentials(
    stateDir: string,
    accountRef: string,
    creds: TelegramAccountCredentials,
  ): void {
    const store = this.#getCredentialStore(stateDir);
    store.write(this.id, accountRef, creds);
  }

  #deleteCredentials(stateDir: string, accountRef: string): void {
    const store = this.#getCredentialStore(stateDir);
    store.delete(this.id, accountRef);
  }

  #formatAuthError(
    prefix: string,
    err: unknown,
    extraSecrets: readonly string[],
  ): string {
    const classified = classifyTelegramError(err, extraSecrets);
    if (classified.result.code === 'unreachable') {
      return `${prefix}：${classified.result.message}`;
    }
    const safeMsg = redactError(err, extraSecrets);
    return `${prefix}：${safeMsg}`;
  }

  async #disposePendingAuth(
    sessionId: string,
    abortReason = '授权会话已结束',
  ): Promise<void> {
    const pending = this.#pendingAuth.get(sessionId);
    if (!pending) {
      return;
    }
    this.#pendingAuth.delete(sessionId);
    if (!pending.abortController.signal.aborted) {
      pending.abortController.abort(abortReason);
    }
    if (pending.adapter && pending.ownsAdapter) {
      try {
        await pending.adapter.destroy();
      } catch {
        // Best-effort cleanup of uncommitted auth client
      }
    }
  }

  async #cleanupExpiredAuth(): Promise<void> {
    const now = Date.now();
    const expiredIds: string[] = [];
    for (const [sessionId, pending] of this.#pendingAuth.entries()) {
      if (now > pending.expiresAt) {
        expiredIds.push(sessionId);
      }
    }
    for (const id of expiredIds) {
      await this.#disposePendingAuth(id, '授权会话已超时');
    }
  }

  #buildApiIdStep(
    sessionId: string,
    accountRef: string,
    expiresAt: number,
    error?: string,
  ): AuthStep {
    return {
      session_id: sessionId,
      source_id: this.id,
      account_ref: accountRef,
      status: 'pending_input',
      step_id: 'api_id',
      input_type: 'text',
      prompt: `请输入你为 Shiome 申请的 Telegram API ID（账号「${accountRef}」）。`,
      input_label: 'Telegram API ID',
      input_placeholder: '例如 12345678（纯正整数）',
      hint: '前往 my.telegram.org 为 Shiome 创建独立应用获取 api_id 与 api_hash，请勿共用其他工具的会话文件。',
      ...(error ? { error } : {}),
      expires_at: expiresAt,
    };
  }

  #buildApiHashStep(
    sessionId: string,
    accountRef: string,
    expiresAt: number,
    error?: string,
  ): AuthStep {
    return {
      session_id: sessionId,
      source_id: this.id,
      account_ref: accountRef,
      status: 'pending_input',
      step_id: 'api_hash',
      input_type: 'password',
      prompt: `请输入对应的 Telegram API Hash（仅以 0600 权限保存在本机状态目录，不写入业务库）。`,
      input_label: 'Telegram API Hash',
      input_placeholder: '32 位十六进制字符串',
      hint: '来自 my.telegram.org 的 32 位十六进制 api_hash，输入内容会被遮罩且不会回显。',
      ...(error ? { error } : {}),
      expires_at: expiresAt,
    };
  }

  #buildPhoneStep(
    sessionId: string,
    accountRef: string,
    expiresAt: number,
    reusingSavedApi: boolean,
    error?: string,
  ): AuthStep {
    return {
      session_id: sessionId,
      source_id: this.id,
      account_ref: accountRef,
      status: 'pending_input',
      step_id: 'phone',
      input_type: 'text',
      prompt: `请输入账号「${accountRef}」绑定的国际格式手机号以发送登录验证码。`,
      input_label: '国际格式手机号',
      input_placeholder: '+8613800138000',
      hint: reusingSavedApi
        ? '已复用本机保存的 api_id / api_hash；如需重设应用凭据，可输入 reset 返回上一步。'
        : '需包含国家区号（如 +86... / +1...）。',
      ...(error ? { error } : {}),
      expires_at: expiresAt,
    };
  }

  #buildCodeStep(
    sessionId: string,
    accountRef: string,
    expiresAt: number,
    hint: string,
    error?: string,
  ): AuthStep {
    return {
      session_id: sessionId,
      source_id: this.id,
      account_ref: accountRef,
      status: 'pending_input',
      step_id: 'code',
      input_type: 'text',
      prompt: `请输入发送到账号「${accountRef}」的 Telegram 登录验证码。`,
      input_label: '登录验证码',
      input_placeholder: '请输入收到的数字验证码',
      hint,
      ...(error ? { error } : {}),
      expires_at: expiresAt,
    };
  }

  #build2faStep(
    sessionId: string,
    accountRef: string,
    expiresAt: number,
    passwordHint: string | null,
    error?: string,
  ): AuthStep {
    return {
      session_id: sessionId,
      source_id: this.id,
      account_ref: accountRef,
      status: 'confirmation_required',
      step_id: '2fa_password',
      input_type: 'password',
      prompt: `账号「${accountRef}」已开启两步验证（2FA），请输入云端密码完成授权。`,
      input_label: '两步验证密码',
      input_placeholder: '输入 Telegram 两步验证密码',
      hint: passwordHint
        ? `密码提示：${passwordHint}（密码仅用于当次 SRP 验证，不落盘、不回显）`
        : '密码仅用于当次 SRP 验证，绝不写入业务库或日志。',
      ...(error ? { error } : {}),
      expires_at: expiresAt,
    };
  }

  async #finalizePendingAuth(
    pending: PendingTelegramAuth,
    ctx: SourceContextBase,
    prompt: string,
  ): Promise<AuthStep> {
    if (!pending.adapter || !pending.apiId || !pending.apiHash) {
      throw new Error('授权内部状态不完整');
    }

    await pending.adapter.saveSession();
    if (pending.adapter.verifyPersistedSession) {
      await pending.adapter.verifyPersistedSession();
    }

    const credentials: TelegramAccountCredentials = {
      api_id: pending.apiId,
      api_hash: pending.apiHash,
      updated_at: Date.now(),
    };
    this.#writeCredentials(ctx.stateDir, pending.accountRef, credentials);

    const existing = this.#accounts.get(pending.accountRef);
    if (existing && existing.adapter !== pending.adapter) {
      try {
        await existing.adapter.destroy();
      } catch {
        // Ignore stale adapter destroy error
      }
    }

    const sessionDbPath = this.#getSessionDbPath(
      ctx.stateDir,
      pending.accountRef,
    );
    this.#accounts.set(pending.accountRef, {
      accountRef: pending.accountRef,
      adapter: pending.adapter,
      credentials,
      sessionDbPath,
      verified: true,
      activeRefreshes: 0,
      reuseCount: 0,
    });

    pending.ownsAdapter = false;
    this.#pendingAuth.delete(pending.sessionId);
    ctx.reportAccountStatus(pending.accountRef, 'ready');

    return {
      session_id: pending.sessionId,
      source_id: this.id,
      account_ref: pending.accountRef,
      status: 'ready',
      step_id: 'ready',
      prompt,
    };
  }

  public async authStart(
    input: SourceAuthStartInput,
    ctx: SourceContextBase,
  ): Promise<AuthStep> {
    await this.#cleanupExpiredAuth();

    // Validate safe accountRef early before storing any state
    this.#getCredentialStore(ctx.stateDir).getSafeAccountKey(input.account_ref);

    // Replace any stale session with the same session_id
    if (this.#pendingAuth.has(input.session_id)) {
      await this.#disposePendingAuth(input.session_id, '重新发起授权');
    }

    const now = Date.now();
    const expiresAt = now + this.#authTtlMs;
    const savedCreds = this.#readCredentials(ctx.stateDir, input.account_ref);
    const forceReset = input.input?.trim().toLowerCase() === 'reset';

    if (savedCreds && !forceReset) {
      this.#pendingAuth.set(input.session_id, {
        sessionId: input.session_id,
        accountRef: input.account_ref,
        stage: 'phone',
        apiId: savedCreds.api_id,
        apiHash: savedCreds.api_hash,
        ownsAdapter: false,
        createdAt: now,
        expiresAt,
        abortController: new AbortController(),
      });
      return this.#buildPhoneStep(
        input.session_id,
        input.account_ref,
        expiresAt,
        true,
      );
    }

    this.#pendingAuth.set(input.session_id, {
      sessionId: input.session_id,
      accountRef: input.account_ref,
      stage: 'api_id',
      ownsAdapter: false,
      createdAt: now,
      expiresAt,
      abortController: new AbortController(),
    });
    return this.#buildApiIdStep(input.session_id, input.account_ref, expiresAt);
  }

  public async authSubmit(
    input: SourceAuthSubmitInput,
    ctx: SourceContextBase,
  ): Promise<AuthStep> {
    const pending = this.#pendingAuth.get(input.session_id);
    if (!pending || pending.accountRef !== input.account_ref) {
      return {
        session_id: input.session_id,
        source_id: this.id,
        account_ref: input.account_ref,
        status: 'expired',
        error: '授权会话不存在或已结束，请重新发起授权',
      };
    }

    if (Date.now() > pending.expiresAt) {
      await this.#disposePendingAuth(input.session_id, '授权会话已超时');
      return {
        session_id: input.session_id,
        source_id: this.id,
        account_ref: input.account_ref,
        status: 'expired',
        error: '授权会话已超时，请重新发起授权',
      };
    }

    const submitted = input.input.trim();
    const signal = pending.abortController.signal;

    switch (pending.stage) {
      case 'api_id': {
        if (!/^\d{1,10}$/.test(submitted)) {
          return this.#buildApiIdStep(
            input.session_id,
            input.account_ref,
            pending.expiresAt,
            'API ID 必须是正整数（例如 12345678）',
          );
        }
        const parsedId = Number(submitted);
        if (
          !Number.isSafeInteger(parsedId) ||
          parsedId < 1 ||
          parsedId > 2_147_483_647
        ) {
          return this.#buildApiIdStep(
            input.session_id,
            input.account_ref,
            pending.expiresAt,
            'API ID 超出 32 位正整数有效范围',
          );
        }
        pending.apiId = parsedId;
        pending.stage = 'api_hash';
        pending.expiresAt = Date.now() + this.#authTtlMs;
        return this.#buildApiHashStep(
          input.session_id,
          input.account_ref,
          pending.expiresAt,
        );
      }

      case 'api_hash': {
        if (!API_HASH_RE.test(submitted)) {
          return this.#buildApiHashStep(
            input.session_id,
            input.account_ref,
            pending.expiresAt,
            'API Hash 格式无效，需为 32 位十六进制字符',
          );
        }
        pending.apiHash = submitted.toLowerCase();
        if (pending.apiId !== undefined) {
          this.#writeCredentials(ctx.stateDir, input.account_ref, {
            api_id: pending.apiId,
            api_hash: pending.apiHash,
            updated_at: Date.now(),
          });
        }
        pending.stage = 'phone';
        pending.expiresAt = Date.now() + this.#authTtlMs;
        return this.#buildPhoneStep(
          input.session_id,
          input.account_ref,
          pending.expiresAt,
          false,
        );
      }

      case 'phone': {
        if (submitted.toLowerCase() === 'reset') {
          if (pending.adapter && pending.ownsAdapter) {
            await pending.adapter.destroy().catch(() => {});
            pending.adapter = undefined;
            pending.ownsAdapter = false;
          }
          pending.stage = 'api_id';
          pending.apiId = undefined;
          pending.apiHash = undefined;
          pending.expiresAt = Date.now() + this.#authTtlMs;
          return this.#buildApiIdStep(
            input.session_id,
            input.account_ref,
            pending.expiresAt,
          );
        }

        const normalizedPhone = normalizePhoneInput(submitted);
        if (!normalizedPhone) {
          return this.#buildPhoneStep(
            input.session_id,
            input.account_ref,
            pending.expiresAt,
            false,
            '手机号格式无效，请使用含区号的国际格式（例如 +8613800138000）',
          );
        }

        if (!pending.apiId || !pending.apiHash) {
          pending.stage = 'api_id';
          return this.#buildApiIdStep(
            input.session_id,
            input.account_ref,
            pending.expiresAt,
            '缺少应用凭据，请重新填写 API ID',
          );
        }

        // Reuse or create adapter for this account. Close existing active adapter only after clearing stale session cleanly.
        const sessionDbPath = this.#getSessionDbPath(
          ctx.stateDir,
          input.account_ref,
        );
        const existingManaged = this.#accounts.get(input.account_ref);
        let adapter: TelegramClientAdapter;
        if (
          existingManaged &&
          existingManaged.credentials.api_id === pending.apiId &&
          existingManaged.credentials.api_hash === pending.apiHash &&
          existingManaged.activeRefreshes === 0
        ) {
          adapter = existingManaged.adapter;
          pending.ownsAdapter = false;
        } else {
          // Tear down stale connection on the same SQLite DB before opening a new one
          if (existingManaged && existingManaged.activeRefreshes === 0) {
            await this.closeAccount(input.account_ref);
          }
          if (pending.adapter && pending.ownsAdapter) {
            await pending.adapter.destroy().catch(() => {});
          }
          adapter = this.#clientFactory({
            accountRef: input.account_ref,
            apiId: pending.apiId,
            apiHash: pending.apiHash,
            sessionDbPath,
            stateDir: ctx.stateDir,
          });
          pending.ownsAdapter = true;
        }
        pending.adapter = adapter;

        const hasExistingSession =
          !pending.ownsAdapter || fs.existsSync(sessionDbPath);

        try {
          await adapter.prepare();
          if (hasExistingSession) {
            // If an existing local session is unauthorized/revoked (returns null),
            // cleanly destroy & rebuild the client/session DB before sendCode.
            // Network or flood errors propagate rather than wiping valid keys.
            const existingUser = await adapter.isAuthorized(signal);
            if (!existingUser) {
              await adapter.clearAuth();
            }
          }
          const sent = await adapter.sendCode(normalizedPhone, signal);
          if (sent.kind === 'already_authorized') {
            return await this.#finalizePendingAuth(
              pending,
              ctx,
              'Telegram 账号会话有效，已完成授权并可刷新订阅频道。',
            );
          }

          const unsupportedReason = getUnsupportedDeliveryMessage(
            sent.deliveryType,
          );
          if (unsupportedReason || !sent.phoneCodeHash) {
            await this.#disposePendingAuth(
              input.session_id,
              '不支持的验证码投递方式',
            );
            return {
              session_id: input.session_id,
              source_id: this.id,
              account_ref: input.account_ref,
              status: 'failed',
              error:
                unsupportedReason ??
                `Telegram 返回了当前无法交互输入的验证方式（${sent.deliveryType || 'unknown'}），请检查账号安全设置后重试`,
            };
          }

          pending.phone = normalizedPhone;
          pending.phoneCodeHash = sent.phoneCodeHash;
          pending.deliveryType = sent.deliveryType;
          pending.stage = 'code';
          pending.expiresAt = Date.now() + this.#authTtlMs;

          const lengthHint =
            sent.length && sent.length > 0 ? `（通常为 ${sent.length} 位）` : '';
          const hint = `验证码已通过 ${describeDeliveryType(sent.deliveryType)} 发送${lengthHint}，请直接输入收到的验证码。`;
          return this.#buildCodeStep(
            input.session_id,
            input.account_ref,
            pending.expiresAt,
            hint,
          );
        } catch (err) {
          if (signal.aborted || isAbortError(err)) {
            await this.#disposePendingAuth(input.session_id, '授权已取消');
            return {
              session_id: input.session_id,
              source_id: this.id,
              account_ref: input.account_ref,
              status: 'cancelled',
              prompt: '已取消本次授权操作。',
            };
          }

          if (tl.RpcError.is(err)) {
            if (err.text === 'SESSION_PASSWORD_NEEDED') {
              const hint = await adapter
                .getPasswordHint(signal)
                .catch(() => null);
              pending.stage = '2fa_password';
              pending.expiresAt = Date.now() + this.#authTtlMs;
              ctx.reportAccountStatus(
                input.account_ref,
                'confirmation_required',
                '需要输入 Telegram 两步验证密码',
              );
              return this.#build2faStep(
                input.session_id,
                input.account_ref,
                pending.expiresAt,
                hint,
              );
            }
            if (
              err.text === 'API_ID_INVALID' ||
              err.text === 'API_ID_PUBLISHED_FLOOD'
            ) {
              this.#deleteCredentials(ctx.stateDir, input.account_ref);
              if (pending.adapter && pending.ownsAdapter) {
                await pending.adapter.destroy().catch(() => {});
              } else if (!pending.ownsAdapter) {
                await this.closeAccount(input.account_ref);
              }
              pending.adapter = undefined;
              pending.ownsAdapter = false;
              pending.stage = 'api_id';
              pending.apiId = undefined;
              pending.apiHash = undefined;
              pending.expiresAt = Date.now() + this.#authTtlMs;
              return this.#buildApiIdStep(
                input.session_id,
                input.account_ref,
                pending.expiresAt,
                `Telegram 拒绝了当前 API ID / API Hash（${err.text}），已清除本地无效凭据，请重新检查并输入`,
              );
            }
            if (
              err.text === 'PHONE_NUMBER_INVALID' ||
              err.text === 'PHONE_NUMBER_BANNED' ||
              err.text === 'PHONE_NUMBER_UNOCCUPIED'
            ) {
              return this.#buildPhoneStep(
                input.session_id,
                input.account_ref,
                pending.expiresAt,
                false,
                `手机号不可用（${err.text}），请检查后重新输入`,
              );
            }
            if (
              err.text === 'FLOOD_WAIT_%d' ||
              err.text === 'PHONE_NUMBER_FLOOD'
            ) {
              const waitSec = extractTelegramFloodSeconds(err, 60);
              await this.#disposePendingAuth(input.session_id, '发送验证码限流');
              return {
                session_id: input.session_id,
                source_id: this.id,
                account_ref: input.account_ref,
                status: 'failed',
                error: `发送验证码过于频繁，请至少等待 ${waitSec} 秒后再重新发起授权`,
              };
            }
          }

          const errorMessage = this.#formatAuthError(
            '发送 Telegram 验证码失败',
            err,
            [pending.apiHash ?? '', normalizedPhone],
          );
          await this.#disposePendingAuth(input.session_id, '发送验证码失败');
          return {
            session_id: input.session_id,
            source_id: this.id,
            account_ref: input.account_ref,
            status: 'failed',
            error: errorMessage,
          };
        }
      }

      case 'code': {
        if (submitted.length === 0) {
          return this.#buildCodeStep(
            input.session_id,
            input.account_ref,
            pending.expiresAt,
            '请输入收到的 Telegram 登录验证码。',
            '验证码不能为空',
          );
        }
        if (!pending.adapter || !pending.phone || !pending.phoneCodeHash) {
          await this.#disposePendingAuth(input.session_id, '状态丢失');
          return {
            session_id: input.session_id,
            source_id: this.id,
            account_ref: input.account_ref,
            status: 'expired',
            error: '授权验证码上下文已丢失，请重新发起授权',
          };
        }

        const cleanCode =
          pending.deliveryType === 'sms_phrase' ||
          pending.deliveryType === 'sms_word'
            ? submitted
            : submitted.replace(/[\s-]+/g, '');
        try {
          await pending.adapter.signIn(
            {
              phone: pending.phone,
              phoneCodeHash: pending.phoneCodeHash,
              phoneCode: cleanCode,
            },
            signal,
          );
          return await this.#finalizePendingAuth(
            pending,
            ctx,
            'Telegram 账号已完成授权，独立会话已保存至受保护状态目录。',
          );
        } catch (err) {
          if (signal.aborted || isAbortError(err)) {
            await this.#disposePendingAuth(input.session_id, '授权已取消');
            return {
              session_id: input.session_id,
              source_id: this.id,
              account_ref: input.account_ref,
              status: 'cancelled',
              prompt: '已取消本次授权操作。',
            };
          }

          if (tl.RpcError.is(err)) {
            if (err.text === 'SESSION_PASSWORD_NEEDED') {
              const hint = await pending.adapter
                .getPasswordHint(signal)
                .catch(() => null);
              pending.stage = '2fa_password';
              pending.expiresAt = Date.now() + this.#authTtlMs;
              ctx.reportAccountStatus(
                input.account_ref,
                'confirmation_required',
                '需要输入 Telegram 两步验证密码',
              );
              return this.#build2faStep(
                input.session_id,
                input.account_ref,
                pending.expiresAt,
                hint,
              );
            }
            if (
              err.text === 'PHONE_CODE_INVALID' ||
              err.text === 'PHONE_CODE_EMPTY'
            ) {
              return this.#buildCodeStep(
                input.session_id,
                input.account_ref,
                pending.expiresAt,
                '请核对 Telegram 收到的最新验证码后重试。',
                '验证码不正确，请重新输入',
              );
            }
            if (
              err.text === 'PHONE_CODE_EXPIRED' ||
              err.text === 'PHONE_CODE_HASH_EMPTY'
            ) {
              await this.#disposePendingAuth(input.session_id, '验证码已过期');
              return {
                session_id: input.session_id,
                source_id: this.id,
                account_ref: input.account_ref,
                status: 'expired',
                error: '验证码已过期，请重新发起授权获取新验证码',
              };
            }
          }

          const errorMessage = this.#formatAuthError(
            'Telegram 验证码登录失败',
            err,
            [pending.apiHash ?? '', pending.phone, cleanCode],
          );
          await this.#disposePendingAuth(input.session_id, '验证码登录失败');
          return {
            session_id: input.session_id,
            source_id: this.id,
            account_ref: input.account_ref,
            status: 'failed',
            error: errorMessage,
          };
        }
      }

      case '2fa_password': {
        if (input.input.length === 0) {
          return this.#build2faStep(
            input.session_id,
            input.account_ref,
            pending.expiresAt,
            null,
            '两步验证密码不能为空',
          );
        }
        if (!pending.adapter) {
          await this.#disposePendingAuth(input.session_id, '状态丢失');
          return {
            session_id: input.session_id,
            source_id: this.id,
            account_ref: input.account_ref,
            status: 'expired',
            error: '两步验证会话已失效，请重新发起授权',
          };
        }

        // Preserve exact whitespace in 2FA passwords!
        const password = input.input;
        try {
          await pending.adapter.checkPassword(password, signal);
          return await this.#finalizePendingAuth(
            pending,
            ctx,
            '两步验证已通过，Telegram 账号已就绪。',
          );
        } catch (err) {
          if (signal.aborted || isAbortError(err)) {
            await this.#disposePendingAuth(input.session_id, '授权已取消');
            return {
              session_id: input.session_id,
              source_id: this.id,
              account_ref: input.account_ref,
              status: 'cancelled',
              prompt: '已取消本次授权操作。',
            };
          }

          if (tl.RpcError.is(err)) {
            if (err.text === 'PASSWORD_HASH_INVALID') {
              const hint = await pending.adapter
                .getPasswordHint(signal)
                .catch(() => null);
              return this.#build2faStep(
                input.session_id,
                input.account_ref,
                pending.expiresAt,
                hint,
                '两步验证密码不正确，请重新输入',
              );
            }
            if (
              err.text === 'FLOOD_WAIT_%d' ||
              err.text === 'PASSWORD_TOO_FRESH_%d'
            ) {
              const waitSec = extractTelegramFloodSeconds(err, 60);
              await this.#disposePendingAuth(input.session_id, '2FA 限流');
              return {
                session_id: input.session_id,
                source_id: this.id,
                account_ref: input.account_ref,
                status: 'failed',
                error: `两步验证触发频率限制，请等待 ${waitSec} 秒后再试`,
              };
            }
          }

          const errorMessage = this.#formatAuthError('两步验证失败', err, [
            pending.apiHash ?? '',
            pending.phone ?? '',
            password,
          ]);
          await this.#disposePendingAuth(input.session_id, '2FA 校验失败');
          return {
            session_id: input.session_id,
            source_id: this.id,
            account_ref: input.account_ref,
            status: 'failed',
            error: errorMessage,
          };
        }
      }
    }
  }

  public async authCancel(
    input: SourceAuthCancelInput,
    _ctx: SourceContextBase,
  ): Promise<AuthStep> {
    await this.#disposePendingAuth(input.session_id, '用户取消授权');
    return {
      session_id: input.session_id,
      source_id: this.id,
      account_ref: input.account_ref,
      status: 'cancelled',
      prompt: '已取消本次 Telegram 授权操作。',
    };
  }

  async #ensureAccountClient(
    stateDir: string,
    accountRef: string,
    ctx: SourceContextBase,
    signal: AbortSignal,
  ): Promise<
    | { ok: true; managed: ManagedTelegramAccount }
    | { ok: false; error: RefreshResult }
  > {
    const creds = this.#readCredentials(stateDir, accountRef);
    if (!creds) {
      const reason =
        'Telegram 账号尚未配置 api_id / api_hash，请前往“来源与账号”完成独立授权';
      ctx.reportAccountStatus(accountRef, 'auth_required', reason);
      return {
        ok: false,
        error: {
          type: 'error',
          code: 'auth_required',
          scope: 'account',
          message: reason,
        },
      };
    }

    const existing = this.#accounts.get(accountRef);
    if (
      existing &&
      existing.credentials.api_id === creds.api_id &&
      existing.credentials.api_hash === creds.api_hash &&
      existing.verified
    ) {
      existing.reuseCount += 1;
      return { ok: true, managed: existing };
    }

    const sessionDbPath = this.#getSessionDbPath(stateDir, accountRef);
    // Avoid opening a real network connection for accounts that have never logged in
    if (!existing && !fs.existsSync(sessionDbPath)) {
      const reason =
        'Telegram 账号尚无本地独立会话，请前往“来源与账号”完成手机号登录授权';
      ctx.reportAccountStatus(accountRef, 'auth_required', reason);
      return {
        ok: false,
        error: {
          type: 'error',
          code: 'auth_required',
          scope: 'account',
          message: reason,
        },
      };
    }

    // Coalesce concurrent initializations for the same account so session.db is never double-opened
    let initPromise = this.#accountInitInFlight.get(accountRef);
    if (!initPromise) {
      initPromise = (async () => {
        if (existing) {
          await this.closeAccount(accountRef);
        }
        const adapter = this.#clientFactory({
          accountRef,
          apiId: creds.api_id,
          apiHash: creds.api_hash,
          sessionDbPath,
          stateDir,
        });
        try {
          await adapter.prepare();
          const managed: ManagedTelegramAccount = {
            accountRef,
            adapter,
            credentials: creds,
            sessionDbPath,
            verified: false,
            activeRefreshes: 0,
            reuseCount: 0,
          };
          this.#accounts.set(accountRef, managed);
          return managed;
        } catch (err) {
          await adapter.destroy().catch(() => {});
          throw err;
        }
      })().finally(() => {
        this.#accountInitInFlight.delete(accountRef);
      });
      this.#accountInitInFlight.set(accountRef, initPromise);
    }

    const managed = await initPromise;
    if (!managed.verified) {
      const user = await managed.adapter.isAuthorized(signal);
      if (!user) {
        await this.closeAccount(accountRef);
        const reason = 'Telegram 本地会话已过期或未完成授权，请重新登录';
        ctx.reportAccountStatus(accountRef, 'auth_required', reason);
        return {
          ok: false,
          error: {
            type: 'error',
            code: 'auth_required',
            scope: 'account',
            message: reason,
          },
        };
      }
      managed.verified = true;
    }

    return { ok: true, managed };
  }

  public async refresh(
    input: RefreshInput,
    ctx: SourceRefreshContext,
  ): Promise<RefreshResult> {
    throwIfAborted(ctx.signal);

    const queryDesc = TELEGRAM_SOURCE_DESCRIPTOR.queries.find(
      (q) => q.kind === input.kind,
    );
    if (!queryDesc) {
      return {
        type: 'error',
        code: 'invalid_query',
        scope: 'query',
        message: `Telegram 来源不支持查询类型：${input.kind}`,
      };
    }

    if (!input.account_ref) {
      return {
        type: 'error',
        code: 'invalid_query',
        scope: 'query',
        message: 'Telegram 频道订阅必须绑定账号引用',
      };
    }

    const validation = validateQueryParams(queryDesc, input.params);
    if (!validation.ok) {
      const detail = Object.values(validation.errors).join('；');
      return {
        type: 'error',
        code: 'invalid_query',
        scope: 'query',
        message: `Telegram 查询条件无效：${detail}`,
      };
    }

    const parsedChannel = parseTelegramChannelIdentifier(
      String(validation.value.channel),
    );
    if (!parsedChannel.ok) {
      return {
        type: 'error',
        code: 'invalid_query',
        scope: 'query',
        message: parsedChannel.message,
      };
    }

    const checkpointCheck = parseTelegramCheckpoint(input.checkpoint);
    if (!checkpointCheck.ok) {
      return {
        type: 'error',
        code: 'invalid_checkpoint',
        scope: 'query',
        message: checkpointCheck.message,
      };
    }

    let managed: ManagedTelegramAccount;
    try {
      const conn = await this.#ensureAccountClient(
        ctx.stateDir,
        input.account_ref,
        ctx,
        ctx.signal,
      );
      if (!conn.ok) {
        return conn.error;
      }
      managed = conn.managed;
    } catch (err) {
      if (ctx.signal.aborted || isAbortError(err)) {
        throw err;
      }
      const creds = this.#readCredentials(ctx.stateDir, input.account_ref);
      const classified = classifyTelegramError(
        err,
        creds ? [creds.api_hash] : [],
      );
      if (classified.invalidateSession) {
        await this.closeAccount(input.account_ref);
        ctx.reportAccountStatus(
          input.account_ref,
          'auth_required',
          classified.result.message,
        );
      } else if (classified.requiresConfirmation) {
        ctx.reportAccountStatus(
          input.account_ref,
          'confirmation_required',
          classified.result.message,
        );
      }
      return classified.result;
    }

    const includeTextOnly = Boolean(validation.value.include_text_only ?? true);
    const maxPages = Number(validation.value.max_pages ?? 3);
    const pageSize = Number(validation.value.page_size ?? 50);
    const keyword =
      typeof validation.value.keyword === 'string'
        ? validation.value.keyword
        : undefined;
    const oldAfterId = checkpointCheck.afterId;

    managed.activeRefreshes += 1;

    try {
      const resolved = await managed.adapter.resolveChannel(
        parsedChannel.peer,
        ctx.signal,
      );

      // Defense-in-depth: strictly enforce broadcast-channel-only scope BEFORE calling getHistoryPage
      if (resolved.rawEntity !== undefined) {
        assertBroadcastChannelEntity(resolved.rawEntity);
      }
      if (
        resolved.entityKind !== undefined &&
        resolved.entityKind !== 'broadcast_channel'
      ) {
        return {
          type: 'error',
          code: 'invalid_query',
          scope: 'query',
          message: describeUnsupportedTelegramPeer(resolved.entityKind),
        };
      }

      let offsetId = 0;
      let totalScanned = 0;
      let maxScannedMsgId: number | null = null;
      let reachedCheckpoint = false;
      let reachedEnd = false;

      for (let pageIdx = 0; pageIdx < maxPages; pageIdx += 1) {
        throwIfAborted(ctx.signal);

        const messages = await managed.adapter.getHistoryPage(
          resolved.inputPeer,
          { limit: pageSize, offsetId },
          ctx.signal,
        );

        let pageMinId: number | null = null;
        let pageMaxId: number | null = null;
        const items: EntryItem[] = [];
        const rawMessages: TelegramRawMessageBatchItem[] = [];

        for (const msg of messages) {
          if (pageMinId === null || msg.id < pageMinId) {
            pageMinId = msg.id;
          }
          if (pageMaxId === null || msg.id > pageMaxId) {
            pageMaxId = msg.id;
          }
          const signals = extractTelegramSignals(msg);
          const rawMessage = extractTelegramRawMessage(
            signals,
            resolved.markedId,
          );
          if (rawMessage) {
            rawMessages.push(rawMessage);
          }
          const entry = parseTelegramSignals(signals, {
            markedChannelId: resolved.markedId,
            channelUsername: resolved.username,
            includeTextOnly,
            keyword,
          });
          if (entry) {
            items.push(entry);
          }
        }

        // Guard against stalled / repeating pagination cursors
        if (
          messages.length > 0 &&
          offsetId > 0 &&
          pageMinId !== null &&
          pageMinId >= offsetId
        ) {
          return {
            type: 'error',
            code: 'parse_failed',
            scope: 'query',
            message: 'Telegram 历史分页游标未向后推进，无法确认检查范围完整',
          };
        }

        if (pageMaxId !== null) {
          maxScannedMsgId =
            maxScannedMsgId === null
              ? pageMaxId
              : Math.max(maxScannedMsgId, pageMaxId);
        }
        totalScanned += messages.length;

        await ctx.emitPage({
          number: pageIdx + 1,
          scanned: messages.length,
          items,
          ...(rawMessages.length > 0
            ? { telegram_raw_messages: rawMessages }
            : {}),
        });

        if (messages.length === 0) {
          reachedEnd = true;
          break;
        }

        // Page 1 ALWAYS completes and emits first to capture recent edits,
        // then we stop once this page reaches <= oldAfterId.
        if (
          oldAfterId !== null &&
          pageMinId !== null &&
          pageMinId <= oldAfterId
        ) {
          reachedCheckpoint = true;
          break;
        }

        if (pageMinId !== null && pageMinId <= 1) {
          reachedEnd = true;
          break;
        }

        offsetId = pageMinId!;
      }

      // Incremental refresh that exhausted max_pages without bridging back to oldAfterId or channel start
      // MUST NOT claim 'window' and skip an unchecked gap.
      if (
        input.mode === 'incremental' &&
        oldAfterId !== null &&
        !reachedCheckpoint &&
        !reachedEnd
      ) {
        return {
          type: 'error',
          code: 'limited',
          scope: 'query',
          message:
            '已达到单轮最多回溯页数但尚未追到上次进度，已保留已提交批次且未推进进度点',
        };
      }

      let nextCheckpoint = input.checkpoint;
      if (totalScanned > 0 && maxScannedMsgId !== null) {
        const nextAfterId =
          oldAfterId === null
            ? maxScannedMsgId
            : Math.max(oldAfterId, maxScannedMsgId);
        nextCheckpoint = { after_id: String(nextAfterId) };
      }

      const coverage = reachedCheckpoint
        ? 'checkpoint'
        : reachedEnd
          ? 'end'
          : 'window';

      await managed.adapter.saveSession().catch(() => {
        // Best-effort peer cache flush
      });

      return {
        type: 'done',
        coverage,
        checkpoint: nextCheckpoint,
      };
    } catch (err) {
      if (ctx.signal.aborted || isAbortError(err)) {
        // NEVER close or disconnect shared account connection on single refresh abort!
        throw err;
      }

      const classified = classifyTelegramError(err, [
        managed.credentials.api_hash,
      ]);
      if (classified.invalidateSession) {
        await this.closeAccount(input.account_ref);
        ctx.reportAccountStatus(
          input.account_ref,
          'auth_required',
          classified.result.message,
        );
      } else if (classified.requiresConfirmation) {
        ctx.reportAccountStatus(
          input.account_ref,
          'confirmation_required',
          classified.result.message,
        );
      }
      return classified.result;
    } finally {
      // NEVER close the shared account connection when a single refresh ends or cancels!
      managed.activeRefreshes = Math.max(0, managed.activeRefreshes - 1);
    }
  }

  public async closeAccount(accountRef: string): Promise<void> {
    const managed = this.#accounts.get(accountRef);
    if (!managed) {
      return;
    }
    this.#accounts.delete(accountRef);
    try {
      await managed.adapter.destroy();
    } catch {
      // Best-effort teardown
    }
  }

  public async shutdown(): Promise<void> {
    const pendingIds = Array.from(this.#pendingAuth.keys());
    for (const id of pendingIds) {
      await this.#disposePendingAuth(id, '采集进程正在关闭');
    }

    const accountRefs = Array.from(this.#accounts.keys());
    for (const ref of accountRefs) {
      await this.closeAccount(ref);
    }
  }
}
