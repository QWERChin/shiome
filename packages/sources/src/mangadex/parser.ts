import type {
  EntryItem,
  JsonObject,
  RefreshError,
  WorkKey,
} from '@shiome/shared';
import {
  buildMangaChapterKey,
  cleanText,
  extractMangaExternalKeys,
  normalizeMangaDexChapterKey,
  normalizeMangaDexMangaKey,
  normalizeReleaseNumber,
  resolveSafeUrl,
} from '../shared/index.js';
import {
  MANGADEX_ALLOWED_LANGUAGES,
  type MangaDexContentRatingMode,
  type MangaDexLanguage,
} from './descriptor.js';

export type MangaDexAllowedContentRating = 'safe' | 'suggestive';

export interface MangaDexParsedPage {
  items: EntryItem[];
  scanned: number;
  hasNext: boolean;
  totalCount: number | null;
}

export type MangaDexParseResult =
  | { ok: true; page: MangaDexParsedPage }
  | { ok: false; error: RefreshError };

export interface ParseMangaDexPageOptions {
  offset: number;
  pageSize: number;
  allowedContentRatings: readonly MangaDexAllowedContentRating[];
  webBaseUrl: string;
  webAllowedHosts: readonly string[];
  allowLoopbackForTests?: boolean;
}

const ALLOWED_LANGUAGE_SET = new Set<string>(MANGADEX_ALLOWED_LANGUAGES);
const STRICT_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TITLE_LANG_PRIORITY = ['zh', 'zh-hk', 'ja-ro', 'en', 'ja'] as const;
const TAG_LANG_PRIORITY = ['zh', 'zh-hk', 'en', 'ja'] as const;
const MAX_TAGS_PER_MANGA = 20;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readCleanString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const cleaned = cleanText(value);
  return cleaned.length > 0 ? cleaned : undefined;
}

function formatWorkKeyString(key: WorkKey): string {
  return `${key.namespace}:${key.value}`;
}

/**
 * Strictly validates comma-separated MangaDex language codes against the allowlist
 * (`zh`, `zh-hk`, `ja`, `en`). Rejects unknown or malformed language tokens.
 */
export function parseMangaDexLanguages(
  raw: string,
): { ok: true; languages: MangaDexLanguage[] } | { ok: false; message: string } {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: false, message: '译文语言列表不能为空' };
  }

  const parts = trimmed.split(',');
  const languages: MangaDexLanguage[] = [];
  const seen = new Set<string>();

  for (const part of parts) {
    const code = part.trim().toLowerCase();
    if (!ALLOWED_LANGUAGE_SET.has(code)) {
      return {
        ok: false,
        message: `不支持的 MangaDex 译文语言码「${part.trim() || '(空)'}」，仅允许 ${MANGADEX_ALLOWED_LANGUAGES.join(' / ')}`,
      };
    }
    if (!seen.has(code)) {
      seen.add(code);
      languages.push(code as MangaDexLanguage);
    }
  }

  return { ok: true, languages };
}

/**
 * Maps descriptor content rating selector strictly to SFW general-manga ratings.
 * Never permits `erotica` or `pornographic`.
 */
export function resolveMangaDexContentRatings(
  mode: MangaDexContentRatingMode,
): readonly MangaDexAllowedContentRating[] {
  return mode === 'safe' ? ['safe'] : ['safe', 'suggestive'];
}

/**
 * Strictly validates an optional MangaDex UUID query parameter (rejects URLs, paths, or arbitrary strings).
 */
export function parseMangaDexUuidParam(
  raw: string | undefined,
): { ok: true; uuid: string | null } | { ok: false; message: string } {
  if (raw === undefined || raw.trim().length === 0) {
    return { ok: true, uuid: null };
  }
  const trimmed = raw.trim();
  if (!STRICT_UUID_RE.test(trimmed)) {
    return {
      ok: false,
      message: 'manga_id 必须是标准 36 位 MangaDex UUID（例如 a1c7c817-4e59-43b7-9365-09675a149a6f）',
    };
  }
  return { ok: true, uuid: trimmed.toLowerCase() };
}

