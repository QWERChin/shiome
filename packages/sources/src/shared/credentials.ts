import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface CredentialSchema<T> {
  safeParse(input: unknown): { success: true; data: T } | { success: false };
}

export class CredentialPathError extends Error {
  public readonly code = 'INVALID_CREDENTIAL_PATH' as const;

  public constructor(message: string) {
    super(message);
    this.name = 'CredentialPathError';
  }
}

const SAFE_SOURCE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const SAFE_ACCOUNT_KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

/**
 * Validates a source ID strictly as a single safe path segment.
 */
export function assertSafeSourceId(sourceId: string): string {
  if (typeof sourceId !== 'string') {
    throw new CredentialPathError('来源标识必须是字符串');
  }
  const trimmed = sourceId.trim();
  if (!SAFE_SOURCE_ID_RE.test(trimmed)) {
    throw new CredentialPathError(`非法的来源路径标识：${trimmed || '(空)'}`);
  }
  return trimmed;
}

/**
 * Validates and converts an account reference into a safe single path segment.
 * Rejects path traversal attempts (.., /, \, null/control chars, leading dot).
 */
export function toSafeAccountKey(accountRef: string): string {
  if (typeof accountRef !== 'string') {
    throw new CredentialPathError('账号标识必须是字符串');
  }
  const trimmed = accountRef.trim();
  if (trimmed.length === 0 || trimmed.length > 256) {
    throw new CredentialPathError('账号标识不能为空且长度不能超过 256 个字符');
  }
  if (
    CONTROL_CHAR_RE.test(trimmed) ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('..') ||
    trimmed === '.' ||
    trimmed.startsWith('.')
  ) {
    throw new CredentialPathError('账号标识包含非法路径字符');
  }

  if (SAFE_ACCOUNT_KEY_RE.test(trimmed)) {
    return trimmed;
  }

  const asciiPrefix = trimmed
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .replace(/^_+/, '')
    .slice(0, 24);
  const prefix = asciiPrefix.length > 0 ? asciiPrefix : 'acct';
  const digest = crypto
    .createHash('sha256')
    .update(trimmed)
    .digest('hex')
    .slice(0, 16);
  return `${prefix}_${digest}`;
}

function assertPathContained(rootDir: string, targetPath: string): string {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetPath);
  if (
    resolvedTarget === resolvedRoot ||
    !resolvedTarget.startsWith(resolvedRoot + path.sep)
  ) {
    throw new CredentialPathError('目标凭据路径超出受保护状态目录范围');
  }
  return resolvedTarget;
}

function ensurePrivateDirSync(targetDir: string, rootDir: string): void {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetDir);
  if (
    resolvedTarget !== resolvedRoot &&
    !resolvedTarget.startsWith(resolvedRoot + path.sep)
  ) {
    throw new CredentialPathError('目标目录超出受保护根目录范围');
  }

  // Ensure root itself exists with 0o700
  fs.mkdirSync(resolvedRoot, { recursive: true, mode: 0o700 });
  fs.chmodSync(resolvedRoot, 0o700);

  if (resolvedTarget === resolvedRoot) {
    return;
  }

  const relative = path.relative(resolvedRoot, resolvedTarget);
  const segments = relative.split(path.sep).filter((seg) => seg.length > 0);
  let current = resolvedRoot;
  for (const seg of segments) {
    current = path.join(current, seg);
    fs.mkdirSync(current, { recursive: true, mode: 0o700 });
    fs.chmodSync(current, 0o700);
  }
}

