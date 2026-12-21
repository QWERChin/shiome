import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  type AccountStateView,
  type AuthResponse,
  CreateSubscriptionRequestSchema,
  type DeleteSubscriptionResponse,
  type DemoWorldStateResponse,
  type HealthResponse,
  InboxQuerySchema,
  type InboxResponse,
  InternalTelegramMessagesQuerySchema,
  type InternalTelegramMessagesResponse,
  MarkWorksReadRequestSchema,
  type MarkWorksReadResponse,
  PatchSourceRequestSchema,
  PatchSubscriptionRequestSchema,
  ReadonlyInboxQuerySchema,
  type ReadonlyInboxResponse,
  type ReadonlySourcesResponse,
  ReadonlyStatusQuerySchema,
  type ReadonlyStatusResponse,
  ReadonlySummaryQuerySchema,
  type ReadonlySummaryResponse,
  ReadonlyTelegramQuerySchema,
  type ReadonlyTelegramResponse,
  RefreshesQuerySchema,
  type RefreshesListResponse,
  type ReviewDecisionResponse,
  ReviewsQuerySchema,
  type ReviewsListResponse,
  type RuntimeStatusResponse,
  type SourceDescriptor,
  type SourceResponse,
  type SourcesListResponse,
  StartAuthRequestSchema,
  SubmitAuthRequestSchema,
  type SubscriptionResponse,
  SubscriptionsQuerySchema,
  type SubscriptionsListResponse,
  type TriggerQueryRefreshResponse,
  type TriggerSubscriptionRefreshResponse,
  UpdateDemoWorldRequestSchema,
  type WorkActionResponse,
} from '@shiome/shared';
import { readDemoWorld, writeDemoWorldStage } from '@shiome/sources/world';
import {
  DomainNotFoundError,
  DomainValidationError,
  type ShiomeRepository,
} from '../db/index.js';
import type { SourceProcessPool } from '../pool/index.js';
import type { RefreshScheduler } from '../scheduler/index.js';
import {
  assertPrivateNetworkAuthAllowed,
  evaluateRequestSecurity,
} from './security.js';

export interface ApiRouteDeps {
  repo: ShiomeRepository;
  pool: SourceProcessPool;
  scheduler: RefreshScheduler;
  stateDir: string;
  worldPath?: string;
  version: string;
  startedAt: number;
  getDescriptors: () => readonly SourceDescriptor[];
}

function parsePositiveIntParam(raw: string | undefined, name: string): number {
  if (!raw || !/^\d+$/.test(raw)) {
    throw new DomainValidationError(
      'INVALID_PARAM',
      `参数 ${name} 必须是正整数`,
    );
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new DomainValidationError(
      'INVALID_PARAM',
      `参数 ${name} 必须是正整数`,
    );
  }
  return value;
}

function parseWithSchema<S extends z.ZodTypeAny>(
  schema: S,
  raw: unknown,
): z.output<S> {
  const result = schema.safeParse(raw);
  if (!result.success) {
    const flattened = result.error.flatten();
    throw new DomainValidationError('VALIDATION_ERROR', '请求参数校验失败', {
      fieldErrors: flattened.fieldErrors,
      formErrors: flattened.formErrors,
    });
  }
  return result.data as z.output<S>;
}

function buildAccountStateView(
  deps: ApiRouteDeps,
  req: Parameters<typeof evaluateRequestSecurity>[0],
  sourceId: string,
  accountRef: string,
): AccountStateView {
  const state = deps.repo.getAccountState(sourceId, accountRef);
  const activeSession = evaluateRequestSecurity(req).request_is_loopback
    ? deps.pool.getActiveAuthSession(sourceId, accountRef)
    : null;
  return {
    source_id: sourceId,
    account_ref: accountRef,
    auth_status: state?.auth_status ?? 'unknown',
    not_before: state?.not_before ?? null,
    active_auth_session: activeSession,
  };
}

function requireAccountSource(
  deps: ApiRouteDeps,
  sourceId: string,
): SourceDescriptor {
  const descriptor = deps.getDescriptors().find((d) => d.id === sourceId);
  if (!descriptor) {
    throw new DomainNotFoundError(
      'SOURCE_NOT_FOUND',
      `未找到来源：${sourceId}`,
    );
  }
  if (descriptor.access !== 'account') {
    throw new DomainValidationError(
      'AUTH_NOT_SUPPORTED',
      `来源 ${descriptor.name} 为公开来源，不需要账号授权`,
    );
  }
  return descriptor;
}

