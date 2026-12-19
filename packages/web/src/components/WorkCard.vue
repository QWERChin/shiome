<script setup lang="ts">
import { computed, ref } from 'vue';
import type {
  SourceDescriptor,
  WorkHitView,
  WorkView,
} from '@shiome/shared';
import {
  AlertTriangle,
  Calendar,
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  ExternalLink,
  GitCompareArrows,
  Hash,
  Layers,
  Link2,
  RotateCcw,
  Star,
  Tag,
  Trophy,
} from 'lucide-vue-next';
import {
  extractSafePublicSourceLinks,
  extractWorkDisplayMeta,
  formatMatchKind,
  formatMetadataKey,
  formatMetadataValue,
  formatRelativeTime,
  formatTimestamp,
  formatWorkKeyBadge,
  getSafePublicSourceUrl,
} from '../utils/format';

const MAX_INLINE_TAGS = 10;

const props = defineProps<{
  work: WorkView;
  now: number;
  busy?: boolean;
  activeSubscriptionId?: number | null;
  sourceDescriptors?: ReadonlyMap<string, SourceDescriptor>;
}>();

const emit = defineEmits<{
  toggleRead: [work: WorkView];
  openReviews: [];
  selectSubscription: [subscriptionId: number];
}>();

const expanded = ref(false);

const displayMeta = computed(() => extractWorkDisplayMeta(props.work));

const publicSourceLinks = computed(() =>
  extractSafePublicSourceLinks(props.work, (sourceId) =>
    props.sourceDescriptors?.get(sourceId),
  ),
);

function getHitPublicSourceUrl(hit: WorkHitView): string | null {
  return getSafePublicSourceUrl(
    hit,
    props.sourceDescriptors?.get(hit.source_id),
  );
}

const visibleTags = computed(() =>
  displayMeta.value.tags.slice(0, MAX_INLINE_TAGS),
);
const hiddenTagCount = computed(() =>
  Math.max(0, displayMeta.value.tags.length - MAX_INLINE_TAGS),
);

const workKeyBadges = computed(() =>
  props.work.keys.map((k) => ({
    key: k,
    badge: formatWorkKeyBadge(k),
  })),
);

const hitReasonBadges = computed(() => {
  const seen = new Set<string>();
  const list: Array<{
    key: string;
    sourceId: string;
    sourceName: string;
    subscriptionId: number;
    subscriptionName: string;
    count: number;
  }> = [];

  for (const hit of props.work.hits) {
    const k = `${hit.source_id}::${hit.subscription_id}`;
    if (seen.has(k)) {
      const existing = list.find((item) => item.key === k);
      if (existing) existing.count += 1;
      continue;
    }
    seen.add(k);
    list.push({
      key: k,
      sourceId: hit.source_id,
      sourceName: hit.source_name,
      subscriptionId: hit.subscription_id,
      subscriptionName: hit.subscription_name,
      count: 1,
    });
  }
  return list;
});

const publishedDates = computed(() => {
  const seen = new Set<string>();
  const dates: Array<{ sourceName: string; published: string }> = [];
  for (const hit of props.work.hits) {
    if (!hit.entry_published) continue;
    const key = `${hit.source_name}|${hit.entry_published}`;
    if (seen.has(key)) continue;
    seen.add(key);
    dates.push({
      sourceName: hit.source_name,
      published: hit.entry_published,
    });
  }
  return dates;
});

const isRead = computed(() => props.work.read_at !== null);
const isUnread = computed(() => props.work.is_unread);
</script>

