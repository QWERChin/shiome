import type { EntryItem, JsonObject, RefreshError } from '@shiome/shared';
import {
  cleanText,
  hasAnySelector,
  loadHtml,
  normalizeAvKey,
  resolveSafeUrl,
  type CheerioAPI,
} from '../shared/index.js';

export type Fc2RankingTerm = 'daily' | 'weekly' | 'monthly' | 'yearly' | 'realtime';
export type Fc2SearchSort = 'date' | 'popular';

export interface Fc2ParsedPage {
  items: EntryItem[];
  scanned: number;
  hasNext: boolean;
}

export type Fc2ParseResult =
  | { ok: true; page: Fc2ParsedPage }
  | { ok: false; error: RefreshError };

export interface ParseFc2Options {
  baseUrl: string;
  pageNumber: number;
  allowedHosts: readonly string[];
  allowLoopbackForTests?: boolean;
  expectedKeyword?: string;
}

const FC2_ARTICLE_PATH_RE = /^\/article\/(\d{2,9})(?:\/|$)/i;
const FC2_ARTICLE_SEARCH_PATH_RE = /^\/article_search\.php$/i;
const FC2_EXCLUDED_CONTAINER_SELECTOR =
  'aside, .sidebar, .c-recommend, .c-ranking, .c-rankbox-100, header, footer, nav';

const FC2_LOGIN_LOCATION_RE =
  /(?:^https?:\/\/(?:id\.)?fc2\.com(?:\/|$|\?)|\/lk\/services\/id\/login(?:\/|$|\?)|\/(?:login|signin|sign_in|account\/login|member\/login)(?:\/|$|\?)|\/login\.php(?:$|\?))/i;

const FC2_AGE_GATE_LOCATION_RE =
  /(?:age[_-]?check|age[_-]?confirm|over18|adult[_-]?confirm|confirm[_-]?age|\/warning(?:\/|$|\?))/i;

const FC2_AGE_GATE_TITLE_RE =
  /(?:年齢確認|年齢認証|age\s*(?:check|verification|gate)|over\s*18)/i;

const FC2_AGE_GATE_HTML_RE =
  /(?:年齢確認|年齢認証|あなたは18歳以上|18歳以上ですか|18歳以上の方のみ入場|成人向けコンテンツの確認|c-modal-age|age[_-]?check|age[_-]?confirm|over18)/i;

const FC2_LOGIN_WALL_HTML_RE =
  /(?:FC2ID(?:へ|で)?ログイン|ログインしてください|会員ログイン|ログインが必要|please\s+log\s*in\s+to\s+fc2)/i;

const FC2_EMPTY_SEARCH_RE =
  /(?:該当する商品はありません|該当する商品は見つかりませんでした|一致する商品は見つかりませんでした|商品は見つかりませんでした|検索結果[\s\S]{0,40}0\s*件|0\s*件(?:の商品)?が見つかりました|no\s+(?:items|results)\s+found)/i;

export function classifyFc2RedirectLocation(location: string): RefreshError | null {
  const trimmed = location.trim();
  if (!trimmed) {
    return null;
  }
  if (FC2_LOGIN_LOCATION_RE.test(trimmed)) {
    return {
      type: 'error',
      code: 'auth_required',
      scope: 'query',
      message:
        'FC2 重定向至登录页面，当前请求需要账号登录（Shiome 不会自动登录或绕过）',
    };
  }
  if (FC2_AGE_GATE_LOCATION_RE.test(trimmed)) {
    return {
      type: 'error',
      code: 'confirmation_required',
      scope: 'source',
      message:
        'FC2 重定向至年龄确认页面，需要人工确认（Shiome 不会自动点击或注入绕过 Cookie）',
    };
  }
  return null;
}

export function detectFc2Restriction(
  html: string,
  $: CheerioAPI,
  hasValidContentCards: boolean,
  hasValidEmptySearchContainer = false,
): RefreshError | null {
  // Always detect an explicitly visible FC2 age-check modal even if background DOM exists.
  const hasVisibleAgeModal =
    $('[data-modal="agecheck"][aria-hidden="false"]').length > 0 ||
    hasAnySelector($, ['.c-modal-age', '#age_check', '.age-check', 'form[action*="age"]']);
  if (hasVisibleAgeModal) {
    return {
      type: 'error',
      code: 'confirmation_required',
      scope: 'source',
      message:
        'FC2 返回年龄确认页面，需要人工确认（Shiome 严禁自动点击年龄门或注入绕过 Cookie）',
    };
  }

  if (hasValidContentCards) {
    return null;
  }

  const titleText = cleanText($('title').text());
  const bodySample = cleanText($('body').text()).slice(0, 12_000);
  const combined = `${titleText} ${bodySample}`;

  if (
    FC2_AGE_GATE_TITLE_RE.test(titleText) ||
    (!hasValidEmptySearchContainer &&
      (FC2_AGE_GATE_HTML_RE.test(combined) ||
        FC2_AGE_GATE_HTML_RE.test(html.slice(0, 16_384))))
  ) {
    return {
      type: 'error',
      code: 'confirmation_required',
      scope: 'source',
      message:
        'FC2 返回年龄确认页面，需要人工确认（Shiome 严禁自动点击年龄门或注入绕过 Cookie）',
    };
  }

  const hasPasswordInput = $('input[type="password"]').length > 0;
  if (
    hasPasswordInput ||
    (!hasValidEmptySearchContainer &&
      (FC2_LOGIN_WALL_HTML_RE.test(combined) ||
        /ログイン|sign\s*in|log\s*in/i.test(titleText)))
  ) {
    return {
      type: 'error',
      code: 'auth_required',
      scope: 'query',
      message: 'FC2 返回登录提示页面，需要账号登录后才能查看',
    };
  }

  return null;
}

