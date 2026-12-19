import {
  validateQueryParams,
  type EntryItem,
  type RefreshInput,
  type RefreshResult,
  type SourceRefreshContext,
  type SourceRuntime,
} from '@shiome/shared';
import {
  BulletinSourceRuntime,
  type AccountConnection,
} from '../bulletin/runtime.js';
import {
  hasScenarioScript,
  runScenarioRefresh,
  selectAndAdvanceScenarioStep,
} from '../scenario.js';
import { throwIfAborted } from '../utils.js';
import { readDemoWorld } from '../world.js';
import { TEST_ARCHIVE_DESCRIPTOR } from './descriptors.js';

export interface TestRuntimeOptions {
  worldPath?: string;
  scenarioDir?: string;
}

interface ArchiveCatalogRecord {
  shelf: 'charts' | 'logs' | 'chronicles';
  draft: boolean;
  minStage: number;
  entry: EntryItem;
  keywords: string[];
}

const ARCHIVE_RECORDS: readonly ArchiveCatalogRecord[] = [
  {
    shelf: 'charts',
    draft: false,
    minStage: 1,
    keywords: ['潮汐图谱', '海野晴', '潮汐', '海图'],
    entry: {
      id: 'archive:charts:0007',
      published: '2026-12-11',
      refs: [
        {
          id: 'main',
          title: '潮汐图谱',
          metadata: { author: '海野晴', volume: '1', shelf: '航海图册' },
          key: { namespace: 'catalog.gallery', value: '0007' },
        },
      ],
    },
  },
  {
    shelf: 'charts',
    draft: false,
    minStage: 1,
    keywords: ['珊瑚航道图', '沈汐', '潮汐', '海图'],
    entry: {
      id: 'archive:charts:0501',
      published: '2026-12-10',
      refs: [
        {
          id: 'main',
          title: '珊瑚航道图',
          metadata: { author: '沈汐', volume: '1', shelf: '航海图册' },
          key: { namespace: 'archive.folio', value: '0501' },
        },
      ],
    },
  },
  {
    shelf: 'charts',
    draft: true,
    minStage: 1,
    keywords: ['港湾测深草图', '苏岚', '潮汐', '草稿'],
    entry: {
      id: 'archive:charts:0502-draft',
      published: '2026-12-12',
      refs: [
        {
          id: 'main',
          title: '港湾测深草图',
          metadata: { author: '苏岚', edition: '草稿', shelf: '航海图册' },
        },
      ],
    },
  },
  {
    shelf: 'logs',
    draft: false,
    minStage: 1,
    keywords: ['北纬观测日志', '周岚', '观测', '灯塔'],
    entry: {
      id: 'archive:logs:0601',
      published: '2026-12-09',
      refs: [
        {
          id: 'main',
          title: '北纬观测日志',
          metadata: { author: '周岚', volume: '2', shelf: '观测日志' },
          key: { namespace: 'archive.folio', value: '0601' },
        },
      ],
    },
  },
  {
    shelf: 'chronicles',
    draft: false,
    minStage: 1,
    keywords: ['潮声十年编年', '林潮', '潮汐', '编年'],
    entry: {
      id: 'archive:chronicles:0701',
      published: '2026-12-08',
      refs: [
        {
          id: 'main',
          title: '潮声十年编年',
          metadata: { author: '林潮', volume: '1', shelf: '潮汐编年' },
          key: { namespace: 'archive.folio', value: '0701' },
        },
      ],
    },
  },
];

export class ArchiveSourceRuntime implements SourceRuntime {
  public readonly id = 'archive';
  private readonly worldPath?: string;
  private readonly scenarioDir?: string;

  public constructor(options: TestRuntimeOptions = {}) {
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

    const queryDesc = TEST_ARCHIVE_DESCRIPTOR.queries.find(
      (q) => q.kind === input.kind,
    );
    if (!queryDesc) {
      return {
        type: 'error',
        code: 'invalid_query',
        scope: 'query',
        message: `潮声档案馆不支持查询类型：${input.kind}`,
      };
    }

    const validation = validateQueryParams(queryDesc, input.params);
    if (!validation.ok) {
      const detail = Object.values(validation.errors).join('；');
      return {
        type: 'error',
        code: 'invalid_query',
        scope: 'query',
        message: `潮声档案馆查询条件无效：${detail}`,
      };
    }

    const keyword = String(validation.value.keyword).trim().toLowerCase();
    const shelf = String(validation.value.shelf);
    const maxPages = Number(validation.value.max_pages ?? 2);
    const includeDrafts = Boolean(validation.value.include_drafts);
    const world = readDemoWorld(ctx.stateDir, this.worldPath);

    const eligible = ARCHIVE_RECORDS.filter(
      (record) =>
        record.shelf === shelf &&
        record.minStage <= world.stage &&
        (includeDrafts || !record.draft),
    );

    const matched = eligible
      .filter((record) =>
        record.keywords.some((kw) => kw.toLowerCase().includes(keyword)),
      )
      .map((record) => record.entry);

    if (matched.length === 0) {
      throwIfAborted(ctx.signal);
      await ctx.emitPage({
        number: 1,
        scanned: eligible.length,
        items: [],
      });
      return {
        type: 'done',
        coverage: 'end',
        checkpoint: null,
      };
    }

    const pageSize = 2;
    const totalPages = Math.min(
      maxPages,
      Math.max(1, Math.ceil(matched.length / pageSize)),
    );

    for (let i = 0; i < totalPages; i += 1) {
      throwIfAborted(ctx.signal);
      const slice = matched.slice(i * pageSize, (i + 1) * pageSize);
      await ctx.emitPage({
        number: i + 1,
        scanned: slice.length,
        items: slice,
      });
    }

    const coveredAll = totalPages * pageSize >= matched.length;
    return {
      type: 'done',
      coverage: coveredAll ? 'end' : 'window',
      checkpoint: null,
    };
  }
}

