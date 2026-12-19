import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { DemoWorldStateResponse, EntryItem } from '@shiome/shared';
import { DEMO_STAGES } from './stages.js';
import { writeFileAtomicSync } from './utils.js';

export { DEMO_STAGES };

const WorldFilePayloadSchema = z.object({
  stage: z.number().int().min(1).max(5),
  updated_at: z.number().int().nonnegative(),
});

export type DemoStageNumber = 1 | 2 | 3 | 4 | 5;

export function getWorldFilePath(stateDir: string, override?: string): string {
  if (override && override.trim().length > 0) {
    return path.resolve(override.trim());
  }
  return path.join(stateDir, 'fictional-world.json');
}

export function readDemoWorld(
  stateDir: string,
  override?: string,
): DemoWorldStateResponse {
  const filePath = getWorldFilePath(stateDir, override);
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = WorldFilePayloadSchema.safeParse(JSON.parse(raw));
    if (parsed.success) {
      return {
        stage: parsed.data.stage,
        updated_at: parsed.data.updated_at,
        stages: [...DEMO_STAGES],
      };
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      // Fall back cleanly to stage 1 if file is corrupt/unreadable during pure read.
    }
  }

  return {
    stage: 1,
    updated_at: 0,
    stages: [...DEMO_STAGES],
  };
}

export function writeDemoWorldStage(
  stateDir: string,
  stage: number,
  override?: string,
): DemoWorldStateResponse {
  if (!Number.isInteger(stage) || stage < 1 || stage > 5) {
    throw new RangeError(`演练阶段必须为 1 到 5 的整数，收到：${String(stage)}`);
  }

  const filePath = getWorldFilePath(stateDir, override);
  const updatedAt = Date.now();
  const payload = {
    stage,
    updated_at: updatedAt,
  };
  writeFileAtomicSync(filePath, `${JSON.stringify(payload, null, 2)}\n`);

  return {
    stage,
    updated_at: updatedAt,
    stages: [...DEMO_STAGES],
  };
}

// ============================================================================
// Purely Fictional Offline Datasets for `catalog` and `bulletin` (Stages 1-5)
// ============================================================================

export interface CatalogRankingDataset {
  pages: EntryItem[][];
}

export interface CatalogTopicRecord {
  entry: EntryItem;
  archived: boolean;
  keywords: string[];
}

export interface BulletinMessageRecord {
  numericId: number;
  textOnly: boolean;
  entry: EntryItem;
}

export interface BulletinChannelDataset {
  /** Pages ordered as fetched (page 1 first, page 2 next, ...). */
  pages: BulletinMessageRecord[][];
  /** Stage 3 deterministic simulation: commit page 1, then fail page 2 with auth_required. */
  failPage2WithAuth?: boolean;
  /** Stage 4 deterministic simulation: always continue to page 2 even though page 1 overlaps older IDs. */
  forceContinuePastPage1?: boolean;
}

// Shared fictional catalog entries
const CATALOG_W1: EntryItem = {
  id: 'catalog:weekly:0001',
  published: '2026-12-08',
  refs: [
    {
      id: 'main',
      title: '黑潮航海志',
      metadata: {
        author: '林潮',
        series: '远海见闻',
        volume: '1',
        tags: '海图,航海',
      },
      key: { namespace: 'catalog.gallery', value: '0001' },
    },
  ],
};

const CATALOG_W2: EntryItem = {
  id: 'catalog:weekly:0002',
  published: '2026-12-09',
  refs: [
    {
      id: 'main',
      title: '灯塔守望录',
      metadata: {
        author: '周岚',
        volume: '2',
        tags: '灯塔,观测',
      },
      key: { namespace: 'catalog.gallery', value: '0002' },
    },
  ],
};

const CATALOG_W3: EntryItem = {
  id: 'catalog:weekly:0003',
  published: '2026-12-10',
  refs: [
    {
      id: 'main',
      title: '白浪观测簿',
      metadata: {
        author: '沈汐',
        volume: '1',
        tags: '海图,观测',
      },
      key: { namespace: 'catalog.gallery', value: '0003' },
    },
  ],
};

