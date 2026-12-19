import type { SourceDescriptor } from '@shiome/shared';

export const MANGADEX_SOURCE_ID = 'mangadex';

/**
 * Strict allowlist for outbound API HTTP requests (read-only GET only).
 */
export const MANGADEX_API_HOSTS: readonly string[] = [
  'api.mangadex.org',
] as const;

/**
 * Source-level allowlist covering both the read-only API host and click-only
 * `metadata.url` pages (`https://mangadex.org/chapter/<uuid>` / `/title/<uuid>`).
 */
export const MANGADEX_ALLOWED_HOSTS: readonly string[] = [
  'api.mangadex.org',
  'mangadex.org',
] as const;

export const MANGADEX_ALLOWED_LANGUAGES = [
  'zh',
  'zh-hk',
  'ja',
  'en',
] as const;
export type MangaDexLanguage = (typeof MANGADEX_ALLOWED_LANGUAGES)[number];

export const MANGADEX_CONTENT_RATING_MODES = [
  'safe_suggestive',
  'safe',
] as const;
export type MangaDexContentRatingMode =
  (typeof MANGADEX_CONTENT_RATING_MODES)[number];

export const MANGADEX_LIST_ORDERS = [
  'followedCount',
  'rating',
  'latestUploadedChapter',
  'createdAt',
] as const;
export type MangaDexListOrder = (typeof MANGADEX_LIST_ORDERS)[number];

const MANGADEX_CONTENT_RATING_OPTIONS = [
  {
    value: 'safe_suggestive',
    label: '全年龄 + 轻度擦边（safe, suggestive，默认）',
  },
  {
    value: 'safe',
    label: '仅全年龄（safe）',
  },
];

export const MANGADEX_SOURCE_DESCRIPTOR: SourceDescriptor = {
  id: MANGADEX_SOURCE_ID,
  name: 'MangaDex',
  description:
    'MangaDex 一般向漫画公开只读发现来源，基于官方只读 API v5 提供连载新话更新（单话独立条目避免吞更）与新漫/排序/关键词检索，默认严格隔离 18x 内容分级，不下载漫画图片。',
  access: 'public',
  processModel: 'ordinary',
  category: 'manga',
  is_fictional: false,
  allowed_hosts: [...MANGADEX_ALLOWED_HOSTS],
  queries: [
    {
      kind: 'latest_chapters',
      label: '连载新话更新',
      description:
        '按发布时间倒序读取一般向漫画最新章节（GET /chapter），每一话作为独立条目避免连载吞更，可选按单个 MangaDex 作品 UUID 追更。',
      fields: [
        {
          key: 'translated_languages',
          label: '译文语言',
          type: 'select',
          required: true,
          defaultValue: 'zh,zh-hk',
          options: [
            { value: 'zh,zh-hk', label: '中文（简体 + 繁体：zh,zh-hk）' },
            { value: 'zh', label: '仅简体中文（zh）' },
            { value: 'zh-hk', label: '仅繁体中文（zh-hk）' },
            { value: 'ja', label: '仅日文（ja）' },
            { value: 'en', label: '仅英文（en）' },
            { value: 'zh,zh-hk,en', label: '中文 + 英文（zh,zh-hk,en）' },
            { value: 'zh,zh-hk,ja', label: '中文 + 日文（zh,zh-hk,ja）' },
            {
              value: 'zh,zh-hk,ja,en',
              label: '中 / 日 / 英全部（zh,zh-hk,ja,en）',
            },
          ],
          description: '限定拉取的章节译文语言白名单（默认简体与繁体中文）',
        },
        {
          key: 'content_rating',
          label: '内容分级',
          type: 'select',
          required: true,
          defaultValue: 'safe_suggestive',
          options: MANGADEX_CONTENT_RATING_OPTIONS,
          description: '一般向内容分级筛选，严格排除 erotica 与 pornographic',
        },
        {
          key: 'manga_id',
          label: '指定作品 UUID（可选）',
          type: 'text',
          required: false,
          placeholder: '例如 a1c7c817-4e59-43b7-9365-09675a149a6f',
          description:
            '仅填写标准 36 位 MangaDex 作品 UUID 用于追单部连载；留空则扫描所选语言的最新更新',
        },
        {
          key: 'limit_pages',
          label: '最多扫描页数',
          type: 'integer',
          defaultValue: 2,
          min: 1,
          max: 5,
          description: '每轮扫描的章节页数窗口（1–5，每页 50 条）',
        },
      ],
    },
    {
      kind: 'manga_list',
      label: '新漫 / 排行 / 检索',
      description:
        '按关注数、评分、最近更新或最新收录发现一般向漫画系列（GET /manga），支持可选关键词与译文语言过滤，绝不伪造榜单名次。',
      fields: [
        {
          key: 'order',
          label: '排序方式',
          type: 'select',
          required: true,
          defaultValue: 'followedCount',
          options: [
            { value: 'followedCount', label: '关注榜（followedCount）' },
            { value: 'rating', label: '评分榜（rating）' },
            {
              value: 'latestUploadedChapter',
              label: '最近更新（latestUploadedChapter）',
            },
            { value: 'createdAt', label: '最新收录（createdAt）' },
          ],
          description: '选择 MangaDex 公开目录排序维度',
        },
        {
          key: 'keyword',
          label: '搜索关键词（可选）',
          type: 'text',
          required: false,
          placeholder: '输入作品标题关键词（留空则按排序浏览）',
          description: '按标题关键词过滤一般向漫画目录',
        },
        {
          key: 'content_rating',
          label: '内容分级',
          type: 'select',
          required: true,
          defaultValue: 'safe_suggestive',
          options: MANGADEX_CONTENT_RATING_OPTIONS,
          description: '一般向内容分级筛选，严格排除 erotica 与 pornographic',
        },
        {
          key: 'available_language',
          label: '可用译文语言',
          type: 'select',
          required: true,
          defaultValue: 'any',
          options: [
            { value: 'any', label: '不限语言（any）' },
            { value: 'zh', label: '含简体中文（zh）' },
            { value: 'zh-hk', label: '含繁体中文（zh-hk）' },
            { value: 'ja', label: '含日文（ja）' },
            { value: 'en', label: '含英文（en）' },
          ],
          description: '可选限定作品存在指定语言的已译章节',
        },
        {
          key: 'limit_pages',
          label: '最多扫描页数',
          type: 'integer',
          defaultValue: 2,
          min: 1,
          max: 5,
          description: '每轮扫描的作品目录页数窗口（1–5，每页 30 条）',
        },
      ],
    },
  ],
};
