<script setup lang="ts">
import { computed } from 'vue';
import type { SourceView } from '@shiome/shared';
import {
  AlertTriangle,
  ChevronRight,
  Clock,
  FlaskConical,
  Globe,
  Info,
  KeyRound,
  Lock,
  Pause,
  Play,
  Plus,
  Shield,
} from 'lucide-vue-next';
import {
  formatAuthStatus,
  formatFutureCountdown,
  formatProcessModel,
  formatProcessState,
  formatSourceAccess,
  formatSourceCategory,
  formatTimestamp,
  isFictionalSource,
} from '../utils/format';

const props = defineProps<{
  source: SourceView;
  now: number;
  busy: boolean;
  authRestricted: boolean;
}>();

const emit = defineEmits<{
  togglePaused: [source: SourceView];
  openAuth: [sourceId: string, accountRef?: string];
  createSubscription: [sourceId: string, kind: string];
}>();

const isFictional = computed(() => isFictionalSource(props.source.descriptor));
const categoryBadge = computed(() =>
  formatSourceCategory(props.source.descriptor),
);
const allowedHosts = computed(() => props.source.descriptor.allowed_hosts ?? []);
const processStateBadge = computed(() =>
  formatProcessState(props.source.process_state),
);
</script>

<template>
  <article
    class="card source-card"
    :class="{
      'is-paused': source.paused,
      'is-fictional': isFictional,
    }"
  >
    <!-- Compact Header: Name + Category + Pause/Resume -->
    <div class="source-top">
      <div class="source-title-block">
        <div class="source-name-row">
          <h3 class="source-name">{{ source.descriptor.name }}</h3>
          <span class="badge" :class="`badge-${categoryBadge.tone}`">
            <FlaskConical v-if="isFictional" :size="11" />
            <span>{{ categoryBadge.label }}</span>
          </span>
          <span v-if="source.paused" class="badge badge-amber">
            已暂停
          </span>
        </div>
      </div>

      <button
        type="button"
        class="btn btn-xs source-pause-btn"
        :class="source.paused ? 'btn-soft-jade' : 'btn-secondary'"
        :disabled="busy"
        @click="emit('togglePaused', source)"
      >
        <Play v-if="source.paused" :size="12" />
        <Pause v-else :size="12" />
        <span>{{ source.paused ? '恢复' : '暂停' }}</span>
      </button>
    </div>

    <!-- Compact Operational Status Badges -->
    <div class="source-badges">
      <span
        class="badge"
        :class="
          source.descriptor.access === 'account'
            ? 'badge-accent'
            : 'badge-neutral'
        "
      >
        <Lock v-if="source.descriptor.access === 'account'" :size="11" />
        <Globe v-else :size="11" />
        <span>{{ formatSourceAccess(source.descriptor.access) }}</span>
      </span>

      <span class="badge badge-neutral">
        {{ formatProcessModel(source.descriptor.processModel) }}
      </span>

      <span class="badge" :class="`badge-${processStateBadge.tone}`">
        进程：{{ processStateBadge.label }}
      </span>

      <span
        class="badge badge-neutral mono"
        :title="`关联订阅 ${source.subscription_count} · 活跃查询 ${source.active_query_count}/${source.query_count}`"
      >
        {{ source.subscription_count }} 订阅 · {{ source.active_query_count }} 活跃
      </span>
    </div>

    <!-- Urgent Source-wide Rate Limit Banner (only when active) -->
    <div
      v-if="source.not_before !== null && source.not_before > now"
      class="callout callout-amber compact-callout"
    >
      <Clock :size="14" style="flex-shrink: 0; margin-top: 2px" />
      <div>
        <strong>限流等待中</strong>：预计
        <span class="mono">{{ formatTimestamp(source.not_before) }}</span>
        解除（{{ formatFutureCountdown(source.not_before, now) }}）。
      </div>
    </div>

    <!-- Primary Action: Clickable Query Kinds to Open Pre-filled New Subscription Modal -->
    <div class="kinds-block">
      <div class="kinds-header">
        <span class="block-label">选择查询类型新建订阅</span>
      </div>
      <div class="kinds-actions">
        <button
          v-for="qKind in source.descriptor.queries"
          :key="qKind.kind"
          type="button"
          class="kind-action-btn"
          :title="
            qKind.description
              ? `${qKind.label}：${qKind.description}（点击打开预选的新建订阅表单）`
              : `点击以「${source.descriptor.name} · ${qKind.label}」预选打开新建订阅表单`
          "
          @click="emit('createSubscription', source.descriptor.id, qKind.kind)"
        >
          <Plus :size="13" class="kind-plus-icon" />
          <span class="kind-btn-label">{{ qKind.label }}</span>
        </button>
      </div>
    </div>

    <!-- Compact Account Section (account sources only) -->
    <div
      v-if="source.descriptor.access === 'account'"
      class="accounts-block"
    >
      <div class="accounts-header">
        <div class="accounts-title-wrap">
          <span class="block-label">
            来源账号（{{ source.accounts.length }}）
          </span>
          <span
            v-if="authRestricted"
            class="badge badge-amber auth-restricted-badge"
          >
            <Lock :size="10" />
            <span>非私网禁止授权</span>
          </span>
        </div>

        <button
          type="button"
          class="btn btn-xs"
          :class="authRestricted ? 'btn-secondary' : 'btn-soft-accent'"
          @click="emit('openAuth', source.descriptor.id)"
        >
          <Lock v-if="authRestricted" :size="11" />
          <KeyRound v-else :size="11" />
          <span>{{ authRestricted ? '授权说明' : '授权账号' }}</span>
        </button>
      </div>

      <div v-if="source.accounts.length === 0" class="accounts-empty-inline">
        {{
          authRestricted
            ? '尚未配置账号；当前连接不在允许授权的私网范围内，请改用本机、局域网或 Tailscale 私网连接完成授权。'
            : '尚未配置账号，点击右侧「授权账号」完成独立登录后即可在订阅中使用。'
        }}
      </div>

      <div v-else class="accounts-list">
        <div
          v-for="acc in source.accounts"
          :key="acc.account_ref"
          class="account-row"
        >
          <div class="account-info">
            <div class="account-id-line">
              <KeyRound :size="12" class="acc-icon" />
              <span class="mono account-ref">{{ acc.account_ref }}</span>
              <span
                class="badge"
                :class="`badge-${formatAuthStatus(acc.auth_status).tone}`"
              >
                {{ formatAuthStatus(acc.auth_status).label }}
              </span>
            </div>

            <div
              v-if="acc.not_before !== null && acc.not_before > now"
              class="account-limit-note"
            >
              <AlertTriangle :size="12" />
              <span>
                限流至
                <span class="mono">{{ formatTimestamp(acc.not_before) }}</span>
                （{{ formatFutureCountdown(acc.not_before, now) }}）
              </span>
            </div>

            <div
              v-if="
                acc.active_auth_session &&
                (acc.active_auth_session.status === 'pending_input' ||
                  acc.active_auth_session.status === 'confirmation_required')
              "
              class="account-session-note"
            >
              存在进行中的授权会话
            </div>
          </div>

          <button
            type="button"
            class="btn btn-xs"
            :class="
              authRestricted
                ? 'btn-secondary'
                : acc.auth_status === 'ready'
                  ? 'btn-secondary'
                  : 'btn-soft-amber'
            "
            @click="emit('openAuth', source.descriptor.id, acc.account_ref)"
          >
            <Lock v-if="authRestricted" :size="11" />
            <KeyRound v-else :size="11" />
            <span>
              {{
                authRestricted
                  ? '授权受限'
                  : acc.active_auth_session &&
                      (acc.active_auth_session.status === 'pending_input' ||
                        acc.active_auth_session.status ===
                          'confirmation_required')
                    ? '继续授权'
                    : acc.auth_status === 'ready'
                      ? '重新授权'
                      : '去授权'
              }}
            </span>
          </button>
        </div>
      </div>
    </div>

    <!-- Collapsible Secondary Technical Details -->
    <details class="source-details">
      <summary class="source-details-summary">
        <ChevronRight :size="14" class="details-chevron" />
        <span>详情与说明</span>
        <span class="details-preview mono">
          {{ source.descriptor.id }}
          <template v-if="allowedHosts.length > 0">
            · {{ allowedHosts[0] }}<template v-if="allowedHosts.length > 1"> +{{ allowedHosts.length - 1 }}</template>
          </template>
          <template v-else-if="isFictional">
            · 离线模拟
          </template>
        </span>
      </summary>

      <div class="source-details-body">
        <p class="detail-desc">{{ source.descriptor.description }}</p>

        <div class="detail-row">
          <span class="detail-k">来源 ID</span>
          <span class="detail-v mono">{{ source.descriptor.id }}</span>
        </div>

        <div class="detail-row">
          <span class="detail-k">统计计数</span>
          <span class="detail-v mono">
            订阅 {{ source.subscription_count }} · 总查询 {{ source.query_count }} · 活跃 {{ source.active_query_count }}
          </span>
        </div>

        <div v-if="allowedHosts.length > 0" class="detail-hosts">
          <div class="detail-k-line">
            <Shield :size="12" />
            <span>固定允许访问主机</span>
          </div>
          <div class="hosts-list">
            <span
              v-for="host in allowedHosts"
              :key="host"
              class="host-pill mono"
            >
              {{ host }}
            </span>
          </div>
        </div>
        <div v-else-if="isFictional" class="detail-offline-note">
          <FlaskConical :size="12" />
          <span>离线虚构演练来源 · 不访问任何真实外部主机</span>
        </div>

        <div
          v-if="source.descriptor.auth_hint"
          class="detail-auth-hint"
        >
          <Info :size="13" style="flex-shrink: 0; margin-top: 2px" />
          <span>{{ source.descriptor.auth_hint }}</span>
        </div>

        <div
          v-if="source.descriptor.queries.some((q) => q.description)"
          class="detail-queries-list"
        >
          <div class="detail-k-line">查询类型说明</div>
          <div
            v-for="qKind in source.descriptor.queries"
            :key="`desc-${qKind.kind}`"
            class="detail-query-item"
          >
            <div class="detail-query-head">
              <span class="detail-query-name">{{ qKind.label }}</span>
              <span class="detail-query-code mono">{{ qKind.kind }}</span>
            </div>
            <p v-if="qKind.description" class="detail-query-desc">
              {{ qKind.description }}
            </p>
          </div>
        </div>
      </div>
    </details>
  </article>
