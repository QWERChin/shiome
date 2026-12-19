import type { EntryItem, JsonObject, RefreshError } from '@shiome/shared';
import {
  cleanText,
  hasAnySelector,
  loadHtml,
  normalizeAvKey,
  resolveSafeUrl,
  type CheerioAPI,
} from '../shared/index.js';

export type MgstageRankingTerm = 'daily' | 'weekly' | 'monthly';
export type MgstageCategory = 'all' | 'shirouto' | 'haishin' | 'rental';
export type MgstageCatalogSort = 'new' | 'popular';

export interface MgstageParsedPage {
  items: EntryItem[];
  scanned: number;
  hasNext: boolean;
  allPagesCount?: number;
}

export type MgstageParseResult =
  | { ok: true; page: MgstageParsedPage }
  | { ok: false; error: RefreshError };

export interface ParseMgstageOptions {
  baseWebUrl: string;
  pageNumber: number;
  category: MgstageCategory;
  kind: 'ranking' | 'catalog' | 'search';
  allowedHosts: readonly string[];
  allowLoopbackForTests?: boolean;
}

const PRODUCT_DETAIL_SKU_RE =
  /\/(?:product\/product_detail|monthly\/(?:shiroutotv|nanpatv|luxutv)\/video)\/([A-Za-z0-9_-]{2,40})(?:\/|$|\?)/i;
const SAFE_SKU_RE = /^[A-Za-z0-9_-]{2,40}$/;

const MGS_AGE_GATE_URL_RE = /(?:adc=1|\/age[_-]?check|\/over18|adult[_-]?confirm)/i;
const MGS_AGE_GATE_HTML_RE =
  /(?:年齢認証|年齢確認|18歳未満(?:の方)?|はい、18歳以上です|button_18|id=["']AC["']|id=["']entry_column["'][\s\S]{0,600}id=["']AC["']|body[^>]+id=["']entry["'][\s\S]{0,600}javascript:goSite\(\)|class=["'][^"']*age[_-]?(?:check|gate|confirm)[^"']*["']|adc=1)/i;

const MGS_GEO_BLOCK_RE =
  /(?:アクセスが制限されています|国外からのアクセス|海外からのアクセス|access\s+from\s+your\s+(?:region|country)\s+is\s+restricted|this\s+service\s+is\s+not\s+available\s+in\s+your\s+(?:area|region|country))/i;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function normalizeMgstageSku(raw: unknown): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  const fromPath = PRODUCT_DETAIL_SKU_RE.exec(trimmed);
  const candidate = (fromPath?.[1] ?? trimmed).trim().toUpperCase();
  if (!SAFE_SKU_RE.test(candidate)) {
    return null;
  }
  return candidate;
}

function normalizeDateText(raw: string | undefined): string | undefined {
  if (!raw) {
    return undefined;
  }
  const match = /(\d{4})[./-](\d{1,2})[./-](\d{1,2})/.exec(raw);
  if (!match) {
    return undefined;
  }
  return `${match[1]}-${match[2]!.padStart(2, '0')}-${match[3]!.padStart(2, '0')}`;
}

export function detectMgstageHtmlRestriction(
  html: string,
  finalUrl?: string,
  hasValidCards = false,
): RefreshError | null {
  if (finalUrl && MGS_AGE_GATE_URL_RE.test(finalUrl)) {
    return {
      type: 'error',
      code: 'confirmation_required',
      scope: 'source',
      message:
        'MGStage 跳转至年龄认证页面，需要人工确认（Shiome 严禁自动点击或注入绕过 Cookie）',
    };
  }

  if (hasValidCards) {
    return null;
  }

  const sample = html.slice(0, 32_768);
  if (MGS_GEO_BLOCK_RE.test(sample)) {
    return {
      type: 'error',
      code: 'limited',
      scope: 'source',
      message: 'MGStage 返回地区访问限制提示，当前网络区域受限',
    };
  }

  if (MGS_AGE_GATE_HTML_RE.test(sample)) {
    return {
      type: 'error',
      code: 'confirmation_required',
      scope: 'source',
      message:
        'MGStage 返回年龄认证页面，需要人工确认（Shiome 严禁自动点击或注入绕过 Cookie）',
    };
  }

  return null;
}

