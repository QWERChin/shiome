import {
  validateQueryParams,
  type EntryItem,
  type JsonObject,
  type RefreshError,
  type RefreshInput,
  type RefreshResult,
  type SourceRefreshContext,
  type SourceRuntime,
} from '@shiome/shared';
import {
  SafeHttpClient,
  classifyHttpError,
  classifyHttpResponse,
  cleanText,
  hasAnySelector,
  isLoopbackHostname,
  loadHtml,
  normalizeAvKey,
  normalizeHostname,
  parseContentType,
  resolveSafeUrl,
  type CheerioAPI,
  type SafeHttpResponse,
} from '../shared/index.js';
import {
  CARIBBEANCOM_ALLOWED_HOSTS,
  CARIBBEANCOM_SOURCE_DESCRIPTOR,
} from './descriptors.js';

export type CaribbeancomRankingPeriod = 'weekly' | 'monthly';

export interface CaribbeancomRuntimeOptions {
  fetchImpl?: typeof fetch;
  allowLoopbackForTests?: boolean;
  baseUrlOverride?: string;
  minIntervalMs?: number;
  timeoutMs?: number;
}

export interface CaribbeancomParsedPage {
  items: EntryItem[];
  scanned: number;
  hasNext: boolean;
  nextUrl?: string;
}

export type CaribbeancomParseResult =
  | { ok: true; page: CaribbeancomParsedPage }
  | { ok: false; error: RefreshError };

export interface ParseCaribbeancomOptions {
  kind: 'ranking' | 'catalog' | 'search';
  baseUrl: string;
  pageNumber: number;
  allowedHosts: readonly string[];
  allowLoopbackForTests?: boolean;
  categoryId?: string;
}

const DEFAULT_BASE_URL = 'https://www.caribbeancom.com';
const SAFE_CATEGORY_ID_RE = /^\d{1,8}$/;
const MOVIE_PAGE_ID_RE = /\/moviepages\/(\d{6}-\d{3})(?:\/|$|\?)/i;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const CARIB_AGE_GATE_TITLE_RE =
  /(?:年齢確認|年齢認証|age\s*(?:check|verification|gate)|over\s*18)/i;

const CARIB_AGE_GATE_RE =
  /(?:年齢確認|年齢認証|18歳以上(?:ですか|の方のみ入場)|成人向けサイトへの入場|over\s*18\s*(?:only|years)|enter\s+site[\s\S]{0,120}18|age[_-]?(?:check|gate|confirm))/i;

const CARIB_GEO_BLOCK_RE =
  /(?:アクセスが制限されています|国外からのアクセス|not\s+available\s+in\s+your\s+(?:area|region|country))/i;

const CARIB_EMPTY_RESULT_RE =
  /(?:該当する動画は見つかりませんでした|動画が見つかりませんでした|見つかりません|検索結果はありません|該当する[^\n]{0,20}ありません|\(\s*0\s*件\s*\)|0\s*件|no\s+(?:movies|videos|results)\s+found)/i;

// -----------------------------------------------------------------------------
// EUC-JP encoding & decoding helpers built on Node's built-in TextDecoder('euc-jp')
// -----------------------------------------------------------------------------

let cachedEucJpEncodeMap: Map<string, Uint8Array> | null = null;

