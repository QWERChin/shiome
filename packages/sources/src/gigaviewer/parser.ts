import type { EntryItem, JsonObject, WorkKey } from '@shiome/shared';
import {
  cleanText,
  extractGigaViewerEpisodeKey,
  isLoopbackHostname,
  loadHtml,
  normalizeGigaViewerEpisodeKey,
  normalizeHostname,
  type CheerioAPI,
} from '../shared/index.js';
import type { GigaViewerSiteConfig } from './descriptor.js';

export type GigaViewerFeedFormat = 'rss' | 'atom';

export interface ParseGigaViewerFeedOptions {
  siteConfig: GigaViewerSiteConfig;
  queryKind: 'site_feed' | 'series_feed';
  pageUrl: string;
  seriesId?: string;
  keyword?: string;
  allowLoopbackForTests?: boolean;
}

export type GigaViewerParseResult =
  | {
      ok: true;
      format: GigaViewerFeedFormat;
      feedTitle?: string;
      seriesTitle?: string;
      items: EntryItem[];
      /** Total valid episodes parsed from the feed before local keyword filtering. */
      scannedCount: number;
      /** Total raw `<item>` / `<entry>` elements present in the XML. */
      rawItemCount: number;
      /** Count of raw items skipped due to invalid/foreign links or missing episode IDs. */
      skippedCount: number;
      isEmpty: boolean;
    }
  | {
      ok: false;
      code: 'parse_failed';
      message: string;
    };

type CheerioNode = ReturnType<ReturnType<CheerioAPI>['children']> extends Iterable<
  infer T
>
  ? T
  : never;

const HTML_DOC_PREFIX_RE = /^(?:<!doctype\s+html\b|<html\b)/i;
const RSS_CLOSING_RE = /<\/rss\s*>\s*(?:<!--[\s\S]*?-->\s*)*$/i;
const ATOM_CLOSING_RE =
  /(?:<\/feed\s*>|<feed\b[^>]*\/>)\s*(?:<!--[\s\S]*?-->\s*)*$/i;
