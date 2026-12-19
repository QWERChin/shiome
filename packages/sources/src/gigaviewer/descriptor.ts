import type { FieldOption, SourceDescriptor } from '@shiome/shared';

export interface GigaViewerSiteConfig {
  /** Canonical site slug aligned with `GIGAVIEWER_HOST_TO_SITE` and `gigaviewer.episode` keys. */
  readonly site: string;
  /** Primary official HTTPS host serving `/rss` and `/atom` feeds. */
  readonly host: string;
  /** All official allowlisted hosts belonging to this site. */
  readonly hosts: readonly string[];
  /** Human-readable Chinese + Japanese label for Web UI dropdowns. */
  readonly label: string;
  /** Publisher name for clarity. */
  readonly publisher: string;
  /** Known site display titles (used to strip site-name wrappers in series feed titles). */
  readonly feedSiteNames: readonly string[];
}

export const GIGAVIEWER_SITES: readonly GigaViewerSiteConfig[] = [
  {
    site: 'shonenjumpplus',
    host: 'shonenjumpplus.com',
    hosts: ['shonenjumpplus.com'],
    label: '少年Jump+（shonenjumpplus.com · 集英社）',
    publisher: '集英社',
    feedSiteNames: ['少年ジャンプ＋', '少年ジャンプ+', 'shonenjumpplus'],
  },
  {
    site: 'tonarinoyj',
    host: 'tonarinoyj.jp',
    hosts: ['tonarinoyj.jp'],
    label: 'となりのヤングジャンプ（tonarinoyj.jp · 集英社）',
    publisher: '集英社',
    feedSiteNames: ['となりのヤングジャンプ', 'tonarinoyj'],
  },
  {
    site: 'comic-days',
    host: 'comic-days.com',
    hosts: ['comic-days.com'],
    label: 'コミックDAYS（comic-days.com · 讲谈社）',
    publisher: '讲谈社',
    feedSiteNames: ['コミックDAYS', 'コミックdays', 'comic-days'],
  },
  {
    site: 'sunday-webry',
    host: 'sunday-webry.com',
    hosts: ['sunday-webry.com'],
    label: 'サンデーうぇぶり（sunday-webry.com · 小学馆）',
    publisher: '小学馆',
    feedSiteNames: ['サンデーうぇぶり', 'sunday-webry'],
  },
  {
    site: 'kuragebunch',
    host: 'kuragebunch.com',
    hosts: ['kuragebunch.com'],
    label: 'くらげバンチ（kuragebunch.com · 新潮社）',
    publisher: '新潮社',
    feedSiteNames: ['くらげバンチ', 'kuragebunch'],
  },
  {
    site: 'comic-action',
    host: 'comic-action.com',
    hosts: ['comic-action.com'],
    label: 'webアクション（comic-action.com · 双叶社）',
    publisher: '双叶社',
    feedSiteNames: ['webアクション', 'WEBアクション', 'comic-action'],
  },
  {
    site: 'comic-zenon',
    host: 'comic-zenon.com',
    hosts: ['comic-zenon.com'],
    label: 'ゼノン編集部（comic-zenon.com · Coamix）',
    publisher: 'Coamix',
    feedSiteNames: ['ゼノン編集部', 'comic-zenon'],
  },
  {
    site: 'magcomi',
    host: 'magcomi.com',
    hosts: ['magcomi.com'],
    label: 'マグコミ（magcomi.com · Mag Garden）',
    publisher: 'Mag Garden',
    feedSiteNames: ['マグコミ', 'MAGCOMI', 'magcomi'],
  },
  {
    site: 'comic-gardo',
    host: 'comic-gardo.com',
    hosts: ['comic-gardo.com'],
    label: 'コミックガルド（comic-gardo.com · Overlap）',
    publisher: 'Overlap',
    feedSiteNames: ['コミックガルド', 'comic-gardo'],
  },
  {
    site: 'feelweb',
    host: 'feelweb.jp',
    hosts: ['feelweb.jp'],
    label: 'フィール・ウェブ（feelweb.jp · 祥传社）',
    publisher: '祥传社',
    feedSiteNames: ['フィール・ウェブ', 'FEEL web', 'feelweb'],
  },
  {
    site: 'comic-trail',
    host: 'comic-trail.com',
    hosts: ['comic-trail.com'],
    label: 'コミックトレイル（comic-trail.com · 芳文社）',
    publisher: '芳文社',
    feedSiteNames: ['コミックトレイル', 'COMIC FUZ', 'comic-trail'],
  },
  {
    site: 'heros-web',
    host: 'viewer.heros-web.com',
    hosts: ['viewer.heros-web.com', 'heros-web.com'],
    label: 'コミプレ / ヒーローズ（viewer.heros-web.com · Hero’s）',
    publisher: 'Hero’s',
    feedSiteNames: ['コミプレ', 'コミプレ-Comiplex-', 'ヒーローズ', 'heros-web'],
  },
  {
    site: 'ourfeel',
    host: 'ourfeel.jp',
    hosts: ['ourfeel.jp'],
    label: 'OUR FEEL（ourfeel.jp · 祥传社）',
    publisher: '祥传社',
    feedSiteNames: ['OUR FEEL', 'ourfeel'],
  },
  {
    site: 'magapoke',
    host: 'pocket.shonenmagazine.com',
    hosts: ['pocket.shonenmagazine.com'],
    label: 'マガポケ（pocket.shonenmagazine.com · 讲谈社）',
    publisher: '讲谈社',
    feedSiteNames: ['マガポケ', 'マガジンポケット', 'magapoke'],
  },
] as const;

