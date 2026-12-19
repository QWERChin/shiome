import { z } from 'zod';
import {
  validateQueryParams,
  type AuthStep,
  type RefreshInput,
  type RefreshResult,
  type SourceAuthCancelInput,
  type SourceAuthStartInput,
  type SourceAuthSubmitInput,
  type SourceContextBase,
  type SourceRefreshContext,
  type SourceRuntime,
} from '@shiome/shared';
import { parseEhentaiListHtml } from '../ehentai/parser.js';
import {
  CredentialPathError,
  LocalCredentialStore,
  SafeHttpClient,
  SafeHttpError,
  classifyHttpError,
  classifyHttpResponse,
  isLoopbackHostname,
  normalizeHostname,
  redactSecretString,
} from '../shared/index.js';
import {
  EXHENTAI_ALLOWED_HOSTS,
  EXHENTAI_SOURCE_DESCRIPTOR,
} from './descriptor.js';

const AUTH_SESSION_TTL_MS = 10 * 60 * 1000;

const IPB_MEMBER_ID_RE = /^\d{1,16}$/;
const IPB_PASS_HASH_RE = /^[A-Za-z0-9_-]{16,128}$/;
const IGNEOUS_RE = /^[A-Za-z0-9_-]{4,128}$/;
const INVALID_IGNEOUS_VALUES = new Set(['mystery', 'expired', 'deleted']);

const EXHENTAI_IGNEOUS_REJECTED_MESSAGE =
  'ExHentai 在响应 Set-Cookie 中拒绝或清空了 igneous（例如 mystery/expired），当前凭据无效、已过期或与出口 IP 不匹配，请重新获取有效凭据后授权';

const EXHENTAI_AUTH_REDIRECT_MESSAGE =
  'ExHentai 将请求重定向至 forums.e-hentai.org 鉴权入口（已按白名单拦截且未外泄凭据），说明当前 Cookie 无效、已过期或与出口 IP 不匹配，请重新获取有效凭据后授权';

function isValidIgneousValue(value: string): boolean {
  return (
    IGNEOUS_RE.test(value) &&
    !INVALID_IGNEOUS_VALUES.has(value.toLowerCase())
  );
}

export const ExhentaiCredentialSchema = z.object({
  account_ref: z.string().min(1),
  ipb_member_id: z.string().regex(IPB_MEMBER_ID_RE),
  ipb_pass_hash: z.string().regex(IPB_PASS_HASH_RE),
  igneous: z
    .string()
    .regex(IGNEOUS_RE)
    .refine((value) => !INVALID_IGNEOUS_VALUES.has(value.toLowerCase()), {
      message: 'igneous 不能为无效值 mystery/expired/deleted',
    }),
  verified_at: z.number().int().nonnegative(),
  updated_at: z.number().int().nonnegative(),
});
export type ExhentaiCredentials = z.infer<typeof ExhentaiCredentialSchema>;

export interface ExhentaiRuntimeOptions {
  fetchImpl?: typeof fetch;
  allowLoopbackForTests?: boolean;
  baseUrlOverride?: string;
  minIntervalMs?: number;
  timeoutMs?: number;
}

interface PendingExhentaiAuthSession {
  sessionId: string;
  accountRef: string;
  step: 'ipb_member_id' | 'ipb_pass_hash' | 'igneous';
  ipbMemberId?: string;
  ipbPassHash?: string;
  createdAt: number;
  expiresAt: number;
}

interface InFlightAuthVerification {
  controller: AbortController;
  cancelled: boolean;
  expired: boolean;
}

type IgneousSetCookieAction =
  | { kind: 'none' }
  | { kind: 'rejected' }
  | { kind: 'rotated'; value: string };

function readSetCookieHeaders(headers: Headers): string[] {
  if (typeof headers.getSetCookie === 'function') {
    return headers.getSetCookie();
  }
  const single = headers.get('set-cookie');
  return single ? [single] : [];
}

function isCookieDomainCompatible(
  cookieDomain: string,
  pageHost: string,
): boolean {
  const normalizedDomain = normalizeHostname(cookieDomain.replace(/^\.+/, ''));
  if (!normalizedDomain) {
    return true;
  }
  if (normalizedDomain === 'exhentai.org') {
    return true;
  }
  if (!pageHost) {
    return false;
  }
  return (
    pageHost === normalizedDomain || pageHost.endsWith(`.${normalizedDomain}`)
  );
}