const CATALOG_W7: EntryItem = {
  id: 'catalog:weekly:0007',
  published: '2026-12-11',
  refs: [
    {
      id: 'main',
      title: '潮汐图谱',
      metadata: {
        author: '海野晴',
        volume: '1',
        tags: '海图,潮汐',
      },
      key: { namespace: 'catalog.gallery', value: '0007' },
    },
  ],
};

const CATALOG_W8: EntryItem = {
  id: 'catalog:weekly:0008',
  published: '2026-12-13',
  refs: [
    {
      id: 'main',
      title: '远港星图',
      metadata: {
        author: '海野晴',
        volume: '2',
        tags: '海图,星图',
      },
      key: { namespace: 'catalog.gallery', value: '0008' },
    },
  ],
};

const CATALOG_W10: EntryItem = {
  id: 'catalog:weekly:0010',
  published: '2026-12-13',
  refs: [
    {
      id: 'main',
      title: '静海测绘手稿',
      metadata: {
        author: '苏岚',
        edition: '定稿',
        tags: '海图,测绘',
      },
      key: { namespace: 'catalog.gallery', value: '0010' },
    },
  ],
};

const CATALOG_UNKEYED_CANDIDATE: EntryItem = {
  id: 'catalog:weekly:unkeyed-99',
  published: '2026-12-13',
  refs: [
    {
      id: 'main',
      title: '黑潮航海志',
      metadata: {
        author: '未知整理者',
        volume: '番外篇',
        note: '同名但缺少画廊标识，需人工核对',
      },
    },
  ],
};

// Monthly & Newcomer fictional entries
const CATALOG_MONTHLY_1: EntryItem = {
  id: 'catalog:monthly:0101',
  published: '2026-11-28',
  refs: [
    {
      id: 'main',
      title: '深湾风信录',
      metadata: { author: '秦礁', volume: '4', tags: '气象,航海' },
      key: { namespace: 'catalog.gallery', value: '0101' },
    },
  ],
};

const CATALOG_MONTHLY_2: EntryItem = {
  id: 'catalog:monthly:0102',
  published: '2026-11-30',
  refs: [
    {
      id: 'main',
      title: '岛链浮标志',
      metadata: { author: '周岚', volume: '1', tags: '灯塔,海图' },
      key: { namespace: 'catalog.gallery', value: '0102' },
    },
  ],
};

const CATALOG_MONTHLY_3: EntryItem = {
  id: 'catalog:monthly:0103',
  published: '2026-12-11',
  refs: [
    {
      id: 'main',
      title: '季风回廊札记',
      metadata: { author: '沈汐', volume: '2', tags: '气象,观测' },
      key: { namespace: 'catalog.gallery', value: '0103' },
    },
  ],
};

const CATALOG_NEWCOMER_1: EntryItem = {
  id: 'catalog:newcomer:0201',
  published: '2026-12-09',
  refs: [
    {
      id: 'main',
      title: '浅滩潮音集',
      metadata: { author: '白屿', volume: '1', tags: '潮汐,新锐' },
      key: { namespace: 'catalog.gallery', value: '0201' },
    },
  ],
};

const CATALOG_NEWCOMER_2: EntryItem = {
  id: 'catalog:newcomer:0202',
  published: '2026-12-12',
  refs: [
    {
      id: 'main',
      title: '海雾灯影录',
      metadata: { author: '顾屿', volume: '1', tags: '灯塔,新锐' },
      key: { namespace: 'catalog.gallery', value: '0202' },
    },
  ],
};

const CATALOG_ARCHIVED_1: EntryItem = {
  id: 'catalog:archive:0901',
  published: '2025-10-15',
  refs: [
    {
      id: 'main',
      title: '旧港海图残卷',
      metadata: {
        author: '林潮',
        edition: '归档版',
        tags: '海图,归档',
      },
      key: { namespace: 'catalog.gallery', value: '0901' },
    },
  ],
};

