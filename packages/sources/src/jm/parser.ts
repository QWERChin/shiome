import type { EntryItem, JsonObject } from '@shiome/shared';
import {
  cleanText,
  extractJmAlbumKey,
  hasAnySelector,
  loadHtml,
  resolveSafeUrl,
  type CheerioAPI,
} from '../shared/index.js';

export interface ParseJmListOptions {
  mirror: string;
  pageUrl: string;
  allowedHosts: readonly string[];
  allowLoopbackForTests?: boolean;
  queryKind: 'ranking' | 'catalog' | 'search';
  period?: string;
  rankOffset?: number;
}

export type JmParseResult =
  | {
      ok: true;
      items: EntryItem[];
      nextHref: string | null;
      isEmpty: boolean;
      totalCards: number;
    }
  | {
      ok: false;
      code: 'auth_required' | 'confirmation_required' | 'limited' | 'parse_failed';
      message: string;
    };

const ALBUM_PATH_RE = /^\/album\/(\d{3,10})(?:\/|$)/i;
const DATE_RE = /\b(\d{4}[-/]\d{2}[-/]\d{2}(?:\s+\d{2}:\d{2})?)\b/;

const CARD_SELECTORS = [
  '.list-col',
  '.thumb-overlay-albums',
  '.album-card',
  'article.album-item',
  '.comic-item',
] as const;

const LIST_SHELL_SELECTORS = [
  '.albums-list',
  '.list-col',
  '.thumb-overlay-albums',
  '.p-b-15',
  '.row.m-0',
  '#wrapper',
  '.search-results',
  '.album-list-container',
  'form[action*="/search"]',
  '.panel-body',
  'main',
] as const;

const EMPTY_LIST_RE =
  /(?:沒有找到相關漫畫|没有找到相关漫画|沒有找到任何結果|没有找到任何结果|查無此漫畫|查无此漫画|查無結果|查无结果|暫無資料|暂无数据|暫無相關作品|暂无相关作品|目前沒有漫畫|目前没有漫画|no albums? found|no results? found|0\s+results)/i;

const CLOUDFLARE_RE =
  /(?:just a moment\.\.\.|attention required!\s*\|\s*cloudflare|cf-browser-verification|_cf_chl_opt|cdn-cgi\/challenge-platform|checking your browser before accessing)/i;

const JM_AGE_GATE_TITLE_RE =
  /<title[^>]*>[^<]*(?:age\s*(?:check|verification|gate)|over\s*18|年齢確認|年齡確認|年龄确认|未滿\s*18|未满\s*18|成人(?:內容|内容)?警告)[^<]*<\/title>/i;

const JM_AGE_GATE_BODY_RE =
  /(?:請確認您已(?:年)?滿\s*18\s*歲|请确认您已(?:年)?满\s*18\s*(?:周)?岁|未滿\s*18\s*歲(?:請勿|禁止)|未满\s*18\s*(?:周)?岁(?:请勿|禁止)|本網站包含成人內容|本网站包含成人内容|are you (?:at least )?18 years|over\s*18\s*only[\s\S]{0,160}(?:enter|confirm|agree))/i;

const JM_CAPTCHA_RE =
  /(?:g-recaptcha|h-captcha|hcaptcha\.com\/1\/api\.js|recaptcha\/api\.js|geetest|captcha[_-]?verify|人機驗證|人机验证|安全驗證|安全验证|請完成驗證|请完成验证|請輸入驗證碼|请输入验证码)/i;

const JM_LOGIN_WALL_TITLE_RE =
  /<title[^>]*>[^<]*(?:會員登入|会员登录|用戶登入|用户登录|登入|登录|sign\s*in|log\s*in)[^<]*<\/title>/i;

const JM_LOGIN_WALL_BODY_RE =
  /(?:請先登入|请先登录|需要登入|需要登录|會員專屬|会员专属|登入後查看|登录后查看|you must be logged in|please log in|login required)/i;

