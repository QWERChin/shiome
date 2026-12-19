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
import { JAVDB_SOURCE_DESCRIPTOR } from './descriptor.js';

export type JavDbSection = 'censored' | 'uncensored' | 'fc2' | 'western';
export type JavDbListFilter =
  | 'all'
  | 'playable'
  | 'single'
  | 'download'
  | 'cnsub'
  | 'review';
export type JavDbRankType = 'movies' | 'playback';
export type JavDbRankPeriod = 'daily' | 'weekly' | 'monthly';
export type JavDbHomeVft = '0' | '1' | '2' | '3' | '4';
export type JavDbHomeVst = '0' | '1' | '2';
export type JavDbSearchFilter = 'all' | 'actor' | 'maker' | 'series';

export type JavDbValidatedQuery =
  | {
      kind: 'tags';
      section: JavDbSection;
      cParams: readonly (readonly [string, string])[];
      limitPages: number;
    }
  | {
      kind: 'video_code';
      prefix: string;
      f: JavDbListFilter;
      limitPages: number;
    }
  | {
      kind: 'maker';
      makerId: string;
      f: JavDbListFilter;
      limitPages: number;
    }
  | {
      kind: 'series';
      seriesId: string;
      f: JavDbListFilter;
      limitPages: number;
    }
  | {
      kind: 'ranking';
      rankType: JavDbRankType;
      p: JavDbRankPeriod;
      t: JavDbSection;
      limitPages: number;
    }
  | {
      kind: 'home';
      vft: JavDbHomeVft;
      vst: JavDbHomeVst;
      limitPages: number;
    }
  | {
      kind: 'search';
      keyword: string;
      f: JavDbSearchFilter;
      limitPages: number;
    };

export interface JavDbParsedPage {
  items: EntryItem[];
  scanned: number;
  hasNext: boolean;
  isExplicitEmpty: boolean;
}

export type JavDbParseResult =
  | { ok: true; page: JavDbParsedPage }
  | { ok: false; error: RefreshError };

const VALID_SECTIONS = new Set<JavDbSection>([
  'censored',
  'uncensored',
  'fc2',
  'western',
]);
const VALID_LIST_FILTERS = new Set<JavDbListFilter>([
  'all',
  'playable',
  'single',
  'download',
  'cnsub',
  'review',
]);
const VALID_RANK_TYPES = new Set<JavDbRankType>(['movies', 'playback']);
const VALID_RANK_PERIODS = new Set<JavDbRankPeriod>([
  'daily',
  'weekly',
  'monthly',
]);
const VALID_HOME_VFT = new Set<JavDbHomeVft>(['0', '1', '2', '3', '4']);
const VALID_HOME_VST = new Set<JavDbHomeVst>(['0', '1', '2']);
const VALID_SEARCH_FILTERS = new Set<JavDbSearchFilter>([
  'all',
  'actor',
  'maker',
  'series',
]);

const PATH_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
const C_PAIR_RE = /^(c\d{1,4})=([A-Za-z0-9_-]{1,64})$/;
const MAX_C_PARAMS = 32;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const DETAIL_PATH_RE = /^\/v\/([A-Za-z0-9_-]{1,64})\/?$/i;
const DATE_EXTRACT_RE = /\b(\d{4}-\d{2}-\d{2})\b/;

const JAVDB_LOGIN_PATH_RE = /\/(?:login|users\/sign_in|sign_in)(?:\/|$|\?)/i;
const JAVDB_AGE_GATE_PATH_RE = /(?:\/over18|\/age[_-]?check|[?&]over18=)/i;
const JAVDB_AGE_GATE_TEXT_RE =
  /(?:未滿\s*18\s*歲|未满\s*18\s*岁|我已滿\s*18\s*歲|我已满\s*18\s*岁|年滿\s*18\s*歲|年满\s*18\s*岁|are\s+you\s+(?:at\s+least\s+)?18|over\s*18\s*(?:only|confirmation)|年龄确认|年齡確認|成人內容警告|成人内容警告)/i;
