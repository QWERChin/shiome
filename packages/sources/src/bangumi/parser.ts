import type {
  EntryItem,
  JsonObject,
  RefreshError,
  WorkKey,
} from '@shiome/shared';
import {
  buildMangaVolumeKey,
  cleanText,
  normalizeBangumiSubjectKey,
  normalizeIsbn13Key,
  normalizeReleaseNumber,
  resolveSafeUrl,
} from '../shared/index.js';

export type BangumiCatalogSort = 'rank' | 'date' | 'heat';
export type BangumiSearchSort = 'match' | 'heat' | 'rank' | 'score';
export type BangumiQueryKind = 'catalog' | 'search' | 'volumes';

export interface BangumiParsedPage {
  items: EntryItem[];
  scanned: number;
  hasNext: boolean;
  totalCount: number | null;
}

export type BangumiParseResult =
  | { ok: true; page: BangumiParsedPage }
  | { ok: false; error: RefreshError };

export interface ParseBangumiListOptions {
  kind: 'catalog' | 'search';
  offset: number;
  pageSize: number;
  webBaseUrl: string;
  allowedHosts: readonly string[];
  allowLoopbackForTests?: boolean;
}

export interface ParseBangumiVolumesOptions {
  parentSubjectId: string;
  webBaseUrl: string;
  allowedHosts: readonly string[];
  allowLoopbackForTests?: boolean;
}

const SAFE_SUBJECT_ID_RE = /^[1-9]\d{0,11}$/;
const ISBN_INFOBOX_KEY_RE = /^(?:isbn(?:[-_\s]?(?:13|10))?|国际标准书号)$/i;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Strictly validates a Bangumi numeric subject ID (no URLs, no path traversal, no leading zero).
 */
export function parseBangumiSubjectId(
  raw: string | undefined,
): { ok: true; subjectId: string } | { ok: false; message: string } {
  const trimmed = raw?.trim() ?? '';
  if (!/^\d{1,12}$/.test(trimmed)) {
    return {
      ok: false,
      message: 'subject_id 必须是 1–12 位纯数字 Bangumi 条目 ID（不支持 URL 或其他字符）',
    };
  }
  const stripped = trimmed.replace(/^0+/, '');
  if (!SAFE_SUBJECT_ID_RE.test(stripped)) {
    return {
      ok: false,
      message: 'subject_id 必须是大于 0 的有效整数 ID',
    };
  }
  return { ok: true, subjectId: stripped };
}

/**
 * Parses comma-separated Bangumi search tags (up to 5 deduplicated non-empty tags).
 */
export function parseBangumiTags(
  raw: string | undefined,
): { ok: true; tags: string[] } | { ok: false; message: string } {
  if (raw === undefined || raw.trim().length === 0) {
    return { ok: true, tags: [] };
  }

  const parts = raw.split(/[,，]/);
  const tags: string[] = [];
  const seen = new Set<string>();

  for (const part of parts) {
    const cleaned = cleanText(part);
    if (cleaned.length === 0) {
      continue;
    }
    if (cleaned.length > 50) {
      return {
        ok: false,
        message: `单个标签长度不能超过 50 个字符：「${cleaned.slice(0, 20)}…」`,
      };
    }
    const dedup = cleaned.toLowerCase();
    if (!seen.has(dedup)) {
      seen.add(dedup);
      tags.push(cleaned);
    }
  }

  if (tags.length > 5) {
    return {
      ok: false,
      message: `最多支持 5 个标签组合（当前 ${tags.length} 个）`,
    };
  }

  return { ok: true, tags };
}

function normalizePositiveSubjectId(raw: unknown): string | null {
  if (typeof raw === 'number') {
    if (!Number.isInteger(raw) || raw <= 0 || !Number.isSafeInteger(raw)) {
      return null;
    }
    const str = String(raw);
    return SAFE_SUBJECT_ID_RE.test(str) ? str : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!/^\d{1,12}$/.test(trimmed)) {
      return null;
    }
    const stripped = trimmed.replace(/^0+/, '');
    return SAFE_SUBJECT_ID_RE.test(stripped) ? stripped : null;
  }
  return null;
}

function normalizeDateString(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = cleanText(raw);
  if (cleaned.length === 0) return undefined;
  const isoDate = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/.exec(cleaned);
  if (isoDate?.[1] && isoDate[2] && isoDate[3]) {
    return `${isoDate[1]}-${isoDate[2].padStart(2, '0')}-${isoDate[3].padStart(2, '0')}`;
  }
  return cleaned;
}

