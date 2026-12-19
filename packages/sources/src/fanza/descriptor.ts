import type { SourceDescriptor } from '@shiome/shared';

export const FANZA_ALLOWED_HOSTS: readonly string[] = [
  'api.video.dmm.co.jp',
  'video.dmm.co.jp',
  'www.dmm.co.jp',
] as const;

const FANZA_FLOOR_OPTIONS = [
  { value: 'av', label: 'AV（ビデオ）' },
  { value: 'amateur', label: '素人（AMATEUR）' },
  { value: 'anime', label: '成人动画（ANIME）' },
];

export const FANZA_SOURCE_DESCRIPTOR: SourceDescriptor = {
  id: 'fanza',
  name: 'FANZA',
  description:
    'FANZA 公开只读发现来源，基于官方只读 GraphQL 接口严格区分真实周期销量榜（ranking）、普通多标签分类目录（catalog，非榜单）与关键词搜索（search）。',
  access: 'public',
  processModel: 'ordinary',
  category: 'av',
  is_fictional: false,
  allowed_hosts: [...FANZA_ALLOWED_HOSTS],
  queries: [
    {
      kind: 'ranking',
      label: '周期销量榜',
      description:
        '读取官方真实周期销量排行（ppvContentRanking），按页扫描窗口，与普通最新/分类目录严格分离。',
      fields: [
        {
          key: 'floor',
          label: '频道分区',
          type: 'select',
          required: true,
          defaultValue: 'av',
          options: FANZA_FLOOR_OPTIONS,
          description: '选择 FANZA 影片分区（AV / 素人 / 动画）',
        },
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
            { value: 'trending', label: '趋势榜' },
          ],
          description: '选择真实官方周期销量榜时间范围',
        },
        {
          key: 'limit_pages',
          label: '最多扫描页数',
          type: 'integer',
          defaultValue: 2,
          min: 1,
          max: 3,
          description: '每轮刷新扫描的榜单页数（1–3，每页 20 条）',
        },
      ],
    },
    {
      kind: 'catalog',
      label: '分类与多标签目录（非榜单）',
      description:
        '读取普通最新或单/多标签 AND 组合分类目录（legacySearchPPV，明确非榜单）。RELEASE_DATE 排序下完整扫描全部窗口页数，绝不按日期早停。',
      fields: [
        {
          key: 'floor',
          label: '频道分区',
          type: 'select',
          required: true,
          defaultValue: 'av',
          options: FANZA_FLOOR_OPTIONS,
          description: '选择 FANZA 影片分区（AV / 素人 / 动画）',
        },
        {
          key: 'genre_ids',
          label: '分类 ID（可选，逗号分隔）',
          type: 'text',
          required: false,
          placeholder: '例如 4025 或 4025,6575',
          description:
            '输入 1 至 5 个纯数字分类 ID，多个 ID 按 AND 组合筛选（留空则读取分区目录）',
        },
        {
          key: 'sort',
          label: '排序方式',
          type: 'select',
          required: true,
          defaultValue: 'RELEASE_DATE',
          options: [
            { value: 'RELEASE_DATE', label: '发行日期（RELEASE_DATE）' },
            { value: 'DATE', label: '配信开始日期（DATE）' },
            { value: 'POPULAR', label: '人气/销量热度（POPULAR）' },
          ],
          description: '普通目录排序方式；RELEASE_DATE 跨页可能乱序，始终扫满窗口',
        },
        {
          key: 'limit_pages',
          label: '最多扫描页数',
          type: 'integer',
          defaultValue: 2,
          min: 1,
          max: 5,
          description: '每轮完整扫描的目录页数窗口（1–5，每页 24 条）',
        },
      ],
    },
    {
      kind: 'search',
      label: '关键词搜索',
      description: '通过官方公开只读检索接口按关键词查找目录条目。',
      fields: [
        {
          key: 'keyword',
          label: '搜索关键词',
          type: 'text',
          required: true,
          placeholder: '输入作品标题、演员或番号关键词',
          description: '用于检索 FANZA 作品目录的关键词',
        },
        {
          key: 'floor',
          label: '频道分区',
          type: 'select',
          required: true,
          defaultValue: 'av',
          options: FANZA_FLOOR_OPTIONS,
          description: '选择要检索的 FANZA 分区',
        },
        {
          key: 'limit_pages',
          label: '最多扫描页数',
          type: 'integer',
          defaultValue: 2,
          min: 1,
          max: 3,
          description: '每轮最多读取的搜索结果页数（1–3，每页 24 条）',
        },
      ],
    },
  ],
};