function writePrivateFileAtomicSync(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  const suffix = `${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString('hex')}`;
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${suffix}.tmp`);
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, filePath);
    fs.chmodSync(filePath, 0o600);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

export interface ReadCredentialOptions {
  throwOnInvalid?: boolean;
}

/**
 * Manages protected local credential JSON files and session directories inside stateDir:
 * - Credentials: ${stateDir}/credentials/<sourceId>/<safeAccountKey>.json (dir 0o700, file 0o600, atomic write)
 * - Sessions:    ${stateDir}/sessions/<sourceId>/<safeAccountKey> (dir 0o700)
 */
export class LocalCredentialStore {
  public readonly stateDir: string;
  public readonly credentialsRoot: string;
  public readonly sessionsRoot: string;

  public constructor(stateDir: string) {
    if (typeof stateDir !== 'string' || stateDir.trim().length === 0) {
      throw new CredentialPathError('stateDir 不能为空');
    }
    this.stateDir = path.resolve(stateDir);
    this.credentialsRoot = path.join(this.stateDir, 'credentials');
    this.sessionsRoot = path.join(this.stateDir, 'sessions');
  }

  public getSafeSourceId(sourceId: string): string {
    return assertSafeSourceId(sourceId);
  }

  public getSafeAccountKey(accountRef: string): string {
    return toSafeAccountKey(accountRef);
  }

  public getCredentialPath(sourceId: string, accountRef: string): string {
    const safeSource = assertSafeSourceId(sourceId);
    const safeAccount = toSafeAccountKey(accountRef);
    const candidate = path.join(
      this.credentialsRoot,
      safeSource,
      `${safeAccount}.json`,
    );
    return assertPathContained(this.credentialsRoot, candidate);
  }

  public getSessionDir(sourceId: string, accountRef: string): string {
    const safeSource = assertSafeSourceId(sourceId);
    const safeAccount = toSafeAccountKey(accountRef);
    const candidate = path.join(this.sessionsRoot, safeSource, safeAccount);
    return assertPathContained(this.sessionsRoot, candidate);
  }

  public ensureSessionDir(sourceId: string, accountRef: string): string {
    const sessionDir = this.getSessionDir(sourceId, accountRef);
    ensurePrivateDirSync(sessionDir, this.sessionsRoot);
    return sessionDir;
  }

  public write<T extends Record<string, unknown>>(
    sourceId: string,
    accountRef: string,
    data: T,
  ): string {
    const filePath = this.getCredentialPath(sourceId, accountRef);
    ensurePrivateDirSync(path.dirname(filePath), this.credentialsRoot);
    writePrivateFileAtomicSync(filePath, `${JSON.stringify(data, null, 2)}\n`);
    return filePath;
  }

  public read<T = Record<string, unknown>>(
    sourceId: string,
    accountRef: string,
    schema?: CredentialSchema<T>,
    options?: ReadCredentialOptions,
  ): T | null {
    const filePath = this.getCredentialPath(sourceId, accountRef);
    let raw: string;
    try {
      raw = fs.readFileSync(filePath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return null;
      }
      throw err;
    }

    try {
      const parsed: unknown = JSON.parse(raw);
      if (schema) {
        const result = schema.safeParse(parsed);
        if (!result.success) {
          if (options?.throwOnInvalid) {
            throw new Error('本地凭据文件结构校验失败');
          }
          return null;
        }
        return result.data;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        if (options?.throwOnInvalid) {
          throw new Error('本地凭据文件必须是 JSON 对象');
        }
        return null;
      }
      return parsed as T;
    } catch (err) {
      if (options?.throwOnInvalid) {
        throw new Error(
          err instanceof Error
            ? redactSecretString(err.message)
            : '读取本地凭据失败',
        );
      }
      return null;
    }
  }

  public exists(sourceId: string, accountRef: string): boolean {
    const filePath = this.getCredentialPath(sourceId, accountRef);
    return fs.existsSync(filePath);
  }

  public delete(sourceId: string, accountRef: string): boolean {
    const filePath = this.getCredentialPath(sourceId, accountRef);
    if (!fs.existsSync(filePath)) {
      return false;
    }
    fs.rmSync(filePath, { force: true });
    return true;
  }

  public deleteSessionDir(sourceId: string, accountRef: string): boolean {
    const sessionDir = this.getSessionDir(sourceId, accountRef);
    if (!fs.existsSync(sessionDir)) {
      return false;
    }
    fs.rmSync(sessionDir, { recursive: true, force: true });
    return true;
  }

  public listAccountKeys(sourceId: string): string[] {
    const safeSource = assertSafeSourceId(sourceId);
    const dir = assertPathContained(
      this.credentialsRoot,
      path.join(this.credentialsRoot, safeSource),
    );
    if (!fs.existsSync(dir)) {
      return [];
    }
    return fs
      .readdirSync(dir)
      .filter((name) => name.endsWith('.json') && !name.startsWith('.'))
      .map((name) => name.slice(0, -'.json'.length))
      .sort();
  }
}

const SENSITIVE_KEY_NAMES =
  'ipb_pass_hash|ipb_member_id|igneous|hath_perks|cf_clearance|phpsessid|_jdb_session|remember_token|avs|api_hash|apihash|password|passwd|passhash|access_token|refresh_token|auth_key|session_string|session_id|phone_code|cookie|cookies|set-cookie|authorization|token|secret';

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
 * Redacts cookies, tokens, passwords, api_hash, session strings, and caller-provided secret literals.
 */
export function redactSecretString(
  input: string,
  extraSecrets?: readonly string[],
): string {
  if (!input) {
    return input;
  }

  let output = input;
  if (extraSecrets && extraSecrets.length > 0) {
    const sortedSecrets = Array.from(
      new Set(
        extraSecrets
          .filter((s): s is string => typeof s === 'string' && s.length >= 4)
          .sort((a, b) => b.length - a.length),
      ),
    );
    for (const secret of sortedSecrets) {
      output = output.split(secret).join('[REDACTED]');
    }
  }

  return output
    .replace(HEADER_SECRET_RE, (_m, header: string) => `${header}: [REDACTED]`)
    .replace(BEARER_RE, (_m, scheme: string) => `${scheme} [REDACTED]`)
    .replace(
      JSON_SECRET_RE,
      (_m, prefix: string, _val: string, suffix: string) =>
        `${prefix}[REDACTED]${suffix}`,
    )
    .replace(KV_SECRET_RE, (_m, prefix: string) => `${prefix}[REDACTED]`);
}

/**
 * Deeply redacts secrets inside strings, arrays, or plain objects.
 */
export function redactSecrets<T>(
  value: T,
  extraSecrets?: readonly string[],
  depth = 0,
): T {
  if (depth > 8) {
    return '[REDACTED]' as unknown as T;
  }
  if (typeof value === 'string') {
    return redactSecretString(value, extraSecrets) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) =>
      redactSecrets(item, extraSecrets, depth + 1),
    ) as unknown as T;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_EXACT_RE.test(key)) {
        out[key] = '[REDACTED]';
      } else {
        out[key] = redactSecrets(val, extraSecrets, depth + 1);
      }
    }
    return out as T;
  }
  return value;
}

export function redactError(
  err: unknown,
  extraSecrets?: readonly string[],
): string {
  const raw = err instanceof Error ? err.message : String(err);
  return redactSecretString(raw, extraSecrets);
}