function getEucJpEncodeMap(): Map<string, Uint8Array> {
  if (cachedEucJpEncodeMap) {
    return cachedEucJpEncodeMap;
  }

  const map = new Map<string, Uint8Array>();
  const decoder = new TextDecoder('euc-jp', { fatal: false });

  // 1. JIS X 0208 two-byte sequences (0xA1..0xFE x 0xA1..0xFE), separated by NUL (0x00)
  // so every pair aligns 1-to-1 after split('\0').
  const jis0208Count = 94 * 94;
  const jis0208Buf = new Uint8Array(jis0208Count * 3);
  let pos = 0;
  for (let b1 = 0xa1; b1 <= 0xfe; b1 += 1) {
    for (let b2 = 0xa1; b2 <= 0xfe; b2 += 1) {
      jis0208Buf[pos] = b1;
      jis0208Buf[pos + 1] = b2;
      jis0208Buf[pos + 2] = 0x00;
      pos += 3;
    }
  }
  const jis0208Decoded = decoder.decode(jis0208Buf).split('\0');
  let idx = 0;
  for (let b1 = 0xa1; b1 <= 0xfe; b1 += 1) {
    for (let b2 = 0xa1; b2 <= 0xfe; b2 += 1) {
      const ch = jis0208Decoded[idx] ?? '';
      idx += 1;
      if (ch.length > 0 && !ch.includes('\uFFFD') && !map.has(ch)) {
        map.set(ch, new Uint8Array([b1, b2]));
      }
    }
  }

  // 2. Half-width Katakana SS2 (0x8E 0xA1..0xDF)
  const ss2Buf = new Uint8Array(63 * 3);
  pos = 0;
  for (let b2 = 0xa1; b2 <= 0xdf; b2 += 1) {
    ss2Buf[pos] = 0x8e;
    ss2Buf[pos + 1] = b2;
    ss2Buf[pos + 2] = 0x00;
    pos += 3;
  }
  const ss2Decoded = decoder.decode(ss2Buf).split('\0');
  for (let i = 0; i < 63; i += 1) {
    const ch = ss2Decoded[i] ?? '';
    if (ch.length > 0 && !ch.includes('\uFFFD') && !map.has(ch)) {
      map.set(ch, new Uint8Array([0x8e, 0xa1 + i]));
    }
  }

  // 3. JIS X 0212 supplementary SS3 (0x8F 0xA1..0xFE 0xA1..0xFE)
  const ss3Buf = new Uint8Array(jis0208Count * 4);
  pos = 0;
  for (let b1 = 0xa1; b1 <= 0xfe; b1 += 1) {
    for (let b2 = 0xa1; b2 <= 0xfe; b2 += 1) {
      ss3Buf[pos] = 0x8f;
      ss3Buf[pos + 1] = b1;
      ss3Buf[pos + 2] = b2;
      ss3Buf[pos + 3] = 0x00;
      pos += 4;
    }
  }
  const ss3Decoded = decoder.decode(ss3Buf).split('\0');
  idx = 0;
  for (let b1 = 0xa1; b1 <= 0xfe; b1 += 1) {
    for (let b2 = 0xa1; b2 <= 0xfe; b2 += 1) {
      const ch = ss3Decoded[idx] ?? '';
      idx += 1;
      if (ch.length > 0 && !ch.includes('\uFFFD') && !map.has(ch)) {
        map.set(ch, new Uint8Array([0x8f, b1, b2]));
      }
    }
  }

  cachedEucJpEncodeMap = map;
  return map;
}

/**
 * Decodes raw EUC-JP response bytes into a UTF-16 string via TextDecoder('euc-jp').
 */
export function decodeEucJpBytes(bytes: Uint8Array): string {
  return new TextDecoder('euc-jp', { fatal: false }).decode(bytes);
}

/**
 * Encodes a Unicode string into EUC-JP bytes.
 * Returns null if any character cannot be represented in EUC-JP.
 */
export function encodeEucJpBytes(input: string): Uint8Array | null {
  const bytes: number[] = [];
  let table: Map<string, Uint8Array> | null = null;

  for (const ch of input) {
    const code = ch.codePointAt(0);
    if (code === undefined) {
      return null;
    }
    if (code <= 0x7f) {
      bytes.push(code);
      continue;
    }
    if (!table) {
      table = getEucJpEncodeMap();
    }
    const mapped = table.get(ch);
    if (!mapped) {
      return null;
    }
    for (const b of mapped) {
      bytes.push(b);
    }
  }

  return new Uint8Array(bytes);
}

/**
 * Encodes a search keyword using EUC-JP bytes and RFC 3986 percent-encoding.
 * Returns null if any character is not representable in EUC-JP.
 */