function parseIgneousSetCookie(
  headers: Headers,
  finalUrl: string,
  nowMs = Date.now(),
): IgneousSetCookieAction {
  const rawHeaders = readSetCookieHeaders(headers);
  if (rawHeaders.length === 0) {
    return { kind: 'none' };
  }

  let pageHost = '';
  try {
    pageHost = normalizeHostname(new URL(finalUrl).hostname);
  } catch {
    pageHost = '';
  }

  let action: IgneousSetCookieAction = { kind: 'none' };

  for (const rawHeader of rawHeaders) {
    const parts = rawHeader
      .split(';')
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    if (parts.length === 0) {
      continue;
    }

    const first = parts[0]!;
    const eqIdx = first.indexOf('=');
    if (eqIdx <= 0) {
      continue;
    }

    const name = first.slice(0, eqIdx).trim().toLowerCase();
    if (name !== 'igneous') {
      continue;
    }

    let value = first.slice(eqIdx + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1).trim();
    }

    let domainCompatible = true;
    let expiredByAttr = false;

    for (const attr of parts.slice(1)) {
      const attrEq = attr.indexOf('=');
      if (attrEq <= 0) {
        continue;
      }
      const attrName = attr.slice(0, attrEq).trim().toLowerCase();
      const attrValue = attr.slice(attrEq + 1).trim();

      if (attrName === 'domain') {
        if (!isCookieDomainCompatible(attrValue, pageHost)) {
          domainCompatible = false;
          break;
        }
      } else if (attrName === 'max-age') {
        if (/^-?\d+$/.test(attrValue) && Number(attrValue) <= 0) {
          expiredByAttr = true;
        }
      } else if (attrName === 'expires') {
        const parsedExpires = Date.parse(attrValue);
        if (Number.isFinite(parsedExpires) && parsedExpires <= nowMs) {
          expiredByAttr = true;
        }
      }
    }

    if (!domainCompatible) {
      continue;
    }

    if (
      expiredByAttr ||
      value.length === 0 ||
      INVALID_IGNEOUS_VALUES.has(value.toLowerCase())
    ) {
      action = { kind: 'rejected' };
    } else if (isValidIgneousValue(value)) {
      action = { kind: 'rotated', value };
    }
  }

  return action;
}

function isExhentaiAuthRedirectError(err: unknown): boolean {
  if (!(err instanceof SafeHttpError) || err.kind !== 'disallowed_redirect') {
    return false;
  }
  if (!err.url) {
    return false;
  }
  try {
    const target = new URL(err.url);
    const host = normalizeHostname(target.hostname);
    if (host !== 'forums.e-hentai.org') {
      return false;
    }
    const pathname = target.pathname.toLowerCase();
    return (
      pathname === '/remoteapi.php' ||
      pathname.startsWith('/remoteapi.php/') ||
      pathname === '/' ||
      pathname === '/index.php' ||
      pathname.includes('login')
    );
  } catch {
    return false;
  }
}

function buildEffectiveAllowedHosts(
  baseHosts: readonly string[],
  options: ExhentaiRuntimeOptions,
): string[] {
  // IRON RULE: NEVER add e-hentai.org or any non-loopback third-party host.
  const hosts = new Set<string>(baseHosts);
  if (options.allowLoopbackForTests === true && options.baseUrlOverride) {
    try {
      const parsed = new URL(options.baseUrlOverride);
      const normalized = normalizeHostname(parsed.hostname);
      if (isLoopbackHostname(normalized)) {
        hosts.add(normalized);
      }
    } catch {
      // Invalid baseUrlOverride will be caught and rejected by SafeHttpClient.assertAllowed.
    }
  }
  return Array.from(hosts);
}

function normalizeBaseUrl(rawOverride?: string): string {
  if (!rawOverride) {
    return 'https://exhentai.org';
  }
  return rawOverride.replace(/\/+$/, '');
}

function buildExhentaiCookieHeader(creds: {
  ipb_member_id: string;
  ipb_pass_hash: string;
  igneous: string;
}): string {
  return `ipb_member_id=${creds.ipb_member_id}; ipb_pass_hash=${creds.ipb_pass_hash}; igneous=${creds.igneous}`;
}

function collectSecrets(creds: {
  ipb_member_id: string;
  ipb_pass_hash: string;
  igneous: string;
}): string[] {
  return [
    creds.ipb_member_id,
    creds.ipb_pass_hash,
    creds.igneous,
    buildExhentaiCookieHeader(creds),
  ];
}

const EXHENTAI_DEFAULT_MIN_INTERVAL_MS = 4_000;

export class ExhentaiSourceRuntime implements SourceRuntime {
  public readonly id = 'exhentai';
  public readonly minIntervalMs: number;
  private readonly baseUrl: string;
  private readonly allowLoopbackForTests: boolean;
  private readonly allowedHosts: readonly string[];
  private readonly httpClient: SafeHttpClient;
  private readonly pendingAuth = new Map<string, PendingExhentaiAuthSession>();
  private readonly inFlightAuthVerifications = new Map<
    string,
    InFlightAuthVerification
  >();

