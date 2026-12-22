import type { SQLInputValue } from 'node:sqlite';
import type { z } from 'zod';
import {
  type AccountStateView,
  type ActiveRefreshRuntimeView,
  type AuthStatus,
  type AuthStep,
  type Coverage,
  CreateSubscriptionRequestSchema,
  type ErrorCode,
  type InboxCounts,
  type InboxFilter,
  type InboxQuery,
  type InboxResponse,
  type InternalTelegramMessagesQuery,
  type InternalTelegramMessagesResponse,
  type JsonObject,
  type MarkWorksReadRequest,
  MarkWorksReadRequestSchema,
  type MarkWorksReadResponse,
  type PageBatch,
  PageBatchSchema,
  PatchSubscriptionRequestSchema,
  type QueryInput,
  type QueryView,
  type ReadonlyInboxQuery,
  type ReadonlyInboxResponse,
  type ReadonlyQueryStatus,
  type ReadonlyRefresh,
  type ReadonlyStatusResponse,
  type ReadonlySummaryResponse,
  type ReadonlyTelegramQuery,
  type ReadonlyTelegramResponse,
  type RefreshDone,
  RefreshDoneSchema,
  type RefreshError,
  RefreshErrorSchema,
  type RefreshInput,
  type RefreshMode,
  type RefreshStatus,
  type RefreshSummary,
  type RefreshTriggerOutcome,
  type RefreshView,
  type RefreshesListResponse,
  type RefreshesQuery,
  type ReviewDecisionResponse,
  type ReviewFieldDiff,
  type ReviewRefSummary,
  type ReviewStatus,
  type ReviewView,
  type ReviewsListResponse,
  type SourceDescriptor,
  type SourceProcessState,
  type SourceView,
  type SubscriptionView,
  type ValidatedQueryParams,
  type WorkHitView,
  type WorkKey,
  type WorkView,
  validateQueryParams,
} from '@shiome/shared';
import { ShiomeDatabase } from './database.js';
import {
  DomainConflictError,
  DomainNotFoundError,
  DomainValidationError,
} from './errors.js';

export interface SourceStateRecord {
  source_id: string;
  paused: boolean;
  not_before: number | null;
}

export interface SetSourcePausedResult extends SourceStateRecord {
  interruptedRefreshIds: number[];
}

export interface QueryRow {
  id: number;
  subscription_id: number;
  source_id: string;
  account_ref: string | null;
  kind: string;
  params_json: string;
  retired_at: number | null;
  next_due_at: number;
  not_before: number | null;
  last_success_at: number | null;
  checkpoint_json: string | null;
}

export interface DueQueryRecord {
  query_id: number;
  source_id: string;
  subscription_id: number;
  account_ref: string | null;
}

export type CreateSubscriptionInput = z.input<
  typeof CreateSubscriptionRequestSchema
>;

export type PatchSubscriptionInput = z.input<
  typeof PatchSubscriptionRequestSchema
>;

export interface CreateSubscriptionOptions {
  now?: number;
  initialNextDueAt?: number;
}

export interface UpdateSubscriptionResult {
  subscription: SubscriptionView;
  interruptedRefreshIds: number[];
  affectedSourceIds: string[];
}

export interface DeleteSubscriptionResult {
  deleted: boolean;
  interruptedRefreshIds: number[];
  affectedSourceIds: string[];
}

export type RefreshRejectOutcome = Exclude<
  RefreshTriggerOutcome,
  'started' | 'queued'
>;

export type RefreshEligibilityResult =
  | {
      ok: true;
      queryId: number;
      subscriptionId: number;
      sourceId: string;
      accountRef: string | null;
      mode: RefreshMode;
    }
  | {
      ok: false;
      outcome: RefreshRejectOutcome;
      existingRefreshId?: number;
      notBefore?: number | null;
      message: string;
    };

export type ClaimRefreshResult =
  | {
      ok: true;
      refreshId: number;
      queryId: number;
      subscriptionId: number;
      sourceId: string;
      accountRef: string | null;
      mode: RefreshMode;
      input: RefreshInput;
    }
  | {
      ok: false;
      outcome: RefreshRejectOutcome;
      existingRefreshId?: number;
      notBefore?: number | null;
      message: string;
    };

export type CommitBatchResult =
  | { ok: true; batches: number; scanned: number }
  | { ok: false; reason: string };

export interface CompleteRefreshResult {
  ok: boolean;
  reason?: string;
}

interface ValidatedQuerySpec {
  source_id: string;
  account_ref: string | null;
  kind: string;
  params: ValidatedQueryParams;
  params_json: string;
}

interface QueryWithStateRow extends QueryRow {
  sub_enabled: number;
  sub_interval_s: number;
  sub_name: string;
  source_paused: number;
  source_not_before: number | null;
  auth_status: AuthStatus | null;
  account_not_before: number | null;
}

interface RefreshDbRow {
  id: number;
  query_id: number;
  started_at: number;
  ended_at: number | null;
  status: RefreshStatus;
  batches: number;
  scanned: number;
  coverage: Coverage | null;
  error_code: ErrorCode | null;
  error_message: string | null;
}

interface WorkDbRow {
  id: number;
  first_seen_at: number;
  baseline: number;
  read_at: number | null;
}

function canonicalizeValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  const obj = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(obj).sort()) {
    const entry = obj[key];
    if (entry !== undefined) {
      sorted[key] = canonicalizeValue(entry);
    }
  }
  return sorted;
}

function canonicalizeJson(value: unknown): string {
  return JSON.stringify(canonicalizeValue(value));
}

function parseJsonObject(raw: string | null): JsonObject | null {
  if (raw === null) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as JsonObject;
    }
    return null;
  } catch {
    return null;
  }
}

function parseStringArrayJson(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((item): item is string => typeof item === 'string');
    }
    return [];
  } catch {
    return [];
  }
}

function mergeMetadataJson(
  existingJson: string | null,
  incoming: JsonObject | undefined,
): string | null {
  if (incoming === undefined) {
    return existingJson;
  }
  const merged: Record<string, unknown> = {
    ...(parseJsonObject(existingJson) ?? {}),
  };
  for (const [key, val] of Object.entries(incoming)) {
    if (val !== undefined) {
      merged[key] = val;
    }
  }
  return JSON.stringify(merged);
}

function computeEffectiveNotBefore(
  sourceNotBefore: number | null,
  accountNotBefore: number | null,
  queryNotBefore: number | null,
  now?: number,
): number | null {
  const candidates = [sourceNotBefore, accountNotBefore, queryNotBefore].filter(
    (v): v is number => v !== null && v !== undefined,
  );
  if (candidates.length === 0) {
    return null;
  }
  const maxVal = Math.max(...candidates);
  if (now !== undefined && maxVal <= now) {
    return null;
  }
  return maxVal;
}

export const TITLE_MATCH_REVIEW_REASON = '标题相同但缺少共同确定标识';
export const MAX_SAME_SOURCE_WORKS_FOR_TITLE_REVIEW = 2;
export const MAX_TOTAL_WORKS_FOR_TITLE_REVIEW = 4;

const PURE_URL_TITLE_RE =
  /^(?:https?:\/\/|t\.me\/|telegra\.ph\/|graph\.org\/|www\.)\S+$/i;
const STRONG_KEY_LABEL_RE = /^[a-z0-9]+(?:\.[a-z0-9]+)+:[a-z0-9._/-]+$/i;
const SYSTEM_PLACEHOLDER_TITLE_RE =
  /^(?:频道消息|telegram\s*消息|消息|message|post|msg)\s*#?\d+$/i;
const TELEGRAM_WEBPAGE_PLACEHOLDER_RE =
  /^telegram:\s*(?:contact|view|join)\b/i;
const LABEL_ONLY_TITLE_RE =
  /^(?:标题|名称|作品|作者|画师|社团|链接|地址|标签|简介|说明|来源|目录|合集|编号|番号|title|name|author|artist|circle|link|url|source|tag|tags|desc|description|info)\s*[:：]$/i;
const CJK_DATE_ONLY_RE = /^\d{2,4}年\d{1,2}月(?:\d{1,2}日?)?$/u;
const EPISODE_ONLY_RE =
  /^(?:第?\d+(?:话|話|集|卷|章|期|部|篇|回|p|页|頁)|(?:ep|episode|ch|chapter|vol|volume|part|pt|no|issue|page|p)\d+)$/iu;
const CJK_SCRIPT_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const OUTER_DECORATION_RE =
  /^[\s【】[\]()（）《》<>「」『』"'`~!*#\-_=+—–·•:：;；,.。?!！？/|\\]+|[\s【】[\]()（）《》<>「」『』"'`~!*#\-_=+—–·•:：;；,.。?!！？/|\\]+$/gu;

const GENERIC_PLACEHOLDER_TITLES = new Set<string>([
  'untitled',
  'no title',
  'unknown',
  'none',
  'null',
  'n/a',
  '无标题',
  '未命名',
  '未知标题',
  '暂无标题',
  'telegram',
  'telegraph',
  'telegra.ph',
  'graph.org',
  'e-hentai',
  'e-hentai.org',
  'exhentai',
  'exhentai.org',
  'e-hentai galleries',
  'exhentai galleries',
  '403 forbidden',
  '404 not found',
  'just a moment',
  'access denied',
  'cloudflare',
]);

function normalizeTitle(title: string): string {
  return title.trim().toLowerCase();
}

export function isEligibleReviewTitle(title: string): boolean {
  const norm = normalizeTitle(title);
  if (norm.length === 0) {
    return false;
  }

  if (
    PURE_URL_TITLE_RE.test(norm) ||
    STRONG_KEY_LABEL_RE.test(norm) ||
    SYSTEM_PLACEHOLDER_TITLE_RE.test(norm) ||
    TELEGRAM_WEBPAGE_PLACEHOLDER_RE.test(norm) ||
    LABEL_ONLY_TITLE_RE.test(norm)
  ) {
    return false;
  }

  const strippedOuter = norm.replace(OUTER_DECORATION_RE, '').trim();
  if (
    strippedOuter.length === 0 ||
    GENERIC_PLACEHOLDER_TITLES.has(strippedOuter)
  ) {
    return false;
  }

  // Reject lines made purely of hashtags (#tag), mentions (@handle), and separators/emojis.
  const tokens = norm.split(/[\s,，、/|;；·•]+/u).filter((t) => t.length > 0);
  if (
    tokens.length > 0 &&
    tokens.every(
      (tok) =>
        tok.startsWith('#') ||
        tok.startsWith('@') ||
        !/[\p{L}\p{N}]/u.test(tok),
    )
  ) {
    return false;
  }

  const core = norm.replace(/[^\p{L}\p{N}]+/gu, '');
  if (core.length === 0) {
    return false;
  }

  if (
    /^\d+$/.test(core) ||
    CJK_DATE_ONLY_RE.test(core) ||
    EPISODE_ONLY_RE.test(core)
  ) {
    return false;
  }

  if (CJK_SCRIPT_RE.test(core)) {
    return core.length >= 3;
  }

  const letterCount = core.match(/\p{L}/gu)?.length ?? 0;
  return core.length >= 4 && letterCount >= 2;
}

function extractTelegramChannelKey(
  sourceId: string,
  remoteId: string,
  metadata: JsonObject | string | null | undefined,
): string | null {
  if (sourceId !== 'telegram') {
    return null;
  }

  let metaObj: JsonObject | null = null;
  if (typeof metadata === 'string') {
    try {
      const parsed = JSON.parse(metadata) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        metaObj = parsed as JsonObject;
      }
    } catch {
      metaObj = null;
    }
  } else if (metadata && typeof metadata === 'object') {
    metaObj = metadata;
  }

  const channelId = metaObj?.channel_id;
  if (typeof channelId === 'string' && channelId.trim().length > 0) {
    return channelId.trim();
  }
  if (typeof channelId === 'number' && Number.isFinite(channelId)) {
    return String(channelId);
  }

  const colonIdx = remoteId.lastIndexOf(':');
  if (colonIdx > 0) {
    return remoteId.slice(0, colonIdx);
  }
  return '';
}

function querySignature(
  sourceId: string,
  accountRef: string | null,
  kind: string,
  canonicalParamsJson: string,
): string {
  return JSON.stringify([sourceId, accountRef, kind, canonicalParamsJson]);
}

function toRefreshSummary(row: RefreshDbRow): RefreshSummary {
  return {
    id: row.id,
    query_id: row.query_id,
    started_at: row.started_at,
    ended_at: row.ended_at,
    status: row.status,
    batches: row.batches,
    scanned: row.scanned,
    coverage: row.coverage,
    error_code: row.error_code,
    error_message: row.error_message,
  };
}

function stringifyMetadataValue(value: unknown): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return JSON.stringify(value);
}

function compareReviewRefs(
  left: ReviewRefSummary,
  right: ReviewRefSummary,
): { matched: ReviewFieldDiff[]; conflicting: ReviewFieldDiff[] } {
  const matched: ReviewFieldDiff[] = [];
  const conflicting: ReviewFieldDiff[] = [];

  const comparePair = (
    field: string,
    leftVal: string | null,
    rightVal: string | null,
  ): void => {
    if (leftVal === null || rightVal === null) {
      return;
    }
    const diff: ReviewFieldDiff = { field, left: leftVal, right: rightVal };
    if (leftVal.trim().toLowerCase() === rightVal.trim().toLowerCase()) {
      matched.push(diff);
    } else {
      conflicting.push(diff);
    }
  };

  comparePair('title', left.title, right.title);

  const leftKey = left.key ? `${left.key.namespace}:${left.key.value}` : null;
  const rightKey = right.key
    ? `${right.key.namespace}:${right.key.value}`
    : null;
  comparePair('key', leftKey, rightKey);

  const leftMeta = left.metadata ?? {};
  const rightMeta = right.metadata ?? {};
  const metaKeys = Array.from(
    new Set([...Object.keys(leftMeta), ...Object.keys(rightMeta)]),
  ).sort();
  for (const key of metaKeys) {
    comparePair(
      key,
      stringifyMetadataValue(leftMeta[key]),
      stringifyMetadataValue(rightMeta[key]),
    );
  }

  return { matched, conflicting };
}

export const DEFAULT_MAX_TELEGRAM_RAW_MESSAGES_PER_QUERY = 5000;

export interface ShiomeRepositoryOptions {
  maxTelegramRawMessagesPerQuery?: number;
}

export class ShiomeRepository {
  readonly db: ShiomeDatabase;
  private readonly getDescriptors: () => readonly SourceDescriptor[];
  private readonly maxTelegramRawMessagesPerQuery: number;

  constructor(
    db: ShiomeDatabase,
    getDescriptors: () => readonly SourceDescriptor[],
    options?: ShiomeRepositoryOptions,
  ) {
    this.db = db;
    this.getDescriptors = getDescriptors;
    const rawLimit =
      options?.maxTelegramRawMessagesPerQuery ??
      DEFAULT_MAX_TELEGRAM_RAW_MESSAGES_PER_QUERY;
    this.maxTelegramRawMessagesPerQuery =
      Number.isInteger(rawLimit) && rawLimit > 0
        ? rawLimit
        : DEFAULT_MAX_TELEGRAM_RAW_MESSAGES_PER_QUERY;
    this.pruneNoisyPendingTitleReviews();
  }

  private getDescriptorMap(): Map<string, SourceDescriptor> {
    const map = new Map<string, SourceDescriptor>();
    for (const desc of this.getDescriptors()) {
      map.set(desc.id, desc);
    }
    return map;
  }

  private findDescriptor(sourceId: string): SourceDescriptor | undefined {
    return this.getDescriptors().find((d) => d.id === sourceId);
  }

  private getSourceName(sourceId: string): string {
    return this.findDescriptor(sourceId)?.name ?? sourceId;
  }

