import type { EntryItem, JsonObject, RefreshError } from '@shiome/shared';
import { cleanText, normalizeAvKey, resolveSafeUrl } from '../shared/index.js';

export type FanzaFloor = 'av' | 'amateur' | 'anime';
export type FanzaRankingTerm = 'daily' | 'weekly' | 'monthly' | 'trending';
export type FanzaCatalogSort = 'RELEASE_DATE' | 'DATE' | 'POPULAR';
export type FanzaQueryKind = 'ranking' | 'catalog' | 'search';

export interface FanzaParsedPage {
  items: EntryItem[];
  scanned: number;
  hasNext: boolean;
  totalCount: number | null;
}

export type FanzaParseResult =
  | { ok: true; page: FanzaParsedPage }
  | { ok: false; error: RefreshError };

export interface ParseFanzaPageOptions {
  kind: FanzaQueryKind;
  floor: FanzaFloor;
  pageNumber: number;
  offset: number;
  pageSize: number;
  baseWebUrl: string;
  allowedHosts: readonly string[];
  allowLoopbackForTests?: boolean;
}

const FLOOR_PREFIX_RE = /^(?:AV|AMATEUR|ANIME):/i;
const SAFE_CID_RE = /^[a-z0-9_]{2,64}$/i;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Parses comma-separated numeric FANZA genre IDs (1..5 unique positive numeric IDs).
 */
export function parseFanzaGenreIds(
  raw: string | undefined,
): { ok: true; ids: string[] } | { ok: false; message: string } {
  if (raw === undefined || raw.trim().length === 0) {
    return { ok: true, ids: [] };
  }

  const parts = raw.split(/[,，]/);
  const ids: string[] = [];
  const seen = new Set<string>();

  for (const part of parts) {
    const token = part.trim();
    if (!/^\d{1,10}$/.test(token)) {
      return {
        ok: false,
        message: `genre_ids 包含非法分类 ID「${token || '(空)'}」，仅允许逗号分隔的纯数字 ID`,
      };
    }
    if (!seen.has(token)) {
      seen.add(token);
      ids.push(token);
    }
  }

  if (ids.length > 5) {
    return {
      ok: false,
      message: `genre_ids 最多支持 5 个分类 ID 组合（当前 ${ids.length} 个）`,
    };
  }

  return { ok: true, ids };
}

/**
 * Unifies FANZA CID across ranking (`ssis00001`) and catalog/search (`AV:ssis00001`).
 */
export function normalizeFanzaCid(rawCid: unknown): string | null {
  if (typeof rawCid !== 'string') {
    return null;
  }
  const stripped = rawCid.trim().replace(FLOOR_PREFIX_RE, '').trim();
  if (!SAFE_CID_RE.test(stripped)) {
    return null;
  }
  return stripped.toLowerCase();
}

/**
 * Maps descriptor sort options to real FANZA ContentSearchPPVSort enum values.
 */
export function mapFanzaCatalogSortToGraphql(sort: FanzaCatalogSort): string {
  switch (sort) {
    case 'RELEASE_DATE':
    case 'DATE':
      return 'RELEASE_DATE';
    case 'POPULAR':
      return 'SALES_RANK_SCORE';
  }
}

function readStringField(
  obj: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string') {
      const cleaned = cleanText(val);
      if (cleaned.length > 0) {
        return cleaned;
      }
    }
  }
  return undefined;
}

function readNestedName(
  obj: Record<string, unknown>,
  key: string,
): string | undefined {
  const val = obj[key];
  if (typeof val === 'string') {
    const cleaned = cleanText(val);
    return cleaned.length > 0 ? cleaned : undefined;
  }
  if (isPlainRecord(val) && typeof val.name === 'string') {
    const cleaned = cleanText(val.name);
    return cleaned.length > 0 ? cleaned : undefined;
  }
  return undefined;
}

function readNameList(obj: Record<string, unknown>, key: string): string[] {
  const raw = obj[key];
  if (!Array.isArray(raw)) {
    return [];
  }
  const names: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    let name = '';
    if (typeof item === 'string') {
      name = cleanText(item);
    } else if (isPlainRecord(item) && typeof item.name === 'string') {
      name = cleanText(item.name);
    }
    if (name.length > 0 && !seen.has(name)) {
      seen.add(name);
      names.push(name);
    }
  }
  return names;
}

