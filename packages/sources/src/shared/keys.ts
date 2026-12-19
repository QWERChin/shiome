import type { WorkKey } from '@shiome/shared';
import { normalizeHostname } from './http.js';

export type AvKeyHint =
  | 'fanza'
  | 'dmm'
  | 'fc2'
  | '1pondo'
  | '10musume'
  | 'pacopacomama'
  | 'caribbeancom'
  | 'javbus'
  | 'javdb'
  | 'javmenu'
  | 'mgstage'
  | 'standard';

export interface DirectKeyMatch {
  key: WorkKey;
  source: 'url' | 'text';
  /** Sanitized raw token/URL representation (never retains EH access tokens). */
  raw: string;
}

export interface RatingClue {
  raw: string;
  score: number;
  scale: number;
  votes?: number;
}

export interface ExtractedMessageReferences {
  /** Deduplicated confirmed strong WorkKeys from direct links or explicit codes in text. */
  directKeys: WorkKey[];
  /** Provenance list for each direct WorkKey hit. */
  directMatches: DirectKeyMatch[];
  /** Unresolved relay/intermediary URLs (telegra.ph, shorteners, etc.), strictly separated from directKeys. */
  relayUrls: string[];
  /** Other non-relay URLs that did not map to a known strong WorkKey. */
  otherUrls: string[];
  /** Deduplicated topic tags extracted from #hashtags and structured tag lines. */
  tags: string[];
  /** Deduplicated rating clues extracted from text (e.g. ★4.85, 评分: 4.7/5). */
  ratingClues: RatingClue[];
  /** Convenience flag indicating whether unresolved relay URLs are present. */
  hasUnresolvedRelay: boolean;
}

const EHENTAI_HOSTS = new Set([
  'e-hentai.org',
  'exhentai.org',
  'g.e-hentai.org',
  'www.e-hentai.org',
  'www.exhentai.org',
]);

const JM_HOST_SUFFIXES = [
  '18comic.vip',
  '18comic.org',
  '18comic-god.xyz',
  '18comic-hok.xyz',
  'jmcomic.me',
  'jmcomic1.me',
  'jmcomic.cc',
  'jm-comic.cc',
  'jm-comic2.cc',
  'jm-comic3.cc',
];

const RELAY_HOST_SUFFIXES = [
  'telegra.ph',
  'graph.org',
  'tgraph.io',
  't.me',
  'telegram.me',
  'bit.ly',
  't.co',
  'tinyurl.com',
  'goo.gl',
  'shorturl.at',
  'reurl.cc',
  'is.gd',
  's.id',
  'dwz.cn',
  'url.cn',
];

// Technical, standards, and structural prefixes that must NEVER be mistaken for AV codes.
const AV_PREFIX_DENYLIST = new Set([
  'HTTP',
  'HTTPS',
  'HTML',
  'XHTML',
  'CSS',
  'UTF',
  'ISO',
  'SHA',
  'AES',
  'RSA',
  'CVE',
  'RFC',
  'IEEE',
  'POSIX',
  'ECMA',
  'JPEG',
  'MPEG',
  'HEVC',
  'AVC',
  'USB',
  'DDR',
  'PCI',
  'ARM',
  'AMD',
  'TLS',
  'SSL',
  'DNS',
  'TCP',
  'UDP',
  'SSH',
  'FTP',
  'JSON',
  'YAML',
  'TOML',
  'SQL',
  'API',
  'SDK',
  'CLI',
  'GUI',
  'CPU',
  'GPU',
  'RAM',
  'SSD',
  'HDD',
  'URL',
  'URI',
  'MIME',
  'UUID',
  'CORS',
  'CSRF',
  'XSS',
  'SSRF',
  'NIX',
  'NODE',
  'PNPM',
  'COVID',
  'VOL',
  'PART',
  'PAGE',
  'CHAP',
  'CHAPTER',
  'EP',
  'NO',
  'NUM',
  'VER',
  'REV',
  'FIG',
  'SEC',
  'ITEM',
  'FILE',
  'USER',
  'ROOM',
  'CODE',
  'LINE',
  'PORT',
  'YEAR',
  'DATE',
  'TIME',
  'MP4',
  'MKV',
  'AVI',
  'WIN',
  'MAC',
  'IOS',
  'GPT',
  'PPV',
  'ISBN',
]);

// Known MGStage/amateur 3-digit+letter prefixes where the leading 3 digits are part of the canonical code.
const MGSTAGE_NUMERIC_PREFIXES = new Set([
  '200GANA',
  '229SCUTE',
  '230OREC',
  '259LUXU',
  '261ARA',
  '277DCV',
  '300MAAN',
  '300MIUM',
  '300NTK',
  '326EVA',
  '336KNB',
  '345SIMM',
  '390JAC',
  '420HOI',
  '428SUKE',
  '435MFC',
  '459TEN',
  '529STCV',
]);

const AV_HINT_ALLOWS_COMPACT = new Set<AvKeyHint>([
  'fanza',
  'dmm',
  'javbus',
  'javdb',
  'javmenu',
  'mgstage',
  'standard',
]);

function hostMatchesSuffix(host: string, suffixes: readonly string[]): boolean {
  const normalized = normalizeHostname(host);
  return suffixes.some(
    (suffix) => normalized === suffix || normalized.endsWith(`.${suffix}`),
  );
}

function tryParseUrl(raw: string): URL | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  try {
    if (/^https?:\/\//i.test(trimmed)) {
      return new URL(trimmed);
    }
    if (/^[a-z0-9.-]+\.[a-z]{2,}\//i.test(trimmed)) {
      return new URL(`https://${trimmed}`);
    }
  } catch {
    return null;
  }
  return null;
}

function isValidMmDdYy(sixDigits: string): boolean {
  if (!/^\d{6}$/.test(sixDigits)) {
    return false;
  }
  const mm = Number(sixDigits.slice(0, 2));
  const dd = Number(sixDigits.slice(2, 4));
  return mm >= 1 && mm <= 12 && dd >= 1 && dd <= 31;
}

function normalizePositiveDigits(raw: string): string | null {
  if (!/^\d+$/.test(raw)) {
    return null;
  }
  const stripped = raw.replace(/^0+/, '');
  return stripped.length > 0 ? stripped : null;
}

function normalizeAvNumber(rawDigits: string): string | null {
  const stripped = normalizePositiveDigits(rawDigits);
  if (!stripped) {
    return null;
  }
  return stripped.length < 3 ? stripped.padStart(3, '0') : stripped;
}

/**
 * Checks whether a URL points to a relay / intermediary host (e.g. telegra.ph, shorteners)
 * that must NOT be treated as a direct strong WorkKey.
 */
export function isRelayUrl(rawUrl: string): boolean {
  const parsed = tryParseUrl(rawUrl);
  if (!parsed) {
    return false;
  }
  return hostMatchesSuffix(parsed.hostname, RELAY_HOST_SUFFIXES);
}

/**
 * Extracts a cross-site E-Hentai / ExHentai gallery WorkKey while stripping any access token.
 * Compatible with e-hentai.org, g.e-hentai.org, and exhentai.org.
 */
