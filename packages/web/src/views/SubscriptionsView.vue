<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue';
import type {
  QueryKindDescriptor,
  QueryView,
  RefreshView,
  SubscriptionView,
} from '@shiome/shared';
import {
  AlertCircle,
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Clock,
  FlaskConical,
  History,
  KeyRound,
  Lock,
  Pencil,
  Plus,
  RefreshCw,
  Rss,
  Server,
  Trash2,
} from 'lucide-vue-next';
import { api, toFriendlyErrorMessage } from '../api/client';
import TelegramCheck from '../components/TelegramCheck.vue';
import { useShiome } from '../composables/useShiome';
import {
  deriveQueryStatus,
  formatAuthStatus,
  formatCoverage,
  formatCoverageDetail,
  formatDurationMs,
  formatErrorCode,
  formatErrorGuidance,
  formatFutureCountdown,
  formatInterval,
  formatQueryParamsSummary,
  formatRefreshStatus,
  formatRelativeTime,
  formatSourceCategory,
  formatTimestamp,
  isFictionalSource,
} from '../utils/format';

const {
  subscriptions,
  sources,
  runtime,
  isAuthRestricted,
  now,
  loading,
  activeQueryIdSet,
  busySubIds,
  busyQueryIds,
  refreshingAllSubs,
  loadSubscriptions,
  toggleSubscriptionEnabled,
  triggerSubscriptionRefresh,
  triggerQueryRefresh,
  triggerAllEnabledRefreshes,
  deleteSubscription,
  openCreateSubscriptionModal,
  openEditSubscriptionModal,
  openAuthModal,
  navigateTo,
  filterInboxBySubscription,
  notify,
} = useShiome();

const confirmDeleteId = ref<number | null>(null);
const expandedHistoryIds = reactive(new Set<number>());
const historyMap = reactive<Record<number, RefreshView[]>>({});
const historyLoading = reactive<Record<number, boolean>>({});

const activeRefreshByQueryId = computed(() => {
  const map = new Map<number, { batches: number; scanned: number; started_at: number }>();
  for (const ar of runtime.value?.active_refreshes ?? []) {
    map.set(ar.query_id, {
      batches: ar.batches,
      scanned: ar.scanned,
      started_at: ar.started_at,
    });
  }
  return map;
});

function findSourceDescriptor(sourceId: string) {
  return sources.value.find((s) => s.descriptor.id === sourceId)?.descriptor ?? null;
}

function findQueryDescriptor(
  sourceId: string,
  kind: string,
): QueryKindDescriptor | null {
  const src = findSourceDescriptor(sourceId);
  return src?.queries.find((q) => q.kind === kind) ?? null;
}

function sourceDisplayName(query: QueryView): string {
  return (
    query.source_name ??
    findSourceDescriptor(query.source_id)?.name ??
    query.source_id
  );
}

function queryKindLabel(query: QueryView): string {
  return findQueryDescriptor(query.source_id, query.kind)?.label ?? query.kind;
}

function querySourceIsFictional(query: QueryView): boolean {
  const desc = findSourceDescriptor(query.source_id);
  return desc ? isFictionalSource(desc) : false;
}

function querySourceCategory(query: QueryView) {
  const desc = findSourceDescriptor(query.source_id);
  return desc ? formatSourceCategory(desc) : null;
}

function isSubscriptionRunning(sub: SubscriptionView): boolean {
  return sub.queries.some((q) => activeQueryIdSet.value.has(q.id));
}

function needsAuthCta(query: QueryView): boolean {
  return (
    query.auth_status === 'auth_required' ||
    query.auth_status === 'confirmation_required' ||
    query.last_refresh?.error_code === 'auth_required' ||
    query.last_refresh?.error_code === 'confirmation_required'
  );
}

async function fetchQueryHistory(queryId: number) {
  historyLoading[queryId] = true;
  try {
    const res = await api.listRefreshes({ query_id: queryId, limit: 10 });
    historyMap[queryId] = res.refreshes;
  } catch (err) {
    notify('danger', '加载刷新历史失败', toFriendlyErrorMessage(err));
  } finally {
    historyLoading[queryId] = false;
  }
}

function toggleHistory(queryId: number) {
  if (expandedHistoryIds.has(queryId)) {
    expandedHistoryIds.delete(queryId);
  } else {
    expandedHistoryIds.add(queryId);
    void fetchQueryHistory(queryId);
  }
}