</template>

<style scoped>
.source-card {
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}

.source-card.is-paused {
  background: #fbfcfd;
  border-color: #d6e0ea;
}

.source-card.is-fictional {
  border-color: #dfd2b5;
  background: #fffefb;
}

.source-top {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
}

.source-title-block {
  min-width: 0;
  flex: 1;
}

.source-name-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.source-name {
  margin: 0;
  font-size: 15.5px;
  font-weight: 700;
  color: var(--ink-deep);
  line-height: 1.3;
  word-break: break-word;
}

.source-pause-btn {
  flex-shrink: 0;
}

.source-badges {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}

.compact-callout {
  padding: 8px 10px;
  font-size: 12px;
}

/* Primary Clickable Query Kind Shortcut Buttons */
.kinds-block {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.kinds-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.block-label {
  font-size: 12px;
  font-weight: 600;
  color: var(--ink-slate);
}

.kinds-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 7px;
}

.kind-action-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-height: 34px;
  max-width: 100%;
  padding: 6px 11px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--accent-border);
  background: var(--accent-soft);
  color: var(--accent-hover);
  font-size: 12.5px;
  font-weight: 600;
  line-height: 1.25;
  text-align: left;
  transition: background-color 0.14s ease, border-color 0.14s ease,
    box-shadow 0.14s ease;
}

