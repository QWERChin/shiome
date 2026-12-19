import type { SourceDescriptor } from '@shiome/shared';

export const EHENTAI_ALLOWED_HOSTS = ['e-hentai.org'] as const;

export const EHENTAI_SOURCE_DESCRIPTOR: SourceDescriptor = {
  id: 'ehentai',
  name: 'E-Hentai',
  description:
    'E-Hentai 公开表站只读画廊发现来源，支持真实周期榜单、热门画廊与公开标签搜索；仅解析列表 HTML，不请求详情页或下载媒体。',
  access: 'public',
  processModel: 'ordinary',
  category: 'comic',
  is_fictional: false,
  allowed_hosts: [...EHENTAI_ALLOWED_HOSTS],
  queries: [
    {
      kind: 'toplist',
      label: '周期榜单',
      description:
        '读取 E-Hentai 官方周期排行榜（toplist.php），每轮从第 1 页重读有限窗口并按画廊 ID 去重。',
      fields: [
        {
          key: 'tl',
          label: '榜单周期',
          type: 'select',
          required: true,
          defaultValue: '15',
          options: [
            { value: '15', label: '昨日榜' },
            { value: '13', label: '过去一月' },
            { value: '12', label: '过去一年' },
            { value: '11', label: '历史总榜' },
          ],
          description: '对应 E-Hentai 官方排行榜时间窗口参数 tl',
        },
        {
          key: 'limit_pages',
          label: '最多扫描页数',
          type: 'integer',
          defaultValue: 2,
          min: 1,
          max: 5,
          description: '每轮刷新最多读取的榜单页数（1–5，默认 2 页覆盖前 100 名）',
        },
      ],
    },
    {
      kind: 'popular',
      label: '热门画廊',
      description: '读取 E-Hentai 当前热门画廊列表（/popular），单页只读快照。',
      fields: [],
    },
    {
      kind: 'search',
      label: '公开列表与标签搜索',
      description:
        '按关键词或标签表达式读取公开画廊列表（留空则读取公开最新列表）。',
      fields: [
        {
          key: 'keyword',
          label: '搜索关键词 / 标签',
          type: 'text',
          required: false,
          placeholder: '例如 language:chinese',
          description: '可选；支持 E-Hentai 公开搜索语法，留空表示查看最新公开列表',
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
  ],
};