watch(
  activeQueryIdSet,
  (nextSet, prevSet) => {
    if (!prevSet) return;
    for (const qid of prevSet) {
      if (!nextSet.has(qid) && expandedHistoryIds.has(qid)) {
        void fetchQueryHistory(qid);
      }
    }
  },
);

function requestDelete(sub: SubscriptionView) {
  if (confirmDeleteId.value === sub.id) {
    confirmDeleteId.value = null;
    void deleteSubscription(sub);
  } else {
    confirmDeleteId.value = sub.id;
  }
}
</script>

<template>
  <div class="subscriptions-view">
    <header class="view-header">
      <div class="view-header-inner">
        <div class="view-title-group">
          <h1 class="view-title">订阅管理</h1>
          <p class="view-subtitle">
            一条订阅可包含多条查询，各查询独立记录基线、进度点、检查范围与限流状态
          </p>
        </div>

        <div class="view-actions">
          <button
            v-if="subscriptions.some((s) => s.enabled)"
            type="button"
            class="btn btn-secondary btn-sm"
            :disabled="refreshingAllSubs"
            @click="triggerAllEnabledRefreshes"
          >
            <RefreshCw :size="14" :class="{ spin: refreshingAllSubs }" />
            <span>{{ refreshingAllSubs ? '触发中…' : '全部刷新' }}</span>
          </button>

          <button
            type="button"
            class="btn btn-secondary btn-sm"
            :disabled="loading.subscriptions"
            @click="loadSubscriptions(false)"
          >
            <RefreshCw :size="14" :class="{ spin: loading.subscriptions }" />
            <span>同步状态</span>
          </button>

          <button
            type="button"
            class="btn btn-primary btn-sm"
            @click="openCreateSubscriptionModal"
          >
            <Plus :size="15" />
            <span>新建订阅</span>
          </button>
        </div>
      </div>
    </header>

    <div class="view-body">
      <div v-if="subscriptions.length === 0" class="empty-state">
        <div class="empty-state-icon">
          <Rss :size="25" />
        </div>
        <h2 class="empty-state-title">尚未创建任何订阅</h2>
        <p class="empty-state-desc">
          你可以随时从内置来源组合查询条件建立订阅。首次同步会建立可浏览的基线，不将历史存量误计为未读新增。
        </p>
        <div class="empty-state-actions">
          <button
            type="button"
            class="btn btn-secondary"
            @click="navigateTo('sources')"
          >
            <Server :size="15" />
            <span>查看内置来源</span>
          </button>
          <button
            type="button"
            class="btn btn-primary"
            @click="openCreateSubscriptionModal"
          >
            <Plus :size="15" />
            <span>新建订阅</span>
          </button>
        </div>
      </div>

      <div v-else class="sub-list">
        <section
          v-for="sub in subscriptions"
          :key="sub.id"
          class="card sub-card"
          :class="{ 'is-disabled': !sub.enabled }"
        >
          <!-- Subscription Card Header -->
          <div class="sub-header">
            <div class="sub-head-main">
              <div class="sub-title-row">
                <h2 class="sub-name">{{ sub.name }}</h2>
                <span class="badge badge-neutral">
                  <Clock :size="11" />
                  <span>{{ formatInterval(sub.interval_s) }}</span>
                </span>
                <span class="badge badge-neutral mono">
                  {{ sub.queries.filter((q) => q.retired_at === null).length }} 条查询
                </span>
                <span v-if="!sub.enabled" class="badge badge-amber">
                  已暂停调度
                </span>
              </div>

              <div class="sub-quick-links">
                <button
                  type="button"
                  class="text-link-btn"
                  @click="filterInboxBySubscription(sub.id)"
                >
                  在收件箱查看命中作品
                </button>
              </div>
            </div>

            <div class="sub-head-actions">
              <label class="switch" :title="sub.enabled ? '停用定时调度' : '启用定时调度'">
                <input
                  type="checkbox"
                  :checked="sub.enabled"
                  :disabled="busySubIds.has(sub.id)"
                  @change="toggleSubscriptionEnabled(sub)"
                />
                <span class="switch-track">
                  <span class="switch-thumb" />
                </span>
                <span class="switch-text">
                  {{ sub.enabled ? '已启用' : '已停用' }}
                </span>
              </label>

              <button
                type="button"
                class="btn btn-soft-accent btn-sm"
                :disabled="busySubIds.has(sub.id)"
                @click="triggerSubscriptionRefresh(sub)"
              >
                <RefreshCw
                  :size="13"
                  :class="{
                    spin: busySubIds.has(sub.id) || isSubscriptionRunning(sub),
                  }"
                />
                <span>
                  {{ isSubscriptionRunning(sub) ? '刷新中' : '立即刷新' }}
                </span>
              </button>

              <button
                type="button"
                class="btn btn-secondary btn-sm"
                @click="openEditSubscriptionModal(sub)"
              >
                <Pencil :size="13" />
                <span>编辑</span>
              </button>

              <template v-if="confirmDeleteId === sub.id">
                <button
                  type="button"
                  class="btn btn-danger btn-sm"
                  :disabled="busySubIds.has(sub.id)"
                  @click="requestDelete(sub)"
                >
                  确认删除
                </button>
                <button
                  type="button"
                  class="btn btn-ghost btn-sm"
                  @click="confirmDeleteId = null"
                >
                  取消
                </button>
              </template>
              <button
                v-else
                type="button"
                class="btn btn-ghost btn-sm"
                title="删除订阅"
                @click="requestDelete(sub)"
              >
                <Trash2 :size="14" />
                <span>删除</span>
              </button>
            </div>
          </div>

          <!-- Per-Query Status Rows -->
          <div class="queries-list">
            <div
              v-for="query in sub.queries"
              :key="query.id"
              class="query-row"
              :class="{ 'is-retired': query.retired_at !== null }"
            >
              <div class="query-top">
                <div class="query-identity">
                  <span class="badge badge-ink">
                    {{ sourceDisplayName(query) }}
                  </span>
                  <span
                    v-if="querySourceCategory(query)"
                    class="badge"
                    :class="`badge-${querySourceCategory(query)!.tone}`"
                  >
                    <FlaskConical v-if="querySourceIsFictional(query)" :size="11" />
                    <span>{{ querySourceCategory(query)!.label }}</span>
                  </span>
                  <span class="query-kind-label">
                    {{ queryKindLabel(query) }}
                  </span>
                  <span class="mono query-id-tag">#{{ query.id }}</span>

                  <span v-if="query.account_ref" class="account-pill mono">
                    <KeyRound :size="11" />
                    <span>{{ query.account_ref }}</span>
                    <span
                      v-if="query.auth_status"
                      class="account-inline-state"
                      :class="`tone-${formatAuthStatus(query.auth_status).tone}`"
                    >
                      · {{ formatAuthStatus(query.auth_status).label }}
                    </span>
                  </span>

                  <span
                    v-if="query.retired_at !== null"
                    class="badge badge-neutral"
                  >
                    已停用历史查询
                  </span>
                  <span
                    v-else
                    class="badge"
                    :class="`badge-${deriveQueryStatus(query, now, activeQueryIdSet).tone}`"
                  >
                    <RefreshCw
                      v-if="
                        deriveQueryStatus(query, now, activeQueryIdSet).code ===
                        'running'
                      "
                      :size="11"
                      class="spin"
                    />
                    <span>
                      {{ deriveQueryStatus(query, now, activeQueryIdSet).label }}
                    </span>
                  </span>
                </div>

                <div v-if="query.retired_at === null" class="query-actions">
                  <button
                    type="button"
                    class="btn btn-secondary btn-xs"
                    :disabled="busyQueryIds.has(query.id)"
                    @click="triggerQueryRefresh(query)"
                  >
                    <RefreshCw
                      :size="12"
                      :class="{
                        spin:
                          busyQueryIds.has(query.id) ||
                          activeQueryIdSet.has(query.id),
                      }"
                    />
                    <span>刷新</span>
                  </button>

                  <button
                    type="button"
                    class="btn btn-ghost btn-xs"
                    @click="toggleHistory(query.id)"
                  >
                    <History :size="12" />
                    <span>历史</span>
                    <ChevronUp v-if="expandedHistoryIds.has(query.id)" :size="12" />
                    <ChevronDown v-else :size="12" />
                  </button>
                </div>
              </div>

              <!-- Params Summary Chips -->
              <div
                v-if="
                  formatQueryParamsSummary(
                    query.params,
                    findQueryDescriptor(query.source_id, query.kind),
                  ).length > 0
                "
                class="params-row"
              >
                <span
                  v-for="p in formatQueryParamsSummary(
                    query.params,
                    findQueryDescriptor(query.source_id, query.kind),
                  )"
                  :key="p.key"
                  class="param-chip"
                >
                  <span class="param-k">{{ p.label }}：</span>
                  <span class="param-v">{{ p.value }}</span>
                </span>
              </div>

              <!-- Telemetry Strip -->
              <div class="telemetry-grid">
                <div class="tel-cell">
                  <span class="tel-label">上次尝试</span>
                  <span class="tel-val mono">
                    {{
                      query.last_refresh
                        ? formatTimestamp(query.last_refresh.started_at)
                        : '尚未刷新'
                    }}
                  </span>
                  <span v-if="query.last_refresh" class="tel-sub">
                    {{ formatRelativeTime(query.last_refresh.started_at, now) }}
                  </span>
                </div>

                <div class="tel-cell">
                  <span class="tel-label">上次成功</span>
                  <span
                    class="tel-val"
                    :class="
                      query.last_success_at
                        ? 'mono'
                        : 'tel-baseline-pending'
                    "
                  >
                    {{
                      query.last_success_at
                        ? formatTimestamp(query.last_success_at)
                        : '尚未完成基线'
                    }}
                  </span>
                  <span v-if="query.last_success_at" class="tel-sub">
                    {{ formatRelativeTime(query.last_success_at, now) }}
                  </span>
                </div>

                <div
                  class="tel-cell"
                  :title="
                    formatCoverageDetail(query.last_refresh?.coverage) ?? undefined
                  "
                >
                  <span class="tel-label">检查范围</span>
                  <span class="tel-val">
                    {{ formatCoverage(query.last_refresh?.coverage) }}
                  </span>
                  <span
                    v-if="query.last_refresh"
                    class="tel-sub"
                  >
                    {{ formatRefreshStatus(query.last_refresh.status).label }}
                    <template
                      v-if="
                        query.last_refresh.coverage &&
                        formatCoverageDetail(query.last_refresh.coverage)
                      "
                    >
                      · {{ formatCoverageDetail(query.last_refresh.coverage) }}
                    </template>
                  </span>
                </div>

                <div class="tel-cell">
                  <span class="tel-label">批次数 / 检查条目</span>
                  <span class="tel-val mono">
                    <template v-if="activeRefreshByQueryId.has(query.id)">
                      {{ activeRefreshByQueryId.get(query.id)!.batches }} 批 /
                      {{ activeRefreshByQueryId.get(query.id)!.scanned }} 条
                    </template>
                    <template v-else-if="query.last_refresh">
                      {{ query.last_refresh.batches }} 批 /
                      {{ query.last_refresh.scanned }} 条
                    </template>
                    <template v-else>—</template>
                  </span>
                  <span
                    v-if="
                      query.last_refresh?.ended_at &&
                      query.last_refresh?.started_at
                    "
                    class="tel-sub mono"
                  >
                    耗时
                    {{
                      formatDurationMs(
                        query.last_refresh.ended_at -
                          query.last_refresh.started_at,
                      )
                    }}
                  </span>
                </div>

                <div class="tel-cell">
                  <template
                    v-if="
                      query.effective_not_before !== null &&
                      query.effective_not_before > now
                    "
                  >
                    <span class="tel-label tel-warn-label">限流解除时间</span>
                    <span class="tel-val mono tel-warn-val">
                      {{ formatTimestamp(query.effective_not_before) }}
                    </span>
                    <span class="tel-sub tel-warn-val">
                      {{
                        formatFutureCountdown(query.effective_not_before, now)
                      }}
                    </span>
                  </template>
                  <template v-else>
                    <span class="tel-label">下次计划</span>
                    <span class="tel-val mono">
                      {{
                        !sub.enabled || query.source_paused || query.retired_at
                          ? '已暂停调度'
                          : formatTimestamp(query.next_due_at)
                      }}
                    </span>
                    <span
                      v-if="sub.enabled && !query.source_paused && !query.retired_at"
                      class="tel-sub"
                    >
                      {{ formatFutureCountdown(query.next_due_at, now) }}
                    </span>
                  </template>
                </div>
              </div>

              <TelegramCheck
                v-if="query.source_id === 'telegram' && query.kind === 'channel' && query.retired_at === null"
                :query="query"
                :enabled="sub.enabled"
              />

              <!-- Explicit Failure / Interrupted Callout Box -->
              <div
                v-if="
                  query.last_refresh &&
                  (query.last_refresh.status === 'failed' ||
                    query.last_refresh.status === 'interrupted')
                "
                class="failure-box"
                :class="
                  query.last_refresh.status === 'interrupted'
                    ? 'is-interrupted'
                    : 'is-failed'
                "
              >
                <div class="failure-box-main">
                  <div class="failure-title-row">
                    <AlertCircle
                      v-if="query.last_refresh.status === 'failed'"
                      :size="15"
                    />
                    <AlertTriangle v-else :size="15" />
                    <strong>
                      {{
                        query.last_refresh.status === 'failed'
                          ? query.last_refresh.batches > 0
                            ? '上次刷新部分失败'
                            : '上次刷新失败'
                          : query.last_refresh.batches > 0
                            ? '上次刷新部分中断'
                            : '上次刷新已中断'
                      }}
                    </strong>
                    <span
                      v-if="query.last_refresh.batches > 0"
                      class="badge badge-amber"
                    >
                      部分成功 · 已入库 {{ query.last_refresh.batches }} 批
                    </span>
                    <span
                      v-if="query.last_refresh.error_code"
                      class="badge badge-danger"
                    >
                      {{ formatErrorCode(query.last_refresh.error_code) }}
                    </span>
                    <span
                      v-if="query.last_refresh.error_code"
                      class="mono failure-code"
                    >
                      {{ query.last_refresh.error_code }}
                    </span>
                  </div>

                  <div
                    v-if="query.last_refresh.error_message"
                    class="failure-message"
                  >
                    {{ query.last_refresh.error_message }}
                  </div>

                  <div
                    v-if="formatErrorGuidance(query.last_refresh.error_code)"
                    class="failure-guidance"
                  >
                    {{ formatErrorGuidance(query.last_refresh.error_code) }}
                  </div>

                  <div class="failure-meta">
                    <span v-if="query.last_refresh.batches > 0">
                      本轮中途失败：前
                      <strong class="mono">{{ query.last_refresh.batches }}</strong>
                      批（共
                      <strong class="mono">{{ query.last_refresh.scanned }}</strong>
                      条）已保存；
                    </span>
                    <span v-else>
                      本轮未写入新批次（检查
                      <strong class="mono">{{ query.last_refresh.scanned }}</strong>
                      条）；
                    </span>
                    <span v-if="query.last_success_at">
                      上次成功时间保留于
                      <strong class="mono">
                        {{ formatTimestamp(query.last_success_at) }}
                      </strong>
                      （{{ formatRelativeTime(query.last_success_at, now) }}），未推进错误游标，旧结果继续可见。
                    </span>
                    <span v-else>
                      尚未完成基线，恢复后将继续建立基线，不将存量误计为新增。
                    </span>
                  </div>
                </div>

                <div
                  v-if="needsAuthCta(query)"
                  class="failure-box-action"
                >
                  <button
                    type="button"
                    class="btn btn-sm"
                    :class="isAuthRestricted ? 'btn-secondary' : 'btn-soft-amber'"
                    @click="
                      openAuthModal(query.source_id, query.account_ref ?? '')
                    "
                  >
                    <Lock v-if="isAuthRestricted" :size="12" />
                    <KeyRound v-else :size="13" />
                    <span>{{ isAuthRestricted ? '查看授权说明' : '授权账号' }}</span>
                  </button>
                </div>
              </div>

              <!-- Standalone Auth Attention Bar (if account needs auth even before a failed refresh) -->
              <div
                v-else-if="needsAuthCta(query)"
                class="callout callout-amber auth-cta-bar"
              >
                <div class="auth-cta-text">
                  <AlertTriangle :size="15" style="flex-shrink: 0" />
                  <span>
                    账号
                    <strong class="mono">{{ query.account_ref }}</strong>
                    当前状态为「{{
                      formatAuthStatus(query.auth_status).label
                    }}」，已暂停自动刷新{{
                      isAuthRestricted
                        ? '，当前连接禁止授权，请改用本机、局域网或 Tailscale 私网连接完成授权。'
                        : '，请完成授权后再刷新。'
                    }}
                  </span>
                </div>
                <button
                  type="button"
                  class="btn btn-xs"
                  :class="isAuthRestricted ? 'btn-secondary' : 'btn-soft-amber'"
                  @click="
                    openAuthModal(query.source_id, query.account_ref ?? '')
                  "
                >
                  <Lock v-if="isAuthRestricted" :size="11" />
                  <KeyRound v-else :size="12" />
                  <span>{{ isAuthRestricted ? '查看授权说明' : '授权账号' }}</span>
                </button>
              </div>

              <!-- Collapsible Recent Refresh History Drawer -->
              <div
                v-if="expandedHistoryIds.has(query.id)"
                class="history-drawer"
              >
                <div class="history-header">
                  <span>最近刷新记录（查询 #{{ query.id }}）</span>
                  <button
                    type="button"
                    class="btn btn-ghost btn-xs"
                    :disabled="historyLoading[query.id]"
                    @click="fetchQueryHistory(query.id)"
                  >
                    <RefreshCw
                      :size="11"
                      :class="{ spin: historyLoading[query.id] }"
                    />
                    <span>刷新记录</span>
                  </button>
                </div>

                <div
                  v-if="historyLoading[query.id] && !historyMap[query.id]"
                  class="history-empty"
                >
                  正在加载刷新历史…
                </div>
                <div
                  v-else-if="(historyMap[query.id]?.length ?? 0) === 0"
                  class="history-empty"
                >
                  暂无历史刷新记录。
                </div>
                <div v-else class="history-table-wrap">
                  <table class="history-table">
                    <thead>
                      <tr>
                        <th>ID</th>
                        <th>状态</th>
                        <th>开始时间</th>
                        <th>耗时</th>
                        <th>检查范围</th>
                        <th>批次 / 条目</th>
                        <th>错误说明</th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr
                        v-for="row in historyMap[query.id]"
                        :key="row.id"
                      >
                        <td class="mono">#{{ row.id }}</td>
                        <td>
                          <span
                            class="badge"
                            :class="`badge-${formatRefreshStatus(row.status).tone}`"
                          >
                            {{
                              row.status === 'failed' && row.batches > 0
                                ? '部分失败'
                                : row.status === 'interrupted' && row.batches > 0
                                  ? '部分中断'
                                  : formatRefreshStatus(row.status).label
                            }}
                          </span>
                        </td>
                        <td class="mono">{{ formatTimestamp(row.started_at) }}</td>
                        <td class="mono">
                          {{
                            row.ended_at
                              ? formatDurationMs(row.ended_at - row.started_at)
                              : '进行中'
                          }}
                        </td>
                        <td>{{ formatCoverage(row.coverage) }}</td>
                        <td class="mono">
                          {{ row.batches }} 批 / {{ row.scanned }} 条
                        </td>
                        <td>
                          <template v-if="row.error_code">
                            <span class="err-code-inline">
                              {{ formatErrorCode(row.error_code) }}
                            </span>
                            <span class="mono err-raw-inline">
                              ({{ row.error_code }})
                            </span>
                            <span
                              v-if="row.error_message"
                              class="err-msg-inline"
                            >
                              · {{ row.error_message }}
                            </span>
                          </template>
                          <span v-else class="muted">—</span>
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          </div>
        </section>
      </div>
    </div>
  </div>