function collectLocalizedMap(
  primary: unknown,
  altList?: unknown,
): { byLang: Map<string, string>; firstFallback: string | null } {
  const byLang = new Map<string, string>();
  let firstFallback: string | null = null;

  const ingestRecord = (rec: unknown, preferOverwrite: boolean): void => {
    if (!isPlainRecord(rec)) {
      return;
    }
    for (const [langKey, rawVal] of Object.entries(rec)) {
      const text = readCleanString(rawVal);
      if (!text) {
        continue;
      }
      const normLang = langKey.trim().toLowerCase();
      if (firstFallback === null) {
        firstFallback = text;
      }
      if (preferOverwrite || !byLang.has(normLang)) {
        byLang.set(normLang, text);
      }
    }
  };

  if (Array.isArray(altList)) {
    for (const entry of altList) {
      ingestRecord(entry, false);
    }
  }
  // Primary `title` map overrides `altTitles` for the same language code
  ingestRecord(primary, true);

  return { byLang, firstFallback };
}

/**
 * Picks the best localized MangaDex title across `attributes.title` and `attributes.altTitles`
 * using the preferred language order (`zh` -> `zh-hk` -> `ja-ro` -> `en` -> `ja`).
 */
export function pickLocalizedMangaDexText(
  titleMap: unknown,
  altTitles?: unknown,
  priority: readonly string[] = TITLE_LANG_PRIORITY,
): string | null {
  const { byLang, firstFallback } = collectLocalizedMap(titleMap, altTitles);
  for (const lang of priority) {
    const matched = byLang.get(lang);
    if (matched) {
      return matched;
    }
  }
  return firstFallback;
}

function extractMangaDexTags(rawTags: unknown): string[] {
  if (!Array.isArray(rawTags)) {
    return [];
  }
  const tags: string[] = [];
  const seen = new Set<string>();
  for (const item of rawTags) {
    if (!isPlainRecord(item) || !isPlainRecord(item.attributes)) {
      continue;
    }
    const name = pickLocalizedMangaDexText(
      item.attributes.name,
      undefined,
      TAG_LANG_PRIORITY,
    );
    if (!name) {
      continue;
    }
    const dedup = name.toLowerCase();
    if (!seen.has(dedup)) {
      seen.add(dedup);
      tags.push(name);
      if (tags.length >= MAX_TAGS_PER_MANGA) {
        break;
      }
    }
  }
  return tags;
}

function extractCollectionEnvelope(
  payload: unknown,
  endpointLabel: string,
):
  | { ok: true; data: unknown[]; totalCount: number | null }
  | { ok: false; error: RefreshError } {
  if (!isPlainRecord(payload)) {
    return {
      ok: false,
      error: {
        type: 'error',
        code: 'parse_failed',
        scope: 'query',
        message: `MangaDex ${endpointLabel} 响应不是 JSON 对象`,
      },
    };
  }

  if (payload.result !== 'ok') {
    let detail = '';
    if (Array.isArray(payload.errors) && payload.errors.length > 0) {
      const first = payload.errors[0];
      if (isPlainRecord(first)) {
        detail =
          readCleanString(first.detail) ??
          readCleanString(first.title) ??
          '';
      }
    }
    return {
      ok: false,
      error: {
        type: 'error',
        code: 'parse_failed',
        scope: 'query',
        message: detail
          ? `MangaDex ${endpointLabel} 返回非成功状态（result=${String(payload.result)}）：${detail}`
          : `MangaDex ${endpointLabel} 返回非成功状态（result=${String(payload.result)}）`,
      },
    };
  }

  if (!Array.isArray(payload.data)) {
    return {
      ok: false,
      error: {
        type: 'error',
        code: 'parse_failed',
        scope: 'query',
        message: `MangaDex ${endpointLabel} 缺少有效的 data 数组`,
      },
    };
  }

  const totalCount =
    typeof payload.total === 'number' &&
    Number.isInteger(payload.total) &&
    payload.total >= 0
      ? payload.total
      : null;

  return { ok: true, data: payload.data, totalCount };
}