function readGenreList(
  obj: Record<string, unknown>,
): { ids: string[]; names: string[] } {
  const raw = obj.genres;
  if (!Array.isArray(raw)) {
    return { ids: [], names: [] };
  }
  const ids: string[] = [];
  const names: string[] = [];
  const seenIds = new Set<string>();
  const seenNames = new Set<string>();
  for (const item of raw) {
    if (!isPlainRecord(item)) {
      continue;
    }
    const rawId = item.id;
    if (typeof rawId === 'string' || typeof rawId === 'number') {
      const idStr = String(rawId).trim();
      if (/^\d{1,10}$/.test(idStr) && !seenIds.has(idStr)) {
        seenIds.add(idStr);
        ids.push(idStr);
      }
    }
    if (typeof item.name === 'string') {
      const name = cleanText(item.name);
      if (name.length > 0 && !seenNames.has(name)) {
        seenNames.add(name);
        names.push(name);
      }
    }
  }
  return { ids, names };
}

function normalizeDateString(raw: string | undefined): string | undefined {
  if (!raw) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  const isoDate = /^(\d{4})[-/](\d{2})[-/](\d{2})/.exec(trimmed);
  if (isoDate) {
    return `${isoDate[1]}-${isoDate[2]}-${isoDate[3]}`;
  }
  return trimmed;
}

function extractGraphqlErrors(payload: Record<string, unknown>): RefreshError | null {
  const errors = payload.errors;
  if (!Array.isArray(errors) || errors.length === 0) {
    return null;
  }
  const messages: string[] = [];
  let looksLimited = false;
  let looksConfirmation = false;

  for (const err of errors) {
    if (isPlainRecord(err)) {
      const msg = typeof err.message === 'string' ? cleanText(err.message) : '';
      if (msg) {
        messages.push(msg);
      }
      const ext = isPlainRecord(err.extensions) ? err.extensions : undefined;
      const code = typeof ext?.code === 'string' ? ext.code.toUpperCase() : '';
      if (
        code.includes('RATE_LIMIT') ||
        code.includes('TOO_MANY') ||
        code.includes('FORBIDDEN') ||
        /rate\s*limit|too\s*many|forbidden|blocked|region/i.test(msg)
      ) {
        looksLimited = true;
      }
      if (/age|over\s*18|confirm/i.test(msg)) {
        looksConfirmation = true;
      }
    }
  }

  const summary = messages.slice(0, 2).join('；') || 'GraphQL 返回错误';
  if (looksConfirmation) {
    return {
      type: 'error',
      code: 'confirmation_required',
      scope: 'source',
      message: `FANZA GraphQL 要求年龄或地区确认：${summary}`,
    };
  }
  if (looksLimited) {
    return {
      type: 'error',
      code: 'limited',
      scope: 'source',
      message: `FANZA GraphQL 访问受限：${summary}`,
    };
  }
  return {
    type: 'error',
    code: 'parse_failed',
    scope: 'query',
    message: `FANZA GraphQL 返回异常错误：${summary}`,
  };
}

