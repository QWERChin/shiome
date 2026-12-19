import {
  validateQueryParams,
  type EntryItem,
  type JsonObject,
  type RefreshError,
  type WorkKey,
} from '@shiome/shared';
import {
  cleanText,
  loadHtml,
  normalizeAvKey,
  resolveSafeUrl,
  type CheerioAPI,
  type SafeHttpResponse,
} from '../shared/index.js';
import { JAVMENU_SOURCE_DESCRIPTOR } from './descriptor.js';

export type JavMenuCategory = 'censored' | 'uncensored';
export type JavMenuRankPeriod = 'day' | 'week' | 'month';

export type JavMenuValidatedQuery =
  | {
      kind: 'ranking';
      category: JavMenuCategory;
      period: JavMenuRankPeriod;
      limitPages: number;
    }
  | {
      kind: 'latest';
      category: JavMenuCategory;
      limitPages: number;
    }
  | {
      kind: 'search';
      keyword: string;
      limitPages: number;
    };

export interface JavMenuParsedPage {
  items: EntryItem[];
  scanned: number;
  hasNext: boolean;
  isExplicitEmpty: boolean;
  filteredOutCount: number;
}

export type JavMenuParseResult =
  | { ok: true; page: JavMenuParsedPage }
  | { ok: false; error: RefreshError };

interface ExtractedJavMenuCard {
  entry: EntryItem;
  code: string;
  slug: string;
  title: string;
  key: WorkKey | null;
  actors: string[];
  tags: string[];
  isRecommendationSection: boolean;
}