const EPISODE_PATH_RE = /^\/episode\/(\d{4,25})\/?$/i;
const SERIES_PATH_RE = /^\/(?:(?:rss|atom)\/)?series\/(\d{1,25})\/?$/i;
const BARE_EPISODE_TITLE_RE =
  /^(?:\[\s*)?(?:第\s*\d+(?:\.\d+)?\s*[話话卷巻回]|#?\d+(?:\.\d+)?|(?:ep|episode|ch|chapter)\.?\s*\d+(?:\.\d+)?|番外編?|特別編?|読切|プロローグ|エピローグ)(?:\s*\])?$/i;

function getDirectChildElements(
  parent: ReturnType<CheerioAPI>,
  tagNamesLower?: readonly string[],
): CheerioNode[] {
  const results: CheerioNode[] = [];
  for (const child of parent.children().toArray()) {
    if (child.type !== 'tag') continue;
    if (!tagNamesLower || tagNamesLower.includes(child.name.toLowerCase())) {
      results.push(child);
    }
  }
  return results;
}

function getDirectChildText(
  $: CheerioAPI,
  parent: ReturnType<CheerioAPI>,
  tagNamesLower: readonly string[],
): string {
  for (const wanted of tagNamesLower) {
    const matches = getDirectChildElements(parent, [wanted]);
    for (const el of matches) {
      const text = cleanText($(el).text());
      if (text.length > 0) {
        return text;
      }
    }
  }
  return '';
}

function stripHtmlTags(raw: string): string {
  return cleanText(raw.replace(/<[^>]+>/g, ' '));
}

function extractAtomAuthor(
  $: CheerioAPI,
  parent: ReturnType<CheerioAPI>,
): string {
  const authorEls = getDirectChildElements(parent, ['author', 'dc:creator']);
  const names: string[] = [];
  const seen = new Set<string>();
  for (const el of authorEls) {
    const wrapped = $(el);
    const nameText = getDirectChildText($, wrapped, ['name']) || cleanText(wrapped.text());
    if (nameText.length > 0 && !seen.has(nameText.toLowerCase())) {
      seen.add(nameText.toLowerCase());
      names.push(nameText);
    }
  }
  return names.join(' / ');
}

function extractRssAuthor(
  $: CheerioAPI,
  parent: ReturnType<CheerioAPI>,
): string {
  const authorEls = getDirectChildElements(parent, [
    'author',
    'dc:creator',
    'creator',
  ]);
  const names: string[] = [];
  const seen = new Set<string>();
  for (const el of authorEls) {
    const wrapped = $(el);
    const text = getDirectChildText($, wrapped, ['name']) || cleanText(wrapped.text());
    if (text.length > 0 && !seen.has(text.toLowerCase())) {
      seen.add(text.toLowerCase());
      names.push(text);
    }
  }
  return names.join(' / ');
}

function extractAtomLink(
  $: CheerioAPI,
  entry: ReturnType<CheerioAPI>,
): string {
  const linkEls = getDirectChildElements(entry, ['link']);
  let fallbackHref = '';
  for (const el of linkEls) {
    const rel = (el.attribs?.rel ?? '').trim().toLowerCase();
    const href = (el.attribs?.href ?? '').trim();
    const textHref = cleanText($(el).text());
    const candidate = href || textHref;
    if (!candidate) continue;
    if (rel === 'alternate' || rel === '') {
      return candidate;
    }
    if (
      !fallbackHref &&
      rel !== 'self' &&
      rel !== 'enclosure' &&
      rel !== 'related' &&
      rel !== 'via'
    ) {
      fallbackHref = candidate;
    }
  }
  return fallbackHref;
}

function normalizePublishedTimestamp(raw: string): string | undefined {
  const cleaned = cleanText(raw);
  if (cleaned.length === 0) {
    return undefined;
  }
  const ms = Date.parse(cleaned);
  if (Number.isFinite(ms)) {
    return new Date(ms).toISOString();
  }
  return cleaned;
}

function normalizeForMatch(raw: string): string {
  return raw.trim().normalize('NFKC').toLowerCase();
}

function isSameSiteHost(
  hostname: string,
  siteConfig: GigaViewerSiteConfig,
): string | null {
  const normalized = normalizeHostname(hostname);
  const withoutWww = normalized.startsWith('www.')
    ? normalized.slice(4)
    : normalized;
  for (const allowedHost of siteConfig.hosts) {
    if (withoutWww === normalizeHostname(allowedHost)) {
      return normalizeHostname(allowedHost);
    }
  }
  return null;
}

function isSiteGenericName(
  candidate: string,
  siteConfig: GigaViewerSiteConfig,
): boolean {
  const norm = normalizeForMatch(candidate);
  if (!norm) return true;
  if (norm === normalizeForMatch(siteConfig.site)) return true;
  if (norm === normalizeForMatch(siteConfig.host)) return true;
  for (const known of siteConfig.feedSiteNames) {
    if (norm === normalizeForMatch(known)) {
      return true;
    }
  }
  return false;
}

/**
 * Extracts a clean series title from a GigaViewer series feed `<channel><title>` / `<feed><title>`.
 * Handles common official patterns such as:
 * - "少年ジャンプ＋（作品名）" / "少年ジャンプ＋(作品名)"
 * - "作品名 - 作者 | コミックDAYS" / "作品名 | くらげバンチ"
 * - "作品名"
 */
function extractSeriesTitleFromFeedTitle(
  rawFeedTitle: string,
  siteConfig: GigaViewerSiteConfig,
): string | undefined {
  const cleaned = cleanText(rawFeedTitle);
  if (!cleaned || isSiteGenericName(cleaned, siteConfig)) {
    return undefined;
  }

  // Pattern 1: "<SiteName>（<SeriesTitle>）" or "<SiteName>(<SeriesTitle>)"
  const parenMatch = /^(.+?)\s*[（(]([^()（）]+)[)）]\s*$/.exec(cleaned);
  if (parenMatch?.[1] && parenMatch[2]) {
    const outerPrefix = cleanText(parenMatch[1]);
    const innerTitle = cleanText(parenMatch[2]);
    if (innerTitle.length > 0 && isSiteGenericName(outerPrefix, siteConfig)) {
      return innerTitle;
    }
  }

  // Pattern 2: "<SeriesTitle> | <SiteName>" or "<SeriesTitle> ｜ <SiteName>"
  const pipeParts = cleaned.split(/\s*[|｜]\s*/).map(cleanText).filter(Boolean);
  if (pipeParts.length >= 2) {
    const last = pipeParts[pipeParts.length - 1]!;
    if (isSiteGenericName(last, siteConfig)) {
      const candidate = cleanText(pipeParts.slice(0, -1).join(' | '));
      if (candidate.length > 0 && !isSiteGenericName(candidate, siteConfig)) {
        return candidate;
      }
    }
  }

  return cleaned;
}

/**
 * Extracts a series title from a site-wide feed item title when possible
 * (e.g. "[第125話] 作品名" -> "作品名", "作品名 第125話" -> "作品名").
 */
function extractSeriesTitleFromItemTitle(rawItemTitle: string): string | undefined {
  const cleaned = cleanText(rawItemTitle);
  if (!cleaned || BARE_EPISODE_TITLE_RE.test(cleaned)) {
    return undefined;
  }

  // Official GigaViewer site RSS convention: "[第125話] 作品名" or "【第125話】作品名"
  const bracketed = /^(?:\[[^\]]+\]|【[^】]+】)\s*(.+)$/.exec(cleaned);
  if (bracketed?.[1]) {
    const candidate = cleanText(bracketed[1]);
    if (candidate.length > 0 && !BARE_EPISODE_TITLE_RE.test(candidate)) {
      return candidate;
    }
  }

  // Trailing episode marker: "作品名 · 第125話" / "作品名 第125話" / "作品名 - 第125話"
  const trailing =
    /^(.+?)(?:\s*[·・|｜\-–—]\s*|\s+)(?:第\s*\d+(?:\.\d+)?\s*[話话卷巻回]|#\d+(?:\.\d+)?|(?:ep|episode|ch|chapter)\.?\s*\d+(?:\.\d+)?|番外編?|特別編?)(?:\s|$).*/i.exec(
      cleaned,
    );
  if (trailing?.[1]) {
    const candidate = cleanText(trailing[1]);
    if (candidate.length > 0 && !BARE_EPISODE_TITLE_RE.test(candidate)) {
      return candidate;
    }
  }

  return cleaned;
}

function composeEpisodeTitle(
  rawItemTitle: string,
  seriesTitle: string | undefined,
  queryKind: 'site_feed' | 'series_feed',
): string {
  const cleanedItem = cleanText(rawItemTitle);
  if (queryKind !== 'series_feed' || !seriesTitle) {
    return cleanedItem;
  }

  const normItem = normalizeForMatch(cleanedItem);
  const normSeries = normalizeForMatch(seriesTitle);
  if (normSeries.length > 0 && normItem.includes(normSeries)) {
    return cleanedItem;
  }

  return `${seriesTitle} · ${cleanedItem}`;
}

interface ValidatedEpisodeLink {
  key: WorkKey;
  episodeId: string;
  url: string;
}

function parseCandidateUrl(
  rawUrl: string,
  baseUrl: string,
  siteConfig: GigaViewerSiteConfig,
  allowLoopbackForTests: boolean,
): { url: URL; canonicalHost: string } | null {
  const trimmed = rawUrl.trim();
  if (!trimmed || /^(?:javascript|data|vbscript|file|mailto|tel|blob):/i.test(trimmed)) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed, baseUrl);
  } catch {
    return null;
  }

  if (parsed.username || parsed.password) {
    return null;
  }

  const normalizedHost = normalizeHostname(parsed.hostname);
  if (parsed.protocol === 'https:') {
    if (parsed.port !== '') {
      return null;
    }
    const matchedHost = isSameSiteHost(normalizedHost, siteConfig);
    if (!matchedHost) {
      return null;
    }
    return { url: parsed, canonicalHost: matchedHost };
  }

  if (
    parsed.protocol === 'http:' &&
    allowLoopbackForTests &&
    isLoopbackHostname(normalizedHost)
  ) {
    return { url: parsed, canonicalHost: siteConfig.host };
  }

  return null;
}