  private validateQuerySpec(input: QueryInput): ValidatedQuerySpec {
    const descriptor = this.findDescriptor(input.source_id);
    if (!descriptor) {
      throw new DomainValidationError(
        'UNKNOWN_SOURCE',
        `未知来源：${input.source_id}`,
        { source_id: input.source_id },
      );
    }

    const queryDesc = descriptor.queries.find((q) => q.kind === input.kind);
    if (!queryDesc) {
      throw new DomainValidationError(
        'UNKNOWN_QUERY_KIND',
        `来源 ${descriptor.name} 不支持查询类型：${input.kind}`,
        { source_id: input.source_id, kind: input.kind },
      );
    }

    const trimmedAccount = input.account_ref?.trim() ?? '';
    const accountRef = trimmedAccount.length > 0 ? trimmedAccount : null;

    if (descriptor.access === 'account' && accountRef === null) {
      throw new DomainValidationError(
        'ACCOUNT_REF_REQUIRED',
        `来源 ${descriptor.name} 需要指定逻辑账号`,
        { source_id: input.source_id, field: 'account_ref' },
      );
    }
    if (descriptor.access === 'public' && accountRef !== null) {
      throw new DomainValidationError(
        'ACCOUNT_REF_NOT_ALLOWED',
        `公开来源 ${descriptor.name} 不允许指定账号`,
        { source_id: input.source_id, field: 'account_ref' },
      );
    }

    const validated = validateQueryParams(queryDesc, input.params);
    if (!validated.ok) {
      throw new DomainValidationError(
        'INVALID_QUERY_PARAMS',
        Object.values(validated.errors).join('；') || '查询参数无效',
        {
          source_id: input.source_id,
          kind: input.kind,
          errors: validated.errors,
        },
      );
    }

    return {
      source_id: descriptor.id,
      account_ref: accountRef,
      kind: queryDesc.kind,
      params: validated.value,
      params_json: canonicalizeJson(validated.value),
    };
  }

  private validateQueryList(inputs: QueryInput[]): ValidatedQuerySpec[] {
    const specs: ValidatedQuerySpec[] = [];
    const seen = new Set<string>();
    for (const input of inputs) {
      const spec = this.validateQuerySpec(input);
      const sig = querySignature(
        spec.source_id,
        spec.account_ref,
        spec.kind,
        spec.params_json,
      );
      if (seen.has(sig)) {
        throw new DomainValidationError(
          'DUPLICATE_QUERY',
          `同一订阅中不能包含重复的查询条件（${spec.source_id}/${spec.kind}）`,
          { source_id: spec.source_id, kind: spec.kind },
        );
      }
      seen.add(sig);
      specs.push(spec);
    }
    return specs;
  }

  // ---------------------------------------------------------------------------
  // Source & Account State
  // ---------------------------------------------------------------------------

  getSourceState(sourceId: string): SourceStateRecord {
    const row = this.db.db
      .prepare(
        `SELECT source_id, paused, not_before
         FROM source_state
         WHERE source_id = ?`,
      )
      .get(sourceId) as
      | { source_id: string; paused: number; not_before: number | null }
      | undefined;

    if (!row) {
      return { source_id: sourceId, paused: false, not_before: null };
    }
    return {
      source_id: row.source_id,
      paused: Boolean(row.paused),
      not_before: row.not_before,
    };
  }

  setSourcePaused(
    sourceId: string,
    paused: boolean,
    now = Date.now(),
  ): SetSourcePausedResult {
    return this.db.transaction(() => {
      const knownInDescriptors = this.findDescriptor(sourceId) !== undefined;
      const knownInDb =
        this.db.db
          .prepare(
            `SELECT 1 FROM source_state WHERE source_id = ?
             UNION ALL
             SELECT 1 FROM queries WHERE source_id = ?
             LIMIT 1`,
          )
          .get(sourceId, sourceId) !== undefined;

      if (!knownInDescriptors && !knownInDb) {
        throw new DomainNotFoundError(
          'SOURCE_NOT_FOUND',
          `来源不存在：${sourceId}`,
          { source_id: sourceId },
        );
      }

      this.db.db
        .prepare(
          `INSERT INTO source_state (source_id, paused, not_before)
           VALUES (?, ?, NULL)
           ON CONFLICT(source_id) DO UPDATE SET paused = excluded.paused`,
        )
        .run(sourceId, paused ? 1 : 0);

      const interruptedRefreshIds: number[] = [];
      if (paused) {
        const runningRows = this.db.db
          .prepare(
            `SELECT r.id AS refresh_id, q.id AS query_id, s.interval_s
             FROM refreshes r
             JOIN queries q ON q.id = r.query_id
             JOIN subscriptions s ON s.id = q.subscription_id
             WHERE q.source_id = ? AND r.status = 'running'`,
          )
          .all(sourceId) as Array<{
          refresh_id: number;
          query_id: number;
          interval_s: number;
        }>;

        const interruptStmt = this.db.db.prepare(
          `UPDATE refreshes
           SET status = 'interrupted',
               ended_at = ?,
               error_code = 'cancelled',
               error_message = '来源已暂停'
           WHERE id = ? AND status = 'running'`,
        );
        const updateQueryDue = this.db.db.prepare(
          `UPDATE queries SET next_due_at = ? WHERE id = ?`,
        );

        for (const row of runningRows) {
          const res = interruptStmt.run(now, row.refresh_id);
          if (Number(res.changes) > 0) {
            interruptedRefreshIds.push(row.refresh_id);
            updateQueryDue.run(now + row.interval_s * 1000, row.query_id);
          }
        }
      }

      const state = this.getSourceState(sourceId);
      return {
        ...state,
        interruptedRefreshIds,
      };
    });
  }

  setSourceNotBefore(sourceId: string, notBefore: number): void {
    this.db.transaction(() => {
      this.setSourceNotBeforeInTx(sourceId, notBefore);
    });
  }

  private setSourceNotBeforeInTx(sourceId: string, notBefore: number): void {
    this.db.db
      .prepare(
        `INSERT INTO source_state (source_id, paused, not_before)
         VALUES (?, 0, ?)
         ON CONFLICT(source_id) DO UPDATE SET
           not_before = CASE
             WHEN source_state.not_before IS NULL OR excluded.not_before > source_state.not_before
             THEN excluded.not_before
             ELSE source_state.not_before
           END`,
      )
      .run(sourceId, notBefore);
  }

  getAccountState(
    sourceId: string,
    accountRef: string,
  ): AccountStateView | null {
    const row = this.db.db
      .prepare(
        `SELECT source_id, account_ref, auth_status, not_before
         FROM account_state
         WHERE source_id = ? AND account_ref = ?`,
      )
      .get(sourceId, accountRef) as
      | {
          source_id: string;
          account_ref: string;
          auth_status: AuthStatus;
          not_before: number | null;
        }
      | undefined;

    if (!row) {
      return null;
    }
    return {
      source_id: row.source_id,
      account_ref: row.account_ref,
      auth_status: row.auth_status,
      not_before: row.not_before,
    };
  }

  listAccountStates(sourceId?: string): AccountStateView[] {
    const rows = (
      sourceId !== undefined
        ? this.db.db
            .prepare(
              `SELECT source_id, account_ref, auth_status, not_before
               FROM account_state
               WHERE source_id = ?
               ORDER BY account_ref ASC`,
            )
            .all(sourceId)
        : this.db.db
            .prepare(
              `SELECT source_id, account_ref, auth_status, not_before
               FROM account_state
               ORDER BY source_id ASC, account_ref ASC`,
            )
            .all()
    ) as Array<{
      source_id: string;
      account_ref: string;
      auth_status: AuthStatus;
      not_before: number | null;
    }>;

    return rows.map((row) => ({
      source_id: row.source_id,
      account_ref: row.account_ref,
      auth_status: row.auth_status,
      not_before: row.not_before,
    }));
  }

  upsertAccountAuthStatus(
    sourceId: string,
    accountRef: string,
    authStatus: AuthStatus,
  ): AccountStateView {
    return this.db.transaction(() => {
      this.db.db
        .prepare(
          `INSERT INTO account_state (source_id, account_ref, auth_status, not_before)
           VALUES (?, ?, ?, NULL)
           ON CONFLICT(source_id, account_ref) DO UPDATE SET
             auth_status = excluded.auth_status`,
        )
        .run(sourceId, accountRef, authStatus);

      return this.getAccountState(sourceId, accountRef)!;
    });
  }

  setAccountNotBefore(
    sourceId: string,
    accountRef: string,
    notBefore: number,
  ): void {
    this.db.transaction(() => {
      this.setAccountNotBeforeInTx(sourceId, accountRef, notBefore);
    });
  }

  private setAccountNotBeforeInTx(
    sourceId: string,
    accountRef: string,
    notBefore: number,
  ): void {
    this.db.db
      .prepare(
        `INSERT INTO account_state (source_id, account_ref, auth_status, not_before)
         VALUES (?, ?, 'unknown', ?)
         ON CONFLICT(source_id, account_ref) DO UPDATE SET
           not_before = CASE
             WHEN account_state.not_before IS NULL OR excluded.not_before > account_state.not_before
             THEN excluded.not_before
             ELSE account_state.not_before
           END`,
      )
      .run(sourceId, accountRef, notBefore);
  }

  setQueryNotBefore(queryId: number, notBefore: number): void {
    this.db.transaction(() => {
      this.setQueryNotBeforeInTx(queryId, notBefore);
    });
  }

  private setQueryNotBeforeInTx(queryId: number, notBefore: number): void {
    this.db.db
      .prepare(
        `UPDATE queries
         SET not_before = CASE
           WHEN not_before IS NULL OR ? > not_before THEN ?
           ELSE not_before
         END
         WHERE id = ?`,
      )
      .run(notBefore, notBefore, queryId);
  }

  private buildSourceView(
    descriptor: SourceDescriptor,
    getProcessState: (sourceId: string) => SourceProcessState,
    getActiveAuthSession?: (
      sourceId: string,
      accountRef: string,
    ) => AuthStep | null,
  ): SourceView {
    const state = this.getSourceState(descriptor.id);
    const accounts = this.listAccountStates(descriptor.id).map((acc) => ({
      ...acc,
      active_auth_session: getActiveAuthSession
        ? getActiveAuthSession(descriptor.id, acc.account_ref)
        : null,
    }));

    const counts = this.db.db
      .prepare(
        `SELECT
           COUNT(DISTINCT q.subscription_id) AS subscription_count,
           COUNT(q.id) AS query_count,
           SUM(CASE WHEN s.enabled = 1 THEN 1 ELSE 0 END) AS enabled_query_count
         FROM queries q
         JOIN subscriptions s ON s.id = q.subscription_id
         WHERE q.source_id = ? AND q.retired_at IS NULL`,
      )
      .get(descriptor.id) as {
      subscription_count: number;
      query_count: number;
      enabled_query_count: number | null;
    };

    const enabledQueryCount = counts.enabled_query_count ?? 0;

    return {
      descriptor,
      paused: state.paused,
      not_before: state.not_before,
      accounts,
      subscription_count: counts.subscription_count,
      query_count: counts.query_count,
      active_query_count: state.paused ? 0 : enabledQueryCount,
      process_state: getProcessState(descriptor.id),
    };
  }

  listSources(
    getProcessState: (sourceId: string) => SourceProcessState,
    getActiveAuthSession?: (
      sourceId: string,
      accountRef: string,
    ) => AuthStep | null,
  ): SourceView[] {
    return this.getDescriptors().map((descriptor) =>
      this.buildSourceView(descriptor, getProcessState, getActiveAuthSession),
    );
  }

  getSourceView(
    sourceId: string,
    getProcessState: (sourceId: string) => SourceProcessState,
    getActiveAuthSession?: (
      sourceId: string,
      accountRef: string,
    ) => AuthStep | null,
  ): SourceView | null {
    const descriptor = this.findDescriptor(sourceId);
    if (!descriptor) {
      return null;
    }
    return this.buildSourceView(
      descriptor,
      getProcessState,
      getActiveAuthSession,
    );
  }

  hasActiveSubscriptionsForSource(sourceId: string): boolean {
    if (!this.findDescriptor(sourceId)) {
      return false;
    }
    const state = this.getSourceState(sourceId);
    if (state.paused) {
      return false;
    }
    const row = this.db.db
      .prepare(
        `SELECT 1 AS ok
         FROM queries q
         JOIN subscriptions s ON s.id = q.subscription_id
         WHERE q.source_id = ?
           AND q.retired_at IS NULL
           AND s.enabled = 1
         LIMIT 1`,
      )
      .get(sourceId);
    return row !== undefined;
  }

  // ---------------------------------------------------------------------------
  // Subscriptions & Queries
  // ---------------------------------------------------------------------------

  private getLatestRefreshMap(queryIds: number[]): Map<number, RefreshSummary> {
    const map = new Map<number, RefreshSummary>();
    if (queryIds.length === 0) {
      return map;
    }
    const placeholders = queryIds.map(() => '?').join(', ');
    const rows = this.db.db
      .prepare(
        `SELECT r.id, r.query_id, r.started_at, r.ended_at, r.status,
                r.batches, r.scanned, r.coverage, r.error_code, r.error_message
         FROM refreshes r
         WHERE r.id IN (
           SELECT MAX(r2.id)
           FROM refreshes r2
           WHERE r2.query_id IN (${placeholders})
           GROUP BY r2.query_id
         )`,
      )
      .all(...queryIds) as unknown as RefreshDbRow[];

    for (const row of rows) {
      map.set(row.query_id, toRefreshSummary(row));
    }
    return map;
  }

  private toQueryView(
    row: QueryWithStateRow,
    descriptorMap: Map<string, SourceDescriptor>,
    latestRefreshMap: Map<number, RefreshSummary>,
    now: number,
  ): QueryView {
    const descriptor = descriptorMap.get(row.source_id);
    const needsAccount =
      descriptor?.access === 'account' || row.account_ref !== null;
    return {
      id: row.id,
      subscription_id: row.subscription_id,
      source_id: row.source_id,
      source_name: descriptor?.name ?? null,
      account_ref: row.account_ref,
      kind: row.kind,
      params: parseJsonObject(row.params_json) ?? {},
      retired_at: row.retired_at,
      next_due_at: row.next_due_at,
      not_before: row.not_before,
      effective_not_before: computeEffectiveNotBefore(
        row.source_not_before,
        row.account_not_before,
        row.not_before,
        now,
      ),
      last_success_at: row.last_success_at,
      is_baseline_pending: row.last_success_at === null,
      checkpoint: parseJsonObject(row.checkpoint_json),
      auth_status: needsAccount ? (row.auth_status ?? 'unknown') : null,
      source_paused: Boolean(row.source_paused),
      last_refresh: latestRefreshMap.get(row.id) ?? null,
    };
  }

  listSubscriptions(opts?: {
    includeRetired?: boolean;
    now?: number;
  }): SubscriptionView[] {
    const includeRetired = opts?.includeRetired === true;
    const now = opts?.now ?? Date.now();
    const descriptorMap = this.getDescriptorMap();

    const subRows = this.db.db
      .prepare(
        `SELECT id, name, enabled, interval_s
         FROM subscriptions
         ORDER BY id ASC`,
      )
      .all() as Array<{
      id: number;
      name: string;
      enabled: number;
      interval_s: number;
    }>;

    if (subRows.length === 0) {
      return [];
    }

    const queryRows = this.db.db
      .prepare(
        `SELECT
           q.id, q.subscription_id, q.source_id, q.account_ref, q.kind,
           q.params_json, q.retired_at, q.next_due_at, q.not_before,
           q.last_success_at, q.checkpoint_json,
           s.enabled AS sub_enabled,
           s.interval_s AS sub_interval_s,
           s.name AS sub_name,
           COALESCE(ss.paused, 0) AS source_paused,
           ss.not_before AS source_not_before,
           acc.auth_status AS auth_status,
           acc.not_before AS account_not_before
         FROM queries q
         JOIN subscriptions s ON s.id = q.subscription_id
         LEFT JOIN source_state ss ON ss.source_id = q.source_id
         LEFT JOIN account_state acc
           ON acc.source_id = q.source_id AND acc.account_ref = q.account_ref
         ${includeRetired ? '' : 'WHERE q.retired_at IS NULL'}
         ORDER BY q.id ASC`,
      )
      .all() as unknown as QueryWithStateRow[];

    const latestRefreshMap = this.getLatestRefreshMap(
      queryRows.map((q) => q.id),
    );
    const queriesBySub = new Map<number, QueryView[]>();
    for (const qRow of queryRows) {
      const list = queriesBySub.get(qRow.subscription_id) ?? [];
      list.push(this.toQueryView(qRow, descriptorMap, latestRefreshMap, now));
      queriesBySub.set(qRow.subscription_id, list);
    }

    return subRows.map((sub) => ({
      id: sub.id,
      name: sub.name,
      enabled: Boolean(sub.enabled),
      interval_s: sub.interval_s,
      queries: queriesBySub.get(sub.id) ?? [],
    }));
  }