export function encodeEucJpQueryComponent(input: string): string | null {
  const encoded = encodeEucJpBytes(input.normalize('NFKC'));
  if (!encoded) {
    return null;
  }

  let out = '';
  for (const byte of encoded) {
    const isUnreserved =
      (byte >= 0x41 && byte <= 0x5a) || // A-Z
      (byte >= 0x61 && byte <= 0x7a) || // a-z
      (byte >= 0x30 && byte <= 0x39) || // 0-9
      byte === 0x2d || // -
      byte === 0x5f || // _
      byte === 0x2e || // .
      byte === 0x7e; // ~
    if (isUnreserved) {
      out += String.fromCharCode(byte);
    } else {
      out += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
    }
  }
  return out;
}

// -----------------------------------------------------------------------------
// HTML Parsing & Restriction Detection
// -----------------------------------------------------------------------------

function normalizeDateText(raw: string): string | undefined {
  const match = /(\d{4})[./-](\d{1,2})[./-](\d{1,2})/.exec(raw);
  if (!match) {
    return undefined;
  }
  return `${match[1]}-${match[2]!.padStart(2, '0')}-${match[3]!.padStart(2, '0')}`;
}

export function detectCaribbeancomRestriction(
  html: string,
  $: CheerioAPI,
  hasValidCards: boolean,
  hasValidEmptyListContainer = false,
): RefreshError | null {
  if (hasValidCards) {
    return null;
  }

  const titleText = cleanText($('title').text());
  const bodySample = cleanText($('body').text()).slice(0, 12_000);
  const combined = `${titleText} ${bodySample}`;

  if (CARIB_GEO_BLOCK_RE.test(combined)) {
    return {
      type: 'error',
      code: 'limited',
      scope: 'source',
      message: 'Caribbeancom 返回地区访问限制提示，当前访问受限',
    };
  }

  const hasExplicitAgeGateElement =
    hasAnySelector($, ['#age_check', '.age-check', '.age-gate', 'form[action*="age"]']) ||
    CARIB_AGE_GATE_TITLE_RE.test(titleText);

  if (
    hasExplicitAgeGateElement ||
    (!hasValidEmptyListContainer &&
      (CARIB_AGE_GATE_RE.test(combined) ||
        CARIB_AGE_GATE_RE.test(html.slice(0, 16_384))))
  ) {
    return {
      type: 'error',
      code: 'confirmation_required',
      scope: 'source',
      message:
        'Caribbeancom 返回年龄确认页面，需要人工确认（Shiome 严禁自动点击或绕过）',
    };
  }

  return null;
}

function findNextPageUrl(
  $: CheerioAPI,
  options: ParseCaribbeancomOptions,
): string | undefined {
  const nextPage = options.pageNumber + 1;
  const pagerLinks = $(
    'a[rel="next"], .pagination a[href], .pager a[href], nav.pagination a[href]',
  );

  let found: string | undefined;
  pagerLinks.each((_idx, el) => {
    if (found) {
      return;
    }
    const anchor = $(el);
    if (
      anchor.hasClass('disabled') ||
      anchor.parent().hasClass('disabled') ||
      anchor.attr('aria-disabled') === 'true'
    ) {
      return;
    }

    const href = anchor.attr('href');
    const resolved = resolveSafeUrl(href, options.baseUrl, options.allowedHosts, {
      allowLoopbackForTests: options.allowLoopbackForTests,
    });
    if (!resolved) {
      return;
    }

    const rel = (anchor.attr('rel') ?? '').toLowerCase();
    const text = cleanText(anchor.text()).toLowerCase();
    const className = (anchor.attr('class') ?? '').toLowerCase();
    if (
      rel === 'next' ||
      className.includes('next') ||
      anchor.parent().hasClass('next') ||
      text === 'next' ||
      text === '次へ' ||
      text === '次のページ' ||
      text === '›' ||
      text === '»'
    ) {
      found = resolved;
      return;
    }

    try {
      const parsed = new URL(resolved);
      const pageParam = parsed.searchParams.get('page');
      if (pageParam && Number(pageParam) === nextPage) {
        found = resolved;
        return;
      }
      if (
        options.kind === 'search' &&
        new RegExp(`/${nextPage}\\.html$`).test(parsed.pathname)
      ) {
        found = resolved;
        return;
      }
      if (
        options.kind === 'catalog' &&
        (parsed.pathname.endsWith(`/all${nextPage}.htm`) ||
          (options.categoryId &&
            parsed.pathname.endsWith(
              `/category${options.categoryId}_${nextPage}.htm`,
            )))
      ) {
        found = resolved;
      }
    } catch {
      // ignore
    }
  });

  return found;
}

