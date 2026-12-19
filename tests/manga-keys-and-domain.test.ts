import { describe, expect, it } from 'vitest';
import {
  SOURCE_CATEGORIES,
  SourceCategorySchema,
  SourceDescriptorSchema,
  type SourceView,
} from '../packages/shared/src/index.js';
import {
  GIGAVIEWER_HOST_TO_SITE,
  MANGA_SERIES_KEY_NAMESPACES,
  buildMangaChapterKey,
  buildMangaVolumeKey,
  decodeMangaUpdatesBase36,
  extractGigaViewerEpisodeKey,
  extractMangaExternalKeys,
  extractMangaKeyFromUrl,
  extractMessageReferences,
  normalizeAniListMangaKey,
  normalizeBangumiSubjectKey,
  normalizeGigaViewerEpisodeKey,
  normalizeIsbn13,
  normalizeIsbn13Key,
  normalizeMalMangaKey,
  normalizeMangaDexChapterKey,
  normalizeMangaDexMangaKey,
  normalizeMangaUpdatesKey,
  normalizeReleaseNumber,
} from '../packages/sources/src/shared/index.js';
import {
  formatSourceCategory,
  formatWorkKeyBadge,
  groupSourcesForSelect,
} from '../packages/web/src/utils/format.js';

describe('@shiome/shared general manga category & descriptor validation', () => {
  it('registers manga in SOURCE_CATEGORIES and validates SourceDescriptorSchema', () => {
    expect(SOURCE_CATEGORIES).toContain('manga');
    expect(SOURCE_CATEGORIES).toContain('comic');
    expect(SourceCategorySchema.parse('manga')).toBe('manga');
    expect(SourceCategorySchema.parse('comic')).toBe('comic');
    expect(SourceCategorySchema.safeParse('unknown_cat').success).toBe(false);

    const parsed = SourceDescriptorSchema.parse({
      id: 'mangadex',
      name: 'MangaDex',
      description: '一般向多语漫画公开只读发现来源',
      access: 'public',
      processModel: 'ordinary',
      category: 'manga',
      is_fictional: false,
      allowed_hosts: ['api.mangadex.org', 'mangadex.org'],
      queries: [],
    });
    expect(parsed.category).toBe('manga');
  });
});

describe('Web formatting distinguishes general manga from 18x comic galleries', () => {
  it('formats manga and comic categories distinctly and groups them separately', () => {
    expect(
      formatSourceCategory({ category: 'manga', is_fictional: false }),
    ).toEqual({
      label: '普通漫画',
      tone: 'jade',
    });

    expect(
      formatSourceCategory({ category: 'comic', is_fictional: false }),
    ).toEqual({
      label: '漫画画廊（18x）',
      tone: 'coral',
    });

    const makeSourceView = (
      id: string,
      name: string,
      category: 'channel' | 'manga' | 'comic' | 'av',
    ): SourceView => ({
      descriptor: {
        id,
        name,
        description: name,
        access: 'public',
        processModel: 'ordinary',
        category,
        is_fictional: false,
        queries: [],
      },
      paused: false,
      not_before: null,
      accounts: [],
      subscription_count: 0,
      query_count: 0,
      active_query_count: 0,
      process_state: 'stopped',
    });

    const groups = groupSourcesForSelect([
      makeSourceView('ehentai', 'E-Hentai', 'comic'),
      makeSourceView('mangadex', 'MangaDex', 'manga'),
      makeSourceView('telegram', 'Telegram', 'channel'),
    ]);

    expect(groups.map((g) => [g.key, g.label])).toEqual([
      ['channel', '真实来源 · 即时频道'],
      ['manga', '真实来源 · 普通漫画'],
      ['comic', '真实来源 · 漫画画廊（18x）'],
    ]);
  });

  it('formats badges for all 10 general manga WorkKey namespaces', () => {
    const cases = [
      ['manga.mangadex', 'b0b721ff-c388-4486-aa0f-c2b0bb321512', 'MangaDex 作品'],
      ['mangadex.chapter', '11111111-2222-3333-4444-555555555555', 'MangaDex 话'],
      ['manga.mu', '64897697818', 'MangaUpdates'],
      ['manga.anilist', '118586', 'AniList'],
      ['manga.mal', '126287', 'MyAnimeList'],
      ['manga.bangumi', '308961', 'Bangumi 条目'],
      ['book.isbn', '9784088820002', 'ISBN'],
      [
        'manga.chapter',
        'manga.mangadex=b0b721ff-c388-4486-aa0f-c2b0bb321512#ch:125',
        '漫画章节',
      ],
      ['manga.volume', 'manga.bangumi=308961#vol:12', '漫画单行本'],
      [
        'gigaviewer.episode',
        'shonenjumpplus:17106567262583675948',
        '官方连载话',
      ],
    ] as const;

    for (const [namespace, value, expectedLabel] of cases) {
      const badge = formatWorkKeyBadge({ namespace, value });
      expect(badge.namespaceLabel).toBe(expectedLabel);
      expect(badge.full).toBe(`${namespace}:${value}`);
    }
  });
});