/**
 * Extracts valid normalized ISBN-13 WorkKeys from a Bangumi `infobox` array.
 * Handles both scalar string values and wiki array-of-objects (`[{ k?, v }]`) values.
 * Strictly validates checksums via `normalizeIsbn13Key` and never fabricates invalid ISBNs.
 */
export function extractBangumiInfoboxIsbns(infobox: unknown): WorkKey[] {
  if (!Array.isArray(infobox)) {
    return [];
  }

  const keys: WorkKey[] = [];
  const seen = new Set<string>();

  const tryPush = (candidate: unknown): void => {
    if (typeof candidate !== 'string') return;
    const key = normalizeIsbn13Key(candidate);
    if (key && !seen.has(key.value)) {
      seen.add(key.value);
      keys.push(key);
    }
  };

  for (const entry of infobox) {
    if (!isPlainRecord(entry)) continue;
    const rawKey = typeof entry.key === 'string' ? cleanText(entry.key) : '';
    if (!ISBN_INFOBOX_KEY_RE.test(rawKey)) continue;

    const val = entry.value;
    if (typeof val === 'string') {
      tryPush(val);
    } else if (Array.isArray(val)) {
      for (const sub of val) {
        if (typeof sub === 'string') {
          tryPush(sub);
        } else if (isPlainRecord(sub)) {
          tryPush(sub.v);
        }
      }
    }
  }

  return keys;
}

/**
 * Conservatively extracts a single tankōbon volume number from a Bangumi volume title
 * (e.g. `作品名 (12)`, `作品名 第12卷`, `作品名 Vol.12`, `作品名 12巻`).
 * Avoids mistaking 4-digit years like `(2024)` for volume numbers.
 */
export function extractBangumiVolumeNumber(title: string): string | null {
  const cleaned = cleanText(title);
  if (cleaned.length === 0) return null;

  const explicitPatterns = [
    /第\s*(\d{1,4}(?:\.\d{1,2})?)\s*[卷巻冊册]/u,
    /\b(?:vol\.?|volume)\s*(\d{1,4}(?:\.\d{1,2})?)\b/i,
    /(?:^|[\s　])(\d{1,4}(?:\.\d{1,2})?)\s*[卷巻](?:$|[\s　])/u,
    /[（(]\s*(\d{1,3}(?:\.\d{1,2})?)\s*[）)]\s*$/u,
  ];

  for (const pattern of explicitPatterns) {
    const match = pattern.exec(cleaned);
    if (match?.[1]) {
      const normalized = normalizeReleaseNumber(match[1]);
      if (normalized !== null) {
        return normalized;
      }
    }
  }

  return null;
}

function extractTagsList(rawTags: unknown): string[] {
  if (!Array.isArray(rawTags)) return [];
  const tags: string[] = [];
  const seen = new Set<string>();
  for (const item of rawTags) {
    let name = '';
    if (typeof item === 'string') {
      name = cleanText(item);
    } else if (isPlainRecord(item) && typeof item.name === 'string') {
      name = cleanText(item.name);
    }
    if (name.length > 0 && name.length <= 50) {
      const dedup = name.toLowerCase();
      if (!seen.has(dedup)) {
        seen.add(dedup);
        tags.push(name);
        if (tags.length >= 15) break;
      }
    }
  }
  return tags;
}

function extractRealRank(obj: Record<string, unknown>): number | undefined {
  const ratingObj = isPlainRecord(obj.rating) ? obj.rating : null;
  const candidate = ratingObj?.rank ?? obj.rank;
  if (
    typeof candidate === 'number' &&
    Number.isInteger(candidate) &&
    candidate > 0
  ) {
    return candidate;
  }
  return undefined;
}

function extractScoreInfo(obj: Record<string, unknown>): {
  score?: number;
  ratingCount?: number;
} {
  const ratingObj = isPlainRecord(obj.rating) ? obj.rating : null;
  if (!ratingObj) return {};

  const score =
    typeof ratingObj.score === 'number' &&
    Number.isFinite(ratingObj.score) &&
    ratingObj.score > 0
      ? ratingObj.score
      : undefined;
  const ratingCount =
    typeof ratingObj.total === 'number' &&
    Number.isInteger(ratingObj.total) &&
    ratingObj.total > 0
      ? ratingObj.total
      : undefined;

  return {
    ...(score !== undefined ? { score } : {}),
    ...(ratingCount !== undefined ? { ratingCount } : {}),
  };
}

