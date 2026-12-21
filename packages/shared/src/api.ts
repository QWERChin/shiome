import { z } from 'zod';
import {
  AuthStatus,
  Coverage,
  ErrorCode,
  JsonObjectSchema,
  ProcessModel,
  RefreshStatus,
  RefreshStatusSchema,
  ReviewStatus,
  ReviewStatusSchema,
} from './domain.js';
import { AuthStep, SourceDescriptor, WorkKey } from './source.js';

// Common error envelope
export interface ApiErrorResponse {
  error: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
  };
}

// Security metadata computed per HTTP request from socket remoteAddress
export const ApiSecurityStatusSchema = z.object({
  auth_loopback_only: z.boolean(),
  request_is_loopback: z.boolean(),
  auth_allowed: z.boolean(),
});
export type ApiSecurityStatus = z.infer<typeof ApiSecurityStatusSchema>;

// Health: GET /api/health
export interface HealthResponse {
  ok: true;
  version: string;
  uptime_ms: number;
  now: number;
  security: ApiSecurityStatus;
}

// Sources: GET /api/sources, PATCH /api/sources/:sourceId
export type SourceProcessState =
  | 'stopped'
  | 'starting'
  | 'idle'
  | 'busy'
  | 'stopping';

export interface AccountStateView {
  source_id: string;
  account_ref: string;
  auth_status: AuthStatus;
  not_before: number | null;
  active_auth_session?: AuthStep | null;
}

export interface SourceView {
  descriptor: SourceDescriptor;
  paused: boolean;
  not_before: number | null;
  accounts: AccountStateView[];
  subscription_count: number;
  query_count: number;
  active_query_count: number;
  process_state: SourceProcessState;
}

export interface SourcesListResponse {
  sources: SourceView[];
}

export interface SourceResponse {
  source: SourceView;
}

export const PatchSourceRequestSchema = z.object({
  paused: z.boolean(),
});
export type PatchSourceRequest = z.infer<typeof PatchSourceRequestSchema>;

// Auth: POST /api/sources/:sourceId/auth/start, /:sessionId/submit, /:sessionId/cancel
export const StartAuthRequestSchema = z.object({
  account_ref: z.string().trim().min(1),
  input: z.string().optional(),
});
export type StartAuthRequest = z.infer<typeof StartAuthRequestSchema>;

export const SubmitAuthRequestSchema = z.object({
  input: z.string(),
});
export type SubmitAuthRequest = z.infer<typeof SubmitAuthRequestSchema>;

export interface AuthResponse {
  step: AuthStep;
  account: AccountStateView;
}

// Refreshes summary & full view
export interface RefreshSummary {
  id: number;
  query_id: number;
  started_at: number;
  ended_at: number | null;
  status: RefreshStatus;
  batches: number;
  scanned: number;
  coverage: Coverage | null;
  error_code: ErrorCode | null;
  error_message?: string | null;
}

export interface RefreshView extends RefreshSummary {
  subscription_id: number;
  subscription_name: string;
  source_id: string;
  source_name: string;
  query_kind: string;
  account_ref: string | null;
}

export const RefreshesQuerySchema = z.object({
  query_id: z.coerce.number().int().positive().optional(),
  subscription_id: z.coerce.number().int().positive().optional(),
  source_id: z.string().min(1).optional(),
  status: RefreshStatusSchema.optional(),
  limit: z.coerce.number().int().min(1).max(200).optional().default(50),
  offset: z.coerce.number().int().min(0).optional().default(0),
});
export type RefreshesQuery = z.infer<typeof RefreshesQuerySchema>;

export interface RefreshesListResponse {
  refreshes: RefreshView[];
  total: number;
  limit: number;
  offset: number;
}

// Subscriptions & Queries
export const QueryInputSchema = z.object({
  source_id: z.string().min(1),
  account_ref: z.string().trim().min(1).nullable().optional(),
  kind: z.string().min(1),
  params: JsonObjectSchema.default({}),
});
export type QueryInput = z.infer<typeof QueryInputSchema>;

export const CreateSubscriptionRequestSchema = z.object({
  name: z.string().trim().min(1).max(200),
  enabled: z.boolean().optional().default(true),
  interval_s: z.number().int().min(1).max(86400 * 30).default(3600),
  queries: z.array(QueryInputSchema).min(1),
});
export type CreateSubscriptionRequest = z.infer<
  typeof CreateSubscriptionRequestSchema