const CATALOG_ARCHIVED_2: EntryItem = {
  id: 'catalog:archive:0902',
  published: '2025-11-02',
  refs: [
    {
      id: 'main',
      title: '冬潮灯塔年表',
      metadata: {
        author: '周岚',
        edition: '归档版',
        tags: '灯塔,归档',
      },
      key: { namespace: 'catalog.gallery', value: '0902' },
    },
  ],
};

export function getCatalogRankingDataset(
  board: string,
  stage: number,
): CatalogRankingDataset {
  if (board === 'monthly') {
    if (stage <= 1) {
      return { pages: [[CATALOG_MONTHLY_1], [CATALOG_MONTHLY_2]] };
    }
    if (stage === 2) {
      return {
        pages: [[CATALOG_W7, CATALOG_MONTHLY_1], [CATALOG_MONTHLY_2]],
      };
    }
    if (stage === 3) {
      return {
        pages: [[CATALOG_MONTHLY_3, CATALOG_MONTHLY_1], [CATALOG_MONTHLY_2]],
      };
    }
    return {
      pages: [
        [CATALOG_W8, CATALOG_MONTHLY_3],
        [CATALOG_MONTHLY_1, CATALOG_MONTHLY_2],
      ],
    };
  }

  if (board === 'newcomer') {
    if (stage <= 1) {
      return { pages: [[CATALOG_NEWCOMER_1]] };
    }
    if (stage <= 3) {
      return { pages: [[CATALOG_NEWCOMER_2, CATALOG_NEWCOMER_1]] };
    }
    return {
      pages: [[CATALOG_W8, CATALOG_NEWCOMER_2], [CATALOG_NEWCOMER_1]],
    };
  }

  // Default: 'weekly' (primary demo story board across stages 1..5)
  switch (stage) {
    case 1:
      return {
        pages: [
          [CATALOG_W1, CATALOG_W2],
          [CATALOG_W3],
        ],
      };
    case 2:
      return {
        pages: [
          [CATALOG_W7, CATALOG_W1],
          [CATALOG_W2, CATALOG_W3],
        ],
      };
    case 3:
      // Valid empty result page to contrast against bulletin's mid-pagination auth failure!
      return {
        pages: [[]],
      };
    case 4:
      return {
        pages: [
          [CATALOG_W8, CATALOG_W7],
          [CATALOG_W1, CATALOG_W2],
        ],
      };
    case 5:
    default:
      return {
        pages: [
          [CATALOG_W10, CATALOG_UNKEYED_CANDIDATE],
          [CATALOG_W8, CATALOG_W7, CATALOG_W1],
        ],
      };
  }
}

export function getCatalogTopicPool(stage: number): CatalogTopicRecord[] {
  const records: CatalogTopicRecord[] = [
    {
      entry: CATALOG_W1,
      archived: false,
      keywords: ['黑潮航海志', '林潮', '远海见闻', '海图', '航海'],
    },
    {
      entry: CATALOG_W2,
      archived: false,
      keywords: ['灯塔守望录', '周岚', '灯塔', '观测'],
    },
    {
      entry: CATALOG_W3,
      archived: false,
      keywords: ['白浪观测簿', '沈汐', '海图', '观测'],
    },
    {
      entry: CATALOG_MONTHLY_1,
      archived: false,
      keywords: ['深湾风信录', '秦礁', '气象', '航海'],
    },
    {
      entry: CATALOG_NEWCOMER_1,
      archived: false,
      keywords: ['浅滩潮音集', '白屿', '潮汐', '新锐'],
    },
    {
      entry: CATALOG_ARCHIVED_1,
      archived: true,
      keywords: ['旧港海图残卷', '林潮', '海图', '归档'],
    },
    {
      entry: CATALOG_ARCHIVED_2,
      archived: true,
      keywords: ['冬潮灯塔年表', '周岚', '灯塔', '归档'],
    },
  ];

  if (stage >= 2) {
    records.unshift({
      entry: CATALOG_W7,
      archived: false,
      keywords: ['潮汐图谱', '海野晴', '海图', '潮汐'],
    });
  }
  if (stage >= 4) {
    records.unshift({
      entry: CATALOG_W8,
      archived: false,
      keywords: ['远港星图', '海野晴', '海图', '星图'],
    });
  }
  if (stage >= 5) {
    records.unshift({
      entry: CATALOG_W10,
      archived: false,
      keywords: ['静海测绘手稿', '苏岚', '海图', '测绘'],
    });
  }

  return records;
}