export function extractEhentaiGalleryKey(url: string): WorkKey | null {
  if (typeof url !== 'string') {
    return null;
  }
  const parsed = tryParseUrl(url);
  if (!parsed) {
    return null;
  }
  const host = normalizeHostname(parsed.hostname);
  if (!EHENTAI_HOSTS.has(host)) {
    return null;
  }

  // Standard gallery URL: /g/<gid>/<token>/ (or /g/<gid>/)
  const galleryMatch = /^\/g\/(\d{1,12})(?:\/[0-9a-z]{6,20})?\/?$/i.exec(
    parsed.pathname,
  );
  if (galleryMatch?.[1]) {
    const gid = normalizePositiveDigits(galleryMatch[1]);
    if (gid) {
      return { namespace: 'ehentai.gallery', value: gid };
    }
  }

  // Single-page reader URL: /s/<pagehash>/<gid>-<page>
  const pageMatch = /^\/s\/[0-9a-f]{6,16}\/(\d{1,12})-\d+\/?$/i.exec(
    parsed.pathname,
  );
  if (pageMatch?.[1]) {
    const gid = normalizePositiveDigits(pageMatch[1]);
    if (gid) {
      return { namespace: 'ehentai.gallery', value: gid };
    }
  }

  return null;
}

function extractJmAlbumKeyFromUrl(url: string): WorkKey | null {
  const parsed = tryParseUrl(url);
  if (!parsed) {
    return null;
  }
  if (!hostMatchesSuffix(parsed.hostname, JM_HOST_SUFFIXES)) {
    return null;
  }
  const match = /^\/album\/(\d{3,10})(?:\/|$)/i.exec(parsed.pathname);
  if (!match?.[1]) {
    return null;
  }
  const digits = normalizePositiveDigits(match[1]);
  if (!digits) {
    return null;
  }
  return { namespace: 'jm.album', value: digits };
}

/**
 * Extracts a normalized 18comic / JM album WorkKey from a JM album URL,
 * an explicit JM-prefixed code (JM512345), or a direct album ID string.
 */
