import type { EntryItem, JsonObject } from '@shiome/shared';
import {
  cleanText,
  extractEhentaiGalleryKey,
  hasAnySelector,
  loadHtml,
  resolveSafeUrl,
  type CheerioAPI,
} from '../shared/index.js';

export interface ParseEhentaiListOptions {
  sourceId: 'ehentai' | 'exhentai';
  canonicalHost: 'e-hentai.org' | 'exhentai.org';
  pageUrl: string;
  allowedHosts: readonly string[];
  allowLoopbackForTests?: boolean;
  isToplist?: boolean;
}

export type EhentaiParseResult =
  | {
      ok: true;
      items: EntryItem[];
      nextHref: string | null;
      isEmpty: boolean;
      totalRows: number;
    }
  | {
      ok: false;
      code: 'auth_required' | 'confirmation_required' | 'limited' | 'parse_failed';
      message: string;
      retryAfterSeconds?: number;
    };

const GALLERY_PATH_RE = /^\/g\/(\d{1,12})(?:\/[0-9a-z]{6,20})?\/?$/i;
const DATE_RE = /\b(\d{4}-\d{2}-\d{2}(?:\s+\d{2}:\d{2})?)\b/;
const PAGES_RE = /^(\d{1,6})\s+pages?$/i;
const RANK_HEADER_RE = /^(?:#|rank|pos(?:ition)?|no\.?|名次|排名)$/i;
const RANK_CELL_RE =
  /^(?:(?:rank|no\.?)\s*#?\s*|#?\s*)(\d{1,3}(?:,\d{3})*|\d{1,6})(?:\.|st|nd|rd|th)?$/i;
const EXPLICIT_MARKED_RANK_RE =
  /^(?:(?:rank|no\.?)\s*#?\s*|#\s*)(\d{1,3}(?:,\d{3})*|\d{1,6})\.?$/i;
const MAX_VALID_TOPLIST_RANK = 100_000;

const LIST_SHELL_SELECTORS = [
  'table.itg',
  'div.itg',
  'div.itg.gld',
  'div.ido',
  'div.idi',
  'div.searchnav',
  '#searchbox',
  'p.ip',
  'table.ptt',
  'div#toppane',
  'form[action*="favorites.php"]',
  'form[action*="watched"]',
] as const;

const EMPTY_LIST_RE =
  /(?:no unfiltered results(?:\s+in this page range)?|no hits found|no galleries found|showing\s+0\s+results|found\s+0\s+results|you do not(?:\s+currently)?\s+have any favorites|no favorites(?:\s+found)?|you do not(?:\s+currently)?\s+have any watched (?:tags|galleries)|you are not(?:\s+currently)?\s+watching any tags|you have not added any watched tags|no watched (?:galleries|tags)|there are no galleries|no matching galleries)/i;

const EH_BAN_RE =
  /(?:(?:your|this)\s+ip\s+address\s+has\s+been\s+temporarily\s+banned|you\s+are\s+opening\s+pages\s+too\s+fast|excessive\s+(?:pageloads|request\s+rate)|the\s+ban\s+expires\s+in\s+\d+)/i;

const EH_CONTENT_WARNING_RE =
  /(?:content warning[\s\S]{0,400}(?:never warn me again|view gallery)|offensive for everyone[\s\S]{0,300}view gallery)/i;

const EXHENTAI_AUTH_DENIED_RE =
  /(?:you must be logged in|please log in|login required|your account does not have access|you do not have permission to view|key missing,\s*or incorrect key provided|not logged in|this page requires you to log on)/i;

const MAX_BAN_RETRY_SECONDS = 86400 * 7;

function formatBanDurationZh(totalSeconds: number): string {
  const safe = Math.max(1, Math.floor(totalSeconds));
  const days = Math.floor(safe / 86400);
  const hours = Math.floor((safe % 86400) / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const seconds = safe % 60;
  const parts: string[] = [];
  if (days > 0) parts.push(`${days} 天`);
  if (hours > 0) parts.push(`${hours} 小时`);
  if (minutes > 0) parts.push(`${minutes} 分钟`);
  if (seconds > 0 && days === 0) parts.push(`${seconds} 秒`);
  return parts.length > 0 ? parts.join(' ') : `${safe} 秒`;
}

function parseBanRetrySeconds(text: string): number | undefined {
  const match =
    /ban\s+expires\s+in\s+(?:(\d+)\s+days?)?(?:\s*(?:,\s*)?(?:and\s+)?(\d+)\s+hours?)?(?:\s*(?:,\s*)?(?:and\s+)?(\d+)\s+minutes?)?(?:\s*(?:,\s*)?(?:and\s+)?(\d+)\s+seconds?)?/i.exec(
      text,
    );
  if (!match) {
    return undefined;
  }
  const days = match[1] ? Number(match[1]) : 0;
  const hours = match[2] ? Number(match[2]) : 0;
  const mins = match[3] ? Number(match[3]) : 0;
  const secs = match[4] ? Number(match[4]) : 0;
  const total = days * 86400 + hours * 3600 + mins * 60 + secs;
  return Number.isFinite(total) && total > 0
    ? Math.min(total, MAX_BAN_RETRY_SECONDS)
    : undefined;
}

function extractNextHref($: CheerioAPI): string | null {
  const modernNext = $('a#dnext[href], a#unext[href]').first().attr('href');
  if (modernNext && modernNext.trim().length > 0) {
    return modernNext.trim();
  }

  const relNext = $('a[rel="next"][href]').first().attr('href');
  if (relNext && relNext.trim().length > 0) {
    return relNext.trim();
  }

  // Legacy / toplist pagination table (table.ptt)
  const pttLinks = $('table.ptt td a[href]');
  for (let i = 0; i < pttLinks.length; i += 1) {
    const el = pttLinks.eq(i);
    const label = cleanText(el.text());
    if (
      label === '>' ||
      label === '›' ||
      label === '»' ||
      /^next(?:\s*>)?$/i.test(label)
    ) {
      const href = el.attr('href')?.trim();
      if (href) {
        return href;
      }
    }
  }

  // Fallback for table.ptt: active page cell (.ptds) followed by an active link cell
  const nextSiblingHref = $('table.ptt td.ptds')
    .first()
    .next('td:not(.ptdd)')
    .find('a[href]')
    .first()
    .attr('href')
    ?.trim();
  if (nextSiblingHref) {
    return nextSiblingHref;
  }

  return null;
}

function extractPublishedDate($: CheerioAPI, container: ReturnType<CheerioAPI>): string | undefined {
  const postedText = cleanText(container.find('[id^="posted_"]').first().text());
  const postedMatch = DATE_RE.exec(postedText);
  if (postedMatch?.[1]) {
    return postedMatch[1];
  }

  const dateCandidates = container.find('td.gl2c, td.gl2m, td.gl2e, td, .gl5t div');
  for (let i = 0; i < dateCandidates.length; i += 1) {
    const text = cleanText(dateCandidates.eq(i).text());
    if (text.length > 0 && text.length <= 40) {
      const m = DATE_RE.exec(text);
      if (m?.[1]) {
        return m[1];
      }
    }
  }
  return undefined;
}

function extractPagesCount(container: ReturnType<CheerioAPI>): number | undefined {
  const candidates = container.find('div, td, span');
  for (let i = 0; i < candidates.length; i += 1) {
    const el = candidates.eq(i);
    if (el.children().length > 0) {
      continue;
    }
    const text = cleanText(el.text());
    const match = PAGES_RE.exec(text);
    if (match?.[1]) {
      const num = Number(match[1]);
      if (Number.isInteger(num) && num >= 0) {
        return num;
      }
    }
  }
  return undefined;
}

function extractTags(container: ReturnType<CheerioAPI>): string[] {
  const tags: string[] = [];
  const seen = new Set<string>();
  const tagNodes = container.find('.gt, .gtl, .gtw');
  for (let i = 0; i < tagNodes.length; i += 1) {
    const node = tagNodes.eq(i);
    const rawTitle = cleanText(node.attr('title'));
    const rawText = cleanText(node.text());
    const value = rawTitle.length > 0 ? rawTitle : rawText;
    if (value.length === 0 || value.length > 80) {
      continue;
    }
    const dedup = value.toLowerCase();
    if (!seen.has(dedup)) {
      seen.add(dedup);
      tags.push(value);
      if (tags.length >= 50) {
        break;
      }
    }
  }
  return tags;
}

function parseRankText(
  raw: string | undefined,
  requireExplicitMarker: boolean,
): number | undefined {
  const cleaned = cleanText(raw);
  if (cleaned.length === 0 || cleaned.length > 24) {
    return undefined;
  }
  const match = (requireExplicitMarker ? EXPLICIT_MARKED_RANK_RE : RANK_CELL_RE).exec(
    cleaned,
  );
  if (!match?.[1]) {
    return undefined;
  }
  const rank = Number(match[1].replace(/,/g, ''));
  if (Number.isInteger(rank) && rank >= 1 && rank <= MAX_VALID_TOPLIST_RANK) {
    return rank;
  }
  return undefined;
}

function findRankColumnIndex(table: ReturnType<CheerioAPI>): number | null {
  const headerRows = table.children('thead').children('tr');
  let headerRow = headerRows.length > 0 ? headerRows.first() : null;

  if (!headerRow) {
    const bodyRows =
      table.children('tbody').length > 0
        ? table.children('tbody').children('tr')
        : table.children('tr');
    for (let i = 0; i < bodyRows.length; i += 1) {
      const candidate = bodyRows.eq(i);
      if (candidate.children('th').length > 0 && candidate.children('td').length === 0) {
        headerRow = candidate;
        break;
      }
    }
  }

  if (!headerRow) {
    return null;
  }

  const thCells = headerRow.children('th');
  for (let i = 0; i < thCells.length; i += 1) {
    const th = thCells.eq(i);
    const label = cleanText(th.text());
    const className = th.attr('class') ?? '';
    if (RANK_HEADER_RE.test(label) || /\b(?:glrank|rank)\b/i.test(className)) {
      return i;
    }
  }

  return null;
}

function isNonRankMetadataCell(cell: ReturnType<CheerioAPI>): boolean {
  if (
    cell.find('a[href*="/g/"], a[href*="/uploader/"], [id^="posted_"], .cn, .cs, .gt, .gtl, .gtw')
      .length > 0
  ) {
    return true;
  }
  const cls = cell.attr('class') ?? '';
  if (/\b(?:glcat|glname|gl1c|gl2c|gl3c|gl4c|gl1m|gl2m|gl3m|gl4m|gl5m|gl1e|gl2e|gl3e|gl4e)\b/i.test(cls)) {
    return true;
  }
  if (PAGES_RE.test(cleanText(cell.text()))) {
    return true;
  }
  return false;
}

/**
 * Extracts an explicit toplist rank ONLY when the row contains an unmistakable
 * rank attribute/class, a header-identified rank column, a clean leading rank cell,
 * or an explicit `#<n>` / `Rank <n>` cell.
 * NEVER fabricates rank from row indices and NEVER returns rank on non-toplist pages.
 */
function extractRank(
  container: ReturnType<CheerioAPI>,
  isToplist: boolean,
  rankColumnIndex: number | null,
): number | undefined {
  if (!isToplist) {
    return undefined;
  }

  // 1. Explicit data-rank attribute on row or descendant
  const dataRank =
    container.attr('data-rank') ??
    container.find('[data-rank]').first().attr('data-rank');
  const fromAttr = parseRankText(dataRank, false);
  if (fromAttr !== undefined) {
    return fromAttr;
  }

  // 2. Explicit rank class element (.glrank, .rank, .toplist-rank, etc.)
  const explicitRankNodes = container.find(
    '.glrank, .toplist-rank, .rank, td[class*="rank"], div[class*="rank"], span[class*="rank"]',
  );
  for (let i = 0; i < explicitRankNodes.length; i += 1) {
    const node = explicitRankNodes.eq(i);
    if (node.find('a[href*="/g/"]').length > 0) {
      continue;
    }
    const parsed = parseRankText(node.text(), false);
    if (parsed !== undefined) {
      return parsed;
    }
  }

  const tdCells = container.children('td');

  // 3. Header-identified rank column (e.g. <th>Rank</th> or <th>#</th>)
  if (rankColumnIndex !== null && rankColumnIndex >= 0 && rankColumnIndex < tdCells.length) {
    const rankTd = tdCells.eq(rankColumnIndex);
    if (
      rankTd.find('a[href*="/g/"], a[href*="/uploader/"], [id^="posted_"]').length === 0
    ) {
      const parsed = parseRankText(rankTd.text(), false);
      if (parsed !== undefined) {
        return parsed;
      }
    }
  }

  // 4. Clean leading rank cell (only when table header didn't designate another rank column)
  if (rankColumnIndex === null && tdCells.length > 0) {
    const firstTd = tdCells.first();
    if (!isNonRankMetadataCell(firstTd)) {
      const parsed = parseRankText(firstTd.text(), false);
      if (parsed !== undefined) {
        return parsed;
      }
    } else if (firstTd.find('a[href*="/g/"]').length === 0) {
      // Allow an explicit `#<n>` / `Rank <n>` badge sharing the first cell with a category badge
      const badgeCandidates = firstTd.find('div, span, b, strong');
      for (let i = 0; i < badgeCandidates.length; i += 1) {
        const badge = badgeCandidates.eq(i);
        if (
          badge.children().length > 0 ||
          badge.hasClass('cn') ||
          badge.hasClass('cs') ||
          badge.hasClass('gt') ||
          badge.hasClass('gtl') ||
          badge.hasClass('gtw')
        ) {
          continue;
        }
        const parsed = parseRankText(badge.text(), true);
        if (parsed !== undefined) {
          return parsed;
        }
      }
    }
  }

  // 5. Fallback for dedicated non-metadata cells that carry an explicit `#<n>` / `Rank <n>` marker
  if (rankColumnIndex === null) {
    for (let i = 0; i < tdCells.length; i += 1) {
      const cell = tdCells.eq(i);
      if (isNonRankMetadataCell(cell)) {
        continue;
      }
      const parsed = parseRankText(cell.text(), true);
      if (parsed !== undefined) {
        return parsed;
      }
    }
  }

  return undefined;
}

function parseSingleGalleryNode(
  $: CheerioAPI,
  node: ReturnType<CheerioAPI>,
  options: ParseEhentaiListOptions,
  rankColumnIndex: number | null,
): { entry: EntryItem; gid: string } | null {
  // Prefer the title link (.glname / .glink) so Extended layout (table.itg.glte)
  // doesn't pick the image-only thumbnail anchor first.
  let link = node.find('.glname a[href*="/g/"]').first();
  if (link.length === 0) {
    const allLinks = node.find('a[href*="/g/"]');
    for (let i = 0; i < allLinks.length; i += 1) {
      const candidate = allLinks.eq(i);
      if (
        candidate.find('.glink').length > 0 ||
        cleanText(candidate.text()).length > 0
      ) {
        link = candidate;
        break;
      }
    }
    if (link.length === 0) {
      link = allLinks.first();
    }
  }
  if (link.length === 0) {
    return null;
  }

  const rawHref = link.attr('href');
  const resolved = resolveSafeUrl(rawHref, options.pageUrl, options.allowedHosts, {
    allowLoopbackForTests: options.allowLoopbackForTests,
  });
  if (!resolved) {
    return null;
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(resolved);
  } catch {
    return null;
  }

  if (!GALLERY_PATH_RE.test(parsedUrl.pathname)) {
    return null;
  }

  // Canonicalize host for extractEhentaiGalleryKey (also works under loopback test URLs)
  // while ALWAYS stripping the 10-char gallery access token.
  const workKey = extractEhentaiGalleryKey(
    `https://${options.canonicalHost}${parsedUrl.pathname}`,
  );
  if (!workKey) {
    return null;
  }

  const gid = workKey.value;
  const title =
    cleanText(node.find('.glink').first().text()) ||
    cleanText(link.text()) ||
    cleanText(link.attr('title')) ||
    cleanText(node.find('img[alt]').first().attr('alt'));

  if (title.length === 0) {
    return null;
  }

  const category =
    cleanText(node.find('.cn, .cs').first().text()) ||
    cleanText(node.find('td.gl1c, td.gl1m').first().text()) ||
    undefined;
  const published = extractPublishedDate($, node);
  const uploader =
    cleanText(node.find('a[href*="/uploader/"]').first().text()) || undefined;
  const pages = extractPagesCount(node);
  const tags = extractTags(node);
  const rank = extractRank(node, options.isToplist === true, rankColumnIndex);

  // Strict privacy/safety rule: NEVER write gallery access token or tokenized URL into metadata or key.
  const metadata: JsonObject = {
    gid,
    site: options.sourceId,
    ...(category ? { category } : {}),
    ...(uploader ? { uploader } : {}),
    ...(pages !== undefined ? { pages } : {}),
    ...(tags.length > 0 ? { tags } : {}),
    ...(rank !== undefined ? { rank } : {}),
  };

  const entry: EntryItem = {
    id: `${options.sourceId}:g:${gid}`,
    ...(published ? { published } : {}),
    refs: [
      {
        id: 'main',
        title,
        metadata,
        key: workKey,
      },
    ],
  };

  return { entry, gid };
}

/**
 * Pure HTML list parser for E-Hentai and ExHentai.
 * Supports Compact (table.itg.gltc), Minimal/Minimal+ (table.itg.gltm),
 * Extended (table.itg.glte), Thumbnail (div.itg.gld), and Toplist (table.itg).
 * Zero gdata POST calls or detail-page requests.
 */
export function parseEhentaiListHtml(
  html: string,
  options: ParseEhentaiListOptions,
): EhentaiParseResult {
  const sample = html.slice(0, 65_536);

  if (EH_BAN_RE.test(sample)) {
    const retryAfterSeconds = parseBanRetrySeconds(sample);
    return {
      ok: false,
      code: 'limited',
      message:
        retryAfterSeconds !== undefined
          ? `站点返回 IP 临时封禁或访问频率过高提示，预计 ${formatBanDurationZh(retryAfterSeconds)} 后解封`
          : '站点返回 IP 临时封禁或访问频率过高提示，请稍后再试',
      ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
    };
  }

  if (EH_CONTENT_WARNING_RE.test(sample)) {
    return {
      ok: false,
      code: 'confirmation_required',
      message: '站点返回内容警告确认页，需要人工确认（Shiome 不会自动绕过）',
    };
  }

  let $: CheerioAPI;
  try {
    $ = loadHtml(html);
  } catch (err) {
    return {
      ok: false,
      code: 'parse_failed',
      message: `解析 HTML 失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const items: EntryItem[] = [];
  const seenGids = new Set<string>();
  let candidateCount = 0;

  const tables = $('table.itg');
  const thumbGrids = $('div.itg.gld');

  if (tables.length > 0) {
    for (let t = 0; t < tables.length; t += 1) {
      const table = tables.eq(t);
      const rankColumnIndex = options.isToplist === true
        ? findRankColumnIndex(table)
        : null;
      const rows = table.children('tbody').length > 0
        ? table.children('tbody').children('tr')
        : table.children('tr');

      for (let r = 0; r < rows.length; r += 1) {
        const row = rows.eq(r);
        const tdCells = row.children('td');
        if (tdCells.length === 0) {
          // Header row (<th>) or empty structural row
          continue;
        }
        const hasContent =
          cleanText(row.text()).length > 0 ||
          row.find('a, img').length > 0;
        if (!hasContent) {
          continue;
        }
        // Check if this single-cell row is an inline empty-results notice
        if (
          tdCells.length === 1 &&
          row.find('a[href*="/g/"]').length === 0 &&
          EMPTY_LIST_RE.test(cleanText(row.text()))
        ) {
          continue;
        }

        candidateCount += 1;
        const parsed = parseSingleGalleryNode($, row, options, rankColumnIndex);
        if (parsed && !seenGids.has(parsed.gid)) {
          seenGids.add(parsed.gid);
          items.push(parsed.entry);
        }
      }
    }
  } else if (thumbGrids.length > 0) {
    const cards = thumbGrids.find('> div.gl1t');
    for (let i = 0; i < cards.length; i += 1) {
      const card = cards.eq(i);
      candidateCount += 1;
      const parsed = parseSingleGalleryNode($, card, options, null);
      if (parsed && !seenGids.has(parsed.gid)) {
        seenGids.add(parsed.gid);
        items.push(parsed.entry);
      }
    }
  }

  if (items.length === 0) {
    const visibleText = cleanText($('body').text() || html);

    if (
      candidateCount === 0 &&
      EXHENTAI_AUTH_DENIED_RE.test(visibleText)
    ) {
      return {
        ok: false,
        code: 'auth_required',
        message: '站点明确提示未登录或缺少访问权限，需要重新授权账号',
      };
    }

    if (candidateCount > 0) {
      return {
        ok: false,
        code: 'parse_failed',
        message: `检测到 ${candidateCount} 条列表候选记录但未能解析出有效画廊，页面结构可能已变更`,
      };
    }

    const hasListShell = hasAnySelector($, LIST_SHELL_SELECTORS);
    if (hasListShell && EMPTY_LIST_RE.test(visibleText)) {
      return {
        ok: true,
        items: [],
        nextHref: null,
        isEmpty: true,
        totalRows: 0,
      };
    }

    return {
      ok: false,
      code: 'parse_failed',
      message: hasListShell
        ? '列表容器存在但未发现画廊条目且缺少明确空列表提示，无法确认查询结果'
        : '页面缺少已知画廊列表容器与空结果提示，站点结构可能已变化',
    };
  }

  return {
    ok: true,
    items,
    nextHref: extractNextHref($),
    isEmpty: false,
    totalRows: candidateCount,
  };
}