// Bulletin fictional messages for primary channel 'harbor-watch'
const MSG_38: BulletinMessageRecord = {
  numericId: 38,
  textOnly: false,
  entry: {
    id: 'harbor-watch:38',
    published: '2026-12-08',
    refs: [
      {
        id: 'main',
        title: '雾港手记',
        metadata: { author: '许岸', volume: '1' },
        key: { namespace: 'catalog.gallery', value: '0004' },
      },
    ],
  },
};

const MSG_39: BulletinMessageRecord = {
  numericId: 39,
  textOnly: false,
  entry: {
    id: 'harbor-watch:39',
    published: '2026-12-09',
    refs: [
      {
        id: 'main',
        title: '礁石年鉴',
        metadata: { author: '顾屿', volume: '3' },
        key: { namespace: 'catalog.gallery', value: '0005' },
      },
    ],
  },
};

const MSG_40_TEXT_ONLY: BulletinMessageRecord = {
  numericId: 40,
  textOnly: true,
  entry: {
    id: 'harbor-watch:40',
    published: '2026-12-10',
    refs: [
      {
        id: 'main',
        title: '盐风短篇集',
        metadata: {
          author: '陈雾',
          format: '纯文字帖',
          note: '仅含正文与隐藏链接，无媒体附件',
        },
        key: { namespace: 'catalog.gallery', value: '0006' },
      },
    ],
  },
};

const MSG_43_W7: BulletinMessageRecord = {
  numericId: 43,
  textOnly: false,
  entry: {
    id: 'harbor-watch:43',
    published: '2026-12-11',
    refs: [
      {
        id: 'atlas',
        title: '潮汐图谱',
        metadata: { author: '海野晴', volume: '1' },
        key: { namespace: 'catalog.gallery', value: '0007' },
      },
    ],
  },
};

const MSG_44_UNKEYED_TEXT: BulletinMessageRecord = {
  numericId: 44,
  textOnly: true,
  entry: {
    id: 'harbor-watch:44',
    published: '2026-12-12',
    refs: [
      {
        id: 'main',
        title: '静海测绘手稿',
        metadata: {
          author: '苏岚',
          edition: '初稿',
          format: '纯文字帖',
        },
      },
    ],
  },
};

const MSG_44_BACKFILLED_TEXT: BulletinMessageRecord = {
  numericId: 44,
  textOnly: true,
  entry: {
    id: 'harbor-watch:44',
    published: '2026-12-12',
    refs: [
      {
        id: 'main',
        title: '静海测绘手稿',
        metadata: {
          author: '苏岚',
          edition: '校订版',
          format: '纯文字帖',
        },
        key: { namespace: 'catalog.gallery', value: '0010' },
      },
    ],
  },
};

const MSG_45_PARTIAL: BulletinMessageRecord = {
  numericId: 45,
  textOnly: false,
  entry: {
    id: 'harbor-watch:45',
    published: '2026-12-12',
    refs: [
      {
        id: 'main',
        title: '暗流速写',
        metadata: { author: '林潮', volume: '1' },
      },
    ],
  },
};

const MSG_46_W8: BulletinMessageRecord = {
  numericId: 46,
  textOnly: false,
  entry: {
    id: 'harbor-watch:46',
    published: '2026-12-13',
    refs: [
      {
        id: 'main',
        title: '远港星图',
        metadata: { author: '海野晴', volume: '2', tags: '海图,星图' },
        key: { namespace: 'catalog.gallery', value: '0008' },
      },
    ],
  },
};