function extractEpisodeFromIdString(
  rawId: string,
  siteConfig: GigaViewerSiteConfig,
  allowLoopbackForTests: boolean,
): ValidatedEpisodeLink | null {
  const trimmed = rawId.trim();
  if (!trimmed || trimmed.length > 512) {
    return null;
  }

  if (trimmed.includes('://') || /^[a-z0-9.-]+\.[a-z]{2,}\//i.test(trimmed)) {
    const validated = parseCandidateUrl(
      trimmed,
      `https://${siteConfig.host}/`,
      siteConfig,
      allowLoopbackForTests,
    );
    if (!validated) {
      return null;
    }
    const epMatch = EPISODE_PATH_RE.exec(validated.url.pathname);
    if (!epMatch?.[1]) {
      return null;
    }
    const canonicalUrl = `https://${validated.canonicalHost}/episode/${epMatch[1]}`;
    const key =
      extractGigaViewerEpisodeKey(canonicalUrl) ??
      normalizeGigaViewerEpisodeKey(siteConfig.site, epMatch[1]);
    if (!key || !key.value.startsWith(`${siteConfig.site}:`)) {
      return null;
    }
    const episodeId = key.value.slice(siteConfig.site.length + 1);
    return {
      key,
      episodeId,
      url: `https://${validated.canonicalHost}/episode/${episodeId}`,
    };
  }

  // Already namespaced key: gigaviewer.episode:<site>:<digits>
  const fromNamespaced = extractGigaViewerEpisodeKey(trimmed);
  if (fromNamespaced && fromNamespaced.value.startsWith(`${siteConfig.site}:`)) {
    const episodeId = fromNamespaced.value.slice(siteConfig.site.length + 1);
    return {
      key: fromNamespaced,
      episodeId,
      url: `https://${siteConfig.host}/episode/${episodeId}`,
    };
  }

  // Pure digit or tag/URN episode identifier (e.g. "17106567262583675948" or "tag:...:episode/17106567262583675948")
  const digitsMatch =
    /^(?:episode[:/])?(\d{4,25})$/i.exec(trimmed) ??
    /[:/]episode[:/](\d{4,25})$/i.exec(trimmed);
  if (digitsMatch?.[1]) {
    const key = normalizeGigaViewerEpisodeKey(siteConfig.site, digitsMatch[1]);
    if (key && key.value.startsWith(`${siteConfig.site}:`)) {
      const episodeId = key.value.slice(siteConfig.site.length + 1);
      return {
        key,
        episodeId,
        url: `https://${siteConfig.host}/episode/${episodeId}`,
      };
    }
  }

  return null;
}