const VALID_CATEGORIES = new Set<JavMenuCategory>(['censored', 'uncensored']);
const VALID_PERIODS = new Set<JavMenuRankPeriod>(['day', 'week', 'month']);
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const DATE_EXTRACT_RE = /\b(\d{4}-\d{2}-\d{2})\b/;
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
const EXPLICIT_RANK_RE = /^(?:#|no\.?\s*|第)?([1-9]\d{0,4})(?:名|位)?$/i;
const VIDEO_PATH_RE = /^\/(?:(?:zh|en|ja)\/)?([A-Za-z0-9][A-Za-z0-9._-]{1,63})\/?$/i;

const NON_VIDEO_SLUGS = new Set([
  'rank',
  'ranking',
  'rankings',
  'search',
  'filter',
  'censored',
  'uncensored',
  'western',
  'fc2',
  'genre',
  'genres',
  'actress',
  'actresses',
  'actor',
  'actors',
  'studio',
  'studios',
  'series',
  'maker',
  'makers',
  'label',
  'labels',
  'tag',
  'tags',
  'login',
  'signin',
  'register',
  'about',
  'contact',
  'privacy',
  'terms',
  'dmca',
  'age-check',
  'over18',
  'page',
  'videos',
  'hot',
  'latest',
  'new',
  'top',
  'index',
  'zh',
  'en',
  'ja',
]);

const JAVMENU_AGE_GATE_PATH_RE =
  /(?:\/age[_-]?check|\/over18|\/adult[_-]?confirm|\/verify[_-]?age|[?&]over18=)/i;

const JAVMENU_AGE_GATE_TEXT_RE =
  /(?:未滿\s*18\s*歲|未满\s*18\s*岁|已滿\s*18\s*歲|已满\s*18\s*岁|年滿\s*18\s*歲|年满\s*18\s*岁|年龄确认|年齡確認|成人確認|成人确认|age\s*(?:check|verification|gate)|are\s+you\s+(?:at\s+least\s+)?18|over\s*18\s*(?:only|confirm))/i;

const JAVMENU_EMPTY_TEXT_RE =
  /(?:沒有找到|没有找到|無相關結果|无相关结果|暫無影片|暂无影片|暫無資料|暂无资料|暫無內容|暂无内容|未找到相关|未找到相關|没有匹配|沒有匹配|no\s+results?\s+found|no\s+videos?\s+found|nothing\s+found|0\s*(?:條|条|个|個)?\s*(?:結果|结果|影片))/i;

const RECOMMEND_HEADING_RE =
  /(?:最新推荐|最新推薦|猜你喜欢|猜你喜歡|热门推荐|熱門推薦|推荐影片|推薦影片|相关推荐|相關推薦|最新影片|最新上架|recommended|latest\s+videos|latest\s+releases|you\s+may\s+like|popular\s+videos)/i;

const NEXT_LABEL_RE = /^(?:下一頁|下一页|next|›|»)$/i;

export function validateJavMenuQueryParams(
  kind: string,
  params: Record<string, unknown> | null | undefined,
):
  | { ok: true; value: JavMenuValidatedQuery }
  | { ok: false; error: RefreshError } {
  const queryDesc = JAVMENU_SOURCE_DESCRIPTOR.queries.find(
    (q) => q.kind === kind,
  );
  if (!queryDesc) {
    return {
      ok: false,
      error: {
        type: 'error',
        code: 'invalid_query',
        scope: 'query',
        message: `JavMenu 不支持查询类型：${kind}`,
      },
    };
  }

  const validation = validateQueryParams(queryDesc, params);
  if (!validation.ok) {
    return {
      ok: false,
      error: {
        type: 'error',
        code: 'invalid_query',
        scope: 'query',
        message: `JavMenu 查询参数无效：${Object.values(validation.errors).join('；')}`,
      },
    };
  }

  const limitPages = Number(validation.value.limit_pages ?? 2);

  if (kind === 'ranking') {
    const category = String(validation.value.category ?? 'censored') as JavMenuCategory;
    const period = String(validation.value.period ?? 'day') as JavMenuRankPeriod;
    if (!VALID_CATEGORIES.has(category)) {
      return {
        ok: false,
        error: {
          type: 'error',
          code: 'invalid_query',
          scope: 'query',
          message: `JavMenu 榜单分区无效：${category}`,
        },
      };
    }
    if (!VALID_PERIODS.has(period)) {
      return {
        ok: false,
        error: {
          type: 'error',
          code: 'invalid_query',
          scope: 'query',
          message: `JavMenu 榜单周期无效：${period}`,
        },
      };
    }
    return {
      ok: true,
      value: {
        kind: 'ranking',
        category,
        period,
        limitPages,
      },
    };
  }

  if (kind === 'latest') {
    const category = String(validation.value.category ?? 'censored') as JavMenuCategory;
    if (!VALID_CATEGORIES.has(category)) {
      return {
        ok: false,
        error: {
          type: 'error',
          code: 'invalid_query',
          scope: 'query',
          message: `JavMenu 最新目录分区无效：${category}`,
        },
      };
    }
    return {
      ok: true,
      value: {
        kind: 'latest',
        category,
        limitPages,
      },
    };
  }

  const keyword = String(validation.value.keyword ?? '').trim();
  if (
    keyword.length === 0 ||
    keyword.length > 120 ||
    CONTROL_CHAR_RE.test(keyword) ||
    /^https?:\/\//i.test(keyword)
  ) {
    return {
      ok: false,
      error: {
        type: 'error',
        code: 'invalid_query',
        scope: 'query',
        message: 'JavMenu 搜索关键词无效（禁止空值、完整 URL 或控制字符）',
      },
    };
  }

  return {
    ok: true,
    value: {
      kind: 'search',
      keyword,
      limitPages,
    },
  };
}

export function buildJavMenuPageUrl(
  baseUrl: string,
  query: JavMenuValidatedQuery,
  page: number,
): string {
  const origin = new URL(baseUrl).origin;

  if (query.kind === 'ranking') {
    const path = `/zh/rank/${query.category}/${query.period}`;
    return page > 1 ? `${origin}${path}?page=${page}` : `${origin}${path}`;
  }

  if (query.kind === 'latest') {
    const sp = new URLSearchParams({
      page: String(page),
      order: 'date',
      sort: 'desc',
    });
    return `${origin}/zh/${query.category}/filter?${sp.toString()}`;
  }

  const sp = new URLSearchParams({
    wd: query.keyword,
    page: String(page),
    order: 'date',
    sort: 'desc',
  });
  return `${origin}/zh/search?${sp.toString()}`;
}

/**
 * Detects JavMenu age confirmation / adult gate across ranking, latest, and search pages.
 * NEVER auto-clicks or sets age-gate cookies.
 */
export function detectJavMenuGate(
  res: Pick<
    SafeHttpResponse,
    'status' | 'url' | 'finalUrl' | 'headers' | 'body' | 'contentType'
  >,
): RefreshError | null {
  let finalPathAndQuery = res.finalUrl;
  try {
    const parsed = new URL(res.finalUrl);
    finalPathAndQuery = `${parsed.pathname}${parsed.search}`;
  } catch {
    // keep raw
  }

  if (JAVMENU_AGE_GATE_PATH_RE.test(finalPathAndQuery)) {
    return {
      type: 'error',
      code: 'confirmation_required',
      scope: 'source',
      message: 'JavMenu 跳转至年龄确认页，需要人工确认（Shiome 不会自动绕过）',
    };
  }

  const isHtmlLike =
    res.contentType === '' ||
    res.contentType.includes('html') ||
    res.contentType.startsWith('text/');
  if (!isHtmlLike || res.body.trim().length === 0) {
    return null;
  }

  const $ = loadHtml(res.body);

  if (
    $(
      '.age-modal.is-active, .age-gate.is-active, .over18-modal.is-active, #age-gate-modal.show, #age-gate.active',
    ).length > 0
  ) {
    return {
      type: 'error',
      code: 'confirmation_required',
      scope: 'source',
      message:
        'JavMenu 弹出年龄确认弹窗，需要人工确认后访问（Shiome 不会自动点击或绕过）',
    };
  }

  const cardCount = selectJavMenuCardNodes($).length;
  if (cardCount === 0) {
    const bodyText = cleanText($('body').text()).slice(0, 8192);
    const hasAgeContainer =
      $('#age-gate, .age-gate, .age-verification, .over18-modal').length > 0;
    if (hasAgeContainer || JAVMENU_AGE_GATE_TEXT_RE.test(bodyText)) {
      return {
        type: 'error',
        code: 'confirmation_required',
        scope: 'source',
        message:
          'JavMenu 返回年龄确认门页，需要人工确认后访问（Shiome 不会自动绕过）',
      };
    }
  }

  return null;
}

function selectJavMenuCardNodes($: CheerioAPI) {
  const specific = $(
    '.video-card, .movie-card, .rank-card, .video-item, .movie-item, .rank-item, [data-video-code], [data-video-id]',
  ).filter((_idx, el) => $(el).closest('header, nav, footer').length === 0);

  if (specific.length > 0) {
    // Keep outermost matched specific card to avoid nested double-counting
    return specific.filter((_idx, el) => {
      const parentMatched = $(el)
        .parents(
          '.video-card, .movie-card, .rank-card, .video-item, .movie-item, .rank-item, [data-video-code], [data-video-id]',
        )
        .length;
      return parentMatched === 0;
    });
  }

  // Fallback to leaf .card elements outside header/nav/footer
  return $('.card').filter((_idx, el) => {
    const node = $(el);
    if (node.closest('header, nav, footer').length > 0) {
      return false;
    }
    return node.find('.card').length === 0;
  });
}

function isInRecommendationSection(
  $: CheerioAPI,
  card: ReturnType<CheerioAPI>,
): boolean {
  if (
    card.closest(
      '.recommend-list, .recommend-videos, .recommend-section, .latest-recommend, .related-videos, .fallback-videos, [data-section="recommend"], [data-section="latest-recommend"], [data-recommend="true"], [data-fallback="true"]',
    ).length > 0
  ) {
    return true;
  }

  // Check section container headings directly wrapping this card group
  const section = card.closest('section, .section, .video-section, .card-group-section');
  if (section.length > 0) {
    const headingText = cleanText(
      section.children('h1, h2, h3, h4, .section-title, .card-header').first().text(),
    );
    if (headingText.length > 0 && RECOMMEND_HEADING_RE.test(headingText)) {
      return true;
    }
  }

  return false;
}

/**
 * Checks whether an extracted JavMenu card actually matches the user's search keyword,
 * filtering out unrelated "latest video recommendations" injected by JavMenu search pages.
 */
export function matchesJavMenuSearchKeyword(
  card: {
    code: string;
    slug: string;
    title: string;
    key: WorkKey | null;
    actors?: readonly string[];
    tags?: readonly string[];
  },
  keyword: string,
): boolean {
  const trimmed = keyword.trim();
  if (trimmed.length === 0) {
    return false;
  }

  // Exact strong WorkKey equivalence (e.g. "ssis001" vs "SSIS-001", "FC2-4567890" vs "FC2-PPV-4567890")
  const keywordKey = normalizeAvKey(trimmed, 'javmenu');
  if (
    keywordKey &&
    card.key &&
    keywordKey.namespace === card.key.namespace &&
    keywordKey.value === card.key.value
  ) {
    return true;
  }

  const tokens = trimmed
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length > 0);
  if (tokens.length === 0) {
    return false;
  }

  const haystack = [
    card.code,
    card.slug,
    card.title,
    card.key?.value ?? '',
    ...(card.actors ?? []),
    ...(card.tags ?? []),
  ]
    .join(' ')
    .toLowerCase();

  const compactCodeHaystack = [
    card.code,
    card.slug,
    card.key?.value ?? '',
  ]
    .map((s) => s.toLowerCase().replace(/[-_\s]+/g, ''))
    .join(' ');

  return tokens.every((token) => {
    if (haystack.includes(token)) {
      return true;
    }
    const compactToken = token.replace(/[-_\s]+/g, '');
    return compactToken.length >= 3 && compactCodeHaystack.includes(compactToken);
  });
}

