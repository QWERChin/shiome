import type { ReadonlyTelegramResponse, TelegramMessageStatus } from '@shiome/shared';

function decimal(value: unknown): number {
  if ((typeof value !== 'number' && typeof value !== 'string') ||
      !/^(0|[1-9]\d*)$/.test(String(value)) || !Number.isSafeInteger(Number(value))) {
    throw new Error('消息编号必须是非负整数。');
  }
  return Number(value);
}

function record(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  throw new Error('无法识别旧账本的结构。');
}

// Only keep numeric IDs. Neither file contents nor filenames belong in API requests or errors.
function readLedger(text: string, channel: string | null) {
  if (!channel) throw new Error('本查询尚无消息，无法确认频道身份。');
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('旧账本不是有效的 JSON 文件。');
  }
  const channels = record(record(data).channels);
  const matches = Object.values(channels).map(record).filter((entry) => {
    const bare = typeof entry.chat_dir === 'string' && /-c([1-9]\d{0,14})$/.exec(entry.chat_dir);
    // Marked channel ID = -(10^12 + bare ID), including short bare IDs.
    return bare && String(-1_000_000_000_000n - BigInt(bare[1])) === channel;
  });
  if (matches.length !== 1) throw new Error('旧账本中没有唯一匹配的数字频道 ID。');
  const entry = matches[0]!;
  const groups = {
    waiting: new Set<number>(),
    accepted: new Set<number>(),
    failed: new Set<number>(),
    skipped: new Set<number>(),
  };
  const albumById = new Map<number, number>();
  for (const bucket of ['pending', 'failed', 'skipped'] as const) {
    const rows = entry[bucket];
    if (!Array.isArray(rows)) throw new Error('旧账本缺少待办、失败或跳过清单。');
    for (const row of rows) {
      const item = record(row);
      const id = decimal(item.message_id);
      if (!id) throw new Error('旧账本中的消息编号必须大于零。');
      if (bucket !== 'pending') {
        groups[bucket].add(id);
      } else if (item.submit_state === 'waiting' || item.submit_state === 'accepted') {
        groups[item.submit_state].add(id);
        if (item.album_first_id != null) {
          const first = decimal(item.album_first_id);
          if (first > 0) albumById.set(id, first);
        }
      } else {
        throw new Error('旧账本中有未识别的任务状态。');
      }
    }
  }
  if ([...groups.waiting].some((id) => groups.accepted.has(id))) {
    throw new Error('旧账本中同一消息既在等待又已受理，请核查原始记录。');
  }
  return { after: decimal(entry.checked_id), groups, albumById };
}

export async function checkTelegram(
  getPage: (after: number) => Promise<ReadonlyTelegramResponse>,
  input: string | Pick<File, 'text'>,
) {
  // A ledger can contain pending tasks older than checked_id. Start from
  // zero in file mode, and only pass the server's own cursors back to it.
  const start = typeof input === 'string' ? decimal(input.trim()) : 0;
  const first = await getPage(start);
  const ledger = typeof input === 'string' ? null : readLedger(await input.text(), first.channel_id);
  const after = ledger?.after ?? start;
  const seen = new Set<number>();
  const newer: TelegramMessageStatus[] = [];
  let page = first;
  let cursor = start;
  for (;;) {
    if (page.query_id !== first.query_id || page.channel_id !== first.channel_id ||
        page.checkpoint_id !== first.checkpoint_id ||
        page.last_refresh?.id !== first.last_refresh?.id ||
        page.last_refresh?.status !== first.last_refresh?.status ||
        page.last_refresh?.batches !== first.last_refresh?.batches) {
      throw new Error('核对期间查询发生变化，请重新核对。');
    }
    for (const row of page.items) {
      if (!Number.isSafeInteger(row.message_id) || row.message_id <= cursor) {
        throw new Error('消息编号未按顺序推进，请重新核对。');
      }
      cursor = row.message_id;
      seen.add(cursor);
      if (cursor > after) newer.push(row);
    }
    if (page.next_after_id === null) break;
    if (!page.items.length || page.next_after_id !== cursor) {
      throw new Error('消息分页不完整，请重新核对。');
    }
    page = await getPage(cursor);
  }
  const groups = ledger && Object.entries(ledger.groups).map(([key, ids]) => {
    const ordered = [...ids].sort((a, b) => a - b);
    const matches = ordered.filter((id) => seen.has(id));
    const albumIds = matches.map((id) => ledger.albumById.get(id)).filter((id) => id !== undefined);
    return {
      key,
      total: ordered.length,
      matches,
      unseen: ordered.filter((id) => !seen.has(id)),
      albumHits: albumIds.length,
      albumCount: new Set(albumIds).size,
    };
  });
  return {
    after, newer, groups, seen: seen.size,
    checkpoint: first.checkpoint_id,
    filtered: first.filtered,
    refresh: first.last_refresh,
    lastSuccess: first.last_success_at,
    media: newer.filter((m) => m.has_media).length,
    baseline: newer.filter((m) => m.has_baseline).length,
    unread: newer.filter((m) => m.has_unread).length,
    read: newer.filter((m) => m.has_read).length,
  };
}
