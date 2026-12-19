import {
  validateQueryParams,
  type EntryItem,
  type JsonObject,
  type RefreshError,
  type RefreshInput,
  type RefreshResult,
  type SourceDescriptor,
  type SourceRefreshContext,
  type SourceRuntime,
} from '@shiome/shared';
import {
  SafeHttpClient,
  classifyHttpError,
  classifyHttpResponse,
  cleanText,
  isLoopbackHostname,
  normalizeAvKey,
  normalizeHostname,
  resolveSafeUrl,
  type SafeHttpResponse,
} from '../shared/index.js';
import {
  ONEPONDO_ALLOWED_HOSTS,
  ONEPONDO_SOURCE_DESCRIPTOR,
  PACOPACOMAMA_ALLOWED_HOSTS,
  PACOPACOMAMA_SOURCE_DESCRIPTOR,
  TENMUSUME_ALLOWED_HOSTS,
  TENMUSUME_SOURCE_DESCRIPTOR,
} from './descriptors.js';

export type D2PassSiteId = '1pondo' | '10musume' | 'pacopacomama';
export type D2PassRankingPeriod = 'daily' | 'weekly' | 'monthly';

export interface D2PassRuntimeOptions {
  fetchImpl?: typeof fetch;
  allowLoopbackForTests?: boolean;
  baseUrlOverride?: string;
  minIntervalMs?: number;
  timeoutMs?: number;
}

interface D2PassSiteConfig {
  id: D2PassSiteId;
  label: string;
  defaultBaseUrl: string;
  allowedHosts: readonly string[];
  descriptor: SourceDescriptor;
}

const D2PASS_SITE_CONFIGS: Record<D2PassSiteId, D2PassSiteConfig> = {
  '1pondo': {
    id: '1pondo',
    label: '一本道',
    defaultBaseUrl: 'https://www.1pondo.tv',
    allowedHosts: ONEPONDO_ALLOWED_HOSTS,
    descriptor: ONEPONDO_SOURCE_DESCRIPTOR,
  },
  '10musume': {
    id: '10musume',
    label: '天然むすめ',
    defaultBaseUrl: 'https://www.10musume.com',
    allowedHosts: TENMUSUME_ALLOWED_HOSTS,
    descriptor: TENMUSUME_SOURCE_DESCRIPTOR,
  },
  pacopacomama: {
    id: 'pacopacomama',
    label: 'パコパコママ',
    defaultBaseUrl: 'https://www.pacopacomama.com',
    allowedHosts: PACOPACOMAMA_ALLOWED_HOSTS,
    descriptor: PACOPACOMAMA_SOURCE_DESCRIPTOR,
  },
};

export interface D2PassParsedChunk {
  items: EntryItem[];
  scanned: number;
  totalRows: number | null;
  splitSize: number;
  rawRowCount: number;
  hasNext: boolean;
}

export type D2PassParseResult =
  | { ok: true; chunk: D2PassParsedChunk }
  | { ok: false; error: RefreshError };

export interface ParseD2PassChunkOptions {
  siteId: D2PassSiteId;
  kind: 'ranking' | 'catalog';
  offset: number;
  pageNumber: number;
  baseUrl: string;
  allowedHosts: readonly string[];
  allowLoopbackForTests?: boolean;
  categoryId?: string;
  keyword?: string;
}

const DEFAULT_SPLIT_SIZE = 50;
const SAFE_CATEGORY_ID_RE = /^\d{1,8}$/;
const SAFE_MOVIE_ID_RE = /^\d{6}[_-]\d{2,3}$/;
const D2PASS_AGE_GATE_HTML_RE =
  /(?:年齢確認|年齢認証|18歳以上|over\s*18|age[_-]?(?:check|gate|confirm)|adult[_-]?confirm)/i;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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

function normalizeDateText(raw: unknown): string | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  const match = /(\d{4})[./-](\d{1,2})[./-](\d{1,2})/.exec(raw.trim());
  if (!match) {
    return undefined;
  }
  return `${match[1]}-${match[2]!.padStart(2, '0')}-${match[3]!.padStart(2, '0')}`;
}