  getSubscription(
    id: number,
    opts?: { includeRetired?: boolean; now?: number },
  ): SubscriptionView | null {
    const includeRetired = opts?.includeRetired === true;
    const now = opts?.now ?? Date.now();
    const descriptorMap = this.getDescriptorMap();

    const sub = this.db.db
      .prepare(
        `SELECT id, name, enabled, interval_s
         FROM subscriptions
         WHERE id = ?`,
      )
      .get(id) as
      | { id: number; name: string; enabled: number; interval_s: number }
      | undefined;

    if (!sub) {
      return null;
    }

    const queryRows = this.db.db
      .prepare(
        `SELECT
           q.id, q.subscription_id, q.source_id, q.account_ref, q.kind,
           q.params_json, q.retired_at, q.next_due_at, q.not_before,
           q.last_success_at, q.checkpoint_json,
           s.enabled AS sub_enabled,
           s.interval_s AS sub_interval_s,
           s.name AS sub_name,
           COALESCE(ss.paused, 0) AS source_paused,
           ss.not_before AS source_not_before,
           acc.auth_status AS auth_status,
           acc.not_before AS account_not_before
         FROM queries q
         JOIN subscriptions s ON s.id = q.subscription_id
         LEFT JOIN source_state ss ON ss.source_id = q.source_id
         LEFT JOIN account_state acc
           ON acc.source_id = q.source_id AND acc.account_ref = q.account_ref
         WHERE q.subscription_id = ?
           ${includeRetired ? '' : 'AND q.retired_at IS NULL'}
         ORDER BY q.id ASC`,
      )
      .all(id) as unknown as QueryWithStateRow[];

    const latestRefreshMap = this.getLatestRefreshMap(
      queryRows.map((q) => q.id),
    );

    return {
      id: sub.id,
      name: sub.name,
      enabled: Boolean(sub.enabled),
      interval_s: sub.interval_s,
      queries: queryRows.map((qRow) =>
        this.toQueryView(qRow, descriptorMap, latestRefreshMap, now),
      ),
    };
  }

  createSubscription(
    req: CreateSubscriptionInput,
    optsOrNow?: number | CreateSubscriptionOptions,
  ): SubscriptionView {
    const now =
      typeof optsOrNow === 'number'
        ? optsOrNow
        : (optsOrNow?.now ?? Date.now());
    const initialNextDueAt =
      typeof optsOrNow === 'object' && optsOrNow?.initialNextDueAt !== undefined
        ? optsOrNow.initialNextDueAt
        : now;

    const parsed = CreateSubscriptionRequestSchema.safeParse(req);
    if (!parsed.success) {
      throw new DomainValidationError(
        'INVALID_SUBSCRIPTION',
        parsed.error.issues.map((i) => i.message).join('；') || '订阅参数无效',
        { issues: parsed.error.issues },
      );
    }

    const validatedQueries = this.validateQueryList(parsed.data.queries);

    const subId = this.db.transaction(() => {
      const subRes = this.db.db
        .prepare(
          `INSERT INTO subscriptions (name, enabled, interval_s)
           VALUES (?, ?, ?)`,
        )
        .run(
          parsed.data.name,
          parsed.data.enabled ? 1 : 0,
          parsed.data.interval_s,
        );
      const subscriptionId = Number(subRes.lastInsertRowid);

      const ensureAccount = this.db.db.prepare(
        `INSERT OR IGNORE INTO account_state (source_id, account_ref, auth_status, not_before)
         VALUES (?, ?, 'unknown', NULL)`,
      );
      const insertQuery = this.db.db.prepare(
        `INSERT INTO queries (
           subscription_id, source_id, account_ref, kind, params_json,
           retired_at, next_due_at, not_before, last_success_at, checkpoint_json
         ) VALUES (?, ?, ?, ?, ?, NULL, ?, NULL, NULL, NULL)`,
      );

      for (const spec of validatedQueries) {
        if (spec.account_ref !== null) {
          ensureAccount.run(spec.source_id, spec.account_ref);
        }
        insertQuery.run(
          subscriptionId,
          spec.source_id,
          spec.account_ref,
          spec.kind,
          spec.params_json,
          initialNextDueAt,
        );
      }

      return subscriptionId;
    });

    return this.getSubscription(subId, { now })!;
  }

  updateSubscription(
    id: number,
    req: PatchSubscriptionInput,
    now = Date.now(),
  ): UpdateSubscriptionResult {
    const parsed = PatchSubscriptionRequestSchema.safeParse(req);
    if (!parsed.success) {
      throw new DomainValidationError(
        'INVALID_SUBSCRIPTION_PATCH',
        parsed.error.issues.map((i) => i.message).join('；') ||
          '订阅更新参数无效',
        { issues: parsed.error.issues },
      );
    }

    const incomingQueries =
      parsed.data.queries !== undefined
        ? this.validateQueryList(parsed.data.queries)
        : undefined;

    const { interruptedRefreshIds, affectedSourceIds } = this.db.transaction(
      () => {
        const existingSub = this.db.db
          .prepare(
            `SELECT id, name, enabled, interval_s
             FROM subscriptions
             WHERE id = ?`,
          )
          .get(id) as
          | { id: number; name: string; enabled: number; interval_s: number }
          | undefined;

        if (!existingSub) {
          throw new DomainNotFoundError(
            'SUBSCRIPTION_NOT_FOUND',
            `订阅 #${id} 不存在`,
            { subscription_id: id },
          );
        }

        const newName = parsed.data.name ?? existingSub.name;
        const newEnabled =
          parsed.data.enabled !== undefined
            ? parsed.data.enabled
            : Boolean(existingSub.enabled);
        const newIntervalS = parsed.data.interval_s ?? existingSub.interval_s;

        const interrupted: number[] = [];
        const affectedSources = new Set<string>();

        const activeQueries = this.db.db
          .prepare(
            `SELECT id, subscription_id, source_id, account_ref, kind,
                    params_json, retired_at, next_due_at, not_before,
                    last_success_at, checkpoint_json
             FROM queries
             WHERE subscription_id = ? AND retired_at IS NULL
             ORDER BY id ASC`,
          )
          .all(id) as unknown as QueryRow[];

        this.db.db
          .prepare(
            `UPDATE subscriptions
             SET name = ?, enabled = ?, interval_s = ?
             WHERE id = ?`,
          )
          .run(newName, newEnabled ? 1 : 0, newIntervalS, id);

        if (Boolean(existingSub.enabled) !== newEnabled) {
          for (const q of activeQueries) {
            affectedSources.add(q.source_id);
          }
        }

        const interruptQueryRunningRefreshes = (
          queryId: number,
          sourceId: string,
          message: string,
        ): void => {
          const runningRows = this.db.db
            .prepare(
              `SELECT id FROM refreshes WHERE query_id = ? AND status = 'running'`,
            )
            .all(queryId) as Array<{ id: number }>;

          for (const r of runningRows) {
            const res = this.db.db
              .prepare(
                `UPDATE refreshes
                 SET status = 'interrupted',
                     ended_at = ?,
                     error_code = 'cancelled',
                     error_message = ?
                 WHERE id = ? AND status = 'running'`,
              )
              .run(now, message, r.id);
            if (Number(res.changes) > 0) {
              interrupted.push(r.id);
              affectedSources.add(sourceId);
              this.db.db
                .prepare(`UPDATE queries SET next_due_at = ? WHERE id = ?`)
                .run(now + newIntervalS * 1000, queryId);
            }
          }
        };

        if (!newEnabled) {
          for (const q of activeQueries) {
            interruptQueryRunningRefreshes(q.id, q.source_id, '订阅已停用');
          }
        }

        if (
          parsed.data.interval_s !== undefined &&
          parsed.data.interval_s !== existingSub.interval_s
        ) {
          const updateDue = this.db.db.prepare(
            `UPDATE queries SET next_due_at = ? WHERE id = ?`,
          );
          for (const q of activeQueries) {
            if (q.last_success_at !== null) {
              updateDue.run(q.last_success_at + newIntervalS * 1000, q.id);
            }
          }
        }

        if (incomingQueries !== undefined) {
          const existingBySig = new Map<string, QueryRow>();
          for (const q of activeQueries) {
            const parsedExistingParams = parseJsonObject(q.params_json) ?? {};
            const sig = querySignature(
              q.source_id,
              q.account_ref,
              q.kind,
              canonicalizeJson(parsedExistingParams),
            );
            existingBySig.set(sig, q);
          }

          const incomingSigs = new Set<string>();
          for (const spec of incomingQueries) {
            incomingSigs.add(
              querySignature(
                spec.source_id,
                spec.account_ref,
                spec.kind,
                spec.params_json,
              ),
            );
          }

          // Retire removed or changed active queries while preserving historical hits.
          const retireStmt = this.db.db.prepare(
            `UPDATE queries SET retired_at = ? WHERE id = ?`,
          );
          for (const [sig, q] of existingBySig.entries()) {
            if (!incomingSigs.has(sig)) {
              retireStmt.run(now, q.id);
              affectedSources.add(q.source_id);
              interruptQueryRunningRefreshes(
                q.id,
                q.source_id,
                '查询条件已变更，旧查询已停用',
              );
            }
          }

          // Insert newly added or changed queries with fresh baseline.
          const ensureAccount = this.db.db.prepare(
            `INSERT OR IGNORE INTO account_state (source_id, account_ref, auth_status, not_before)
             VALUES (?, ?, 'unknown', NULL)`,
          );
          const insertQuery = this.db.db.prepare(
            `INSERT INTO queries (
               subscription_id, source_id, account_ref, kind, params_json,
               retired_at, next_due_at, not_before, last_success_at, checkpoint_json
             ) VALUES (?, ?, ?, ?, ?, NULL, ?, NULL, NULL, NULL)`,
          );
          for (const spec of incomingQueries) {
            const sig = querySignature(
              spec.source_id,
              spec.account_ref,
              spec.kind,
              spec.params_json,
            );
            if (!existingBySig.has(sig)) {
              if (spec.account_ref !== null) {
                ensureAccount.run(spec.source_id, spec.account_ref);
              }
              insertQuery.run(
                id,
                spec.source_id,
                spec.account_ref,
                spec.kind,
                spec.params_json,
                now,
              );
              affectedSources.add(spec.source_id);
            }
          }
        }

        return {
          interruptedRefreshIds: interrupted,
          affectedSourceIds: Array.from(affectedSources),
        };
      },
    );

    return {
      subscription: this.getSubscription(id, { now })!,
      interruptedRefreshIds,
      affectedSourceIds,
    };
  }

  deleteSubscription(id: number, now = Date.now()): DeleteSubscriptionResult {
    return this.db.transaction(() => {
      const existingSub = this.db.db
        .prepare(`SELECT id FROM subscriptions WHERE id = ?`)
        .get(id);
      if (!existingSub) {
        return {
          deleted: false,
          interruptedRefreshIds: [],
          affectedSourceIds: [],
        };
      }

      const queryRows = this.db.db
        .prepare(`SELECT id, source_id FROM queries WHERE subscription_id = ?`)
        .all(id) as Array<{ id: number; source_id: string }>;

      const queryIds = queryRows.map((q) => q.id);
      const affectedSourceIds = Array.from(
        new Set(queryRows.map((q) => q.source_id)),
      );
      const interruptedRefreshIds: number[] = [];

      if (queryIds.length > 0) {
        const placeholders = queryIds.map(() => '?').join(', ');
        const runningRows = this.db.db
          .prepare(
            `SELECT id FROM refreshes
             WHERE query_id IN (${placeholders}) AND status = 'running'`,
          )
          .all(...queryIds) as Array<{ id: number }>;

        for (const r of runningRows) {
          this.db.db
            .prepare(
              `UPDATE refreshes
               SET status = 'interrupted',
                   ended_at = ?,
                   error_code = 'cancelled',
                   error_message = '订阅已删除'
               WHERE id = ? AND status = 'running'`,
            )
            .run(now, r.id);
          interruptedRefreshIds.push(r.id);
        }

        this.db.db
          .prepare(`DELETE FROM hits WHERE query_id IN (${placeholders})`)
          .run(...queryIds);
        this.db.db
          .prepare(
            `DELETE FROM telegram_raw_messages WHERE query_id IN (${placeholders})`,
          )
          .run(...queryIds);
        this.db.db
          .prepare(`DELETE FROM refreshes WHERE query_id IN (${placeholders})`)
          .run(...queryIds);
      }

      this.db.db
        .prepare(`DELETE FROM queries WHERE subscription_id = ?`)
        .run(id);
      this.db.db.prepare(`DELETE FROM subscriptions WHERE id = ?`).run(id);

      return {
        deleted: true,
        interruptedRefreshIds,
        affectedSourceIds,
      };
    });
  }

  getQueryRow(queryId: number): QueryRow | null {
    const row = this.db.db
      .prepare(
        `SELECT id, subscription_id, source_id, account_ref, kind,
                params_json, retired_at, next_due_at, not_before,
                last_success_at, checkpoint_json
         FROM queries
         WHERE id = ?`,
      )
      .get(queryId) as unknown as QueryRow | undefined;

    return row ?? null;
  }

  getQueryView(queryId: number, now = Date.now()): QueryView | null {
    const row = this.db.db
      .prepare(
        `SELECT
           q.id, q.subscription_id, q.source_id, q.account_ref, q.kind,
           q.params_json, q.retired_at, q.next_due_at, q.not_before,
           q.last_success_at, q.checkpoint_json,
           s.enabled AS sub_enabled,
           s.interval_s AS sub_interval_s,
           s.name AS sub_name,
           COALESCE(ss.paused, 0) AS source_paused,
           ss.not_before AS source_not_before,
           acc.auth_status AS auth_status,
           acc.not_before AS account_not_before
         FROM queries q
         JOIN subscriptions s ON s.id = q.subscription_id
         LEFT JOIN source_state ss ON ss.source_id = q.source_id
         LEFT JOIN account_state acc
           ON acc.source_id = q.source_id AND acc.account_ref = q.account_ref
         WHERE q.id = ?`,
      )
      .get(queryId) as unknown as QueryWithStateRow | undefined;

    if (!row) {
      return null;
    }

    const descriptorMap = this.getDescriptorMap();
    const latestRefreshMap = this.getLatestRefreshMap([row.id]);
    return this.toQueryView(row, descriptorMap, latestRefreshMap, now);
  }

  listActiveQueriesForSubscription(subscriptionId: number): QueryRow[] {
    return this.db.db
      .prepare(
        `SELECT id, subscription_id, source_id, account_ref, kind,
                params_json, retired_at, next_due_at, not_before,
                last_success_at, checkpoint_json
         FROM queries
         WHERE subscription_id = ? AND retired_at IS NULL
         ORDER BY id ASC`,
      )
      .all(subscriptionId) as unknown as QueryRow[];
  }

