import type { QueryKindDescriptor, SourceDescriptor } from '@shiome/shared';

export const ONEPONDO_ALLOWED_HOSTS: readonly string[] = [
  'www.1pondo.tv',
] as const;

export const TENMUSUME_ALLOWED_HOSTS: readonly string[] = [
  'www.10musume.com',
] as const;

export const PACOPACOMAMA_ALLOWED_HOSTS: readonly string[] = [
  'www.pacopacomama.com',
] as const;

export const CARIBBEANCOM_ALLOWED_HOSTS: readonly string[] = [
  'www.caribbeancom.com',
] as const;

function buildD2PassQueries(siteLabel: string): QueryKindDescriptor[] {
  return [
    {
      kind: 'ranking',
      label: '官方人气榜',
      description: `读取 ${siteLabel} 官方周期排行 JSON（与普通最新分片目录严格区分）。`,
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
          ],
          description: `选择 ${siteLabel} 官方人气排行周期`,
        },
        {
          key: 'limit_pages',
          label: '最多扫描页数',
          type: 'integer',
          defaultValue: 1,
          min: 1,
          max: 3,
          description: '每轮刷新最多读取的排行页数（1–3）',
        },
      ],
    },
    {
      kind: 'catalog',
      label: '最新与分类目录（非榜单）',
      description: `按每片约 50 条有界扫描 ${siteLabel} 公开最新目录 JSON（非榜单），可选按本站纯数字分类 ID 筛选。`,
      fields: [
        {
          key: 'category_id',
          label: '分类 ID（可选，本站纯数字）',
          type: 'text',
          required: false,
          placeholder: '例如 24（留空为全站最新）',
          description: `可选填 ${siteLabel} 本站的纯数字分类 ID（分类 ID 保留本站归属，按 UC 字段本地筛选）`,
        },
        {
          key: 'keyword',
          label: '本地筛选关键词（可选）',
          type: 'text',
          required: false,
          placeholder: '可选标题或演员筛选词',
          description: '在有界扫描分片窗口内按标题/演员/标签做本地过滤',
        },
        {
          key: 'limit_chunks',
          label: '最多扫描分片数',
          type: 'integer',
          defaultValue: 2,
          min: 1,
          max: 5,
          description: '每轮刷新最多读取的分片数量（1–5，每片约 50 条，绝不无界扫描全库）',
        },
      ],
    },
  ];
}

export const ONEPONDO_SOURCE_DESCRIPTOR: SourceDescriptor = {
  id: '1pondo',
  name: '一本道 (1Pondo)',
  description:
    '一本道原厂公开只读 JSON 发现来源，严格区分官方人气榜（ranking）与有界分片最新/分类目录（catalog，非榜单），强标识带 1PONDO- 前缀防跨站碰撞。',
  access: 'public',
  processModel: 'ordinary',
  category: 'av',
  is_fictional: false,
  allowed_hosts: [...ONEPONDO_ALLOWED_HOSTS],
  queries: buildD2PassQueries('一本道'),
};

export const TENMUSUME_SOURCE_DESCRIPTOR: SourceDescriptor = {
  id: '10musume',
  name: '天然むすめ (10musume)',
  description:
    '天然むすめ原厂公开只读 JSON 发现来源，严格区分官方人气榜（ranking）与有界分片最新/分类目录（catalog，非榜单），强标识带 10MUSUME- 前缀防跨站碰撞。',
  access: 'public',
  processModel: 'ordinary',
  category: 'av',
  is_fictional: false,
  allowed_hosts: [...TENMUSUME_ALLOWED_HOSTS],
  queries: buildD2PassQueries('天然むすめ'),
};

export const PACOPACOMAMA_SOURCE_DESCRIPTOR: SourceDescriptor = {
  id: 'pacopacomama',
  name: 'パコパコママ (Pacopacomama)',
  description:
    'パコパコママ原厂公开只读 JSON 发现来源，严格区分官方人气榜（ranking）与有界分片最新/分类目录（catalog，非榜单），强标识带 PACO- 前缀防跨站碰撞。',
  access: 'public',
  processModel: 'ordinary',
  category: 'av',
  is_fictional: false,
  allowed_hosts: [...PACOPACOMAMA_ALLOWED_HOSTS],
  queries: buildD2PassQueries('パコパコママ'),
};

export const CARIBBEANCOM_SOURCE_DESCRIPTOR: SourceDescriptor = {
  id: 'caribbeancom',
  name: 'Caribbeancom (加勒比)',
  description:
    'Caribbeancom 原厂公开只读 HTML（EUC-JP）发现来源，严格区分官方排行榜（ranking）、普通最新/分类目录（catalog，非榜单）与 EUC-JP 关键词搜索（search），强标识带 CARIB- 前缀。',
  access: 'public',
  processModel: 'ordinary',
  category: 'av',
  is_fictional: false,
  allowed_hosts: [...CARIBBEANCOM_ALLOWED_HOSTS],
  queries: [
    {
      kind: 'ranking',
      label: '官方排行榜',
      description: '读取 Caribbeancom 官方排行榜页面，与普通最新/分类目录严格分离。',
      fields: [
        {
          key: 'period',
          label: '榜单周期',
          type: 'select',
          required: false,
          defaultValue: 'weekly',
          options: [
            { value: 'weekly', label: '周榜' },
            { value: 'monthly', label: '月榜' },
          ],
          description: '选择 Caribbeancom 官方排行榜周期（默认周榜）',
        },
        {
          key: 'limit_pages',
          label: '最多扫描页数',
          type: 'integer',
          defaultValue: 1,
          min: 1,
          max: 3,
          description: '每轮刷新最多读取的榜单页数（1–3）',
        },
      ],
    },
    {
      kind: 'catalog',
      label: '最新与分类目录（非榜单）',
      description: '读取 Caribbeancom 普通最新列表页或数字分类目录页（非榜单）。',
      fields: [
        {
          key: 'category_id',
          label: '分类 ID（可选，纯数字）',
          type: 'text',
          required: false,
          placeholder: '留空为全站最新，或输入纯数字分类 ID（如 12）',
          description: '可选纯数字分类 ID（保留 Caribbeancom 站点归属）',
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
      label: '关键词搜索（EUC-JP）',
      description: '以标准 EUC-JP 查询参数编码搜索 Caribbeancom 作品并解码 EUC-JP 页面。',
      fields: [
        {
          key: 'keyword',
          label: '搜索关键词',
          type: 'text',
          required: true,
          placeholder: '输入日文或英文搜索词',
          description: '仅支持可编码为 EUC-JP 的关键词',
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

export const STUDIO_SOURCE_DESCRIPTORS: readonly SourceDescriptor[] = [
  ONEPONDO_SOURCE_DESCRIPTOR,
  TENMUSUME_SOURCE_DESCRIPTOR,
  PACOPACOMAMA_SOURCE_DESCRIPTOR,
  CARIBBEANCOM_SOURCE_DESCRIPTOR,
] as const;