export function extractJmAlbumKey(urlOrId: string): WorkKey | null {
  if (typeof urlOrId !== 'string') {
    return null;
  }
  const trimmed = urlOrId.trim();
  if (trimmed.length === 0) {
    return null;
  }

  if (trimmed.includes('://') || trimmed.includes('/')) {
    return extractJmAlbumKeyFromUrl(trimmed);
  }

  const namespaced = /^jm\.album:0*([1-9]\d{2,9})$/i.exec(trimmed);
  if (namespaced?.[1]) {
    return { namespace: 'jm.album', value: namespaced[1] };
  }

  const prefixed = /^jm[-:\s#]?0*([1-9]\d{2,9})$/i.exec(trimmed);
  if (prefixed?.[1]) {
    return { namespace: 'jm.album', value: prefixed[1] };
  }

  const pureDigits = /^0*([1-9]\d{2,9})$/.exec(trimmed);
  if (pureDigits?.[1]) {
    return { namespace: 'jm.album', value: pureDigits[1] };
  }

  return null;
}

function normalizeStudioCode(
  studio: '1pondo' | '10musume' | 'pacopacomama' | 'caribbeancom',
  mmddyy: string,
  suffix: string,
): WorkKey | null {
  if (!isValidMmDdYy(mmddyy)) {
    return null;
  }
  switch (studio) {
    case '1pondo':
      if (!/^\d{3}$/.test(suffix)) return null;
      return { namespace: 'av.code', value: `1PONDO-${mmddyy}_${suffix}` };
    case '10musume':
      if (!/^\d{2,3}$/.test(suffix)) return null;
      return { namespace: 'av.code', value: `10MUSUME-${mmddyy}_${suffix}` };
    case 'pacopacomama':
      if (!/^\d{3}$/.test(suffix)) return null;
      return { namespace: 'av.code', value: `PACO-${mmddyy}_${suffix}` };
    case 'caribbeancom':
      if (!/^\d{3}$/.test(suffix)) return null;
      return { namespace: 'av.code', value: `CARIB-${mmddyy}-${suffix}` };
  }
}

function normalizeAvKeyFromUrl(parsed: URL, hint?: AvKeyHint): WorkKey | null {
  const host = normalizeHostname(parsed.hostname);
  if (isRelayUrl(parsed.toString())) {
    return null;
  }

  // FC2 PPV article URL
  if (
    host === 'adult.contents.fc2.com' ||
    host === 'contents.fc2.com'
  ) {
    const fc2Match = /^\/article\/(\d{5,8})(?:\/|$)/i.exec(parsed.pathname);
    if (fc2Match?.[1]) {
      const digits = normalizePositiveDigits(fc2Match[1]);
      return digits ? { namespace: 'fc2.ppv', value: digits } : null;
    }
    return null;
  }

  // Studio original URLs
  if (host === '1pondo.tv' || host.endsWith('.1pondo.tv')) {
    const m = /\/movies\/(\d{6})[_-](\d{3})(?:\/|$)/i.exec(parsed.pathname);
    return m ? normalizeStudioCode('1pondo', m[1]!, m[2]!) : null;
  }
  if (host === '10musume.com' || host.endsWith('.10musume.com')) {
    const m = /\/movies\/(\d{6})[_-](\d{2,3})(?:\/|$)/i.exec(parsed.pathname);
    return m ? normalizeStudioCode('10musume', m[1]!, m[2]!) : null;
  }
  if (host === 'pacopacomama.com' || host.endsWith('.pacopacomama.com')) {
    const m = /\/movies\/(\d{6})[_-](\d{3})(?:\/|$)/i.exec(parsed.pathname);
    return m ? normalizeStudioCode('pacopacomama', m[1]!, m[2]!) : null;
  }
  if (host === 'caribbeancom.com' || host.endsWith('.caribbeancom.com')) {
    const m = /\/moviepages\/(\d{6})[-_](\d{3})(?:\/|$)/i.exec(parsed.pathname);
    return m ? normalizeStudioCode('caribbeancom', m[1]!, m[2]!) : null;
  }

  // FANZA / DMM URLs with cid=...
  if (
    host === 'dmm.co.jp' ||
    host.endsWith('.dmm.co.jp') ||
    host === 'fanza.com' ||
    host.endsWith('.fanza.com')
  ) {
    const cidFromQuery = parsed.searchParams.get('cid');
    if (cidFromQuery) {
      return normalizeAvKey(cidFromQuery, 'fanza');
    }
    const cidFromPath = /\/cid=([a-z0-9_]+)(?:\/|$)/i.exec(parsed.pathname);
    if (cidFromPath?.[1]) {
      return normalizeAvKey(cidFromPath[1], 'fanza');
    }
    return null;
  }

  // MGStage product detail URL
  if (host === 'mgstage.com' || host.endsWith('.mgstage.com')) {
    const m = /\/product\/product_detail\/([a-z0-9-]+)(?:\/|$)/i.exec(
      parsed.pathname,
    );
    return m?.[1] ? normalizeAvKey(m[1], 'mgstage') : null;
  }

  // JavBus detail URL (e.g. https://www.javbus.com/SSIS-001 or /en/SSIS-001)
  if (host === 'javbus.com' || host.endsWith('.javbus.com')) {
    const m = /^\/(?:(?:en|ja|ko)\/)?([A-Za-z0-9]+-[0-9]{2,5})\/?$/i.exec(
      parsed.pathname,
    );
    return m?.[1] ? normalizeAvKey(m[1], 'javbus') : null;
  }

  // JavMenu detail URL (e.g. https://javmenu.com/SSIS-001 or /zh/SSIS-001)
  if (host === 'javmenu.com' || host.endsWith('.javmenu.com')) {
    const m = /^\/(?:(?:zh|en|ja)\/)?([A-Za-z0-9]+-[0-9]{2,5})\/?$/i.exec(
      parsed.pathname,
    );
    return m?.[1] ? normalizeAvKey(m[1], 'javmenu') : null;
  }

  // NOTE: JavDB detail URLs (/v/<hash>) are opaque site IDs, NOT AV codes -> return null!
  void hint;
  return null;
}

/**
 * Conservatively normalizes AV identifiers across standard codes, FANZA CIDs,
 * FC2 PPV IDs, and studio original IDs (1pondo, 10musume, pacopacomama, caribbeancom).
 * Returns null for ambiguous text, plain titles, or technical non-AV strings.
 */
export function normalizeAvKey(raw: string, hint?: AvKeyHint): WorkKey | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 512) {
    return null;
  }

  // URL inputs
  if (trimmed.includes('://') || /^[a-z0-9.-]+\.[a-z]{2,}\//i.test(trimmed)) {
    const parsed = tryParseUrl(trimmed);
    return parsed ? normalizeAvKeyFromUrl(parsed, hint) : null;
  }

  // Already-namespaced forms
  if (/^fc2\.ppv:/i.test(trimmed)) {
    const digits = normalizePositiveDigits(trimmed.slice('fc2.ppv:'.length));
    return digits && digits.length >= 5 && digits.length <= 8
      ? { namespace: 'fc2.ppv', value: digits }
      : null;
  }
  if (/^av\.code:/i.test(trimmed)) {
    return normalizeAvKey(trimmed.slice('av.code:'.length), hint);
  }

  // Reject anything containing whitespace unless it's an explicit FC2 or studio prefixed form
  // 1. FC2 PPV forms
  const fc2Match =
    /^fc2(?:[-_\s]?ppv)?[-_\s]?0*([1-9]\d{4,7})$/i.exec(trimmed);
  if (fc2Match?.[1]) {
    return { namespace: 'fc2.ppv', value: fc2Match[1] };
  }
  if (hint === 'fc2') {
    const digits = normalizePositiveDigits(trimmed);
    if (digits && digits.length >= 5 && digits.length <= 8) {
      return { namespace: 'fc2.ppv', value: digits };
    }
    return null;
  }

  // 2. Explicit studio-prefixed forms
  const studio1pondo =
    /^(?:1pondo|1pon)[-_\s:]+(\d{6})[_-](\d{3})$/i.exec(trimmed);
  if (studio1pondo) {
    return normalizeStudioCode('1pondo', studio1pondo[1]!, studio1pondo[2]!);
  }
  const studio10musume =
    /^(?:10musume|10mu)[-_\s:]+(\d{6})[_-](\d{2,3})$/i.exec(trimmed);
  if (studio10musume) {
    return normalizeStudioCode('10musume', studio10musume[1]!, studio10musume[2]!);
  }
  const studioPaco =
    /^(?:pacopacomama|pacopaco|paco)[-_\s:]+(\d{6})[_-](\d{3})$/i.exec(trimmed);
  if (studioPaco) {
    return normalizeStudioCode('pacopacomama', studioPaco[1]!, studioPaco[2]!);
  }
  const studioCarib =
    /^(?:caribbeancom|caribbean|carib)[-_\s:]+(\d{6})[-_](\d{3})$/i.exec(trimmed);
  if (studioCarib) {
    return normalizeStudioCode('caribbeancom', studioCarib[1]!, studioCarib[2]!);
  }

  // 3. Bare studio IDs ONLY when caller explicitly supplies the studio hint!
  if (
    hint === '1pondo' ||
    hint === '10musume' ||
    hint === 'pacopacomama' ||
    hint === 'caribbeancom'
  ) {
    const bareStudio = /^(\d{6})[_-](\d{2,3})$/.exec(trimmed);
    if (bareStudio) {
      return normalizeStudioCode(hint, bareStudio[1]!, bareStudio[2]!);
    }
    return null;
  }

  // From here on, reject strings with whitespace or non-ASCII/punctuation noise (never coerce titles)
  if (/\s/.test(trimmed)) {
    return null;
  }

  // 4. Standard hyphenated AV codes: PREFIX-NUM (e.g. SSIS-001, 300MIUM-1024, T28-555, HEYZO-3210)
  const standardHyphen =
    /^((?:\d{3}[A-Za-z]{2,6})|T28|S2MBD|S2M|[A-Za-z]{2,6})-(\d{3,5})$/i.exec(
      trimmed,
    );
  if (standardHyphen?.[1] && standardHyphen[2]) {
    const prefix = standardHyphen[1].toUpperCase();
    if (AV_PREFIX_DENYLIST.has(prefix)) {
      return null;
    }
    const num = normalizeAvNumber(standardHyphen[2]);
    if (!num) {
      return null;
    }
    return { namespace: 'av.code', value: `${prefix}-${num}` };
  }

  // 5. MGStage / Amateur numeric+letters without hyphen (e.g. 300mium01024, 300mium1024)
  const mgsCompact = /^(\d{3}[A-Za-z]{2,6})(\d{3,5})$/i.exec(trimmed);
  if (mgsCompact?.[1] && mgsCompact[2]) {
    const prefix = mgsCompact[1].toUpperCase();
    if (MGSTAGE_NUMERIC_PREFIXES.has(prefix) || hint === 'mgstage') {
      const num = normalizeAvNumber(mgsCompact[2]);
      if (num) {
        return { namespace: 'av.code', value: `${prefix}-${num}` };
      }
    }
  }

  // 6. FANZA / DMM CID forms (e.g. ssis00001, 1ssis00001, 118abp00987, h_086cawd00123)
  const fanzaPattern =
    hint === 'fanza' || hint === 'dmm'
      ? /^(?:[a-z]_\d{3,4}|\d{1,3})?([a-z]{2,6})(\d{5})(?:so|re|e)?$/i
      : /^(?:[a-z]_\d{3,4}|\d{1,3})?([a-z]{2,6})(\d{5})$/i;
  const fanzaMatch = fanzaPattern.exec(trimmed);
  if (fanzaMatch?.[1] && fanzaMatch[2]) {
    const prefix = fanzaMatch[1].toUpperCase();
    if (AV_PREFIX_DENYLIST.has(prefix)) {
      return null;
    }
    // Check if stripping leading digits would accidentally corrupt a known MGStage prefix
    const fullLeading = /^(\d{3}[a-z]{2,6})/i.exec(trimmed)?.[1]?.toUpperCase();
    if (fullLeading && MGSTAGE_NUMERIC_PREFIXES.has(fullLeading)) {
      const num = normalizeAvNumber(fanzaMatch[2]);
      return num ? { namespace: 'av.code', value: `${fullLeading}-${num}` } : null;
    }
    const num = normalizeAvNumber(fanzaMatch[2]);
    if (!num) {
      return null;
    }
    return { namespace: 'av.code', value: `${prefix}-${num}` };
  }

  // Also support FANZA T28 CID (e.g. 55t2800555 or t2800555)
  const fanzaT28 = /^(?:55|1)?(t28)(\d{5})$/i.exec(trimmed);
  if (fanzaT28?.[2]) {
    const num = normalizeAvNumber(fanzaT28[2]);
    if (num) {
      return { namespace: 'av.code', value: `T28-${num}` };
    }
  }

  // 7. Compact unhyphenated standard AV code (e.g. SSIS001) ONLY when caller provides an AV hint
  if (hint && AV_HINT_ALLOWS_COMPACT.has(hint)) {
    const compact = /^([A-Za-z]{2,6})(\d{3,4})$/i.exec(trimmed);
    if (compact?.[1] && compact[2]) {
      const prefix = compact[1].toUpperCase();
      if (!AV_PREFIX_DENYLIST.has(prefix)) {
        const num = normalizeAvNumber(compact[2]);
        if (num) {
          return { namespace: 'av.code', value: `${prefix}-${num}` };
        }
      }
    }
  }

  return null;
}