  listDueQueries(now = Date.now()): DueQueryRecord[] {
    const descriptorMap = this.getDescriptorMap();
    const rows = this.db.db
      .prepare(
        `SELECT
           q.id AS query_id,
           q.source_id,
           q.subscription_id,
           q.account_ref,
           q.not_before AS query_not_before,
           ss.not_before AS source_not_before,
           acc.auth_status AS auth_status,
           acc.not_before AS account_not_before
         FROM queries q
         JOIN subscriptions s ON s.id = q.subscription_id
         LEFT JOIN source_state ss ON ss.source_id = q.source_id
         LEFT JOIN account_state acc
           ON acc.source_id = q.source_id AND acc.account_ref = q.account_ref
         WHERE q.retired_at IS NULL
           AND s.enabled = 1
           AND COALESCE(ss.paused, 0) = 0
           AND q.next_due_at <= ?
           AND NOT EXISTS (
             SELECT 1 FROM refreshes r
             WHERE r.query_id = q.id AND r.status = 'running'
           )
         ORDER BY q.next_due_at ASC, q.id ASC`,
      )
      .all(now) as Array<{
      query_id: number;
      source_id: string;
      subscription_id: number;
      account_ref: string | null;
      query_not_before: number | null;
      source_not_before: number | null;
      auth_status: AuthStatus | null;
      account_not_before: number | null;
    }>;

    const due: DueQueryRecord[] = [];
    for (const row of rows) {
      const desc = descriptorMap.get(row.source_id);
      if (!desc) {
        continue;
      }
      if (desc.access === 'account') {
        if (!row.account_ref || row.auth_status !== 'ready') {
          continue;
        }
      }
      const effectiveNotBefore = computeEffectiveNotBefore(
        row.source_not_before,
        row.account_not_before,
        row.query_not_before,
        now,
      );
      if (effectiveNotBefore !== null && effectiveNotBefore > now) {
        continue;
      }
      due.push({
        query_id: row.query_id,
        source_id: row.source_id,
        subscription_id: row.subscription_id,
        account_ref: row.account_ref,
      });
    }
    return due;
  }

  private evaluateRefreshEligibilityInTx(
    queryId: number,
    now: number,
  ):
    | { ok: true; row: QueryWithStateRow; mode: RefreshMode }
    | {
        ok: false;
        outcome: RefreshRejectOutcome;
        existingRefreshId?: number;
        notBefore?: number | null;
        message: string;
      } {
    const row = this.db.db
      .prepare(
        `SELECT
           q.id, q.subscription_id, q.source_id, q.account_ref, q.kind,
           q.params_json, q.retired_at, q.next_due_at, q.not_before,
           q.last_success_at, q.checkpoint_json,
           s.enabled AS sub_enabled,
           s.interval_s AS sub_interval_s,
           s.name AS sub_name,
           COALESCE(ss.paused, 0) AS source_paused,
           ss.not_before AS source_not_before,
           acc.auth_status AS auth_status,
           acc.not_before AS account_not_before
         FROM queries q
         JOIN subscriptions s ON s.id = q.subscription_id
         LEFT JOIN source_state ss ON ss.source_id = q.source_id
         LEFT JOIN account_state acc
           ON acc.source_id = q.source_id AND acc.account_ref = q.account_ref
         WHERE q.id = ?`,
      )
      .get(queryId) as unknown as QueryWithStateRow | undefined;

    if (!row) {
      return {
        ok: false,
        outcome: 'retired',
        message: `查询 #${queryId} 不存在`,
      };
    }

    if (row.retired_at !== null) {
      return {
        ok: false,
        outcome: 'retired',
        message: '该查询已停用',
      };
    }

    const descriptor = this.findDescriptor(row.source_id);
    if (!descriptor) {
      return {
        ok: false,
        outcome: 'source_missing',
        message: `来源 ${row.source_id} 当前不可用`,
      };
    }

    if (Boolean(row.source_paused)) {
      return {
        ok: false,
        outcome: 'source_paused',
        message: `来源 ${descriptor.name} 已暂停`,
      };
    }

    if (!Boolean(row.sub_enabled)) {
      return {
        ok: false,
        outcome: 'source_paused',
        message: '所属订阅已停用，请先启用订阅后再刷新',
      };
    }

    const running = this.db.db
      .prepare(
        `SELECT id FROM refreshes WHERE query_id = ? AND status = 'running' LIMIT 1`,
      )
      .get(queryId) as { id: number } | undefined;

    if (running) {
      return {
        ok: false,
        outcome: 'already_running',
        existingRefreshId: running.id,
        message: '该查询已在刷新中',
      };
    }

    if (descriptor.access === 'account') {
      const authStatus = row.auth_status ?? 'unknown';
      if (!row.account_ref || authStatus !== 'ready') {
        return {
          ok: false,
          outcome: 'auth_required',
          message:
            authStatus === 'confirmation_required'
              ? '账号需要二次确认后才能刷新'
              : '账号尚未完成授权，请先在来源页授权',
        };
      }
    }

    const effectiveNotBefore = computeEffectiveNotBefore(
      row.source_not_before,
      row.account_not_before,
      row.not_before,
      now,
    );
    if (effectiveNotBefore !== null && effectiveNotBefore > now) {
      return {
        ok: false,
        outcome: 'rate_limited',
        notBefore: effectiveNotBefore,
        message: '来源或账号正处于限流冷却期内，暂不能刷新',
      };
    }

    const mode: RefreshMode =
      row.last_success_at === null ? 'baseline' : 'incremental';

    return { ok: true, row, mode };
  }

  inspectRefreshEligibility(
    queryId: number,
    opts?: { manual?: boolean; now?: number },
  ): RefreshEligibilityResult {
    const now = opts?.now ?? Date.now();
    const check = this.evaluateRefreshEligibilityInTx(queryId, now);
    if (!check.ok) {
      return check;
    }
    return {
      ok: true,
      queryId: check.row.id,
      subscriptionId: check.row.subscription_id,
      sourceId: check.row.source_id,
      accountRef: check.row.account_ref,
      mode: check.mode,
    };
  }

  // ---------------------------------------------------------------------------
  // Refresh Transactions
  // ---------------------------------------------------------------------------

  claimRefresh(
    queryId: number,
    opts?: { manual?: boolean; now?: number },
  ): ClaimRefreshResult {
    const now = opts?.now ?? Date.now();

    return this.db.transaction(() => {
      const check = this.evaluateRefreshEligibilityInTx(queryId, now);
      if (!check.ok) {
        return check;
      }

      const { row, mode } = check;
      const res = this.db.db
        .prepare(
          `INSERT INTO refreshes (
             query_id, started_at, ended_at, status,
             batches, scanned, coverage, error_code, error_message
           ) VALUES (?, ?, NULL, 'running', 0, 0, NULL, NULL, NULL)`,
        )
        .run(row.id, now);
      const refreshId = Number(res.lastInsertRowid);

      const input: RefreshInput = {
        mode,
        kind: row.kind,
        account_ref: row.account_ref,
        params: parseJsonObject(row.params_json) ?? {},
        checkpoint: parseJsonObject(row.checkpoint_json),
      };

      return {
        ok: true,
        refreshId,
        queryId: row.id,
        subscriptionId: row.subscription_id,
        sourceId: row.source_id,
        accountRef: row.account_ref,
        mode,
        input,
      };
    });
  }

  private hasReviewBetweenWorksInTx(
    workIdA: number,
    workIdB: number,
    statuses: readonly ReviewStatus[],
  ): boolean {
    const placeholders = statuses.map(() => '?').join(', ');
    const row = this.db.db
      .prepare(
        `SELECT 1 AS hit
         FROM reviews rev
         JOIN refs r1 ON r1.id = rev.left_ref
         JOIN refs r2 ON r2.id = rev.right_ref
         WHERE rev.status IN (${placeholders})
           AND (
             (r1.work_id = ? AND r2.work_id = ?)
             OR (r1.work_id = ? AND r2.work_id = ?)
           )
         LIMIT 1`,
      )
      .get(...statuses, workIdA, workIdB, workIdB, workIdA);
    return row !== undefined;
  }

  private hasConflictingStrongKeysInTx(
    workIdA: number,
    workIdB: number,
  ): boolean {
    if (workIdA === workIdB) {
      return false;
    }
    const row = this.db.db
      .prepare(
        `SELECT 1 AS conflict
         FROM work_keys k1
         JOIN work_keys k2
           ON k1.namespace = k2.namespace
          AND k1.value != k2.value
         WHERE k1.work_id = ? AND k2.work_id = ?
         LIMIT 1`,
      )
      .get(workIdA, workIdB);
    return row !== undefined;
  }

  private prunePendingTitleReviewsBySourceTitleInTx(
    sourceId: string,
    normTitle: string,
  ): number {
    const res = this.db.db
      .prepare(
        `DELETE FROM reviews
         WHERE status = 'pending'
           AND reason = ?
           AND EXISTS (
             SELECT 1
             FROM refs r1
             JOIN entries e1 ON e1.id = r1.entry_id
             JOIN refs r2 ON r2.id = reviews.right_ref
             JOIN entries e2 ON e2.id = r2.entry_id
             WHERE r1.id = reviews.left_ref
               AND (
                 (e1.source_id = ? AND LOWER(TRIM(r1.title)) = ?)
                 OR (e2.source_id = ? AND LOWER(TRIM(r2.title)) = ?)
               )
           )`,
      )
      .run(
        TITLE_MATCH_REVIEW_REASON,
        sourceId,
        normTitle,
        sourceId,
        normTitle,
      );
    return Number(res.changes);
  }

  private prunePendingTitleReviewsByGlobalTitleInTx(normTitle: string): number {
    const res = this.db.db
      .prepare(
        `DELETE FROM reviews
         WHERE status = 'pending'
           AND reason = ?
           AND EXISTS (
             SELECT 1
             FROM refs r1
             JOIN refs r2 ON r2.id = reviews.right_ref
             WHERE r1.id = reviews.left_ref
               AND LOWER(TRIM(r1.title)) = ?
               AND LOWER(TRIM(r2.title)) = ?
           )`,
      )
      .run(TITLE_MATCH_REVIEW_REASON, normTitle, normTitle);
    return Number(res.changes);
  }

  /**
   * Idempotently prunes historical noisy `pending` title-only reviews that no longer
   * satisfy the tightened deduplication rules.
   * NEVER touches `accepted` / `rejected` human decisions or strong-key conflict reviews.
   */
  pruneNoisyPendingTitleReviews(): number {
    const pendingRows = this.db.db
      .prepare(
        `SELECT
           rev.left_ref,
           rev.right_ref,
           r1.work_id AS left_work_id,
           r1.title AS left_title,
           r1.metadata_json AS left_metadata_json,
           e1.source_id AS left_source_id,
           e1.remote_id AS left_remote_id,
           r2.work_id AS right_work_id,
           r2.title AS right_title,
           r2.metadata_json AS right_metadata_json,
           e2.source_id AS right_source_id,
           e2.remote_id AS right_remote_id
         FROM reviews rev
         JOIN refs r1 ON r1.id = rev.left_ref
         JOIN entries e1 ON e1.id = r1.entry_id
         JOIN refs r2 ON r2.id = rev.right_ref
         JOIN entries e2 ON e2.id = r2.entry_id
         WHERE rev.status = 'pending' AND rev.reason = ?`,
      )
      .all(TITLE_MATCH_REVIEW_REASON) as Array<{
      left_ref: number;
      right_ref: number;
      left_work_id: number;
      left_title: string;
      left_metadata_json: string | null;
      left_source_id: string;
      left_remote_id: string;
      right_work_id: number;
      right_title: string;
      right_metadata_json: string | null;
      right_source_id: string;
      right_remote_id: string;
    }>;

    if (pendingRows.length === 0) {
      return 0;
    }

    const selectTitleRefs = this.db.db.prepare(
      `SELECT r.work_id, e.source_id
       FROM refs r
       JOIN entries e ON e.id = r.entry_id
       WHERE LOWER(TRIM(r.title)) = ?`,
    );

    const titleStatsCache = new Map<
      string,
      { totalWorks: number; sourceWorks: Map<string, number> }
    >();
    const getTitleStats = (normTitle: string) => {
      const cached = titleStatsCache.get(normTitle);
      if (cached) {
        return cached;
      }
      const rows = selectTitleRefs.all(normTitle) as Array<{
        work_id: number;
        source_id: string;
      }>;
      const allWorks = new Set<number>();
      const bySource = new Map<string, Set<number>>();
      for (const row of rows) {
        allWorks.add(row.work_id);
        let set = bySource.get(row.source_id);
        if (!set) {
          set = new Set<number>();
          bySource.set(row.source_id, set);
        }
        set.add(row.work_id);
      }
      const sourceWorks = new Map<string, number>();
      for (const [src, set] of bySource.entries()) {
        sourceWorks.set(src, set.size);
      }
      const stats = { totalWorks: allWorks.size, sourceWorks };
      titleStatsCache.set(normTitle, stats);
      return stats;
    };

    const keyConflictCache = new Map<string, boolean>();
    const hasConflict = (workA: number, workB: number): boolean => {
      const a = Math.min(workA, workB);
      const b = Math.max(workA, workB);
      const cacheKey = `${a}:${b}`;
      const cached = keyConflictCache.get(cacheKey);
      if (cached !== undefined) {
        return cached;
      }
      const conflict = this.hasConflictingStrongKeysInTx(a, b);
      keyConflictCache.set(cacheKey, conflict);
      return conflict;
    };

    const toDelete: Array<{ left_ref: number; right_ref: number }> = [];
    for (const row of pendingRows) {
      const leftNorm = normalizeTitle(row.left_title);
      const rightNorm = normalizeTitle(row.right_title);

      let shouldPrune = false;
      if (row.left_work_id === row.right_work_id) {
        shouldPrune = true;
      } else if (leftNorm !== rightNorm || !isEligibleReviewTitle(row.left_title)) {
        shouldPrune = true;
      } else {
        const leftTgChannel = extractTelegramChannelKey(
          row.left_source_id,
          row.left_remote_id,
          row.left_metadata_json,
        );
        const rightTgChannel = extractTelegramChannelKey(
          row.right_source_id,
          row.right_remote_id,
          row.right_metadata_json,
        );
        if (leftTgChannel !== null && leftTgChannel === rightTgChannel) {
          shouldPrune = true;
        } else {
          const stats = getTitleStats(leftNorm);
          const leftSourceCount = stats.sourceWorks.get(row.left_source_id) ?? 0;
          const rightSourceCount = stats.sourceWorks.get(row.right_source_id) ?? 0;
          if (
            leftSourceCount > MAX_SAME_SOURCE_WORKS_FOR_TITLE_REVIEW ||
            rightSourceCount > MAX_SAME_SOURCE_WORKS_FOR_TITLE_REVIEW ||
            stats.totalWorks > MAX_TOTAL_WORKS_FOR_TITLE_REVIEW
          ) {
            shouldPrune = true;
          } else if (hasConflict(row.left_work_id, row.right_work_id)) {
            shouldPrune = true;
          }
        }
      }

      if (shouldPrune) {
        toDelete.push({ left_ref: row.left_ref, right_ref: row.right_ref });
      }
    }

    if (toDelete.length === 0) {
      return 0;
    }

    return this.db.transaction(() => {
      const delStmt = this.db.db.prepare(
        `DELETE FROM reviews
         WHERE left_ref = ? AND right_ref = ? AND status = 'pending' AND reason = ?`,
      );
      let removed = 0;
      for (const pair of toDelete) {
        const res = delStmt.run(
          pair.left_ref,
          pair.right_ref,
          TITLE_MATCH_REVIEW_REASON,
        );
        removed += Number(res.changes);
      }
      return removed;
    });
  }

