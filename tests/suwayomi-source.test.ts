import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import type { SourcePage, SourceRefreshContext } from '@shiome/shared';
import {
  SUWAYOMI_SOURCE_DESCRIPTOR,
  SuwayomiSourceRuntime,
  parseConfiguredSuwayomiBaseUrl,
  parseConfiguredSuwayomiWebUrl,
  parseSuwayomiCategoryId,
  parseSuwayomiChaptersResponse,
  parseSuwayomiMangaId,
} from '../packages/sources/src/suwayomi/index.js';

function makeContext(pages: SourcePage[]): SourceRefreshContext {
  const ac = new AbortController();
  return {
    signal: ac.signal,
    stateDir: '/tmp',
    emitPage: async (page) => {
      pages.push(page);
    },
  };
}

describe('Suwayomi read-only GraphQL bridge source', () => {
  const servers: http.Server[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const srv = servers.pop()!;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it('validates descriptor metadata and environment URL parsers safely', () => {
    expect(SUWAYOMI_SOURCE_DESCRIPTOR.id).toBe('suwayomi');
    expect(SUWAYOMI_SOURCE_DESCRIPTOR.category).toBe('manga');
    expect(SUWAYOMI_SOURCE_DESCRIPTOR.access).toBe('public');
    expect(SUWAYOMI_SOURCE_DESCRIPTOR.allowed_hosts).toEqual([]);

    expect(parseConfiguredSuwayomiBaseUrl('')).toMatchObject({ ok: false });
    expect(parseConfiguredSuwayomiBaseUrl('ftp://127.0.0.1:4567')).toMatchObject({ ok: false });
    expect(parseConfiguredSuwayomiBaseUrl('http://user:pass@127.0.0.1:4567')).toMatchObject({ ok: false });
    expect(parseConfiguredSuwayomiBaseUrl('http://127.0.0.1:4567/')).toEqual({
      ok: true,
      graphqlUrl: 'http://127.0.0.1:4567/api/graphql',
    });

    expect(parseConfiguredSuwayomiWebUrl('http://suwayomi.example.test')).toBeNull();
    expect(parseConfiguredSuwayomiWebUrl('https://suwayomi.example.test:8443')).toBeNull();
    expect(parseConfiguredSuwayomiWebUrl('https://suwayomi.example.test/')).toBe(
      'https://suwayomi.example.test',
    );

    expect(parseSuwayomiMangaId('12')).toEqual({ ok: true, id: 12 });
    expect(parseSuwayomiMangaId('https://example.test/12')).toMatchObject({ ok: false });
    expect(parseSuwayomiCategoryId('')).toEqual({ ok: true, id: null });
    expect(parseSuwayomiCategoryId('0')).toEqual({ ok: true, id: 0 });
    expect(parseSuwayomiCategoryId('-1')).toMatchObject({ ok: false });
  });

  it('rejects refresh cleanly when SHIOME_SUWAYOMI_URL is unconfigured without making requests', async () => {
    let called = false;
    const runtime = new SuwayomiSourceRuntime({
      baseUrlOverride: '',
      fetchImpl: (async () => {
        called = true;
        throw new Error('must not fetch');
      }) as typeof fetch,
    });
    const batches: SourcePage[] = [];
    const res = await runtime.refresh(
      {
        kind: 'library_updates',
        params: { order_by: 'FETCHED_AT', limit_pages: 1 },
        checkpoint: null,
      },
      makeContext(batches),
    );
    expect(called).toBe(false);
    expect(res).toMatchObject({ type: 'error', code: 'invalid_query', scope: 'source' });
  });

  it('parses chapters, filters by category and keyword, handles valid empty list and malformed responses', () => {
    const empty = parseSuwayomiChaptersResponse({
      data: { chapters: { nodes: [], pageInfo: { hasNextPage: false } } },
    });
    expect(empty).toEqual({ ok: true, page: { items: [], scanned: 0, hasNext: false } });

    const errRes = parseSuwayomiChaptersResponse({
      errors: [{ message: 'Validation error' }],
    });
    expect(errRes).toMatchObject({ ok: false });

    const badNodes = parseSuwayomiChaptersResponse({
      data: { chapters: { nodes: [{ id: 'bad' }], pageInfo: { hasNextPage: false } } },
    });
    expect(badNodes).toMatchObject({ ok: false });

    const samplePayload = {
      data: {
        chapters: {
          nodes: [
            {
              id: 501,
              name: '第125话 星海',
              chapterNumber: 125,
              uploadDate: '1760000000000',
              fetchedAt: '1760000100',
              scanlator: '示例汉化组',
              mangaId: 12,
              manga: {
                id: 12,
                title: '星海旅途',
                source: { name: 'DemoZh', lang: 'zh', displayName: 'DemoZh (ZH)' },
                categories: { nodes: [{ id: 1, name: '追更' }] },
              },
            },
            {
              id: 502,
              name: '第8话',
              chapterNumber: 8,
              uploadDate: '1759900000000',
              fetchedAt: '1759900100',
              scanlator: null,
              mangaId: 19,
              manga: {
                id: 19,
                title: '港湾日记',
                source: { name: 'DemoJp', lang: 'ja', displayName: 'DemoJp (JA)' },
                categories: { nodes: [{ id: 2, name: '完结' }] },
              },
            },
          ],
          pageInfo: { hasNextPage: false },
        },
      },
    };

    const filtered = parseSuwayomiChaptersResponse(samplePayload, {
      webBaseUrl: 'https://suwayomi.example.test',
      categoryId: 1,
      keyword: '星海',
    });
    expect(filtered.ok).toBe(true);
    if (filtered.ok) {
      expect(filtered.page.scanned).toBe(2);
      expect(filtered.page.items).toHaveLength(1);
      const item = filtered.page.items[0]!;
      expect(item.id).toBe('suwayomi:chapter:501');
      expect(item.refs).toHaveLength(1);
      expect(item.refs[0]!.title).toBe('星海旅途 · 第125话 星海');
      expect(item.refs[0]!.key).toEqual({ namespace: 'suwayomi.chapter', value: '501' });
      expect(item.refs[0]!.metadata?.url).toBe('https://suwayomi.example.test/manga/12/chapter/501');
      expect(item.refs[0]!.metadata?.scanlation_group).toBe('示例汉化组');
    }
  });

  it('runs library_updates and manga_chapters against a loopback GraphQL server cleanly', async () => {
    const receivedBodies: Array<{ query?: string; variables?: Record<string, unknown> }> = [];
    const srv = http.createServer((req, res) => {
      if (req.method !== 'POST' || req.url !== '/api/graphql') {
        res.writeHead(404);
        res.end();
        return;
      }
      let raw = '';
      req.on('data', (c) => {
        raw += c;
      });
      req.on('end', () => {
        const parsed = JSON.parse(raw);
        receivedBodies.push(parsed);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            data: {
              chapters: {
                nodes: [
                  {
                    id: 901,
                    name: '第42话',
                    chapterNumber: 42,
                    uploadDate: '1760100000000',
                    fetchedAt: '1760100050',
                    scanlator: '测试组',
                    mangaId: 7,
                    manga: {
                      id: 7,
                      title: '潮汐物语',
                      source: { name: 'Komiic', lang: 'zh', displayName: 'Komiic (ZH)' },
                      categories: { nodes: [{ id: 0, name: 'Default' }] },
                    },
                  },
                ],
                pageInfo: { hasNextPage: false },
              },
            },
          }),
        );
      });
    });
    servers.push(srv);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    const addr = srv.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    const runtime = new SuwayomiSourceRuntime({
      baseUrlOverride: `http://127.0.0.1:${port}`,
      webUrlOverride: 'https://suwayomi.example.test',
    });

    const batches1: SourcePage[] = [];
    const r1 = await runtime.refresh(
      {
        kind: 'library_updates',
        params: { order_by: 'FETCHED_AT', limit_pages: 1 },
        checkpoint: null,
      },
      makeContext(batches1),
    );
    expect(r1).toEqual({ type: 'done', checkpoint: null, coverage: 'end' });
    expect(batches1).toHaveLength(1);
    expect(batches1[0]!.items[0]!.refs[0]!.key).toEqual({
      namespace: 'suwayomi.chapter',
      value: '901',
    });
    expect(receivedBodies[0]?.query).toContain('inLibrary: { equalTo: true }');
    expect(receivedBodies[0]?.query).not.toMatch(/\bmutation\b/i);

    const batches2: SourcePage[] = [];
    const r2 = await runtime.refresh(
      {
        kind: 'manga_chapters',
        params: { manga_id: '7', limit_pages: 1 },
        checkpoint: null,
      },
      makeContext(batches2),
    );
    expect(r2).toEqual({ type: 'done', checkpoint: null, coverage: 'end' });
    expect(receivedBodies[1]?.variables).toMatchObject({ mangaId: 7 });
  });
});