const JAVDB_LOGIN_TEXT_RE =
  /(?:請先登入|请先登录|需要登入|需要登录|此頁面需要登入|此页面需要登录|登入帳號|登录账号|sign\s+in\s+to\s+continue|please\s+log\s+in)/i;
const JAVDB_EMPTY_TEXT_RE =
  /(?:暫無內容|暂无内容|暫無資料|暂无资料|暫無影片|暂无影片|沒有找到|没有找到|沒有相關|没有相关|空空如也|no\s+content|no\s+results?|nothing\s+found|0\s*(?:條|条|个|個)?\s*(?:結果|结果|影片))/i;

/**
 * Parses and strictly validates JavDB multi-parameter tag query string (c<N>=<val>).
 * Rejects any non-c<digits> key, URL fragments, empty segments, or duplicate keys,
 * and returns pairs sorted stably by numeric tag key.
 */
export function parseJavDbCParams(
  raw: string,
):
  | { ok: true; pairs: readonly (readonly [string, string])[] }
  | { ok: false; message: string } {
  const normalized = raw.replace(/\r\n?/g, '\n').trim();
  if (normalized.length === 0) {
    return { ok: false, message: '标签参数组合不能为空' };
  }
  if (
    normalized.includes('://') ||
    normalized.includes('?') ||
    normalized.includes('#') ||
    normalized.includes('/')
  ) {
    return {
      ok: false,
      message: '标签参数组合仅接受 c<数字>=<值> 对，禁止传入 URL 或路径字符',
    };
  }

  const tokens = normalized.split(/\s*(?:[&,]\s*|\n+)\s*/);
  if (tokens.length === 0 || tokens.length > MAX_C_PARAMS) {
    return {
      ok: false,
      message: `标签参数对数量无效（需在 1–${MAX_C_PARAMS} 组之间）`,
    };
  }

  const seenKeys = new Set<string>();
  const parsedPairs: [string, string][] = [];

  for (const token of tokens) {
    const trimmed = token.trim();
    const match = C_PAIR_RE.exec(trimmed);
    if (!match?.[1] || !match[2]) {
      return {
        ok: false,
        message: `检测到非法标签参数 "${trimmed || '(空)'}"：仅允许严格匹配 ^c\\d+=[A-Za-z0-9_-]+$ 的参数对`,
      };
    }
    const key = match[1];
    const val = match[2];
    if (seenKeys.has(key)) {
      return {
        ok: false,
        message: `标签参数 "${key}" 重复出现`,
      };
    }
    seenKeys.add(key);
    parsedPairs.push([key, val]);
  }

  parsedPairs.sort(([a], [b]) => {
    const numDiff = Number(a.slice(1)) - Number(b.slice(1));
    if (numDiff !== 0) {
      return numDiff;
    }
    return a.localeCompare(b);
  });

  return { ok: true, pairs: parsedPairs };
}