  public constructor(options: ExhentaiRuntimeOptions = {}) {
    this.allowLoopbackForTests = options.allowLoopbackForTests === true;
    this.allowedHosts = buildEffectiveAllowedHosts(EXHENTAI_ALLOWED_HOSTS, options);
    this.baseUrl = normalizeBaseUrl(options.baseUrlOverride);
    const defaultInterval =
      options.fetchImpl || this.allowLoopbackForTests
        ? 0
        : EXHENTAI_DEFAULT_MIN_INTERVAL_MS;
    this.minIntervalMs = Math.max(
      0,
      Math.floor(options.minIntervalMs ?? defaultInterval),
    );
    this.httpClient = new SafeHttpClient({
      allowedHosts: this.allowedHosts,
      allowLoopbackForTests: this.allowLoopbackForTests,
      fetchImpl: options.fetchImpl,
      minIntervalMs: this.minIntervalMs,
      timeoutMs: options.timeoutMs,
    });
  }

  private pruneExpiredAuthSessions(now: number): void {
    for (const [sid, session] of this.pendingAuth.entries()) {
      if (now > session.expiresAt) {
        this.pendingAuth.delete(sid);
      }
    }
  }

  public async authStart(
    input: SourceAuthStartInput,
    ctx: SourceContextBase,
  ): Promise<AuthStep> {
    const now = Date.now();
    this.pruneExpiredAuthSessions(now);

    try {
      const store = new LocalCredentialStore(ctx.stateDir);
      store.getSafeAccountKey(input.account_ref);
    } catch (err) {
      return {
        session_id: input.session_id,
        source_id: this.id,
        account_ref: input.account_ref,
        status: 'failed',
        error:
          err instanceof CredentialPathError
            ? err.message
            : '账号标识无效，无法启动授权流程',
      };
    }

    const expiresAt = now + AUTH_SESSION_TTL_MS;
    this.pendingAuth.set(input.session_id, {
      sessionId: input.session_id,
      accountRef: input.account_ref,
      step: 'ipb_member_id',
      createdAt: now,
      expiresAt,
    });

    return {
      session_id: input.session_id,
      source_id: this.id,
      account_ref: input.account_ref,
      status: 'pending_input',
      step_id: 'ipb_member_id',
      prompt: `请录入为 Shiome 单独配置的 ExHentai 账号凭据（第 1/3 步：ipb_member_id）。凭据仅以 0600 权限保存在本机，绝不回显。`,
      input_label: 'ipb_member_id',
      input_placeholder: '输入纯数字成员 ID',
      input_type: 'text',
      hint: '仅填写纯数字成员 ID，请勿粘贴整段 Cookie。',
      expires_at: expiresAt,
    };
  }