export type GigaViewerSiteId = (typeof GIGAVIEWER_SITES)[number]['site'];

export const GIGAVIEWER_SITE_MAP: ReadonlyMap<string, GigaViewerSiteConfig> =
  new Map(GIGAVIEWER_SITES.map((entry) => [entry.site, entry]));

export function getGigaViewerSiteConfig(
  site: string,
): GigaViewerSiteConfig | undefined {
  return GIGAVIEWER_SITE_MAP.get(site.trim().toLowerCase());
}

/**
 * Exact official host allowlist derived purely from `GIGAVIEWER_SITES`
 * (kept strictly 1:1 with `GIGAVIEWER_HOST_TO_SITE` in tests without pulling
 * runtime/cheerio modules into the static descriptor entrypoint).
 * Never accepts arbitrary user-supplied URLs or wildcard hosts.
 */
export const GIGAVIEWER_ALLOWED_HOSTS: readonly string[] = Object.freeze(
  Array.from(new Set(GIGAVIEWER_SITES.flatMap((s) => s.hosts))),
);

const GIGAVIEWER_SITE_OPTIONS: FieldOption[] = GIGAVIEWER_SITES.map((s) => ({
  value: s.site,
  label: s.label,
}));

export const GIGAVIEWER_SOURCE_DESCRIPTOR: SourceDescriptor = {
  id: 'gigaviewer',
  name: 'GigaViewer 日漫官站',
  description:
    '日本出版社官方 GigaViewer 平台只读 RSS / Atom 订阅来源（覆盖少年Jump+、となりのヤングジャンプ、コミックDAYS、サンデーうぇぶり、くらげバンチ等固定官方站群），按话追踪连载更新并仅提供白名单官方外链，不下载漫画图片。',
  access: 'public',
  processModel: 'ordinary',
  category: 'manga',
  is_fictional: false,
  allowed_hosts: [...GIGAVIEWER_ALLOWED_HOSTS],
  queries: [
    {
      kind: 'site_feed',
      label: '官站全站最新更新',
      description:
        '读取选定官方 GigaViewer 站点的公开全站 RSS 更新流（/rss），每话作为独立作品条目记录。',
      fields: [
        {
          key: 'site',
          label: '官方站点',
          type: 'select',
          required: true,
          defaultValue: 'shonenjumpplus',
          options: GIGAVIEWER_SITE_OPTIONS,
          description: '从固定官方 GigaViewer 站点白名单中选择订阅目标',
        },
        {
          key: 'keyword',
          label: '本地关键词筛选（可选）',
          type: 'text',
          required: false,
          placeholder: '按标题、作者或简介过滤，留空表示不过滤',
          description: '可选；仅在本地对官站 Feed 返回的条目按标题、作者与简介做不区分大小写筛选',
        },
      ],
    },
    {
      kind: 'series_feed',
      label: '单部连载作品追更',
      description:
        '通过官方连载 RSS 或 Atom 地址（/rss/series/<series_id> 或 /atom/series/<series_id>）追踪指定作品的新话发布。',
      fields: [
        {
          key: 'site',
          label: '官方站点',
          type: 'select',
          required: true,
          defaultValue: 'shonenjumpplus',
          options: GIGAVIEWER_SITE_OPTIONS,
          description: '选择该连载所在的官方 GigaViewer 站点',
        },
        {
          key: 'series_id',
          label: '连载作品 ID（series_id）',
          type: 'text',
          required: true,
          placeholder: '例如 13932016480028799982（纯数字，最多 25 位）',
          description:
            '官站连载页面或官方 Feed 中的纯数字 series_id（以精确字符串保留，禁止粘贴完整 URL）',
        },
        {
          key: 'feed_format',
          label: 'Feed 格式',
          type: 'select',
          required: false,
          defaultValue: 'rss',
          options: [
            { value: 'rss', label: 'RSS 2.0（/rss/series/...）' },
            { value: 'atom', label: 'Atom 1.0（/atom/series/...）' },
          ],
          description: '选择请求官站的 RSS 2.0 或 Atom 1.0 连载订阅接口（默认 RSS 2.0）',
        },
        {
          key: 'keyword',
          label: '本地关键词筛选（可选）',
          type: 'text',
          required: false,
          placeholder: '按话标题、作者或简介过滤，留空表示不过滤',
          description: '可选；仅在本地对返回的连载话次做筛选',
        },
      ],
    },
  ],
};
