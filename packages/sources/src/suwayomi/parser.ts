import type { EntryItem, JsonObject } from '@shiome/shared';
import { normalizeReleaseNumber } from '../shared/index.js';

export type SuwayomiOrderBy = 'FETCHED_AT' | 'UPLOAD_DATE';

export interface SuwayomiParsedPage {
  items: EntryItem[];
  scanned: number;
  hasNext: boolean;
}

export type SuwayomiParseResult =
  | { ok: true; page: SuwayomiParsedPage }
  | { ok: false; message: string };

export interface ParseSuwayomiChaptersOptions {
  webBaseUrl?: string | null;
  categoryId?: number | null;
  keyword?: string | null;
}

const POSITIVE_INT_RE = /^[1-9]\d{0,9}$/;
const NON_NEGATIVE_INT_RE = /^\d{1,10}$/;

export function parseSuwayomiMangaId(
  raw: unknown,
): { ok: true; id: number } | { ok: false; message: string } {
  const str = typeof raw === 'number' ? String(raw) : typeof raw === 'string' ? raw.trim() : '';
  if (!POSITIVE_INT_RE.test(str)) {
    return { ok: false, message: 'Suwayomi 漫画 ID 必须是纯正整数（不含 URL 或路径）' };
  }
  const n = Number(str);
  if (!Number.isSafeInteger(n) || n <= 0) {
    return { ok: false, message: 'Suwayomi 漫画 ID 超出合法范围' };
  }
  return { ok: true, id: n };
}

export function parseSuwayomiCategoryId(
  raw: unknown,
): { ok: true; id: number | null } | { ok: false; message: string } {
  if (raw === undefined || raw === null) return { ok: true, id: null };
  const str = typeof raw === 'number' ? String(raw) : typeof raw === 'string' ? raw.trim() : '';
  if (str.length === 0) return { ok: true, id: null };
  if (!NON_NEGATIVE_INT_RE.test(str)) {
    return { ok: false, message: '书架分类 ID 必须是非负整数' };
  }
  const n = Number(str);
  if (!Number.isSafeInteger(n) || n < 0) {
    return { ok: false, message: '书架分类 ID 超出合法范围' };
  }
  return { ok: true, id: n };
}

