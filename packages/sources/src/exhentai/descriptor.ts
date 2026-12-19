import type { SourceDescriptor } from '@shiome/shared';

export const EXHENTAI_ALLOWED_HOSTS = ['exhentai.org'] as const;

const FAVCAT_OPTIONS = [
  { value: 'all', label: '全部收藏夹' },
  { value: '0', label: '收藏夹 0' },
  { value: '1', label: '收藏夹 1' },
  { value: '2', label: '收藏夹 2' },
  { value: '3', label: '收藏夹 3' },
  { value: '4', label: '收藏夹 4' },
  { value: '5', label: '收藏夹 5' },
  { value: '6', label: '收藏夹 6' },
  { value: '7', label: '收藏夹 7' },
  { value: '8', label: '收藏夹 8' },
  { value: '9', label: '收藏夹 9' },
];

export const EXHENTAI_SOURCE_DESCRIPTOR: SourceDescriptor = {
  id: 'exhentai',
  name: 'ExHentai',
  description:
    'ExHentai 里站只读列表发现来源，严格锁定 exhentai.org（绝不回退 E-Hentai 表站），支持搜索、热门、已关注标签与收藏列表只读检查。',
  access: 'account',
  processModel: 'ordinary',
  category: 'comic',
  is_fictional: false,
  allowed_hosts: [...EXHENTAI_ALLOWED_HOSTS],
  auth_hint:
    '请为 Shiome 单独录入 ipb_member_id、ipb_pass_hash 与 igneous（三项均须非空且会实时向 exhentai.org 发起一次只读校验）；凭据仅以 0600 权限保存在本机状态目录，不会读取浏览器或 Hermes 会话，也绝不在界面或日志中回显。',
  queries: [
    {
      kind: 'search',
      label: '里站列表与标签搜索',
      description:
        '读取 ExHentai 里站画廊列表或按标签/关键词检索（留空则读取里站首页列表），支持单轮内 next= 游标分页。',
      fields: [
        {
          key: 'keyword',
          label: '搜索关键词 / 标签',
          type: 'text',
          required: false,
          placeholder: '例如 language:chinese',
          description: '可选；留空则读取里站默认列表',
        },
        {
          key: 'limit_pages',
          label: '最多扫描页数',
          type: 'integer',
          defaultValue: 2,
          min: 1,
          max: 5,
          description: '每轮刷新最多翻阅的列表页数（1–5）',
        },
      ],
    },
    {
      kind: 'popular',
      label: '里站热门',
      description: '读取 ExHentai 当前热门画廊（/popular），单页只读快照。',
      fields: [],
    },
    {
      kind: 'watched',
      label: '已关注标签更新',
      description: '只读检查账号在 ExHentai 已关注标签的最新画廊（/watched）。',
      fields: [
        {
          key: 'limit_pages',
          label: '最多扫描页数',
          type: 'integer',
          defaultValue: 2,
          min: 1,
          max: 5,
          description: '每轮刷新最多翻阅的页数（1–5）',
        },
      ],
    },
    {
      kind: 'favorites',
      label: '收藏列表（只读）',
      description: '只读检查账号在 ExHentai 的收藏夹列表（/favorites.php），不会修改收藏。',
      fields: [
        {
          key: 'favcat',
          label: '收藏夹分类',
          type: 'select',
          required: true,
          defaultValue: 'all',
          options: FAVCAT_OPTIONS,
          description: '选择全部收藏夹或指定编号（0–9）',
        },
        {
          key: 'limit_pages',
          label: '最多扫描页数',
          type: 'integer',
          defaultValue: 2,
          min: 1,
          max: 5,
          description: '每轮刷新最多翻阅的收藏页数（1–5）',
        },
      ],
    },
  ],
};