function extractNextHref($: CheerioAPI): string | null {
  const direct = $(
    '.pagination a.prevnext[href], .pagination a[rel="next"][href], a[rel="next"][href]',
  )
    .first()
    .attr('href');
  if (direct && direct.trim().length > 0) {
    return direct.trim();
  }

  const paginationLinks = $('.pagination a[href], ul.pagination a[href]');
  for (let i = 0; i < paginationLinks.length; i += 1) {
    const link = paginationLinks.eq(i);
    if (link.closest('li.disabled').length > 0) {
      continue;
    }
    const text = cleanText(link.text());
    if (
      text === '»' ||
      text === '>' ||
      text === '›' ||
      text === '下一頁' ||
      text === '下一页' ||
      /^next(?:\s*[>»])?$/i.test(text)
    ) {
      const href = link.attr('href')?.trim();
      if (href) {
        return href;
      }
    }
  }

  const activeNext = $(
    '.pagination li.active + li:not(.disabled) a[href]',
  )
    .first()
    .attr('href')
    ?.trim();
  if (activeNext) {
    return activeNext;
  }

  return null;
}

function extractTags(card: ReturnType<CheerioAPI>): string[] {
  const tags: string[] = [];
  const seen = new Set<string>();
  const nodes = card.find('.tags a, .tag-list a, a.tag');
  for (let i = 0; i < nodes.length; i += 1) {
    const tag = cleanText(nodes.eq(i).text()).replace(/^#+/, '');
    if (tag.length === 0 || tag.length > 50) {
      continue;
    }
    const key = tag.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      tags.push(tag);
      if (tags.length >= 30) {
        break;
      }
    }
  }
  return tags;
}

function extractAuthor(card: ReturnType<CheerioAPI>): string | undefined {
  const explicit = cleanText(
    card.find('.author, [data-author]').first().text(),
  );
  if (explicit) {
    return explicit;
  }

  const truncateAnchors = card.find('.title-truncate a[href*="/search/"]');
  for (let i = 0; i < truncateAnchors.length; i += 1) {
    const el = truncateAnchors.eq(i);
    if (el.closest('.tags').length > 0) {
      continue;
    }
    const text = cleanText(el.text());
    if (text.length > 0) {
      return text;
    }
  }

  return undefined;
}