// -----------------------------------------------------------------------------
// General Manga (SFW Serialized & Tankobon) Cross-Site WorkKeys
// -----------------------------------------------------------------------------

export const MANGA_SERIES_KEY_NAMESPACES = [
  'manga.mangadex',
  'manga.mu',
  'manga.anilist',
  'manga.mal',
  'manga.bangumi',
] as const;
export type MangaSeriesKeyNamespace =
  (typeof MANGA_SERIES_KEY_NAMESPACES)[number];

const MANGA_SERIES_NAMESPACE_SET = new Set<string>(MANGA_SERIES_KEY_NAMESPACES);

export type MangaUpdatesIdEncoding = 'auto' | 'numeric' | 'base36' | 'legacy';

export interface NormalizeMangaUpdatesOptions {
  encoding?: MangaUpdatesIdEncoding;
}

export const GIGAVIEWER_HOST_TO_SITE: Readonly<Record<string, string>> = {
  'shonenjumpplus.com': 'shonenjumpplus',
  'tonarinoyj.jp': 'tonarinoyj',
  'comic-days.com': 'comic-days',
  'sunday-webry.com': 'sunday-webry',
  'kuragebunch.com': 'kuragebunch',
  'comic-action.com': 'comic-action',
  'comic-zenon.com': 'comic-zenon',
  'magcomi.com': 'magcomi',
  'comic-gardo.com': 'comic-gardo',
  'feelweb.jp': 'feelweb',
  'comic-trail.com': 'comic-trail',
  'heros-web.com': 'heros-web',
  'viewer.heros-web.com': 'heros-web',
  'ourfeel.jp': 'ourfeel',
  'pocket.shonenmagazine.com': 'magapoke',
};

const MANGADEX_HOSTS = new Set(['mangadex.org', 'www.mangadex.org']);
const MANGAUPDATES_HOSTS = new Set([
  'mangaupdates.com',
  'www.mangaupdates.com',
]);
const ANILIST_HOSTS = new Set(['anilist.co', 'www.anilist.co']);
const MAL_HOSTS = new Set(['myanimelist.net', 'www.myanimelist.net']);
const BANGUMI_HOSTS = new Set([
  'bgm.tv',
  'www.bgm.tv',
  'bangumi.tv',
  'www.bangumi.tv',
  'chii.in',
  'www.chii.in',
]);

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function normalizeUuid(raw: string): string | null {
  const trimmed = raw.trim();
  return UUID_RE.test(trimmed) ? trimmed.toLowerCase() : null;
}

function normalizeBoundedPositiveDigits(
  raw: string,
  maxDigits: number,
): string | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return null;
  }
  const stripped = normalizePositiveDigits(trimmed);
  if (!stripped || stripped.length > maxDigits) {
    return null;
  }
  return stripped;
}

function looksLikeUrlInput(trimmed: string): boolean {
  return (
    trimmed.includes('://') ||
    /^[a-z0-9.-]+\.[a-z]{2,}\//i.test(trimmed)
  );
}

/**
 * Normalizes a MangaDex manga (series) WorkKey (`manga.mangadex:<lowercase-uuid>`)
 * from a UUID, namespaced key, or MangaDex `/title/<uuid>` URL.
 * Strictly rejects `/chapter/<uuid>` URLs and non-UUID inputs.
 */
export function normalizeMangaDexMangaKey(raw: string): WorkKey | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 512) return null;

  if (looksLikeUrlInput(trimmed)) {
    if (isRelayUrl(trimmed)) return null;
    const parsed = tryParseUrl(trimmed);
    if (!parsed) return null;
    const host = normalizeHostname(parsed.hostname);
    if (!MANGADEX_HOSTS.has(host)) return null;
    const m = /^\/title\/([0-9a-f-]{36})(?:\/|$)/i.exec(parsed.pathname);
    const uuid = m?.[1] ? normalizeUuid(m[1]) : null;
    return uuid ? { namespace: 'manga.mangadex', value: uuid } : null;
  }

  if (/^manga\.mangadex:/i.test(trimmed)) {
    const uuid = normalizeUuid(trimmed.slice('manga.mangadex:'.length));
    return uuid ? { namespace: 'manga.mangadex', value: uuid } : null;
  }

  const uuid = normalizeUuid(trimmed);
  return uuid ? { namespace: 'manga.mangadex', value: uuid } : null;
}

/**
 * Normalizes a MangaDex chapter WorkKey (`mangadex.chapter:<lowercase-uuid>`)
 * from a UUID, namespaced key, or MangaDex `/chapter/<uuid>` URL.
 * Strictly rejects `/title/<uuid>` URLs and non-UUID inputs.
 */
export function normalizeMangaDexChapterKey(raw: string): WorkKey | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 512) return null;

  if (looksLikeUrlInput(trimmed)) {
    if (isRelayUrl(trimmed)) return null;
    const parsed = tryParseUrl(trimmed);
    if (!parsed) return null;
    const host = normalizeHostname(parsed.hostname);
    if (!MANGADEX_HOSTS.has(host)) return null;
    const m = /^\/chapter\/([0-9a-f-]{36})(?:\/|$)/i.exec(parsed.pathname);
    const uuid = m?.[1] ? normalizeUuid(m[1]) : null;
    return uuid ? { namespace: 'mangadex.chapter', value: uuid } : null;
  }

  if (/^mangadex\.chapter:/i.test(trimmed)) {
    const uuid = normalizeUuid(trimmed.slice('mangadex.chapter:'.length));
    return uuid ? { namespace: 'mangadex.chapter', value: uuid } : null;
  }

  const uuid = normalizeUuid(trimmed);
  return uuid ? { namespace: 'mangadex.chapter', value: uuid } : null;
}

/**
 * Decodes a modern MangaUpdates Base36 series slug (5–12 ASCII alphanumeric chars)
 * into its exact positive base-10 integer string using BigInt to avoid precision loss.
 */
export function decodeMangaUpdatesBase36(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  if (!/^[0-9a-z]{5,12}$/.test(trimmed)) {
    return null;
  }
  let acc = 0n;
  for (const ch of trimmed) {
    const code = ch.charCodeAt(0);
    let digit: bigint;
    if (code >= 48 && code <= 57) {
      digit = BigInt(code - 48);
    } else if (code >= 97 && code <= 122) {
      digit = BigInt(code - 87);
    } else {
      return null;
    }
    acc = acc * 36n + digit;
  }
  if (acc <= 0n) {
    return null;
  }
  return acc.toString(10);
}

/**
 * Conservatively normalizes a MangaUpdates series identifier into `manga.mu:<numeric_id>`
 * (or `manga.mu:legacy:<digits>` for legacy sequential pre-v1 IDs).
 *
 * - Modern `/series/<base36>` URLs and alphanumeric MangaDex `links.mu` slugs are
 *   decoded from Base36 to the exact MangaUpdates v1 API integer ID.
 * - Legacy `/series.html?id=<digits>` URLs and 1–6 digit sequential IDs are kept
 *   under `legacy:<digits>` so they never collide with v1 IDs or get mis-decoded.
 * - Bare 7-digit pure numbers in `'auto'` mode are genuinely ambiguous between
 *   legacy sequential IDs and 7-char all-digit Base36 slugs, and return `null`
 *   unless an explicit `encoding` is provided.
 */