>;

export const PatchSubscriptionRequestSchema = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  enabled: z.boolean().optional(),
  interval_s: z.number().int().min(1).max(86400 * 30).optional(),
  queries: z.array(QueryInputSchema).min(1).optional(),
});
export type PatchSubscriptionRequest = z.infer<
  typeof PatchSubscriptionRequestSchema
>;

export const SubscriptionsQuerySchema = z.object({
  include_retired: z
    .union([z.boolean(), z.enum(['true', 'false', '1', '0'])])
    .optional()
    .transform((v) => v === true || v === 'true' || v === '1'),
});
export type SubscriptionsQuery = z.infer<typeof SubscriptionsQuerySchema>;

export interface QueryView {
  id: number;
  subscription_id: number;
  source_id: string;
  source_name: string | null;
  account_ref: string | null;
  kind: string;
  params: Record<string, unknown>;
  retired_at: number | null;
  next_due_at: number;
  not_before: number | null;
  effective_not_before: number | null;
  last_success_at: number | null;
  is_baseline_pending: boolean;
  checkpoint: Record<string, unknown> | null;
  auth_status: AuthStatus | null;
  source_paused: boolean;
  last_refresh: RefreshSummary | null;
}

export interface SubscriptionView {
  id: number;
  name: string;
  enabled: boolean;
  interval_s: number;
  queries: QueryView[];
}

export interface SubscriptionsListResponse {
  subscriptions: SubscriptionView[];
}

export interface SubscriptionResponse {
  subscription: SubscriptionView;
}

export interface DeleteSubscriptionResponse {
  deleted: true;
  id: number;
}

export type RefreshTriggerOutcome =
  | 'started'
  | 'queued'
  | 'already_running'
  | 'rate_limited'
  | 'auth_required'
  | 'source_paused'
  | 'source_missing'
  | 'retired';

export interface QueryRefreshTriggerResult {
  query_id: number;
  outcome: RefreshTriggerOutcome;
  refresh_id?: number;
  not_before?: number | null;
  message?: string;
}

export interface TriggerSubscriptionRefreshResponse {
  subscription_id: number;
  results: QueryRefreshTriggerResult[];
}

export interface TriggerQueryRefreshResponse {
  result: QueryRefreshTriggerResult;
}

// Inbox & Works
export const INBOX_FILTERS = [
  'unread',
  'new',
  'all',
  'baseline',
  'read',
] as const;
export const InboxFilterSchema = z.enum(INBOX_FILTERS);
export type InboxFilter = z.infer<typeof InboxFilterSchema>;

export const InboxQuerySchema = z.object({
  filter: InboxFilterSchema.optional().default('all'),
  subscription_id: z.coerce.number().int().positive().optional(),
  query_id: z.coerce.number().int().positive().optional(),
  source_id: z.string().min(1).optional(),
  search: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(200).optional().default(50),
  offset: z.coerce.number().int().min(0).optional().default(0),
});
export type InboxQuery = z.infer<typeof InboxQuerySchema>;

export interface WorkHitView {
  query_id: number;
  subscription_id: number;
  subscription_name: string;
  source_id: string;
  source_name: string;
  query_kind: string;
  ref_id: number;
  entry_id: number;
  entry_remote_id: string;
  entry_published: string | null;
  ref_local_id: string;
  title: string;
  metadata: Record<string, unknown> | null;
  key: WorkKey | null;
  first_hit_at: number;
}

export interface WorkView {
  id: number;
  title: string;
  first_seen_at: number;
  baseline: boolean;
  read_at: number | null;
  is_unread: boolean;
  keys: WorkKey[];
  hits: WorkHitView[];
  pending_review_count: number;
}

export interface InboxCounts {
  unread: number;
  new_total: number;
  baseline: number;
  all: number;
  pending_reviews: number;
}

export interface InboxResponse {
  items: WorkView[];
  total: number;
  limit: number;
  offset: number;
  counts: InboxCounts;
  filtered_unread: number;
}

export interface WorkActionResponse {
  work: WorkView;
}