.kind-action-btn:hover {
  background: #d3ebf1;
  border-color: var(--accent);
}

.kind-action-btn:focus-visible {
  outline: none;
  box-shadow: 0 0 0 3px var(--accent-ring);
}

.kind-plus-icon {
  flex-shrink: 0;
}

.kind-btn-label {
  word-break: break-word;
}

/* Compact Account Block */
.accounts-block {
  padding-top: 9px;
  border-top: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  gap: 7px;
}

.accounts-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px;
}

.accounts-title-wrap {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.auth-restricted-badge {
  font-size: 11px;
  padding: 1px 6px;
}

.accounts-empty-inline {
  font-size: 12px;
  color: var(--ink-muted);
  line-height: 1.45;
}

.accounts-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.account-row {
  padding: 8px 10px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border);
  background: var(--surface-muted);
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
}

.account-info {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}

.account-id-line {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
}

.acc-icon {
  color: var(--accent);
  flex-shrink: 0;
}

.account-ref {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--ink-deep);
  word-break: break-all;
}

.account-limit-note {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11.5px;
  color: var(--amber);
}

.account-session-note {
  font-size: 11.5px;
  color: var(--accent-hover);
}

/* Collapsible Details Drawer */
.source-details {
  border-top: 1px solid #edf2f6;
  padding-top: 8px;
  margin-top: auto;
}