describe('General manga cross-site WorkKey normalization & extraction', () => {
  const sampleMangaUuid = 'b0b721ff-c388-4486-aa0f-c2b0bb321512';
  const sampleChapterUuid = '11111111-2222-3333-4444-555555555555';

  it('normalizes MangaDex manga & chapter keys and keeps them strictly disjoint', () => {
    expect(normalizeMangaDexMangaKey(sampleMangaUuid.toUpperCase())).toEqual({
      namespace: 'manga.mangadex',
      value: sampleMangaUuid,
    });
    expect(
      normalizeMangaDexMangaKey(`manga.mangadex:${sampleMangaUuid.toUpperCase()}`),
    ).toEqual({
      namespace: 'manga.mangadex',
      value: sampleMangaUuid,
    });
    expect(
      normalizeMangaDexMangaKey(
        `https://mangadex.org/title/${sampleMangaUuid}/sample-fictional-manga`,
      ),
    ).toEqual({
      namespace: 'manga.mangadex',
      value: sampleMangaUuid,
    });
    // Must never confuse a chapter URL with a manga series key
    expect(
      normalizeMangaDexMangaKey(
        `https://mangadex.org/chapter/${sampleChapterUuid}/1`,
      ),
    ).toBeNull();
    expect(
      normalizeMangaDexMangaKey(`https://telegra.ph/title/${sampleMangaUuid}`),
    ).toBeNull();
    expect(normalizeMangaDexMangaKey('not-a-uuid')).toBeNull();

    expect(
      normalizeMangaDexChapterKey(
        `https://www.mangadex.org/chapter/${sampleChapterUuid.toUpperCase()}/3`,
      ),
    ).toEqual({
      namespace: 'mangadex.chapter',
      value: sampleChapterUuid,
    });
    expect(
      normalizeMangaDexChapterKey(`mangadex.chapter:${sampleChapterUuid}`),
    ).toEqual({
      namespace: 'mangadex.chapter',
      value: sampleChapterUuid,
    });
    // Must never confuse a title URL with a chapter key
    expect(
      normalizeMangaDexChapterKey(
        `https://mangadex.org/title/${sampleMangaUuid}`,
      ),
    ).toBeNull();
  });

  it('decodes MangaUpdates Base36 IDs safely and separates legacy sequential IDs', () => {
    expect(decodeMangaUpdatesBase36('ttaew4a')).toBe('64897697818');
    expect(decodeMangaUpdatesBase36('TTAEW4A')).toBe('64897697818');
    expect(decodeMangaUpdatesBase36('0000000')).toBeNull();
    expect(decodeMangaUpdatesBase36('abc')).toBeNull();
    expect(decodeMangaUpdatesBase36('ttaew4!')).toBeNull();

    // Base36 slug from MangaDex links.mu, modern URL, and v1 numeric ID all align identically
    expect(normalizeMangaUpdatesKey('ttaew4a')).toEqual({
      namespace: 'manga.mu',
      value: '64897697818',
    });
    expect(
      normalizeMangaUpdatesKey(
        'https://www.mangaupdates.com/series/ttaew4a/sample-title',
      ),
    ).toEqual({
      namespace: 'manga.mu',
      value: '64897697818',
    });
    expect(normalizeMangaUpdatesKey('64897697818')).toEqual({
      namespace: 'manga.mu',
      value: '64897697818',
    });
    expect(
      normalizeMangaUpdatesKey('64897697818', { encoding: 'numeric' }),
    ).toEqual({
      namespace: 'manga.mu',
      value: '64897697818',
    });
    expect(normalizeMangaUpdatesKey('manga.mu:64897697818')).toEqual({
      namespace: 'manga.mu',
      value: '64897697818',
    });

    // Modern URL with all-digit Base36 slug is unambiguously Base36
    expect(
      normalizeMangaUpdatesKey(
        'https://www.mangaupdates.com/series/1234567/sample',
      ),
    ).toEqual({
      namespace: 'manga.mu',
      value: decodeMangaUpdatesBase36('1234567')!,
    });

    // Legacy sequential IDs align with each other without colliding with v1 IDs
    expect(
      normalizeMangaUpdatesKey('https://www.mangaupdates.com/series.html?id=71967'),
    ).toEqual({
      namespace: 'manga.mu',
      value: 'legacy:71967',
    });
    expect(normalizeMangaUpdatesKey('71967')).toEqual({
      namespace: 'manga.mu',
      value: 'legacy:71967',
    });
    expect(normalizeMangaUpdatesKey('manga.mu:legacy:071967')).toEqual({
      namespace: 'manga.mu',
      value: 'legacy:71967',
    });
    expect(normalizeMangaUpdatesKey('71967', { encoding: 'legacy' })).toEqual({
      namespace: 'manga.mu',
      value: 'legacy:71967',
    });

    // Bare 7-digit string in 'auto' mode is ambiguous -> conservatively returns null
    expect(normalizeMangaUpdatesKey('1234567')).toBeNull();
    // Explicit encoding resolves the ambiguity cleanly
    expect(
      normalizeMangaUpdatesKey('1234567', { encoding: 'base36' }),
    ).toEqual({
      namespace: 'manga.mu',
      value: '2302946863',
    });
    expect(
      normalizeMangaUpdatesKey('1234567', { encoding: 'numeric' }),
    ).toEqual({
      namespace: 'manga.mu',
      value: '1234567',
    });

    // Rejects invalid/relay/foreign inputs
    expect(
      normalizeMangaUpdatesKey('https://telegra.ph/series/ttaew4a'),
    ).toBeNull();
    expect(
      normalizeMangaUpdatesKey('https://example.com/series/ttaew4a'),
    ).toBeNull();
    expect(normalizeMangaUpdatesKey('普通漫画标题')).toBeNull();
  });

  it('normalizes AniList, MAL, and Bangumi keys while rejecting anime/non-subject paths', () => {
    expect(
      normalizeAniListMangaKey('https://anilist.co/manga/118586/Sample-Manga/'),
    ).toEqual({ namespace: 'manga.anilist', value: '118586' });
    expect(normalizeAniListMangaKey('manga.anilist:00118586')).toEqual({
      namespace: 'manga.anilist',
      value: '118586',
    });
    expect(
      normalizeAniListMangaKey('https://anilist.co/anime/154587/Sample-Anime/'),
    ).toBeNull();

    expect(
      normalizeMalMangaKey('https://myanimelist.net/manga/126287/Sample_Manga'),
    ).toEqual({ namespace: 'manga.mal', value: '126287' });
    expect(normalizeMalMangaKey('0126287')).toEqual({
      namespace: 'manga.mal',
      value: '126287',
    });
    expect(
      normalizeMalMangaKey('https://myanimelist.net/anime/52991/Sample_Anime'),
    ).toBeNull();

    expect(
      normalizeBangumiSubjectKey('https://bgm.tv/subject/308961'),
    ).toEqual({ namespace: 'manga.bangumi', value: '308961' });
    expect(
      normalizeBangumiSubjectKey('https://bangumi.tv/subject/308961/'),
    ).toEqual({ namespace: 'manga.bangumi', value: '308961' });
    expect(
      normalizeBangumiSubjectKey('https://chii.in/subject/308961'),
    ).toEqual({ namespace: 'manga.bangumi', value: '308961' });
    expect(normalizeBangumiSubjectKey('manga.bangumi:308961')).toEqual({
      namespace: 'manga.bangumi',
      value: '308961',
    });
    expect(
      normalizeBangumiSubjectKey('https://bgm.tv/subject/308961/characters'),
    ).toBeNull();
    expect(normalizeBangumiSubjectKey('https://bgm.tv/ep/999999')).toBeNull();
  });

  it('validates ISBN-13 checksums, converts valid ISBN-10 to ISBN-13, and rejects bogus numbers', () => {
    expect(normalizeIsbn13('978-4-08-882000-2')).toBe('9784088820002');
    expect(normalizeIsbn13('ISBN-13: 978 4 08 882000 2')).toBe('9784088820002');
    expect(normalizeIsbn13('ISBN：9784088820002')).toBe('9784088820002');
    expect(normalizeIsbn13('book.isbn:978-4-08-882000-2')).toBe('9784088820002');
    expect(normalizeIsbn13('979-10-327-0000-6')).toBe('9791032700006');

    // ISBN-10 -> ISBN-13 conversion (including 'X' check digit & leading '10')
    expect(normalizeIsbn13Key('ISBN-10: 4-08-882000-2')).toEqual({
      namespace: 'book.isbn',
      value: '9784088820002',
    });
    expect(normalizeIsbn13Key('0-8044-2957-x')).toEqual({
      namespace: 'book.isbn',
      value: '9780804429573',
    });
    expect(normalizeIsbn13Key('ISBN 100000001X')).toEqual({
      namespace: 'book.isbn',
      value: '9781000000016',
    });

    // Strictly rejects bad check digits, timestamps, and non-book EAN-13
    expect(normalizeIsbn13('978-4-08-882000-9')).toBeNull();
    expect(normalizeIsbn13('4-08-882000-9')).toBeNull();
    expect(normalizeIsbn13('1734480000000')).toBeNull();
    expect(normalizeIsbn13('4901234567894')).toBeNull();
    expect(normalizeIsbn13('单行本第一卷')).toBeNull();
  });

  it('normalizes release numbers and builds chapter/volume composite keys conservatively', () => {
    expect(MANGA_SERIES_KEY_NAMESPACES).toEqual([
      'manga.mangadex',
      'manga.mu',
      'manga.anilist',
      'manga.mal',
      'manga.bangumi',
    ]);

    expect(normalizeReleaseNumber(0)).toBe('0');
    expect(normalizeReleaseNumber('000')).toBe('0');
    expect(normalizeReleaseNumber('001')).toBe('1');
    expect(normalizeReleaseNumber('125.0')).toBe('125');
    expect(normalizeReleaseNumber('125.50')).toBe('125.5');
    expect(normalizeReleaseNumber(125.25)).toBe('125.25');

    // Conservatively rejects ranges, suffixes, negatives, non-numbers, and huge IDs
    expect(normalizeReleaseNumber('125-126')).toBeNull();
    expect(normalizeReleaseNumber('125a')).toBeNull();
    expect(normalizeReleaseNumber('番外')).toBeNull();
    expect(normalizeReleaseNumber('-1')).toBeNull();
    expect(normalizeReleaseNumber(Number.NaN)).toBeNull();
    expect(normalizeReleaseNumber(Number.POSITIVE_INFINITY)).toBeNull();
    expect(normalizeReleaseNumber('1234567')).toBeNull();

    const mdAnchor = { namespace: 'manga.mangadex', value: sampleMangaUuid };
    const muLegacyAnchor = { namespace: 'manga.mu', value: 'legacy:71967' };

    expect(buildMangaChapterKey(mdAnchor, '125.0')).toEqual({
      namespace: 'manga.chapter',
      value: `manga.mangadex=${sampleMangaUuid}#ch:125`,
    });
    expect(buildMangaChapterKey(muLegacyAnchor, '012.50')).toEqual({
      namespace: 'manga.chapter',
      value: 'manga.mu=legacy:71967#ch:12.5',
    });
    expect(buildMangaVolumeKey({ namespace: 'manga.bangumi', value: '308961' }, '012')).toEqual({
      namespace: 'manga.volume',
      value: 'manga.bangumi=308961#vol:12',
    });

    // Rejects non-manga series anchors, delimiter injection, and ambiguous chapters
    expect(
      buildMangaChapterKey({ namespace: 'ehentai.gallery', value: '2819201' }, '1'),
    ).toBeNull();
    expect(
      buildMangaChapterKey({ namespace: 'manga.mangadex', value: 'a#b' }, '1'),
    ).toBeNull();
    expect(buildMangaChapterKey(mdAnchor, '125-126')).toBeNull();
    expect(buildMangaVolumeKey(mdAnchor, 'SP')).toBeNull();
  });

  it('normalizes GigaViewer episode keys without precision loss on 20-digit episode IDs', () => {
    expect(GIGAVIEWER_HOST_TO_SITE['shonenjumpplus.com']).toBe('shonenjumpplus');

    expect(
      normalizeGigaViewerEpisodeKey('shonenjumpplus.com', '17106567262583675948'),
    ).toEqual({
      namespace: 'gigaviewer.episode',
      value: 'shonenjumpplus:17106567262583675948',
    });

    expect(
      extractGigaViewerEpisodeKey(
        'https://www.comic-days.com/episode/13933686331663413918',
      ),
    ).toEqual({
      namespace: 'gigaviewer.episode',
      value: 'comic-days:13933686331663413918',
    });

    expect(
      extractGigaViewerEpisodeKey(
        'https://pocket.shonenmagazine.com/episode/3269754496551508448',
      ),
    ).toEqual({
      namespace: 'gigaviewer.episode',
      value: 'magapoke:3269754496551508448',
    });

    expect(
      extractGigaViewerEpisodeKey(
        'gigaviewer.episode:tonarinoyj:10834108156629713666',
      ),
    ).toEqual({
      namespace: 'gigaviewer.episode',
      value: 'tonarinoyj:10834108156629713666',
    });

    // Rejects series feed URLs, unknown hosts, and short/non-digit IDs
    expect(
      extractGigaViewerEpisodeKey('https://shonenjumpplus.com/rss/series/12345'),
    ).toBeNull();
    expect(
      extractGigaViewerEpisodeKey('https://example.com/episode/17106567262583675948'),
    ).toBeNull();
    expect(normalizeGigaViewerEpisodeKey('shonenjumpplus', '12')).toBeNull();
  });

  it('extracts cross-site external keys from MangaDex links and message references cleanly', () => {
    expect(
      extractMangaExternalKeys({
        mu: 'ttaew4a',
        al: '118586',
        mal: '126287',
        bw: 'series/12345',
      }),
    ).toEqual([
      { namespace: 'manga.mu', value: '64897697818' },
      { namespace: 'manga.anilist', value: '118586' },
      { namespace: 'manga.mal', value: '126287' },
    ]);

    // Skips ambiguous 7-digit mu and invalid entries without throwing
    expect(
      extractMangaExternalKeys({
        mu: '1234567',
        al: 'invalid',
        mal: null,
      }),
    ).toEqual([]);

    // URL dispatcher
    expect(
      extractMangaKeyFromUrl(`https://mangadex.org/chapter/${sampleChapterUuid}`),
    ).toEqual({ namespace: 'mangadex.chapter', value: sampleChapterUuid });
    expect(
      extractMangaKeyFromUrl(`https://mangadex.org/title/${sampleMangaUuid}`),
    ).toEqual({ namespace: 'manga.mangadex', value: sampleMangaUuid });
    expect(
      extractMangaKeyFromUrl('https://bgm.tv/subject/308961'),
    ).toEqual({ namespace: 'manga.bangumi', value: '308961' });
    expect(
      extractMangaKeyFromUrl('https://telegra.ph/manga-update-9784088820002'),
    ).toBeNull();

    // extractMessageReferences handles general manga URLs + explicit ISBN without touching relay URLs
    const refs = extractMessageReferences(
      '单行本发售通知 ISBN-10: 4-08-882000-2 2026年春季刊 另有纯数字 9784088820002 不应无前缀误判',
      [
        `https://mangadex.org/title/${sampleMangaUuid}/sample`,
        'https://shonenjumpplus.com/episode/17106567262583675948',
        'https://bgm.tv/subject/308961',
        'https://telegra.ph/ISBN-9784088820002',
      ],
    );
    expect(refs.directKeys).toEqual([
      { namespace: 'manga.mangadex', value: sampleMangaUuid },
      {
        namespace: 'gigaviewer.episode',
        value: 'shonenjumpplus:17106567262583675948',
      },
      { namespace: 'manga.bangumi', value: '308961' },
      { namespace: 'book.isbn', value: '9784088820002' },
    ]);
    expect(refs.relayUrls).toEqual(['https://telegra.ph/ISBN-9784088820002']);

    // Bare 13-digit number without ISBN prefix must NOT produce book.isbn
    const bareNumberMsg = extractMessageReferences(
      '订单编号 9784088820002 与 ISBN-13 校验失败样例 ISBN: 978-4-08-882000-9',
    );
    expect(bareNumberMsg.directKeys).toEqual([]);
  });
});