function detectRankingNextPage(
  $: CheerioAPI,
  options: ParseMgstageOptions,
): boolean {
  const nextPage = options.pageNumber + 1;
  const pagerLinks = $(
    'a[rel="next"], .rank_pager a[href], .pager a[href], .pagination a[href]',
  );

  let foundNext = false;
  pagerLinks.each((_idx, el) => {
    if (foundNext) {
      return;
    }
    const href = $(el).attr('href');
    const resolved = resolveSafeUrl(href, options.baseWebUrl, options.allowedHosts, {
      allowLoopbackForTests: options.allowLoopbackForTests,
    });
    if (!resolved) {
      return;
    }
    try {
      const parsed = new URL(resolved);
      const pageParam = parsed.searchParams.get('page');
      if (pageParam && Number(pageParam) === nextPage) {
        foundNext = true;
        return;
      }
    } catch {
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

export function parseMgstageRankingHtml(
  html: string,
  options: ParseMgstageOptions,
  finalUrl?: string,
): MgstageParseResult {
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
        message: `MGStage 榜单 HTML 解析失败：${err instanceof Error ? err.message : String(err)}`,
      },
    };
  }

  const containerSelectors = [
    '#center_column .rank_list_detail',
    '#rank_list',
    '.rank_list',
    '.ranking_list',
    'ul.rank_list',
    '.search_list',
    'table.ranking',
  ];
  let cards = $(
    '#center_column .rank_list_detail li, #rank_list .ranking-content',
  );
  const container = $(containerSelectors.join(', ')).first();
  if (cards.length === 0 && container.length > 0) {
    cards = container.find(
      'li, .ranking-content, .rank_item, .rank_box, tr.rank_row',
    );
  }
  if (cards.length === 0 && container.length > 0) {
    cards = container
      .find('a[href*="/product/product_detail/"], a[href*="/monthly/"]')
      .parent();
  }

  const restriction = detectMgstageHtmlRestriction(
    html,
    finalUrl,
    cards.length > 0,
  );
  if (restriction) {
    return { ok: false, error: restriction };
  }

  if (container.length === 0 || !hasAnySelector($, containerSelectors)) {
    return {
      ok: false,
      error: {
        type: 'error',
        code: 'parse_failed',
        scope: 'query',
        message: 'MGStage 销量榜页面缺少榜单容器，页面结构可能已变更',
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
          message: 'MGStage 销量榜第 1 页未找到排行卡片，页面结构可能已变更',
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
    const linkEl = card
      .find(
        'h5 a[href], .ranking-content-r > a[href], a[href*="/product/product_detail/"], a[href*="/monthly/"]',
      )
      .filter((_i, a) => Boolean($(a).attr('href')))
      .first();
    const rawHref = linkEl.attr('href');
    const resolvedUrl = resolveSafeUrl(
      rawHref,
      options.baseWebUrl,
      options.allowedHosts,
      { allowLoopbackForTests: options.allowLoopbackForTests },
    );
    if (!resolvedUrl) {
      return;
    }

    const sku = normalizeMgstageSku(resolvedUrl);
    if (!sku) {
      return;
    }

    const titleCandidates = [
      cleanText(card.find('.title, .rank_title, h5, h4, h3, p.title').first().text()),
      cleanText(linkEl.attr('title')),
      cleanText(linkEl.text()),
      cleanText(card.find('img[alt]').first().attr('alt')),
    ];
    const title = titleCandidates.find((t) => t.length > 0) ?? '';
    if (!title) {
      return;
    }

    const entryId = `mgstage:${sku}`;
    if (seenIds.has(entryId)) {
      return;
    }
    seenIds.add(entryId);

    const rankRaw = cleanText(
      card
        .find('[class^="ranking_"], .rank-num, .rank_num, .rank, .ranking_num')
        .first()
        .text(),
    ).replace(/[^\d]/g, '');
    const rank =
      rankRaw.length > 0 && Number(rankRaw) > 0
        ? Number(rankRaw)
        : (options.pageNumber - 1) * 20 + idx + 1;

    const maker = cleanText(card.find('.maker, .sub_info').first().text());
    const actress = cleanText(card.find('.actress, .cast').first().text());
    const dateText = cleanText(card.find('.date, .release_date, time').first().text());
    const published = normalizeDateText(dateText);
    const key = normalizeAvKey(sku, 'mgstage') ?? undefined;

    const metadata: JsonObject = {
      source_kind: 'ranking',
      category: options.category,
      sku,
      rank,
      url: resolvedUrl,
      ...(maker ? { maker } : {}),
      ...(actress ? { actress } : {}),
    };

    items.push({
      id: entryId,
      ...(published ? { published } : {}),
      refs: [
        {
          id: 'main',
          title,
          metadata,
          ...(key ? { key } : {}),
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
        message: `MGStage 销量榜检测到 ${cards.length} 张卡片但有效解析为 0，页面结构可能已变更`,
      },
    };
  }

  return {
    ok: true,
    page: {
      items,
      scanned: cards.length,
      hasNext: detectRankingNextPage($, options),
    },
  };
}

function parseNonNegativeInt(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0) {
    return raw;
  }
  if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
    const parsed = Number(raw.trim());
    if (Number.isSafeInteger(parsed) && parsed >= 0) {
      return parsed;
    }
  }
  return null;
}

export function parseMgstageCatalogJson(
  payload: unknown,
  options: ParseMgstageOptions,
): MgstageParseResult {
  if (!isPlainRecord(payload)) {
    return {
      ok: false,
      error: {
        type: 'error',
        code: 'parse_failed',
        scope: 'query',
        message: 'MGStage JSON 目录响应不是合法对象',
      },
    };
  }

  // Check explicit JSON-level restriction markers if present
  const statusStr =
    typeof payload.status === 'string' ? payload.status.toLowerCase() : '';
  const errorStr =
    typeof payload.error === 'string'
      ? payload.error
      : typeof payload.message === 'string'
        ? payload.message
        : '';
  if (
    statusStr.includes('age') ||
    /age[_-]?check|年齢認証|18歳/i.test(errorStr)
  ) {
    return {
      ok: false,
      error: {
        type: 'error',
        code: 'confirmation_required',
        scope: 'source',
        message: 'MGStage 接口要求年龄认证（Shiome 不会自动绕过）',
      },
    };
  }
  if (
    statusStr === 'forbidden' ||
    MGS_GEO_BLOCK_RE.test(errorStr)
  ) {
    return {
      ok: false,
      error: {
        type: 'error',
        code: 'limited',
        scope: 'source',
        message: 'MGStage 接口返回地区或访问限制',
      },
    };
  }

  if (!Array.isArray(payload.search_result)) {
    return {
      ok: false,
      error: {
        type: 'error',
        code: 'parse_failed',
        scope: 'query',
        message: 'MGStage JSON 目录缺少 search_result 数组，接口结构可能已变更',
      },
    };
  }

  const allPagesCount = parseNonNegativeInt(payload.all_pages_count);
  if (allPagesCount === null) {
    return {
      ok: false,
      error: {
        type: 'error',
        code: 'parse_failed',
        scope: 'query',
        message:
          'MGStage JSON 目录缺少合法的 all_pages_count 字段，接口结构可能已变更',
      },
    };
  }

  const rows = payload.search_result;
  if (rows.length === 0) {
    if (allPagesCount === 0 || options.pageNumber > allPagesCount) {
      return {
        ok: true,
        page: {
          items: [],
          scanned: 0,
          hasNext: false,
          allPagesCount,
        },
      };
    }
    return {
      ok: false,
      error: {
        type: 'error',
        code: 'parse_failed',
        scope: 'query',
        message: `MGStage JSON 目录声明共 ${allPagesCount} 页，但第 ${options.pageNumber} 页返回空数组`,
      },
    };
  }

  const items: EntryItem[] = [];
  const seenIds = new Set<string>();

  for (const row of rows) {
    if (!isPlainRecord(row)) {
      continue;
    }

    const sku =
      normalizeMgstageSku(row.product_id) ??
      normalizeMgstageSku(row.sku) ??
      normalizeMgstageSku(row.code) ??
      normalizeMgstageSku(row.url);
    if (!sku) {
      continue;
    }

    const titleRaw =
      typeof row.title === 'string'
        ? row.title
        : typeof row.name === 'string'
          ? row.name
          : '';
    const title = cleanText(titleRaw);
    if (!title) {
      continue;
    }

    const entryId = `mgstage:${sku}`;
    if (seenIds.has(entryId)) {
      continue;
    }
    seenIds.add(entryId);

    const rawUrl =
      typeof row.url === 'string' && row.url.trim().length > 0
        ? row.url
        : `/product/product_detail/${sku}/`;
    const resolvedUrl =
      resolveSafeUrl(rawUrl, options.baseWebUrl, options.allowedHosts, {
        allowLoopbackForTests: options.allowLoopbackForTests,
      }) ?? undefined;

    const dateRaw =
      typeof row.delivery_start_date === 'string'
        ? row.delivery_start_date
        : typeof row.release_date === 'string'
          ? row.release_date
          : typeof row.date === 'string'
            ? row.date
            : undefined;
    const published = normalizeDateText(dateRaw);

    const maker =
      typeof row.maker === 'string' ? cleanText(row.maker) : undefined;
    const actress =
      typeof row.actress === 'string' ? cleanText(row.actress) : undefined;
    const price =
      typeof row.price === 'string' || typeof row.price === 'number'
        ? cleanText(String(row.price))
        : undefined;
    const rating =
      typeof row.rating === 'number' && Number.isFinite(row.rating)
        ? row.rating
        : typeof row.rating === 'string' && /^\d+(?:\.\d+)?$/.test(row.rating.trim())
          ? Number(row.rating.trim())
          : undefined;

    const key = normalizeAvKey(sku, 'mgstage') ?? undefined;

    const metadata: JsonObject = {
      source_kind: options.kind,
      category: options.category,
      sku,
      ...(resolvedUrl ? { url: resolvedUrl } : {}),
      ...(maker ? { maker } : {}),
      ...(actress ? { actress } : {}),
      ...(price ? { price } : {}),
      ...(rating !== undefined ? { rating } : {}),
    };

    items.push({
      id: entryId,
      ...(published ? { published } : {}),
      refs: [
        {
          id: 'main',
          title,
          metadata,
          ...(key ? { key } : {}),
        },
      ],
    });
  }

  if (items.length === 0) {
    return {
      ok: false,
      error: {
        type: 'error',
        code: 'parse_failed',
        scope: 'query',
        message: `MGStage JSON 目录返回 ${rows.length} 条记录但有效解析为 0，字段结构可能已变更`,
      },
    };
  }

  return {
    ok: true,
    page: {
      items,
      scanned: rows.length,
      hasNext: options.pageNumber < allPagesCount,
      allPagesCount,
    },
  };
}