function parseTimestampIso(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  const str = String(raw).trim();
  if (!/^\d{9,16}$/.test(str)) return undefined;
  const n = Number(str);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  // Suwayomi uploadDate is usually epoch ms (>= 1e12), fetchedAt is epoch seconds (< 1e12).
  const ms = n >= 1e12 ? n : n * 1000;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function buildChapterTitle(mangaTitle: string, chapterName: string): string {
  const m = mangaTitle.trim();
  const c = chapterName.trim();
  if (!m) return c || '未知章节';
  if (!c) return m;
  if (c.toLowerCase().startsWith(m.toLowerCase())) {
    return c;
  }
  return `${m} · ${c}`;
}

export function parseSuwayomiChaptersResponse(
  payload: unknown,
  opts: ParseSuwayomiChaptersOptions = {},
): SuwayomiParseResult {
  if (!isPlainRecord(payload)) {
    return { ok: false, message: 'Suwayomi GraphQL 响应不是有效 JSON 对象' };
  }
  if (Array.isArray(payload.errors) && payload.errors.length > 0) {
    const first = payload.errors[0];
    const msg =
      isPlainRecord(first) && typeof first.message === 'string'
        ? first.message.slice(0, 200)
        : '未知 GraphQL 错误';
    return { ok: false, message: `Suwayomi GraphQL 返回错误：${msg}` };
  }
  const data = payload.data;
  if (!isPlainRecord(data) || !isPlainRecord(data.chapters)) {
    return { ok: false, message: 'Suwayomi GraphQL 响应缺少 data.chapters 结构' };
  }
  const chaptersObj = data.chapters;
  if (!Array.isArray(chaptersObj.nodes)) {
    return { ok: false, message: 'Suwayomi GraphQL 响应缺少 data.chapters.nodes 数组' };
  }

  const pageInfo = isPlainRecord(chaptersObj.pageInfo) ? chaptersObj.pageInfo : null;
  const hasNext = pageInfo?.hasNextPage === true;
  const nodes = chaptersObj.nodes;
  const kw = opts.keyword?.trim().toLowerCase() || '';
  const targetCatId = opts.categoryId ?? null;
  const webBase = opts.webBaseUrl ? opts.webBaseUrl.replace(/\/+$/, '') : null;

  const items: EntryItem[] = [];
  let validCount = 0;

  for (const rawNode of nodes) {
    if (!isPlainRecord(rawNode)) continue;
    const chapterId = rawNode.id;
    if (typeof chapterId !== 'number' || !Number.isInteger(chapterId) || chapterId <= 0) {
      continue;
    }
    const manga = isPlainRecord(rawNode.manga) ? rawNode.manga : null;
    const mangaId =
      typeof rawNode.mangaId === 'number' && Number.isInteger(rawNode.mangaId)
        ? rawNode.mangaId
        : manga && typeof manga.id === 'number' && Number.isInteger(manga.id)
          ? manga.id
          : null;
    if (mangaId === null || mangaId <= 0) {
      continue;
    }

    const mangaTitle =
      manga && typeof manga.title === 'string' ? manga.title.trim() : '';
    const chapterName =
      typeof rawNode.name === 'string' ? rawNode.name.trim() : '';
    if (!mangaTitle && !chapterName) {
      continue;
    }
    validCount += 1;

    // Optional category filter
    if (targetCatId !== null) {
      const catNodes =
        manga && isPlainRecord(manga.categories) && Array.isArray(manga.categories.nodes)
          ? manga.categories.nodes
          : [];
      const inCategory = catNodes.some(
        (c) => isPlainRecord(c) && c.id === targetCatId,
      );
      if (!inCategory) {
        continue;
      }
    }

    const scanlator =
      typeof rawNode.scanlator === 'string' && rawNode.scanlator.trim().length > 0
        ? rawNode.scanlator.trim()
        : undefined;
    const sourceObj = manga && isPlainRecord(manga.source) ? manga.source : null;
    const sourceLabel =
      sourceObj && typeof sourceObj.displayName === 'string' && sourceObj.displayName.trim()
        ? sourceObj.displayName.trim()
        : sourceObj && typeof sourceObj.name === 'string' && sourceObj.name.trim()
          ? sourceObj.name.trim()
          : undefined;
    const sourceLang =
      sourceObj && typeof sourceObj.lang === 'string' && sourceObj.lang.trim()
        ? sourceObj.lang.trim()
        : undefined;

    const title = buildChapterTitle(mangaTitle, chapterName);

    if (kw.length > 0) {
      const haystack = `${mangaTitle}\n${chapterName}\n${scanlator ?? ''}\n${sourceLabel ?? ''}`.toLowerCase();
      if (!haystack.includes(kw)) {
        continue;
      }
    }

    const publishedAt =
      parseTimestampIso(rawNode.uploadDate) ?? parseTimestampIso(rawNode.fetchedAt);
    const chapterNum =
      typeof rawNode.chapterNumber === 'number' &&
      Number.isFinite(rawNode.chapterNumber) &&
      rawNode.chapterNumber >= 0
        ? normalizeReleaseNumber(rawNode.chapterNumber)
        : null;

    const metadata: JsonObject = {
      unit_kind: 'chapter',
      ...(mangaTitle ? { series_title: mangaTitle } : {}),
      series_key: `suwayomi.manga:${mangaId}`,
      ...(chapterName ? { chapter_title: chapterName } : {}),
      ...(chapterNum ? { chapter: chapterNum } : {}),
      ...(scanlator ? { scanlation_group: scanlator } : {}),
      ...(sourceLabel ? { site: sourceLabel } : {}),
      ...(sourceLang ? { language: sourceLang } : {}),
      ...(publishedAt ? { published_at: publishedAt } : {}),
      ...(webBase ? { url: `${webBase}/manga/${mangaId}/chapter/${chapterId}` } : {}),
    };

    items.push({
      id: `suwayomi:chapter:${chapterId}`,
      published: publishedAt,
      refs: [
        {
          id: 'main',
          title,
          key: {
            namespace: 'suwayomi.chapter',
            value: String(chapterId),
          },
          metadata,
        },
      ],
    });
  }

  if (nodes.length > 0 && validCount === 0) {
    return {
      ok: false,
      message: 'Suwayomi 返回了非空章节数组，但无法解析出任何有效章节条目（可能为接口结构变更）',
    };
  }

  return {
    ok: true,
    page: {
      items,
      scanned: nodes.length,
      hasNext,
    },
  };
}