export const MarkWorksReadRequestSchema = z
  .object({
    work_ids: z.array(z.number().int().positive()).min(1).optional(),
    filter: InboxFilterSchema.optional(),
    subscription_id: z.number().int().positive().optional(),
    query_id: z.number().int().positive().optional(),
    source_id: z.string().min(1).optional(),
    search: z.string().optional(),
    all_unread: z.boolean().optional(),
  })
  .refine(
    (v) =>
      (v.work_ids && v.work_ids.length > 0) ||
      v.subscription_id !== undefined ||
      v.query_id !== undefined ||
      v.source_id !== undefined ||
      (v.search !== undefined && v.search.trim().length > 0) ||
      v.all_unread === true,
    {
      message:
        'Must specify work_ids, subscription_id, query_id, source_id, non-blank search, or all_unread: true',
    },
  );
export type MarkWorksReadRequest = z.infer<typeof MarkWorksReadRequestSchema>;

export interface MarkWorksReadResponse {
  updated_count: number;
  read_at: number;
}

// Reviews: GET /api/reviews, POST /api/reviews/:leftRef/:rightRef/accept|reject
export const ReviewsQuerySchema = z.object({
  status: ReviewStatusSchema.optional().default('pending'),
});
export type ReviewsQuery = z.infer<typeof ReviewsQuerySchema>;

export interface ReviewRefSummary {
  ref_id: number;
  work_id: number;
  source_id: string;
  source_name: string;
  entry_remote_id: string;
  entry_published: string | null;
  ref_local_id: string;
  title: string;
  metadata: Record<string, unknown> | null;
  key: WorkKey | null;
  work_first_seen_at: number;
  work_baseline: boolean;
  work_read_at: number | null;
  work_keys: WorkKey[];
  work_hit_count: number;
}

export interface ReviewFieldDiff {
  field: string;
  left: string | null;
  right: string | null;
}

export interface ReviewView {
  left_ref: number;
  right_ref: number;
  status: ReviewStatus;
  reason: string | null;
  left: ReviewRefSummary;
  right: ReviewRefSummary;
  matched_fields: ReviewFieldDiff[];
  conflicting_fields: ReviewFieldDiff[];
}

export interface ReviewsListResponse {
  reviews: ReviewView[];
  counts: {
    pending: number;
    accepted: number;
    rejected: number;
  };
}

export interface ReviewDecisionResponse {
  review: ReviewView;
  merged_into_work_id?: number;
  removed_work_id?: number;
}

// Runtime Observability: GET /api/runtime (NEVER spawns processes)
export type WorkerSlotState = 'starting' | 'idle' | 'busy' | 'stopping';

export interface WorkerSlotView {
  source_id: string;
  process_model: ProcessModel;
  pid: number | null;
  state: WorkerSlotState;
  started_at: number;
  last_active_at: number;
  active_refresh_id: number | null;
  active_query_id: number | null;
  active_auth_session_id: string | null;
}

export interface QueuedSourceView {
  source_id: string;
  queued_queries: number;
  enqueued_at: number;
}

export interface ActiveRefreshRuntimeView {
  refresh_id: number;
  query_id: number;
  subscription_id: number;
  source_id: string;
  account_ref: string | null;
  started_at: number;
  batches: number;
  scanned: number;
}

export interface RuntimeStatusResponse {
  now: number;
  scheduler_running: boolean;
  ordinary_pool: {
    max_slots: number;
    idle_ttl_ms: number;
    used_slots: number;
    slots: WorkerSlotView[];
    queue: QueuedSourceView[];
  };
  dedicated_processes: WorkerSlotView[];
  active_refreshes: ActiveRefreshRuntimeView[];
  security?: ApiSecurityStatus;
}

// Read-Only External Summary: GET /api/readonly/summary
export const ReadonlySummaryQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).optional().default(50),
});
export type ReadonlySummaryQuery = z.infer<typeof ReadonlySummaryQuerySchema>;

export interface ReadonlyQueryStatus {
  query_id: number;
  subscription_id: number;
  subscription_name: string;
  source_id: string;
  kind: string;
  enabled: boolean;
  source_paused: boolean;
  auth_status: AuthStatus | null;
  last_success_at: number | null;
  not_before: number | null;
  last_refresh: RefreshSummary | null;
}

export interface ReadonlySummaryResponse {
  generated_at: number;
  counts: InboxCounts;
  unread_works: WorkView[];
  queries: ReadonlyQueryStatus[];
  attention_needed: {
    auth_required_accounts: AccountStateView[];
    failed_queries: ReadonlyQueryStatus[];
  };
}

const decimalId = z.string().regex(/^(0|[1-9]\d*)$/).transform(Number);
const queryId = decimalId.pipe(z.number().int().positive().safe());