  public async authSubmit(
    input: SourceAuthSubmitInput,
    ctx: SourceContextBase,
  ): Promise<AuthStep> {
    const now = Date.now();
    const pending = this.pendingAuth.get(input.session_id);

    if (!pending || pending.accountRef !== input.account_ref) {
      return {
        session_id: input.session_id,
        source_id: this.id,
        account_ref: input.account_ref,
        status: 'expired',
        error: '授权会话不存在或已结束，请重新发起授权',
      };
    }

    if (now > pending.expiresAt) {
      this.pendingAuth.delete(input.session_id);
      return {
        session_id: input.session_id,
        source_id: this.id,
        account_ref: input.account_ref,
        status: 'expired',
        error: '授权会话已超时，请重新发起授权',
      };
    }

    const submitted = input.input.trim();

    if (pending.step === 'ipb_member_id') {
      if (!IPB_MEMBER_ID_RE.test(submitted)) {
        return {
          session_id: input.session_id,
          source_id: this.id,
          account_ref: input.account_ref,
          status: 'pending_input',
          step_id: 'ipb_member_id',
          prompt: `请录入为 Shiome 单独配置的 ExHentai 账号凭据（第 1/3 步：ipb_member_id）。凭据仅以 0600 权限保存在本机，绝不回显。`,
          input_label: 'ipb_member_id',
          input_placeholder: '输入纯数字成员 ID',
          input_type: 'text',
          hint: '仅填写纯数字成员 ID，请勿粘贴整段 Cookie。',
          error: 'ipb_member_id 格式无效：须为非空纯数字（1–16 位），且不得包含分号或键名',
          expires_at: pending.expiresAt,
        };
      }

      pending.ipbMemberId = submitted;
      pending.step = 'ipb_pass_hash';
      pending.expiresAt = now + AUTH_SESSION_TTL_MS;

      return {
        session_id: input.session_id,
        source_id: this.id,
        account_ref: input.account_ref,
        status: 'pending_input',
        step_id: 'ipb_pass_hash',
        prompt: `请继续录入 ExHentai 账号凭据（第 2/3 步：ipb_pass_hash）。提交后绝不回显。`,
        input_label: 'ipb_pass_hash',
        input_placeholder: '输入 ipb_pass_hash',
        input_type: 'password',
        hint: '填写独立的 ipb_pass_hash 值（16–128 位字母数字），请勿包含分号或空白。',
        expires_at: pending.expiresAt,
      };
    }

    if (pending.step === 'ipb_pass_hash') {
      if (!IPB_PASS_HASH_RE.test(submitted)) {
        return {
          session_id: input.session_id,
          source_id: this.id,
          account_ref: input.account_ref,
          status: 'pending_input',
          step_id: 'ipb_pass_hash',
          prompt: `请继续录入 ExHentai 账号凭据（第 2/3 步：ipb_pass_hash）。提交后绝不回显。`,
          input_label: 'ipb_pass_hash',
          input_placeholder: '输入 ipb_pass_hash',
          input_type: 'password',
          hint: '填写独立的 ipb_pass_hash 值（16–128 位字母数字），请勿包含分号或空白。',
          error:
            'ipb_pass_hash 格式无效：须为 16–128 位字母、数字、下划线或连字符，且不得包含分号或空白',
          expires_at: pending.expiresAt,
        };
      }

      pending.ipbPassHash = submitted;
      pending.step = 'igneous';
      pending.expiresAt = now + AUTH_SESSION_TTL_MS;

      return {
        session_id: input.session_id,
        source_id: this.id,
        account_ref: input.account_ref,
        status: 'pending_input',
        step_id: 'igneous',
        prompt: `请录入最后一项 ExHentai 账号凭据（第 3/3 步：igneous）。提交后将向 exhentai.org 发起一次只读校验。`,
        input_label: 'igneous',
        input_placeholder: '输入 igneous 值',
        input_type: 'password',
        hint: 'igneous 为必填项且不能为 mystery；校验通过后才以 0600 权限保存在本机。',
        expires_at: pending.expiresAt,
      };
    }

    // Step 3: igneous + read-only verification against https://exhentai.org/
    if (!isValidIgneousValue(submitted)) {
      return {
        session_id: input.session_id,
        source_id: this.id,
        account_ref: input.account_ref,
        status: 'pending_input',
        step_id: 'igneous',
        prompt: `请录入最后一项 ExHentai 账号凭据（第 3/3 步：igneous）。提交后将向 exhentai.org 发起一次只读校验。`,
        input_label: 'igneous',
        input_placeholder: '输入 igneous 值',
        input_type: 'password',
        hint: 'igneous 为必填项且不能为 mystery；校验通过后才以 0600 权限保存在本机。',
        error:
          'igneous 不能为空且须为 4–128 位有效凭据值（不可为 mystery/expired/deleted，且不得包含分号或空白）',
        expires_at: pending.expiresAt,
      };
    }

    const ipbMemberId = pending.ipbMemberId;
    const ipbPassHash = pending.ipbPassHash;
    if (!ipbMemberId || !ipbPassHash) {
      this.pendingAuth.delete(input.session_id);
      return {
        session_id: input.session_id,
        source_id: this.id,
        account_ref: input.account_ref,
        status: 'expired',
        error: '授权上下文不完整，请重新发起授权',
      };
    }

    const candidate = {
      ipb_member_id: ipbMemberId,
      ipb_pass_hash: ipbPassHash,
      igneous: submitted,
    };
    const cookieHeader = buildExhentaiCookieHeader(candidate);
    const secrets = collectSecrets(candidate);

    let hasExistingValidCreds = false;
    try {
      const existingStore = new LocalCredentialStore(ctx.stateDir);
      hasExistingValidCreds =
        existingStore.read(
          this.id,
          input.account_ref,
          ExhentaiCredentialSchema,
        ) !== null;
    } catch {
      hasExistingValidCreds = false;
    }

    const buildAuthRejectedStep = (rawMessage: string): AuthStep => {
      const safeMessage = redactSecretString(rawMessage, secrets);
      if (hasExistingValidCreds) {
        // Preserve existing valid local credentials and account ready state when re-auth fails!
        return {
          session_id: input.session_id,
          source_id: this.id,
          account_ref: input.account_ref,
          status: 'failed',
          error: `重新授权核验失败（已保留原有本地凭据与账号状态）：${safeMessage}`,
        };
      }
      ctx.reportAccountStatus(input.account_ref, 'auth_required', safeMessage);
      return {
        session_id: input.session_id,
        source_id: this.id,
        account_ref: input.account_ref,
        status: 'auth_required',
        error: safeMessage,
      };
    };

    const buildConfirmationFailedStep = (rawMessage: string): AuthStep => {
      const safeMessage = redactSecretString(rawMessage, secrets);
      return {
        session_id: input.session_id,
        source_id: this.id,
        account_ref: input.account_ref,
        status: 'failed',
        error: hasExistingValidCreds
          ? `重新授权核验遇到站点确认页（未自动绕过，已保留原有本地凭据与账号状态）：${safeMessage}`
          : `${safeMessage}（请在完成站点确认后重新发起授权）`,
      };
    };

    this.pendingAuth.delete(input.session_id);

    const inFlight: InFlightAuthVerification = {
      controller: new AbortController(),
      cancelled: false,
      expired: false,
    };
    this.inFlightAuthVerifications.set(input.session_id, inFlight);

    const remainingMs = Math.max(1, pending.expiresAt - Date.now());
    const expireTimer = setTimeout(() => {
      inFlight.expired = true;
      inFlight.controller.abort('expired');
    }, remainingMs);
    expireTimer.unref();

    const buildAbortedStep = (): AuthStep | null => {
      if (inFlight.cancelled) {
        return {
          session_id: input.session_id,
          source_id: this.id,
          account_ref: input.account_ref,
          status: 'cancelled',
          prompt: '已取消本次 ExHentai 授权操作，未保存凭据。',
        };
      }
      if (inFlight.expired) {
        return {
          session_id: input.session_id,
          source_id: this.id,
          account_ref: input.account_ref,
          status: 'expired',
          error: '授权会话已超时，未保存凭据，请重新发起授权',
        };
      }
      if (inFlight.controller.signal.aborted) {
        return {
          session_id: input.session_id,
          source_id: this.id,
          account_ref: input.account_ref,
          status: 'cancelled',
          prompt: '授权校验已中止，未保存凭据。',
        };
      }
      return null;
    };

    let response;
    try {
      try {
        response = await this.httpClient.get(`${this.baseUrl}/`, {
          cookie: cookieHeader,
          signal: inFlight.controller.signal,
        });
      } catch (err) {
        const abortedStep = buildAbortedStep();
        if (abortedStep) {
          return abortedStep;
        }
        if (isExhentaiAuthRedirectError(err)) {
          return buildAuthRejectedStep(EXHENTAI_AUTH_REDIRECT_MESSAGE);
        }
        // Network/transport failure: do NOT delete any existing valid credentials or mark auth_required!
        const classified = classifyHttpError(err, { scope: 'source' });
        return {
          session_id: input.session_id,
          source_id: this.id,
          account_ref: input.account_ref,
          status: 'failed',
          error: redactSecretString(
            classified.message ?? '无法连接 exhentai.org 完成只读核验，未修改现有本地状态',
            secrets,
          ),
        };
      }

      const abortedAfterFetch = buildAbortedStep();
      if (abortedAfterFetch) {
        return abortedAfterFetch;
      }

      const igneousAction = parseIgneousSetCookie(
        response.headers,
        response.finalUrl,
      );
      if (igneousAction.kind === 'rotated') {
        secrets.push(
          igneousAction.value,
          buildExhentaiCookieHeader({
            ...candidate,
            igneous: igneousAction.value,
          }),
        );
      }

      const httpError = classifyHttpResponse(response, {
        authScope: 'account',
        rateLimitScope: 'source',
        forbiddenScope: 'source',
        confirmationScope: 'account',
        notFoundCode: 'parse_failed',
        sadPandaAsAuthRequired: true,
      });

      if (httpError) {
        if (
          httpError.code === 'parse_failed' &&
          igneousAction.kind === 'rejected'
        ) {
          return buildAuthRejectedStep(EXHENTAI_IGNEOUS_REJECTED_MESSAGE);
        }

        const safeMessage = redactSecretString(
          httpError.message ?? 'exhentai.org 只读核验未通过',
          secrets,
        );

        if (httpError.code === 'auth_required') {
          // Explicit Sad Panda (image/*), 401, or login redirect/wall: do NOT save invalid credentials.
          return buildAuthRejectedStep(safeMessage);
        }

        if (httpError.code === 'confirmation_required') {
          return buildConfirmationFailedStep(safeMessage);
        }

        // 403 / 429 / IP ban (limited), 5xx (unreachable), or bare blank 200 (parse_failed):
        // Do NOT save unverified credentials, do NOT misclassify as auth_required,
        // and do NOT erase existing valid state.
        return {
          session_id: input.session_id,
          source_id: this.id,
          account_ref: input.account_ref,
          status: 'failed',
          error:
            hasExistingValidCreds && httpError.code === 'limited'
              ? `${safeMessage}（已保留原有本地凭据与账号状态，请解封后再试）`
              : safeMessage,
        };
      }

      const parsed = parseEhentaiListHtml(response.body, {
        sourceId: 'exhentai',
        canonicalHost: 'exhentai.org',
        pageUrl: response.finalUrl,
        allowedHosts: this.allowedHosts,
        allowLoopbackForTests: this.allowLoopbackForTests,
        isToplist: false,
      });

      if (!parsed.ok) {
        if (
          parsed.code === 'parse_failed' &&
          igneousAction.kind === 'rejected'
        ) {
          return buildAuthRejectedStep(EXHENTAI_IGNEOUS_REJECTED_MESSAGE);
        }

        const safeMessage = redactSecretString(parsed.message, secrets);

        if (parsed.code === 'auth_required') {
          return buildAuthRejectedStep(safeMessage);
        }

        if (parsed.code === 'confirmation_required') {
          return buildConfirmationFailedStep(safeMessage);
        }

        return {
          session_id: input.session_id,
          source_id: this.id,
          account_ref: input.account_ref,
          status: 'failed',
          error:
            hasExistingValidCreds && parsed.code === 'limited'
              ? `${safeMessage}（已保留原有本地凭据与账号状态，请解封后再试）`
              : safeMessage,
        };
      }

      const abortedBeforeSave = buildAbortedStep();
      if (abortedBeforeSave) {
        return abortedBeforeSave;
      }

      // Verified valid ExHentai gallery list structure -> save with 0o600 permissions.
      // If ExHentai rotated igneous via Set-Cookie on this verified response, persist the valid new value.
      const effectiveIgneous =
        igneousAction.kind === 'rotated' &&
        isValidIgneousValue(igneousAction.value)
          ? igneousAction.value
          : candidate.igneous;

      const verifiedAt = Date.now();
      const record: ExhentaiCredentials = {
        account_ref: input.account_ref,
        ipb_member_id: candidate.ipb_member_id,
        ipb_pass_hash: candidate.ipb_pass_hash,
        igneous: effectiveIgneous,
        verified_at: verifiedAt,
        updated_at: verifiedAt,
      };

      try {
        const store = new LocalCredentialStore(ctx.stateDir);
        store.write(this.id, input.account_ref, record);
      } catch (err) {
        return {
          session_id: input.session_id,
          source_id: this.id,
          account_ref: input.account_ref,
          status: 'failed',
          error: redactSecretString(
            `本地保存受保护凭据失败：${err instanceof Error ? err.message : String(err)}`,
            secrets,
          ),
        };
      }

      ctx.reportAccountStatus(input.account_ref, 'ready');

      return {
        session_id: input.session_id,
        source_id: this.id,
        account_ref: input.account_ref,
        status: 'ready',
        prompt:
          'ExHentai 凭据已通过 exhentai.org 只读校验并保存在本机受保护目录（0600），可以开始刷新里站订阅。',
      };
    } finally {
      clearTimeout(expireTimer);
      if (this.inFlightAuthVerifications.get(input.session_id) === inFlight) {
        this.inFlightAuthVerifications.delete(input.session_id);
      }
    }
  }