</template>

<style scoped>
.sub-list {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.sub-card {
  overflow: hidden;
}

.sub-card.is-disabled {
  border-color: #dce4ec;
  background: #fbfcfd;
}

.sub-header {
  padding: 15px 18px;
  border-bottom: 1px solid var(--border);
  background: linear-gradient(90deg, #f8fbfd 0%, #ffffff 100%);
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 12px;
}

.sub-head-main {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.sub-title-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.sub-name {
  margin: 0;
  font-size: 16.5px;
  font-weight: 700;
  color: var(--ink-deep);
}

.sub-quick-links {
  display: flex;
  align-items: center;
  gap: 10px;
}

.text-link-btn {
  border: none;
  background: transparent;
  padding: 0;
  color: var(--accent);
  font-size: 12.5px;
  font-weight: 500;
}

.text-link-btn:hover {
  color: var(--accent-hover);
  text-decoration: underline;
}

.sub-head-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.switch-text {
  font-size: 12.5px;
  color: var(--ink-muted);
  font-weight: 500;
}

.queries-list {
  display: flex;
  flex-direction: column;
}

.query-row {
  padding: 14px 18px;
  border-bottom: 1px solid #edf2f6;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.query-row:last-child {
  border-bottom: none;
}

.query-row.is-retired {
  opacity: 0.65;
  background: var(--surface-muted);
}

.query-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
}

.query-identity {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 7px;
}

.query-kind-label {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--ink-deep);
}

.query-id-tag {
  font-size: 12px;
  color: var(--ink-subtle);
}

.account-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: var(--radius-pill);
  background: var(--surface-muted);
  border: 1px solid var(--border);
  font-size: 12px;
  color: var(--ink-slate);
}

