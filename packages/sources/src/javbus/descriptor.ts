import type { SourceDescriptor } from '@shiome/shared';

export const JAVBUS_SOURCE_ID = 'javbus' as const;
export const JAVBUS_DEFAULT_BASE_URL = 'https://www.javbus.com' as const;
export const JAVBUS_ALLOWED_HOSTS = ['www.javbus.com'] as const;

export const JAVBUS_SOURCE_DESCRIPTOR: SourceDescriptor = {
  id: JAVBUS_SOURCE_ID,
  name: 'JavBus',
  description:
    'AV 新作目录、关键词搜索与分类/女优/系列/制作商/发行商/导演实体只读发现来源（无榜单；遇年龄或地区驾考验证诚实返回受限，不自动绕过）。',
  access: 'public',
  processModel: 'ordinary',
  category: 'av',
  is_fictional: false,
  allowed_hosts: [...JAVBUS_ALLOWED_HOSTS],
  queries: [
    {
      kind: 'latest',
      label: '新作目录',
      description: '读取有码或无码新作列表窗口，保留原站目录语义，不虚构榜单。',
      fields: [
        {
          key: 'catalog',
          label: '分区目录',
          type: 'select',
          required: true,
          defaultValue: 'censored',
          options: [
            { value: 'censored', label: '有码' },
            { value: 'uncensored', label: '无码' },
          ],
          description: '选择有码主站或无码分区目录',
        },
        {
          key: 'limit_pages',
          label: '最多扫描页数',
          type: 'integer',
          defaultValue: 2,
          min: 1,
          max: 5,
          description: '每轮刷新最多读取的列表页数（1–5）',
        },
      ],
    },
    {
      kind: 'search',
      label: '关键词搜索',
      description: '按番号或关键词检索有码/无码目录列表。',
      fields: [
        {
          key: 'keyword',
          label: '搜索关键词',
          type: 'text',
          required: true,
          placeholder: '例如 SSIS-001 或关键词',
          description: '输入番号或标题关键词（不支持路径符号或完整 URL）',
        },
        {
          key: 'catalog',
          label: '分区目录',
          type: 'select',
          required: true,
          defaultValue: 'censored',
          options: [
            { value: 'censored', label: '有码' },
            { value: 'uncensored', label: '无码' },
          ],
          description: '选择在有码或无码分区执行搜索',
        },
        {
          key: 'limit_pages',
          label: '最多扫描页数',
          type: 'integer',
          defaultValue: 2,
          min: 1,
          max: 5,
          description: '每轮刷新最多读取的搜索页数（1–5）',
        },
      ],
    },
    {
      kind: 'entity',
      label: '实体列表',
      description: '按分类、女优、系列、制作商、发行商或导演 ID 订阅对应作品目录。',
      fields: [
        {
          key: 'entity_type',
          label: '实体类型',
          type: 'select',
          required: true,
          defaultValue: 'genre',
          options: [
            { value: 'genre', label: '分类 (genre)' },
            { value: 'star', label: '女优 (star)' },
            { value: 'series', label: '系列 (series)' },
            { value: 'studio', label: '制作商 (studio)' },
            { value: 'label', label: '发行商 (label)' },
            { value: 'director', label: '导演 (director)' },
          ],
          description: '选择原站实体路径类型',
        },
        {
          key: 'entity_id',
          label: '实体 ID',
          type: 'text',
          required: true,
          placeholder: '例如 4k 或 abc123',
          description: '仅允许字母、数字、下划线或连字符（1–64 字符）',
        },
        {
          key: 'catalog',
          label: '分区目录',
          type: 'select',
          required: true,
          defaultValue: 'censored',
          options: [
            { value: 'censored', label: '有码' },
            { value: 'uncensored', label: '无码' },
          ],
          description: '选择有码或无码实体分区',
        },
        {
          key: 'limit_pages',
          label: '最多扫描页数',
          type: 'integer',
          defaultValue: 2,
          min: 1,
          max: 5,
          description: '每轮刷新最多读取的列表页数（1–5）',
        },
      ],
    },
  ],
};
