import {
  validateQueryParams,
  type EntryItem,
  type JsonObject,
  type RefreshError,
} from '@shiome/shared';
import {
  cleanText,
  loadHtml,
  normalizeAvKey,
  resolveSafeUrl,
  type CheerioAPI,
  type SafeHttpResponse,
} from '../shared/index.js';
import { JAVBUS_SOURCE_DESCRIPTOR } from './descriptor.js';

export type JavBusCatalog = 'censored' | 'uncensored';
export type JavBusEntityType =
  | 'genre'
  | 'star'
  | 'series'
  | 'studio'
  | 'label'
  | 'director';

export type JavBusValidatedQuery =
  | {
      kind: 'latest';
      catalog: JavBusCatalog;
      limitPages: number;
    }
  | {
      kind: 'search';
      catalog: JavBusCatalog;
      keyword: string;
      limitPages: number;
    }
  | {
      kind: 'entity';
      catalog: JavBusCatalog;
      entityType: JavBusEntityType;
      entityId: string;
      limitPages: number;
    };

export interface JavBusParsedPage {
  items: EntryItem[];
  scanned: number;
  hasNext: boolean;
  isExplicitEmpty: boolean;
}

export type JavBusParseResult =
  | { ok: true; page: JavBusParsedPage }
  | { ok: false; error: RefreshError };