export function parseCaribbeancomHtml(
  html: string,
  options: ParseCaribbeancomOptions,
): CaribbeancomParseResult {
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
        message: `Caribbeancom HTML 解析失败：${err instanceof Error ? err.message : String(err)}`,
      },
    };
  }

  const containerSelectors =
    options.kind === 'ranking'
      ? ['.is-movie-ranking', '.ranking-list', '#movie-ranking']
      : ['.grid.is-movie', '.movie-list', '.search-result', '#search-results'];

  const cardSelector =
    options.kind === 'ranking'
      ? '.is-movie-ranking a.entry, .is-movie-ranking .entry, .ranking-list .entry, #movie-ranking .entry'
      : '.grid.is-movie .entry, .movie-list .entry, .search-result .entry, #search-results .entry';

  const cards = $(cardSelector);

  const bodyText = cleanText($('body').text());
  const hasExplicitEmptyNotice =
    hasAnySelector($, ['.no-result', '.empty-message', '.c-empty']) ||
    CARIB_EMPTY_RESULT_RE.test(bodyText);
  const hasContainer = hasAnySelector($, containerSelectors);

  const restriction = detectCaribbeancomRestriction(
    html,
    $,
    cards.length > 0,
    options.kind !== 'ranking' && hasContainer && hasExplicitEmptyNotice,
  );
  if (restriction) {
    return { ok: false, error: restriction };
  }

  if (cards.length === 0) {
    if (options.kind === 'ranking') {
      if (options.pageNumber === 1) {
        return {
          ok: false,
          error: {
            type: 'error',
            code: 'parse_failed',
            scope: 'query',
            message: 'Caribbeancom 官方排行榜第 1 页未找到条目，页面结构可能已变更',
          },
        };
      }
      return {
        ok: true,
        page: { items: [], scanned: 0, hasNext: false },
      };
    }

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
        message: hasContainer
          ? 'Caribbeancom 列表容器为空且缺少明确无结果提示，页面结构可能已变更'
          : 'Caribbeancom 页面缺少预期列表容器，页面结构可能已变更',
      },
    };
  }

  const items: EntryItem[] = [];
  const seenIds = new Set<string>();

  cards.each((idx, el) => {
    const card = $(el);
    const linkEl = card.is('a[href*="/moviepages/"]')
      ? card
      : card.find('a[href*="/moviepages/"]').first();
    const resolvedUrl = resolveSafeUrl(
      linkEl.attr('href'),
      options.baseUrl,
      options.allowedHosts,
      { allowLoopbackForTests: options.allowLoopbackForTests },
    );
    if (!resolvedUrl) {
      return;
    }

    const match = MOVIE_PAGE_ID_RE.exec(resolvedUrl);
    if (!match?.[1]) {
      return;
    }
    const movieId = match[1];
    const entryId = `caribbeancom:${movieId}`;
    if (seenIds.has(entryId)) {
      return;
    }

    const titleCandidates = [
      cleanText(card.find('.meta-title, .movie-title, h3, h2').first().text()),
      cleanText(linkEl.attr('title')),
      cleanText(card.find('img[alt]').first().attr('alt')),
      cleanText(linkEl.text()),
    ];
    const title = titleCandidates.find((t) => t.length > 0) ?? '';
    if (!title) {
      return;
    }

    seenIds.add(entryId);

    const dateText = cleanText(
      card.find('.meta-data, .movie-date, .date, time').first().text(),
    );
    const published = normalizeDateText(dateText);

    const actors: string[] = [];
    const seenActors = new Set<string>();
    card.find('.meta-actor a, .movie-actor a, .meta-actor').each((_i, actorEl) => {
      // Avoid concatenating inner <a> texts if parent .meta-actor also matches
      if (
        $(actorEl).hasClass('meta-actor') &&
        $(actorEl).find('a').length > 0
      ) {
        return;
      }
      const name = cleanText($(actorEl).text());
      if (name.length > 0 && !seenActors.has(name)) {
        seenActors.add(name);
        actors.push(name);
      }
    });

    const key = normalizeAvKey(movieId, 'caribbeancom') ?? undefined;

    const rankText = cleanText(
      card.find('.ranking-number, .rank, .ranking-num, .meta-rank').first().text(),
    ).replace(/[^\d]/g, '');
    const rank =
      options.kind === 'ranking'
        ? rankText.length > 0 && Number(rankText) > 0
          ? Number(rankText)
          : idx + 1
        : undefined;

    const metadata: JsonObject = {
      source_kind: options.kind,
      studio: 'caribbeancom',
      movie_id: movieId,
      url: resolvedUrl,
      ...(rank !== undefined ? { rank } : {}),
      ...(options.categoryId
        ? {
            category_id: `caribbeancom:${options.categoryId}`,
            raw_category_id: options.categoryId,
          }
        : {}),
      ...(actors.length > 0 ? { actors } : {}),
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
        message: `Caribbeancom 检测到 ${cards.length} 张卡片但有效解析为 0，页面结构可能已变更`,
      },
    };
  }

  const nextUrl = findNextPageUrl($, options);

  return {
    ok: true,
    page: {
      items,
      scanned: cards.length,
      hasNext: Boolean(nextUrl),
      ...(nextUrl ? { nextUrl } : {}),
    },
  };
}