<template>
  <article
    class="work-card card"
    :class="{
      'is-unread': isUnread,
      'is-baseline': work.baseline && !isRead,
      'is-read': isRead,
    }"
  >
    <div class="work-main">
      <div class="work-header-row">
        <div class="work-title-wrap">
          <span
            v-if="isUnread"
            class="unread-dot"
            title="未读新增作品"
            aria-label="未读"
          />
          <span
            v-for="r in displayMeta.ranks"
            :key="`rank-${r.sourceId}-${r.rank}`"
            class="badge badge-rank mono"
            :title="`${r.sourceName} 榜单第 ${r.rank} 名`"
          >
            <Trophy :size="11" />
            <span>
              {{
                displayMeta.ranks.length > 1
                  ? `${r.sourceName} #${r.rank}`
                  : `#${r.rank}`
              }}
            </span>
          </span>
          <h3 class="work-title">{{ work.title }}</h3>
          <span v-if="work.baseline" class="badge badge-neutral">
            基线存量
          </span>
          <span v-if="isRead" class="badge badge-jade">
            已读
          </span>
          <span
            v-if="displayMeta.distinctSourceCount >= 2"
            class="badge badge-accent"
            title="同一作品命中多个来源，已自动去重并共享已读状态"
          >
            <Layers :size="11" />
            <span>多来源命中（{{ displayMeta.distinctSourceCount }} 站）</span>
          </span>
          <span
            v-if="displayMeta.matchState === 'direct'"
            class="badge badge-jade"
            title="已提取可跨站归并的强标识"
          >
            <Link2 :size="11" />
            <span>直接命中强标识</span>
          </span>
          <span
            v-else-if="displayMeta.matchState === 'relay_only'"
            class="badge badge-amber"
            title="消息仅包含中转链接（如 telegra.ph），未自动归并为跨站强标识"
          >
            <AlertTriangle :size="11" />
            <span>仅含中转链接（未自动归并）</span>
          </span>
          <span
            v-else-if="displayMeta.matchState === 'text_only'"
            class="badge badge-neutral"
            title="仅含纯文本信息，未识别到跨站强标识"
          >
            <span>纯文本线索</span>
          </span>
        </div>

        <div class="work-actions">
          <a
            v-for="link in publicSourceLinks"
            :key="link.url"
            :href="link.url"
            target="_blank"
            rel="noopener noreferrer"
            class="btn btn-secondary btn-sm external-link-btn"
            :title="`在新标签页打开 ${link.sourceName} 原站页面（${link.host}）`"
          >
            <ExternalLink :size="13" />
            <span>
              {{
                publicSourceLinks.length > 1
                  ? `打开原站 · ${link.sourceName}`
                  : '打开原站'
              }}
            </span>
          </a>

          <button
            type="button"
            class="btn btn-sm"
            :class="isRead ? 'btn-ghost' : 'btn-soft-accent'"
            :disabled="busy"
            @click="emit('toggleRead', work)"
          >
            <RotateCcw v-if="isRead" :size="14" />
            <Check v-else :size="14" />
            <span>{{ isRead ? '标为未读' : '标为已读' }}</span>
          </button>
        </div>
      </div>

      <!-- Cross-site Strong Identifier Badges -->
      <div v-if="workKeyBadges.length > 0" class="strong-keys-row">
        <span
          v-for="item in workKeyBadges"
          :key="item.badge.full"
          class="strong-key-badge"
          :class="`tone-${item.badge.tone}`"
          :title="`已确认跨站强标识：${item.badge.full}`"
        >
          <Hash :size="11" />
          <span class="sk-ns">{{ item.badge.namespaceLabel }}</span>
          <span class="sk-val mono">{{ item.badge.full }}</span>
        </span>
      </div>

      <!-- Rating Clues & Tags -->
      <div
        v-if="displayMeta.ratingClues.length > 0 || displayMeta.tags.length > 0"
        class="clues-tags-row"
      >
        <span
          v-for="clue in displayMeta.ratingClues"
          :key="`rating-${clue}`"
          class="rating-clue-pill"
          title="提取到的评分线索"
        >
          <Star :size="11" />
          <span>{{ clue }}</span>
        </span>

        <span
          v-for="tag in visibleTags"
          :key="`tag-${tag}`"
          class="topic-tag-pill"
        >
          <Tag :size="10" />
          <span>{{ tag }}</span>
        </span>

        <button
          v-if="hiddenTagCount > 0"
          type="button"
          class="tag-more-btn"
          @click="expanded = true"
        >
          +{{ hiddenTagCount }} 个标签
        </button>
      </div>

      <!-- Relay URLs Notice (Strictly separated from direct strong keys; never auto-fetched) -->
      <div
        v-if="displayMeta.relayUrls.length > 0"
        class="relay-notice-row"
        :class="
          displayMeta.matchState === 'relay_only'
            ? 'is-relay-only'
            : 'is-secondary-relay'
        "
      >
        <AlertTriangle
          v-if="displayMeta.matchState === 'relay_only'"
          :size="13"
          style="flex-shrink: 0"
        />
        <Link2 v-else :size="13" style="flex-shrink: 0" />
        <span class="relay-label">
          {{
            displayMeta.matchState === 'relay_only'
              ? '仅含中转链接（未自动归并，不自动抓取跳转页）：'
              : '附带中转链接（仅作线索展示，未参与归并）：'
          }}
        </span>
        <span
          v-for="relay in displayMeta.relayUrls"
          :key="relay.url"
          class="relay-url-pill mono"
          :title="relay.url"
        >
          {{ relay.preview }}
        </span>
      </div>

      <!-- General Merged Metadata Chips -->
      <div v-if="displayMeta.chips.length > 0" class="meta-chips">
        <span
          v-for="chip in displayMeta.chips"
          :key="chip.key"
          class="meta-chip"
        >
          <span class="meta-chip-label">{{ chip.label }}</span>
          <span class="meta-chip-value">{{ chip.value }}</span>
        </span>
      </div>

      <!-- Hit Reasons (ALL sources & subscriptions, even when filtered) -->
      <div class="hits-row">
        <span class="hits-label">命中原因</span>
        <div class="hits-badges">
          <button
            v-for="reason in hitReasonBadges"
            :key="reason.key"
            type="button"
            class="hit-reason-badge"
            :class="{
              'is-highlighted': activeSubscriptionId === reason.subscriptionId,
            }"
            :title="`按订阅「${reason.subscriptionName}」筛选`"
            @click="emit('selectSubscription', reason.subscriptionId)"
          >
            <span class="hit-source">{{ reason.sourceName }}</span>
            <span class="hit-sep">·</span>
            <span class="hit-sub">{{ reason.subscriptionName }}</span>
            <span v-if="reason.count > 1" class="hit-count mono">
              ×{{ reason.count }}
            </span>
          </button>
        </div>
      </div>

      <!-- Timestamps and Review / Evidence Actions -->
      <div class="work-footer-meta">
        <div class="meta-line">
          <span class="meta-item" :title="formatTimestamp(work.first_seen_at)">
            <Clock :size="13" />
            <span>首次发现</span>
            <span class="mono">{{ formatTimestamp(work.first_seen_at) }}</span>
            <span class="meta-rel">({{ formatRelativeTime(work.first_seen_at, now) }})</span>
          </span>

          <span
            v-for="pd in publishedDates"
            :key="`${pd.sourceName}-${pd.published}`"
            class="meta-item"
          >
            <Calendar :size="13" />
            <span>{{ pd.sourceName }}原站日期</span>
            <span class="mono">{{ pd.published }}</span>
          </span>
        </div>

        <div class="meta-right-actions">
          <button
            v-if="work.pending_review_count > 0"
            type="button"
            class="review-hint-btn"
            @click="emit('openReviews')"
          >
            <GitCompareArrows :size="13" />
            <span>存在同名候选（{{ work.pending_review_count }}）· 去核对</span>
          </button>

          <button
            type="button"
            class="evidence-toggle-btn"
            :aria-expanded="expanded"
            @click="expanded = !expanded"
          >
            <Layers :size="13" />
            <span>命中证据（{{ work.hits.length }}）</span>
            <ChevronUp v-if="expanded" :size="14" />
            <ChevronDown v-else :size="14" />
          </button>
        </div>
      </div>
    </div>

    <!-- Expandable Hit Evidence Drawer -->
    <div v-if="expanded" class="evidence-drawer">
      <div class="evidence-header">
        <span>作品引用与来源条目证据</span>
        <span class="mono">作品 #{{ work.id }}</span>
      </div>
      <div class="evidence-list">
        <div
          v-for="hit in work.hits"
          :key="`${hit.query_id}-${hit.ref_id}`"
          class="evidence-item"
        >
          <div class="evidence-item-top">
            <div class="evidence-origin">
              <span class="badge badge-accent">{{ hit.source_name }}</span>
              <span class="evidence-sub">{{ hit.subscription_name }}</span>
              <span class="evidence-kind mono">{{ hit.query_kind }}</span>
              <span
                v-if="hit.metadata?.match_kind"
                class="badge"
                :class="
                  hit.metadata.match_kind === 'direct'
                    ? 'badge-jade'
                    : hit.metadata.match_kind === 'relay_only'
                      ? 'badge-amber'
                      : 'badge-neutral'
                "
              >
                {{ formatMatchKind(hit.metadata.match_kind) }}
              </span>
            </div>
            <div class="evidence-item-right">
              <a
                v-if="getHitPublicSourceUrl(hit)"
                :href="getHitPublicSourceUrl(hit)!"
                target="_blank"
                rel="noopener noreferrer"
                class="evidence-open-link"
                :title="`在新标签页打开 ${hit.source_name} 原站页面`"
              >
                <ExternalLink :size="12" />
                <span>打开原站</span>
              </a>
              <span class="evidence-time mono" :title="formatTimestamp(hit.first_hit_at)">
                首次命中 {{ formatTimestamp(hit.first_hit_at) }}
              </span>
            </div>
          </div>

          <div class="evidence-grid">
            <div class="evidence-kv">
              <span class="ek">来源条目 ID</span>
              <span class="ev mono">{{ hit.entry_remote_id }}</span>
            </div>
            <div class="evidence-kv">
              <span class="ek">作品引用 ID</span>
              <span class="ev mono">{{ hit.ref_local_id }}</span>
            </div>
            <div class="evidence-kv">
              <span class="ek">引用标题</span>
              <span class="ev">{{ hit.title }}</span>
            </div>
            <div v-if="hit.entry_published" class="evidence-kv">
              <span class="ek">原站日期</span>
              <span class="ev mono">{{ hit.entry_published }}</span>
            </div>
            <div v-if="hit.key" class="evidence-kv">
              <span class="ek">引用强标识</span>
              <span class="ev mono">
                {{ formatWorkKeyBadge(hit.key).namespaceLabel }} ·
                {{ hit.key.namespace }}:{{ hit.key.value }}
              </span>
            </div>
          </div>

          <div
            v-if="hit.metadata && Object.keys(hit.metadata).length > 0"
            class="evidence-metadata"
          >
            <span
              v-for="(val, k) in hit.metadata"
              :key="k"
              class="evidence-meta-tag"
            >
              <strong>{{ formatMetadataKey(String(k)) }}：</strong>{{ formatMetadataValue(val, String(k)) }}
            </span>
          </div>
        </div>
      </div>
    </div>
  </article>