export class TestPoolSourceRuntime implements SourceRuntime {
  public readonly id: string;
  private readonly scenarioDir?: string;

  public constructor(id: string, options: TestRuntimeOptions = {}) {
    this.id = id;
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

    const tag =
      typeof input.params.tag === 'string' && input.params.tag.trim().length > 0
        ? input.params.tag.trim()
        : 'default';

    await ctx.emitPage({
      number: 1,
      scanned: 1,
      items: [
        {
          id: `${this.id}:${tag}:1`,
          published: '2026-12-13',
          refs: [
            {
              id: 'main',
              title: `${this.id} 测试条目（${tag}）`,
              metadata: { source: this.id, tag },
            },
          ],
        },
      ],
    });

    return {
      type: 'done',
      coverage: 'end',
      checkpoint: input.checkpoint,
    };
  }
}

export class TestDedicatedSourceRuntime extends BulletinSourceRuntime {
  public constructor(sourceId: string, options: TestRuntimeOptions = {}) {
    super({
      sourceId,
      worldPath: options.worldPath,
      scenarioDir: options.scenarioDir,
    });
  }

  public override async refresh(
    input: RefreshInput,
    ctx: SourceRefreshContext,
  ): Promise<RefreshResult> {
    throwIfAborted(ctx.signal);

    if (hasScenarioScript(ctx.stateDir, this.id, this.scenarioDir)) {
      const selected = selectAndAdvanceScenarioStep(
        ctx.stateDir,
        this.id,
        input,
        this.scenarioDir,
      );
      if (selected) {
        let connection: AccountConnection | null = null;
        if (selected.step.require_auth !== false) {
          if (!input.account_ref) {
            return {
              type: 'error',
              code: 'invalid_query',
              scope: 'query',
              message: `${this.id} 查询必须指定账号引用`,
            };
          }
          const connResult = this.ensureAccountConnection(
            ctx.stateDir,
            input.account_ref,
            ctx,
          );
          if (!connResult.ok) {
            return connResult.error;
          }
          connection = connResult.connection;
          connection.activeRefreshes += 1;
        }

        try {
          const scenarioResult = await runScenarioRefresh(this.id, input, ctx, {
            scenarioDir: this.scenarioDir,
            connectionId: connection?.connectionId ?? null,
            preselectedStep: selected,
          });
          if (scenarioResult !== null) {
            return scenarioResult;
          }
        } finally {
          if (connection) {
            connection.activeRefreshes = Math.max(
              0,
              connection.activeRefreshes - 1,
            );
          }
        }
      }
    }

    if (!input.account_ref) {
      return {
        type: 'error',
        code: 'invalid_query',
        scope: 'query',
        message: `${this.id} 查询必须指定账号引用`,
      };
    }

    const connResult = this.ensureAccountConnection(
      ctx.stateDir,
      input.account_ref,
      ctx,
    );
    if (!connResult.ok) {
      return connResult.error;
    }

    const connection = connResult.connection;
    connection.activeRefreshes += 1;
    try {
      const channel =
        typeof input.params.channel === 'string' &&
        input.params.channel.trim().length > 0
          ? input.params.channel.trim()
          : 'alpha';

      await ctx.emitPage({
        number: 1,
        scanned: 1,
        items: [
          {
            id: `${channel}:1`,
            published: '2026-12-13',
            refs: [
              {
                id: 'main',
                title: `${this.id} · ${channel} 默认测试消息`,
                metadata: {
                  account_ref: input.account_ref,
                  connection_id: connection.connectionId,
                },
              },
            ],
          },
        ],
      });

      return {
        type: 'done',
        coverage: 'checkpoint',
        checkpoint: { after_id: '1' },
      };
    } finally {
      connection.activeRefreshes = Math.max(0, connection.activeRefreshes - 1);
    }
  }
}