// -----------------------------------------------------------------------------
// Caribbeancom Runtime
// -----------------------------------------------------------------------------

function wrapFetchForEucJpDefault(baseFetch: typeof fetch): typeof fetch {
  return async (input, init) => {
    const res = await baseFetch(input, init);
    if (
      REDIRECT_STATUSES.has(res.status) ||
      res.status === 204 ||
      res.status === 304
    ) {
      return res;
    }
    const rawContentType = res.headers.get('content-type') ?? '';
    const { mime, charset } = parseContentType(rawContentType);
    if (
      charset === null &&
      (mime === '' || mime === 'text/html' || mime === 'text/plain')
    ) {
      const headers = new Headers(res.headers);
      headers.set('content-type', `${mime || 'text/html'}; charset=euc-jp`);
      return new Response(res.body, {
        status: res.status,
        statusText: res.statusText,
        headers,
      });
    }
    return res;
  };
}

function buildCaribbeancomClient(options: CaribbeancomRuntimeOptions): {
  baseUrl: string;
  allowedHosts: string[];
  client: SafeHttpClient;
} {
  const allowedHosts = [...CARIBBEANCOM_ALLOWED_HOSTS];
  const allowLoopback = Boolean(options.allowLoopbackForTests);
  const rawBase = options.baseUrlOverride?.trim() || DEFAULT_BASE_URL;
  const baseUrl = rawBase.replace(/\/+$/, '');

  if (options.baseUrlOverride && allowLoopback) {
    try {
      const parsed = new URL(baseUrl);
      if (parsed.protocol === 'http:' && isLoopbackHostname(parsed.hostname)) {
        const host = normalizeHostname(parsed.hostname);
        if (!allowedHosts.includes(host)) {
          allowedHosts.push(host);
        }
      }
    } catch {
      // Let SafeHttpClient reject malformed URLs
    }
  }

  const rawFetch = options.fetchImpl ?? globalThis.fetch;
  const client = new SafeHttpClient({
    allowedHosts,
    allowLoopbackForTests: allowLoopback,
    fetchImpl: wrapFetchForEucJpDefault(rawFetch),
    minIntervalMs:
      options.minIntervalMs ??
      (options.fetchImpl || allowLoopback ? 0 : 250),
    timeoutMs: options.timeoutMs,
  });

  return { baseUrl, allowedHosts, client };
}

export class CaribbeancomSourceRuntime implements SourceRuntime {
  public readonly id = 'caribbeancom';
  private readonly baseUrl: string;
  private readonly allowedHosts: string[];
  private readonly allowLoopbackForTests: boolean;
  private readonly client: SafeHttpClient;