export function normalizeMangaUpdatesKey(
  raw: string,
  opts?: NormalizeMangaUpdatesOptions,
): WorkKey | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 512) return null;

  const encoding: MangaUpdatesIdEncoding = opts?.encoding ?? 'auto';

  if (looksLikeUrlInput(trimmed)) {
    if (isRelayUrl(trimmed)) return null;
    const parsed = tryParseUrl(trimmed);
    if (!parsed) return null;
    const host = normalizeHostname(parsed.hostname);
    if (!MANGAUPDATES_HOSTS.has(host)) return null;

    if (/^\/series\.html\/?$/i.test(parsed.pathname)) {
      const legacyParam = parsed.searchParams.get('id')?.trim() ?? '';
      if (!/^\d+$/.test(legacyParam)) return null;
      const digits = normalizePositiveDigits(legacyParam);
      if (!digits) return null;
      if (legacyParam.length <= 6) {
        return { namespace: 'manga.mu', value: `legacy:${digits}` };
      }
      if (legacyParam.length >= 8 && legacyParam.length <= 19) {
        return { namespace: 'manga.mu', value: digits };
      }
      return null;
    }

    const modernMatch = /^\/series\/([0-9a-z]{5,12})(?:\/|$)/i.exec(
      parsed.pathname,
    );
    if (modernMatch?.[1]) {
      const decoded = decodeMangaUpdatesBase36(modernMatch[1]);
      return decoded ? { namespace: 'manga.mu', value: decoded } : null;
    }
    return null;
  }

  const namespacedLegacy = /^manga\.mu:legacy:0*([1-9]\d{0,5})$/i.exec(trimmed);
  if (namespacedLegacy?.[1]) {
    return { namespace: 'manga.mu', value: `legacy:${namespacedLegacy[1]}` };
  }

  const namespacedNumeric = /^manga\.mu:0*([1-9]\d{0,18})$/i.exec(trimmed);
  if (namespacedNumeric?.[1]) {
    return { namespace: 'manga.mu', value: namespacedNumeric[1] };
  }

  if (encoding === 'base36') {
    const decoded = decodeMangaUpdatesBase36(trimmed);
    return decoded ? { namespace: 'manga.mu', value: decoded } : null;
  }

  if (encoding === 'numeric') {
    const digits = normalizeBoundedPositiveDigits(trimmed, 19);
    return digits ? { namespace: 'manga.mu', value: digits } : null;
  }

  if (encoding === 'legacy') {
    if (!/^\d{1,6}$/.test(trimmed)) return null;
    const digits = normalizePositiveDigits(trimmed);
    return digits ? { namespace: 'manga.mu', value: `legacy:${digits}` } : null;
  }

  // encoding === 'auto'
  if (/^\d+$/.test(trimmed)) {
    const digits = normalizePositiveDigits(trimmed);
    if (!digits) return null;
    // Bare 7-digit pure numbers are ambiguous between legacy sequential IDs and
    // 7-character all-digit Base36 slugs; refuse to guess conservatively.
    if (trimmed.length === 7) {
      return null;
    }
    if (trimmed.length <= 6) {
      return { namespace: 'manga.mu', value: `legacy:${digits}` };
    }
    if (trimmed.length <= 19) {
      return { namespace: 'manga.mu', value: digits };
    }
    return null;
  }

  if (/[a-z]/i.test(trimmed) && /^[0-9a-z]{5,12}$/i.test(trimmed)) {
    const decoded = decodeMangaUpdatesBase36(trimmed);
    return decoded ? { namespace: 'manga.mu', value: decoded } : null;
  }

  return null;
}

/**
 * Normalizes an AniList manga WorkKey (`manga.anilist:<digits>`).
 * Strictly rejects `/anime/` and other non-manga AniList paths.
 */
export function normalizeAniListMangaKey(raw: string): WorkKey | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 512) return null;

  if (looksLikeUrlInput(trimmed)) {
    if (isRelayUrl(trimmed)) return null;
    const parsed = tryParseUrl(trimmed);
    if (!parsed) return null;
    const host = normalizeHostname(parsed.hostname);
    if (!ANILIST_HOSTS.has(host)) return null;
    const m = /^\/manga\/(\d{1,12})(?:\/|$)/i.exec(parsed.pathname);
    const digits = m?.[1] ? normalizeBoundedPositiveDigits(m[1], 12) : null;
    return digits ? { namespace: 'manga.anilist', value: digits } : null;
  }

  if (/^manga\.anilist:/i.test(trimmed)) {
    const digits = normalizeBoundedPositiveDigits(
      trimmed.slice('manga.anilist:'.length),
      12,
    );
    return digits ? { namespace: 'manga.anilist', value: digits } : null;
  }

  const digits = normalizeBoundedPositiveDigits(trimmed, 12);
  return digits ? { namespace: 'manga.anilist', value: digits } : null;
}

/**
 * Normalizes a MyAnimeList manga WorkKey (`manga.mal:<digits>`).
 * Strictly rejects `/anime/` and other non-manga MAL paths.
 */
export function normalizeMalMangaKey(raw: string): WorkKey | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 512) return null;

  if (looksLikeUrlInput(trimmed)) {
    if (isRelayUrl(trimmed)) return null;
    const parsed = tryParseUrl(trimmed);
    if (!parsed) return null;
    const host = normalizeHostname(parsed.hostname);
    if (!MAL_HOSTS.has(host)) return null;
    const m = /^\/manga\/(\d{1,12})(?:\/|$)/i.exec(parsed.pathname);
    const digits = m?.[1] ? normalizeBoundedPositiveDigits(m[1], 12) : null;
    return digits ? { namespace: 'manga.mal', value: digits } : null;
  }

  if (/^manga\.mal:/i.test(trimmed)) {
    const digits = normalizeBoundedPositiveDigits(
      trimmed.slice('manga.mal:'.length),
      12,
    );
    return digits ? { namespace: 'manga.mal', value: digits } : null;
  }

  const digits = normalizeBoundedPositiveDigits(trimmed, 12);
  return digits ? { namespace: 'manga.mal', value: digits } : null;
}

/**
 * Normalizes a Bangumi subject WorkKey (`manga.bangumi:<digits>`).
 * Supports `bgm.tv`, `bangumi.tv`, and `chii.in` `/subject/<digits>` URLs.
 */
export function normalizeBangumiSubjectKey(raw: string): WorkKey | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 512) return null;

  if (looksLikeUrlInput(trimmed)) {
    if (isRelayUrl(trimmed)) return null;
    const parsed = tryParseUrl(trimmed);
    if (!parsed) return null;
    const host = normalizeHostname(parsed.hostname);
    if (!BANGUMI_HOSTS.has(host)) return null;
    const m = /^\/subject\/(\d{1,12})\/?$/i.exec(parsed.pathname);
    const digits = m?.[1] ? normalizeBoundedPositiveDigits(m[1], 12) : null;
    return digits ? { namespace: 'manga.bangumi', value: digits } : null;
  }

  if (/^manga\.bangumi:/i.test(trimmed)) {
    const digits = normalizeBoundedPositiveDigits(
      trimmed.slice('manga.bangumi:'.length),
      12,
    );
    return digits ? { namespace: 'manga.bangumi', value: digits } : null;
  }

  const digits = normalizeBoundedPositiveDigits(trimmed, 12);
  return digits ? { namespace: 'manga.bangumi', value: digits } : null;
}

function isValidIsbn13(digits13: string): boolean {
  if (!/^(?:978|979)\d{10}$/.test(digits13)) {
    return false;
  }
  let sum = 0;
  for (let i = 0; i < 13; i += 1) {
    const d = digits13.charCodeAt(i) - 48;
    sum += i % 2 === 0 ? d : d * 3;
  }
  return sum % 10 === 0;
}