function normalizeDateText(raw: string): string | undefined {
  const match = /(\d{4})[./-](\d{1,2})[./-](\d{1,2})/.exec(raw);
  if (!match) {
    return undefined;
  }
  return `${match[1]}-${match[2]!.padStart(2, '0')}-${match[3]!.padStart(2, '0')}`;
}

function detectNextPage(
  $: CheerioAPI,
  options: ParseFc2Options,
  expectedPathPrefix: string,
): boolean {
  const nextPage = options.pageNumber + 1;
  const selector =
    options.expectedKeyword !== undefined
      ? 'a[href]'
      : 'a[rel="next"], .c-pager-100 a[href], .pagination a[href], nav.pager a[href]';
  const pagerLinks = $(selector);

  let foundNext = false;
  pagerLinks.each((_idx, el) => {
    if (foundNext) {
      return;
    }
    const href = $(el).attr('href');
    const resolved = resolveSafeUrl(href, options.baseUrl, options.allowedHosts, {
      allowLoopbackForTests: options.allowLoopbackForTests,
    });
    if (!resolved) {
      return;
    }
    let parsed: URL;
    try {
      parsed = new URL(resolved);
    } catch {
      return;
    }
    if (!parsed.pathname.startsWith(expectedPathPrefix)) {
      return;
    }
    if (options.expectedKeyword !== undefined) {
      const linkQ = parsed.searchParams.get('q');
      if (
        linkQ !== null &&
        linkQ.trim() !== options.expectedKeyword.trim()
      ) {
        return;
      }
    }
    const pageParam = parsed.searchParams.get('page');
    if (pageParam && Number(pageParam) === nextPage) {
      foundNext = true;
      return;
    }
    const rel = ($(el).attr('rel') ?? '').toLowerCase();
    const label = cleanText($(el).text()).toLowerCase();
    if (
      rel === 'next' ||
      label === 'next' ||
      label === '次へ' ||
      label === '›' ||
      label === '»'
    ) {
      if (!$(el).hasClass('disabled') && !$(el).attr('aria-disabled')) {
        foundNext = true;
      }
    }
  });

  return foundNext;
}

/**
 * Extracts FC2 PPV numeric article ID from BOTH `/article/<id>/` and `/article_search.php?id=<id>`.
 */