function parseContentContainer(
  payload: unknown,
  rootField: 'ppvContentRanking' | 'legacySearchPPV',
):
  | {
      ok: true;
      rows: unknown[];
      totalCount: number | null;
      explicitHasNext: boolean | null;
    }
  | { ok: false; error: RefreshError } {
  if (!isPlainRecord(payload)) {
    return {
      ok: false,
      error: {
        type: 'error',
        code: 'parse_failed',
        scope: 'query',
        message: 'FANZA GraphQL 响应不是 JSON 对象',
      },
    };
  }

  const gqlError = extractGraphqlErrors(payload);
  if (gqlError) {
    return { ok: false, error: gqlError };
  }

  const data = payload.data;
  if (!isPlainRecord(data)) {
    return {
      ok: false,
      error: {
        type: 'error',
        code: 'parse_failed',
        scope: 'query',
        message: 'FANZA GraphQL 响应缺少 data 字段，接口结构可能已变更',
      },
    };
  }

  const root = data[rootField];
  if (!isPlainRecord(root)) {
    return {
      ok: false,
      error: {
        type: 'error',
        code: 'parse_failed',
        scope: 'query',
        message: `FANZA GraphQL 响应缺少 ${rootField} 字段，接口结构可能已变更`,
      },
    };
  }

  const container = isPlainRecord(root.result) ? root.result : root;
  // Real FANZA schema: ppvContentRanking returns `items`, legacySearchPPV.result returns `contents`.
  const rows =
    rootField === 'ppvContentRanking'
      ? Array.isArray(container.items)
        ? container.items
        : container.contents
      : container.contents;

  if (!Array.isArray(rows)) {
    const expectedField = rootField === 'ppvContentRanking' ? 'items' : 'contents';
    return {
      ok: false,
      error: {
        type: 'error',
        code: 'parse_failed',
        scope: 'query',
        message: `FANZA ${rootField} 缺少 ${expectedField} 数组，接口结构可能已变更`,
      },
    };
  }

  const paging = isPlainRecord(container.paging)
    ? container.paging
    : isPlainRecord(root.paging)
      ? root.paging
      : null;

  let totalCount: number | null = null;
  if (paging) {
    const rawTotal = paging.totalCount ?? paging.total;
    if (typeof rawTotal === 'number' && Number.isFinite(rawTotal) && rawTotal >= 0) {
      totalCount = Math.floor(rawTotal);
    }
  } else if (
    typeof container.totalCount === 'number' &&
    Number.isFinite(container.totalCount) &&
    container.totalCount >= 0
  ) {
    totalCount = Math.floor(container.totalCount);
  }

  let explicitHasNext: boolean | null = null;
  if (paging && typeof paging.hasNext === 'boolean') {
    explicitHasNext = paging.hasNext;
  } else if (typeof container.hasNext === 'boolean') {
    explicitHasNext = container.hasNext;
  }

  return { ok: true, rows, totalCount, explicitHasNext };
}

function parseSingleFanzaContent(
  rawItem: unknown,
  idx: number,
  options: ParseFanzaPageOptions,
): EntryItem | null {
  if (!isPlainRecord(rawItem)) {
    return null;
  }

  // Real ppvContentRanking items nest work metadata inside `item.content`:
  // `{ id, rank, content: { title, actresses } }`
  const contentObj = isPlainRecord(rawItem.content) ? rawItem.content : rawItem;

  const cid =
    normalizeFanzaCid(rawItem.id) ??
    normalizeFanzaCid(rawItem.contentId) ??
    normalizeFanzaCid(contentObj.id) ??
    normalizeFanzaCid(contentObj.contentId) ??
    normalizeFanzaCid(rawItem.cid);
  if (!cid) {
    return null;
  }

  const title =
    readStringField(contentObj, ['title', 'name']) ??
    readStringField(rawItem, ['title', 'name']);
  if (!title) {
    return null;
  }

  const releaseDateRaw =
    readStringField(contentObj, ['releaseDate', 'release_date']) ??
    readStringField(rawItem, ['releaseDate', 'release_date']);
  const deliveryStartRaw =
    readStringField(contentObj, [
      'deliveryStartAt',
      'deliveryStartDate',
      'delivery_start_at',
    ]) ??
    readStringField(rawItem, [
      'deliveryStartAt',
      'deliveryStartDate',
      'delivery_start_at',
    ]);
  const published = normalizeDateString(deliveryStartRaw ?? releaseDateRaw);

  // Conservative WorkKey mapping: only AV floor produces cross-site av.code from FANZA CID.
  const makerContentId =
    readStringField(contentObj, ['makerContentId']) ??
    readStringField(rawItem, ['makerContentId']);
  const key =
    options.floor === 'av'
      ? (normalizeAvKey(makerContentId ?? cid, 'fanza') ??
        normalizeAvKey(cid, 'fanza') ??
        undefined)
      : undefined;

  const rawUrl =
    readStringField(contentObj, ['url', 'detailUrl']) ??
    readStringField(rawItem, ['url', 'detailUrl']);
  const defaultDetailPath = `/${options.floor}/content/?id=${encodeURIComponent(cid)}`;
  const resolvedUrl =
    resolveSafeUrl(rawUrl ?? defaultDetailPath, options.baseWebUrl, options.allowedHosts, {
      allowLoopbackForTests: options.allowLoopbackForTests,
    }) ?? undefined;

  const maker = readNestedName(contentObj, 'maker') ?? readNestedName(rawItem, 'maker');
  const label = readNestedName(contentObj, 'label') ?? readNestedName(rawItem, 'label');
  const series = readNestedName(contentObj, 'series') ?? readNestedName(rawItem, 'series');
  const actresses =
    readNameList(contentObj, 'actresses').length > 0
      ? readNameList(contentObj, 'actresses')
      : readNameList(rawItem, 'actresses');
  const genres =
    readGenreList(contentObj).ids.length > 0 || readGenreList(contentObj).names.length > 0
      ? readGenreList(contentObj)
      : readGenreList(rawItem);

  const reviewSummary = isPlainRecord(contentObj.reviewSummary)
    ? contentObj.reviewSummary
    : isPlainRecord(rawItem.reviewSummary)
      ? rawItem.reviewSummary
      : null;
  const rating =
    reviewSummary &&
    typeof reviewSummary.average === 'number' &&
    Number.isFinite(reviewSummary.average)
      ? reviewSummary.average
      : undefined;
  const reviewCount =
    reviewSummary &&
    typeof reviewSummary.count === 'number' &&
    Number.isFinite(reviewSummary.count)
      ? Math.floor(reviewSummary.count)
      : undefined;

  const rawRank =
    typeof rawItem.rank === 'number' && Number.isInteger(rawItem.rank) && rawItem.rank > 0
      ? rawItem.rank
      : undefined;
  if (
    options.kind === 'ranking' &&
    rawItem.rank !== undefined &&
    rawRank === undefined
  ) {
    return null;
  }
  const rankValue =
    options.kind === 'ranking' ? (rawRank ?? options.offset + idx + 1) : undefined;

  const metadata: JsonObject = {
    source_kind: options.kind,
    floor: options.floor,
    cid,
    ...(rankValue !== undefined ? { rank: rankValue } : {}),
    ...(resolvedUrl ? { url: resolvedUrl } : {}),
    ...(releaseDateRaw ? { release_date: releaseDateRaw } : {}),
    ...(deliveryStartRaw ? { delivery_start_at: deliveryStartRaw } : {}),
    ...(maker ? { maker } : {}),
    ...(label ? { label } : {}),
    ...(series ? { series } : {}),
    ...(actresses.length > 0 ? { actresses } : {}),
    ...(genres.ids.length > 0 ? { genre_ids: genres.ids } : {}),
    ...(genres.names.length > 0 ? { genres: genres.names } : {}),
    ...(rating !== undefined ? { rating } : {}),
    ...(reviewCount !== undefined ? { review_count: reviewCount } : {}),
  };

  return {
    id: `fanza:${options.floor}:${cid}`,
    ...(published ? { published } : {}),
    refs: [
      {
        id: 'main',
        title,
        metadata,
        ...(key ? { key } : {}),
      },
    ],
  };
}

