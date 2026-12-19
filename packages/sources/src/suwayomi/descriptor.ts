import type { SourceDescriptor } from '@shiome/shared';

export const SUWAYOMI_SOURCE_ID = 'suwayomi' as const;

export const SUWAYOMI_ORDER_BY_OPTIONS = [
  { value: 'FETCHED_AT', label: '按书架入库时间（FETCHED_AT，默认）' },
  { value: 'UPLOAD_DATE', label: '按原站发布时间（UPLOAD_DATE）' },
] as const;

export const SUWAYOMI_SOURCE_DESCRIPTOR: SourceDescriptor = {
  id: SUWAYOMI_SOURCE_ID,
  name: 'Suwayomi 书架桥接',
  description:
    '只读桥接用户独立自托管的 Suwayomi-Server（/api/graphql），将书架新更章节汇总进统一收件箱；地址由实例级环境变量 SHIOME_SUWAYOMI_URL 注入，不开放任意 URL、不触发下载、不修改 Suwayomi 已读状态。',
  access: 'public',
  processModel: 'ordinary',
  category: 'manga',
  is_fictional: false,
  // Dynamically enriched at runtime when SHIOME_SUWAYOMI_WEB_URL is configured by the operator.
  allowed_hosts: [],
  queries: [
    {
      kind: 'library_updates',
      label: '书架最新章节',
      description:
        '只读拉取 Suwayomi 书架（inLibrary=true）最新章节列表，每话作为独立作品条目，可选按分类 ID 或关键词筛选。',
      fields: [
        {
          key: 'order_by',
          label: '排序方式',
          type: 'select',
          required: true,
          defaultValue: 'FETCHED_AT',
          options: [...SUWAYOMI_ORDER_BY_OPTIONS],
          description: '选择 Suwayomi 章节列表的排序字段',
        },
        {
          key: 'category_id',
          label: '书架分类 ID（可选）',
          type: 'text',
          required: false,
          placeholder: '例如 0（留空表示全部书架分类）',
          description: '可选；仅保留归属该 Suwayomi 分类非负整数 ID 的漫画章节',
        },
        {
          key: 'keyword',
          label: '本地关键词筛选（可选）',
          type: 'text',
          required: false,
          placeholder: '按漫画标题、话名、汉化组或来源名筛选',
          description: '可选；在本地做不区分大小写筛选',
        },
        {
          key: 'limit_pages',
          label: '最多扫描页数',
          type: 'integer',
          defaultValue: 1,
          min: 1,
          max: 5,
          description: '每轮刷新最多翻阅的页数（1–5，每页 50 条）',
        },
      ],
    },
    {
      kind: 'manga_chapters',
      label: '单部书架漫画追更',
      description:
        '按 Suwayomi 内部漫画数字 ID 只读追踪指定作品的最新章节（不触发上游强制刷新或下载）。',
      fields: [
        {
          key: 'manga_id',
          label: 'Suwayomi 漫画 ID',
          type: 'text',
          required: true,
          placeholder: '例如 12（纯正整数）',
          description: 'Suwayomi 中对应漫画的纯数字 ID（严禁填写 URL）',
        },
        {
          key: 'limit_pages',
          label: '最多扫描页数',
          type: 'integer',
          defaultValue: 1,
          min: 1,
          max: 5,
          description: '每轮刷新最多翻阅的页数（1–5，每页 50 条）',
        },
      ],
    },
  ],
};
