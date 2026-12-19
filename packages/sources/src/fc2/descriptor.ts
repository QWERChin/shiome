import type { SourceDescriptor } from '@shiome/shared';

export const FC2_ALLOWED_HOSTS: readonly string[] = [
  'adult.contents.fc2.com',
] as const;

export const FC2_SOURCE_DESCRIPTOR: SourceDescriptor = {
  id: 'fc2',
  name: 'FC2 PPV',
  description:
    'FC2 コンテンツマーケット公开只读发现来源，提供真实 PPV 销量榜（ranking）与 PPV 关键词搜索（search）；不将销量榜或搜索冒充为最新目录，遇年龄门或登录跳转诚实报错、绝不绕过。',
  access: 'public',
  processModel: 'ordinary',
  category: 'av',
  is_fictional: false,
  allowed_hosts: [...FC2_ALLOWED_HOSTS],
  queries: [
    {
      kind: 'ranking',
      label: 'PPV 销量榜',
      description: '读取 FC2 官方真实 PPV 销量排行页面（按周期分榜，不冒充普通最新目录）。',
      fields: [
        {
          key: 'term',
          label: '榜单周期',
          type: 'select',
          required: true,
          defaultValue: 'daily',
          options: [
            { value: 'daily', label: '日榜' },
            { value: 'weekly', label: '周榜' },
            { value: 'monthly', label: '月榜' },
            { value: 'yearly', label: '年榜' },
            { value: 'realtime', label: '实时榜' },
          ],
          description: '选择 FC2 PPV 官方销量榜周期',
        },
        {
          key: 'limit_pages',
          label: '最多扫描页数',
          type: 'integer',
          defaultValue: 2,
          min: 1,
          max: 3,
          description: '每轮刷新最多读取的榜单页数（1–3，每页约 20 条）',
        },
      ],
    },
    {
      kind: 'search',
      label: 'PPV 关键词搜索',
      description: '在 FC2 コンテンツマーケット按关键词检索 PPV 商品（非全站最新目录）。',
      fields: [
        {
          key: 'keyword',
          label: '搜索关键词',
          type: 'text',
          required: true,
          placeholder: '输入作品标题、卖家或关键词',
          description: '用于检索 FC2 PPV 商品的关键词',
        },
        {
          key: 'sort',
          label: '排序方式',
          type: 'select',
          required: true,
          defaultValue: 'date',
          options: [
            { value: 'date', label: '最新排序' },
            { value: 'popular', label: '销量/人气排序' },
          ],
          description: '选择搜索结果的排序方式',
        },
        {
          key: 'limit_pages',
          label: '最多扫描页数',
          type: 'integer',
          defaultValue: 2,
          min: 1,
          max: 3,
          description: '每轮最多读取的搜索结果页数（1–3）',
        },
      ],
    },
  ],
};
