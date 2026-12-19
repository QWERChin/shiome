import type {
  QueryRefreshTriggerResult,
  TriggerQueryRefreshResponse,
  TriggerSubscriptionRefreshResponse,
} from '@shiome/shared';
import { DomainNotFoundError, type ShiomeRepository } from '../db/index.js';
import type { SourceProcessPool } from '../pool/index.js';

export interface RefreshSchedulerOptions {
  pollIntervalMs?: number;
  autoStart?: boolean;
}

const DEFAULT_POLL_INTERVAL_MS = 5_000;

export class RefreshScheduler {
  private readonly repo: ShiomeRepository;
  private readonly pool: SourceProcessPool;
  private readonly pollIntervalMs: number;

  private running = false;
  private timer: NodeJS.Timeout | null = null;

  public constructor(
    repo: ShiomeRepository,
    pool: SourceProcessPool,
    opts?: RefreshSchedulerOptions,
  ) {
    this.repo = repo;
    this.pool = pool;
    this.pollIntervalMs = Math.max(
      50,
      Math.floor(opts?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS),
    );

    if (opts?.autoStart) {
      this.start();
    }
  }

  public isRunning(): boolean {
    return this.running;
  }

  public start(): void {
    if (this.running) {
      return;
    }
    this.running = true;

    this.timer = setInterval(() => {
      if (this.running) {
        this.tick();
      }
    }, this.pollIntervalMs);
    this.timer.unref();
  }

  public stop(): void {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  public tick(now = Date.now()): QueryRefreshTriggerResult[] {
    const due = this.repo.listDueQueries(now);
    const results: QueryRefreshTriggerResult[] = [];
    for (const record of due) {
      const result = this.pool.enqueueQuery(record.query_id, {
        manual: false,
        now,
      });
      results.push(result);
    }
    return results;
  }

  public async triggerSubscription(
    subscriptionId: number,
    now = Date.now(),
  ): Promise<TriggerSubscriptionRefreshResponse> {
    const subscription = this.repo.getSubscription(subscriptionId, {
      includeRetired: false,
      now,
    });
    if (!subscription) {
      throw new DomainNotFoundError(
        'SUBSCRIPTION_NOT_FOUND',
        `未找到订阅 #${subscriptionId}`,
      );
    }

    const results: QueryRefreshTriggerResult[] = [];
    for (const query of subscription.queries) {
      if (query.retired_at !== null) {
        continue;
      }
      results.push(
        this.pool.enqueueQuery(query.id, {
          manual: true,
          now,
        }),
      );
    }

    return {
      subscription_id: subscriptionId,
      results,
    };
  }

  public async triggerQuery(
    queryId: number,
    now = Date.now(),
  ): Promise<TriggerQueryRefreshResponse> {
    const row = this.repo.getQueryRow(queryId);
    if (!row) {
      throw new DomainNotFoundError(
        'QUERY_NOT_FOUND',
        `未找到查询 #${queryId}`,
      );
    }

    const result = this.pool.enqueueQuery(queryId, {
      manual: true,
      now,
    });
    return { result };
  }

  public async handleInterruptedRefreshes(
    refreshIds: number[],
    affectedSourceIds?: string[],
    reason = '刷新已中断',
  ): Promise<void> {
    const uniqueRefreshIds = Array.from(new Set(refreshIds));
    await Promise.all(
      uniqueRefreshIds.map((refreshId) =>
        this.pool.cancelRefresh(refreshId, reason),
      ),
    );

    this.pool.pruneIneligibleQueuedQueries(affectedSourceIds);

    if (affectedSourceIds && affectedSourceIds.length > 0) {
      const uniqueSources = Array.from(new Set(affectedSourceIds));
      await Promise.all(
        uniqueSources.map((sourceId) =>
          this.pool.reconcileDedicatedProcess(sourceId),
        ),
      );
    }
  }
}