const VALID_CATALOGS = new Set<JavBusCatalog>(['censored', 'uncensored']);
const VALID_ENTITY_TYPES = new Set<JavBusEntityType>([
  'genre',
  'star',
  'series',
  'studio',
  'label',
  'director',
]);
const ENTITY_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const UNSAFE_PATH_KEYWORD_RE = /[\/\\?#]/;

const NON_MOVIE_SLUGS = new Set([
  'page',
  'search',
  'genre',
  'genres',
  'star',
  'actresses',
  'series',
  'studio',
  'label',
  'director',
  'uncensored',
  'forum',
  'doc',
  'driver-verify',
  'age-check',
  'login',
  'register',
]);

const JAVBUS_GATE_PATH_RE =
  /(?:\/doc\/driver[_-]?verify|\/driver[_-]?verify|\/age[_-]?check|\/age[_-]?verify|\/over18|\/adult[_-]?confirm)/i;

const JAVBUS_GATE_TITLE_RE =
  /<title[^>]*>[^<]*(?:age\s*(?:verification|check|gate)|driver\s*verif|驾考|駕考|老司机|老司機|年龄确认|年齡確認|年龄验证|年齡驗證|成人確認|成人确认|地区验证|地區驗證)[^<]*<\/title>/i;

const JAVBUS_GATE_BODY_RE =
  /(?:driver[_-]?verify|老司机驾考|老司機駕考|驾考验证|駕考驗證|驾考题目|駕考題目|老司机验证|老司機驗證|请回答以下问题|請回答以下問題|答对.*进入|答對.*進入|年满\s*18\s*(?:周)?岁|年滿\s*18\s*(?:周)?歲|未满\s*18\s*(?:周)?岁|未滿\s*18\s*(?:周)?歲|age\s*verification|are\s+you\s+(?:at\s+least\s+)?18|进入前请确认|進入前請確認|地区访问验证|地區訪問驗證)/i;

const JAVBUS_CLOUDFLARE_RE =
  /(?:just a moment\.\.\.|attention required!\s*\|\s*cloudflare|cf-browser-verification|_cf_chl_opt|cdn-cgi\/challenge-platform|challenges\.cloudflare\.com\/turnstile)/i;

const JAVBUS_EMPTY_TEXT_RE =
  /(?:沒有您要的結果|没有您要的结果|沒有找到任何|没有找到任何|沒有找到相關|没有找到相关|無相關結果|无相关结果|暫無影片|暂无影片|暫無資料|暂无资料|沒有影片|没有影片|no\s+results?\s+found|nothing\s+found|no\s+movies?\s+found|0\s+results?)/i;

const NEXT_LABEL_RE = /^(?:下一頁|下一页|next|›|»)$/i;

export function validateJavBusQueryParams(
  kind: string,
  params: Record<string, unknown> | null | undefined,
):
  | { ok: true; value: JavBusValidatedQuery }
  | { ok: false; error: RefreshError } {
  const queryDesc = JAVBUS_SOURCE_DESCRIPTOR.queries.find(
    (q) => q.kind === kind,
  );
  if (!queryDesc) {
    return {
      ok: false,
      error: {
        type: 'error',
        code: 'invalid_query',
        scope: 'query',
        message: `JavBus 不支持查询类型：${kind}`,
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
        message: `JavBus 查询参数无效：${Object.values(validation.errors).join('；')}`,
      },
    };
  }

  const catalog = String(validation.value.catalog ?? 'censored') as JavBusCatalog;
  if (!VALID_CATALOGS.has(catalog)) {
    return {
      ok: false,
      error: {
        type: 'error',
        code: 'invalid_query',
        scope: 'query',
        message: `JavBus 分区参数无效：${catalog}`,
      },
    };
  }

  const limitPages = Number(validation.value.limit_pages ?? 2);

  if (kind === 'latest') {
    return {
      ok: true,
      value: {
        kind: 'latest',
        catalog,
        limitPages,
      },
    };
  }

  if (kind === 'search') {
    const keyword = String(validation.value.keyword ?? '').trim();
    if (
      keyword.length === 0 ||
      keyword.length > 120 ||
      CONTROL_CHAR_RE.test(keyword) ||
      UNSAFE_PATH_KEYWORD_RE.test(keyword) ||
      keyword === '.' ||
      keyword === '..' ||
      keyword.includes('..') ||
      /^https?:\/\//i.test(keyword)
    ) {
      return {
        ok: false,
        error: {
          type: 'error',
          code: 'invalid_query',
          scope: 'query',
          message: 'JavBus 搜索关键词无效（禁止空值、URL、路径穿越或控制字符）',
        },
      };
    }
    return {
      ok: true,
      value: {
        kind: 'search',
        catalog,
        keyword,
        limitPages,
      },
    };
  }

  const entityType = String(validation.value.entity_type ?? '') as JavBusEntityType;
  if (!VALID_ENTITY_TYPES.has(entityType)) {
    return {
      ok: false,
      error: {
        type: 'error',
        code: 'invalid_query',
        scope: 'query',
        message: `JavBus 实体类型无效：${entityType}`,
      },
    };
  }

  const entityId = String(validation.value.entity_id ?? '').trim();
  if (!ENTITY_ID_RE.test(entityId)) {
    return {
      ok: false,
      error: {
        type: 'error',
        code: 'invalid_query',
        scope: 'query',
        message:
          'JavBus 实体 ID 格式无效（仅允许 1–64 位字母、数字、下划线或连字符）',
      },
    };
  }

  return {
    ok: true,
    value: {
      kind: 'entity',
      catalog,
      entityType,
      entityId,
      limitPages,
    },
  };
}

export function buildJavBusPageUrl(
  baseUrl: string,
  query: JavBusValidatedQuery,
  page: number,
): string {
  const origin = new URL(baseUrl).origin;
  const catalogPrefix = query.catalog === 'uncensored' ? '/uncensored' : '';

  if (query.kind === 'latest') {
    if (page <= 1) {
      return `${origin}${catalogPrefix || '/'}`;
    }
    return `${origin}${catalogPrefix}/page/${page}`;
  }

  if (query.kind === 'search') {
    const encoded = encodeURIComponent(query.keyword);
    if (page <= 1) {
      return `${origin}${catalogPrefix}/search/${encoded}`;
    }
    return `${origin}${catalogPrefix}/search/${encoded}/${page}`;
  }

  if (page <= 1) {
    return `${origin}${catalogPrefix}/${query.entityType}/${query.entityId}`;
  }
  return `${origin}${catalogPrefix}/${query.entityType}/${query.entityId}/${page}`;
}

/**
 * Detects JavBus driving-test / region verification / age confirmation pages.
 * NEVER attempts to solve or bypass any verification gate.
 */
export function detectJavBusGate(
  res: Pick<
    SafeHttpResponse,
    'status' | 'url' | 'finalUrl' | 'headers' | 'body' | 'contentType'
  >,
): RefreshError | null {
  const cfMitigated = res.headers.get('cf-mitigated')?.toLowerCase() ?? '';
  const bodySample = res.body.slice(0, 65_536);

  // Preserve Cloudflare / anti-bot classification as limited rather than age confirmation.
  if (
    cfMitigated.includes('challenge') ||
    JAVBUS_CLOUDFLARE_RE.test(bodySample)
  ) {
    return null;
  }

  let finalPathAndQuery = res.finalUrl;
  try {
    const parsed = new URL(res.finalUrl);
    finalPathAndQuery = `${parsed.pathname}${parsed.search}`;
  } catch {
    // keep raw string
  }

  if (JAVBUS_GATE_PATH_RE.test(finalPathAndQuery)) {
    return {
      type: 'error',
      code: 'confirmation_required',
      scope: 'source',
      message:
        'JavBus 跳转至驾考/地区或年龄确认页，需要人工确认（Shiome 不会自动绕过）',
    };
  }

  const isHtmlLike =
    res.contentType === '' ||
    res.contentType.includes('html') ||
    res.contentType.startsWith('text/');
  if (!isHtmlLike || bodySample.trim().length === 0) {
    return null;
  }

  if (JAVBUS_GATE_TITLE_RE.test(bodySample)) {
    return {
      type: 'error',
      code: 'confirmation_required',
      scope: 'source',
      message:
        'JavBus 返回驾考/年龄确认页面，需要人工确认后访问（Shiome 不会自动绕过）',
    };
  }

  const $ = loadHtml(res.body);
  const movieBoxes = $('#waterfall .movie-box').length;
  if (movieBoxes === 0) {
    const hasVerifyForm =
      $('form[action*="driver"], form[action*="verify"], form[action*="age"]').length > 0;
    const textSample = cleanText($('body').text()).slice(0, 8192);
    if (
      hasVerifyForm ||
      JAVBUS_GATE_BODY_RE.test(bodySample) ||
      JAVBUS_GATE_BODY_RE.test(textSample)
    ) {
      return {
        type: 'error',
        code: 'confirmation_required',
        scope: 'source',
        message:
          'JavBus 返回驾考验证或年龄确认门页，需要人工确认（Shiome 不会自动绕过）',
      };
    }
  }

  return null;
}

function extractMovieSlugFromUrl(resolvedUrl: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(resolvedUrl);
  } catch {
    return null;
  }
  const segments = parsed.pathname
    .split('/')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (segments.length === 0) {
    return null;
  }
  // Support /SSIS-001 or /en/SSIS-001 or /ja/SSIS-001
  let candidate: string;
  if (segments.length === 1) {
    candidate = segments[0]!;
  } else if (
    segments.length === 2 &&
    /^(?:en|ja|ko|zh)$/i.test(segments[0]!)
  ) {
    candidate = segments[1]!;
  } else {
    return null;
  }

  if (NON_MOVIE_SLUGS.has(candidate.toLowerCase())) {
    return null;
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{1,63}$/.test(candidate)) {
    return null;
  }
  return candidate;
}