// Agent views deliberately omit account names, live query parameters and raw hits.
export interface ReadonlySourcesResponse {
  sources: {
    paused: boolean;
    descriptor: Pick<SourceDescriptor, 'id' | 'name' | 'description' | 'queries'>;
  }[];
}

export const ReadonlyStatusQuerySchema = z.object({ query_id: queryId.optional() }).strict();
export type ReadonlyRefresh = Pick<RefreshSummary,
  'query_id' | 'started_at' | 'status' | 'coverage' | 'scanned' | 'error_code'
>;
export interface ReadonlyStatusResponse {
  scheduler_running: boolean;
  counts: InboxCounts;
  queries: (Omit<ReadonlyQueryStatus, 'subscription_name' | 'last_refresh'> & {
    interval_s: number;
    next_due_at: number;
    last_refresh: ReadonlyRefresh | null;
  })[];
  recent_checks: ReadonlyRefresh[];
}

export const ReadonlyInboxQuerySchema = z.object({
  source_id: z.string().trim().min(1),
  query_id: queryId.optional(),
  filter: InboxFilterSchema.default('unread'),
  search: z.string().trim().min(1).max(200).optional(),
  limit: decimalId.pipe(z.number().int().min(1).max(200)).default('50'),
  offset: decimalId.pipe(z.number().int().nonnegative().safe()).default('0'),
}).strict();
export type ReadonlyInboxQuery = z.infer<typeof ReadonlyInboxQuerySchema>;
export interface ReadonlyInboxResponse extends Pick<InboxResponse, 'limit' | 'offset' | 'total'> {
  items: (Pick<WorkView, 'id' | 'baseline' | 'is_unread'> & {
    hits: Pick<WorkHitView, 'query_id' | 'source_id' | 'title' | 'entry_published' | 'metadata'>[];
  })[];
}

// GET /api/readonly/telegram — message IDs, not merged work IDs.
export const ReadonlyTelegramQuerySchema = z.object({
  query_id: queryId,
  after_id: decimalId.pipe(z.number().int().nonnegative().safe()).default('0'),
  limit: decimalId.pipe(z.number().int().min(1).max(200)).default('200'),
}).strict();
export type ReadonlyTelegramQuery = z.infer<typeof ReadonlyTelegramQuerySchema>;

export interface TelegramMessageStatus {
  message_id: number;
  has_media: boolean | null;
  // A single message may refer to several works in different inbox states.
  has_baseline: boolean;
  has_unread: boolean;
  has_read: boolean;
}

export interface ReadonlyTelegramResponse {
  query_id: number;
  channel_id: string | null;
  checkpoint_id: number | null;
  last_success_at: number | null;
  last_refresh: Pick<RefreshSummary, 'id' | 'status' | 'batches' | 'coverage'> | null;
  filtered: boolean;
  items: TelegramMessageStatus[];
  next_after_id: number | null;
}

// GET /api/internal/telegram/messages — private-network-only raw message cursor
export const InternalTelegramMessagesQuerySchema = z.object({
  query_id: queryId,
  after_id: decimalId.pipe(z.number().int().nonnegative().safe()).default('0'),
  limit: decimalId.pipe(z.number().int().min(1).max(500)).default('100'),
}).strict();
export type InternalTelegramMessagesQuery = z.infer<
  typeof InternalTelegramMessagesQuerySchema
>;

export interface InternalTelegramWebpageMedia {
  type: 'webpage';
  url: string;
  title: string | null;
}

export interface InternalTelegramMessageItem {
  id: number;
  date: string;
  text: string;
  hidden_links: string[];
  media: InternalTelegramWebpageMedia | null;
}

export interface InternalTelegramMessagesResponse {
  query_id: number;
  channel_id: string | null;
  after_id: number;
  checkpoint_id: number | null;
  has_more: boolean;
  next_after_id: number;
  messages: InternalTelegramMessageItem[];
}

// Fictional Demo World Control: GET /api/demo/world, PUT /api/demo/world
export interface DemoStageInfo {
  stage: number;
  title: string;
  description: string;
  highlights: string[];
}

export interface DemoWorldStateResponse {
  stage: number;
  updated_at: number;
  stages: DemoStageInfo[];
}

export const UpdateDemoWorldRequestSchema = z.object({
  stage: z.number().int().min(1).max(5),
});
export type UpdateDemoWorldRequest = z.infer<
  typeof UpdateDemoWorldRequestSchema
>;
