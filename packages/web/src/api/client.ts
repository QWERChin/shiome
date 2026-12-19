import type {
  ApiErrorResponse,
  AuthResponse,
  CreateSubscriptionRequest,
  DeleteSubscriptionResponse,
  DemoWorldStateResponse,
  HealthResponse,
  InboxFilter,
  InboxResponse,
  MarkWorksReadRequest,
  MarkWorksReadResponse,
  PatchSourceRequest,
  PatchSubscriptionRequest,
  ReadonlySummaryResponse,
  ReadonlyTelegramResponse,
  RefreshesListResponse,
  RefreshStatus,
  ReviewDecisionResponse,
  ReviewsListResponse,
  ReviewStatus,
  RuntimeStatusResponse,
  SourceResponse,
  SourcesListResponse,
  StartAuthRequest,
  SubmitAuthRequest,
  SubscriptionResponse,
  SubscriptionsListResponse,
  TriggerQueryRefreshResponse,
  TriggerSubscriptionRefreshResponse,
  WorkActionResponse,
} from '@shiome/shared';

import { AUTH_PRIVATE_NETWORK_ONLY_BANNER } from '../utils/format';

export class ApiClientError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(
    status: number,
    code: string,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'ApiClientError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function isApiErrorResponse(value: unknown): value is ApiErrorResponse {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  if (!candidate.error || typeof candidate.error !== 'object') return false;
  const err = candidate.error as Record<string, unknown>;
  return typeof err.code === 'string' && typeof err.message === 'string';
}

function buildQueryString(
  params: Record<string, string | number | boolean | null | undefined>,
): string {
  const qs = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    qs.set(key, String(value));
  }
  const str = qs.toString();
  return str ? `?${str}` : '';
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body !== undefined && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  headers.set('Accept', 'application/json');

  let res: Response;
  try {
    res = await fetch(path, { ...init, headers });
  } catch {
    throw new ApiClientError(
      0,
      'network_error',
      '无法连接到 Shiome 服务，请确认后端主进程已启动',
    );
  }

  const text = await res.text();
  let parsed: unknown = null;
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }

  if (!res.ok) {
    if (isApiErrorResponse(parsed)) {
      throw new ApiClientError(
        res.status,
        parsed.error.code,
        parsed.error.message,
        parsed.error.details,
      );
    }
    throw new ApiClientError(
      res.status,
      `http_${res.status}`,
      res.status === 404
        ? '请求的接口或对象不存在'
        : res.status >= 500
          ? `服务端响应异常（HTTP ${res.status}）`
          : `请求失败（HTTP ${res.status}）`,
    );
  }

  return parsed as T;
}

export interface InboxParams {
  filter?: InboxFilter;
  subscription_id?: number;
  query_id?: number;
  source_id?: string;
  search?: string;
  limit?: number;
  offset?: number;
}

export interface RefreshesParams {
  query_id?: number;
  subscription_id?: number;
  source_id?: string;
  status?: RefreshStatus;
  limit?: number;
  offset?: number;
}

