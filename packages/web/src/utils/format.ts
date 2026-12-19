import type {
  AuthStatus,
  Coverage,
  ErrorCode,
  FieldDescriptor,
  ProcessModel,
  QueryKindDescriptor,
  QueryView,
  RefreshStatus,
  RefreshTriggerOutcome,
  SourceAccess,
  SourceCategory,
  SourceDescriptor,
  SourceProcessState,
  SourceView,
  WorkHitView,
  WorkKey,
  WorkView,
} from '@shiome/shared';

export const AUTH_PRIVATE_NETWORK_ONLY_BANNER =
  '当前连接不在允许授权的私网范围内，账号授权与凭据提交已禁用；公开来源与只读浏览仍可正常使用。仅允许本机、局域网或 Tailscale 私网连接完成账号授权。';

export function formatTimestamp(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) {
    return '—';
  }
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  const yyyy = d.getFullYear();
  const mm = pad(d.getMonth() + 1);
  const dd = pad(d.getDate());
  const hh = pad(d.getHours());
  const mi = pad(d.getMinutes());
  const ss = pad(d.getSeconds());
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}:${ss}`;
}

export function formatShortTimestamp(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) {
    return '—';
  }
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  const mm = pad(d.getMonth() + 1);
  const dd = pad(d.getDate());
  const hh = pad(d.getHours());
  const mi = pad(d.getMinutes());
  return `${mm}-${dd} ${hh}:${mi}`;
}

export function formatRelativeTime(
  ms: number | null | undefined,
  now: number,
): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) {
    return '—';
  }
  const diffSec = Math.round((now - ms) / 1000);
  if (diffSec < 0) {
    return formatFutureCountdown(ms, now);
  }
  if (diffSec < 10) return '刚刚';
  if (diffSec < 60) return `${diffSec} 秒前`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} 小时前`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 30) return `${diffDay} 天前`;
  return formatShortTimestamp(ms);
}

export function formatFutureCountdown(
  targetMs: number | null | undefined,
  now: number,
): string {
  if (
    targetMs === null ||
    targetMs === undefined ||
    !Number.isFinite(targetMs)
  ) {
    return '—';
  }
  const diffSec = Math.ceil((targetMs - now) / 1000);
  if (diffSec <= 0) return '即将到期';
  if (diffSec < 60) return `${diffSec} 秒后`;
  const mins = Math.floor(diffSec / 60);
  const secs = diffSec % 60;
  if (mins < 60) {
    return secs > 0 ? `${mins} 分 ${secs} 秒后` : `${mins} 分钟后`;
  }
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) {
    return remMins > 0 ? `${hours} 小时 ${remMins} 分后` : `${hours} 小时后`;
  }
  const days = Math.floor(hours / 24);
  return `${days} 天后`;
}