  private findRepresentativeRefForWorkInTx(
    workId: number,
    preferredKey?: WorkKey,
  ): number | null {
    if (preferredKey) {
      const exact = this.db.db
        .prepare(
          `SELECT id FROM refs
           WHERE work_id = ? AND key_namespace = ? AND key_value = ?
           ORDER BY id ASC
           LIMIT 1`,
        )
        .get(workId, preferredKey.namespace, preferredKey.value) as
        | { id: number }
        | undefined;
      if (exact) {
        return exact.id;
      }
    }
    const first = this.db.db
      .prepare(`SELECT id FROM refs WHERE work_id = ? ORDER BY id ASC LIMIT 1`)
      .get(workId) as { id: number } | undefined;
    return first?.id ?? null;
  }

  private insertPendingReviewInTx(
    refA: number,
    refB: number,
    reason: string,
  ): void {
    if (refA === refB) {
      return;
    }
    const leftRef = Math.min(refA, refB);
    const rightRef = Math.max(refA, refB);
    this.db.db
      .prepare(
        `INSERT OR IGNORE INTO reviews (left_ref, right_ref, status, reason)
         VALUES (?, ?, 'pending', ?)`,
      )
      .run(leftRef, rightRef, reason);
  }

  private mergeWorksInTx(
    workIdA: number,
    workIdB: number,
  ): { survivorId: number; loserId: number } {
    if (workIdA === workIdB) {
      return { survivorId: workIdA, loserId: workIdA };
    }

    const workA = this.db.db
      .prepare(
        `SELECT id, first_seen_at, baseline, read_at FROM works WHERE id = ?`,
      )
      .get(workIdA) as unknown as WorkDbRow | undefined;
    const workB = this.db.db
      .prepare(
        `SELECT id, first_seen_at, baseline, read_at FROM works WHERE id = ?`,
      )
      .get(workIdB) as unknown as WorkDbRow | undefined;

    if (!workA || !workB) {
      throw new DomainNotFoundError(
        'WORK_NOT_FOUND',
        `合并目标作品不存在（${workIdA}, ${workIdB}）`,
      );
    }

    let survivor: WorkDbRow;
    let loser: WorkDbRow;
    if (workA.first_seen_at < workB.first_seen_at) {
      survivor = workA;
      loser = workB;
    } else if (workB.first_seen_at < workA.first_seen_at) {
      survivor = workB;
      loser = workA;
    } else if (workA.id < workB.id) {
      survivor = workA;
      loser = workB;
    } else {
      survivor = workB;
      loser = workA;
    }

    const mergedBaseline = Math.min(survivor.baseline, loser.baseline);
    let mergedReadAt: number | null;
    if (survivor.read_at !== null && loser.read_at !== null) {
      mergedReadAt = Math.max(survivor.read_at, loser.read_at);
    } else {
      mergedReadAt = survivor.read_at ?? loser.read_at;
    }

    this.db.db
      .prepare(
        `UPDATE works
         SET first_seen_at = ?, baseline = ?, read_at = ?
         WHERE id = ?`,
      )
      .run(survivor.first_seen_at, mergedBaseline, mergedReadAt, survivor.id);

    this.db.db
      .prepare(`UPDATE work_keys SET work_id = ? WHERE work_id = ?`)
      .run(survivor.id, loser.id);

    this.db.db
      .prepare(`UPDATE refs SET work_id = ? WHERE work_id = ?`)
      .run(survivor.id, loser.id);

    this.db.db.prepare(`DELETE FROM works WHERE id = ?`).run(loser.id);

    // Resolve any pending reviews whose both refs now belong to the surviving work.
    this.db.db
      .prepare(
        `UPDATE reviews
         SET status = 'accepted'
         WHERE status = 'pending'
           AND left_ref IN (SELECT id FROM refs WHERE work_id = ?)
           AND right_ref IN (SELECT id FROM refs WHERE work_id = ?)`,
      )
      .run(survivor.id, survivor.id);

    return { survivorId: survivor.id, loserId: loser.id };
  }

