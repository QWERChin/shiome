import type { SourceDescriptor } from '@shiome/shared';

export const MGSTAGE_ALLOWED_HOSTS: readonly string[] = [
  'www.mgstage.com',
  'sp.mgstage.com',
] as const;

const MGSTAGE_CATEGORY_OPTIONS = [
  { value: 'all', label: '全站综合' },
  { value: 'shirouto', label: '素人（シロウト）' },
  { value: 'haishin', label: '配信专属' },
  { value: 'rental', label: 'レンタル' },
];

export const MGSTAGE_SOURCE_DESCRIPTOR: SourceDescriptor = {
  id: 'mgstage',
  name: 'MGStage',
  description:
    'MGStage 公开只读发现来源，严格区分官方 HTML 销量榜（www.mgstage.com）与普通最新/分类/搜索 JSON 目录（sp.mgstage.com），遇年龄门或地区 403 诚实回报、绝不绕过。',
  access: 'public',
  processModel: 'ordinary',
  category: 'av',
  is_fictional: false,
  allowed_hosts: [...MGSTAGE_ALLOWED_HOSTS],
  queries: [
    {
      kind: 'ranking',
      label: '官方销量榜（HTML）',
      description:
        '读取 www.mgstage.com 真实官方周期销量榜（HTML），与普通 JSON 目录严格分离。',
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
          ],
          description: '选择 MGStage 官方销量榜周期',
        },
        {
          key: 'category',
          label: '频道分类',
          type: 'select',
          required: true,
          defaultValue: 'all',
          options: MGSTAGE_CATEGORY_OPTIONS,
          description: '选择销量榜对应的 MGStage 频道',
        },
        {
          key: 'limit_pages',
          label: '最多扫描页数',
          type: 'integer',
          defaultValue: 2,
          min: 1,
          max: 3,
          description: '每轮刷新最多读取的榜单页数（1–3）',
        },
      ],
    },
    {
      kind: 'catalog',
      label: '最新与分类目录（JSON，非榜单）',
      description:
        '读取 sp.mgstage.com 公开只读 JSON 普通最新/分类目录（明确非销量榜）。',
      fields: [
        {
          key: 'category',
          label: '频道分类',
          type: 'select',
          required: true,
          defaultValue: 'all',
          options: MGSTAGE_CATEGORY_OPTIONS,
          description: '选择要浏览的 MGStage 目录频道',
        },
        {
          key: 'sort',
          label: '排序方式',
          type: 'select',
          required: true,
          defaultValue: 'new',
          options: [
            { value: 'new', label: '最新上架（new）' },
            { value: 'popular', label: '人气排序（popular）' },
          ],
          description: '选择普通目录的排序方式',
        },
        {
          key: 'limit_pages',
          label: '最多扫描页数',
          type: 'integer',
          defaultValue: 2,
          min: 1,
          max: 5,
          description: '每轮刷新最多扫描的目录页数（1–5）',
        },
      ],
    },
    {
      kind: 'search',
      label: '关键词搜索',
      description: '通过 sp.mgstage.com 公开只读 JSON 接口按关键词或番号搜索作品。',
      fields: [
        {
          key: 'keyword',
          label: '搜索关键词',
          type: 'text',
          required: true,
          placeholder: '输入番号前缀或关键词，例如 300MIUM',
          description: '用于检索 MGStage 作品目录的关键词',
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