function extractStringArray(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const item of raw) {
      if (typeof item === 'string' || typeof item === 'number') {
        const cleaned = cleanText(String(item));
        if (cleaned.length > 0 && !seen.has(cleaned)) {
          seen.add(cleaned);
          out.push(cleaned);
        }
      }
    }
    return out;
  }
  if (typeof raw === 'string') {
    const parts = raw
      .split(/[,，、]/)
      .map((s) => cleanText(s))
      .filter((s) => s.length > 0);
    return Array.from(new Set(parts));
  }
  return [];
}

interface ParsedD2PassRow {
  entry: EntryItem;
  rawCategoryIds: string[];
  searchableText: string;
}

function parseSingleRow(
  rawRow: unknown,
  idx: number,
  options: ParseD2PassChunkOptions,
): ParsedD2PassRow | null {
  if (!isPlainRecord(rawRow)) {
    return null;
  }

  const rawMovieId =
    typeof rawRow.MovieID === 'string'
      ? rawRow.MovieID.trim()
      : typeof rawRow.movie_id === 'string'
        ? rawRow.movie_id.trim()
        : '';
  if (!SAFE_MOVIE_ID_RE.test(rawMovieId)) {
    return null;
  }

  const titleCandidates = [
    typeof rawRow.Title === 'string' ? cleanText(rawRow.Title) : '',
    typeof rawRow.TitleEn === 'string' ? cleanText(rawRow.TitleEn) : '',
    typeof rawRow.title === 'string' ? cleanText(rawRow.title) : '',
  ];
  const title = titleCandidates.find((t) => t.length > 0) ?? '';
  if (!title) {
    return null;
  }

  const key = normalizeAvKey(rawMovieId, options.siteId) ?? undefined;
  const published = normalizeDateText(rawRow.Release ?? rawRow.release);
  const rawCategoryIds = extractStringArray(rawRow.UC).filter((id) =>
    SAFE_CATEGORY_ID_RE.test(id),
  );
  const scopedCategoryIds = rawCategoryIds.map(
    (id) => `${options.siteId}:${id}`,
  );
  const categoryNames = extractStringArray(rawRow.UCNAME);
  const actors = extractStringArray(rawRow.ActressesJa ?? rawRow.Actor);
  const desc = typeof rawRow.Desc === 'string' ? cleanText(rawRow.Desc) : '';

  const avgRating =
    typeof rawRow.AvgRating === 'number' && Number.isFinite(rawRow.AvgRating)
      ? rawRow.AvgRating
      : typeof rawRow.AvgRating === 'string' &&
          /^\d+(?:\.\d+)?$/.test(rawRow.AvgRating.trim())
        ? Number(rawRow.AvgRating.trim())
        : undefined;

  const duration =
    typeof rawRow.Duration === 'number' && Number.isFinite(rawRow.Duration) && rawRow.Duration > 0
      ? Math.floor(rawRow.Duration)
      : undefined;

  const detailUrl =
    resolveSafeUrl(
      `/movies/${encodeURIComponent(rawMovieId)}/`,
      options.baseUrl,
      options.allowedHosts,
      { allowLoopbackForTests: options.allowLoopbackForTests },
    ) ?? undefined;

  const metadata: JsonObject = {
    source_kind: options.kind,
    studio: options.siteId,
    movie_id: rawMovieId,
    ...(options.kind === 'ranking' ? { rank: options.offset + idx + 1 } : {}),
    ...(detailUrl ? { url: detailUrl } : {}),
    ...(actors.length > 0 ? { actors } : {}),
    ...(scopedCategoryIds.length > 0 ? { category_ids: scopedCategoryIds } : {}),
    ...(rawCategoryIds.length > 0 ? { raw_category_ids: rawCategoryIds } : {}),
    ...(categoryNames.length > 0 ? { categories: categoryNames } : {}),
    ...(avgRating !== undefined ? { rating: avgRating } : {}),
    ...(duration !== undefined ? { duration_s: duration } : {}),
  };

  const entry: EntryItem = {
    id: `${options.siteId}:${rawMovieId}`,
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

  const searchableText = [
    rawMovieId,
    title,
    ...actors,
    ...categoryNames,
    desc,
  ]
    .join(' ')
    .normalize('NFKC')
    .toLowerCase();

  return { entry, rawCategoryIds, searchableText };
}

export function parseD2PassChunkJson(
  payload: unknown,
  options: ParseD2PassChunkOptions,
): D2PassParseResult {
  const siteLabel = D2PASS_SITE_CONFIGS[options.siteId].label;

  if (!isPlainRecord(payload)) {
    return {
      ok: false,
      error: {
        type: 'error',
        code: 'parse_failed',
        scope: 'query',
        message: `${siteLabel} JSON 响应不是合法对象，接口结构可能已变更`,
      },
    };
  }

  const rows = payload.Rows;
  if (!Array.isArray(rows)) {
    return {
      ok: false,
      error: {
        type: 'error',
        code: 'parse_failed',
        scope: 'query',
        message: `${siteLabel} JSON 缺少 Rows 数组，接口结构可能已变更`,
      },
    };
  }

  const totalRows = parseNonNegativeInt(payload.TotalRows);
  const parsedSplitSize = parseNonNegativeInt(payload.SplitSize);

  if (options.kind === 'catalog') {
    if (totalRows === null || parsedSplitSize === null || parsedSplitSize === 0) {
      return {
        ok: false,
        error: {
          type: 'error',
          code: 'parse_failed',
          scope: 'query',
          message: `${siteLabel} 分片目录缺少合法的 TotalRows 或 SplitSize 字段`,
        },
      };
    }

    if (totalRows === 0) {
      if (rows.length !== 0) {
        return {
          ok: false,
          error: {
            type: 'error',
            code: 'parse_failed',
            scope: 'query',
            message: `${siteLabel} 分片声明 TotalRows=0 但 Rows 非空，数据结构异常`,
          },
        };
      }
      return {
        ok: true,
        chunk: {
          items: [],
          scanned: 0,
          totalRows: 0,
          splitSize: parsedSplitSize,
          rawRowCount: 0,
          hasNext: false,
        },
      };
    }

    const expectedRows =
      options.offset < totalRows
        ? Math.min(parsedSplitSize, totalRows - options.offset)
        : 0;
    if (rows.length !== expectedRows) {
      return {
        ok: false,
        error: {
          type: 'error',
          code: 'parse_failed',
          scope: 'query',
          message: `${siteLabel} 分片内容残缺或不一致（offset=${options.offset}，预期 ${expectedRows} 条，实际 ${rows.length} 条）`,
        },
      };
    }
  } else {
    // Ranking mode
    if (rows.length === 0) {
      if (options.pageNumber === 1) {
        return {
          ok: false,
          error: {
            type: 'error',
            code: 'parse_failed',
            scope: 'query',
            message: `${siteLabel} 官方人气榜第 1 页为空，疑似接口结构变化`,
          },
        };
      }
      return {
        ok: true,
        chunk: {
          items: [],
          scanned: 0,
          totalRows,
          splitSize: parsedSplitSize && parsedSplitSize > 0 ? parsedSplitSize : DEFAULT_SPLIT_SIZE,
          rawRowCount: 0,
          hasNext: false,
        },
      };
    }

    if (
      totalRows !== null &&
      parsedSplitSize !== null &&
      parsedSplitSize > 0 &&
      options.offset < totalRows
    ) {
      const expectedRows = Math.min(parsedSplitSize, totalRows - options.offset);
      if (rows.length !== expectedRows) {
        return {
          ok: false,
          error: {
            type: 'error',
            code: 'parse_failed',
            scope: 'query',
            message: `${siteLabel} 排行分片残缺（offset=${options.offset}，预期 ${expectedRows} 条，实际 ${rows.length} 条）`,
          },
        };
      }
    }
  }

  const splitSize =
    parsedSplitSize && parsedSplitSize > 0 ? parsedSplitSize : DEFAULT_SPLIT_SIZE;

  if (rows.length === 0) {
    return {
      ok: true,
      chunk: {
        items: [],
        scanned: 0,
        totalRows,
        splitSize,
        rawRowCount: 0,
        hasNext: false,
      },
    };
  }

  const parsedRows: ParsedD2PassRow[] = [];
  const seenIds = new Set<string>();
  for (let i = 0; i < rows.length; i += 1) {
    const parsed = parseSingleRow(rows[i], i, options);
    if (parsed && !seenIds.has(parsed.entry.id)) {
      seenIds.add(parsed.entry.id);
      parsedRows.push(parsed);
    }
  }

  if (parsedRows.length === 0) {
    return {
      ok: false,
      error: {
        type: 'error',
        code: 'parse_failed',
        scope: 'query',
        message: `${siteLabel} 返回 ${rows.length} 条记录但有效解析为 0，字段结构可能已变更`,
      },
    };
  }

  const normalizedKeyword =
    options.keyword?.trim().normalize('NFKC').toLowerCase() ?? '';
  const matchedEntries = parsedRows
    .filter((row) => {
      if (
        options.categoryId &&
        !row.rawCategoryIds.includes(options.categoryId)
      ) {
        return false;
      }
      if (
        normalizedKeyword.length > 0 &&
        !row.searchableText.includes(normalizedKeyword)
      ) {
        return false;
      }
      return true;
    })
    .map((row) => row.entry);

  // D2Pass ranking endpoints (`list_weekly_0.json` / `list_monthly_0.json`) are single-page
  // unless TotalRows explicitly indicates additional chunks.
  const hasNext =
    options.kind === 'ranking'
      ? totalRows !== null && options.offset + rows.length < totalRows
      : totalRows !== null
        ? options.offset + rows.length < totalRows
        : rows.length >= splitSize;

  return {
    ok: true,
    chunk: {
      items: matchedEntries,
      scanned: parsedRows.length,
      totalRows,
      splitSize,
      rawRowCount: rows.length,
      hasNext,
    },
  };
}

function buildD2PassClient(
  config: D2PassSiteConfig,
  options: D2PassRuntimeOptions,
): {
  baseUrl: string;
  allowedHosts: string[];
  client: SafeHttpClient;
} {
  const allowedHosts = [...config.allowedHosts];
  const allowLoopback = Boolean(options.allowLoopbackForTests);
  const rawBase = options.baseUrlOverride?.trim() || config.defaultBaseUrl;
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

  const client = new SafeHttpClient({
    allowedHosts,
    allowLoopbackForTests: allowLoopback,
    fetchImpl: options.fetchImpl,
    minIntervalMs:
      options.minIntervalMs ??
      (options.fetchImpl || allowLoopback ? 0 : 250),
    timeoutMs: options.timeoutMs,
    defaultHeaders: {
      accept: 'application/json',
    },
  });

  return { baseUrl, allowedHosts, client };
}

export class D2PassSourceRuntime implements SourceRuntime {
  public readonly id: D2PassSiteId;
  private readonly config: D2PassSiteConfig;
  private readonly baseUrl: string;
  private readonly allowedHosts: string[];
  private readonly allowLoopbackForTests: boolean;
  private readonly client: SafeHttpClient;

  public constructor(
    siteId: D2PassSiteId,
    options: D2PassRuntimeOptions = {},
  ) {
    this.id = siteId;
    this.config = D2PASS_SITE_CONFIGS[siteId];
    this.allowLoopbackForTests = Boolean(options.allowLoopbackForTests);
    const setup = buildD2PassClient(this.config, options);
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

    const queryDesc = this.config.descriptor.queries.find(
      (q) => q.kind === input.kind,
    );
    if (!queryDesc) {
      return {
        type: 'error',
        code: 'invalid_query',
        scope: 'query',
        message: `${this.config.label}不支持查询类型：${input.kind}`,
      };
    }

    if (input.checkpoint !== null) {
      return {
        type: 'error',
        code: 'invalid_checkpoint',
        scope: 'query',
        message: `${this.config.label}仅支持无游标窗口扫描，无法识别现有进度格式`,
      };
    }

    const validation = validateQueryParams(queryDesc, input.params);
    if (!validation.ok) {
      return {
        type: 'error',
        code: 'invalid_query',
        scope: 'query',
        message: `${this.config.label}查询条件无效：${Object.values(validation.errors).join('；')}`,
      };
    }

    if (input.kind === 'ranking') {
      const period = String(validation.value.period) as D2PassRankingPeriod;
      const limitPages = Number(validation.value.limit_pages ?? 1);
      return await this.runRanking(period, limitPages, ctx);
    }

    const rawCategoryId =
      typeof validation.value.category_id === 'string'
        ? validation.value.category_id.trim()
        : undefined;
    if (rawCategoryId && !SAFE_CATEGORY_ID_RE.test(rawCategoryId)) {
      return {
        type: 'error',
        code: 'invalid_query',
        scope: 'query',
        message: `${this.config.label}分类 ID 无效「${rawCategoryId}」，仅允许纯数字分类 ID`,
      };
    }

    const keyword =
      typeof validation.value.keyword === 'string'
        ? validation.value.keyword.trim()
        : undefined;
    const limitChunks = Number(validation.value.limit_chunks ?? 2);

    return await this.runCatalog(
      {
        categoryId: rawCategoryId,
        keyword: keyword && keyword.length > 0 ? keyword : undefined,
        limitChunks,
      },
      ctx,
    );
  }

  private async fetchChunkJson(
    url: string,
    signal: AbortSignal,
    opts: { isSubsequentChunk: boolean; offset: number; declaredTotal?: number | null },
  ): Promise<{ ok: true; payload: unknown } | { ok: false; error: RefreshError }> {
    let res: SafeHttpResponse;
    try {
      res = await this.client.get(url, { signal });
    } catch (err) {
      return { ok: false, error: classifyHttpError(err, { scope: 'source' }) };
    }

    // Explicitly distinguish missing mid-scan chunk (404 when offset < TotalRows)
    // from initial endpoint 404 (invalid_query) and from JSON structural errors (parse_failed).
    if (res.status === 404 || res.status === 410) {
      if (opts.isSubsequentChunk) {
        return {
          ok: false,
          error: {
            type: 'error',
            code: 'unreachable',
            scope: 'query',
            message: `${this.config.label}缺失后续分片（HTTP ${res.status}，offset=${opts.offset}${
              opts.declaredTotal !== undefined && opts.declaredTotal !== null
                ? `，声明总数 ${opts.declaredTotal}`
                : ''
            }），未当作空列表或结构损坏`,
          },
        };
      }
      return {
        ok: false,
        error: {
          type: 'error',
          code: 'invalid_query',
          scope: 'query',
          message: `${this.config.label}列表端点不存在（HTTP ${res.status}），未当作空列表`,
        },
      };
    }

    const httpErr = classifyHttpResponse(res, {
      authScope: 'query',
      forbiddenScope: 'source',
      rateLimitScope: 'source',
      confirmationScope: 'source',
      notFoundCode: 'invalid_query',
    });
    if (httpErr) {
      return { ok: false, error: httpErr };
    }

    const trimmed = res.body.trimStart();
    if (res.contentType.includes('html') || trimmed.startsWith('<')) {
      if (D2PASS_AGE_GATE_HTML_RE.test(res.body.slice(0, 16_384))) {
        return {
          ok: false,
          error: {
            type: 'error',
            code: 'confirmation_required',
            scope: 'source',
            message: `${this.config.label}返回年龄确认页面，需要人工确认（Shiome 不会自动绕过）`,
          },
        };
      }
      return {
        ok: false,
        error: {
          type: 'error',
          code: 'parse_failed',
          scope: 'query',
          message: `${this.config.label} JSON 接口返回了 HTML 内容，接口结构可能已变更`,
        },
      };
    }

    try {
      return { ok: true, payload: res.json() };
    } catch {
      return {
        ok: false,
        error: {
          type: 'error',
          code: 'parse_failed',
          scope: 'query',
          message: `${this.config.label}返回的正文不是合法的 JSON 数据`,
        },
      };
    }
  }

  private async runRanking(
    period: D2PassRankingPeriod,
    limitPages: number,
    ctx: SourceRefreshContext,
  ): Promise<RefreshResult> {
    let offset = 0;
    let declaredTotal: number | null = null;

    for (let page = 1; page <= limitPages; page += 1) {
      if (ctx.signal.aborted) {
        return {
          type: 'error',
          code: 'cancelled',
          scope: 'query',
          message: '请求已取消',
        };
      }

      const url = `${this.baseUrl}/dyn/phpauto/movie_lists/list_${encodeURIComponent(period)}_${offset}.json`;
      const fetched = await this.fetchChunkJson(url, ctx.signal, {
        isSubsequentChunk: page > 1,
        offset,
        declaredTotal,
      });
      if (!fetched.ok) {
        return fetched.error;
      }

      const parsed = parseD2PassChunkJson(fetched.payload, {
        siteId: this.id,
        kind: 'ranking',
        offset,
        pageNumber: page,
        baseUrl: this.baseUrl,
        allowedHosts: this.allowedHosts,
        allowLoopbackForTests: this.allowLoopbackForTests,
      });
      if (!parsed.ok) {
        return parsed.error;
      }

      declaredTotal = parsed.chunk.totalRows;

      await ctx.emitPage({
        number: page,
        scanned: parsed.chunk.scanned,
        items: parsed.chunk.items,
      });

      if (!parsed.chunk.hasNext) {
        break;
      }
      offset += parsed.chunk.splitSize;
    }

    return {
      type: 'done',
      coverage: 'window',
      checkpoint: null,
    };
  }

  private async runCatalog(
    params: {
      categoryId?: string;
      keyword?: string;
      limitChunks: number;
    },
    ctx: SourceRefreshContext,
  ): Promise<RefreshResult> {
    let offset = 0;
    let declaredTotal: number | null = null;
    let reachedNaturalEnd = false;

    for (let chunkNum = 1; chunkNum <= params.limitChunks; chunkNum += 1) {
      if (ctx.signal.aborted) {
        return {
          type: 'error',
          code: 'cancelled',
          scope: 'query',
          message: '请求已取消',
        };
      }

      const url = `${this.baseUrl}/dyn/phpauto/movie_lists/list_newest_${offset}.json`;
      const fetched = await this.fetchChunkJson(url, ctx.signal, {
        isSubsequentChunk: chunkNum > 1,
        offset,
        declaredTotal,
      });
      if (!fetched.ok) {
        return fetched.error;
      }

      const parsed = parseD2PassChunkJson(fetched.payload, {
        siteId: this.id,
        kind: 'catalog',
        offset,
        pageNumber: chunkNum,
        baseUrl: this.baseUrl,
        allowedHosts: this.allowedHosts,
        allowLoopbackForTests: this.allowLoopbackForTests,
        categoryId: params.categoryId,
        keyword: params.keyword,
      });
      if (!parsed.ok) {
        return parsed.error;
      }

      declaredTotal = parsed.chunk.totalRows;

      await ctx.emitPage({
        number: chunkNum,
        scanned: parsed.chunk.scanned,
        items: parsed.chunk.items,
      });

      if (!parsed.chunk.hasNext) {
        reachedNaturalEnd = true;
        break;
      }
      offset += parsed.chunk.splitSize;
    }

    return {
      type: 'done',
      coverage: reachedNaturalEnd ? 'end' : 'window',
      checkpoint: null,
    };
  }
}

export class OnePondoSourceRuntime extends D2PassSourceRuntime {
  public constructor(options: D2PassRuntimeOptions = {}) {
    super('1pondo', options);
  }
}

export class TenMusumeSourceRuntime extends D2PassSourceRuntime {
  public constructor(options: D2PassRuntimeOptions = {}) {
    super('10musume', options);
  }
}

export class PacoPacoMamaSourceRuntime extends D2PassSourceRuntime {
  public constructor(options: D2PassRuntimeOptions = {}) {
    super('pacopacomama', options);
  }
}