function convertValidIsbn10To13(isbn10: string): string | null {
  if (!/^\d{9}[0-9X]$/.test(isbn10)) {
    return null;
  }
  let sum10 = 0;
  for (let i = 0; i < 10; i += 1) {
    const ch = isbn10[i]!;
    const val = ch === 'X' ? 10 : ch.charCodeAt(0) - 48;
    sum10 += val * (10 - i);
  }
  if (sum10 % 11 !== 0) {
    return null;
  }
  const core12 = `978${isbn10.slice(0, 9)}`;
  let sum13 = 0;
  for (let i = 0; i < 12; i += 1) {
    const d = core12.charCodeAt(i) - 48;
    sum13 += i % 2 === 0 ? d : d * 3;
  }
  const check = (10 - (sum13 % 10)) % 10;
  return `${core12}${check}`;
}

/**
 * Normalizes a valid ISBN-13 (978/979 prefix + valid EAN-13 check digit) or
 * valid ISBN-10 (mod-11 check digit, converted to 978 ISBN-13) into a bare
 * 13-digit numeric string. Rejects invalid checksums and non-ISBN numbers.
 */
export function normalizeIsbn13(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  let candidate = raw.trim();
  if (candidate.length === 0 || candidate.length > 64) return null;

  candidate = candidate.replace(/^book\.isbn\s*:/i, '').trim();
  candidate = candidate
    .replace(/^isbn(?:[-_\s]?(?:13|10)(?=\s*[:：\s]))?\s*[:：]?\s*/i, '')
    .trim();

  const compact = candidate.replace(/[\s\-‐–—]+/g, '').toUpperCase();
  if (compact.length === 13) {
    return isValidIsbn13(compact) ? compact : null;
  }
  if (compact.length === 10) {
    return convertValidIsbn10To13(compact);
  }
  return null;
}

/**
 * Normalizes a valid ISBN-10 or ISBN-13 into `book.isbn:<13digits>`.
 */
export function normalizeIsbn13Key(raw: string): WorkKey | null {
  const isbn13 = normalizeIsbn13(raw);
  return isbn13 ? { namespace: 'book.isbn', value: isbn13 } : null;
}

/**
 * Conservatively normalizes a single non-negative chapter or volume number
 * (e.g. `0`, `001` -> `'1'`, `125.0` -> `'125'`, `125.50` -> `'125.5'`).
 * Returns `null` for ranges (`125-126`), suffixes (`125a`, `番外`), negatives,
 * or non-numeric strings to avoid false cross-site merges.
 */
export function normalizeReleaseNumber(raw: string | number): string | null {
  let str: string;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0) return null;
    str = String(raw);
  } else if (typeof raw === 'string') {
    str = raw.trim();
  } else {
    return null;
  }

  const m = /^(\d{1,6})(?:\.(\d{1,3}))?$/.exec(str);
  if (!m?.[1]) {
    return null;
  }
  const intNorm = m[1].replace(/^0+/, '') || '0';
  const fracRaw = m[2];
  if (!fracRaw) {
    return intNorm;
  }
  const fracNorm = fracRaw.replace(/0+$/, '');
  return fracNorm.length > 0 ? `${intNorm}.${fracNorm}` : intNorm;
}

function isValidMangaSeriesAnchor(anchor: WorkKey | null | undefined): boolean {
  if (!anchor || typeof anchor !== 'object') return false;
  if (!MANGA_SERIES_NAMESPACE_SET.has(anchor.namespace)) return false;
  if (typeof anchor.value !== 'string') return false;
  const value = anchor.value.trim();
  return (
    value.length > 0 &&
    value.length <= 128 &&
    value === anchor.value &&
    !/[\s#=]/.test(value)
  );
}

/**
 * Builds a release-level chapter WorkKey (`manga.chapter:<anchor_ns>=<anchor_id>#ch:<norm_ch>`).
 * Returns `null` unless `seriesAnchor` uses a recognized manga series namespace
 * and `chapter` normalizes to a single unambiguous non-negative number.
 */
export function buildMangaChapterKey(
  seriesAnchor: WorkKey,
  chapter: string | number,
): WorkKey | null {
  if (!isValidMangaSeriesAnchor(seriesAnchor)) return null;
  const norm = normalizeReleaseNumber(chapter);
  if (norm === null) return null;
  return {
    namespace: 'manga.chapter',
    value: `${seriesAnchor.namespace}=${seriesAnchor.value}#ch:${norm}`,
  };
}

/**
 * Builds a release-level volume WorkKey (`manga.volume:<anchor_ns>=<anchor_id>#vol:<norm_vol>`).
 * Returns `null` unless `seriesAnchor` uses a recognized manga series namespace
 * and `volume` normalizes to a single unambiguous non-negative number.
 */
export function buildMangaVolumeKey(
  seriesAnchor: WorkKey,
  volume: string | number,
): WorkKey | null {
  if (!isValidMangaSeriesAnchor(seriesAnchor)) return null;
  const norm = normalizeReleaseNumber(volume);
  if (norm === null) return null;
  return {
    namespace: 'manga.volume',
    value: `${seriesAnchor.namespace}=${seriesAnchor.value}#vol:${norm}`,
  };
}

function resolveGigaViewerSiteSlug(siteOrHost: string): string | null {
  if (typeof siteOrHost !== 'string') return null;
  const trimmed = siteOrHost.trim().toLowerCase();
  if (trimmed.length === 0 || trimmed.length > 128) return null;

  const withoutWww = trimmed.startsWith('www.') ? trimmed.slice(4) : trimmed;
  const mapped = GIGAVIEWER_HOST_TO_SITE[withoutWww];
  if (mapped) {
    return mapped;
  }

  // Allow explicit canonical site slug (no dots, slashes, or whitespace)
  if (/^[a-z0-9][a-z0-9-]{1,31}$/.test(trimmed)) {
    return trimmed;
  }
  return null;
}

/**
 * Normalizes a GigaViewer episode fallback WorkKey (`gigaviewer.episode:<site>:<episode_id>`).
 * Preserves long positive integer IDs (up to 25 digits) as exact strings without JS Number truncation.
 */
export function normalizeGigaViewerEpisodeKey(
  siteOrHost: string,
  episodeId: string,
): WorkKey | null {
  const site = resolveGigaViewerSiteSlug(siteOrHost);
  if (!site) return null;
  if (typeof episodeId !== 'string') return null;
  const trimmed = episodeId.trim();
  if (!/^\d{4,25}$/.test(trimmed)) return null;
  const digits = normalizePositiveDigits(trimmed);
  if (!digits || digits.length < 4 || digits.length > 25) return null;
  return {
    namespace: 'gigaviewer.episode',
    value: `${site}:${digits}`,
  };
}

/**
 * Extracts a GigaViewer episode WorkKey (`gigaviewer.episode:<site>:<episode_id>`)
 * from an allowlisted GigaViewer episode URL or already-namespaced key string.
 */
export function extractGigaViewerEpisodeKey(raw: string): WorkKey | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 512) return null;

  if (looksLikeUrlInput(trimmed)) {
    if (isRelayUrl(trimmed)) return null;
    const parsed = tryParseUrl(trimmed);
    if (!parsed) return null;
    const host = normalizeHostname(parsed.hostname);
    const lookupHost = host.startsWith('www.') ? host.slice(4) : host;
    const site = GIGAVIEWER_HOST_TO_SITE[lookupHost];
    if (!site) return null;
    const m = /^\/episode\/(\d{4,25})\/?$/i.exec(parsed.pathname);
    return m?.[1] ? normalizeGigaViewerEpisodeKey(site, m[1]) : null;
  }

  const namespaced =
    /^gigaviewer\.episode:([a-z0-9][a-z0-9-]{1,31}):(\d{4,25})$/i.exec(trimmed);
  if (namespaced?.[1] && namespaced[2]) {
    return normalizeGigaViewerEpisodeKey(namespaced[1], namespaced[2]);
  }

  return null;
}