export const api = {
  getHealth(): Promise<HealthResponse> {
    return request<HealthResponse>('/api/health');
  },

  listSources(): Promise<SourcesListResponse> {
    return request<SourcesListResponse>('/api/sources');
  },

  patchSource(
    sourceId: string,
    body: PatchSourceRequest,
  ): Promise<SourceResponse> {
    return request<SourceResponse>(
      `/api/sources/${encodeURIComponent(sourceId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(body),
      },
    );
  },

  startSourceAuth(
    sourceId: string,
    body: StartAuthRequest,
  ): Promise<AuthResponse> {
    return request<AuthResponse>(
      `/api/sources/${encodeURIComponent(sourceId)}/auth/start`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    );
  },

  submitSourceAuth(
    sourceId: string,
    sessionId: string,
    body: SubmitAuthRequest,
  ): Promise<AuthResponse> {
    return request<AuthResponse>(
      `/api/sources/${encodeURIComponent(sourceId)}/auth/${encodeURIComponent(sessionId)}/submit`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    );
  },

  cancelSourceAuth(
    sourceId: string,
    sessionId: string,
  ): Promise<AuthResponse> {
    return request<AuthResponse>(
      `/api/sources/${encodeURIComponent(sourceId)}/auth/${encodeURIComponent(sessionId)}/cancel`,
      {
        method: 'POST',
      },
    );
  },

  listSubscriptions(params?: {
    include_retired?: boolean;
  }): Promise<SubscriptionsListResponse> {
    const qs = buildQueryString({
      include_retired: params?.include_retired ? 'true' : undefined,
    });
    return request<SubscriptionsListResponse>(`/api/subscriptions${qs}`);
  },

  createSubscription(
    body: CreateSubscriptionRequest,
  ): Promise<SubscriptionResponse> {
    return request<SubscriptionResponse>('/api/subscriptions', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  patchSubscription(
    id: number,
    body: PatchSubscriptionRequest,
  ): Promise<SubscriptionResponse> {
    return request<SubscriptionResponse>(`/api/subscriptions/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    });
  },

  deleteSubscription(id: number): Promise<DeleteSubscriptionResponse> {
    return request<DeleteSubscriptionResponse>(`/api/subscriptions/${id}`, {
      method: 'DELETE',
    });
  },

  refreshSubscription(
    id: number,
  ): Promise<TriggerSubscriptionRefreshResponse> {
    return request<TriggerSubscriptionRefreshResponse>(
      `/api/subscriptions/${id}/refresh`,
      { method: 'POST' },
    );
  },

  refreshQuery(id: number): Promise<TriggerQueryRefreshResponse> {
    return request<TriggerQueryRefreshResponse>(`/api/queries/${id}/refresh`, {
      method: 'POST',
    });
  },

  getInbox(params: InboxParams = {}): Promise<InboxResponse> {
    const qs = buildQueryString({
      filter: params.filter,
      subscription_id: params.subscription_id,
      query_id: params.query_id,
      source_id: params.source_id,
      search: params.search,
      limit: params.limit,
      offset: params.offset,
    });
    return request<InboxResponse>(`/api/inbox${qs}`);
  },

  markWorkRead(id: number): Promise<WorkActionResponse> {
    return request<WorkActionResponse>(`/api/works/${id}/read`, {
      method: 'POST',
    });
  },

  markWorkUnread(id: number): Promise<WorkActionResponse> {
    return request<WorkActionResponse>(`/api/works/${id}/unread`, {
      method: 'POST',
    });
  },

  markWorksRead(body: MarkWorksReadRequest): Promise<MarkWorksReadResponse> {
    return request<MarkWorksReadResponse>('/api/works/mark-read', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  listReviews(status: ReviewStatus = 'pending'): Promise<ReviewsListResponse> {
    const qs = buildQueryString({ status });
    return request<ReviewsListResponse>(`/api/reviews${qs}`);
  },

  acceptReview(
    leftRef: number,
    rightRef: number,
  ): Promise<ReviewDecisionResponse> {
    return request<ReviewDecisionResponse>(
      `/api/reviews/${leftRef}/${rightRef}/accept`,
      { method: 'POST' },
    );
  },

  rejectReview(
    leftRef: number,
    rightRef: number,
  ): Promise<ReviewDecisionResponse> {
    return request<ReviewDecisionResponse>(
      `/api/reviews/${leftRef}/${rightRef}/reject`,
      { method: 'POST' },
    );
  },

  listRefreshes(params: RefreshesParams = {}): Promise<RefreshesListResponse> {
    const qs = buildQueryString({
      query_id: params.query_id,
      subscription_id: params.subscription_id,
      source_id: params.source_id,
      status: params.status,
      limit: params.limit,
      offset: params.offset,
    });
    return request<RefreshesListResponse>(`/api/refreshes${qs}`);
  },

  getRuntime(): Promise<RuntimeStatusResponse> {
    return request<RuntimeStatusResponse>('/api/runtime');
  },

  getReadonlySummary(limit = 200): Promise<ReadonlySummaryResponse> {
    const qs = buildQueryString({ limit });
    return request<ReadonlySummaryResponse>(`/api/readonly/summary${qs}`);
  },

  getTelegramMessages(queryId: number, afterId: number, signal?: AbortSignal) {
    const qs = buildQueryString({ query_id: queryId, after_id: afterId });
    return request<ReadonlyTelegramResponse>(`/api/readonly/telegram${qs}`, { signal });
  },

  getDemoWorld(): Promise<DemoWorldStateResponse> {
    return request<DemoWorldStateResponse>('/api/demo/world');
  },

  updateDemoWorld(stage: number): Promise<DemoWorldStateResponse> {
    return request<DemoWorldStateResponse>('/api/demo/world', {
      method: 'PUT',
      body: JSON.stringify({ stage }),
    });
  },
};

export function isAuthPrivateNetworkOnlyError(err: unknown): boolean {
  return (
    err instanceof ApiClientError && err.code === 'AUTH_PRIVATE_NETWORK_ONLY'
  );
}

export function isAuthSessionNotFoundError(err: unknown): boolean {
  return (
    err instanceof ApiClientError && err.code === 'AUTH_SESSION_NOT_FOUND'
  );
}

export function toFriendlyErrorMessage(err: unknown): string {
  if (err instanceof ApiClientError) {
    if (err.code === 'AUTH_PRIVATE_NETWORK_ONLY') {
      return AUTH_PRIVATE_NETWORK_ONLY_BANNER;
    }
    return err.message;
  }
  if (err instanceof Error) {
    return err.message;
  }
  return '操作失败，请稍后重试';
}