</template>

<style scoped>
.work-card {
  position: relative;
  overflow: hidden;
  transition: border-color 0.15s ease, box-shadow 0.15s ease,
    background-color 0.15s ease;
}

.work-card.is-unread {
  border-color: #c2dce3;
  border-left: 4px solid var(--coral);
  box-shadow: var(--shadow-sm);
}

.work-card.is-unread:hover {
  border-color: var(--accent-border);
  border-left-color: var(--coral);
}

.work-card.is-baseline {
  border-left: 4px solid #c6d3e0;
  background: #fbfcfd;
}

.work-card.is-read {
  background: #f9fbfd;
  border-color: #e3eaf1;
}

.work-card.is-read .work-title {
  color: var(--ink-muted);
  font-weight: 600;
}

.work-main {
  padding: 16px 18px 14px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.work-header-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 14px;
}

.work-title-wrap {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 7px;
  min-width: 0;
}

.unread-dot {
  width: 9px;
  height: 9px;
  border-radius: 50%;
  background: var(--coral);
  box-shadow: 0 0 0 3px rgba(217, 88, 48, 0.16);
  flex-shrink: 0;
}

.work-title {
  margin: 0;
  font-size: 16px;
  font-weight: 700;
  color: var(--ink-deep);
  line-height: 1.38;
  word-break: break-word;
}