  public constructor(options: CaribbeancomRuntimeOptions = {}) {
    this.allowLoopbackForTests = Boolean(options.allowLoopbackForTests);
    const setup = buildCaribbeancomClient(options);
    this.baseUrl = setup.baseUrl;
    this.allowedHosts = setup.allowedHosts;
    this.client = setup.client;
  }

  public async refresh(
    input: RefreshInput,
    ctx: SourceRefreshContext,
  ): Promise<RefreshResult> {
    if (ctx.signal.aborted) {
      return {
        type: 'error',
        code: 'cancelled',
        scope: 'query',
        message: '请求已取消',
      };
    }

    const queryDesc = CARIBBEANCOM_SOURCE_DESCRIPTOR.queries.find(
      (q) => q.kind === input.kind,
    );
    if (!queryDesc) {
      return {
        type: 'error',
        code: 'invalid_query',
        scope: 'query',
        message: `Caribbeancom 不支持查询类型：${input.kind}`,
      };
    }

    if (input.checkpoint !== null) {
      return {
        type: 'error',
        code: 'invalid_checkpoint',
        scope: 'query',
        message: 'Caribbeancom 仅支持无游标窗口扫描，无法识别现有进度格式',
      };
    }

    const validation = validateQueryParams(queryDesc, input.params);
    if (!validation.ok) {
      return {
        type: 'error',
        code: 'invalid_query',
        scope: 'query',
        message: `Caribbeancom 查询条件无效：${Object.values(validation.errors).join('；')}`,
      };
    }

    if (input.kind === 'ranking') {
      const period = String(
        validation.value.period ?? 'weekly',
      ) as CaribbeancomRankingPeriod;
      const limitPages = Number(validation.value.limit_pages ?? 1);
      return await this.runRanking(period, limitPages, ctx);
    }

    if (input.kind === 'catalog') {
      const rawCategoryId =
        typeof validation.value.category_id === 'string'
          ? validation.value.category_id.trim()
          : undefined;
      if (rawCategoryId && !SAFE_CATEGORY_ID_RE.test(rawCategoryId)) {
        return {
          type: 'error',
          code: 'invalid_query',
          scope: 'query',
          message: `Caribbeancom 分类 ID 无效「${rawCategoryId}」，仅允许纯数字分类 ID`,
        };
      }
      const limitPages = Number(validation.value.limit_pages ?? 2);
      return await this.runCatalog(rawCategoryId, limitPages, ctx);
    }

    const keyword = String(validation.value.keyword);
    const encodedQuery = encodeEucJpQueryComponent(keyword);
    if (!encodedQuery) {
      return {
        type: 'error',
        code: 'invalid_query',
        scope: 'query',
        message: `Caribbeancom 搜索词「${keyword}」包含无法以 EUC-JP 编码的字符`,
      };
    }
    const limitPages = Number(validation.value.limit_pages ?? 2);
    return await this.runSearch(encodedQuery, limitPages, ctx);
  }

  private async fetchHtml(
    url: string,
    signal: AbortSignal,
    notFoundCode: 'invalid_query' | 'parse_failed',
  ): Promise<{ ok: true; response: SafeHttpResponse } | { ok: false; error: RefreshError }> {
    try {
      const res = await this.client.get(url, { signal });
      const httpErr = classifyHttpResponse(res, {
        authScope: 'query',
        forbiddenScope: 'source',
        rateLimitScope: 'source',
        confirmationScope: 'source',
        notFoundCode,
      });
      if (httpErr) {
        return { ok: false, error: httpErr };
      }
      return { ok: true, response: res };
    } catch (err) {
      return { ok: false, error: classifyHttpError(err, { scope: 'source' }) };
    }
  }