function hasJavBusExplicitEmptyNotice($: CheerioAPI): boolean {
  const candidates = $(
    '.alert, .alert-danger, .alert-info, .alert-warning, .not-found, .empty, .no-result, .error-box, h3, h4, p',
  );
  let matched = false;
  candidates.each((_idx, el) => {
    if (matched) return;
    const text = cleanText($(el).text());
    if (text.length > 0 && text.length <= 400 && JAVBUS_EMPTY_TEXT_RE.test(text)) {
      matched = true;
    }
  });
  return matched;
}

function hasJavBusNextPage(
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

  const nextById = $('#next').first();
  if (
    nextById.length > 0 &&
    !nextById.hasClass('disabled') &&
    !nextById.closest('li').hasClass('disabled') &&
    checkHref(nextById.attr('href'))
  ) {
    return true;
  }

  const nextRel = $('a[rel="next"]').first();
  if (
    nextRel.length > 0 &&
    !nextRel.hasClass('disabled') &&
    !nextRel.closest('li').hasClass('disabled') &&
    checkHref(nextRel.attr('href'))
  ) {
    return true;
  }

  const activeNext = $('.pagination li.active + li:not(.disabled) a[href]').first();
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

export function parseJavBusListPage(
  html: string,
  opts: {
    pageUrl: string;
    catalog: JavBusCatalog;
    allowedHosts: readonly string[];
    allowLoopbackForTests?: boolean;
  },
): JavBusParseResult {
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
        message: `JavBus HTML 解析失败：${err instanceof Error ? err.message : String(err)}`,
      },
    };
  }

  const allowLoopbackForTests = opts.allowLoopbackForTests === true;
  const cardNodes = $('#waterfall .movie-box');

  if (cardNodes.length === 0) {
    if (hasJavBusExplicitEmptyNotice($)) {
      return {
        ok: true,
        page: {
          items: [],
          scanned: 0,
          hasNext: false,
          isExplicitEmpty: true,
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
          'JavBus 页面缺少有效作品卡片（空 #waterfall 骨架或结构已变化），且无明确无结果提示',
      },
    };
  }

  const items: EntryItem[] = [];
  const seenIds = new Set<string>();

  cardNodes.each((_idx, el) => {
    const card = $(el);
    const linkEl = card.is('a') ? card : card.find('a[href]').first();
    const rawHref = linkEl.attr('href');
    const resolvedUrl = resolveSafeUrl(rawHref, opts.pageUrl, opts.allowedHosts, {
      allowLoopbackForTests,
    });
    if (!resolvedUrl) {
      return;
    }

    const slug = extractMovieSlugFromUrl(resolvedUrl);
    if (!slug) {
      return;
    }

    const dates: string[] = [];
    card.find('date').each((_dIdx, dEl) => {
      const text = cleanText($(dEl).text());
      if (text.length > 0) {
        dates.push(text);
      }
    });

    let code = '';
    let releaseDate: string | undefined;
    if (dates.length >= 2) {
      code = dates[0]!;
      if (DATE_RE.test(dates[1]!)) {
        releaseDate = dates[1]!;
      }
    } else if (dates.length === 1) {
      if (DATE_RE.test(dates[0]!)) {
        releaseDate = dates[0]!;
        code = slug;
      } else {
        code = dates[0]!;
      }
    } else {
      code = slug;
    }

    const imgTitle = cleanText(card.find('img').first().attr('title'));
    let title = imgTitle;
    if (!title) {
      const spanClone = card.find('.photo-info span').first().clone();
      spanClone.find('date, .item-tag, button, div').remove();
      title = cleanText(spanClone.text()).replace(/\s*\/\s*$/, '').trim();
    }
    if (!title) {
      title = cleanText(linkEl.attr('title')) || code;
    }
    if (!title) {
      return;
    }

    const badges: string[] = [];
    card.find('.item-tag button, .item-tag .btn, .item-tag span').each((_bIdx, bEl) => {
      const badge = cleanText($(bEl).text());
      if (badge.length > 0 && !badges.includes(badge)) {
        badges.push(badge);
      }
    });

    const normalizedCode = code.trim();
    const key =
      normalizeAvKey(normalizedCode, 'javbus') ??
      normalizeAvKey(slug, 'javbus');

    const codeOrSlug = /^[A-Za-z0-9._-]+$/.test(normalizedCode)
      ? normalizedCode.toUpperCase()
      : slug.toUpperCase();
    const entryId = `javbus:${opts.catalog}:${codeOrSlug}`;
    if (seenIds.has(entryId)) {
      return;
    }
    seenIds.add(entryId);

    const metadata: JsonObject = {
      site: 'javbus',
      catalog: opts.catalog,
      code: normalizedCode || slug,
      url: resolvedUrl,
      ...(releaseDate ? { release_date: releaseDate } : {}),
      ...(badges.length > 0 ? { badges } : {}),
    };

    items.push({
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
    });
  });

  if (items.length === 0) {
    return {
      ok: false,
      error: {
        type: 'error',
        code: 'parse_failed',
        scope: 'query',
        message:
          'JavBus 页面 #waterfall 存在卡片元素但未能解析出有效条目，页面结构可能已变更',
      },
    };
  }

  return {
    ok: true,
    page: {
      items,
      scanned: cardNodes.length,
      hasNext: hasJavBusNextPage(
        $,
        opts.pageUrl,
        opts.allowedHosts,
        allowLoopbackForTests,
      ),
      isExplicitEmpty: false,
    },
  };
}