function buildChapterDisplayTitle(params: {
  seriesTitle: string;
  chapter?: string;
  volume?: string;
  chapterTitle?: string;
  chapterId: string;
}): string {
  const { seriesTitle, chapter, volume, chapterTitle, chapterId } = params;
  if (chapter) {
    const normChapter = normalizeReleaseNumber(chapter);
    const chLabel = normChapter !== null ? `第${normChapter}话` : chapter;
    return chapterTitle
      ? `${seriesTitle} ${chLabel} · ${chapterTitle}`
      : `${seriesTitle} ${chLabel}`;
  }
  if (volume) {
    const normVolume = normalizeReleaseNumber(volume);
    const volLabel = normVolume !== null ? `第${normVolume}卷` : `Vol.${volume}`;
    return chapterTitle
      ? `${seriesTitle} ${volLabel} · ${chapterTitle}`
      : `${seriesTitle} ${volLabel}`;
  }
  if (chapterTitle) {
    return `${seriesTitle} · ${chapterTitle}`;
  }
  return `${seriesTitle} · 单篇 (${chapterId.slice(0, 8)})`;
}

function computeHasNext(
  rowsLength: number,
  offset: number,
  pageSize: number,
  totalCount: number | null,
): boolean {
  if (rowsLength === 0) {
    return false;
  }
  if (totalCount !== null) {
    return offset + rowsLength < totalCount;
  }
  return rowsLength >= pageSize;
}

/**
 * Parses a MangaDex `GET /chapter` collection page into release-level (per-chapter) EntryItems.
 */