/**
 * Extracts normalized cross-site manga series keys (`manga.mu`, `manga.anilist`,
 * `manga.mal`) from a MangaDex-style `attributes.links` object.
 * Invalid or ambiguous entries are conservatively skipped.
 */
export function extractMangaExternalKeys(
  links: Record<string, unknown> | null | undefined,
): WorkKey[] {
  if (!links || typeof links !== 'object' || Array.isArray(links)) {
    return [];
  }
  const results: WorkKey[] = [];
  const seen = new Set<string>();
  const push = (key: WorkKey | null): void => {
    if (!key) return;
    const id = `${key.namespace}:${key.value}`;
    if (!seen.has(id)) {
      seen.add(id);
      results.push(key);
    }
  };

  if (typeof links.mu === 'string') {
    push(normalizeMangaUpdatesKey(links.mu, { encoding: 'auto' }));
  }
  if (typeof links.al === 'string' || typeof links.al === 'number') {
    push(normalizeAniListMangaKey(String(links.al)));
  }
  if (typeof links.mal === 'string' || typeof links.mal === 'number') {
    push(normalizeMalMangaKey(String(links.mal)));
  }

  return results;
}

/**
 * Extracts a confirmed general manga WorkKey from a recognized manga URL
 * (MangaDex chapter/title, MangaUpdates, AniList manga, MyAnimeList manga,
 * Bangumi subject, or GigaViewer episode). Rejects relay URLs and non-manga paths.
 */
export function extractMangaKeyFromUrl(url: string): WorkKey | null {
  if (typeof url !== 'string') return null;
  const trimmed = url.trim();
  if (trimmed.length === 0 || !looksLikeUrlInput(trimmed)) return null;
  if (isRelayUrl(trimmed)) return null;

  return (
    normalizeMangaDexChapterKey(trimmed) ??
    normalizeMangaDexMangaKey(trimmed) ??
    normalizeMangaUpdatesKey(trimmed) ??
    normalizeAniListMangaKey(trimmed) ??
    normalizeMalMangaKey(trimmed) ??
    normalizeBangumiSubjectKey(trimmed) ??
    extractGigaViewerEpisodeKey(trimmed)
  );
}

