import type {
  EntryItem,
  JsonObject,
  RefItem,
  TelegramRawMessageBatchItem,
} from '@shiome/shared';
import type { Message } from '@mtcute/core';
import { extractMessageReferences } from '../shared/keys.js';

export type TelegramMatchKind = 'direct' | 'relay_only' | 'text_only';

export interface TelegramMessageParseOptions {
  markedChannelId: string;
  channelUsername?: string | null;
  includeTextOnly: boolean;
  keyword?: string;
}

export interface ExtractedTelegramSignals {
  id: number;
  isService: boolean;
  text: string;
  hasAttachmentMedia: boolean;
  mediaType: string | null;
  date: Date;
  editDate: Date | null;
  entityHashtags: string[];
  hiddenUrls: string[];
  plainEntityUrls: string[];
  webpageUrls: string[];
  webpageTitle: string | null;
  webpageDescription: string | null;
  buttonUrls: string[];
  buttonLabels: string[];
}

const EH_TOKEN_URL_RE =
  /(https?:\/\/(?:www\.|g\.)?(?:e-hentai|exhentai)\.org\/g\/\d{1,12})\/[0-9a-z]{6,20}(\/?)/gi;

function sanitizeSnippet(raw: string, maxLen: number): string {
  const collapsed = raw
    .replace(EH_TOKEN_URL_RE, '$1/$2')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (collapsed.length <= maxLen) {
    return collapsed;
  }
  return `${collapsed.slice(0, maxLen - 1).trimEnd()}…`;
}

function deriveMessageTitle(
  signals: ExtractedTelegramSignals,
  firstKeyLabel?: string,
): string {
  const lines = signals.text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  // Prefer the first non-URL-only line so titles stay readable
  const nonUrlLine = lines.find((line) => !/^https?:\/\/\S+$/i.test(line));
  const candidate =
    nonUrlLine ??
    signals.webpageTitle?.trim() ??
    lines[0] ??
    firstKeyLabel ??
    `频道消息 #${signals.id}`;

  return sanitizeSnippet(candidate, 160);
}

function mergeTags(
  entityHashtags: readonly string[],
  extractedTags: readonly string[],
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string): void => {
    const cleaned = raw.trim().replace(/^#+/, '').trim();
    if (cleaned.length === 0 || cleaned.length > 50 || /^\d+$/.test(cleaned)) {
      return;
    }
    const key = cleaned.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(cleaned);
    }
  };
  for (const tag of entityHashtags) add(tag);
  for (const tag of extractedTags) add(tag);
  return out;
}

/**
 * Extracts text, caption, hidden text_url entities, plain URLs, webpage previews
 * (safely handling webPage, webPageEmpty, and webPagePending), inline keyboard URL buttons,
 * and native hashtag entities without ever downloading media.
 */
