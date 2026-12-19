import type { SourceDescriptor } from '@shiome/shared';

export const JM_ALLOWED_HOSTS = [
  '18comic.vip',
  '18comic.org',
  'jmcomic.me',
] as const;

export const JM_DEFAULT_MIRROR = '18comic.vip' as const;

const JM_MIRROR_OPTIONS = [
  { value: '18comic.vip', label: '18comic.vip（默认）' },
  { value: '18comic.org', label: '18comic.org' },
  { value: 'jmcomic.me', label: 'jmcomic.me' },
];

const JM_CATEGORY_OPTIONS = [
  { value: 'all', label: '全部分类' },
  { value: 'doujin', label: '同人' },
  { value: 'single', label: '单本' },
  { value: 'short', label: '短篇' },
  { value: 'another', label: '其他' },
  { value: 'hanman', label: '韩漫' },
  { value: 'meiman', label: '美漫' },
];

export const JM_SOURCE_DESCRIPTOR: SourceDescriptor = {
  id: 'jm',
  name: '18comic / JM',
  description:
    '18comic / JM 公开 Web HTML 只读发现来源，仅从固定白名单镜像读取公开周期榜单、最新分类目录与搜索页，不使用私有移动端协议、不下载图片，也不绕过反爬或年龄确认。',
  access: 'public',
  processModel: 'ordinary',
  category: 'comic',
  is_fictional: false,
  allowed_hosts: [...JM_ALLOWED_HOSTS],
  queries: [
    {
      kind: 'ranking',
      label: '周期榜单',
      description:
        '读取公开 Web 周期排行页（日榜 mv_t / 周榜 mv_w / 月榜 mv_m / 总榜 mv），与最新目录严格区分。',
      fields: [
        {
          key: 'period',
          label: '榜单周期',
          type: 'select',
          required: true,
          defaultValue: 'weekly',
          options: [
            { value: 'daily', label: '日榜' },
            { value: 'weekly', label: '周榜' },
            { value: 'monthly', label: '月榜' },
            { value: 'all', label: '总榜' },
          ],
          description: '选择公开排行榜周期（对应排序参数 mv_t / mv_w / mv_m / mv）',
        },
        {
          key: 'category',
          label: '分类范围',
          type: 'select',
          required: true,
          defaultValue: 'all',
          options: JM_CATEGORY_OPTIONS,
          description: '限定榜单统计的作品分类',
        },
        {
          key: 'mirror',
          label: '固定白名单镜像',
          type: 'select',
          required: true,
          defaultValue: JM_DEFAULT_MIRROR,
          options: JM_MIRROR_OPTIONS,
          description: '仅可从内置固定白名单域名中选择，不接受任意 URL',
        },
        {
          key: 'limit_pages',
          label: '最多扫描页数',
          type: 'integer',
          defaultValue: 2,
          min: 1,
          max: 5,
          description: '每轮刷新最多读取的榜单页数（1–5）',
        },
      ],
    },
    {
      kind: 'catalog',
      label: '最新分类目录',
      description: '读取公开最新更新/分类目录（o=mr），不以榜单冒充最新目录。',
      fields: [
        {
          key: 'category',
          label: '作品分类',
          type: 'select',
          required: true,
          defaultValue: 'all',
          options: JM_CATEGORY_OPTIONS,
          description: '选择要关注的公开分类目录',
        },
        {
          key: 'mirror',
          label: '固定白名单镜像',
          type: 'select',
          required: true,
          defaultValue: JM_DEFAULT_MIRROR,
          options: JM_MIRROR_OPTIONS,
          description: '仅可从内置固定白名单域名中选择',
        },
        {
          key: 'limit_pages',
          label: '最多扫描页数',
          type: 'integer',
          defaultValue: 2,
          min: 1,
          max: 5,
          description: '每轮刷新最多翻阅的目录页数（1–5）',
        },
      ],
    },
    {
      kind: 'search',
      label: '关键词搜索',
      description: '在公开 Web 搜索页按关键词检索作品，支持按最新或热门排序。',
      fields: [
        {
          key: 'keyword',
          label: '搜索关键词',
          type: 'text',
          required: true,
          placeholder: '例如作者名、作品名或标签',
          description: '必填；公开 Web 搜索关键词',
        },
        {
          key: 'order',
          label: '排序方式',
          type: 'select',
          required: true,
          defaultValue: 'mr',
          options: [
            { value: 'mr', label: '最新更新' },
            { value: 'mv', label: '最多观看（热门）' },
          ],
          description: '选择搜索结果排序方式',
        },
        {
          key: 'mirror',
          label: '固定白名单镜像',
          type: 'select',
          required: true,
          defaultValue: JM_DEFAULT_MIRROR,
          options: JM_MIRROR_OPTIONS,
          description: '仅可从内置固定白名单域名中选择',
        },
        {
          key: 'limit_pages',
          label: '最多扫描页数',
          type: 'integer',
          defaultValue: 2,
          min: 1,
          max: 5,
          description: '每轮刷新最多翻阅的搜索结果页数（1–5）',
        },
      ],
    },
  ],
};