export function parseMangaDexChaptersPage(
  payload: unknown,
  options: ParseMangaDexPageOptions,
): MangaDexParseResult {
  const envelope = extractCollectionEnvelope(payload, 'GET /chapter');
  if (!envelope.ok) {
    return envelope;
  }

  const { data: rows, totalCount } = envelope;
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

  const allowedRatings = new Set<string>(options.allowedContentRatings);
  const items: EntryItem[] = [];
  const seenIds = new Set<string>();
  let filteredByRating = 0;

  for (const row of rows) {
    if (!isPlainRecord(row) || !isPlainRecord(row.attributes)) {
      continue;
    }

    const rawId = typeof row.id === 'string' ? row.id.trim() : '';
    if (!STRICT_UUID_RE.test(rawId)) {
      continue;
    }
    const chapterKey = normalizeMangaDexChapterKey(rawId);
    if (!chapterKey) {
      continue;
    }
    const chapterId = chapterKey.value;
    const entryId = `mangadex:chapter:${chapterId}`;
    if (seenIds.has(entryId)) {
      continue;
    }

    const attrs = row.attributes;
    const relationships = Array.isArray(row.relationships)
      ? row.relationships
      : [];

    let mangaRel: Record<string, unknown> | null = null;
    const scanlationGroups: string[] = [];
    const seenGroups = new Set<string>();

    for (const rel of relationships) {
      if (!isPlainRecord(rel)) {
        continue;
      }
      if (rel.type === 'manga' && mangaRel === null) {
        mangaRel = rel;
      } else if (
        rel.type === 'scanlation_group' &&
        isPlainRecord(rel.attributes)
      ) {
        const groupName = readCleanString(rel.attributes.name);
        if (groupName && !seenGroups.has(groupName.toLowerCase())) {
          seenGroups.add(groupName.toLowerCase());
          scanlationGroups.push(groupName);
        }
      }
    }

    const mangaAttrs =
      mangaRel && isPlainRecord(mangaRel.attributes)
        ? mangaRel.attributes
        : null;
    const contentRating = readCleanString(
      mangaAttrs?.contentRating,
    )?.toLowerCase();

    // Defense-in-depth 18x / rating isolation even if upstream returns an unexpected rating
    if (contentRating && !allowedRatings.has(contentRating)) {
      filteredByRating += 1;
      continue;
    }

    const rawMangaId =
      mangaRel && typeof mangaRel.id === 'string' ? mangaRel.id.trim() : '';
    const mangaKey = STRICT_UUID_RE.test(rawMangaId)
      ? normalizeMangaDexMangaKey(rawMangaId)
      : null;

    const seriesTitle =
      pickLocalizedMangaDexText(mangaAttrs?.title, mangaAttrs?.altTitles) ??
      (mangaKey
        ? `MangaDex 作品 ${mangaKey.value.slice(0, 8)}`
        : `MangaDex 章节 ${chapterId.slice(0, 8)}`);

    const chapter = readCleanString(attrs.chapter);
    const volume = readCleanString(attrs.volume);
    const chapterTitle = readCleanString(attrs.title);
    const language = readCleanString(attrs.translatedLanguage)?.toLowerCase();
    const published =
      readCleanString(attrs.publishAt) ??
      readCleanString(attrs.readableAt) ??
      readCleanString(attrs.createdAt);

    // Primary key: release-level manga.chapter anchored to manga.mangadex when unambiguous single chapter number exists,
    // otherwise fallback to site-specific mangadex.chapter:<uuid>.
    const mangaChapterKey =
      mangaKey && chapter ? buildMangaChapterKey(mangaKey, chapter) : null;
    const primaryKey: WorkKey = mangaChapterKey ?? chapterKey;
    const primaryKeyStr = formatWorkKeyString(primaryKey);

    // Collect remaining normalized cross-site keys into metadata.alternate_keys (single ref per chapter).
    const alternateKeys: string[] = [];
    const seenAlt = new Set<string>([primaryKeyStr]);
    const pushAltKey = (key: WorkKey | null): void => {
      if (!key) return;
      const serialized = formatWorkKeyString(key);
      if (!seenAlt.has(serialized)) {
        seenAlt.add(serialized);
        alternateKeys.push(serialized);
      }
    };

    pushAltKey(chapterKey);
    const externalSeriesKeys = extractMangaExternalKeys(
      isPlainRecord(mangaAttrs?.links) ? mangaAttrs.links : null,
    );
    for (const extSeriesKey of externalSeriesKeys) {
      if (chapter) {
        pushAltKey(buildMangaChapterKey(extSeriesKey, chapter));
      }
      pushAltKey(extSeriesKey);
    }

    const safeUrl = resolveSafeUrl(
      `/chapter/${chapterId}`,
      options.webBaseUrl,
      options.webAllowedHosts,
      { allowLoopbackForTests: options.allowLoopbackForTests },
    );

    const displayTitle = buildChapterDisplayTitle({
      seriesTitle,
      chapter,
      volume,
      chapterTitle,
      chapterId,
    });

    const scanlationGroup =
      scanlationGroups.length > 0 ? scanlationGroups.join(' / ') : undefined;

    const metadata: JsonObject = {
      series_title: seriesTitle,
      ...(mangaKey ? { series_key: formatWorkKeyString(mangaKey) } : {}),
      unit_kind: 'chapter',
      ...(chapter ? { chapter } : {}),
      ...(volume ? { volume } : {}),
      ...(chapterTitle ? { chapter_title: chapterTitle } : {}),
      ...(language ? { language } : {}),
      ...(scanlationGroup ? { scanlation_group: scanlationGroup } : {}),
      ...(contentRating ? { content_rating: contentRating } : {}),
      ...(alternateKeys.length > 0 ? { alternate_keys: alternateKeys } : {}),
      ...(safeUrl ? { url: safeUrl } : {}),
    };

    seenIds.add(entryId);
    items.push({
      id: entryId,
      ...(published ? { published } : {}),
      refs: [
        {
          id: 'main',
          title: displayTitle,
          key: primaryKey,
          metadata,
        },
      ],
    });
  }

  if (items.length === 0 && filteredByRating === 0) {
    return {
      ok: false,
      error: {
        type: 'error',
        code: 'parse_failed',
        scope: 'query',
        message: `MangaDex GET /chapter 返回 ${rows.length} 条记录但有效解析为 0，接口结构可能已变更`,
      },
    };
  }

  return {
    ok: true,
    page: {
      items,
      scanned: rows.length,
      hasNext: computeHasNext(
        rows.length,
        options.offset,
        options.pageSize,
        totalCount,
      ),
      totalCount,
    },
  };
}