.account-inline-state.tone-jade {
  color: var(--jade);
}

.account-inline-state.tone-coral {
  color: var(--coral-hover);
  font-weight: 600;
}

.account-inline-state.tone-amber {
  color: var(--amber);
  font-weight: 600;
}

.query-actions {
  display: flex;
  align-items: center;
  gap: 6px;
}

.params-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.param-chip {
  font-size: 12px;
  padding: 2px 8px;
  border-radius: var(--radius-xs);
  background: var(--surface-muted);
  border: 1px solid var(--border);
}

.param-k {
  color: var(--ink-subtle);
}

.param-v {
  color: var(--ink-deep);
  font-weight: 600;
}

.telemetry-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(165px, 1fr));
  gap: 8px 14px;
  padding: 10px 12px;
  border-radius: var(--radius-sm);
  background: var(--surface-muted);
  border: 1px solid #e7eef4;
}

.tel-cell {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}

.tel-label {
  font-size: 11px;
  color: var(--ink-subtle);
  font-weight: 500;
}

.tel-val {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--ink-deep);
}

.tel-baseline-pending {
  color: var(--amber);
}

.tel-sub {
  font-size: 11px;
  color: var(--ink-muted);
}

.tel-warn-label,
.tel-warn-val {
  color: var(--amber);
}