const URL_IN_TEXT_RE = /https?:\/\/[^\s<>()[\]"'「」『』【】]+/gi;

function cleanExtractedUrl(raw: string): string {
  return raw.trim().replace(/[.,;:!?。，；：！？）】』」]+$/u, '');
}

function sanitizeDirectUrlForRaw(rawUrl: string, key: WorkKey): string {
  if (key.namespace === 'ehentai.gallery') {
    const parsed = tryParseUrl(rawUrl);
    const host = parsed ? normalizeHostname(parsed.hostname) : 'e-hentai.org';
    // Strip access token strictly
    return `https://${host}/g/${key.value}/`;
  }
  return rawUrl;
}

function extractTagsFromText(textWithoutUrls: string): string[] {
  const tags: string[] = [];
  const seen = new Set<string>();

  const pushTag = (rawTag: string): void => {
    const cleaned = rawTag
      .trim()
      .replace(/^#+/, '')
      .replace(/[.,;:!?。，；：！？]+$/u, '');
    if (cleaned.length === 0 || cleaned.length > 50) {
      return;
    }
    // Reject pure numeric #1 / #123 which are usually ranking numbers, not tags
    if (/^\d+$/.test(cleaned)) {
      return;
    }
    const dedupKey = cleaned.toLowerCase();
    if (!seen.has(dedupKey)) {
      seen.add(dedupKey);
      tags.push(cleaned);
    }
  };

  // 1. Hashtags: #汉化, #full_color, #artist:foo
  const hashtagRe =
    /(?:^|[\s,，、/|【\[\(（])#([\p{L}\p{N}_][\p{L}\p{N}_\-:]{0,48})/gu;
  for (const match of textWithoutUrls.matchAll(hashtagRe)) {
    if (match[1]) {
      pushTag(match[1]);
    }
  }

  // 2. Structured tag lines: 标签：xxx、yyy / Tags: a, b
  const tagLineRe = /^(?:标签|標籤|tags?)\s*[:：]\s*(.+)$/gim;
  for (const match of textWithoutUrls.matchAll(tagLineRe)) {
    const line = match[1]?.trim() ?? '';
    if (!line) continue;
    const parts = line.includes('#')
      ? line.split(/\s+/)
      : line.split(/[,，、/|]+/);
    for (const part of parts) {
      pushTag(part);
    }
  }

  return tags;
}

function extractRatingCluesFromText(textWithoutUrls: string): RatingClue[] {
  const clues: RatingClue[] = [];
  const seen = new Set<string>();

  const pushClue = (clue: RatingClue): void => {
    if (
      !Number.isFinite(clue.score) ||
      !Number.isFinite(clue.scale) ||
      clue.score < 0 ||
      clue.score > clue.scale
    ) {
      return;
    }
    const dedupKey = `${clue.score}/${clue.scale}/${clue.votes ?? ''}`;
    if (!seen.has(dedupKey)) {
      seen.add(dedupKey);
      clues.push(clue);
    }
  };

  let remainingText = textWithoutUrls;

  // 1. Star-prefixed ratings: ★4.85, ⭐ 4.7/5 (120)
  const starRe =
    /[★⭐]\s*(\d(?:\.\d{1,2})?)(?:\s*\/\s*(5|10))?(?:\s*[（(]\s*(\d+)\s*(?:人|评|評|votes?|ratings?)?\s*[）)])?/gi;
  remainingText = remainingText.replace(starRe, (full, s1: string, s2?: string, s3?: string) => {
    const score = Number(s1);
    const scale = s2 ? Number(s2) : score <= 5 ? 5 : 10;
    const votes = s3 ? Number(s3) : undefined;
    pushClue({
      raw: full.trim(),
      score,
      scale,
      ...(votes !== undefined ? { votes } : {}),
    });
    return ' ';
  });

  // 2. Labeled ratings: 评分：4.85/5 (128人), Rating: 9.2/10, 评分 4.7分
  const labeledRe =
    /(?:评分|評分|分数|得分|推荐度|rating|score)\s*[:：]?\s*(\d{1,3}(?:\.\d{1,2})?)(?:\s*\/\s*(5|10|100)|\s*分)?(?:\s*[（(]\s*(\d+)\s*(?:人|评|評|votes?|ratings?)?\s*[）)])?/gi;
  remainingText = remainingText.replace(labeledRe, (full, s1: string, s2?: string, s3?: string) => {
    const score = Number(s1);
    let scale = s2 ? Number(s2) : 5;
    if (!s2) {
      if (score > 10 && score <= 100) {
        scale = 100;
      } else if (score > 5 && score <= 10) {
        scale = 10;
      } else {
        scale = 5;
      }
    }
    const votes = s3 ? Number(s3) : undefined;
    pushClue({
      raw: full.trim(),
      score,
      scale,
      ...(votes !== undefined ? { votes } : {}),
    });
    return ' ';
  });

  // 3. Explicit decimal fraction out of 5 or 10: 4.85/5, 8.9/10 (decimal prevents date/page false positives)
  const decimalFracRe =
    /(?<![\d./])(\d\.\d{1,2})\s*\/\s*(5|10)(?!\d)/g;
  for (const match of remainingText.matchAll(decimalFracRe)) {
    const score = Number(match[1]);
    const scale = Number(match[2]);
    pushClue({
      raw: match[0].trim(),
      score,
      scale,
    });
  }

  return clues;
}

/**
 * Extracts confirmed strong identifiers (E-Hentai/ExHentai gallery ID, JM album ID,
 * AV codes, FC2 PPV), tags (#tag / structured tags), and rating clues from message text
 * and hidden/entity URLs.
 *
 * Relay/intermediary links (such as telegra.ph) are kept strictly separated in relayUrls
 * and NEVER treated as direct WorkKeys.
 */
export function extractMessageReferences(
  text: string,
  urls: readonly string[] = [],
): ExtractedMessageReferences {
  const safeText = typeof text === 'string' ? text : '';
  const directKeys: WorkKey[] = [];
  const directMatches: DirectKeyMatch[] = [];
  const relayUrls: string[] = [];
  const otherUrls: string[] = [];

  const seenKeys = new Set<string>();
  const seenRelay = new Set<string>();
  const seenOther = new Set<string>();
  const seenAllUrls = new Set<string>();

  const addDirectKey = (
    key: WorkKey,
    source: 'url' | 'text',
    raw: string,
  ): void => {
    const composite = `${key.namespace}:${key.value}`;
    if (!seenKeys.has(composite)) {
      seenKeys.add(composite);
      directKeys.push(key);
    }
    directMatches.push({ key, source, raw });
  };

  // Collect URLs from both explicit hidden/entity URLs and inline text URLs
  const candidateUrls: string[] = [];
  for (const u of urls) {
    if (typeof u === 'string') {
      const cleaned = cleanExtractedUrl(u);
      if (cleaned.length > 0 && !seenAllUrls.has(cleaned)) {
        seenAllUrls.add(cleaned);
        candidateUrls.push(cleaned);
      }
    }
  }
  for (const match of safeText.matchAll(URL_IN_TEXT_RE)) {
    const cleaned = cleanExtractedUrl(match[0]);
    if (cleaned.length > 0 && !seenAllUrls.has(cleaned)) {
      seenAllUrls.add(cleaned);
      candidateUrls.push(cleaned);
    }
  }

  for (const url of candidateUrls) {
    if (isRelayUrl(url)) {
      if (!seenRelay.has(url)) {
        seenRelay.add(url);
        relayUrls.push(url);
      }
      continue;
    }

    const ehKey = extractEhentaiGalleryKey(url);
    if (ehKey) {
      addDirectKey(ehKey, 'url', sanitizeDirectUrlForRaw(url, ehKey));
      continue;
    }

    const jmKey = extractJmAlbumKeyFromUrl(url);
    if (jmKey) {
      addDirectKey(jmKey, 'url', url);
      continue;
    }

    const avKey = normalizeAvKey(url);
    if (avKey) {
      addDirectKey(avKey, 'url', url);
      continue;
    }

    const mangaKey = extractMangaKeyFromUrl(url);
    if (mangaKey) {
      addDirectKey(mangaKey, 'url', url);
      continue;
    }

    if (!seenOther.has(url)) {
      seenOther.add(url);
      otherUrls.push(url);
    }
  }

  // Strip URLs before scanning free text so relay URL slugs (e.g. telegra.ph/SSIS-001)
  // and URL #fragments never leak into directKeys or #tags!
  const textWithoutUrls = safeText.replace(URL_IN_TEXT_RE, ' ');
  let textForAvScan = textWithoutUrls;

  // 1. Explicit JM codes in text (must have JM prefix — never match bare numbers)
  const jmTextRe = /(?<![A-Za-z0-9])JM[-:#\s]?0*([1-9]\d{3,8})(?![A-Za-z0-9])/gi;
  textForAvScan = textForAvScan.replace(jmTextRe, (full, digits: string) => {
    addDirectKey({ namespace: 'jm.album', value: digits }, 'text', full.trim());
    return ' ';
  });

  // 1b. Explicit ISBN tokens in text (must have ISBN prefix and pass strict checksum)
  const isbnTextRe =
    /(?<![A-Za-z0-9])ISBN(?:[-_\s]?(?:13|10)(?=\s*[:：\s]))?\s*[:：]?\s*(97[89](?:[\-‐–— ]?\d){10}|\d(?:[\-‐–— ]?\d){8}[\-‐–— ]?[0-9Xx])(?![A-Za-z0-9])/gi;
  textForAvScan = textForAvScan.replace(isbnTextRe, (full, candidate: string) => {
    const isbnKey = normalizeIsbn13Key(candidate);
    if (isbnKey) {
      addDirectKey(isbnKey, 'text', full.trim());
      return ' ';
    }
    return full;
  });

  // 2. Explicit FC2 PPV codes in text
  const fc2TextRe =
    /(?<![A-Za-z0-9])FC2(?:[-_\s]?PPV)?[-_\s]?0*([1-9]\d{4,7})(?![A-Za-z0-9])/gi;
  textForAvScan = textForAvScan.replace(fc2TextRe, (full, digits: string) => {
    addDirectKey({ namespace: 'fc2.ppv', value: digits }, 'text', full.trim());
    return ' ';
  });

  // 3. Explicit studio original codes in text
  const studioPatterns: Array<{
    studio: '1pondo' | '10musume' | 'pacopacomama' | 'caribbeancom';
    re: RegExp;
  }> = [
    {
      studio: '1pondo',
      re: /(?<![A-Za-z0-9])(?:1pondo|1pon)[-_\s:]+(\d{6})[_-](\d{3})(?!\d)/gi,
    },
    {
      studio: '10musume',
      re: /(?<![A-Za-z0-9])(?:10musume|10mu)[-_\s:]+(\d{6})[_-](\d{2,3})(?!\d)/gi,
    },
    {
      studio: 'pacopacomama',
      re: /(?<![A-Za-z0-9])(?:pacopacomama|pacopaco|paco)[-_\s:]+(\d{6})[_-](\d{3})(?!\d)/gi,
    },
    {
      studio: 'caribbeancom',
      re: /(?<![A-Za-z0-9])(?:caribbeancom|caribbean|carib)[-_\s:]+(\d{6})[-_](\d{3})(?!\d)/gi,
    },
  ];
  for (const { studio, re } of studioPatterns) {
    textForAvScan = textForAvScan.replace(re, (full, d1: string, d2: string) => {
      const key = normalizeStudioCode(studio, d1, d2);
      if (key) {
        addDirectKey(key, 'text', full.trim());
        return ' ';
      }
      return full;
    });
  }

  // 4. Explicit standard hyphenated AV codes in text
  const avTextRe =
    /(?<![A-Za-z0-9_-])((?:\d{3}[A-Za-z]{2,6}|T28|S2MBD|S2M|[A-Za-z]{2,6})-\d{3,5})(?![A-Za-z0-9_-])/gi;
  for (const match of textForAvScan.matchAll(avTextRe)) {
    const candidate = match[1];
    if (!candidate) continue;
    // Skip FC2-xxx already handled above
    if (/^fc2-/i.test(candidate)) continue;
    const key = normalizeAvKey(candidate, 'standard');
    if (key) {
      addDirectKey(key, 'text', candidate);
    }
  }

  const tags = extractTagsFromText(textWithoutUrls);
  const ratingClues = extractRatingCluesFromText(textWithoutUrls);

  return {
    directKeys,
    directMatches,
    relayUrls,
    otherUrls,
    tags,
    ratingClues,
    hasUnresolvedRelay: relayUrls.length > 0,
  };
}