export function validateJavDbQueryParams(
  kind: string,
  params: Record<string, unknown> | null | undefined,
):
  | { ok: true; value: JavDbValidatedQuery }
  | { ok: false; error: RefreshError } {
  const queryDesc = JAVDB_SOURCE_DESCRIPTOR.queries.find(
    (q) => q.kind === kind,
  );
  if (!queryDesc) {
    return {
      ok: false,
      error: {
        type: 'error',
        code: 'invalid_query',
        scope: 'query',
        message: `JavDB 不支持查询类型：${kind}`,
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
        message: `JavDB 查询参数无效：${Object.values(validation.errors).join('；')}`,
      },
    };
  }

  const limitPages = Number(validation.value.limit_pages ?? 2);

  switch (kind) {
    case 'tags': {
      const section = String(validation.value.section ?? 'censored') as JavDbSection;
      if (!VALID_SECTIONS.has(section)) {
        return {
          ok: false,
          error: {
            type: 'error',
            code: 'invalid_query',
            scope: 'query',
            message: `JavDB 标签分区无效：${section}`,
          },
        };
      }
      const parsedC = parseJavDbCParams(String(validation.value.c_params ?? ''));
      if (!parsedC.ok) {
        return {
          ok: false,
          error: {
            type: 'error',
            code: 'invalid_query',
            scope: 'query',
            message: `JavDB 标签参数无效：${parsedC.message}`,
          },
        };
      }
      return {
        ok: true,
        value: {
          kind: 'tags',
          section,
          cParams: parsedC.pairs,
          limitPages,
        },
      };
    }

    case 'video_code': {
      const prefix = String(validation.value.prefix ?? '').trim();
      const f = String(validation.value.f ?? 'all') as JavDbListFilter;
      if (!PATH_ID_RE.test(prefix)) {
        return {
          ok: false,
          error: {
            type: 'error',
            code: 'invalid_query',
            scope: 'query',
            message:
              'JavDB 番号前缀格式无效（仅允许 1–32 位字母、数字、下划线或连字符）',
          },
        };
      }
      if (!VALID_LIST_FILTERS.has(f)) {
        return {
          ok: false,
          error: {
            type: 'error',
            code: 'invalid_query',
            scope: 'query',
            message: `JavDB 筛选参数 f 无效：${f}`,
          },
        };
      }
      return {
        ok: true,
        value: {
          kind: 'video_code',
          prefix,
          f,
          limitPages,
        },
      };
    }

    case 'maker': {
      const makerId = String(validation.value.maker_id ?? '').trim();
      const f = String(validation.value.f ?? 'all') as JavDbListFilter;
      if (!PATH_ID_RE.test(makerId)) {
        return {
          ok: false,
          error: {
            type: 'error',
            code: 'invalid_query',
            scope: 'query',
            message:
              'JavDB 制作商 ID 格式无效（仅允许 1–32 位字母、数字、下划线或连字符）',
          },
        };
      }
      if (!VALID_LIST_FILTERS.has(f)) {
        return {
          ok: false,
          error: {
            type: 'error',
            code: 'invalid_query',
            scope: 'query',
            message: `JavDB 筛选参数 f 无效：${f}`,
          },
        };
      }
      return {
        ok: true,
        value: {
          kind: 'maker',
          makerId,
          f,
          limitPages,
        },
      };
    }

    case 'series': {
      const seriesId = String(validation.value.series_id ?? '').trim();
      const f = String(validation.value.f ?? 'all') as JavDbListFilter;
      if (!PATH_ID_RE.test(seriesId)) {
        return {
          ok: false,
          error: {
            type: 'error',
            code: 'invalid_query',
            scope: 'query',
            message:
              'JavDB 系列 ID 格式无效（仅允许 1–32 位字母、数字、下划线或连字符）',
          },
        };
      }
      if (!VALID_LIST_FILTERS.has(f)) {
        return {
          ok: false,
          error: {
            type: 'error',
            code: 'invalid_query',
            scope: 'query',
            message: `JavDB 筛选参数 f 无效：${f}`,
          },
        };
      }
      return {
        ok: true,
        value: {
          kind: 'series',
          seriesId,
          f,
          limitPages,
        },
      };
    }

    case 'ranking': {
      const rankType = String(validation.value.rank_type ?? 'movies') as JavDbRankType;
      const p = String(validation.value.p ?? 'daily') as JavDbRankPeriod;
      const t = String(validation.value.t ?? 'censored') as JavDbSection;
      if (!VALID_RANK_TYPES.has(rankType)) {
        return {
          ok: false,
          error: {
            type: 'error',
            code: 'invalid_query',
            scope: 'query',
            message: `JavDB 榜单类型无效：${rankType}`,
          },
        };
      }
      if (!VALID_RANK_PERIODS.has(p)) {
        return {
          ok: false,
          error: {
            type: 'error',
            code: 'invalid_query',
            scope: 'query',
            message: `JavDB 榜单周期无效：${p}`,
          },
        };
      }
      if (!VALID_SECTIONS.has(t)) {
        return {
          ok: false,
          error: {
            type: 'error',
            code: 'invalid_query',
            scope: 'query',
            message: `JavDB 榜单分区无效：${t}`,
          },
        };
      }
      return {
        ok: true,
        value: {
          kind: 'ranking',
          rankType,
          p,
          t,
          limitPages,
        },
      };
    }

    case 'home': {
      const vft = String(validation.value.vft ?? '0') as JavDbHomeVft;
      const vst = String(validation.value.vst ?? '0') as JavDbHomeVst;
      if (!VALID_HOME_VFT.has(vft) || !VALID_HOME_VST.has(vst)) {
        return {
          ok: false,
          error: {
            type: 'error',
            code: 'invalid_query',
            scope: 'query',
            message: `JavDB 首页筛选参数无效（vft=${vft}, vst=${vst}）`,
          },
        };
      }
      return {
        ok: true,
        value: {
          kind: 'home',
          vft,
          vst,
          limitPages,
        },
      };
    }

    case 'search': {
      const keyword = String(validation.value.keyword ?? '').trim();
      const f = String(validation.value.f ?? 'all') as JavDbSearchFilter;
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
            message: 'JavDB 搜索关键词无效（禁止空值、完整 URL 或控制字符）',
          },
        };
      }
      if (!VALID_SEARCH_FILTERS.has(f)) {
        return {
          ok: false,
          error: {
            type: 'error',
            code: 'invalid_query',
            scope: 'query',
            message: `JavDB 搜索范围参数 f 无效：${f}`,
          },
        };
      }
      return {
        ok: true,
        value: {
          kind: 'search',
          keyword,
          f,
          limitPages,
        },
      };
    }

    default:
      return {
        ok: false,
        error: {
          type: 'error',
          code: 'invalid_query',
          scope: 'query',
          message: `JavDB 不支持查询类型：${kind}`,
        },
      };
  }
}