function resolveValidatedEpisode(
  rawLink: string,
  rawGuidOrId: string,
  options: ParseGigaViewerFeedOptions,
): ValidatedEpisodeLink | null {
  const allowLoopback = options.allowLoopbackForTests === true;
  const resolveBase = allowLoopback
    ? options.pageUrl
    : `https://${options.siteConfig.host}/`;

  // If <link> is present, it MUST validate as a same-site HTTPS URL (or loopback in tests).
  // Never bypass a foreign/malicious <link> by falling back to <guid>.
  let validatedLink: { url: URL; canonicalHost: string } | null = null;
  if (rawLink.trim().length > 0) {
    validatedLink = parseCandidateUrl(
      rawLink,
      resolveBase,
      options.siteConfig,
      allowLoopback,
    );
    if (!validatedLink) {
      return null;
    }

    const epMatch = EPISODE_PATH_RE.exec(validatedLink.url.pathname);
    if (epMatch?.[1]) {
      const canonicalUrl = `https://${validatedLink.canonicalHost}/episode/${epMatch[1]}`;
      const key =
        extractGigaViewerEpisodeKey(canonicalUrl) ??
        normalizeGigaViewerEpisodeKey(options.siteConfig.site, epMatch[1]);
      if (key && key.value.startsWith(`${options.siteConfig.site}:`)) {
        const episodeId = key.value.slice(options.siteConfig.site.length + 1);
        return {
          key,
          episodeId,
          url: `https://${validatedLink.canonicalHost}/episode/${episodeId}`,
        };
      }
    }
  }

  // Fallback to <guid> / <id> (only if <link> was absent or already verified same-site)
  if (rawGuidOrId.trim().length > 0) {
    return extractEpisodeFromIdString(
      rawGuidOrId,
      options.siteConfig,
      allowLoopback,
    );
  }

  return null;
}

function extractSeriesIdFromFeedMeta(
  candidates: readonly string[],
  siteConfig: GigaViewerSiteConfig,
  allowLoopbackForTests: boolean,
): string | undefined {
  for (const raw of candidates) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const validated = parseCandidateUrl(
      trimmed,
      `https://${siteConfig.host}/`,
      siteConfig,
      allowLoopbackForTests,
    );
    if (!validated) continue;
    const m = SERIES_PATH_RE.exec(validated.url.pathname);
    if (m?.[1] && !/^0+$/.test(m[1])) {
      return m[1];
    }
  }
  return undefined;
}

/**
 * Pure XML parser for official GigaViewer RSS 2.0 and Atom 1.0 feeds.
 * Uses cheerio XML mode (zero new dependencies), preserves up to 25-digit IDs as exact strings,
 * strictly validates same-site HTTPS links, and distinguishes valid empty feeds from broken/HTML responses.
 */