  private async runRanking(
    period: CaribbeancomRankingPeriod,
    limitPages: number,
    ctx: SourceRefreshContext,
  ): Promise<RefreshResult> {
    let nextUrl: string | undefined = `${this.baseUrl}/ranking/${encodeURIComponent(period)}.html`;

    for (let page = 1; page <= limitPages && nextUrl; page += 1) {
      if (ctx.signal.aborted) {
        return {
          type: 'error',
          code: 'cancelled',
          scope: 'query',
          message: '请求已取消',
        };
      }

      const fetched = await this.fetchHtml(nextUrl, ctx.signal, 'invalid_query');
      if (!fetched.ok) {
        return fetched.error;
      }

      const parsed = parseCaribbeancomHtml(fetched.response.body, {
        kind: 'ranking',
        baseUrl: this.baseUrl,
        pageNumber: page,
        allowedHosts: this.allowedHosts,
        allowLoopbackForTests: this.allowLoopbackForTests,
      });
      if (!parsed.ok) {
        return parsed.error;
      }

      await ctx.emitPage({
        number: page,
        scanned: parsed.page.scanned,
        items: parsed.page.items,
      });

      if (!parsed.page.hasNext) {
        break;
      }
      nextUrl = parsed.page.nextUrl;
    }

    return {
      type: 'done',
      coverage: 'window',
      checkpoint: null,
    };
  }

  private async runCatalog(
    categoryId: string | undefined,
    limitPages: number,
    ctx: SourceRefreshContext,
  ): Promise<RefreshResult> {
    let reachedNaturalEnd = false;
    let currentUrl = categoryId
      ? `${this.baseUrl}/listpages/category${categoryId}_1.htm`
      : `${this.baseUrl}/listpages/all1.htm`;

    for (let page = 1; page <= limitPages; page += 1) {
      if (ctx.signal.aborted) {
        return {
          type: 'error',
          code: 'cancelled',
          scope: 'query',
          message: '请求已取消',
        };
      }

      const fetched = await this.fetchHtml(currentUrl, ctx.signal, 'invalid_query');
      if (!fetched.ok) {
        return fetched.error;
      }

      const parsed = parseCaribbeancomHtml(fetched.response.body, {
        kind: 'catalog',
        baseUrl: this.baseUrl,
        pageNumber: page,
        allowedHosts: this.allowedHosts,
        allowLoopbackForTests: this.allowLoopbackForTests,
        categoryId,
      });
      if (!parsed.ok) {
        return parsed.error;
      }

      await ctx.emitPage({
        number: page,
        scanned: parsed.page.scanned,
        items: parsed.page.items,
      });

      if (!parsed.page.hasNext || !parsed.page.nextUrl) {
        reachedNaturalEnd = true;
        break;
      }
      currentUrl = parsed.page.nextUrl;
    }

    return {
      type: 'done',
      coverage: reachedNaturalEnd ? 'end' : 'window',
      checkpoint: null,
    };
  }

  private async runSearch(
    encodedEucJpQuery: string,
    limitPages: number,
    ctx: SourceRefreshContext,
  ): Promise<RefreshResult> {
    let reachedNaturalEnd = false;
    let currentUrl = `${this.baseUrl}/search/?q=${encodedEucJpQuery}`;

    for (let page = 1; page <= limitPages; page += 1) {
      if (ctx.signal.aborted) {
        return {
          type: 'error',
          code: 'cancelled',
          scope: 'query',
          message: '请求已取消',
        };
      }

      const fetched = await this.fetchHtml(currentUrl, ctx.signal, 'parse_failed');
      if (!fetched.ok) {
        return fetched.error;
      }

      const parsed = parseCaribbeancomHtml(fetched.response.body, {
        kind: 'search',
        baseUrl: this.baseUrl,
        pageNumber: page,
        allowedHosts: this.allowedHosts,
        allowLoopbackForTests: this.allowLoopbackForTests,
      });
      if (!parsed.ok) {
        return parsed.error;
      }

      await ctx.emitPage({
        number: page,
        scanned: parsed.page.scanned,
        items: parsed.page.items,
      });

      if (!parsed.page.hasNext || !parsed.page.nextUrl) {
        reachedNaturalEnd = true;
        break;
      }
      currentUrl = parsed.page.nextUrl;
    }

    return {
      type: 'done',
      coverage: reachedNaturalEnd ? 'end' : 'window',
      checkpoint: null,
    };
  }
}
