import type { SourceDescriptor } from '@shiome/shared';

export const TELEGRAM_SOURCE_ID = 'telegram' as const;

export const TELEGRAM_SOURCE_DESCRIPTOR: SourceDescriptor = {
  id: TELEGRAM_SOURCE_ID,
  name: 'Telegram 频道',
  description:
    '内置 MTProto 用户客户端，仅支持广播频道（broadcast channel），不支持个人账号、机器人、私聊、普通群与超级讨论群；支持独立多步登录、按账号复用连接、纯文字与隐藏链接提取及编辑回扫（只读，不下载媒体）。',
  category: 'channel',
  is_fictional: false,
  access: 'account',
  processModel: 'dedicated',
  auth_hint:
    '请使用你为 Shiome 单独在 my.telegram.org 申请的 api_id 与 api_hash 完成独立登录；Shiome 不会读取或共用 Telegram Reader、Hermes 或其他客户端会话。',
  queries: [
    {
      kind: 'channel',
      label: '订阅频道',
      description:
        '按频道公开用户名（@username）或数字频道 ID（-100...）只读抓取广播频道历史，重读首页捕捉编辑。仅支持广播频道，不支持个人账号、机器人、私聊、普通群与超级讨论群。',
      fields: [
        {
          key: 'channel',
          label: '频道标识',
          type: 'text',
          required: true,
          placeholder: '@channel_name 或 -1001234567890',
          description:
            '填写广播频道公开用户名（如 @demo_channel）或数字频道 ID（如 -1001234567890）；仅支持广播频道，不支持个人账号、机器人、私聊、普通群、超级讨论群或外部 URL。',
        },
        {
          key: 'include_text_only',
          label: '包含纯文字消息',
          type: 'boolean',
          defaultValue: true,
          description: '开启后保留无媒体附件的纯文字消息及其隐藏链接、标签与评分线索。',
        },
        {
          key: 'max_pages',
          label: '单轮最多回溯页数',
          type: 'integer',
          defaultValue: 3,
          min: 1,
          max: 20,
          description:
            '单次刷新最多向后翻页的次数（1–20）；增量刷新未追到上次进度时不会跳过缺口。',
        },
        {
          key: 'page_size',
          label: '每页消息数',
          type: 'integer',
          defaultValue: 50,
          min: 10,
          max: 100,
          description: '单次 messages.getHistory 读取的消息条数（10–100）。',
        },
        {
          key: 'keyword',
          label: '关键词筛选',
          type: 'text',
          required: false,
          placeholder: '可选，按正文、标签或标题本地过滤',
          description: '仅本地筛选匹配消息，不影响已扫描条数与游标推进。',
        },
      ],
    },
  ],
};

export type ParsedTelegramChannel =
  | {
      ok: true;
      peer: string | number;
      canonical: string;
    }
  | {
      ok: false;
      message: string;
    };

const USERNAME_RE = /^[A-Za-z][A-Za-z0-9_]{2,31}$/;
const MARKED_CHANNEL_ID_RE = /^-100\d{1,15}$/;
const CONTROL_OR_WHITESPACE_RE = /[\s\x00-\x1f\x7f]/;

/**
 * Strictly validates a Telegram channel identifier (public @username or marked -100... numeric ID).
 * Rejects arbitrary URLs, invite links, paths, and malformed inputs.
 */
export function parseTelegramChannelIdentifier(
  raw: string,
): ParsedTelegramChannel {
  if (typeof raw !== 'string') {
    return { ok: false, message: '频道标识必须是文本' };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: false, message: '请填写 Telegram 频道标识' };
  }
  if (
    trimmed.includes('://') ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('?') ||
    trimmed.includes('#') ||
    trimmed.includes('..') ||
    CONTROL_OR_WHITESPACE_RE.test(trimmed)
  ) {
    return {
      ok: false,
      message:
        '频道标识仅支持 @username、公开用户名或数字频道 ID（-100...），不接受 URL 或路径',
    };
  }

  if (MARKED_CHANNEL_ID_RE.test(trimmed)) {
    const numericId = Number(trimmed);
    if (!Number.isSafeInteger(numericId)) {
      return { ok: false, message: '数字频道 ID 超出安全整数范围' };
    }
    return {
      ok: true,
      peer: numericId,
      canonical: String(numericId),
    };
  }

  const withoutAt = trimmed.startsWith('@') ? trimmed.slice(1) : trimmed;
  if (USERNAME_RE.test(withoutAt)) {
    const normalized = withoutAt.toLowerCase();
    return {
      ok: true,
      peer: normalized,
      canonical: `@${normalized}`,
    };
  }

  return {
    ok: false,
    message:
      '频道标识格式无效：请填写公开用户名（3–32 位字母/数字/下划线，以字母开头，可带 @）或数字频道 ID（-100...）',
  };
}