  commitBatch(
    refreshId: number,
    batch: PageBatch,
    now = Date.now(),
  ): CommitBatchResult {
    const parsedBatch = PageBatchSchema.safeParse(batch);
    if (!parsedBatch.success) {
      return {
        ok: false,
        reason: `invalid_batch:${parsedBatch.error.issues.map((i) => i.message).join('; ')}`,
      };
    }
    const validBatch = parsedBatch.data;

    return this.db.transaction(() => {
      const ctx = this.db.db
        .prepare(
          `SELECT
             r.id, r.query_id, r.status, r.batches, r.scanned,
             q.source_id, q.retired_at, q.last_success_at,
             s.enabled AS sub_enabled,
             COALESCE(ss.paused, 0) AS source_paused
           FROM refreshes r
           JOIN queries q ON q.id = r.query_id
           JOIN subscriptions s ON s.id = q.subscription_id
           LEFT JOIN source_state ss ON ss.source_id = q.source_id
           WHERE r.id = ?`,
        )
        .get(refreshId) as
        | {
            id: number;
            query_id: number;
            status: RefreshStatus;
            batches: number;
            scanned: number;
            source_id: string;
            retired_at: number | null;
            last_success_at: number | null;
            sub_enabled: number;
            source_paused: number;
          }
        | undefined;

      if (!ctx) {
        return { ok: false, reason: 'refresh_not_found' };
      }
      if (ctx.status !== 'running') {
        return { ok: false, reason: `refresh_not_running:${ctx.status}` };
      }
      if (validBatch.number !== ctx.batches + 1) {
        return {
          ok: false,
          reason: `unexpected_batch_number:expected_${ctx.batches + 1}_got_${validBatch.number}`,
        };
      }
      if (ctx.retired_at !== null) {
        return { ok: false, reason: 'query_retired' };
      }
      if (ctx.sub_enabled !== 1) {
        return { ok: false, reason: 'subscription_disabled' };
      }
      if (ctx.source_paused !== 0) {
        return { ok: false, reason: 'source_paused' };
      }

      const isBaseline = ctx.last_success_at === null;

      const selectEntry = this.db.db.prepare(
        `SELECT id, published FROM entries WHERE source_id = ? AND remote_id = ?`,
      );
      const insertEntry = this.db.db.prepare(
        `INSERT INTO entries (source_id, remote_id, published) VALUES (?, ?, ?)`,
      );
      const updateEntryPublished = this.db.db.prepare(
        `UPDATE entries SET published = ? WHERE id = ?`,
      );
      const selectRef = this.db.db.prepare(
        `SELECT id, title, metadata_json, key_namespace, key_value, work_id
         FROM refs
         WHERE entry_id = ? AND local_id = ?`,
      );
      const updateRefMeta = this.db.db.prepare(
        `UPDATE refs SET title = ?, metadata_json = ? WHERE id = ?`,
      );
      const updateRefKey = this.db.db.prepare(
        `UPDATE refs SET key_namespace = ?, key_value = ? WHERE id = ?`,
      );
      const selectWorkKey = this.db.db.prepare(
        `SELECT work_id FROM work_keys WHERE namespace = ? AND value = ?`,
      );
      const hasWorkAnyKey = this.db.db.prepare(
        `SELECT 1 AS has_key FROM work_keys WHERE work_id = ? LIMIT 1`,
      );
      const insertWork = this.db.db.prepare(
        `INSERT INTO works (first_seen_at, baseline, read_at) VALUES (?, ?, NULL)`,
      );
      const insertWorkKey = this.db.db.prepare(
        `INSERT INTO work_keys (namespace, value, work_id) VALUES (?, ?, ?)`,
      );
      const insertRef = this.db.db.prepare(
        `INSERT INTO refs (
           entry_id, local_id, title, metadata_json,
           key_namespace, key_value, work_id
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertHit = this.db.db.prepare(
        `INSERT OR IGNORE INTO hits (query_id, ref_id, first_hit_at)
         VALUES (?, ?, ?)`,
      );
      const promoteWorkToNew = this.db.db.prepare(
        `UPDATE works SET baseline = 0 WHERE id = ? AND baseline = 1`,
      );
      const findTitleCandidates = this.db.db.prepare(
        `SELECT r.id, r.work_id, e.source_id, e.remote_id, r.metadata_json
         FROM refs r
         JOIN entries e ON e.id = r.entry_id
         WHERE LOWER(TRIM(r.title)) = ?`,
      );

      for (const item of validBatch.items) {
        const existingEntry = selectEntry.get(ctx.source_id, item.id) as
          | { id: number; published: string | null }
          | undefined;

        let entryId: number;
        if (existingEntry) {
          entryId = existingEntry.id;
          if (
            item.published !== undefined &&
            item.published !== existingEntry.published
          ) {
            updateEntryPublished.run(item.published, entryId);
          }
        } else {
          const entryRes = insertEntry.run(
            ctx.source_id,
            item.id,
            item.published ?? null,
          );
          entryId = Number(entryRes.lastInsertRowid);
        }

        for (const refItem of item.refs) {
          const incomingKey: WorkKey | null = refItem.key
            ? {
                namespace: refItem.key.namespace,
                value: refItem.key.value,
              }
            : null;

          const existingRef = selectRef.get(entryId, refItem.id) as
            | {
                id: number;
                title: string;
                metadata_json: string | null;
                key_namespace: string | null;
                key_value: string | null;
                work_id: number;
              }
            | undefined;

          let refId: number;
          let currentWorkId: number;

          if (existingRef) {
            refId = existingRef.id;
            currentWorkId = existingRef.work_id;
            const mergedMeta = mergeMetadataJson(
              existingRef.metadata_json,
              refItem.metadata,
            );
            updateRefMeta.run(refItem.title, mergedMeta, refId);

            if (existingRef.key_namespace === null && incomingKey !== null) {
              // Case A: key backfill onto a previously keyless ref.
              const keyOwner = selectWorkKey.get(
                incomingKey.namespace,
                incomingKey.value,
              ) as { work_id: number } | undefined;

              if (!keyOwner) {
                updateRefKey.run(
                  incomingKey.namespace,
                  incomingKey.value,
                  refId,
                );
                insertWorkKey.run(
                  incomingKey.namespace,
                  incomingKey.value,
                  currentWorkId,
                );
              } else if (keyOwner.work_id === currentWorkId) {
                updateRefKey.run(
                  incomingKey.namespace,
                  incomingKey.value,
                  refId,
                );
              } else {
                const targetWorkId = keyOwner.work_id;
                const currentHasOtherKey =
                  hasWorkAnyKey.get(currentWorkId) !== undefined;
                const hasRejection = this.hasReviewBetweenWorksInTx(
                  currentWorkId,
                  targetWorkId,
                  ['rejected'],
                );

                if (!currentHasOtherKey && !hasRejection) {
                  const merged = this.mergeWorksInTx(
                    currentWorkId,
                    targetWorkId,
                  );
                  currentWorkId = merged.survivorId;
                  updateRefKey.run(
                    incomingKey.namespace,
                    incomingKey.value,
                    refId,
                  );
                } else if (
                  !hasRejection &&
                  !this.hasReviewBetweenWorksInTx(currentWorkId, targetWorkId, [
                    'pending',
                  ])
                ) {
                  const targetRefId = this.findRepresentativeRefForWorkInTx(
                    targetWorkId,
                    incomingKey,
                  );
                  if (targetRefId !== null) {
                    this.insertPendingReviewInTx(
                      refId,
                      targetRefId,
                      '补链标识冲突，需人工核对',
                    );
                  }
                }
              }
            } else if (
              existingRef.key_namespace !== null &&
              incomingKey !== null &&
              (existingRef.key_namespace !== incomingKey.namespace ||
                existingRef.key_value !== incomingKey.value)
            ) {
              // Case B: key changed on a ref that already had a confirmed key.
              // Never auto-rebind; surface a pending review if target belongs to another work and wasn't rejected.
              const keyOwner = selectWorkKey.get(
                incomingKey.namespace,
                incomingKey.value,
              ) as { work_id: number } | undefined;

              if (keyOwner && keyOwner.work_id !== currentWorkId) {
                const targetWorkId = keyOwner.work_id;
                const hasExistingReview = this.hasReviewBetweenWorksInTx(
                  currentWorkId,
                  targetWorkId,
                  ['rejected', 'pending'],
                );
                if (!hasExistingReview) {
                  const targetRefId = this.findRepresentativeRefForWorkInTx(
                    targetWorkId,
                    incomingKey,
                  );
                  if (targetRefId !== null) {
                    this.insertPendingReviewInTx(
                      refId,
                      targetRefId,
                      '原站标识变更冲突，需人工核对',
                    );
                  }
                }
              }
            }
          } else {
            // New ref.
            if (incomingKey !== null) {
              const keyOwner = selectWorkKey.get(
                incomingKey.namespace,
                incomingKey.value,
              ) as { work_id: number } | undefined;

              if (keyOwner) {
                currentWorkId = keyOwner.work_id;
              } else {
                const workRes = insertWork.run(now, isBaseline ? 1 : 0);
                currentWorkId = Number(workRes.lastInsertRowid);
                insertWorkKey.run(
                  incomingKey.namespace,
                  incomingKey.value,
                  currentWorkId,
                );
              }
            } else {
              const workRes = insertWork.run(now, isBaseline ? 1 : 0);
              currentWorkId = Number(workRes.lastInsertRowid);
            }

            const metadataJson =
              refItem.metadata !== undefined
                ? JSON.stringify(refItem.metadata)
                : null;
            const refRes = insertRef.run(
              entryId,
              refItem.id,
              refItem.title,
              metadataJson,
              incomingKey?.namespace ?? null,
              incomingKey?.value ?? null,
              currentWorkId,
            );
            refId = Number(refRes.lastInsertRowid);
          }

          // Record hit and apply baseline -> new promotion rule strictly on NEW incremental hits.
          const hitRes = insertHit.run(ctx.query_id, refId, now);
          if (Number(hitRes.changes) > 0 && !isBaseline) {
            promoteWorkToNew.run(currentWorkId);
          }

          // Deterministic candidate review detection for identical normalized titles across distinct works,
          // guarding against noisy/template titles, conflicting same-namespace keys, and O(N^2) explosion.
          const normTitle = normalizeTitle(refItem.title);
          if (isEligibleReviewTitle(refItem.title)) {
            const matchingRefs = findTitleCandidates.all(normTitle) as Array<{
              id: number;
              work_id: number;
              source_id: string;
              remote_id: string;
              metadata_json: string | null;
            }>;

            if (matchingRefs.length > 1) {
              const allWorkIds = new Set<number>();
              const worksBySource = new Map<string, Set<number>>();
              for (const row of matchingRefs) {
                allWorkIds.add(row.work_id);
                let srcWorks = worksBySource.get(row.source_id);
                if (!srcWorks) {
                  srcWorks = new Set<number>();
                  worksBySource.set(row.source_id, srcWorks);
                }
                srcWorks.add(row.work_id);
              }

              const incomingSourceWorkCount =
                worksBySource.get(ctx.source_id)?.size ?? 0;

              if (
                incomingSourceWorkCount > MAX_SAME_SOURCE_WORKS_FOR_TITLE_REVIEW
              ) {
                this.prunePendingTitleReviewsBySourceTitleInTx(
                  ctx.source_id,
                  normTitle,
                );
              } else if (allWorkIds.size > MAX_TOTAL_WORKS_FOR_TITLE_REVIEW) {
                this.prunePendingTitleReviewsByGlobalTitleInTx(normTitle);
              } else if (allWorkIds.size > 1) {
                const incomingTgChannel = extractTelegramChannelKey(
                  ctx.source_id,
                  item.id,
                  refItem.metadata,
                );
                const checkedWorks = new Set<number>();
                for (const cand of matchingRefs) {
                  if (cand.work_id === currentWorkId) {
                    continue;
                  }
                  if (
                    (worksBySource.get(cand.source_id)?.size ?? 0) >
                    MAX_SAME_SOURCE_WORKS_FOR_TITLE_REVIEW
                  ) {
                    continue;
                  }
                  const candTgChannel = extractTelegramChannelKey(
                    cand.source_id,
                    cand.remote_id,
                    cand.metadata_json,
                  );
                  if (
                    incomingTgChannel !== null &&
                    candTgChannel === incomingTgChannel
                  ) {
                    continue;
                  }
                  if (checkedWorks.has(cand.work_id)) {
                    continue;
                  }
                  checkedWorks.add(cand.work_id);
                  if (
                    this.hasConflictingStrongKeysInTx(
                      currentWorkId,
                      cand.work_id,
                    )
                  ) {
                    continue;
                  }
                  if (
                    !this.hasReviewBetweenWorksInTx(
                      currentWorkId,
                      cand.work_id,
                      ['rejected', 'pending'],
                    )
                  ) {
                    this.insertPendingReviewInTx(
                      refId,
                      cand.id,
                      TITLE_MATCH_REVIEW_REASON,
                    );
                  }
                }
              }
            }
          }
        }
      }

      if (
        ctx.source_id === 'telegram' &&
        validBatch.telegram_raw_messages &&
        validBatch.telegram_raw_messages.length > 0
      ) {
        const upsertTelegramRaw = this.db.db.prepare(
          `INSERT INTO telegram_raw_messages (
             query_id, channel_id, message_id, date_iso,
             raw_text, hidden_links_json, webpage_url, webpage_title, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(query_id, message_id) DO UPDATE SET
             channel_id = excluded.channel_id,
             date_iso = excluded.date_iso,
             raw_text = excluded.raw_text,
             hidden_links_json = excluded.hidden_links_json,
             webpage_url = excluded.webpage_url,
             webpage_title = excluded.webpage_title,
             updated_at = excluded.updated_at`,
        );

        for (const rawMsg of validBatch.telegram_raw_messages) {
          upsertTelegramRaw.run(
            ctx.query_id,
            rawMsg.channel_id,
            rawMsg.message_id,
            rawMsg.date,
            rawMsg.text,
            JSON.stringify(rawMsg.hidden_links),
            rawMsg.media?.url ?? null,
            rawMsg.media?.title ?? null,
            now,
          );
        }

        this.db.db
          .prepare(
            `DELETE FROM telegram_raw_messages
             WHERE query_id = ?
               AND message_id < (
                 SELECT message_id
                 FROM telegram_raw_messages
                 WHERE query_id = ?
                 ORDER BY message_id DESC
                 LIMIT 1 OFFSET ?
               )`,
          )
          .run(
            ctx.query_id,
            ctx.query_id,
            this.maxTelegramRawMessagesPerQuery - 1,
          );
      }

      const nextBatches = ctx.batches + 1;
      const nextScanned = ctx.scanned + validBatch.scanned;
      this.db.db
        .prepare(
          `UPDATE refreshes
           SET batches = ?, scanned = ?
           WHERE id = ? AND status = 'running'`,
        )
        .run(nextBatches, nextScanned, refreshId);

      return { ok: true, batches: nextBatches, scanned: nextScanned };
    });
  }

  completeRefresh(
    refreshId: number,
    result: RefreshDone,
    now = Date.now(),
  ): CompleteRefreshResult {
    const parsed = RefreshDoneSchema.safeParse(result);
    if (!parsed.success) {
      return { ok: false, reason: 'invalid_done_payload' };
    }
    const validDone = parsed.data;

    return this.db.transaction(() => {
      const ctx = this.db.db
        .prepare(
          `SELECT
             r.id, r.query_id, r.status, r.batches,
             q.retired_at,
             s.enabled AS sub_enabled,
             s.interval_s,
             COALESCE(ss.paused, 0) AS source_paused
           FROM refreshes r
           JOIN queries q ON q.id = r.query_id
           JOIN subscriptions s ON s.id = q.subscription_id
           LEFT JOIN source_state ss ON ss.source_id = q.source_id
           WHERE r.id = ?`,
        )
        .get(refreshId) as
        | {
            id: number;
            query_id: number;
            status: RefreshStatus;
            batches: number;
            retired_at: number | null;
            sub_enabled: number;
            interval_s: number;
            source_paused: number;
          }
        | undefined;

      if (!ctx) {
        return { ok: false, reason: 'refresh_not_found' };
      }
      if (ctx.status !== 'running') {
        return { ok: false, reason: `refresh_not_running:${ctx.status}` };
      }
      if (ctx.batches < 1) {
        return { ok: false, reason: 'no_batches_committed' };
      }
      if (ctx.retired_at !== null) {
        return { ok: false, reason: 'query_retired' };
      }
      if (ctx.sub_enabled !== 1) {
        return { ok: false, reason: 'subscription_disabled' };
      }
      if (ctx.source_paused !== 0) {
        return { ok: false, reason: 'source_paused' };
      }

      const updateRefreshRes = this.db.db
        .prepare(
          `UPDATE refreshes
           SET status = 'ok',
               ended_at = ?,
               coverage = ?
           WHERE id = ? AND status = 'running'`,
        )
        .run(now, validDone.coverage, refreshId);

      if (Number(updateRefreshRes.changes) === 0) {
        return { ok: false, reason: 'refresh_not_running' };
      }

      const checkpointJson =
        validDone.checkpoint === null
          ? null
          : JSON.stringify(validDone.checkpoint);

      this.db.db
        .prepare(
          `UPDATE queries
           SET last_success_at = ?,
               checkpoint_json = ?,
               next_due_at = ?
           WHERE id = ?`,
        )
        .run(now, checkpointJson, now + ctx.interval_s * 1000, ctx.query_id);

      return { ok: true };
    });
  }

  failRefresh(
    refreshId: number,
    error: RefreshError,
    now = Date.now(),
  ): { ok: boolean } {
    const parsed = RefreshErrorSchema.safeParse(error);
    const validError: RefreshError = parsed.success
      ? parsed.data
      : {
          type: 'error',
          code: error.code ?? 'internal_error',
          message: error.message,
          scope: error.scope,
          retry_after_s: error.retry_after_s,
        };

    return this.db.transaction(() => {
      const ctx = this.db.db
        .prepare(
          `SELECT
             r.id, r.query_id, r.status,
             q.source_id, q.account_ref,
             s.interval_s
           FROM refreshes r
           JOIN queries q ON q.id = r.query_id
           JOIN subscriptions s ON s.id = q.subscription_id
           WHERE r.id = ?`,
        )
        .get(refreshId) as
        | {
            id: number;
            query_id: number;
            status: RefreshStatus;
            source_id: string;
            account_ref: string | null;
            interval_s: number;
          }
        | undefined;

      if (!ctx || ctx.status !== 'running') {
        return { ok: false };
      }

      const res = this.db.db
        .prepare(
          `UPDATE refreshes
           SET status = 'failed',
               ended_at = ?,
               error_code = ?,
               error_message = ?
           WHERE id = ? AND status = 'running'`,
        )
        .run(now, validError.code, validError.message ?? null, refreshId);

      if (Number(res.changes) === 0) {
        return { ok: false };
      }

      // Preserve last_success_at and checkpoint_json; push next_due_at by subscription interval.
      this.db.db
        .prepare(`UPDATE queries SET next_due_at = ? WHERE id = ?`)
        .run(now + ctx.interval_s * 1000, ctx.query_id);

      if (
        (validError.code === 'auth_required' ||
          validError.code === 'confirmation_required') &&
        ctx.account_ref !== null
      ) {
        this.db.db
          .prepare(
            `INSERT INTO account_state (source_id, account_ref, auth_status, not_before)
             VALUES (?, ?, ?, NULL)
             ON CONFLICT(source_id, account_ref) DO UPDATE SET
               auth_status = excluded.auth_status`,
          )
          .run(ctx.source_id, ctx.account_ref, validError.code);
      }

      if (
        validError.retry_after_s !== undefined &&
        Number.isFinite(validError.retry_after_s) &&
        validError.retry_after_s > 0
      ) {
        const until = now + Math.ceil(validError.retry_after_s * 1000);
        let scope = validError.scope ?? 'query';
        if (scope === 'account' && ctx.account_ref === null) {
          scope = 'query';
        }

        if (scope === 'source') {
          this.setSourceNotBeforeInTx(ctx.source_id, until);
        } else if (scope === 'account' && ctx.account_ref !== null) {
          this.setAccountNotBeforeInTx(ctx.source_id, ctx.account_ref, until);
        } else {
          this.setQueryNotBeforeInTx(ctx.query_id, until);
        }
      }

      return { ok: true };
    });
  }

  interruptRefresh(
    refreshId: number,
    message = '刷新已取消',
    now = Date.now(),
  ): { ok: boolean } {
    return this.db.transaction(() => {
      const ctx = this.db.db
        .prepare(
          `SELECT r.id, r.query_id, r.status, s.interval_s
           FROM refreshes r
           JOIN queries q ON q.id = r.query_id
           JOIN subscriptions s ON s.id = q.subscription_id
           WHERE r.id = ?`,
        )
        .get(refreshId) as
        | {
            id: number;
            query_id: number;
            status: RefreshStatus;
            interval_s: number;
          }
        | undefined;

      if (!ctx || ctx.status !== 'running') {
        return { ok: false };
      }

      const res = this.db.db
        .prepare(
          `UPDATE refreshes
           SET status = 'interrupted',
               ended_at = ?,
               error_code = 'cancelled',
               error_message = ?
           WHERE id = ? AND status = 'running'`,
        )
        .run(now, message, refreshId);

      if (Number(res.changes) === 0) {
        return { ok: false };
      }

      this.db.db
        .prepare(`UPDATE queries SET next_due_at = ? WHERE id = ?`)
        .run(now + ctx.interval_s * 1000, ctx.query_id);

      return { ok: true };
    });
  }

  listRunningRefreshes(): ActiveRefreshRuntimeView[] {
    const rows = this.db.db
      .prepare(
        `SELECT
           r.id AS refresh_id,
           r.query_id,
           q.subscription_id,
           q.source_id,
           q.account_ref,
           r.started_at,
           r.batches,
           r.scanned
         FROM refreshes r
         JOIN queries q ON q.id = r.query_id
         WHERE r.status = 'running'
         ORDER BY r.started_at ASC, r.id ASC`,
      )
      .all() as unknown as ActiveRefreshRuntimeView[];

    return rows;
  }

  // ---------------------------------------------------------------------------
  // Inbox & Works
  // ---------------------------------------------------------------------------

  private getInboxCounts(): InboxCounts {
    const workCounts = this.db.db
      .prepare(
        `SELECT
           COUNT(*) AS total_all,
           SUM(CASE WHEN baseline = 0 AND read_at IS NULL THEN 1 ELSE 0 END) AS unread,
           SUM(CASE WHEN baseline = 0 THEN 1 ELSE 0 END) AS new_total,
           SUM(CASE WHEN baseline = 1 THEN 1 ELSE 0 END) AS baseline
         FROM works`,
      )
      .get() as {
      total_all: number;
      unread: number | null;
      new_total: number | null;
      baseline: number | null;
    };

    const pendingReviews = this.db.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM reviews WHERE status = 'pending'`,
      )
      .get() as { cnt: number };

    return {
      unread: workCounts.unread ?? 0,
      new_total: workCounts.new_total ?? 0,
      baseline: workCounts.baseline ?? 0,
      all: workCounts.total_all,
      pending_reviews: pendingReviews.cnt,
    };
  }

  private hydrateWorks(workRows: WorkDbRow[]): WorkView[] {
    if (workRows.length === 0) {
      return [];
    }

    const workIds = workRows.map((w) => w.id);
    const placeholders = workIds.map(() => '?').join(', ');
    const descriptorMap = this.getDescriptorMap();

    const keyRows = this.db.db
      .prepare(
        `SELECT work_id, namespace, value
         FROM work_keys
         WHERE work_id IN (${placeholders})
         ORDER BY namespace ASC, value ASC`,
      )
      .all(...workIds) as Array<{
      work_id: number;
      namespace: string;
      value: string;
    }>;

    const keysByWork = new Map<number, WorkKey[]>();
    for (const row of keyRows) {
      const list = keysByWork.get(row.work_id) ?? [];
      list.push({ namespace: row.namespace, value: row.value });
      keysByWork.set(row.work_id, list);
    }

    const hitRows = this.db.db
      .prepare(
        `SELECT
           r.work_id,
           h.query_id,
           q.subscription_id,
           s.name AS subscription_name,
           q.source_id,
           q.kind AS query_kind,
           h.ref_id,
           r.entry_id,
           e.remote_id AS entry_remote_id,
           e.published AS entry_published,
           r.local_id AS ref_local_id,
           r.title,
           r.metadata_json,
           r.key_namespace,
           r.key_value,
           h.first_hit_at
         FROM refs r
         JOIN hits h ON h.ref_id = r.id
         JOIN queries q ON q.id = h.query_id
         JOIN subscriptions s ON s.id = q.subscription_id
         JOIN entries e ON e.id = r.entry_id
         WHERE r.work_id IN (${placeholders})
         ORDER BY h.first_hit_at ASC, h.query_id ASC, h.ref_id ASC`,
      )
      .all(...workIds) as Array<{
      work_id: number;
      query_id: number;
      subscription_id: number;
      subscription_name: string;
      source_id: string;
      query_kind: string;
      ref_id: number;
      entry_id: number;
      entry_remote_id: string;
      entry_published: string | null;
      ref_local_id: string;
      title: string;
      metadata_json: string | null;
      key_namespace: string | null;
      key_value: string | null;
      first_hit_at: number;
    }>;

    const hitsByWork = new Map<number, WorkHitView[]>();
    for (const row of hitRows) {
      const list = hitsByWork.get(row.work_id) ?? [];
      list.push({
        query_id: row.query_id,
        subscription_id: row.subscription_id,
        subscription_name: row.subscription_name,
        source_id: row.source_id,
        source_name: descriptorMap.get(row.source_id)?.name ?? row.source_id,
        query_kind: row.query_kind,
        ref_id: row.ref_id,
        entry_id: row.entry_id,
        entry_remote_id: row.entry_remote_id,
        entry_published: row.entry_published,
        ref_local_id: row.ref_local_id,
        title: row.title,
        metadata: parseJsonObject(row.metadata_json),
        key:
          row.key_namespace !== null && row.key_value !== null
            ? { namespace: row.key_namespace, value: row.key_value }
            : null,
        first_hit_at: row.first_hit_at,
      });
      hitsByWork.set(row.work_id, list);
    }

    // Fallback titles from refs in case a work has no hits (e.g. after subscription deletion).
    const fallbackTitleRows = this.db.db
      .prepare(
        `SELECT work_id, title
         FROM refs
         WHERE work_id IN (${placeholders})
         ORDER BY id ASC`,
      )
      .all(...workIds) as Array<{ work_id: number; title: string }>;
    const fallbackTitleByWork = new Map<number, string>();
    for (const row of fallbackTitleRows) {
      if (!fallbackTitleByWork.has(row.work_id)) {
        fallbackTitleByWork.set(row.work_id, row.title);
      }
    }

    const reviewRows = this.db.db
      .prepare(
        `SELECT work_id, COUNT(DISTINCT review_key) AS cnt
         FROM (
           SELECT r.work_id AS work_id, (rev.left_ref || ':' || rev.right_ref) AS review_key
           FROM reviews rev
           JOIN refs r ON r.id = rev.left_ref
           WHERE rev.status = 'pending' AND r.work_id IN (${placeholders})
           UNION ALL
           SELECT r.work_id AS work_id, (rev.left_ref || ':' || rev.right_ref) AS review_key
           FROM reviews rev
           JOIN refs r ON r.id = rev.right_ref
           WHERE rev.status = 'pending' AND r.work_id IN (${placeholders})
         )
         GROUP BY work_id`,
      )
      .all(...workIds, ...workIds) as Array<{ work_id: number; cnt: number }>;

    const pendingReviewsByWork = new Map<number, number>();
    for (const row of reviewRows) {
      pendingReviewsByWork.set(row.work_id, row.cnt);
    }

    return workRows.map((work) => {
      const hits = hitsByWork.get(work.id) ?? [];
      const baseline = Boolean(work.baseline);
      const title =
        hits[0]?.title ?? fallbackTitleByWork.get(work.id) ?? `作品 #${work.id}`;
      return {
        id: work.id,
        title,
        first_seen_at: work.first_seen_at,
        baseline,
        read_at: work.read_at,
        is_unread: !baseline && work.read_at === null,
        keys: keysByWork.get(work.id) ?? [],
        hits,
        pending_review_count: pendingReviewsByWork.get(work.id) ?? 0,
      };
    });
  }

  private buildInboxFilterSql(opts: {
    filter?: InboxFilter;
    subscription_id?: number;
    query_id?: number;
    source_id?: string;
    search?: string;
  }): { whereClauses: string[]; params: SQLInputValue[] } {
    const whereClauses: string[] = [];
    const params: SQLInputValue[] = [];

    switch (opts.filter ?? 'all') {
      case 'unread':
        whereClauses.push('w.baseline = 0 AND w.read_at IS NULL');
        break;
      case 'new':
        whereClauses.push('w.baseline = 0');
        break;
      case 'baseline':
        whereClauses.push('w.baseline = 1');
        break;
      case 'read':
        whereClauses.push('w.read_at IS NOT NULL');
        break;
      case 'all':
        break;
    }

    if (
      opts.subscription_id !== undefined ||
      opts.query_id !== undefined ||
      opts.source_id !== undefined
    ) {
      const hitConds: string[] = ['r.work_id = w.id'];
      if (opts.subscription_id !== undefined) {
        hitConds.push('q.subscription_id = ?');
        params.push(opts.subscription_id);
      }
      if (opts.query_id !== undefined) {
        hitConds.push('q.id = ?');
        params.push(opts.query_id);
      }
      if (opts.source_id !== undefined) {
        hitConds.push('q.source_id = ?');
        params.push(opts.source_id);
      }
      whereClauses.push(
        `EXISTS (
           SELECT 1
           FROM refs r
           JOIN hits h ON h.ref_id = r.id
           JOIN queries q ON q.id = h.query_id
           WHERE ${hitConds.join(' AND ')}
         )`,
      );
    }

    const search = opts.search?.trim();
    if (search && search.length > 0) {
      const pattern = `%${search.toLowerCase()}%`;
      whereClauses.push(
        `EXISTS (
           SELECT 1
           FROM refs r
           WHERE r.work_id = w.id
             AND (
               LOWER(r.title) LIKE ?
               OR LOWER(COALESCE(r.metadata_json, '')) LIKE ?
               OR LOWER(COALESCE(r.key_value, '')) LIKE ?
             )
         )`,
      );
      params.push(pattern, pattern, pattern);
    }

    return { whereClauses, params };
  }

  listInbox(query: Partial<InboxQuery> = {}): InboxResponse {
    const filter = query.filter ?? 'all';
    const limit = query.limit ?? 50;
    const offset = query.offset ?? 0;

    const { whereClauses, params } = this.buildInboxFilterSql({
      filter,
      subscription_id: query.subscription_id,
      query_id: query.query_id,
      source_id: query.source_id,
      search: query.search,
    });

    const whereSql =
      whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

    const totalRow = this.db.db
      .prepare(`SELECT COUNT(*) AS cnt FROM works w ${whereSql}`)
      .get(...params) as { cnt: number };

    const unreadClauses = [...whereClauses, 'w.baseline = 0', 'w.read_at IS NULL'];
    const filteredUnreadRow = this.db.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM works w WHERE ${unreadClauses.join(' AND ')}`,
      )
      .get(...params) as { cnt: number };

    const workRows = this.db.db
      .prepare(
        `SELECT w.id, w.first_seen_at, w.baseline, w.read_at
         FROM works w
         ${whereSql}
         ORDER BY w.first_seen_at DESC, w.id DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as unknown as WorkDbRow[];

    return {
      items: this.hydrateWorks(workRows),
      total: totalRow.cnt,
      limit,
      offset,
      counts: this.getInboxCounts(),
      filtered_unread: filteredUnreadRow.cnt,
    };
  }

  getWorkView(workId: number): WorkView | null {
    const row = this.db.db
      .prepare(
        `SELECT id, first_seen_at, baseline, read_at FROM works WHERE id = ?`,
      )
      .get(workId) as unknown as WorkDbRow | undefined;

    if (!row) {
      return null;
    }
    return this.hydrateWorks([row])[0] ?? null;
  }

  markWorkRead(workId: number, now = Date.now()): WorkView | null {
    return this.db.transaction(() => {
      const existing = this.db.db
        .prepare(`SELECT id FROM works WHERE id = ?`)
        .get(workId);
      if (!existing) {
        return null;
      }
      this.db.db
        .prepare(
          `UPDATE works SET read_at = COALESCE(read_at, ?) WHERE id = ?`,
        )
        .run(now, workId);
      return this.getWorkView(workId);
    });
  }

  markWorkUnread(workId: number): WorkView | null {
    return this.db.transaction(() => {
      const existing = this.db.db
        .prepare(`SELECT id FROM works WHERE id = ?`)
        .get(workId);
      if (!existing) {
        return null;
      }
      this.db.db
        .prepare(`UPDATE works SET read_at = NULL WHERE id = ?`)
        .run(workId);
      return this.getWorkView(workId);
    });
  }

  markWorksRead(
    req: MarkWorksReadRequest,
    now = Date.now(),
  ): MarkWorksReadResponse {
    const parsed = MarkWorksReadRequestSchema.safeParse(req);
    if (!parsed.success) {
      throw new DomainValidationError(
        'INVALID_MARK_READ_REQUEST',
        parsed.error.issues.map((i) => i.message).join('；') ||
          '批量标已读参数无效',
        { issues: parsed.error.issues },
      );
    }

    const data = parsed.data;
    return this.db.transaction(() => {
      const filterSql = this.buildInboxFilterSql({
        filter: data.filter,
        subscription_id: data.subscription_id,
        query_id: data.query_id,
        source_id: data.source_id,
        search: data.search,
      });

      const whereClauses: string[] = [
        'w.read_at IS NULL',
        ...filterSql.whereClauses,
      ];
      const params: SQLInputValue[] = [now, ...filterSql.params];

      if (data.work_ids && data.work_ids.length > 0) {
        const placeholders = data.work_ids.map(() => '?').join(', ');
        whereClauses.push(`w.id IN (${placeholders})`);
        params.push(...data.work_ids);
      } else {
        whereClauses.push('w.baseline = 0');
      }

      const res = this.db.db
        .prepare(
          `UPDATE works AS w
           SET read_at = ?
           WHERE ${whereClauses.join(' AND ')}`,
        )
        .run(...params);

      return {
        updated_count: Number(res.changes),
        read_at: now,
      };
    });
  }

  // ---------------------------------------------------------------------------
  // Reviews
  // ---------------------------------------------------------------------------

  private hydrateReviewRefSummary(refId: number): ReviewRefSummary {
    const row = this.db.db
      .prepare(
        `SELECT
           r.id AS ref_id,
           r.work_id,
           e.source_id,
           e.remote_id AS entry_remote_id,
           e.published AS entry_published,
           r.local_id AS ref_local_id,
           r.title,
           r.metadata_json,
           r.key_namespace,
           r.key_value,
           w.first_seen_at AS work_first_seen_at,
           w.baseline AS work_baseline,
           w.read_at AS work_read_at
         FROM refs r
         JOIN entries e ON e.id = r.entry_id
         JOIN works w ON w.id = r.work_id
         WHERE r.id = ?`,
      )
      .get(refId) as {
      ref_id: number;
      work_id: number;
      source_id: string;
      entry_remote_id: string;
      entry_published: string | null;
      ref_local_id: string;
      title: string;
      metadata_json: string | null;
      key_namespace: string | null;
      key_value: string | null;
      work_first_seen_at: number;
      work_baseline: number;
      work_read_at: number | null;
    };

    const workKeys = this.db.db
      .prepare(
        `SELECT namespace, value FROM work_keys WHERE work_id = ? ORDER BY namespace ASC, value ASC`,
      )
      .all(row.work_id) as unknown as WorkKey[];

    const hitCount = this.db.db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM hits h
         JOIN refs r ON r.id = h.ref_id
         WHERE r.work_id = ?`,
      )
      .get(row.work_id) as { cnt: number };

    return {
      ref_id: row.ref_id,
      work_id: row.work_id,
      source_id: row.source_id,
      source_name: this.getSourceName(row.source_id),
      entry_remote_id: row.entry_remote_id,
      entry_published: row.entry_published,
      ref_local_id: row.ref_local_id,
      title: row.title,
      metadata: parseJsonObject(row.metadata_json),
      key:
        row.key_namespace !== null && row.key_value !== null
          ? { namespace: row.key_namespace, value: row.key_value }
          : null,
      work_first_seen_at: row.work_first_seen_at,
      work_baseline: Boolean(row.work_baseline),
      work_read_at: row.work_read_at,
      work_keys: workKeys,
      work_hit_count: hitCount.cnt,
    };
  }

  private hydrateReviewRow(row: {
    left_ref: number;
    right_ref: number;
    status: ReviewStatus;
    reason: string | null;
  }): ReviewView {
    const left = this.hydrateReviewRefSummary(row.left_ref);
    const right = this.hydrateReviewRefSummary(row.right_ref);
    const { matched, conflicting } = compareReviewRefs(left, right);
    return {
      left_ref: row.left_ref,
      right_ref: row.right_ref,
      status: row.status,
      reason: row.reason,
      left,
      right,
      matched_fields: matched,
      conflicting_fields: conflicting,
    };
  }

  listReviews(status: ReviewStatus = 'pending'): ReviewsListResponse {
    const countRows = this.db.db
      .prepare(`SELECT status, COUNT(*) AS cnt FROM reviews GROUP BY status`)
      .all() as Array<{ status: ReviewStatus; cnt: number }>;

    const counts = { pending: 0, accepted: 0, rejected: 0 };
    for (const row of countRows) {
      counts[row.status] = row.cnt;
    }

    const reviewRows = this.db.db
      .prepare(
        `SELECT left_ref, right_ref, status, reason
         FROM reviews
         WHERE status = ?
         ORDER BY left_ref ASC, right_ref ASC`,
      )
      .all(status) as Array<{
      left_ref: number;
      right_ref: number;
      status: ReviewStatus;
      reason: string | null;
    }>;

    return {
      reviews: reviewRows.map((row) => this.hydrateReviewRow(row)),
      counts,
    };
  }

  acceptReview(
    leftRef: number,
    rightRef: number,
    _now = Date.now(),
  ): ReviewDecisionResponse | null {
    const l = Math.min(leftRef, rightRef);
    const r = Math.max(leftRef, rightRef);

    return this.db.transaction(() => {
      const existing = this.db.db
        .prepare(
          `SELECT left_ref, right_ref, status, reason
           FROM reviews
           WHERE left_ref = ? AND right_ref = ?`,
        )
        .get(l, r) as
        | {
            left_ref: number;
            right_ref: number;
            status: ReviewStatus;
            reason: string | null;
          }
        | undefined;

      if (!existing) {
        return null;
      }

      const leftRow = this.db.db
        .prepare(`SELECT work_id FROM refs WHERE id = ?`)
        .get(l) as { work_id: number };
      const rightRow = this.db.db
        .prepare(`SELECT work_id FROM refs WHERE id = ?`)
        .get(r) as { work_id: number };

      this.db.db
        .prepare(
          `UPDATE reviews SET status = 'accepted' WHERE left_ref = ? AND right_ref = ?`,
        )
        .run(l, r);

      let mergedIntoWorkId: number;
      let removedWorkId: number | undefined;

      if (leftRow.work_id !== rightRow.work_id) {
        const merged = this.mergeWorksInTx(leftRow.work_id, rightRow.work_id);
        mergedIntoWorkId = merged.survivorId;
        removedWorkId = merged.loserId;
      } else {
        mergedIntoWorkId = leftRow.work_id;
      }

      const review = this.hydrateReviewRow({
        ...existing,
        status: 'accepted',
      });

      return {
        review,
        merged_into_work_id: mergedIntoWorkId,
        ...(removedWorkId !== undefined
          ? { removed_work_id: removedWorkId }
          : {}),
      };
    });
  }

  rejectReview(
    leftRef: number,
    rightRef: number,
  ): ReviewDecisionResponse | null {
    const l = Math.min(leftRef, rightRef);
    const r = Math.max(leftRef, rightRef);

    return this.db.transaction(() => {
      const existing = this.db.db
        .prepare(
          `SELECT left_ref, right_ref, status, reason
           FROM reviews
           WHERE left_ref = ? AND right_ref = ?`,
        )
        .get(l, r) as
        | {
            left_ref: number;
            right_ref: number;
            status: ReviewStatus;
            reason: string | null;
          }
        | undefined;

      if (!existing) {
        return null;
      }

      if (existing.status === 'accepted') {
        throw new DomainConflictError(
          'REVIEW_ALREADY_ACCEPTED',
          '该核对项已确认合并，不能改为否决',
          { left_ref: l, right_ref: r },
        );
      }

      this.db.db
        .prepare(
          `UPDATE reviews SET status = 'rejected' WHERE left_ref = ? AND right_ref = ?`,
        )
        .run(l, r);

      const review = this.hydrateReviewRow({
        ...existing,
        status: 'rejected',
      });

      return { review };
    });
  }

  // ---------------------------------------------------------------------------
  // Refreshes & Readonly Summary
  // ---------------------------------------------------------------------------

  listRefreshes(query: Partial<RefreshesQuery> = {}): RefreshesListResponse {
    const limit = query.limit ?? 50;
    const offset = query.offset ?? 0;

    const whereClauses: string[] = [];
    const params: SQLInputValue[] = [];

    if (query.query_id !== undefined) {
      whereClauses.push('r.query_id = ?');
      params.push(query.query_id);
    }
    if (query.subscription_id !== undefined) {
      whereClauses.push('q.subscription_id = ?');
      params.push(query.subscription_id);
    }
    if (query.source_id !== undefined) {
      whereClauses.push('q.source_id = ?');
      params.push(query.source_id);
    }
    if (query.status !== undefined) {
      whereClauses.push('r.status = ?');
      params.push(query.status);
    }

    const whereSql =
      whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

    const totalRow = this.db.db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM refreshes r
         JOIN queries q ON q.id = r.query_id
         ${whereSql}`,
      )
      .get(...params) as { cnt: number };

    const rows = this.db.db
      .prepare(
        `SELECT
           r.id, r.query_id, r.started_at, r.ended_at, r.status,
           r.batches, r.scanned, r.coverage, r.error_code, r.error_message,
           q.subscription_id,
           s.name AS subscription_name,
           q.source_id,
           q.kind AS query_kind,
           q.account_ref
         FROM refreshes r
         JOIN queries q ON q.id = r.query_id
         JOIN subscriptions s ON s.id = q.subscription_id
         ${whereSql}
         ORDER BY r.id DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as unknown as Array<
      RefreshDbRow & {
        subscription_id: number;
        subscription_name: string;
        source_id: string;
        query_kind: string;
        account_ref: string | null;
      }
    >;

    const descriptorMap = this.getDescriptorMap();
    const refreshes: RefreshView[] = rows.map((row) => ({
      ...toRefreshSummary(row),
      subscription_id: row.subscription_id,
      subscription_name: row.subscription_name,
      source_id: row.source_id,
      source_name: descriptorMap.get(row.source_id)?.name ?? row.source_id,
      query_kind: row.query_kind,
      account_ref: row.account_ref,
    }));

    return {
      refreshes,
      total: totalRow.cnt,
      limit,
      offset,
    };
  }

  getReadonlyStatus(schedulerRunning: boolean, queryId?: number): ReadonlyStatusResponse {
    const project = (r: RefreshSummary): ReadonlyRefresh => ({
      query_id: r.query_id,
      started_at: r.started_at,
      status: r.status,
      coverage: r.coverage,
      scanned: r.scanned,
      error_code: r.error_code,
    });
    const queries = this.listSubscriptions().flatMap((sub) =>
      sub.queries
        .filter((q) => queryId === undefined || q.id === queryId)
        .map((q) => ({
          query_id: q.id,
          subscription_id: sub.id,
          source_id: q.source_id,
          kind: q.kind,
          enabled: sub.enabled,
          interval_s: sub.interval_s,
          source_paused: q.source_paused,
          auth_status: q.auth_status,
          last_success_at: q.last_success_at,
          next_due_at: q.next_due_at,
          not_before: q.effective_not_before,
          last_refresh: q.last_refresh && project(q.last_refresh),
        })),
    );
    if (queryId !== undefined && !queries.length) {
      throw new DomainNotFoundError('QUERY_NOT_FOUND', '未找到当前查询');
    }
    return {
      scheduler_running: schedulerRunning,
      counts: this.getInboxCounts(),
      queries,
      recent_checks: queryId === undefined
        ? []
        : this.listRefreshes({ query_id: queryId, limit: 5 }).refreshes.map(project),
    };
  }

  listReadonlyInbox(input: ReadonlyInboxQuery): ReadonlyInboxResponse {
    const { source_id, query_id, filter, search, limit, offset } = input;
    if (source_id === 'telegram') {
      throw new DomainValidationError('USE_TELEGRAM_VIEW', '频道消息请使用 /api/readonly/telegram');
    }
    if (!this.findDescriptor(source_id)) {
      throw new DomainNotFoundError('SOURCE_NOT_FOUND', '未找到来源');
    }
    if (query_id !== undefined) {
      const q = this.getQueryRow(query_id);
      if (!q || q.retired_at !== null || q.source_id !== source_id) {
        throw new DomainNotFoundError('QUERY_NOT_FOUND', '未找到此来源的当前查询');
      }
    }

    // The regular inbox searches whole works. Here the source, query AND
    // title must match the same hit, before counting or paging distinct works.
    const { whereClauses, params } = this.buildInboxFilterSql({ filter });
    whereClauses.push('q.retired_at IS NULL', 'q.source_id = ?');
    params.push(source_id);
    if (query_id !== undefined) {
      whereClauses.push('q.id = ?');
      params.push(query_id);
    }
    if (search) {
      whereClauses.push(`(
        instr(lower(r.title), lower(?)) > 0 OR
        (r.key_namespace IN ('av.code', 'fc2.ppv') AND instr(lower(r.key_value), lower(?)) > 0) OR
        (json_type(r.metadata_json, '$.code') = 'text' AND
         instr(lower(json_extract(r.metadata_json, '$.code')), lower(?)) > 0) OR
        (json_type(r.metadata_json, '$.series_title') = 'text' AND
         instr(lower(json_extract(r.metadata_json, '$.series_title')), lower(?)) > 0) OR
        (json_type(r.metadata_json, '$.original_title') = 'text' AND
         instr(lower(json_extract(r.metadata_json, '$.original_title')), lower(?)) > 0)
      )`);
      params.push(search, search, search, search, search);
    }
    const from = `FROM hits h
      JOIN queries q ON q.id = h.query_id
      JOIN refs r ON r.id = h.ref_id
      JOIN entries e ON e.id = r.entry_id AND e.source_id = q.source_id
      JOIN works w ON w.id = r.work_id
      WHERE ${whereClauses.join(' AND ')}`;
    const { total } = this.db.db
      .prepare(`SELECT COUNT(DISTINCT w.id) AS total ${from}`)
      .get(...params) as { total: number };
    const rows = this.db.db.prepare(
      `WITH matched AS (
         SELECT w.id, w.first_seen_at, w.baseline, w.read_at, h.query_id, h.ref_id ${from}
       ), page AS (
         SELECT id FROM matched GROUP BY id ORDER BY first_seen_at DESC, id DESC LIMIT ? OFFSET ?
       )
       SELECT m.id, m.baseline, m.read_at, m.query_id, r.title, r.metadata_json, r.key_namespace, r.key_value, e.published
       FROM page p JOIN matched m ON m.id = p.id
       JOIN refs r ON r.id = m.ref_id
       JOIN entries e ON e.id = r.entry_id
       ORDER BY m.first_seen_at DESC, m.id DESC, m.query_id, m.ref_id`,
    ).all(...params, limit, offset) as Array<{
      id: number;
      baseline: number;
      read_at: number | null;
      query_id: number;
      title: string;
      metadata_json: string | null;
      key_namespace: string | null;
      key_value: string | null;
      published: string | null;
    }>;

    const items: ReadonlyInboxResponse['items'] = [];
    for (const row of rows) {
      let item = items.at(-1);
      if (item?.id !== row.id) {
        item = {
          id: row.id,
          baseline: Boolean(row.baseline),
          is_unread: !row.baseline && row.read_at === null,
          hits: [],
        };
        items.push(item);
      }
      const raw = parseJsonObject(row.metadata_json);
      const metadata: JsonObject = {};
      for (const key of [
        'series_title', 'original_title', 'unit_kind', 'chapter', 'volume', 'language', 'rank',
        'code', 'cid', 'release_date', 'rating', 'rating_count', 'review_count',
        'maker', 'label', 'series', 'floor',
      ]) {
        const value = raw?.[key];
        if (typeof value === 'string' || typeof value === 'number') metadata[key] = value;
      }
      for (const key of ['actresses', 'actors', 'tags', 'genres']) {
        const value = raw?.[key];
        if (Array.isArray(value)) {
          const clean = value.filter((v): v is string => typeof v === 'string' && v.length > 0).slice(0, 50);
          if (clean.length > 0) metadata[key] = clean;
        }
      }
      if (row.key_namespace === 'av.code' && row.key_value) {
        metadata.work_key = `av.code:${row.key_value}`;
        if (typeof metadata.code !== 'string') metadata.code = row.key_value;
      } else if (row.key_namespace === 'fc2.ppv' && row.key_value) {
        metadata.work_key = `fc2.ppv:${row.key_value}`;
        if (typeof metadata.code !== 'string') metadata.code = `FC2-PPV-${row.key_value}`;
      }
      item.hits.push({
        query_id: row.query_id,
        source_id,
        title: row.title,
        entry_published: row.published,
        metadata,
      });
    }
    return { items, total, limit, offset };
  }

  getReadonlyTelegram(input: ReadonlyTelegramQuery): ReadonlyTelegramResponse {
    const query = this.getQueryView(input.query_id);
    if (
      !query || query.retired_at !== null ||
      query.source_id !== 'telegram' || query.kind !== 'channel'
    ) {
      throw new DomainNotFoundError('TELEGRAM_QUERY_NOT_FOUND', '未找到当前 Telegram 频道查询');
    }

    // Telegram entries use "<marked channel id>:<message id>". A username can
    // change owners; never compare cursors across two different channels.
    const hits = `FROM hits h
       JOIN refs r ON r.id = h.ref_id
       JOIN entries e ON e.id = r.entry_id AND e.source_id = 'telegram'`;
    const channels = this.db.db
      .prepare(
        `SELECT DISTINCT substr(e.remote_id, 1, instr(e.remote_id, ':') - 1) AS id
         ${hits} WHERE h.query_id = ? LIMIT 2`,
      )
      .all(query.id) as { id: string }[];
    const channel = channels[0]?.id ?? null;
    const configured = String(query.params.channel).trim();
    if (
      channels.length > 1 ||
      (channel !== null && !/^-100\d+$/.test(channel)) ||
      (channel !== null && configured.startsWith('-') && channel !== configured)
    ) {
      throw new DomainConflictError('TELEGRAM_CHANNEL_CONFLICT', '频道身份不唯一，不能按消息编号核对');
    }

    // Group before limiting: one post may reference multiple works and
    // multiple posts may point at the same work, even on another source.
    const rows = this.db.db
      .prepare(
        `SELECT CAST(substr(e.remote_id, instr(e.remote_id, ':') + 1) AS INTEGER) AS message_id,
                MAX(json_extract(r.metadata_json, '$.has_media')) AS media,
                MAX(w.baseline) AS baseline,
                MAX(w.baseline = 0 AND w.read_at IS NULL) AS unread,
                MAX(w.read_at IS NOT NULL) AS was_read
         ${hits}
         JOIN works w ON w.id = r.work_id
         WHERE h.query_id = ? AND message_id > ?
         GROUP BY e.id ORDER BY message_id LIMIT ?`,
      )
      .all(query.id, input.after_id, input.limit + 1) as Array<{
        message_id: number;
        media: number | null;
        baseline: number;
        unread: number;
        was_read: number;
      }>;

    const checkpoint = query.checkpoint?.after_id;
    const refresh = query.last_refresh;
    return {
      query_id: query.id,
      channel_id: channel,
      checkpoint_id:
        typeof checkpoint === 'string' && /^\d+$/.test(checkpoint) &&
        Number.isSafeInteger(Number(checkpoint)) ? Number(checkpoint) : null,
      last_success_at: query.last_success_at,
      last_refresh: refresh && {
        id: refresh.id,
        status: refresh.status,
        batches: refresh.batches,
        coverage: refresh.coverage,
      },
      filtered: Boolean(query.params.keyword) || query.params.include_text_only === false,
      items: rows.slice(0, input.limit).map((row) => ({
        message_id: row.message_id,
        has_media: row.media === null ? null : Boolean(row.media),
        has_baseline: Boolean(row.baseline),
        has_unread: Boolean(row.unread),
        has_read: Boolean(row.was_read),
      })),
      next_after_id: rows.length > input.limit ? rows[input.limit - 1]!.message_id : null,
    };
  }

  getInternalTelegramMessages(
    input: InternalTelegramMessagesQuery,
  ): InternalTelegramMessagesResponse {
    const query = this.getQueryView(input.query_id);
    if (
      !query ||
      query.retired_at !== null ||
      query.source_id !== 'telegram' ||
      query.kind !== 'channel'
    ) {
      throw new DomainNotFoundError(
        'TELEGRAM_QUERY_NOT_FOUND',
        '未找到当前 Telegram 频道查询',
      );
    }

    const channels = this.db.db
      .prepare(
        `SELECT channel_id AS id FROM (
           SELECT DISTINCT channel_id
           FROM telegram_raw_messages
           WHERE query_id = ?
           UNION
           SELECT DISTINCT substr(e.remote_id, 1, instr(e.remote_id, ':') - 1) AS channel_id
           FROM hits h
           JOIN refs r ON r.id = h.ref_id
           JOIN entries e ON e.id = r.entry_id AND e.source_id = 'telegram'
           WHERE h.query_id = ?
         ) LIMIT 2`,
      )
      .all(query.id, query.id) as Array<{ id: string }>;

    const channel = channels[0]?.id ?? null;
    const configured = String(query.params.channel).trim();
    if (
      channels.length > 1 ||
      (channel !== null && !/^-100\d+$/.test(channel)) ||
      (channel !== null && configured.startsWith('-') && channel !== configured)
    ) {
      throw new DomainConflictError(
        'TELEGRAM_CHANNEL_CONFLICT',
        '频道身份不唯一，不能按消息编号读取',
      );
    }

    const rows = this.db.db
      .prepare(
        `SELECT message_id, date_iso, raw_text, hidden_links_json,
                webpage_url, webpage_title
         FROM telegram_raw_messages
         WHERE query_id = ? AND message_id > ?
         ORDER BY message_id ASC
         LIMIT ?`,
      )
      .all(query.id, input.after_id, input.limit + 1) as Array<{
        message_id: number;
        date_iso: string;
        raw_text: string;
        hidden_links_json: string;
        webpage_url: string | null;
        webpage_title: string | null;
      }>;

    const hasMore = rows.length > input.limit;
    const pageRows = rows.slice(0, input.limit);
    const nextAfterId =
      pageRows.length > 0
        ? pageRows[pageRows.length - 1]!.message_id
        : input.after_id;

    const checkpoint = query.checkpoint?.after_id;
    const checkpointId =
      typeof checkpoint === 'string' &&
      /^\d+$/.test(checkpoint) &&
      Number.isSafeInteger(Number(checkpoint))
        ? Number(checkpoint)
        : null;

    return {
      query_id: query.id,
      channel_id: channel,
      after_id: input.after_id,
      checkpoint_id: checkpointId,
      has_more: hasMore,
      next_after_id: nextAfterId,
      messages: pageRows.map((row) => ({
        id: row.message_id,
        date: row.date_iso,
        text: row.raw_text,
        hidden_links: parseStringArrayJson(row.hidden_links_json),
        media:
          row.webpage_url !== null
            ? {
                type: 'webpage',
                url: row.webpage_url,
                title: row.webpage_title,
              }
            : null,
      })),
    };
  }

  getReadonlySummary(limit = 50, now = Date.now()): ReadonlySummaryResponse {
    const descriptorMap = this.getDescriptorMap();
    const inbox = this.listInbox({ filter: 'unread', limit, offset: 0 });

    const queryRows = this.db.db
      .prepare(
        `SELECT
           q.id, q.subscription_id, q.source_id, q.account_ref, q.kind,
           q.params_json, q.retired_at, q.next_due_at, q.not_before,
           q.last_success_at, q.checkpoint_json,
           s.enabled AS sub_enabled,
           s.interval_s AS sub_interval_s,
           s.name AS sub_name,
           COALESCE(ss.paused, 0) AS source_paused,
           ss.not_before AS source_not_before,
           acc.auth_status AS auth_status,
           acc.not_before AS account_not_before
         FROM queries q
         JOIN subscriptions s ON s.id = q.subscription_id
         LEFT JOIN source_state ss ON ss.source_id = q.source_id
         LEFT JOIN account_state acc
           ON acc.source_id = q.source_id AND acc.account_ref = q.account_ref
         WHERE q.retired_at IS NULL
         ORDER BY q.subscription_id ASC, q.id ASC`,
      )
      .all() as unknown as QueryWithStateRow[];

    const latestRefreshMap = this.getLatestRefreshMap(
      queryRows.map((q) => q.id),
    );

    const queries: ReadonlyQueryStatus[] = queryRows.map((row) => {
      const desc = descriptorMap.get(row.source_id);
      const needsAccount = desc?.access === 'account' || row.account_ref !== null;
      return {
        query_id: row.id,
        subscription_id: row.subscription_id,
        subscription_name: row.sub_name,
        source_id: row.source_id,
        kind: row.kind,
        enabled: Boolean(row.sub_enabled),
        source_paused: Boolean(row.source_paused),
        auth_status: needsAccount ? (row.auth_status ?? 'unknown') : null,
        last_success_at: row.last_success_at,
        not_before: computeEffectiveNotBefore(
          row.source_not_before,
          row.account_not_before,
          row.not_before,
          now,
        ),
        last_refresh: latestRefreshMap.get(row.id) ?? null,
      };
    });

    const authRequiredAccounts = this.listAccountStates().filter(
      (acc) =>
        acc.auth_status === 'auth_required' ||
        acc.auth_status === 'confirmation_required',
    );

    const failedQueries = queries.filter(
      (q) =>
        q.last_refresh?.status === 'failed' ||
        (q.last_refresh?.status === 'interrupted' &&
          q.enabled &&
          !q.source_paused),
    );

    return {
      generated_at: now,
      counts: inbox.counts,
      unread_works: inbox.items,
      queries,
      attention_needed: {
        auth_required_accounts: authRequiredAccounts,
        failed_queries: failedQueries,
      },
    };
  }
}