function resolveSubjectTitle(obj: Record<string, unknown>): {
  title: string;
  originalTitle?: string;
} | null {
  const nameCn = typeof obj.name_cn === 'string' ? cleanText(obj.name_cn) : '';
  const nameOrig = typeof obj.name === 'string' ? cleanText(obj.name) : '';
  const title = nameCn || nameOrig;
  if (!title) {
    return null;
  }
  return {
    title,
    ...(nameCn && nameOrig && nameCn !== nameOrig
      ? { originalTitle: nameOrig }
      : {}),
  };
}

function buildSubjectUrl(
  subjectId: string,
  webBaseUrl: string,
  allowedHosts: readonly string[],
  allowLoopbackForTests?: boolean,
): string | undefined {
  return (
    resolveSafeUrl(`/subject/${subjectId}`, webBaseUrl, allowedHosts, {
      allowLoopbackForTests,
    }) ?? undefined
  );
}

/**
 * Parses a paginated Bangumi v0 `/v0/subjects` (catalog) or `/v0/search/subjects` (search) response.
 */
export function parseBangumiSubjectListPage(
  payload: unknown,
  options: ParseBangumiListOptions,
): BangumiParseResult {
  if (!isPlainRecord(payload) || !Array.isArray(payload.data)) {
    return {
      ok: false,
      error: {
        type: 'error',
        code: 'parse_failed',
        scope: 'query',
        message: 'Bangumi API 响应缺少 data 数组，接口结构可能已变更',
      },
    };
  }

  const rows = payload.data;
  const totalCount =
    typeof payload.total === 'number' &&
    Number.isFinite(payload.total) &&
    payload.total >= 0
      ? Math.floor(payload.total)
      : null;

  if (rows.length === 0) {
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
  let structurallyValidCount = 0;

  for (const row of rows) {
    if (!isPlainRecord(row)) continue;

    const subjectId = normalizePositiveSubjectId(row.id);
    if (!subjectId) continue;

    const titleInfo = resolveSubjectTitle(row);
    if (!titleInfo) continue;

    structurallyValidCount += 1;

    // Defensive SFW boundary: exclude NSFW items even if upstream returns them unexpectedly.
    if (row.nsfw === true) {
      continue;
    }
    if (typeof row.type === 'number' && row.type !== 1) {
      continue;
    }

    const entryId = `bangumi:subject:${subjectId}`;
    if (seenIds.has(entryId)) continue;
    seenIds.add(entryId);

    const primaryKey = normalizeBangumiSubjectKey(subjectId);
    const isbnKeys = extractBangumiInfoboxIsbns(row.infobox);
    const published = normalizeDateString(row.date ?? row.air_date);
    const rank = extractRealRank(row);
    const { score, ratingCount } = extractScoreInfo(row);
    const tags = extractTagsList(row.tags);
    const url = buildSubjectUrl(
      subjectId,
      options.webBaseUrl,
      options.allowedHosts,
      options.allowLoopbackForTests,
    );

    const alternateKeys = isbnKeys.map((k) => `${k.namespace}:${k.value}`);

    const metadata: JsonObject = {
      source_kind: options.kind,
      unit_kind: 'series',
      content_rating: 'safe',
      ...(titleInfo.originalTitle
        ? { original_title: titleInfo.originalTitle }
        : {}),
      ...(rank !== undefined ? { rank } : {}),
      ...(score !== undefined ? { score } : {}),
      ...(ratingCount !== undefined ? { rating_count: ratingCount } : {}),
      ...(published ? { date: published } : {}),
      ...(tags.length > 0 ? { tags } : {}),
      ...(isbnKeys[0] ? { isbn: isbnKeys[0].value } : {}),
      ...(alternateKeys.length > 0 ? { alternate_keys: alternateKeys } : {}),
      ...(url ? { url } : {}),
    };

    items.push({
      id: entryId,
      ...(published ? { published } : {}),
      refs: [
        {
          id: 'main',
          title: titleInfo.title,
          metadata,
          ...(primaryKey ? { key: primaryKey } : {}),
        },
      ],
    });
  }

  if (structurallyValidCount === 0) {
    return {
      ok: false,
      error: {
        type: 'error',
        code: 'parse_failed',
        scope: 'query',
        message: `Bangumi 返回 ${rows.length} 条记录但有效解析为 0，接口字段可能已变更`,
      },
    };
  }

  const hasNext =
    totalCount !== null
      ? options.offset + rows.length < totalCount
      : rows.length >= options.pageSize;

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

/**
 * Parses a Bangumi v0 `GET /v0/subjects/{subject_id}/subjects` top-level JSON array,
 * keeping only `relation === '单行本'` book volumes as independent volume works.
 */
export function parseBangumiVolumesResponse(
  payload: unknown,
  options: ParseBangumiVolumesOptions,
): BangumiParseResult {
  if (!Array.isArray(payload)) {
    return {
      ok: false,
      error: {
        type: 'error',
        code: 'parse_failed',
        scope: 'query',
        message: 'Bangumi 单行本关联接口响应不是 JSON 数组，接口结构可能已变更',
      },
    };
  }

  if (payload.length === 0) {
    return {
      ok: true,
      page: {
        items: [],
        scanned: 0,
        hasNext: false,
        totalCount: 0,
      },
    };
  }

  const parentSeriesKey = normalizeBangumiSubjectKey(options.parentSubjectId);
  const items: EntryItem[] = [];
  const seenIds = new Set<string>();
  let structurallyValidCount = 0;

  for (const row of payload) {
    if (!isPlainRecord(row)) continue;

    const subjectId = normalizePositiveSubjectId(row.id ?? row.subject_id);
    const relation =
      typeof row.relation === 'string' ? cleanText(row.relation) : '';
    const titleInfo = resolveSubjectTitle(row);

    if (!subjectId || !relation || !titleInfo) {
      continue;
    }

    structurallyValidCount += 1;

    if (relation !== '单行本') {
      continue;
    }
    if (typeof row.type === 'number' && row.type !== 1) {
      continue;
    }
    if (row.nsfw === true) {
      continue;
    }

    const entryId = `bangumi:subject:${subjectId}`;
    if (seenIds.has(entryId)) continue;
    seenIds.add(entryId);

    const primaryKey = normalizeBangumiSubjectKey(subjectId);
    const isbnKeys = extractBangumiInfoboxIsbns(row.infobox);
    const published = normalizeDateString(row.date ?? row.air_date);
    const rank = extractRealRank(row);
    const { score, ratingCount } = extractScoreInfo(row);
    const tags = extractTagsList(row.tags);
    const volume =
      extractBangumiVolumeNumber(titleInfo.title) ??
      (titleInfo.originalTitle
        ? extractBangumiVolumeNumber(titleInfo.originalTitle)
        : null);
    const volumeKey =
      parentSeriesKey && volume !== null
        ? buildMangaVolumeKey(parentSeriesKey, volume)
        : null;
    const url = buildSubjectUrl(
      subjectId,
      options.webBaseUrl,
      options.allowedHosts,
      options.allowLoopbackForTests,
    );

    const alternateKeys: string[] = [];
    if (volumeKey) {
      alternateKeys.push(`${volumeKey.namespace}:${volumeKey.value}`);
    }
    for (const k of isbnKeys) {
      alternateKeys.push(`${k.namespace}:${k.value}`);
    }

    const metadata: JsonObject = {
      source_kind: 'volumes',
      unit_kind: 'volume',
      content_rating: 'safe',
      series_id: options.parentSubjectId,
      ...(parentSeriesKey
        ? { series_key: `${parentSeriesKey.namespace}:${parentSeriesKey.value}` }
        : {}),
      ...(volume !== null ? { volume } : {}),
      ...(volumeKey
        ? { volume_key: `${volumeKey.namespace}:${volumeKey.value}` }
        : {}),
      ...(titleInfo.originalTitle
        ? { original_title: titleInfo.originalTitle }
        : {}),
      ...(rank !== undefined ? { rank } : {}),
      ...(score !== undefined ? { score } : {}),
      ...(ratingCount !== undefined ? { rating_count: ratingCount } : {}),
      ...(published ? { date: published } : {}),
      ...(tags.length > 0 ? { tags } : {}),
      ...(isbnKeys[0] ? { isbn: isbnKeys[0].value } : {}),
      ...(alternateKeys.length > 0 ? { alternate_keys: alternateKeys } : {}),
      ...(url ? { url } : {}),
    };

    items.push({
      id: entryId,
      ...(published ? { published } : {}),
      refs: [
        {
          id: 'main',
          title: titleInfo.title,
          metadata,
          ...(primaryKey ? { key: primaryKey } : {}),
        },
      ],
    });
  }

  if (structurallyValidCount === 0) {
    return {
      ok: false,
      error: {
        type: 'error',
        code: 'parse_failed',
        scope: 'query',
        message: `Bangumi 单行本接口返回 ${payload.length} 条记录但有效解析为 0，接口字段可能已变更`,
      },
    };
  }

  return {
    ok: true,
    page: {
      items,
      scanned: payload.length,
      hasNext: false,
      totalCount: items.length,
    },
  };
}
