import type { SourceDescriptor } from '@shiome/shared';

export const JAVMENU_SOURCE_ID = 'javmenu' as const;
export const JAVMENU_DEFAULT_BASE_URL = 'https://javmenu.com' as const;
export const JAVMENU_ALLOWED_HOSTS = ['javmenu.com'] as const;

const JAVMENU_CATEGORY_OPTIONS = [
  { value: 'censored', label: '有码' },
  { value: 'uncensored', label: '无码' },
];

export const JAVMENU_SOURCE_DESCRIPTOR: SourceDescriptor = {
  id: JAVMENU_SOURCE_ID,
  name: 'JavMenu',
  description:
    'AV 站内日/周/月排行榜、最新目录与关键词搜索只读发现来源（严格区分榜单与普通最新/搜索，过滤搜索页混入的无关最新推荐卡片，不绕过年龄门或访问限制）。',
  access: 'public',
  processModel: 'ordinary',
  category: 'av',
  is_fictional: false,
  allowed_hosts: [...JAVMENU_ALLOWED_HOSTS],
  queries: [
    {
      kind: 'ranking',
      label: '周期排行榜',
      description: '读取站内真实日榜、周榜或月榜窗口，与普通最新目录严格分离。',
      fields: [
        {
          key: 'category',
          label: '内容分区',
          type: 'select',
          required: true,
          defaultValue: 'censored',
          options: JAVMENU_CATEGORY_OPTIONS,
          description: '选择有码或无码排行榜分区',
        },
        {
          key: 'period',
          label: '榜单周期',
          type: 'select',
          required: true,
          defaultValue: 'day',
          options: [
            { value: 'day', label: '日榜' },
            { value: 'week', label: '周榜' },
            { value: 'month', label: '月榜' },
          ],
          description: '选择日榜、周榜或月榜',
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
      kind: 'latest',
      label: '最新目录',
      description: '按发布时间读取有码或无码最新目录列表，不与榜单混用。',
      fields: [
        {
          key: 'category',
          label: '内容分区',
          type: 'select',
          required: true,
          defaultValue: 'censored',
          options: JAVMENU_CATEGORY_OPTIONS,
          description: '选择有码或无码最新目录',
        },
        {
          key: 'limit_pages',
          label: '最多扫描页数',
          type: 'integer',
          defaultValue: 2,
          min: 1,
          max: 5,
          description: '每轮刷新最多读取的目录页数（1–5）',
        },
      ],
    },
    {
      kind: 'search',
      label: '关键词搜索',
      description: '按关键词搜索作品，并自动过滤搜索页混入的无关最新推荐卡片。',
      fields: [
        {
          key: 'keyword',
          label: '搜索关键词',
          type: 'text',
          required: true,
          placeholder: '例如 SSIS-001 或关键词',
          description: '输入番号、片名或演员关键词',
        },
        {
          key: 'limit_pages',
          label: '最多扫描页数',
          type: 'integer',
          defaultValue: 2,
          min: 1,
          max: 3,
          description: '每轮刷新最多读取的搜索页数（1–3）',
        },
      ],
    },
  ],
};