.source-details-summary {
  list-style: none;
  cursor: pointer;
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: 28px;
  font-size: 12px;
  font-weight: 600;
  color: var(--ink-muted);
  user-select: none;
}

.source-details-summary::-webkit-details-marker {
  display: none;
}

.source-details-summary:hover {
  color: var(--ink-deep);
}

.details-chevron {
  flex-shrink: 0;
  transition: transform 0.16s ease;
}

.source-details[open] .details-chevron {
  transform: rotate(90deg);
}

.details-preview {
  margin-left: auto;
  font-size: 11px;
  font-weight: 400;
  color: var(--ink-subtle);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 60%;
}

.source-details-body {
  margin-top: 8px;
  padding: 10px 11px;
  border-radius: var(--radius-sm);
  background: var(--surface-muted);
  border: 1px solid #e7eef4;
  display: flex;
  flex-direction: column;
  gap: 8px;
  font-size: 12px;
}

.detail-desc {
  margin: 0;
  color: var(--ink-muted);
  line-height: 1.5;
}

.detail-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 4px 10px;
}

.detail-k {
  color: var(--ink-subtle);
  font-weight: 500;
}

.detail-v {
  color: var(--ink-slate);
  font-weight: 600;
  word-break: break-all;
}

.detail-k-line {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--ink-slate);
}

.detail-hosts {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.hosts-list {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}

.host-pill {
  font-size: 11.5px;
  color: var(--ink-slate);
  background: var(--surface);
  border: 1px solid var(--border);
  padding: 1px 7px;
  border-radius: var(--radius-xs);
  word-break: break-all;
}

.detail-offline-note {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 8px;
  border-radius: var(--radius-xs);
  background: #faf6ec;
  border: 1px solid #e8dec8;
  color: #755e36;
  font-size: 11.5px;
  font-weight: 500;
}

.detail-auth-hint {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  padding: 7px 9px;
  border-radius: var(--radius-xs);
  background: var(--accent-soft);
  border: 1px solid var(--accent-border);
  color: #0b4c5a;
  line-height: 1.45;
}

.detail-queries-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-top: 6px;
  border-top: 1px dashed var(--border);
}

.detail-query-item {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.detail-query-head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.detail-query-name {
  font-weight: 600;
  color: var(--ink-deep);
}

.detail-query-code {
  font-size: 11px;
  color: var(--ink-subtle);
  background: var(--surface);
  border: 1px solid var(--border);
  padding: 0 5px;
  border-radius: var(--radius-xs);
}

.detail-query-desc {
  margin: 0;
  font-size: 11.5px;
  color: var(--ink-muted);
  line-height: 1.45;
}

@media (max-width: 640px) {
  .source-card {
    padding: 13px 13px;
  }

  .kind-action-btn {
    min-height: 36px;
    padding: 6px 11px;
  }

  .details-preview {
    max-width: 52%;
  }
}
</style>