.work-actions {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 6px;
}

.external-link-btn {
  text-decoration: none;
}

.external-link-btn:hover {
  text-decoration: none;
}

.badge-rank {
  background: #fef6e6;
  color: #8f5200;
  border-color: #efca7d;
  font-weight: 700;
}

/* Strong Cross-Site Keys */
.strong-keys-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.strong-key-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: var(--radius-xs);
  border: 1px solid var(--border);
  background: #eef3f8;
  color: var(--ink-slate);
  font-size: 12px;
}

.strong-key-badge.tone-jade {
  background: var(--jade-soft);
  border-color: var(--jade-border);
  color: #0f5a42;
}

.strong-key-badge.tone-accent {
  background: var(--accent-soft);
  border-color: var(--accent-border);
  color: var(--accent-hover);
}

.strong-key-badge.tone-slate {
  background: #e8eef5;
  border-color: #c5d4e3;
  color: #24425c;
}

.strong-key-badge.tone-coral {
  background: var(--coral-soft);
  border-color: var(--coral-border);
  color: var(--coral-hover);
}

.sk-ns {
  font-weight: 600;
}

.sk-val {
  font-size: 11.5px;
  opacity: 0.92;
}

/* Rating Clues & Tags */
.clues-tags-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.rating-clue-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: var(--radius-pill);
  background: var(--amber-soft);
  border: 1px solid var(--amber-border);
  color: #8f5802;
  font-size: 12px;
  font-weight: 600;
}