/**
 * Parses a MangaDex `GET /manga` collection page into series-level EntryItems.
 * Never fabricates `metadata.rank` from array order.
 */
export function parseMangaDexMangaListPage(
  payload: unknown,
  options: ParseMangaDexPageOptions,
): MangaDexParseResult {
  const envelope = extractCollectionEnvelope(payload, 'GET /manga');
  if (!envelope.ok) {
    return envelope;
  }

  const { data: rows, totalCount } = envelope;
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

  const allowedRatings = new Set<string>(options.allowedContentRatings);
  const items: EntryItem[] = [];
  const seenIds = new Set<string>();
  let filteredByRating = 0;

  for (const row of rows) {
    if (!isPlainRecord(row) || !isPlainRecord(row.attributes)) {
      continue;
    }

    const rawId = typeof row.id === 'string' ? row.id.trim() : '';
    if (!STRICT_UUID_RE.test(rawId)) {
      continue;
    }
    const mangaKey = normalizeMangaDexMangaKey(rawId);
    if (!mangaKey) {
      continue;
    }
    const mangaId = mangaKey.value;
    const entryId = `mangadex:manga:${mangaId}`;
    if (seenIds.has(entryId)) {
      continue;
    }

    const attrs = row.attributes;
    const contentRating = readCleanString(attrs.contentRating)?.toLowerCase();
    if (contentRating && !allowedRatings.has(contentRating)) {
      filteredByRating += 1;
      continue;
    }

    const title =
      pickLocalizedMangaDexText(attrs.title, attrs.altTitles) ??
      `MangaDex 作品 ${mangaId.slice(0, 8)}`;

    const externalKeys = extractMangaExternalKeys(
      isPlainRecord(attrs.links) ? attrs.links : null,
    );
    const alternateKeys = externalKeys.map(formatWorkKeyString);
    const tags = extractMangaDexTags(attrs.tags);
    const status = readCleanString(attrs.status)?.toLowerCase();
    const published =
      readCleanString(attrs.updatedAt) ?? readCleanString(attrs.createdAt);

    const safeUrl = resolveSafeUrl(
      `/title/${mangaId}`,
      options.webBaseUrl,
      options.webAllowedHosts,
      { allowLoopbackForTests: options.allowLoopbackForTests },
    );

    const metadata: JsonObject = {
      unit_kind: 'series',
      ...(contentRating ? { content_rating: contentRating } : {}),
      ...(status ? { status } : {}),
      ...(tags.length > 0 ? { tags } : {}),
      ...(alternateKeys.length > 0 ? { alternate_keys: alternateKeys } : {}),
      ...(safeUrl ? { url: safeUrl } : {}),
    };

    seenIds.add(entryId);
    items.push({
      id: entryId,
      ...(published ? { published } : {}),
      refs: [
        {
          id: 'main',
          title,
          key: mangaKey,
          metadata,
        },
      ],
    });
  }

  if (items.length === 0 && filteredByRating === 0) {
    return {
      ok: false,
      error: {
        type: 'error',
        code: 'parse_failed',
        scope: 'query',
        message: `MangaDex GET /manga 返回 ${rows.length} 条记录但有效解析为 0，接口结构可能已变更`,
      },
    };
  }

  return {
    ok: true,
    page: {
      items,
      scanned: rows.length,
      hasNext: computeHasNext(
        rows.length,
        options.offset,
        options.pageSize,
        totalCount,
      ),
      totalCount,
    },
  };
}
