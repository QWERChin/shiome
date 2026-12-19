import type { SourceDescriptor } from '@shiome/shared';

export const BANGUMI_ALLOWED_HOSTS: readonly string[] = [
  'api.bgm.tv',
  'bgm.tv',
] as const;

export const BANGUMI_SOURCE_DESCRIPTOR: SourceDescriptor = {
  id: 'bangumi',
  name: 'Bangumi 漫画书目',
  description:
    'Bangumi（bgm.tv）匿名公开只读 API v0 来源，聚焦一般向漫画书目（type=1、默认排除 NSFW），支持漫画排行/最新发售目录、中文关键词与标签检索以及单部漫画单行本追踪，不下载内容、不绕过限流。',
  access: 'public',
  processModel: 'ordinary',
  category: 'manga',
  is_fictional: false,
  allowed_hosts: [...BANGUMI_ALLOWED_HOSTS],
  queries: [
    {
      kind: 'catalog',
      label: '漫画书目与排行',
      description:
        '通过 Bangumi API v0 浏览一般向漫画条目（type=1, cat=1001），按评分排行、发售日期或热度读取有限窗口；仅提取真实正整数 rank，绝不伪造名次。',
      fields: [
        {
          key: 'sort',
          label: '排序方式',
          type: 'select',
          required: true,
          defaultValue: 'rank',
          options: [
            { value: 'rank', label: '评分排行（rank）' },
            { value: 'date', label: '最新发售（date）' },
            { value: 'heat', label: '收藏热度（heat）' },
          ],
          description: '选择 Bangumi 漫画书目排序方式',
        },
        {
          key: 'limit_pages',
          label: '最多扫描页数',
          type: 'integer',
          defaultValue: 1,
          min: 1,
          max: 3,
          description: '每轮刷新扫描页数（1–3，每页 30 条）',
        },
      ],
    },
    {
      kind: 'search',
      label: '中文关键词与标签检索',
      description:
        '通过 POST /v0/search/subjects 检索书籍类一般向漫画条目（严格固定 nsfw: false），关键词与标签至少填写一项。',
      fields: [
        {
          key: 'keyword',
          label: '搜索关键词',
          type: 'text',
          required: false,
          placeholder: '例如 葬送的芙莉莲 或 异世界',
          description: '可选；按中文或原名关键词检索，与标签至少填写一项',
        },
        {
          key: 'tag',
          label: '标签筛选（可选，逗号分隔）',
          type: 'text',
          required: false,
          placeholder: '例如 漫画 或 漫画,日常（最多 5 个）',
          description: '可选；支持单个或逗号分隔的多个标签，与关键词至少填写一项',
        },
        {
          key: 'sort',
          label: '排序方式',
          type: 'select',
          required: true,
          defaultValue: 'heat',
          options: [
            { value: 'heat', label: '收藏热度（heat）' },
            { value: 'match', label: '相关度（match）' },
            { value: 'rank', label: '排名（rank）' },
            { value: 'score', label: '评分（score）' },
          ],
          description: '搜索结果排序方式',
        },
        {
          key: 'limit_pages',
          label: '最多扫描页数',
          type: 'integer',
          defaultValue: 1,
          min: 1,
          max: 3,
          description: '每轮刷新扫描页数（1–3，每页 20 条）',
        },
      ],
    },
    {
      kind: 'volumes',
      label: '单部漫画单行本追踪',
      description:
        '单次只读请求 GET /v0/subjects/<subject_id>/subjects，筛选关联关系为「单行本」的卷目，每本单行本作为独立发现条目，绝不做 N+1 逐本请求。',
      fields: [
        {
          key: 'subject_id',
          label: '主条目 ID（纯数字）',
          type: 'text',
          required: true,
          placeholder: '例如 308961',
          description: 'Bangumi 漫画主条目的纯数字 ID（严禁填写 URL 或路径）',
        },
      ],
    },
  ],
};