export function extractTelegramSignals(msg: Message): ExtractedTelegramSignals {
  const text = msg.text ?? '';
  const entityHashtags: string[] = [];
  const hiddenUrls: string[] = [];
  const plainEntityUrls: string[] = [];

  for (const entity of msg.entities) {
    if (entity.is('text_link')) {
      const url = entity.params.url.trim();
      if (url.length > 0) {
        hiddenUrls.push(url);
      }
    } else if (entity.is('url')) {
      const url = entity.text.trim();
      if (url.length > 0) {
        plainEntityUrls.push(url);
      }
    } else if (entity.is('hashtag')) {
      const tag = entity.text.replace(/^#+/, '').trim();
      if (tag.length > 0) {
        entityHashtags.push(tag);
      }
    }
  }

  const webpageUrls: string[] = [];
  let webpageTitle: string | null = null;
  let webpageDescription: string | null = null;

  const media = msg.media;
  if (media?.type === 'webpage' && media.raw.webpage._ === 'webPage') {
    const preview = media.preview;
    if (preview.url) {
      webpageUrls.push(preview.url);
    }
    if (preview.displayUrl && preview.displayUrl !== preview.url) {
      webpageUrls.push(preview.displayUrl);
    }
    webpageTitle = preview.title ?? null;
    webpageDescription = preview.description ?? null;
  } else if (
    msg.raw._ === 'message' &&
    msg.raw.media?._ === 'messageMediaWebPage'
  ) {
    // Handle webPageEmpty / webPagePending safely without triggering WebPageMedia.preview assertion
    const rawWp = msg.raw.media.webpage as { url?: unknown };
    if (typeof rawWp.url === 'string' && rawWp.url.trim().length > 0) {
      webpageUrls.push(rawWp.url.trim());
    }
  }

  const buttonUrls: string[] = [];
  const buttonLabels: string[] = [];
  const markup = msg.markup;
  if (markup?.type === 'inline') {
    for (const row of markup.buttons) {
      for (const btn of row) {
        const candidate = btn as { url?: unknown; text?: unknown };
        if (typeof candidate.url === 'string' && candidate.url.trim().length > 0) {
          buttonUrls.push(candidate.url.trim());
        }
        if (typeof candidate.text === 'string' && candidate.text.trim().length > 0) {
          buttonLabels.push(candidate.text.trim());
        }
      }
    }
  }

  const mediaType = media?.type ?? null;
  // A webpage preview attached to a text post is NOT a media file attachment.
  const hasAttachmentMedia = media !== null && media.type !== 'webpage';

  return {
    id: msg.id,
    isService: msg.isService,
    text,
    hasAttachmentMedia,
    mediaType,
    date: msg.date,
    editDate: msg.editDate,
    entityHashtags,
    hiddenUrls,
    plainEntityUrls,
    webpageUrls,
    webpageTitle,
    webpageDescription,
    buttonUrls,
    buttonLabels,
  };
}

/**
 * Extracts a raw Telegram message record for private-network internal consumers.
 * Preserves full untruncated text, hidden text_link URLs, and webpage preview metadata
 * without mutating or leaking into `parseTelegramMessage()` / `work_keys` / `/api/readonly/*`.
 */
export function extractTelegramRawMessage(
  signals: ExtractedTelegramSignals,
  markedChannelId: string,
): TelegramRawMessageBatchItem | null {
  if (signals.isService) {
    return null;
  }
  const webpageUrl = signals.webpageUrls[0]?.trim() ?? '';
  const webpageTitle =
    signals.webpageTitle !== null && signals.webpageTitle.length > 0
      ? signals.webpageTitle
      : null;

  return {
    channel_id: markedChannelId,
    message_id: signals.id,
    date: signals.date.toISOString(),
    text: signals.text,
    hidden_links: [...signals.hiddenUrls],
    media:
      webpageUrl.length > 0
        ? {
            type: 'webpage',
            url: webpageUrl,
            title: webpageTitle,
          }
        : null,
  };
}

/**
 * Converts already-extracted Telegram signals into a Shiome `EntryItem` (or `null` if skipped/filtered).
 */
export function parseTelegramSignals(
  signals: ExtractedTelegramSignals,
  options: TelegramMessageParseOptions,
): EntryItem | null {
  if (signals.isService) {
    return null;
  }

  if (!options.includeTextOnly && !signals.hasAttachmentMedia) {
    return null;
  }

  const allUrls: string[] = [
    ...signals.hiddenUrls,
    ...signals.plainEntityUrls,
    ...signals.webpageUrls,
    ...signals.buttonUrls,
  ];

  // Combine message text/caption with webpage title/description for tags & rating clues
  const textParts: string[] = [];
  if (signals.text.trim().length > 0) {
    textParts.push(signals.text);
  }
  if (signals.webpageTitle && !signals.text.includes(signals.webpageTitle)) {
    textParts.push(signals.webpageTitle);
  }
  if (
    signals.webpageDescription &&
    !signals.text.includes(signals.webpageDescription)
  ) {
    textParts.push(signals.webpageDescription);
  }
  const combinedText = textParts.join('\n');

  const extracted = extractMessageReferences(combinedText, allUrls);
  const tags = mergeTags(signals.entityHashtags, extracted.tags);

  const hasMeaningfulContent =
    combinedText.trim().length > 0 ||
    allUrls.length > 0 ||
    tags.length > 0 ||
    extracted.directKeys.length > 0 ||
    extracted.relayUrls.length > 0 ||
    signals.hasAttachmentMedia;

  if (!hasMeaningfulContent) {
    return null;
  }

  if (options.keyword && options.keyword.trim().length > 0) {
    const needle = options.keyword.trim().toLowerCase();
    const haystack = [
      combinedText,
      ...tags,
      ...signals.buttonLabels,
      ...extracted.directKeys.map((k) => `${k.namespace}:${k.value}`),
      ...extracted.relayUrls,
    ]
      .join('\n')
      .toLowerCase();
    if (!haystack.includes(needle)) {
      return null;
    }
  }

  const firstKey = extracted.directKeys[0];
  const title = deriveMessageTitle(
    signals,
    firstKey ? `${firstKey.namespace}:${firstKey.value}` : undefined,
  );

  const matchKind: TelegramMatchKind =
    extracted.directKeys.length > 0
      ? 'direct'
      : extracted.relayUrls.length > 0
        ? 'relay_only'
        : 'text_only';

  const excerpt =
    signals.text.trim().length > 0 ? sanitizeSnippet(signals.text, 280) : undefined;

  const metadata: JsonObject = {
    channel_id: options.markedChannelId,
    ...(options.channelUsername
      ? { channel_username: options.channelUsername }
      : {}),
    message_id: String(signals.id),
    match_kind: matchKind,
    has_direct_key: extracted.directKeys.length > 0,
    has_relay_links: extracted.relayUrls.length > 0,
    ...(extracted.relayUrls.length > 0
      ? { relay_urls: extracted.relayUrls }
      : {}),
    ...(extracted.otherUrls.length > 0
      ? { other_urls: extracted.otherUrls }
      : {}),
    ...(tags.length > 0 ? { tags } : {}),
    ...(extracted.ratingClues.length > 0
      ? {
          rating_clues: extracted.ratingClues.map((clue) => ({
            raw: clue.raw,
            score: clue.score,
            scale: clue.scale,
            ...(clue.votes !== undefined ? { votes: clue.votes } : {}),
          })),
        }
      : {}),
    edited: signals.editDate !== null,
    ...(signals.editDate ? { edit_date: signals.editDate.toISOString() } : {}),
    has_media: signals.hasAttachmentMedia,
    ...(signals.mediaType ? { media_type: signals.mediaType } : {}),
    ...(signals.hiddenUrls.length > 0
      ? { hidden_link_count: signals.hiddenUrls.length }
      : {}),
    ...(excerpt ? { excerpt } : {}),
  };

  let refs: RefItem[];
  if (extracted.directKeys.length === 0) {
    refs = [
      {
        id: 'main',
        title,
        metadata,
      },
    ];
  } else if (extracted.directKeys.length === 1) {
    refs = [
      {
        id: 'main',
        title,
        key: extracted.directKeys[0],
        metadata,
      },
    ];
  } else {
    refs = extracted.directKeys.map((key) => ({
      id: `${key.namespace}:${key.value}`,
      title: `${title} (${key.value})`,
      key,
      metadata,
    }));
  }

  return {
    id: `${options.markedChannelId}:${signals.id}`,
    published: signals.date.toISOString(),
    refs,
  };
}

/**
 * Converts a mtcute `Message` into a Shiome `EntryItem` (or `null` if skipped/filtered).
 * - Preserves pure-text messages (`includeTextOnly: true` by default).
 * - Extracts hidden links, plain URLs, webpage previews, inline buttons, tags, and rating clues.
 * - Strictly separates direct strong keys (`ref.key`) from relay URLs (`metadata.relay_urls`).
 * - Keeps `ref.id = 'main'` stable for single-work / no-key posts so subsequent edits adding a link merge cleanly.
 */
export function parseTelegramMessage(
  msg: Message,
  options: TelegramMessageParseOptions,
): EntryItem | null {
  return parseTelegramSignals(extractTelegramSignals(msg), options);
}