export function buildJavDbPageUrl(
  baseUrl: string,
  query: JavDbValidatedQuery,
  page: number,
): string {
  const origin = new URL(baseUrl).origin;
  const searchParams = new URLSearchParams();
  let pathname = '/';

  switch (query.kind) {
    case 'tags': {
      pathname =
        query.section === 'censored' ? '/tags' : `/tags/${query.section}`;
      for (const [k, v] of query.cParams) {
        searchParams.append(k, v);
      }
      break;
    }
    case 'video_code': {
      pathname = `/video_codes/${query.prefix}`;
      searchParams.set('f', query.f);
      break;
    }
    case 'maker': {
      pathname = `/makers/${query.makerId}`;
      searchParams.set('f', query.f);
      break;
    }
    case 'series': {
      pathname = `/series/${query.seriesId}`;
      searchParams.set('f', query.f);
      break;
    }
    case 'ranking': {
      pathname = `/rankings/${query.rankType}`;
      searchParams.set('p', query.p);
      searchParams.set('t', query.t);
      break;
    }
    case 'home': {
      pathname = '/';
      searchParams.set('vft', query.vft);
      searchParams.set('vst', query.vst);
      break;
    }
    case 'search': {
      pathname = '/search';
      searchParams.set('q', query.keyword);
      searchParams.set('f', query.f);
      break;
    }
  }

  if (page > 1) {
    searchParams.set('page', String(page));
  }

  const qs = searchParams.toString();
  return qs.length > 0 ? `${origin}${pathname}?${qs}` : `${origin}${pathname}`;
}

/**
 * Detects JavDB-specific login gates (/login form/redirect) and over-18 age modal/pages.
 * NEVER clicks through or sets age/login cookies.
 */