export function parseFanzaGraphqlPage(
  payload: unknown,
  options: ParseFanzaPageOptions,
): FanzaParseResult {
  const rootField =
    options.kind === 'ranking' ? 'ppvContentRanking' : 'legacySearchPPV';
  const extracted = parseContentContainer(payload, rootField);
  if (!extracted.ok) {
    return extracted;
  }

  const { rows, totalCount, explicitHasNext } = extracted;

  if (rows.length === 0) {
    if (options.kind === 'ranking' && options.pageNumber === 1) {
      return {
        ok: false,
        error: {
          type: 'error',
          code: 'parse_failed',
          scope: 'query',
          message: 'FANZA 周期销量榜第 1 页为空，疑似接口结构变化或异常响应',
        },
      };
    }
    return {
      ok: true,
      page: {
        items: [],
        scanned: 0,
        hasNext: false,
        totalCount,
      },
    };
  }

  const items: EntryItem[] = [];
  const seenIds = new Set<string>();
  for (let i = 0; i < rows.length; i += 1) {
    const parsed = parseSingleFanzaContent(rows[i], i, options);
    if (parsed && !seenIds.has(parsed.id)) {
      seenIds.add(parsed.id);
      items.push(parsed);
    }
  }

  if (items.length === 0) {
    return {
      ok: false,
      error: {
        type: 'error',
        code: 'parse_failed',
        scope: 'query',
        message: `FANZA 返回 ${rows.length} 条记录但有效解析为 0，接口字段可能已变更`,
      },
    };
  }

  let hasNext: boolean;
  if (explicitHasNext !== null) {
    hasNext = explicitHasNext;
  } else if (totalCount !== null) {
    hasNext = options.offset + rows.length < totalCount;
  } else {
    hasNext = rows.length >= options.pageSize;
  }

  return {
    ok: true,
    page: {
      items,
      scanned: rows.length,
      hasNext,
      totalCount,
    },
  };
}
