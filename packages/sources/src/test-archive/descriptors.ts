import type { SourceDescriptor } from '@shiome/shared';

export const TEST_ARCHIVE_DESCRIPTOR: SourceDescriptor = {
  id: 'archive',
  name: '潮声档案馆',
  description:
    '测试专用第三虚构来源，覆盖全部四种表单字段类型（text / select / integer / boolean），用于验证不改核心调度、去重与表单渲染即可接入新来源。',
  access: 'public',
  processModel: 'ordinary',
  queries: [
    {
      kind: 'collection',
      label: '馆藏检索',
      description: '按关键词与馆藏书架检索虚构档案条目。',
      fields: [
        {
          key: 'keyword',
          label: '检索词',
          type: 'text',
          required: true,
          placeholder: '例如 潮汐',
          description: '匹配档案标题、作者或摘要关键词',
        },
        {
          key: 'shelf',
          label: '馆藏分类',
          type: 'select',
          required: true,
          defaultValue: 'charts',
          options: [
            { value: 'charts', label: '航海图册' },
            { value: 'logs', label: '观测日志' },
            { value: 'chronicles', label: '潮汐编年' },
          ],
          description: '选择要检索的虚构馆藏分类',
        },
        {
          key: 'max_pages',
          label: '最多扫描页数',
          type: 'integer',
          defaultValue: 2,
          min: 1,
          max: 5,
          description: '每轮检索最多翻阅的页数（1–5）',
        },
        {
          key: 'include_drafts',
          label: '包含未定稿手稿',
          type: 'boolean',
          defaultValue: false,
          description: '是否一并纳入馆藏中的草稿条目',
        },
      ],
    },
  ],
};

function createTestPoolDescriptor(id: string, name: string): SourceDescriptor {
  return {
    id,
    name,
    description: '进程池调度与故障隔离测试专用虚构普通来源。',
    access: 'public',
    processModel: 'ordinary',
    queries: [
      {
        kind: 'feed',
        label: '测试流',
        fields: [
          {
            key: 'tag',
            label: '标识标签',
            type: 'text',
            defaultValue: 'default',
            placeholder: '例如 batch-1',
          },
        ],
      },
    ],
  };
}

export const TEST_SOURCE_A: SourceDescriptor = createTestPoolDescriptor(
  'test-a',
  '测试来源甲',
);
export const TEST_SOURCE_B: SourceDescriptor = createTestPoolDescriptor(
  'test-b',
  '测试来源乙',
);
export const TEST_SOURCE_C: SourceDescriptor = createTestPoolDescriptor(
  'test-c',
  '测试来源丙',
);

export const TEST_DEDICATED_SOURCE: SourceDescriptor = {
  id: 'test-dedicated',
  name: '测试专用账号来源',
  description: '专用常驻进程、账号复用与限流测试专用虚构来源。',
  access: 'account',
  processModel: 'dedicated',
  queries: [
    {
      kind: 'channel',
      label: '测试频道',
      fields: [
        {
          key: 'channel',
          label: '频道编号',
          type: 'text',
          required: true,
          defaultValue: 'alpha',
        },
      ],
    },
  ],
};

export const TEST_ACCOUNT_ORDINARY_SOURCE: SourceDescriptor = {
  id: 'test-auth-ordinary',
  name: '测试普通池账号来源',
  description: '验证普通进程池中授权交互超时释放名额的测试专用来源。',
  access: 'account',
  processModel: 'ordinary',
  queries: [
    {
      kind: 'channel',
      label: '测试频道',
      fields: [
        {
          key: 'channel',
          label: '频道编号',
          type: 'text',
          required: true,
          defaultValue: 'alpha',
        },
      ],
    },
  ],
};

export const TEST_POOL_SOURCES: readonly SourceDescriptor[] = [
  TEST_SOURCE_A,
  TEST_SOURCE_B,
  TEST_SOURCE_C,
] as const;

export const ALL_TEST_SOURCES: readonly SourceDescriptor[] = [
  TEST_ARCHIVE_DESCRIPTOR,
  TEST_SOURCE_A,
  TEST_SOURCE_B,
  TEST_SOURCE_C,
  TEST_DEDICATED_SOURCE,
  TEST_ACCOUNT_ORDINARY_SOURCE,
] as const;