export function parseGigaViewerFeedXml(
  xml: string,
  options: ParseGigaViewerFeedOptions,
): GigaViewerParseResult {
  if (typeof xml !== 'string') {
    return {
      ok: false,
      code: 'parse_failed',
      message: 'GigaViewer Feed 响应正文不是文本',
    };
  }

  const trimmed = xml.replace(/^\uFEFF/, '').trim();
  if (trimmed.length === 0) {
    return {
      ok: false,
      code: 'parse_failed',
      message: 'GigaViewer Feed 返回空白内容，无法确认订阅结构',
    };
  }

  if (HTML_DOC_PREFIX_RE.test(trimmed)) {
    return {
      ok: false,
      code: 'parse_failed',
      message: 'GigaViewer 返回了 HTML 页面而非官方 RSS / Atom XML Feed',
    };
  }

  let $: CheerioAPI;
  try {
    $ = loadHtml(trimmed, { xml: true });
  } catch (err) {
    return {
      ok: false,
      code: 'parse_failed',
      message: `解析 GigaViewer XML 失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const rootContents = $.root().contents().toArray();
  for (const node of rootContents) {
    if (node.type === 'text' && node.data.trim().length > 0) {
      return {
        ok: false,
        code: 'parse_failed',
        message: 'GigaViewer 响应包含非 XML 顶层文本，无法按官方 Feed 解析',
      };
    }
  }

  const rootTags = getDirectChildElements($.root());
  if (rootTags.length !== 1) {
    return {
      ok: false,
      code: 'parse_failed',
      message: 'GigaViewer 响应缺少合法的单一 RSS / Atom XML 根元素',
    };
  }

  const rootNode = rootTags[0]!;
  const rootName = rootNode.name.toLowerCase();

  let format: GigaViewerFeedFormat;
  let container: ReturnType<CheerioAPI>;
  let rawItemNodes: CheerioNode[];

  if (rootName === 'rss') {
    if (!RSS_CLOSING_RE.test(trimmed) || !/<\/channel\s*>/i.test(trimmed)) {
      return {
        ok: false,
        code: 'parse_failed',
        message: 'GigaViewer RSS XML 不完整或被截断（缺少 </channel> 或 </rss> 闭合标签）',
      };
    }
    const channels = getDirectChildElements($(rootNode), ['channel']);
    if (channels.length === 0) {
      return {
        ok: false,
        code: 'parse_failed',
        message: 'GigaViewer RSS XML 缺少 <channel> 容器元素',
      };
    }
    format = 'rss';
    container = $(channels[0]!);
    rawItemNodes = getDirectChildElements(container, ['item']);
  } else if (rootName === 'feed') {
    if (!ATOM_CLOSING_RE.test(trimmed)) {
      return {
        ok: false,
        code: 'parse_failed',
        message: 'GigaViewer Atom XML 不完整或被截断（缺少 </feed> 闭合标签）',
      };
    }
    format = 'atom';
    container = $(rootNode);
    rawItemNodes = getDirectChildElements(container, ['entry']);
  } else {
    return {
      ok: false,
      code: 'parse_failed',
      message: `GigaViewer 响应根元素 <${rootNode.name}> 不是合法的 RSS (<rss>) 或 Atom (<feed>)`,
    };
  }

  const feedTitle = getDirectChildText($, container, ['title']) || undefined;
  const feedAuthor =
    format === 'atom'
      ? extractAtomAuthor($, container)
      : extractRssAuthor($, container);
  const feedSeriesTitle =
    options.queryKind === 'series_feed' && feedTitle
      ? extractSeriesTitleFromFeedTitle(feedTitle, options.siteConfig)
      : undefined;

  const feedLinkCandidates: string[] = [];
  if (format === 'atom') {
    const feedId = getDirectChildText($, container, ['id']);
    if (feedId) feedLinkCandidates.push(feedId);
    for (const linkEl of getDirectChildElements(container, ['link'])) {
      const href = (linkEl.attribs?.href ?? '').trim();
      if (href) feedLinkCandidates.push(href);
    }
  } else {
    const channelLink = getDirectChildText($, container, ['link']);
    if (channelLink) feedLinkCandidates.push(channelLink);
  }

  const resolvedSeriesId =
    options.seriesId ??
    extractSeriesIdFromFeedMeta(
      feedLinkCandidates,
      options.siteConfig,
      options.allowLoopbackForTests === true,
    );

  // Valid empty feed (<channel> or <feed> with 0 items/entries) -> empty list (NOT parse_failed).
  if (rawItemNodes.length === 0) {
    return {
      ok: true,
      format,
      ...(feedTitle ? { feedTitle } : {}),
      ...(feedSeriesTitle ? { seriesTitle: feedSeriesTitle } : {}),
      items: [],
      scannedCount: 0,
      rawItemCount: 0,
      skippedCount: 0,
      isEmpty: true,
    };
  }

  const normalizedKeyword = options.keyword
    ? normalizeForMatch(options.keyword)
    : '';
  const seenEpisodeIds = new Set<string>();
  const matchedItems: EntryItem[] = [];
  let validCount = 0;
  let skippedCount = 0;

  for (const node of rawItemNodes) {
    const el = $(node);
    const rawItemTitle = getDirectChildText($, el, ['title']);
    const rawLink =
      format === 'atom'
        ? extractAtomLink($, el)
        : getDirectChildText($, el, ['link']);
    const rawGuidOrId =
      format === 'atom'
        ? getDirectChildText($, el, ['id'])
        : getDirectChildText($, el, ['guid']);

    if (rawItemTitle.length === 0) {
      skippedCount += 1;
      continue;
    }

    const resolvedEpisode = resolveValidatedEpisode(
      rawLink,
      rawGuidOrId,
      options,
    );
    if (!resolvedEpisode) {
      skippedCount += 1;
      continue;
    }

    if (seenEpisodeIds.has(resolvedEpisode.episodeId)) {
      continue;
    }
    seenEpisodeIds.add(resolvedEpisode.episodeId);
    validCount += 1;

    const itemAuthor =
      (format === 'atom'
        ? extractAtomAuthor($, el)
        : extractRssAuthor($, el)) || feedAuthor;

    const rawDate =
      format === 'atom'
        ? getDirectChildText($, el, ['published', 'updated'])
        : getDirectChildText($, el, ['pubdate', 'dc:date', 'published', 'updated']);
    const publishedAt = normalizePublishedTimestamp(rawDate);

    const rawDescription =
      format === 'atom'
        ? getDirectChildText($, el, ['summary', 'content'])
        : getDirectChildText($, el, ['description', 'content:encoded']);
    const plainDescription = stripHtmlTags(rawDescription);

    const itemSeriesTitle =
      options.queryKind === 'series_feed'
        ? (feedSeriesTitle ?? extractSeriesTitleFromItemTitle(rawItemTitle))
        : extractSeriesTitleFromItemTitle(rawItemTitle);

    const finalTitle = composeEpisodeTitle(
      rawItemTitle,
      itemSeriesTitle,
      options.queryKind,
    );

    if (normalizedKeyword.length > 0) {
      const haystack = normalizeForMatch(
        [
          finalTitle,
          rawItemTitle,
          itemSeriesTitle ?? '',
          itemAuthor,
          plainDescription,
        ].join('\n'),
      );
      if (!haystack.includes(normalizedKeyword)) {
        continue;
      }
    }

    const metadata: JsonObject = {
      site: options.siteConfig.site,
      ...(itemSeriesTitle ? { series_title: itemSeriesTitle } : {}),
      ...(resolvedSeriesId ? { series_id: resolvedSeriesId } : {}),
      episode_id: resolvedEpisode.episodeId,
      unit_kind: 'chapter',
      ...(itemAuthor ? { author: itemAuthor } : {}),
      ...(publishedAt ? { published_at: publishedAt } : {}),
      url: resolvedEpisode.url,
    };

    const entry: EntryItem = {
      id: `gigaviewer:${options.siteConfig.site}:${resolvedEpisode.episodeId}`,
      ...(publishedAt ? { published: publishedAt } : {}),
      refs: [
        {
          id: 'main',
          title: finalTitle,
          metadata,
          key: resolvedEpisode.key,
        },
      ],
    };

    matchedItems.push(entry);
  }

  // Feed had <item>/<entry> elements, yet ZERO passed episode/allowlist validation -> structure broken/poisoned!
  if (validCount === 0) {
    return {
      ok: false,
      code: 'parse_failed',
      message: `GigaViewer Feed 包含 ${rawItemNodes.length} 条原始条目，但未能解析出任何符合当前站点白名单与 episode_id 契约的有效话次`,
    };
  }

  return {
    ok: true,
    format,
    ...(feedTitle ? { feedTitle } : {}),
    ...(feedSeriesTitle ? { seriesTitle: feedSeriesTitle } : {}),
    items: matchedItems,
    scannedCount: validCount,
    rawItemCount: rawItemNodes.length,
    skippedCount,
    isEmpty: matchedItems.length === 0,
  };
}
