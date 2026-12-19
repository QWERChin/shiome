import {
  validateQueryParams,
  type RefreshInput,
  type RefreshResult,
  type SourceRefreshContext,
  type SourceRuntime,
} from '@shiome/shared';
import { CATALOG_SOURCE_DESCRIPTOR } from '../index.js';
import { hasScenarioScript, runScenarioRefresh } from '../scenario.js';
import { throwIfAborted } from '../utils.js';
import {
  getCatalogRankingDataset,
  getCatalogTopicPool,
  readDemoWorld,
} from '../world.js';

export interface CatalogRuntimeOptions {
  worldPath?: string;
  scenarioDir?: string;
}

export class CatalogSourceRuntime implements SourceRuntime {
  public readonly id = 'catalog';
  private readonly worldPath?: string;
  private readonly scenarioDir?: string;

  public constructor(options: CatalogRuntimeOptions = {}) {
    this.worldPath = options.worldPath;
    this.scenarioDir = options.scenarioDir;
  }

  public async refresh(
    input: RefreshInput,
    ctx: SourceRefreshContext,
  ): Promise<RefreshResult> {
    throwIfAborted(ctx.signal);

    if (hasScenarioScript(ctx.stateDir, this.id, this.scenarioDir)) {
      const scenarioResult = await runScenarioRefresh(this.id, input, ctx, {
        scenarioDir: this.scenarioDir,
      });
      if (scenarioResult !== null) {
        return scenarioResult;
      }
    }

    const queryDesc = CATALOG_SOURCE_DESCRIPTOR.queries.find(
      (q) => q.kind === input.kind,
    );
    if (!queryDesc) {
      return {
        type: 'error',
        code: 'invalid_query',
        scope: 'query',
        message: `潮汐目录不支持查询类型：${input.kind}`,
      };
    }

    if (input.checkpoint !== null) {
      return {
        type: 'error',
        code: 'invalid_checkpoint',
        scope: 'query',
        message: '潮汐目录仅支持无游标窗口扫描，无法识别现有进度格式',
      };
    }

    const validation = validateQueryParams(queryDesc, input.params);
    if (!validation.ok) {
      const detail = Object.values(validation.errors).join('；');
      return {
        type: 'error',
        code: 'invalid_query',
        scope: 'query',
        message: `潮汐目录查询条件无效：${detail}`,
      };
    }

    const world = readDemoWorld(ctx.stateDir, this.worldPath);

    if (input.kind === 'ranking') {
      return await this.refreshRanking(
        String(validation.value.board),
        Number(validation.value.limit_pages ?? 2),
        world.stage,
        ctx,
      );
    }

    return await this.refreshTopic(
      String(validation.value.tag),
      Boolean(validation.value.include_archived),
      world.stage,
      ctx,
    );
  }

  private async refreshRanking(
    board: string,
    limitPages: number,
    stage: number,
    ctx: SourceRefreshContext,
  ): Promise<RefreshResult> {
    const dataset = getCatalogRankingDataset(board, stage);
    const totalPages = Math.max(1, Math.min(limitPages, dataset.pages.length));

    for (let pageIdx = 0; pageIdx < totalPages; pageIdx += 1) {
      throwIfAborted(ctx.signal);
      const items = dataset.pages[pageIdx] ?? [];
      await ctx.emitPage({
        number: pageIdx + 1,
        scanned: items.length,
        items,
      });
    }

    return {
      type: 'done',
      coverage: 'window',
      checkpoint: null,
    };
  }

  private async refreshTopic(
    tag: string,
    includeArchived: boolean,
    stage: number,
    ctx: SourceRefreshContext,
  ): Promise<RefreshResult> {
    const normalizedTag = tag.trim().toLowerCase();
    const pool = getCatalogTopicPool(stage).filter(
      (record) => includeArchived || !record.archived,
    );

    if (pool.length === 0) {
      throwIfAborted(ctx.signal);
      await ctx.emitPage({
        number: 1,
        scanned: 0,
        items: [],
      });
      return {
        type: 'done',
        coverage: 'end',
        checkpoint: null,
      };
    }

    const pageSize = 4;
    let pageNumber = 0;

    for (let offset = 0; offset < pool.length; offset += pageSize) {
      throwIfAborted(ctx.signal);
      const slice = pool.slice(offset, offset + pageSize);
      const matchedItems = slice
        .filter((record) => {
          if (
            record.keywords.some((kw) =>
              kw.toLowerCase().includes(normalizedTag),
            )
          ) {
            return true;
          }
          return record.entry.refs.some((ref) => {
            if (ref.title.toLowerCase().includes(normalizedTag)) {
              return true;
            }
            if (!ref.metadata) {
              return false;
            }
            return Object.values(ref.metadata).some(
              (val) =>
                typeof val === 'string' &&
                val.toLowerCase().includes(normalizedTag),
            );
          });
        })
        .map((record) => record.entry);

      pageNumber += 1;
      await ctx.emitPage({
        number: pageNumber,
        scanned: slice.length,
        items: matchedItems,
      });
    }

    return {
      type: 'done',
      coverage: 'end',
      checkpoint: null,
    };
  }
}