function extractPublished(card: ReturnType<CheerioAPI>): string | undefined {
  const raw = cleanText(
    card.find('.date, .update-time, time').first().text(),
  );
  const match = DATE_RE.exec(raw);
  if (match?.[1]) {
    return match[1].replace(/\//g, '-');
  }
  return undefined;
}

function parseSingleAlbumCard(
  card: ReturnType<CheerioAPI>,
  options: ParseJmListOptions,
  rankIndex: number,
): { entry: EntryItem; albumId: string } | null {
  const link = card.find('a[href*="/album/"]').first();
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

  const pathMatch = ALBUM_PATH_RE.exec(parsedUrl.pathname);
  if (!pathMatch?.[1]) {
    return null;
  }

  const workKey = extractJmAlbumKey(pathMatch[1]);
  if (!workKey) {
    return null;
  }

  const albumId = workKey.value;
  const title =
    cleanText(card.find('.video-title').first().text()) ||
    cleanText(
      card.find('.album-title, .title-truncate.title, h3, h4').first().text(),
    ) ||
    cleanText(link.attr('title')) ||
    cleanText(card.find('img[title]').first().attr('title')) ||
    cleanText(card.find('img[alt]').first().attr('alt')) ||
    cleanText(link.text());

  if (title.length === 0) {
    return null;
  }

  const category =
    cleanText(
      card.find('.category-icon div, .label-category, .category').first().text(),
    ) || undefined;
  const author = extractAuthor(card);
  const tags = extractTags(card);
  const published = extractPublished(card);

  const explicitRankText = cleanText(card.find('.rank-badge, .rank').first().text());
  const explicitRankMatch = /^#?(\d{1,5})$/.exec(explicitRankText);
  const rank =
    options.queryKind === 'ranking'
      ? explicitRankMatch?.[1]
        ? Number(explicitRankMatch[1])
        : (options.rankOffset ?? 0) + rankIndex + 1
      : undefined;

  const metadata: JsonObject = {
    album_id: albumId,
    mirror: options.mirror,
    query_kind: options.queryKind,
    ...(options.period ? { period: options.period } : {}),
    ...(category ? { category } : {}),
    ...(author ? { author } : {}),
    ...(tags.length > 0 ? { tags } : {}),
    ...(rank !== undefined ? { rank } : {}),
  };

  const entry: EntryItem = {
    id: `jm:album:${albumId}`,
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

  return { entry, albumId };
}

/**
 * Pure public Web HTML parser for 18comic / JM ranking, catalog, and search pages.
 * NEVER uses private mobile API encryption/signing, NEVER bypasses challenges.
 */
export function parseJmListHtml(
  html: string,
  options: ParseJmListOptions,
): JmParseResult {
  const sample = html.slice(0, 65_536);

  if (CLOUDFLARE_RE.test(sample)) {
    return {
      ok: false,
      code: 'limited',
      message: '18comic / JM 触发 Cloudflare 反爬验证页面，访问受限（不会自动绕过）',
    };
  }

  let $: CheerioAPI;
  try {
    $ = loadHtml(html);
  } catch (err) {
    return {
      ok: false,
      code: 'parse_failed',
      message: `解析 JM HTML 失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }

  let cards = $(CARD_SELECTORS[0]);
  for (const selector of CARD_SELECTORS) {
    const matched = $(selector);
    if (matched.length > 0) {
      cards = matched;
      break;
    }
  }

  const items: EntryItem[] = [];
  const seenAlbumIds = new Set<string>();
  const candidateCount = cards.length;

  for (let i = 0; i < cards.length; i += 1) {
    const parsed = parseSingleAlbumCard(cards.eq(i), options, items.length);
    if (parsed && !seenAlbumIds.has(parsed.albumId)) {
      seenAlbumIds.add(parsed.albumId);
      items.push(parsed.entry);
    }
  }

  if (items.length === 0) {
    const visibleText = cleanText($('body').text() || html);
    const hasPasswordInput = $('input[type="password"]').length > 0;

    if (
      (JM_LOGIN_WALL_TITLE_RE.test(sample) && hasPasswordInput) ||
      (hasPasswordInput && JM_LOGIN_WALL_BODY_RE.test(visibleText)) ||
      (candidateCount === 0 && JM_LOGIN_WALL_BODY_RE.test(visibleText))
    ) {
      return {
        ok: false,
        code: 'auth_required',
        message: '18comic / JM 返回登录墙页面，公开只读来源不会绕过登录限制',
      };
    }

    if (JM_AGE_GATE_TITLE_RE.test(sample) || JM_AGE_GATE_BODY_RE.test(visibleText)) {
      return {
        ok: false,
        code: 'confirmation_required',
        message: '18comic / JM 返回年龄确认页，需要人工确认（Shiome 不会自动绕过）',
      };
    }

    if (JM_CAPTCHA_RE.test(sample) && html.length < 32_768) {
      return {
        ok: false,
        code: 'confirmation_required',
        message: '18comic / JM 要求完成人机验证码确认（Shiome 不会自动绕过）',
      };
    }

    if (candidateCount > 0) {
      return {
        ok: false,
        code: 'parse_failed',
        message: `检测到 ${candidateCount} 个作品卡片但未能解析出有效专辑 ID 或标题，页面结构可能已变化`,
      };
    }

    const hasListShell = hasAnySelector($, LIST_SHELL_SELECTORS);
    if (hasListShell && EMPTY_LIST_RE.test(visibleText)) {
      return {
        ok: true,
        items: [],
        nextHref: null,
        isEmpty: true,
        totalCards: 0,
      };
    }

    return {
      ok: false,
      code: 'parse_failed',
      message: hasListShell
        ? '列表容器存在但未发现作品条目且缺少明确空列表提示，无法确认查询结果'
        : '页面缺少已知 18comic / JM 作品列表结构与空结果提示，页面可能已改版',
    };
  }

  return {
    ok: true,
    items,
    nextHref: extractNextHref($),
    isEmpty: false,
    totalCards: candidateCount,
  };
}