function hasJavMenuExplicitEmptyNotice($: CheerioAPI): boolean {
  const candidates = $(
    '.empty-message, .no-result, .no-results, .alert, .alert-info, .alert-warning, .search-empty, h3, h4, p',
  );
  let matched = false;
  candidates.each((_idx, el) => {
    if (matched) return;
    const text = cleanText($(el).text());
    if (text.length > 0 && text.length <= 400 && JAVMENU_EMPTY_TEXT_RE.test(text)) {
      matched = true;
    }
  });
  return matched;
}

function hasJavMenuNextPage(
  $: CheerioAPI,
  pageUrl: string,
  allowedHosts: readonly string[],
  allowLoopbackForTests: boolean,
): boolean {
  const checkHref = (rawHref: string | undefined): boolean => {
    if (!rawHref) return false;
    return (
      resolveSafeUrl(rawHref, pageUrl, allowedHosts, {
        allowLoopbackForTests,
      }) !== null
    );
  };

  const relNext = $('a[rel="next"][href]').first();
  if (
    relNext.length > 0 &&
    !relNext.hasClass('disabled') &&
    !relNext.closest('li').hasClass('disabled') &&
    checkHref(relNext.attr('href'))
  ) {
    return true;
  }

  const ariaNext = $(
    '.pagination a[aria-label*="Next" i][href], .pagination a.next[href]',
  ).first();
  if (
    ariaNext.length > 0 &&
    !ariaNext.hasClass('disabled') &&
    !ariaNext.closest('li').hasClass('disabled') &&
    checkHref(ariaNext.attr('href'))
  ) {
    return true;
  }

  const activeNext = $(
    '.pagination li.active + li:not(.disabled) a[href]',
  ).first();
  if (activeNext.length > 0 && checkHref(activeNext.attr('href'))) {
    return true;
  }

  let foundByText = false;
  $('.pagination a[href]').each((_idx, el) => {
    if (foundByText) return;
    const node = $(el);
    if (node.hasClass('disabled') || node.closest('li').hasClass('disabled')) {
      return;
    }
    const label = cleanText(node.text());
    if (NEXT_LABEL_RE.test(label) && checkHref(node.attr('href'))) {
      foundByText = true;
    }
  });
  return foundByText;
}