export function registerApiRoutes(
  app: FastifyInstance,
  deps: ApiRouteDeps,
): void {
  // Health
  app.get('/api/health', async (req): Promise<HealthResponse> => {
    const now = Date.now();
    return {
      ok: true,
      version: deps.version,
      uptime_ms: Math.max(0, now - deps.startedAt),
      now,
      security: evaluateRequestSecurity(req),
    };
  });

  // Sources (read-only list NEVER spawns child processes; never leak active auth sessions to non-loopback peers)
  app.get('/api/sources', async (req): Promise<SourcesListResponse> => {
    const security = evaluateRequestSecurity(req);
    const sources = deps.repo.listSources(
      (sourceId) => deps.pool.getProcessState(sourceId),
      security.request_is_loopback
        ? (sourceId, accountRef) =>
            deps.pool.getActiveAuthSession(sourceId, accountRef)
        : undefined,
    );
    return { sources };
  });

  app.patch<{ Params: { sourceId: string } }>(
    '/api/sources/:sourceId',
    async (req): Promise<SourceResponse> => {
      const { sourceId } = req.params;
      const descriptor = deps.getDescriptors().find((d) => d.id === sourceId);
      if (!descriptor) {
        throw new DomainNotFoundError(
          'SOURCE_NOT_FOUND',
          `未找到来源：${sourceId}`,
        );
      }

      const body = parseWithSchema(PatchSourceRequestSchema, req.body);
      const res = deps.repo.setSourcePaused(sourceId, body.paused);

      if (body.paused) {
        await deps.scheduler.handleInterruptedRefreshes(
          res.interruptedRefreshIds,
          [sourceId],
          '来源已暂停',
        );
        await deps.pool.cancelSourceWork(sourceId, '来源已暂停');
      } else {
        await deps.pool.reconcileDedicatedProcess(sourceId);
      }

      const security = evaluateRequestSecurity(req);
      const source = deps.repo.getSourceView(
        sourceId,
        (id) => deps.pool.getProcessState(id),
        security.request_is_loopback
          ? (sid, accountRef) => deps.pool.getActiveAuthSession(sid, accountRef)
          : undefined,
      );
      if (!source) {
        throw new DomainNotFoundError(
          'SOURCE_NOT_FOUND',
          `未找到来源：${sourceId}`,
        );
      }
      return { source };
    },
  );

  // Auth (restricted to loopback, RFC1918 LAN, Tailscale CGNAT, and IPv6 ULA peers)
  const enforcePrivateNetworkAuth = async (
    req: Parameters<typeof assertPrivateNetworkAuthAllowed>[0],
  ): Promise<void> => {
    assertPrivateNetworkAuthAllowed(req);
  };

  app.post<{ Params: { sourceId: string } }>(
    '/api/sources/:sourceId/auth/start',
    { onRequest: enforcePrivateNetworkAuth },
    async (req): Promise<AuthResponse> => {
      const { sourceId } = req.params;
      requireAccountSource(deps, sourceId);
      const body = parseWithSchema(StartAuthRequestSchema, req.body);

      const step = await deps.pool.startAuth(
        sourceId,
        body.account_ref,
        body.input,
      );
      const account = buildAccountStateView(deps, req, sourceId, step.account_ref);
      return { step, account };
    },
  );

  app.post<{ Params: { sourceId: string; sessionId: string } }>(
    '/api/sources/:sourceId/auth/:sessionId/submit',
    { onRequest: enforcePrivateNetworkAuth },
    async (req): Promise<AuthResponse> => {
      const { sourceId, sessionId } = req.params;
      requireAccountSource(deps, sourceId);
      const body = parseWithSchema(SubmitAuthRequestSchema, req.body);

      const step = await deps.pool.submitAuth(sourceId, sessionId, body.input);
      const account = buildAccountStateView(deps, req, sourceId, step.account_ref);
      return { step, account };
    },
  );

  app.post<{ Params: { sourceId: string; sessionId: string } }>(
    '/api/sources/:sourceId/auth/:sessionId/cancel',
    { onRequest: enforcePrivateNetworkAuth },
    async (req): Promise<AuthResponse> => {
      const { sourceId, sessionId } = req.params;
      requireAccountSource(deps, sourceId);

      const step = await deps.pool.cancelAuth(sourceId, sessionId);
      const account = buildAccountStateView(deps, req, sourceId, step.account_ref);
      return { step, account };
    },
  );

  // Subscriptions & Queries
  app.get('/api/subscriptions', async (req): Promise<SubscriptionsListResponse> => {
    const query = parseWithSchema(SubscriptionsQuerySchema, req.query ?? {});
    const subscriptions = deps.repo.listSubscriptions({
      includeRetired: query.include_retired,
    });
    return { subscriptions };
  });

  app.post('/api/subscriptions', async (req, reply): Promise<SubscriptionResponse> => {
    const body = parseWithSchema(CreateSubscriptionRequestSchema, req.body);
    const subscription = deps.repo.createSubscription(body);
    reply.code(201);
    return { subscription };
  });

  app.patch<{ Params: { id: string } }>(
    '/api/subscriptions/:id',
    async (req): Promise<SubscriptionResponse> => {
      const id = parsePositiveIntParam(req.params.id, 'id');
      const body = parseWithSchema(PatchSubscriptionRequestSchema, req.body);
      const res = deps.repo.updateSubscription(id, body);

      if (
        res.interruptedRefreshIds.length > 0 ||
        res.affectedSourceIds.length > 0
      ) {
        await deps.scheduler.handleInterruptedRefreshes(
          res.interruptedRefreshIds,
          res.affectedSourceIds,
          '订阅配置已更新',
        );
      }

      return { subscription: res.subscription };
    },
  );

  app.delete<{ Params: { id: string } }>(
    '/api/subscriptions/:id',
    async (req): Promise<DeleteSubscriptionResponse> => {
      const id = parsePositiveIntParam(req.params.id, 'id');
      const res = deps.repo.deleteSubscription(id);
      if (!res.deleted) {
        throw new DomainNotFoundError(
          'SUBSCRIPTION_NOT_FOUND',
          `未找到订阅 #${id}`,
        );
      }

      await deps.scheduler.handleInterruptedRefreshes(
        res.interruptedRefreshIds,
        res.affectedSourceIds,
        '订阅已删除',
      );
      return { deleted: true, id };
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/subscriptions/:id/refresh',
    async (req): Promise<TriggerSubscriptionRefreshResponse> => {
      const id = parsePositiveIntParam(req.params.id, 'id');
      const existing = deps.repo.getSubscription(id);
      if (!existing) {
        throw new DomainNotFoundError(
          'SUBSCRIPTION_NOT_FOUND',
          `未找到订阅 #${id}`,
        );
      }
      return deps.scheduler.triggerSubscription(id);
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/queries/:id/refresh',
    async (req): Promise<TriggerQueryRefreshResponse> => {
      const id = parsePositiveIntParam(req.params.id, 'id');
      const existing = deps.repo.getQueryRow(id);
      if (!existing) {
        throw new DomainNotFoundError(
          'QUERY_NOT_FOUND',
          `未找到查询 #${id}`,
        );
      }
      return deps.scheduler.triggerQuery(id);
    },
  );

  // Inbox & Works
  app.get('/api/inbox', async (req): Promise<InboxResponse> => {
    const query = parseWithSchema(InboxQuerySchema, req.query ?? {});
    return deps.repo.listInbox(query);
  });

  app.post<{ Params: { id: string } }>(
    '/api/works/:id/read',
    async (req): Promise<WorkActionResponse> => {
      const id = parsePositiveIntParam(req.params.id, 'id');
      const work = deps.repo.markWorkRead(id);
      if (!work) {
        throw new DomainNotFoundError('WORK_NOT_FOUND', `未找到作品 #${id}`);
      }
      return { work };
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/works/:id/unread',
    async (req): Promise<WorkActionResponse> => {
      const id = parsePositiveIntParam(req.params.id, 'id');
      const work = deps.repo.markWorkUnread(id);
      if (!work) {
        throw new DomainNotFoundError('WORK_NOT_FOUND', `未找到作品 #${id}`);
      }
      return { work };
    },
  );

  app.post('/api/works/mark-read', async (req): Promise<MarkWorksReadResponse> => {
    const body = parseWithSchema(MarkWorksReadRequestSchema, req.body);
    return deps.repo.markWorksRead(body);
  });

  // Reviews
  app.get('/api/reviews', async (req): Promise<ReviewsListResponse> => {
    const query = parseWithSchema(ReviewsQuerySchema, req.query ?? {});
    return deps.repo.listReviews(query.status);
  });

  app.post<{ Params: { leftRef: string; rightRef: string } }>(
    '/api/reviews/:leftRef/:rightRef/accept',
    async (req): Promise<ReviewDecisionResponse> => {
      const leftRef = parsePositiveIntParam(req.params.leftRef, 'leftRef');
      const rightRef = parsePositiveIntParam(req.params.rightRef, 'rightRef');
      const result = deps.repo.acceptReview(leftRef, rightRef);
      if (!result) {
        throw new DomainNotFoundError(
          'REVIEW_NOT_FOUND',
          `未找到核对记录 (${leftRef}, ${rightRef})`,
        );
      }
      return result;
    },
  );

  app.post<{ Params: { leftRef: string; rightRef: string } }>(
    '/api/reviews/:leftRef/:rightRef/reject',
    async (req): Promise<ReviewDecisionResponse> => {
      const leftRef = parsePositiveIntParam(req.params.leftRef, 'leftRef');
      const rightRef = parsePositiveIntParam(req.params.rightRef, 'rightRef');
      const result = deps.repo.rejectReview(leftRef, rightRef);
      if (!result) {
        throw new DomainNotFoundError(
          'REVIEW_NOT_FOUND',
          `未找到核对记录 (${leftRef}, ${rightRef})`,
        );
      }
      return result;
    },
  );

  // Refreshes
  app.get('/api/refreshes', async (req): Promise<RefreshesListResponse> => {
    const query = parseWithSchema(RefreshesQuerySchema, req.query ?? {});
    return deps.repo.listRefreshes(query);
  });

  // Runtime observability (NEVER spawns worker processes; hide active_auth_session_id from non-loopback peers)
  app.get('/api/runtime', async (req): Promise<RuntimeStatusResponse> => {
    const security = evaluateRequestSecurity(req);
    const runtime = deps.pool.getRuntimeStatus(deps.scheduler.isRunning());
    if (security.request_is_loopback) {
      return {
        ...runtime,
        security,
      };
    }
    return {
      ...runtime,
      ordinary_pool: {
        ...runtime.ordinary_pool,
        slots: runtime.ordinary_pool.slots.map((slot) => ({
          ...slot,
          active_auth_session_id: null,
        })),
      },
      dedicated_processes: runtime.dedicated_processes.map((slot) => ({
        ...slot,
        active_auth_session_id: null,
      })),
      security,
    };
  });

  app.get('/api/readonly/sources', async (): Promise<ReadonlySourcesResponse> => ({
    sources: deps.getDescriptors()
      .filter((source) => !source.is_fictional)
      .map(({ id, name, description, queries }) => ({
        paused: deps.repo.getSourceState(id).paused,
        descriptor: { id, name, description, queries },
      })),
  }));

  app.get('/api/readonly/status', async (req): Promise<ReadonlyStatusResponse> => {
    const { query_id } = parseWithSchema(ReadonlyStatusQuerySchema, req.query ?? {});
    return deps.repo.getReadonlyStatus(deps.scheduler.isRunning(), query_id);
  });

  app.get('/api/readonly/inbox', async (req): Promise<ReadonlyInboxResponse> => {
    const query = parseWithSchema(ReadonlyInboxQuerySchema, req.query ?? {});
    return deps.repo.listReadonlyInbox(query);
  });

  app.get('/api/readonly/summary', async (req): Promise<ReadonlySummaryResponse> => {
    const query = parseWithSchema(ReadonlySummaryQuerySchema, req.query ?? {});
    return deps.repo.getReadonlySummary(query.limit);
  });

  app.get('/api/readonly/telegram', async (req): Promise<ReadonlyTelegramResponse> => {
    const query = parseWithSchema(ReadonlyTelegramQuerySchema, req.query ?? {});
    return deps.repo.getReadonlyTelegram(query);
  });

  // Private-network-only internal Telegram raw-message cursor (never exposed via /api/readonly/*)
  app.get(
    '/api/internal/telegram/messages',
    { onRequest: enforcePrivateNetworkAuth },
    async (req): Promise<InternalTelegramMessagesResponse> => {
      const query = parseWithSchema(
        InternalTelegramMessagesQuerySchema,
        req.query ?? {},
      );
      return deps.repo.getInternalTelegramMessages(query);
    },
  );

  // Fictional demo world control (touches ONLY fictional-world.json)
  app.get('/api/demo/world', async (): Promise<DemoWorldStateResponse> => {
    return readDemoWorld(deps.stateDir, deps.worldPath);
  });

  app.put('/api/demo/world', async (req): Promise<DemoWorldStateResponse> => {
    const body = parseWithSchema(UpdateDemoWorldRequestSchema, req.body);
    return writeDemoWorldStage(deps.stateDir, body.stage, deps.worldPath);
  });
}