/* Failure Box */
.failure-box {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 12px;
  padding: 11px 14px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--danger-border);
  background: var(--danger-soft);
  color: #7d1e17;
}

.failure-box.is-interrupted {
  border-color: var(--amber-border);
  background: var(--amber-soft);
  color: #7c4d03;
}

.failure-box-main {
  flex: 1;
  min-width: 240px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.failure-title-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 7px;
  font-size: 13px;
}

.failure-code {
  font-size: 11.5px;
  opacity: 0.8;
}

.failure-message {
  font-size: 12.5px;
  font-weight: 500;
  line-height: 1.45;
  word-break: break-word;
}

.failure-guidance {
  font-size: 12px;
  opacity: 0.92;
  line-height: 1.45;
}

.failure-meta {
  font-size: 12px;
  opacity: 0.9;
  line-height: 1.45;
}

.failure-box-action {
  flex-shrink: 0;
  align-self: center;
}

.auth-cta-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
}

.auth-cta-text {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12.5px;
}

/* History Drawer */
.history-drawer {
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: #fbfdfe;
  overflow: hidden;
}

.history-header {
  padding: 8px 12px;
  border-bottom: 1px solid var(--border);
  background: var(--surface-muted);
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 12px;
  font-weight: 600;
  color: var(--ink-slate);
}

.history-empty {
  padding: 14px 12px;
  font-size: 12.5px;
  color: var(--ink-muted);
}

.history-table-wrap {
  overflow-x: auto;
}

.history-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}

.history-table th,
.history-table td {
  padding: 7px 10px;
  text-align: left;
  border-bottom: 1px solid #edf2f6;
  white-space: nowrap;
}

.history-table th {
  color: var(--ink-subtle);
  font-weight: 600;
  background: #f8fbfd;
}

.history-table tbody tr:last-child td {
  border-bottom: none;
}

.err-code-inline {
  color: var(--danger);
  font-weight: 600;
}

.err-raw-inline {
  font-size: 11px;
  color: var(--ink-subtle);
  margin-left: 3px;
}

.err-msg-inline {
  color: var(--ink-muted);
  white-space: normal;
}

.muted {
  color: var(--ink-subtle);
}
</style>