function extractVideoSlug(resolvedUrl: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(resolvedUrl);
  } catch {
    return null;
  }
  const match = VIDEO_PATH_RE.exec(parsed.pathname);
  if (!match?.[1]) {
    return null;
  }
  const slug = match[1];
  if (NON_VIDEO_SLUGS.has(slug.toLowerCase())) {
    return null;
  }
  return slug;
}

export function parseJavMenuListPage(
  html: string,
  opts: {
    pageUrl: string;
    mode: 'ranking' | 'latest' | 'search';
    allowedHosts: readonly string[];
    allowLoopbackForTests?: boolean;
    searchKeyword?: string;
  },
): JavMenuParseResult {
  let $: CheerioAPI;
  try {
    $ = loadHtml(html);
  } catch (err) {
    return {
      ok: false,
      error: {
        type: 'error',
        code: 'parse_failed',
        scope: 'query',
        message: `JavMenu HTML 解析失败：${err instanceof Error ? err.message : String(err)}`,
      },
    };
  }

  const allowLoopbackForTests = opts.allowLoopbackForTests === true;
  const cardNodes = selectJavMenuCardNodes($);

  if (cardNodes.length === 0) {
    if (hasJavMenuExplicitEmptyNotice($)) {
      return {
        ok: true,
        page: {
          items: [],
          scanned: 0,
          hasNext: false,
          isExplicitEmpty: true,
          filteredOutCount: 0,
        },
      };
    }
    return {
      ok: false,
      error: {
        type: 'error',
        code: 'parse_failed',
        scope: 'query',
        message:
          'JavMenu 页面缺少有效作品卡片（空骨架或结构已变化），且无明确无结果提示',
      },
    };
  }

  const extracted: ExtractedJavMenuCard[] = [];
  const seenIds = new Set<string>();

  cardNodes.each((_idx, el) => {
    const card = $(el);
    const candidateLinks = card.is('a')
      ? [card]
      : [
          ...card
            .find('.card-body a[href]')
            .toArray()
            .map((a) => $(a)),
          ...card
            .find('a[href]')
            .toArray()
            .map((a) => $(a)),
        ];

    let linkEl: ReturnType<CheerioAPI> | null = null;
    let resolvedUrl: string | null = null;
    let slug: string | null = null;

    for (const candidate of candidateLinks) {
      const candidateUrl = resolveSafeUrl(
        candidate.attr('href'),
        opts.pageUrl,
        opts.allowedHosts,
        { allowLoopbackForTests },
      );
      if (!candidateUrl) {
        continue;
      }
      const candidateSlug = extractVideoSlug(candidateUrl);
      if (!candidateSlug) {
        continue;
      }
      linkEl = candidate;
      resolvedUrl = candidateUrl;
      slug = candidateSlug;
      break;
    }

    if (!linkEl || !resolvedUrl || !slug) {
      return;
    }

    const rawCode = cleanText(
      card.attr('data-video-code') ||
        card.find('.video-code, .code, .card-code, .code-text').first().text() ||
        card.find('.card-title strong, h5 strong, h6 strong').first().text(),
    );
    const code = rawCode || slug;

    const titleNode = card
      .find('.card-title, .video-title, .title, h5, h6')
      .first();
    let title = '';
    if (titleNode.length > 0) {
      const clone = titleNode.clone();
      clone
        .find('.video-code, .code, .badge-rank, .rank-badge, .badge, strong')
        .remove();
      title = cleanText(clone.text());
      if (!title) {
        title = cleanText(titleNode.text());
      }
    }
    if (!title) {
      const cardTextNode = card.find('.card-text').first();
      const cardTextTitleAttr = cleanText(cardTextNode.attr('title'));
      const cardTextContent = cleanText(cardTextNode.text());
      title =
        cardTextTitleAttr ||
        (cardTextContent && !DATE_ONLY_RE.test(cardTextContent)
          ? cardTextContent
          : '') ||
        cleanText(linkEl.attr('title')) ||
        cleanText(card.find('img').first().attr('alt')) ||
        code;
    }
    if (!title) {
      return;
    }

    const dateSourceText = cleanText(
      card.find('.date, .release-date, .meta, time, small, .card-text').text() ||
        card.text(),
    );
    const dateMatch = DATE_EXTRACT_RE.exec(dateSourceText);
    const releaseDate = dateMatch?.[1];

    const actors: string[] = [];
    card.find('.actor, .actress, .actors a, .star').each((_aIdx, aEl) => {
      const name = cleanText($(aEl).text());
      if (name.length > 0 && !actors.includes(name)) {
        actors.push(name);
      }
    });

    const tags: string[] = [];
    card.find('.tag, .tags .badge, .genre-tag').each((_tIdx, tEl) => {
      const tag = cleanText($(tEl).text());
      if (tag.length > 0 && !/^#?\d+$/.test(tag) && !tags.includes(tag)) {
        tags.push(tag);
      }
    });

    // Only extract rank when in ranking mode AND an explicit numeric ranking badge exists;
    // NEVER fabricate rank from list position / array index.
    let rank: number | undefined;
    if (opts.mode === 'ranking') {
      const rankBadge = card
        .find('.badge-rank, .rank-badge, .rank-num, .rank')
        .first();
      if (rankBadge.length > 0) {
        const rankText = cleanText(rankBadge.text());
        const rankMatch = EXPLICIT_RANK_RE.exec(rankText);
        if (rankMatch?.[1]) {
          const parsedRank = Number(rankMatch[1]);
          if (Number.isInteger(parsedRank) && parsedRank >= 1) {
            rank = parsedRank;
          }
        }
      }
    }

    const key =
      normalizeAvKey(code, 'javmenu') ?? normalizeAvKey(slug, 'javmenu');

    const canonicalCodeId =
      key?.namespace === 'av.code'
        ? key.value
        : key?.namespace === 'fc2.ppv'
          ? `FC2-PPV-${key.value}`
          : (code || slug).trim().toUpperCase();

    const entryId = `javmenu:${canonicalCodeId}`;
    if (seenIds.has(entryId)) {
      return;
    }
    seenIds.add(entryId);

    const metadata: JsonObject = {
      site: 'javmenu',
      mode: opts.mode,
      code,
      url: resolvedUrl,
      ...(releaseDate ? { release_date: releaseDate } : {}),
      ...(rank !== undefined ? { rank } : {}),
      ...(actors.length > 0 ? { actors } : {}),
      ...(tags.length > 0 ? { tags } : {}),
    };

    extracted.push({
      entry: {
        id: entryId,
        ...(releaseDate ? { published: releaseDate } : {}),
        refs: [
          {
            id: 'main',
            title,
            metadata,
            ...(key ? { key } : {}),
          },
        ],
      },
      code,
      slug,
      title,
      key,
      actors,
      tags,
      isRecommendationSection: isInRecommendationSection($, card),
    });
  });

  // Structural verification BEFORE search keyword filtering so layout changes never turn into silent empty results
  if (extracted.length === 0) {
    return {
      ok: false,
      error: {
        type: 'error',
        code: 'parse_failed',
        scope: 'query',
        message:
          'JavMenu 页面存在卡片元素但未能解析出有效条目，页面结构可能已变更',
      },
    };
  }

  let finalItems: EntryItem[];
  let filteredOutCount = 0;
  let hasNext = hasJavMenuNextPage(
    $,
    opts.pageUrl,
    opts.allowedHosts,
    allowLoopbackForTests,
  );

  if (opts.mode === 'search' && opts.searchKeyword) {
    const matched = extracted.filter(
      (card) =>
        !card.isRecommendationSection &&
        matchesJavMenuSearchKeyword(card, opts.searchKeyword!),
    );
    finalItems = matched.map((card) => card.entry);
    filteredOutCount = extracted.length - matched.length;
    if (finalItems.length === 0) {
      hasNext = false;
    }
  } else {
    finalItems = extracted.map((card) => card.entry);
  }

  return {
    ok: true,
    page: {
      items: finalItems,
      scanned: extracted.length,
      hasNext,
      isExplicitEmpty: false,
      filteredOutCount,
    },
  };
}