.topic-tag-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: var(--radius-pill);
  background: var(--surface-muted);
  border: 1px solid var(--border);
  color: var(--ink-slate);
  font-size: 11.5px;
}

.tag-more-btn {
  border: 1px dashed var(--border-strong);
  background: transparent;
  color: var(--ink-muted);
  padding: 1px 8px;
  border-radius: var(--radius-pill);
  font-size: 11.5px;
}

.tag-more-btn:hover {
  border-color: var(--accent);
  color: var(--accent-hover);
}

/* Relay Notice Row */
.relay-notice-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  padding: 7px 10px;
  border-radius: var(--radius-sm);
  font-size: 12px;
  line-height: 1.45;
}

.relay-notice-row.is-relay-only {
  background: var(--amber-soft);
  border: 1px solid var(--amber-border);
  color: #7c4d03;
}

.relay-notice-row.is-secondary-relay {
  background: var(--surface-muted);
  border: 1px dashed var(--border-strong);
  color: var(--ink-muted);
}

.relay-label {
  font-weight: 600;
}

.relay-url-pill {
  font-size: 11.5px;
  padding: 1px 7px;
  border-radius: var(--radius-xs);
  background: rgba(255, 255, 255, 0.8);
  border: 1px solid rgba(14, 34, 53, 0.14);
  color: var(--ink-deep);
  word-break: break-all;
}

.meta-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.meta-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 9px;
  border-radius: var(--radius-xs);
  background: var(--surface-muted);
  border: 1px solid var(--border);
  font-size: 12.5px;
}

.meta-chip-label {
  color: var(--ink-subtle);
  font-weight: 500;
}

.meta-chip-value {
  color: var(--ink-slate);
  font-weight: 600;
}

.hits-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.hits-label {
  font-size: 12px;
  color: var(--ink-subtle);
  font-weight: 500;
}