export function detectJavDbBlock(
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

  if (JAVDB_LOGIN_PATH_RE.test(finalPathAndQuery)) {
    return {
      type: 'error',
      code: 'auth_required',
      scope: 'query',
      message: 'JavDB 重定向至登录页面，该查询需要登录访问（Shiome 不会绕过）',
    };
  }

  if (JAVDB_AGE_GATE_PATH_RE.test(finalPathAndQuery)) {
    return {
      type: 'error',
      code: 'confirmation_required',
      scope: 'source',
      message: 'JavDB 跳转至年龄确认页，需要人工确认（Shiome 不会自动绕过）',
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

  // Active over-18 modal explicitly blocks access even if background DOM exists
  if (
    $('.over18-modal.is-active, .modal.over18-modal.is-active, #over18-modal.is-active')
      .length > 0
  ) {
    return {
      type: 'error',
      code: 'confirmation_required',
      scope: 'source',
      message:
        'JavDB 弹出未满 18 岁年龄确认门，需要人工确认后访问（Shiome 不会自动点击或绕过）',
    };
  }

  const cardCount = $('.movie-list .item, .movie-list a.box[href*="/v/"]').length;
  if (cardCount === 0) {
    const hasLoginForm =
      $(
        'form[action*="/login"], form[action*="/sign_in"], form[action*="/users/sign_in"]',
      ).length > 0 || $('input[type="password"]').length > 0;
    const bodyText = cleanText($('body').text()).slice(0, 8192);

    if (hasLoginForm || JAVDB_LOGIN_TEXT_RE.test(bodyText)) {
      return {
        type: 'error',
        code: 'auth_required',
        scope: 'query',
        message: 'JavDB 返回登录表单或需登录提示，当前查询无法匿名访问',
      };
    }

    if (
      $('.over18-modal, #over18-modal').length > 0 ||
      JAVDB_AGE_GATE_TEXT_RE.test(bodyText)
    ) {
      return {
        type: 'error',
        code: 'confirmation_required',
        scope: 'source',
        message:
          'JavDB 返回年龄确认提示页，需要人工确认（Shiome 不会自动绕过）',
      };
    }
  }

  return null;
}

function parseJavDbScore(rawScoreText: string): {
  rating?: number;
  ratingCount?: number;
} {
  const cleaned = cleanText(rawScoreText);
  if (!cleaned) {
    return {};
  }

  let rating: number | undefined;
  const scoreMatch = /(\d(?:\.\d{1,2})?)\s*(?:分|,|，|\(|\/5|stars?|$)/i.exec(
    cleaned,
  );
  if (scoreMatch?.[1]) {
    const val = Number(scoreMatch[1]);
    if (Number.isFinite(val) && val >= 0 && val <= 5) {
      rating = val;
    }
  }

  let ratingCount: number | undefined;
  const countMatch =
    /(?:由|by)\s*([\d,]+)\s*(?:人|users?|votes?|ratings?)|\(([\d,]+)\s*(?:人|users?|votes?|ratings?)?\)/i.exec(
      cleaned,
    );
  const rawCount = countMatch?.[1] ?? countMatch?.[2];
  if (rawCount) {
    const count = Number(rawCount.replace(/,/g, ''));
    if (Number.isInteger(count) && count >= 0) {
      ratingCount = count;
    }
  }

  return {
    ...(rating !== undefined ? { rating } : {}),
    ...(ratingCount !== undefined ? { ratingCount } : {}),
  };
}

function hasJavDbExplicitEmptyNotice($: CheerioAPI): boolean {
  const explicit = $('.empty-message, .no-result, .no-results');
  if (explicit.length > 0 && cleanText(explicit.text()).length > 0) {
    return true;
  }

  const candidates = $(
    '.empty-message, .notification, .alert, .message-body, .section p, .container p, h3, h4',
  );
  let matched = false;
  candidates.each((_idx, el) => {
    if (matched) return;
    const text = cleanText($(el).text());
    if (text.length > 0 && text.length <= 400 && JAVDB_EMPTY_TEXT_RE.test(text)) {
      matched = true;
    }
  });
  return matched;
}

function hasJavDbNextPage(
  $: CheerioAPI,
  pageUrl: string,
  allowedHosts: readonly string[],
  allowLoopbackForTests: boolean,
): boolean {
  const checkAnchor = (selector: string): boolean => {
    const el = $(selector).first();
    if (el.length === 0) return false;
    if (
      el.attr('disabled') !== undefined ||
      el.hasClass('disabled') ||
      el.hasClass('is-disabled') ||
      el.closest('li').hasClass('disabled')
    ) {
      return false;
    }
    const href = el.attr('href');
    if (!href) return false;
    return (
      resolveSafeUrl(href, pageUrl, allowedHosts, {
        allowLoopbackForTests,
      }) !== null
    );
  };

  if (checkAnchor('a.pagination-next[href]')) {
    return true;
  }
  if (checkAnchor('a[rel="next"][href]')) {
    return true;
  }
  if (checkAnchor('.pagination .pagination-list li:has(a.is-current) + li a[href]')) {
    return true;
  }
  return false;
}

export function parseJavDbListPage(
  html: string,
  opts: {
    pageUrl: string;
    allowedHosts: readonly string[];
    allowLoopbackForTests?: boolean;
  },
): JavDbParseResult {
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
        message: `JavDB HTML 解析失败：${err instanceof Error ? err.message : String(err)}`,
      },
    };
  }

  const allowLoopbackForTests = opts.allowLoopbackForTests === true;
  let cardNodes = $('.movie-list .item');
  if (cardNodes.length === 0) {
    cardNodes = $('.movie-list a.box[href*="/v/"]');
  }

  if (cardNodes.length === 0) {
    if (hasJavDbExplicitEmptyNotice($)) {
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
          'JavDB 页面缺少有效作品卡片（空 .movie-list 骨架或结构已变化），且无明确无结果提示',
      },
    };
  }

  const items: EntryItem[] = [];
  const seenIds = new Set<string>();

  cardNodes.each((_idx, el) => {
    const card = $(el);
    const linkEl = card.is('a')
      ? card
      : card.find('a.box[href], a[href*="/v/"]').first();
    const rawHref = linkEl.attr('href');
    const resolvedUrl = resolveSafeUrl(rawHref, opts.pageUrl, opts.allowedHosts, {
      allowLoopbackForTests,
    });
    if (!resolvedUrl) {
      return;
    }

    let vid: string | null = null;
    try {
      const parsed = new URL(resolvedUrl);
      const match = DETAIL_PATH_RE.exec(parsed.pathname);
      if (match?.[1]) {
        vid = match[1];
      }
    } catch {
      vid = null;
    }
    if (!vid) {
      return;
    }

    const code = cleanText(
      card.find('.video-title strong').first().text() ||
        card.find('.uid').first().text(),
    );

    const titleEl = card.find('.video-title').first();
    let title = '';
    if (titleEl.length > 0) {
      const clone = titleEl.clone();
      clone.find('strong').remove();
      title = cleanText(clone.text());
    }
    if (!title) {
      const attrTitle = cleanText(linkEl.attr('title'));
      if (attrTitle) {
        title = attrTitle;
      }
    }
    if (!title) {
      title = code;
    }
    if (!title) {
      return;
    }

    const scoreText = cleanText(
      card.find('.score .value').first().text() ||
        card.find('.score').first().text(),
    );
    const { rating, ratingCount } = parseJavDbScore(scoreText);

    const metaText = cleanText(card.find('.meta').first().text());
    const dateMatch = DATE_EXTRACT_RE.exec(metaText);
    const releaseDate = dateMatch?.[1];

    const tags: string[] = [];
    card.find('.tags .tag').each((_tIdx, tEl) => {
      const t = cleanText($(tEl).text());
      if (t.length > 0 && !tags.includes(t)) {
        tags.push(t);
      }
    });

    const entryId = `javdb:${vid}`;
    if (seenIds.has(entryId)) {
      return;
    }
    seenIds.add(entryId);

    const key = code ? normalizeAvKey(code, 'javdb') : null;

    const metadata: JsonObject = {
      site: 'javdb',
      vid,
      ...(code ? { code } : {}),
      url: resolvedUrl,
      ...(releaseDate ? { release_date: releaseDate } : {}),
      ...(rating !== undefined ? { rating } : {}),
      ...(ratingCount !== undefined ? { rating_count: ratingCount } : {}),
      ...(tags.length > 0 ? { tags } : {}),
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
          'JavDB 页面 .movie-list 存在卡片元素但未能解析出有效条目，页面结构可能已变更',
      },
    };
  }

  return {
    ok: true,
    page: {
      items,
      scanned: cardNodes.length,
      hasNext: hasJavDbNextPage(
        $,
        opts.pageUrl,
        opts.allowedHosts,
        allowLoopbackForTests,
      ),
      isExplicitEmpty: false,
    },
  };
}