export function extractFc2ArticleFromHref(
  rawHref: string | undefined,
  options: ParseFc2Options,
): { digits: string; url: string; key?: { namespace: string; value: string } } | null {
  const resolved = resolveSafeUrl(rawHref, options.baseUrl, options.allowedHosts, {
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

  let rawId = '';
  const directMatch = FC2_ARTICLE_PATH_RE.exec(parsedUrl.pathname);
  if (directMatch?.[1]) {
    rawId = directMatch[1];
  } else if (FC2_ARTICLE_SEARCH_PATH_RE.test(parsedUrl.pathname)) {
    const idParam = parsedUrl.searchParams.get('id')?.trim() ?? '';
    if (/^\d{2,9}$/.test(idParam)) {
      rawId = idParam;
    }
  }

  if (!rawId) {
    return null;
  }

  const stripped = rawId.replace(/^0+/, '');
  if (!/^[1-9]\d{1,8}$/.test(stripped)) {
    return null;
  }

  const normalizedKey = normalizeAvKey(stripped, 'fc2');
  const key =
    normalizedKey && normalizedKey.namespace === 'fc2.ppv'
      ? normalizedKey
      : stripped.length >= 5
        ? { namespace: 'fc2.ppv', value: stripped }
        : undefined;

  const canonicalUrl =
    resolveSafeUrl(
      `/article/${stripped}/`,
      options.baseUrl,
      options.allowedHosts,
      { allowLoopbackForTests: options.allowLoopbackForTests },
    ) ?? resolved;

  return {
    digits: stripped,
    url: canonicalUrl,
    ...(key ? { key } : {}),
  };
}

export function parseFc2RankingHtml(
  html: string,
  options: ParseFc2Options,
): Fc2ParseResult {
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
        message: `FC2 榜单 HTML 解析失败：${err instanceof Error ? err.message : String(err)}`,
      },
    };
  }

  let cards = $('.c-rankbox-100 > .c-ranklist-110');
  if (cards.length === 0) {
    cards = $('.c-rankbox-100 .c-ranklist-110, .c-ranklist-110');
  }

  const restriction = detectFc2Restriction(html, $, cards.length > 0);
  if (restriction) {
    return { ok: false, error: restriction };
  }

  const hasContainer =
    cards.length > 0 ||
    hasAnySelector($, ['.c-rankbox-100', '.c-ranking-100', '#ranking_list']);

  if (!hasContainer) {
    return {
      ok: false,
      error: {
        type: 'error',
        code: 'parse_failed',
        scope: 'query',
        message: 'FC2 榜单页面缺少排行列表容器，页面结构可能已变更',
      },
    };
  }

  if (cards.length === 0) {
    if (options.pageNumber === 1) {
      return {
        ok: false,
        error: {
          type: 'error',
          code: 'parse_failed',
          scope: 'query',
          message: 'FC2 销量榜第 1 页未找到任何排行条目，页面结构可能已变更',
        },
      };
    }
    return {
      ok: true,
      page: { items: [], scanned: 0, hasNext: false },
    };
  }

  const items: EntryItem[] = [];
  const seenIds = new Set<string>();

  cards.each((idx, el) => {
    const card = $(el);
    const titleContainer = card.find('.c-ranklist-110_info h3').first();

    // Real FC2 ranking cards come in two verified shapes:
    // 1) The `.c-ranklist-110` element itself is `<a href="...">`
    // 2) An inner anchor `.c-ranklist-110_info h3 a[href]` (or fallback `/article*` link)
    const linkEl = card.is('a[href]')
      ? card
      : titleContainer.find('a[href]').length > 0
        ? titleContainer.find('a[href]').first()
        : card
            .find('a[href*="/article/"], a[href*="/article_search.php"]')
            .filter((_i, a) => Boolean($(a).attr('href')))
            .first();

    const article = extractFc2ArticleFromHref(linkEl.attr('href'), options);
    if (!article) {
      return;
    }

    const titleCandidates = [
      cleanText(titleContainer.text()),
      cleanText(
        card
          .find('.c-ranklist-110-title, .c-cntCard-110-f_itemName, h3, h2')
          .first()
          .text(),
      ),
      cleanText(linkEl.attr('title')),
      cleanText(card.find('img[alt]').first().attr('alt')),
      card.is('a[href]') ? '' : cleanText(linkEl.text()),
    ];
    const title = titleCandidates.find((t) => t.length > 0) ?? '';
    if (!title) {
      return;
    }

    const entryId = `fc2:ppv:${article.digits}`;
    if (seenIds.has(entryId)) {
      return;
    }
    seenIds.add(entryId);

    const rankText = cleanText(
      card
        .find('[class^="c-ranklabel-"], .c-ranklist-110-rank, .rank, .c-rank-num')
        .first()
        .text(),
    );
    const rankDigits = /^\d+/.exec(rankText)?.[0] ?? rankText.replace(/[^\d]/g, '');
    const parsedRank =
      rankDigits.length > 0 && Number(rankDigits) > 0
        ? Number(rankDigits)
        : (options.pageNumber - 1) * 20 + idx + 1;

    const seller = cleanText(
      card
        .find('.c-ranklist-110_own, .c-ranklist-110-seller, .c-cntCard-110-f_seller, .seller')
        .first()
        .text(),
    );
    const price = cleanText(
      card
        .find('.c-ranklist-110_price, .c-ranklist-110-price, .c-cntCard-110-f_price, .price')
        .first()
        .text(),
    );
    const dateText = cleanText(
      card.find('.c-ranklist-110-date, .date, time').first().text(),
    );
    const published = normalizeDateText(dateText);

    const metadata: JsonObject = {
      source_kind: 'ranking',
      ppv_id: article.digits,
      rank: parsedRank,
      url: article.url,
      ...(seller ? { seller } : {}),
      ...(price ? { price } : {}),
    };

    items.push({
      id: entryId,
      ...(published ? { published } : {}),
      refs: [
        {
          id: 'main',
          title,
          metadata,
          ...(article.key ? { key: article.key } : {}),
        },
      ],
    });
  });

  if (items.length === 0) {
    return {
      ok: false,
      error: {
        type: 'error',
        code: 'parse_failed',
        scope: 'query',
        message: `FC2 榜单页检测到 ${cards.length} 张卡片但有效解析为 0，页面结构可能已变更`,
      },
    };
  }

  const hasNext =
    options.pageNumber < 5 &&
    (detectNextPage($, options, '/ranking/') || cards.length >= 20);

  return {
    ok: true,
    page: {
      items,
      scanned: cards.length,
      hasNext,
    },
  };
}