.hits-badges {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.hit-reason-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 9px;
  border-radius: var(--radius-pill);
  border: 1px solid var(--accent-border);
  background: var(--accent-soft);
  color: var(--ink-slate);
  font-size: 12px;
  transition: background-color 0.14s ease, border-color 0.14s ease;
}

.hit-reason-badge:hover {
  background: #d6eef3;
  border-color: var(--accent);
}

.hit-reason-badge.is-highlighted {
  background: var(--accent);
  border-color: var(--accent);
  color: #ffffff;
}

.hit-reason-badge.is-highlighted .hit-source,
.hit-reason-badge.is-highlighted .hit-sep,
.hit-reason-badge.is-highlighted .hit-sub,
.hit-reason-badge.is-highlighted .hit-count {
  color: #ffffff;
}

.hit-source {
  font-weight: 600;
  color: var(--accent-hover);
}

.hit-sep {
  color: var(--ink-subtle);
}

.hit-sub {
  color: var(--ink-deep);
}

.hit-count {
  font-size: 11px;
  color: var(--ink-muted);
}

.work-footer-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
  padding-top: 8px;
  border-top: 1px solid #edf2f6;
}

.meta-line {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 12px;
  font-size: 12px;
  color: var(--ink-muted);
}

.meta-item {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.meta-rel {
  color: var(--ink-subtle);
}

.meta-right-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
}

.review-hint-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  border: 1px solid var(--amber-border);
  background: var(--amber-soft);
  color: #8f5802;
  padding: 3px 9px;
  border-radius: var(--radius-pill);
  font-size: 12px;
  font-weight: 500;
}

.review-hint-btn:hover {
  background: #fdeac3;
}

.evidence-toggle-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  border: none;
  background: transparent;
  color: var(--ink-muted);
  padding: 3px 6px;
  border-radius: var(--radius-xs);
  font-size: 12px;
  font-weight: 500;
}

.evidence-toggle-btn:hover {
  background: var(--canvas-subtle);
  color: var(--ink-deep);
}

/* Evidence Drawer */
.evidence-drawer {
  background: var(--surface-muted);
  border-top: 1px solid var(--border);
  padding: 12px 18px 16px;
}

.evidence-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 12px;
  font-weight: 600;
  color: var(--ink-muted);
  margin-bottom: 10px;
}

.evidence-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.evidence-item {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.evidence-item-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
}

.evidence-origin {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.evidence-sub {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--ink-deep);
}

.evidence-kind {
  font-size: 11.5px;
  color: var(--ink-subtle);
  background: var(--canvas-subtle);
  padding: 1px 6px;
  border-radius: var(--radius-xs);
}

.evidence-item-right {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.evidence-open-link {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: var(--radius-xs);
  border: 1px solid var(--accent-border);
  background: var(--accent-soft);
  color: var(--accent-hover);
  font-size: 11.5px;
  font-weight: 600;
  text-decoration: none;
}

.evidence-open-link:hover {
  background: #d5ecf1;
  text-decoration: none;
}

.evidence-time {
  font-size: 11.5px;
  color: var(--ink-subtle);
}

.evidence-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
  gap: 6px 14px;
}

.evidence-kv {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}

.ek {
  font-size: 11px;
  color: var(--ink-subtle);
}

.ev {
  font-size: 12.5px;
  color: var(--ink-deep);
  word-break: break-all;
}

.evidence-metadata {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  padding-top: 6px;
  border-top: 1px dashed var(--border);
}

.evidence-meta-tag {
  font-size: 12px;
  color: var(--ink-muted);
  background: var(--surface-muted);
  padding: 2px 7px;
  border-radius: var(--radius-xs);
  word-break: break-word;
}

.evidence-meta-tag strong {
  color: var(--ink-slate);
  font-weight: 600;
}

@media (max-width: 640px) {
  .work-header-row {
    flex-direction: column;
    align-items: stretch;
  }

  .work-actions {
    display: flex;
    justify-content: flex-end;
  }
}
</style>