  public async authCancel(
    input: SourceAuthCancelInput,
    _ctx: SourceContextBase,
  ): Promise<AuthStep> {
    this.pendingAuth.delete(input.session_id);
    const inFlight = this.inFlightAuthVerifications.get(input.session_id);
    if (inFlight) {
      inFlight.cancelled = true;
      inFlight.controller.abort('cancelled');
    }
    return {
      session_id: input.session_id,
      source_id: this.id,
      account_ref: input.account_ref,
      status: 'cancelled',
      prompt: '已取消本次 ExHentai 授权操作。',
    };
  }

  public async shutdown(): Promise<void> {
    this.pendingAuth.clear();
    for (const inFlight of this.inFlightAuthVerifications.values()) {
      inFlight.cancelled = true;
      inFlight.controller.abort('shutdown');
    }
    this.inFlightAuthVerifications.clear();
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
        message: '刷新已取消',
      };
    }

    const queryDesc = EXHENTAI_SOURCE_DESCRIPTOR.queries.find(
      (q) => q.kind === input.kind,
    );
    if (!queryDesc) {
      return {
        type: 'error',
        code: 'invalid_query',
        scope: 'query',
        message: `ExHentai 不支持查询类型：${input.kind}`,
      };
    }

    if (!input.account_ref) {
      return {
        type: 'error',
        code: 'invalid_query',
        scope: 'query',
        message: 'ExHentai 查询必须指定已授权账号',
      };
    }

    if (input.checkpoint !== null) {
      return {
        type: 'error',
        code: 'invalid_checkpoint',
        scope: 'query',
        message: 'ExHentai 列表查询仅支持单轮分页，无法识别现有 checkpoint',
      };
    }

    const validation = validateQueryParams(queryDesc, input.params);
    if (!validation.ok) {
      const detail = Object.values(validation.errors).join('；');
      return {
        type: 'error',
        code: 'invalid_query',
        scope: 'query',
        message: `ExHentai 查询参数无效：${detail}`,
      };
    }

    let creds: ExhentaiCredentials | null;
    try {
      const store = new LocalCredentialStore(ctx.stateDir);
      creds = store.read(this.id, input.account_ref, ExhentaiCredentialSchema);
    } catch (err) {
      return {
        type: 'error',
        code: 'invalid_query',
        scope: 'query',
        message:
          err instanceof CredentialPathError
            ? err.message
            : '读取本地账号标识失败',
      };
    }

    if (!creds) {
      const reason = 'ExHentai 账号尚未配置凭据，请前往“来源与账号”完成授权';
      ctx.reportAccountStatus(input.account_ref, 'auth_required', reason);
      return {
        type: 'error',
        code: 'auth_required',
        scope: 'account',
        message: reason,
      };
    }

    const params = validation.value;
    let initialUrl: string;
    let limitPages: number;
    let alwaysWindowCoverage = false;

    if (input.kind === 'popular') {
      initialUrl = `${this.baseUrl}/popular`;
      limitPages = 1;
      alwaysWindowCoverage = true;
    } else if (input.kind === 'watched') {
      initialUrl = `${this.baseUrl}/watched`;
      limitPages = Number(params.limit_pages ?? 2);
    } else if (input.kind === 'favorites') {
      const favcat = String(params.favcat ?? 'all');
      initialUrl =
        favcat === 'all'
          ? `${this.baseUrl}/favorites.php`
          : `${this.baseUrl}/favorites.php?favcat=${encodeURIComponent(favcat)}`;
      limitPages = Number(params.limit_pages ?? 2);
    } else {
      // search
      const keyword =
        typeof params.keyword === 'string' ? params.keyword.trim() : '';
      limitPages = Number(params.limit_pages ?? 2);
      if (keyword.length > 0) {
        const searchParams = new URLSearchParams();
        searchParams.set('f_search', keyword);
        initialUrl = `${this.baseUrl}/?${searchParams.toString()}`;
      } else {
        initialUrl = `${this.baseUrl}/`;
      }
    }

    let activeCreds = creds;
    let cookieHeader = buildExhentaiCookieHeader(activeCreds);
    const secrets = collectSecrets(activeCreds);
    const visitedUrls = new Set<string>();
    let currentUrl: string | null = initialUrl;
    let reachedNaturalEnd = false;

    for (let pageNumber = 1; pageNumber <= limitPages; pageNumber += 1) {
      if (ctx.signal.aborted) {
        return {
          type: 'error',
          code: 'cancelled',
          scope: 'query',
          message: '刷新已取消',
        };
      }

      if (!currentUrl) {
        reachedNaturalEnd = true;
        break;
      }

      let response;
      try {
        response = await this.httpClient.get(currentUrl, {
          cookie: cookieHeader,
          signal: ctx.signal,
        });
      } catch (err) {
        if (isExhentaiAuthRedirectError(err)) {
          const safeMessage = redactSecretString(
            EXHENTAI_AUTH_REDIRECT_MESSAGE,
            secrets,
          );
          ctx.reportAccountStatus(
            input.account_ref,
            'auth_required',
            safeMessage,
          );
          return {
            type: 'error',
            code: 'auth_required',
            scope: 'account',
            message: safeMessage,
          };
        }
        const classified = classifyHttpError(err, { scope: 'source' });
        return {
          ...classified,
          ...(classified.message
            ? { message: redactSecretString(classified.message, secrets) }
            : {}),
        };
      }

      visitedUrls.add(response.finalUrl);

      const igneousAction = parseIgneousSetCookie(
        response.headers,
        response.finalUrl,
      );
      if (igneousAction.kind === 'rotated') {
        secrets.push(
          igneousAction.value,
          buildExhentaiCookieHeader({
            ...activeCreds,
            igneous: igneousAction.value,
          }),
        );
      }

      const httpError = classifyHttpResponse(response, {
        authScope: 'account',
        rateLimitScope: 'source',
        forbiddenScope: 'source',
        confirmationScope: 'account',
        notFoundCode: 'invalid_query',
        sadPandaAsAuthRequired: true,
      });

      if (httpError) {
        if (
          httpError.code === 'parse_failed' &&
          igneousAction.kind === 'rejected'
        ) {
          const safeMessage = redactSecretString(
            EXHENTAI_IGNEOUS_REJECTED_MESSAGE,
            secrets,
          );
          ctx.reportAccountStatus(
            input.account_ref,
            'auth_required',
            safeMessage,
          );
          return {
            type: 'error',
            code: 'auth_required',
            scope: 'account',
            message: safeMessage,
          };
        }

        const safeMessage = httpError.message
          ? redactSecretString(httpError.message, secrets)
          : undefined;
        // CRITICAL: Only report auth_required on explicit auth failure (Sad Panda image/*, 401, login redirect/wall, Set-Cookie igneous=mystery/expired).
        // Ordinary HTTP 403 (-> limited) and bare blank 200 (-> parse_failed) NEVER infer account expiration!
        if (httpError.code === 'auth_required') {
          ctx.reportAccountStatus(
            input.account_ref,
            'auth_required',
            safeMessage ?? 'ExHentai 账号凭据无效或已过期',
          );
        } else if (httpError.code === 'confirmation_required') {
          ctx.reportAccountStatus(
            input.account_ref,
            'confirmation_required',
            safeMessage ?? 'ExHentai 返回内容确认页',
          );
        }
        return {
          ...httpError,
          ...(safeMessage !== undefined ? { message: safeMessage } : {}),
        };
      }

      const parsed = parseEhentaiListHtml(response.body, {
        sourceId: 'exhentai',
        canonicalHost: 'exhentai.org',
        pageUrl: response.finalUrl,
        allowedHosts: this.allowedHosts,
        allowLoopbackForTests: this.allowLoopbackForTests,
        isToplist: false,
      });

      if (!parsed.ok) {
        if (
          parsed.code === 'parse_failed' &&
          igneousAction.kind === 'rejected'
        ) {
          const safeMessage = redactSecretString(
            EXHENTAI_IGNEOUS_REJECTED_MESSAGE,
            secrets,
          );
          ctx.reportAccountStatus(
            input.account_ref,
            'auth_required',
            safeMessage,
          );
          return {
            type: 'error',
            code: 'auth_required',
            scope: 'account',
            message: safeMessage,
          };
        }

        const safeMessage = redactSecretString(parsed.message, secrets);
        if (parsed.code === 'auth_required') {
          ctx.reportAccountStatus(input.account_ref, 'auth_required', safeMessage);
          return {
            type: 'error',
            code: 'auth_required',
            scope: 'account',
            message: safeMessage,
          };
        }
        if (parsed.code === 'confirmation_required') {
          ctx.reportAccountStatus(
            input.account_ref,
            'confirmation_required',
            safeMessage,
          );
          return {
            type: 'error',
            code: 'confirmation_required',
            scope: 'account',
            message: safeMessage,
          };
        }
        return {
          type: 'error',
          code: parsed.code,
          scope: parsed.code === 'limited' ? 'source' : 'query',
          ...(parsed.retryAfterSeconds !== undefined
            ? { retry_after_s: parsed.retryAfterSeconds }
            : {}),
          message: safeMessage,
        };
      }

      if (
        igneousAction.kind === 'rotated' &&
        igneousAction.value !== activeCreds.igneous
      ) {
        const rotatedCandidate: ExhentaiCredentials = {
          ...activeCreds,
          igneous: igneousAction.value,
          updated_at: Date.now(),
        };
        const validatedRotation =
          ExhentaiCredentialSchema.safeParse(rotatedCandidate);
        if (validatedRotation.success) {
          activeCreds = validatedRotation.data;
          cookieHeader = buildExhentaiCookieHeader(activeCreds);
          try {
            const store = new LocalCredentialStore(ctx.stateDir);
            store.write(this.id, input.account_ref, activeCreds);
          } catch {
            // Best-effort atomic credential rotation persistence; never fail a healthy read-only refresh.
          }
        }
      }

      await ctx.emitPage({
        number: pageNumber,
        scanned: parsed.items.length,
        items: parsed.items,
      });

      if (parsed.isEmpty || !parsed.nextHref) {
        reachedNaturalEnd = true;
        break;
      }

      if (pageNumber >= limitPages) {
        break;
      }

      let nextResolved: URL;
      try {
        nextResolved = new URL(parsed.nextHref, response.finalUrl);
      } catch {
        return {
          type: 'error',
          code: 'parse_failed',
          scope: 'query',
          message: '下一页链接格式无效，无法继续翻页',
        };
      }

      try {
        nextResolved = this.httpClient.assertAllowed(nextResolved);
      } catch (err) {
        const classified = classifyHttpError(err, { scope: 'query' });
        return {
          ...classified,
          ...(classified.message
            ? { message: redactSecretString(classified.message, secrets) }
            : {}),
        };
      }

      const nextUrlStr = nextResolved.toString();
      if (visitedUrls.has(nextUrlStr)) {
        return {
          type: 'error',
          code: 'parse_failed',
          scope: 'query',
          message: '分页链接指向已访问页面，翻页未推进',
        };
      }

      currentUrl = nextUrlStr;
    }

    return {
      type: 'done',
      coverage: alwaysWindowCoverage
        ? 'window'
        : reachedNaturalEnd
          ? 'end'
          : 'window',
      checkpoint: null,
    };
  }
}