export function parseFc2SearchHtml(
  html: string,
  options: ParseFc2Options,
): Fc2ParseResult {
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
        message: `FC2 搜索页 HTML 解析失败：${err instanceof Error ? err.message : String(err)}`,
      },
    };
  }

  // Strictly scope extraction to the search results main container, NEVER grabbing
  // unrelated sidebar / recommendation / ranking widgets.
  const searchContainerSelectors = [
    '#search_result',
    '.c-searchResult',
    '.c-cntList-110',
    '.search-results',
  ];
  let container = $(searchContainerSelectors.join(', ')).first();
  if (container.length === 0) {
    const main = $('main');
    if (main.length > 0) {
      container = main.first();
    }
  }

  const scopeRoot = container.length > 0 ? container : $('body');
  let cards = scopeRoot
    .find('.c-cntCard-110-f, .c-searchCard, article.search-item')
    .filter(
      (_i, el) => $(el).closest(FC2_EXCLUDED_CONTAINER_SELECTOR).length === 0,
    );

  // Fallback for real FC2 search markup using direct article anchors inside main content
  if (cards.length === 0) {
    cards = scopeRoot
      .find('a[href*="/article/"], a[href*="/article_search.php?id="]')
      .filter(
        (_i, el) => $(el).closest(FC2_EXCLUDED_CONTAINER_SELECTOR).length === 0,
      );
  }

  const bodyText = cleanText($('body').text());
  const hasExplicitEmptyNotice =
    hasAnySelector($, ['.c-empty-100', '.c-noResult', '.no-results']) ||
    FC2_EMPTY_SEARCH_RE.test(bodyText);

  const restriction = detectFc2Restriction(
    html,
    $,
    cards.length > 0,
    hasExplicitEmptyNotice,
  );
  if (restriction) {
    return { ok: false, error: restriction };
  }

  if (cards.length === 0) {
    if (hasExplicitEmptyNotice) {
      return {
        ok: true,
        page: { items: [], scanned: 0, hasNext: false },
      };
    }
    return {
      ok: false,
      error: {
        type: 'error',
        code: 'parse_failed',
        scope: 'query',
        message:
          'FC2 搜索页面未找到结果卡片且缺少明确空结果提示，页面结构可能已变更',
      },
    };
  }

  const items: EntryItem[] = [];
  const seenIds = new Set<string>();

  cards.each((_idx, el) => {
    const card = $(el);
    const linkEl = card.is('a[href]')
      ? card
      : card
          .find('a[href*="/article/"], a[href*="/article_search.php"]')
          .filter((_i, a) => Boolean($(a).attr('href')))
          .first();
    const article = extractFc2ArticleFromHref(linkEl.attr('href'), options);
    if (!article) {
      return;
    }

    const titleCandidates = [
      cleanText(
        card.find('.c-cntCard-110-f_itemName, .title, h3, h4, h2').first().text(),
      ),
      cleanText(linkEl.attr('title')),
      cleanText(card.find('img[alt]').first().attr('alt')),
      cleanText(linkEl.text()),
    ];
    const title = titleCandidates.find((t) => t.length > 0) ?? '';
    if (!title) {
      return;
    }

    const entryId = `fc2:ppv:${article.digits}`;
    if (seenIds.has(entryId)) {
      return;
    }
    seenIds.add(entryId);

    const seller = cleanText(
      card.find('.c-cntCard-110-f_seller, .c-ranklist-110_own, .seller').first().text(),
    );
    const price = cleanText(
      card.find('.c-cntCard-110-f_price, .price').first().text(),
    );
    const dateText = cleanText(
      card.find('.c-cntCard-110-f_date, .date, time').first().text(),
    );
    const published = normalizeDateText(dateText);

    const metadata: JsonObject = {
      source_kind: 'search',
      ppv_id: article.digits,
      url: article.url,
      ...(seller ? { seller } : {}),
      ...(price ? { price } : {}),
    };

    items.push({
      id: entryId,
      ...(published ? { published } : {}),
      refs: [
        {
          id: 'main',
          title,
          metadata,
          ...(article.key ? { key: article.key } : {}),
        },
      ],
    });
  });

  if (items.length === 0) {
    return {
      ok: false,
      error: {
        type: 'error',
        code: 'parse_failed',
        scope: 'query',
        message: `FC2 搜索页检测到 ${cards.length} 张卡片但有效解析为 0，页面结构可能已变更`,
      },
    };
  }

  return {
    ok: true,
    page: {
      items,
      scanned: cards.length,
      hasNext: detectNextPage($, options, '/search'),
    },
  };
}