// Secondary built-in channel 'reef-notes' with multi-work collection messages
function getReefNotesDataset(stage: number): BulletinChannelDataset {
  const baseMsg11: BulletinMessageRecord = {
    numericId: 11,
    textOnly: false,
    entry: {
      id: 'reef-notes:11',
      published: '2026-12-09',
      refs: [
        {
          id: 'main',
          title: '礁湾夜航表',
          metadata: { author: '许岸', volume: '1' },
          key: { namespace: 'catalog.gallery', value: '0301' },
        },
      ],
    },
  };

  if (stage <= 1) {
    return { pages: [[baseMsg11]] };
  }

  const multiWorkMsg12: BulletinMessageRecord = {
    numericId: 12,
    textOnly: false,
    entry: {
      id: 'reef-notes:12',
      published: '2026-12-11',
      refs: [
        {
          id: 'atlas',
          title: '潮汐图谱',
          metadata: { author: '海野晴', volume: '1' },
          key: { namespace: 'catalog.gallery', value: '0007' },
        },
        {
          id: 'notes',
          title: '岛屿笔记',
          metadata: { author: '林汐', volume: '1' },
          key: { namespace: 'catalog.gallery', value: '0009' },
        },
      ],
    },
  };

  if (stage < 4) {
    return { pages: [[multiWorkMsg12], [baseMsg11]] };
  }

  const msg13: BulletinMessageRecord = {
    numericId: 13,
    textOnly: true,
    entry: {
      id: 'reef-notes:13',
      published: '2026-12-13',
      refs: [
        {
          id: 'main',
          title: '远港星图',
          metadata: { author: '海野晴', volume: '2', format: '纯文字帖' },
          key: { namespace: 'catalog.gallery', value: '0008' },
        },
      ],
    },
  };

  return { pages: [[msg13, multiWorkMsg12], [baseMsg11]] };
}

export function getBulletinChannelDataset(
  channel: string,
  stage: number,
): BulletinChannelDataset {
  if (channel === 'harbor-watch') {
    switch (stage) {
      case 1:
        return {
          pages: [
            [MSG_40_TEXT_ONLY, MSG_39],
            [MSG_38],
          ],
        };
      case 2:
        return {
          pages: [
            [MSG_44_UNKEYED_TEXT, MSG_43_W7],
            [MSG_40_TEXT_ONLY, MSG_39],
            [MSG_38],
          ],
        };
      case 3:
        return {
          pages: [[MSG_45_PARTIAL]],
          failPage2WithAuth: true,
        };
      case 4:
        // Page 1 overlaps older already-seen items (45 & 43/W7);
        // Page 2 delivers out-of-order NEWER item 46 (W8) plus 44!
        return {
          pages: [
            [MSG_45_PARTIAL, MSG_43_W7],
            [MSG_46_W8, MSG_44_UNKEYED_TEXT],
            [MSG_40_TEXT_ONLY, MSG_39, MSG_38],
          ],
          forceContinuePastPage1: true,
        };
      case 5:
      default:
        // Recent page re-reads 46 and edited 44 (backfilling catalog.gallery:0010 on local_id 'main').
        return {
          pages: [
            [MSG_46_W8, MSG_44_BACKFILLED_TEXT],
            [MSG_45_PARTIAL, MSG_43_W7],
            [MSG_40_TEXT_ONLY, MSG_39, MSG_38],
          ],
        };
    }
  }

  if (channel === 'reef-notes') {
    return getReefNotesDataset(stage);
  }

  // Deterministic fictional fallback for any user-specified channel name
  const msg101: BulletinMessageRecord = {
    numericId: 101,
    textOnly: false,
    entry: {
      id: `${channel}:101`,
      published: '2026-12-10',
      refs: [
        {
          id: 'main',
          title: `${channel} 航路简报 · 第 1 期`,
          metadata: { author: '潮目值班室', channel },
        },
      ],
    },
  };

  if (stage <= 1) {
    return { pages: [[msg101]] };
  }

  const msg102: BulletinMessageRecord = {
    numericId: 102,
    textOnly: true,
    entry: {
      id: `${channel}:102`,
      published: '2026-12-12',
      refs: [
        {
          id: 'main',
          title: `${channel} 潮汛速记 · 第 ${stage} 阶段`,
          metadata: { author: '潮目值班室', channel, format: '纯文字帖' },
        },
      ],
    },
  };

  return { pages: [[msg102], [msg101]] };
}