export function formatDurationMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) {
    return '—';
  }
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)} 秒`;
  const mins = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return rem > 0 ? `${mins} 分 ${rem} 秒` : `${mins} 分钟`;
}

export function formatInterval(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '—';
  if (seconds % 86400 === 0) {
    return `每 ${seconds / 86400} 天`;
  }
  if (seconds % 3600 === 0) {
    return `每 ${seconds / 3600} 小时`;
  }
  if (seconds % 60 === 0) {
    return `每 ${seconds / 60} 分钟`;
  }
  return `每 ${seconds} 秒`;
}

export function isFictionalSource(
  descriptor: Pick<SourceDescriptor, 'category' | 'is_fictional'>,
): boolean {
  return descriptor.is_fictional === true || descriptor.category === 'fictional';
}

export function getEffectiveSourceCategory(
  descriptor: Pick<SourceDescriptor, 'category' | 'is_fictional'>,
): SourceCategory | 'other' {
  if (isFictionalSource(descriptor)) {
    return 'fictional';
  }
  return descriptor.category ?? 'other';
}

export function formatSourceCategory(
  descriptor: Pick<SourceDescriptor, 'category' | 'is_fictional'>,
): {
  label: string;
  tone: 'accent' | 'jade' | 'coral' | 'slate' | 'fictional' | 'neutral';
} {
  const cat = getEffectiveSourceCategory(descriptor);
  switch (cat) {
    case 'channel':
      return { label: '即时频道', tone: 'accent' };
    case 'manga':
      return { label: '普通漫画', tone: 'jade' };
    case 'comic':
      return { label: '漫画画廊（18x）', tone: 'coral' };
    case 'av':
      return { label: '影视榜单与目录', tone: 'slate' };
    case 'fictional':
      return { label: '离线演练', tone: 'fictional' };
    default:
      return { label: '真实来源', tone: 'neutral' };
  }
}

export interface SourceSelectGroup {
  key: string;
  label: string;
  isFictional: boolean;
  sources: SourceView[];
}

export function groupSourcesForSelect(
  sources: readonly SourceView[],
): SourceSelectGroup[] {
  const channels: SourceView[] = [];
  const mangas: SourceView[] = [];
  const comics: SourceView[] = [];
  const avs: SourceView[] = [];
  const otherReal: SourceView[] = [];
  const fictional: SourceView[] = [];

  for (const src of sources) {
    const cat = getEffectiveSourceCategory(src.descriptor);
    if (cat === 'fictional') {
      fictional.push(src);
    } else if (cat === 'channel') {
      channels.push(src);
    } else if (cat === 'manga') {
      mangas.push(src);
    } else if (cat === 'comic') {
      comics.push(src);
    } else if (cat === 'av') {
      avs.push(src);
    } else {
      otherReal.push(src);
    }
  }

  const groups: SourceSelectGroup[] = [];
  if (channels.length > 0) {
    groups.push({
      key: 'channel',
      label: '真实来源 · 即时频道',
      isFictional: false,
      sources: channels,
    });
  }
  if (mangas.length > 0) {
    groups.push({
      key: 'manga',
      label: '真实来源 · 普通漫画',
      isFictional: false,
      sources: mangas,
    });
  }
  if (comics.length > 0) {
    groups.push({
      key: 'comic',
      label: '真实来源 · 漫画画廊（18x）',
      isFictional: false,
      sources: comics,
    });
  }
  if (avs.length > 0) {
    groups.push({
      key: 'av',
      label: '真实来源 · 影视榜单与目录',
      isFictional: false,
      sources: avs,
    });
  }
  if (otherReal.length > 0) {
    groups.push({
      key: 'other',
      label: '真实来源 · 其他',
      isFictional: false,
      sources: otherReal,
    });
  }
  if (fictional.length > 0) {
    groups.push({
      key: 'fictional',
      label: '离线演练（虚构样例，不访问真实站点）',
      isFictional: true,
      sources: fictional,
    });
  }
  return groups;
}

export function formatCoverage(coverage: Coverage | null | undefined): string {
  switch (coverage) {
    case 'checkpoint':
      return '追到游标';
    case 'end':
      return '已到末尾';
    case 'window':
      return '有限窗口';
    default:
      return '—';
  }
}

export function formatCoverageDetail(
  coverage: Coverage | null | undefined,
): string | null {
  switch (coverage) {
    case 'checkpoint':
      return '已衔接上次成功进度游标';
    case 'end':
      return '已扫描至当前列表末尾';
    case 'window':
      return '已扫描设定的有限页数窗口';
    default:
      return null;
  }
}

export function formatErrorCode(
  code: ErrorCode | string | null | undefined,
): string {
  switch (code) {
    case 'auth_required':
      return '需要重新授权';
    case 'confirmation_required':
      return '需要人工确认';
    case 'limited':
      return '访问受限 / 限流';
    case 'unreachable':
      return '来源暂时不可达';
    case 'parse_failed':
      return '页面结构解析失败';
    case 'invalid_query':
      return '查询条件无效';
    case 'invalid_checkpoint':
      return '进度游标已失效';
    case 'cancelled':
      return '刷新已取消';
    case 'timeout':
      return '请求超时';
    case 'worker_crashed':
      return '采集进程异常退出';
    case 'write_failed':
      return '本地写入失败';
    case 'internal_error':
      return '内部错误';
    case 'AUTH_PRIVATE_NETWORK_ONLY':
      return '仅允许本机或私网授权';
    default:
      return code || '未知错误';
  }
}

export function formatErrorGuidance(
  code: ErrorCode | string | null | undefined,
): string | null {
  switch (code) {
    case 'auth_required':
      return '账号尚未授权或登录态已失效，请前往「来源与账号」完成授权后再刷新。';
    case 'confirmation_required':
      return '目标站点触发年龄确认、验证码或安全校验；Shiome 不会自动绕过，请稍后核查处理。';
    case 'limited':
      return '触发站点频控、429/403 或访问受限，请等待冷却期结束后再试，避免频繁重试。';
    case 'unreachable':
      return '网络连接失败或目标站点暂时不可用，不影响已有账号状态，稍后可重试。';
    case 'parse_failed':
      return '站点页面结构变更或返回空白内容；已保留上次成功时间，未将其误判为“无更新”或“登录失效”。';
    case 'invalid_query':
      return '频道标识、分类 ID、番号前缀或参数无效（如站点返回 404），请编辑订阅修正查询条件。';
    case 'invalid_checkpoint':
      return '保存的增量游标不再兼容，请检查查询配置或重新建立查询基线。';
    case 'cancelled':
      return '本次刷新被主动中止或随来源暂停而取消，历史数据不受影响。';
    case 'timeout':
      return '等待来源响应超时，本次未推进成功游标，请稍后重试。';
    case 'worker_crashed':
      return '来源采集子进程异常退出，后续刷新会按需重新拉起，上次成功进度已保留。';
    case 'write_failed':
      return '写入本地数据库失败，请检查磁盘空间与状态目录权限。';
    case 'internal_error':
      return '处理本次刷新时发生未预期内部错误，已保留上次成功进度。';
    default:
      return null;
  }
}

export function formatAuthStatus(status: AuthStatus | null | undefined): {
  label: string;
  tone: 'jade' | 'amber' | 'coral' | 'neutral';
} {
  switch (status) {
    case 'ready':
      return { label: '已就绪', tone: 'jade' };
    case 'auth_required':
      return { label: '需重新授权', tone: 'coral' };
    case 'confirmation_required':
      return { label: '需人工确认', tone: 'amber' };
    case 'unknown':
    default:
      return { label: '未验证', tone: 'neutral' };
  }
}

export function formatAuthStepId(stepId: string | undefined): string | null {
  if (!stepId) return null;
  switch (stepId) {
    case 'api_id':
      return '步骤：API ID';
    case 'api_hash':
      return '步骤：API Hash';
    case 'phone':
      return '步骤：手机号';
    case 'code':
      return '步骤：登录验证码';
    case '2fa_password':
      return '步骤：两步验证密码';
    case 'ipb_member_id':
      return '步骤：ipb_member_id';
    case 'ipb_pass_hash':
      return '步骤：ipb_pass_hash';
    case 'igneous':
      return '步骤：igneous';
    default:
      return `步骤：${stepId}`;
  }
}

export function formatProcessState(state: SourceProcessState): {
  label: string;
  tone: 'jade' | 'accent' | 'amber' | 'neutral';
} {
  switch (state) {
    case 'busy':
      return { label: '运行中', tone: 'accent' };
    case 'idle':
      return { label: '空闲', tone: 'jade' };
    case 'starting':
      return { label: '启动中', tone: 'amber' };
    case 'stopping':
      return { label: '停止中', tone: 'amber' };
    case 'stopped':
    default:
      return { label: '未启动', tone: 'neutral' };
  }
}

export function formatProcessModel(model: ProcessModel): string {
  return model === 'dedicated' ? '专用进程' : '普通进程池';
}

export function formatSourceAccess(access: SourceAccess): string {
  return access === 'account' ? '账号授权' : '公开只读';
}

export function formatRefreshStatus(status: RefreshStatus): {
  label: string;
  tone: 'accent' | 'jade' | 'danger' | 'amber';
} {
  switch (status) {
    case 'running':
      return { label: '刷新中', tone: 'accent' };
    case 'ok':
      return { label: '成功', tone: 'jade' };
    case 'failed':
      return { label: '失败', tone: 'danger' };
    case 'interrupted':
      return { label: '已中断', tone: 'amber' };
  }
}

export function formatTriggerOutcome(outcome: RefreshTriggerOutcome): string {
  switch (outcome) {
    case 'started':
      return '已启动刷新';
    case 'queued':
      return '已加入等待队列';
    case 'already_running':
      return '该查询正在刷新中';
    case 'rate_limited':
      return '处于限流等待期内';
    case 'auth_required':
      return '账号需要重新授权';
    case 'source_paused':
      return '所属来源已暂停';
    case 'source_missing':
      return '所属来源当前不可用';
    case 'retired':
      return '查询已停用';
  }
}

export function formatFieldDefaultValue(field: FieldDescriptor): string | null {
  if (field.defaultValue === undefined) return null;
  if (field.type === 'boolean') {
    return field.defaultValue ? '开启' : '关闭';
  }
  if (field.type === 'select' && field.options) {
    const match = field.options.find(
      (opt) => opt.value === String(field.defaultValue),
    );
    if (match) return match.label;
  }
  return String(field.defaultValue);
}

export interface WorkKeyBadge {
  namespaceLabel: string;
  full: string;
  tone: 'jade' | 'accent' | 'slate' | 'coral' | 'neutral';
}

export function formatWorkKeyBadge(key: WorkKey): WorkKeyBadge {
  const full = `${key.namespace}:${key.value}`;
  switch (key.namespace) {
    case 'ehentai.gallery':
      return { namespaceLabel: 'E-Hentai 画廊', full, tone: 'jade' };
    case 'jm.album':
      return { namespaceLabel: 'JM 漫画', full, tone: 'accent' };
    case 'av.code':
      return { namespaceLabel: '番号', full, tone: 'slate' };
    case 'fc2.ppv':
      return { namespaceLabel: 'FC2 PPV', full, tone: 'coral' };
    case 'manga.mangadex':
      return { namespaceLabel: 'MangaDex 作品', full, tone: 'jade' };
    case 'mangadex.chapter':
      return { namespaceLabel: 'MangaDex 话', full, tone: 'jade' };
    case 'manga.mu':
      return { namespaceLabel: 'MangaUpdates', full, tone: 'accent' };
    case 'manga.anilist':
      return { namespaceLabel: 'AniList', full, tone: 'accent' };
    case 'manga.mal':
      return { namespaceLabel: 'MyAnimeList', full, tone: 'slate' };
    case 'manga.bangumi':
      return { namespaceLabel: 'Bangumi 条目', full, tone: 'jade' };
    case 'book.isbn':
      return { namespaceLabel: 'ISBN', full, tone: 'slate' };
    case 'manga.chapter':
      return { namespaceLabel: '漫画章节', full, tone: 'jade' };
    case 'manga.volume':
      return { namespaceLabel: '漫画单行本', full, tone: 'jade' };
    case 'gigaviewer.episode':
      return { namespaceLabel: '官方连载话', full, tone: 'accent' };
    case 'suwayomi.chapter':
      return { namespaceLabel: 'Suwayomi 章节', full, tone: 'jade' };
    case 'suwayomi.manga':
      return { namespaceLabel: 'Suwayomi 作品', full, tone: 'accent' };
    default:
      return { namespaceLabel: '跨站标识', full, tone: 'neutral' };
  }
}

export function formatMatchKind(kind: unknown): string {
  switch (kind) {
    case 'direct':
      return '直接命中强标识';
    case 'relay_only':
      return '仅含中转链接（未自动归并）';
    case 'text_only':
      return '纯文本线索（无强标识）';
    default:
      return typeof kind === 'string' && kind.trim() ? kind : '—';
  }
}

export function formatRatingClue(clue: unknown): string | null {
  if (clue === null || clue === undefined) return null;
  if (typeof clue === 'string') {
    const trimmed = clue.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (typeof clue === 'number' && Number.isFinite(clue)) {
    return `★ ${clue}`;
  }
  if (typeof clue === 'object' && !Array.isArray(clue)) {
    const obj = clue as Record<string, unknown>;
    const score = typeof obj.score === 'number' ? obj.score : null;
    const scale = typeof obj.scale === 'number' ? obj.scale : null;
    const votes = typeof obj.votes === 'number' ? obj.votes : null;
    if (score !== null && scale !== null) {
      const scoreText = Number.isInteger(score)
        ? String(score)
        : score.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
      const base = `★ ${scoreText}/${scale}`;
      return votes !== null && votes > 0 ? `${base}（${votes} 评）` : base;
    }
    if (typeof obj.raw === 'string' && obj.raw.trim()) {
      return obj.raw.trim();
    }
  }
  return null;
}

const METADATA_LABELS: Record<string, string> = {
  title: '标题',
  author: '作者',
  artist: '作者',
  creator: '创作者',
  circle: '社团',
  volume: '卷号',
  vol: '卷号',
  volumes: '总卷数',
  chapter: '章节',
  chapters: '总话数',
  chapter_title: '章节标题',
  edition: '版本',
  version: '版本',
  format: '形式',
  series: '系列',
  series_title: '所属连载',
  series_key: '连载标识',
  series_id: '连载 ID',
  volume_key: '卷标识',
  alternate_keys: '备用跨站标识',
  original_title: '原名',
  published_at: '发布时间',
  unit_kind: '发布单元',
  episode_id: '话 ID',
  scanlation_group: '汉化组 / 发布方',
  content_rating: '内容分级',
  isbn: 'ISBN',
  isbn13: 'ISBN-13',
  status: '连载状态',
  magazine: '连载杂志',
  language: '语言',
  lang: '语言',
  category: '分类',
  tag: '标签',
  tags: '标签',
  rating: '评分',
  score: '评分',
  rating_clues: '评分线索',
  votes: '评分数',
  rating_count: '评分数',
  review_count: '评分数',
  relay_urls: '中转链接',
  has_unresolved_relay: '含未解析中转链接',
  match_kind: '命中类型',
  source_kind: '查询来源类型',
  site: '站点',
  channel: '频道',
  channel_id: '频道 ID',
  message_id: '消息 ID',
  shelf: '书架',
  source: '来源',
  board: '榜单',
  kind: '类型',
  genres: '分类标签',
  genre_ids: '分类 ID',
  publisher: '出版方',
  maker: '制作商',
  studio: '厂牌',
  label: '发行商',
  director: '导演',
  actor: '演员',
  actors: '演员',
  actress: '女优',
  actresses: '女优',
  star: '演员',
  stars: '演员',
  code: '番号',
  cid: 'CID',
  gid: '画廊 ID',
  album_id: '本子 ID',
  floor: '分区',
  term: '周期',
  period: '周期',
  rank: '榜单名次',
  rank_position: '榜单名次',
  release_date: '发行日期',
  delivery_start_at: '配信日期',
  uploaded_at: '上传时间',
  uploader: '上传者',
  favorites: '收藏数',
  views: '浏览数',
  comments: '评论数',
  duration: '时长',
  runtime: '时长',
  pages: '页数',
  mirror: '镜像域名',
  has_magnet: '含磁链',
  has_subtitle: '含字幕',
  note: '备注',
  summary: '简介',
  url: '原始链接',
  page_url: '页面链接',
};

export function formatMetadataKey(key: string): string {
  return METADATA_LABELS[key.toLowerCase()] ?? key;
}

export function formatMetadataValue(value: unknown, key?: string): string {
  if (value === null || value === undefined) return '';
  const lowerKey = key?.toLowerCase();

  if (lowerKey === 'match_kind') {
    return formatMatchKind(value);
  }
  if (lowerKey === 'rating_clues' && Array.isArray(value)) {
    return value
      .map((item) => formatRatingClue(item))
      .filter((item): item is string => Boolean(item))
      .join(' · ');
  }

  if (Array.isArray(value)) {
    return value
      .map((item) => {
        const clue = formatRatingClue(item);
        if (clue && typeof item === 'object') return clue;
        return formatMetadataValue(item);
      })
      .filter(Boolean)
      .join('、');
  }
  if (typeof value === 'boolean') {
    return value ? '是' : '否';
  }
  if (typeof value === 'object') {
    const clue = formatRatingClue(value);
    if (clue) return clue;
    const entries = Object.entries(value as Record<string, unknown>)
      .map(([k, v]) => `${formatMetadataKey(k)}:${formatMetadataValue(v, k)}`)
      .filter(Boolean);
    return entries.join('，');
  }
  return String(value);
}

export interface MetadataChip {
  key: string;
  label: string;
  value: string;
}

export interface RelayUrlPreview {
  url: string;
  host: string;
  preview: string;
}

export interface WorkRankBadge {
  rank: number;
  sourceId: string;
  sourceName: string;
}

export interface SafePublicSourceLink {
  url: string;
  sourceId: string;
  sourceName: string;
  host: string;
}

/**
 * Strictly validates an existing `hit.metadata.url` for rendering a click-only
 * "打开原站" link. Only allows non-fictional public sources with an explicit
 * `allowed_hosts` allowlist, HTTPS protocol, no embedded credentials, no
 * non-default port, and an exact hostname match against `allowed_hosts`.
 * Never fabricates or concatenates URLs.
 */
export function getSafePublicSourceUrl(
  hit: Pick<WorkHitView, 'metadata'>,
  descriptor: SourceDescriptor | null | undefined,
): string | null {
  if (!descriptor) return null;
  if (descriptor.access !== 'public') return null;
  if (isFictionalSource(descriptor)) return null;
  if (
    !Array.isArray(descriptor.allowed_hosts) ||
    descriptor.allowed_hosts.length === 0
  ) {
    return null;
  }

  const raw = hit.metadata?.url;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'https:') return null;
  if (parsed.username !== '' || parsed.password !== '') return null;
  if (parsed.port !== '') return null;

  const hostname = parsed.hostname.toLowerCase();
  const isAllowed = descriptor.allowed_hosts.some(
    (h) => typeof h === 'string' && h.trim().toLowerCase() === hostname,
  );
  if (!isAllowed) return null;

  return parsed.toString();
}

export function extractSafePublicSourceLinks(
  work: WorkView,
  resolveDescriptor: (sourceId: string) => SourceDescriptor | null | undefined,
): SafePublicSourceLink[] {
  const links: SafePublicSourceLink[] = [];
  const seenUrls = new Set<string>();
  for (const hit of work.hits) {
    const safeUrl = getSafePublicSourceUrl(
      hit,
      resolveDescriptor(hit.source_id),
    );
    if (!safeUrl || seenUrls.has(safeUrl)) continue;
    seenUrls.add(safeUrl);
    let host = hit.source_id;
    try {
      host = new URL(safeUrl).hostname;
    } catch {
      host = hit.source_id;
    }
    links.push({
      url: safeUrl,
      sourceId: hit.source_id,
      sourceName: hit.source_name,
      host,
    });
  }
  return links;
}

export interface WorkDisplayMeta {
  distinctSourceCount: number;
  matchState: 'direct' | 'relay_only' | 'text_only' | 'none';
  ranks: WorkRankBadge[];
  tags: string[];
  ratingClues: string[];
  relayUrls: RelayUrlPreview[];
  chips: MetadataChip[];
}

const STRUCTURED_WORK_META_KEYS = new Set([
  'tags',
  'tag',
  'rating_clues',
  'rating',
  'score',
  'votes',
  'rating_count',
  'review_count',
  'rank',
  'rank_position',
  'url',
  'relay_urls',
  'has_unresolved_relay',
  'match_kind',
  'direct_matches',
]);

function parsePositiveRank(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw > 0) {
    return raw;
  }
  if (typeof raw === 'string') {
    const m = /^#?([1-9]\d{0,4})$/.exec(raw.trim());
    if (m?.[1]) {
      const num = Number(m[1]);
      if (Number.isSafeInteger(num) && num > 0) return num;
    }
  }
  return null;
}

function formatRelayUrlPreview(rawUrl: string): RelayUrlPreview {
  const trimmed = rawUrl.trim();
  try {
    const parsed = new URL(trimmed);
    const path = `${parsed.pathname}${parsed.search}`;
    const shortPath =
      path.length > 34 ? `${path.slice(0, 31)}…` : path === '/' ? '' : path;
    return {
      url: trimmed,
      host: parsed.hostname,
      preview: `${parsed.hostname}${shortPath}`,
    };
  } catch {
    return {
      url: trimmed,
      host: trimmed,
      preview: trimmed.length > 44 ? `${trimmed.slice(0, 41)}…` : trimmed,
    };
  }
}

export function extractWorkDisplayMeta(work: WorkView): WorkDisplayMeta {
  const distinctSources = new Set<string>();
  const ranks: WorkRankBadge[] = [];
  const seenRanks = new Set<string>();
  const tags: string[] = [];
  const seenTags = new Set<string>();
  const ratingClues: string[] = [];
  const seenRatings = new Set<string>();
  const relayUrls: RelayUrlPreview[] = [];
  const seenRelays = new Set<string>();

  let hasDirectFlag = work.keys.length > 0;
  let hasRelayOnlyFlag = false;
  let hasTextOnlyFlag = false;

  const chipValues = new Map<string, Set<string>>();
  const orderedChipKeys: string[] = [];

  const pushTag = (raw: unknown) => {
    if (typeof raw !== 'string') return;
    const cleaned = raw.trim().replace(/^#+/, '');
    if (!cleaned) return;
    const dedup = cleaned.toLowerCase();
    if (!seenTags.has(dedup)) {
      seenTags.add(dedup);
      tags.push(cleaned);
    }
  };

  const pushRating = (text: string | null) => {
    if (!text) return;
    const dedup = text.toLowerCase();
    if (!seenRatings.has(dedup)) {
      seenRatings.add(dedup);
      ratingClues.push(text);
    }
  };

  const pushRelay = (raw: unknown) => {
    if (typeof raw !== 'string') return;
    const trimmed = raw.trim();
    if (!trimmed || seenRelays.has(trimmed)) return;
    seenRelays.add(trimmed);
    relayUrls.push(formatRelayUrlPreview(trimmed));
  };

  for (const hit of work.hits) {
    distinctSources.add(hit.source_id);
    if (hit.key) {
      hasDirectFlag = true;
    }
    const meta = hit.metadata;
    if (!meta) continue;

    // Match kind
    if (meta.match_kind === 'direct') hasDirectFlag = true;
    if (meta.match_kind === 'relay_only') hasRelayOnlyFlag = true;
    if (meta.match_kind === 'text_only') hasTextOnlyFlag = true;
    if (meta.has_unresolved_relay === true) hasRelayOnlyFlag = true;

    // Ranking position (#1, #2, ...)
    const parsedRank = parsePositiveRank(meta.rank ?? meta.rank_position);
    if (parsedRank !== null) {
      const rankKey = `${hit.source_id}:${parsedRank}`;
      if (!seenRanks.has(rankKey)) {
        seenRanks.add(rankKey);
        ranks.push({
          rank: parsedRank,
          sourceId: hit.source_id,
          sourceName: hit.source_name,
        });
      }
    }

    // Tags
    if (Array.isArray(meta.tags)) {
      for (const t of meta.tags) pushTag(t);
    } else if (typeof meta.tags === 'string') {
      for (const part of meta.tags.split(/[,，、]+/)) pushTag(part);
    }
    if (typeof meta.tag === 'string') {
      pushTag(meta.tag);
    }

    // Rating clues (structured array or scalar rating/score)
    let hitHasExplicitClues = false;
    if (Array.isArray(meta.rating_clues)) {
      for (const item of meta.rating_clues) {
        const formatted = formatRatingClue(item);
        if (formatted) {
          hitHasExplicitClues = true;
          pushRating(formatted);
        }
      }
    }
    if (!hitHasExplicitClues) {
      const scalarScore = meta.rating ?? meta.score;
      if (
        (typeof scalarScore === 'number' && Number.isFinite(scalarScore)) ||
        (typeof scalarScore === 'string' && scalarScore.trim().length > 0)
      ) {
        const votesRaw = meta.rating_count ?? meta.review_count ?? meta.votes;
        const votesNum =
          typeof votesRaw === 'number' && Number.isFinite(votesRaw)
            ? votesRaw
            : null;
        const scoreStr = String(scalarScore).trim();
        const prefix = scoreStr.startsWith('★') || scoreStr.startsWith('⭐')
          ? scoreStr
          : `★ ${scoreStr}`;
        pushRating(
          votesNum !== null && votesNum > 0
            ? `${prefix}（${votesNum} 评）`
            : prefix,
        );
      }
    }

    // Relay URLs
    if (Array.isArray(meta.relay_urls)) {
      for (const u of meta.relay_urls) pushRelay(u);
    } else if (typeof meta.relay_urls === 'string') {
      pushRelay(meta.relay_urls);
    }

    // Remaining general chips
    for (const [k, v] of Object.entries(meta)) {
      if (STRUCTURED_WORK_META_KEYS.has(k.toLowerCase())) continue;
      const formatted = formatMetadataValue(v, k).trim();
      if (!formatted) continue;
      if (!chipValues.has(k)) {
        chipValues.set(k, new Set());
        orderedChipKeys.push(k);
      }
      chipValues.get(k)!.add(formatted);
    }
  }

  let matchState: WorkDisplayMeta['matchState'] = 'none';
  if (hasDirectFlag) {
    matchState = 'direct';
  } else if (hasRelayOnlyFlag || relayUrls.length > 0) {
    matchState = 'relay_only';
  } else if (hasTextOnlyFlag) {
    matchState = 'text_only';
  }

  const chips: MetadataChip[] = orderedChipKeys.map((key) => ({
    key,
    label: formatMetadataKey(key),
    value: Array.from(chipValues.get(key)!).join(' / '),
  }));

  return {
    distinctSourceCount: distinctSources.size,
    matchState,
    ranks,
    tags,
    ratingClues,
    relayUrls,
    chips,
  };
}

export function extractWorkMetadataChips(work: WorkView): MetadataChip[] {
  return extractWorkDisplayMeta(work).chips;
}

export function formatQueryParamsSummary(
  params: Record<string, unknown>,
  queryDescriptor?: QueryKindDescriptor | null,
): Array<{ key: string; label: string; value: string }> {
  const fieldMap = new Map(
    (queryDescriptor?.fields ?? []).map((field) => [field.key, field]),
  );
  const entries: Array<{ key: string; label: string; value: string }> = [];

  for (const [key, raw] of Object.entries(params ?? {})) {
    if (raw === undefined || raw === null || raw === '') continue;
    const field = fieldMap.get(key);
    let displayValue = formatMetadataValue(raw, key);
    if (field?.type === 'select' && field.options) {
      const opt = field.options.find((o) => o.value === String(raw));
      if (opt) displayValue = opt.label;
    } else if (field?.type === 'boolean') {
      displayValue = raw ? '开启' : '关闭';
    }
    entries.push({
      key,
      label: field?.label ?? key,
      value: displayValue,
    });
  }

  return entries;
}

export interface DerivedQueryStatus {
  code:
    | 'running'
    | 'source_paused'
    | 'auth_required'
    | 'confirmation_required'
    | 'rate_limited'
    | 'failed'
    | 'baseline_pending'
    | 'ok';
  label: string;
  tone: 'accent' | 'neutral' | 'coral' | 'amber' | 'danger' | 'jade';
}

export function deriveQueryStatus(
  query: QueryView,
  now: number,
  activeQueryIds: ReadonlySet<number>,
): DerivedQueryStatus {
  if (
    activeQueryIds.has(query.id) ||
    query.last_refresh?.status === 'running'
  ) {
    return { code: 'running', label: '刷新中', tone: 'accent' };
  }
  if (query.source_paused) {
    return { code: 'source_paused', label: '来源已暂停', tone: 'neutral' };
  }
  if (query.auth_status === 'auth_required') {
    return { code: 'auth_required', label: '需重新授权', tone: 'coral' };
  }
  if (query.auth_status === 'confirmation_required') {
    return {
      code: 'confirmation_required',
      label: '需人工确认',
      tone: 'amber',
    };
  }
  if (query.effective_not_before !== null && query.effective_not_before > now) {
    return { code: 'rate_limited', label: '限流等待中', tone: 'amber' };
  }
  if (query.last_refresh?.status === 'failed') {
    return {
      code: 'failed',
      label: query.last_refresh.batches > 0 ? '部分失败' : '上次失败',
      tone: 'danger',
    };
  }
  if (query.last_refresh?.status === 'interrupted') {
    return {
      code: 'failed',
      label: query.last_refresh.batches > 0 ? '部分中断' : '上次中断',
      tone: 'amber',
    };
  }
  if (query.is_baseline_pending || query.last_success_at === null) {
    return { code: 'baseline_pending', label: '待建基线', tone: 'neutral' };
  }
  return { code: 'ok', label: '正常', tone: 'jade' };
}
