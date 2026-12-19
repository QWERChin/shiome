<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import type { InboxFilter, SourceDescriptor } from '@shiome/shared';
import {
  CheckCheck,
  Inbox as InboxIcon,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Server,
  X,
} from 'lucide-vue-next';
import WorkCard from '../components/WorkCard.vue';
import { useShiome } from '../composables/useShiome';
import { groupSourcesForSelect } from '../utils/format';

const {
  initialized,
  inbox,
  subscriptions,
  sources,
  visibleSources,
  loading,
  now,
  inboxFilters,
  busyWorkIds,
  markingAllRead,
  refreshingAllSubs,
  loadInbox,
  setInboxFilter,
  filterInboxBySubscription,
  resetInboxFilters,
  toggleWorkRead,
  markCurrentInboxRead,
  triggerAllEnabledRefreshes,
  navigateTo,
  openCreateSubscriptionModal,
} = useShiome();

const searchInput = ref(inboxFilters.search);
let searchTimer: number | null = null;

watch(
  () => inboxFilters.search,
  (val) => {
    if (val !== searchInput.value) {
      searchInput.value = val;
    }
  },
);

function onSearchInput(val: string) {
  searchInput.value = val;
  if (searchTimer !== null) {
    window.clearTimeout(searchTimer);
  }
  searchTimer = window.setTimeout(() => {
    inboxFilters.search = val;
    inboxFilters.offset = 0;
    void loadInbox(false);
  }, 260);
}

function clearSearch() {
  searchInput.value = '';
  inboxFilters.search = '';
  inboxFilters.offset = 0;
  void loadInbox(false);
}

onBeforeUnmount(() => {
  if (searchTimer !== null) {
    window.clearTimeout(searchTimer);
  }
});

const selectedSubscription = computed(
  () =>
    subscriptions.value.find((s) => s.id === inboxFilters.subscriptionId) ??
    null,
);

const groupedSources = computed(() =>
  groupSourcesForSelect(visibleSources.value),
);

const sourceDescriptorMap = computed(() => {
  const map = new Map<string, SourceDescriptor>();
  for (const src of sources.value) {
    map.set(src.descriptor.id, src.descriptor);
  }
  return map;
});

const statusPills = computed<
  Array<{ id: InboxFilter; label: string; count: number | null }>
>(() => {
  const c = inbox.value?.counts;
  const readCount =
    inboxFilters.filter === 'read' && inbox.value
      ? inbox.value.total
      : c
        ? Math.max(0, c.new_total - c.unread)
        : null;

  return [
    { id: 'unread', label: '未读', count: c ? c.unread : null },
    { id: 'new', label: '新增', count: c ? c.new_total : null },
    { id: 'all', label: '全部', count: c ? c.all : null },
    { id: 'baseline', label: '基线', count: c ? c.baseline : null },
    { id: 'read', label: '已读', count: readCount },
  ];
});

const filteredUnreadCount = computed(() => inbox.value?.filtered_unread ?? 0);

const pageUnreadCount = computed(
  () => inbox.value?.items.filter((item) => item.is_unread).length ?? 0,
);

const hasUnreadInCurrentView = computed(
  () =>
    inbox.value !== null &&
    inboxFilters.filter !== 'baseline' &&
    inboxFilters.filter !== 'read' &&
    filteredUnreadCount.value > 0,
);

const markReadButtonLabel = computed(() => {
  if (markingAllRead.value) return '处理中…';
  if (filteredUnreadCount.value > pageUnreadCount.value) {
    return `标全部 ${filteredUnreadCount.value} 条筛选未读为已读`;
  }
  return `标当前筛选为已读（${filteredUnreadCount.value}）`;
});

const hasActiveCustomFilters = computed(
  () =>
    inboxFilters.subscriptionId !== null ||
    inboxFilters.sourceId !== null ||
    inboxFilters.search.trim().length > 0 ||
    inboxFilters.filter !== 'all',
);

const isCleanEmptyDb = computed(
  () =>
    initialized.value &&
    subscriptions.value.length === 0 &&
    (inbox.value?.counts.all ?? 0) === 0,
);

const pageStart = computed(() =>
  inbox.value && inbox.value.total > 0 ? inbox.value.offset + 1 : 0,
);
const pageEnd = computed(() =>
  inbox.value
    ? Math.min(inbox.value.offset + inbox.value.items.length, inbox.value.total)
    : 0,
);

function onSubscriptionSelectChange(rawVal: string) {
  inboxFilters.subscriptionId = rawVal ? Number(rawVal) : null;
  inboxFilters.offset = 0;
  void loadInbox(false);
}

function onSourceSelectChange(rawVal: string) {
  inboxFilters.sourceId = rawVal || null;
  inboxFilters.offset = 0;
  void loadInbox(false);
}

function prevPage() {
  if (!inbox.value || inboxFilters.offset <= 0) return;
  inboxFilters.offset = Math.max(0, inboxFilters.offset - inboxFilters.limit);
  void loadInbox(false);
}

function nextPage() {
  if (!inbox.value) return;
  if (inboxFilters.offset + inboxFilters.limit >= inbox.value.total) return;
  inboxFilters.offset += inboxFilters.limit;
  void loadInbox(false);
}
</script>

<template>
  <div class="inbox-view">
    <header class="view-header">
      <div class="view-header-inner">
        <div class="view-title-group">
          <h1 class="view-title">
            <span>收件箱</span>
            <span
              v-if="selectedSubscription"
              class="active-sub-chip"
            >
              <span>{{ selectedSubscription.name }}</span>
              <button
                type="button"
                class="chip-clear-btn"
                title="取消订阅筛选"
                aria-label="取消订阅筛选"
                @click="filterInboxBySubscription(null)"
              >
                <X :size="12" />
              </button>
            </span>
          </h1>
          <p class="view-subtitle">
            按作品呈现发现记录与全部命中原因，跨来源共享已读状态
          </p>
        </div>

        <div class="view-actions">
          <button
            v-if="hasUnreadInCurrentView"
            type="button"
            class="btn btn-soft-accent btn-sm"
            :disabled="markingAllRead"
            @click="markCurrentInboxRead"
          >
            <CheckCheck :size="15" />
            <span>{{ markReadButtonLabel }}</span>
          </button>

          <button
            type="button"
            class="btn btn-secondary btn-sm"
            :disabled="loading.inbox"
            @click="loadInbox(false)"
          >
            <RefreshCw :size="14" :class="{ spin: loading.inbox }" />
            <span>刷新列表</span>
          </button>

          <button
            v-if="subscriptions.length > 0"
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
      <!-- Empty DB Welcoming State -->
      <div v-if="isCleanEmptyDb" class="empty-state">
        <div class="empty-state-icon">
          <InboxIcon :size="26" />
        </div>
        <h2 class="empty-state-title">欢迎使用 Shiome · 潮目</h2>
        <p class="empty-state-desc">
          Shiome 默认以空白状态启动，不会私自创建订阅或主动访问任何外部来源。请先查看可用内置来源并按需完成账号授权，随后创建你的第一条订阅。
        </p>
        <div class="empty-state-actions">
          <button
            type="button"
            class="btn btn-secondary"
            @click="navigateTo('sources')"
          >
            <Server :size="15" />
            <span>前往来源与账号</span>
          </button>
          <button
            type="button"
            class="btn btn-primary"
            @click="openCreateSubscriptionModal"
          >
            <Plus :size="15" />
            <span>创建第一条订阅</span>
          </button>
        </div>
      </div>

      <!-- Main Filter Bar & Work Feed -->
      <template v-else>
        <section class="filter-bar card">
          <div class="status-pills" role="tablist" aria-label="作品状态筛选">
            <button
              v-for="pill in statusPills"
              :key="pill.id"
              type="button"
              role="tab"
              :aria-selected="inboxFilters.filter === pill.id"
              class="status-pill"
              :class="{ 'is-active': inboxFilters.filter === pill.id }"
              @click="setInboxFilter(pill.id)"
            >
              <span>{{ pill.label }}</span>
              <span
                v-if="pill.count !== null"
                class="pill-count tabular"
                :class="{
                  'is-coral': pill.id === 'unread' && pill.count > 0,
                }"
              >
                {{ pill.count }}
              </span>
            </button>
          </div>

          <div class="filter-controls">
            <div class="search-box">
              <Search :size="15" class="search-icon" />
              <input
                type="search"
                class="search-input"
                placeholder="搜索作品标题、作者或标识…"
                :value="searchInput"
                @input="onSearchInput(($event.target as HTMLInputElement).value)"
              />
              <button
                v-if="searchInput"
                type="button"
                class="search-clear"
                aria-label="清空搜索词"
                @click="clearSearch"
              >
                <X :size="14" />
              </button>
            </div>

            <select
              class="select filter-select"
              aria-label="按订阅筛选"
              :value="inboxFilters.subscriptionId ?? ''"
              @change="
                onSubscriptionSelectChange(
                  ($event.target as HTMLSelectElement).value,
                )
              "
            >
              <option value="">全部订阅</option>
              <option
                v-for="sub in subscriptions"
                :key="sub.id"
                :value="sub.id"
              >
                {{ sub.name }}
              </option>
            </select>

            <select
              class="select filter-select"
              aria-label="按来源筛选"
              :value="inboxFilters.sourceId ?? ''"
              @change="
                onSourceSelectChange(
                  ($event.target as HTMLSelectElement).value,
                )
              "
            >
              <option value="">全部来源</option>
              <optgroup
                v-for="group in groupedSources"
                :key="group.key"
                :label="group.label"
              >
                <option
                  v-for="src in group.sources"
                  :key="src.descriptor.id"
                  :value="src.descriptor.id"
                >
                  {{ src.descriptor.name }}
                </option>
              </optgroup>
            </select>
          </div>
        </section>

        <!-- Loading initial placeholder -->
        <div
          v-if="!inbox && loading.inbox"
          class="loading-box card card-padded"
        >
          正在加载收件箱…
        </div>

        <!-- Filtered Empty State -->
        <div
          v-else-if="inbox && inbox.items.length === 0"
          class="empty-state"
        >
          <div class="empty-state-icon">
            <InboxIcon :size="24" />
          </div>
          <h2 class="empty-state-title">
            {{
              inboxFilters.filter === 'unread' &&
              !inboxFilters.search.trim() &&
              inboxFilters.subscriptionId === null &&
              inboxFilters.sourceId === null
                ? '目前没有未读作品'
                : '当前筛选条件下暂无作品'
            }}
          </h2>
          <p class="empty-state-desc">
            {{
              inbox.counts.all === 0
                ? '已有订阅尚未同步到作品，或尚待完成首次基线刷新。你可以立即手动刷新订阅以获取内容。'
                : inboxFilters.filter === 'unread'
                  ? '所有新增作品均已处理，或仅包含首次同步的基线存量。可切换至「全部」浏览存量，或手动刷新订阅检查最新更新。'
                  : '尝试放宽状态、订阅或关键词筛选条件，或手动刷新订阅。'
            }}
          </p>
          <div class="empty-state-actions">
            <button
              v-if="hasActiveCustomFilters"
              type="button"
              class="btn btn-secondary"
              @click="resetInboxFilters"
            >
              <RotateCcw :size="14" />
              <span>重置筛选</span>
            </button>
            <button
              v-if="subscriptions.some((s) => s.enabled)"
              type="button"
              class="btn btn-primary"
              :disabled="refreshingAllSubs"
              @click="triggerAllEnabledRefreshes"
            >
              <RefreshCw
                :size="14"
                :class="{ spin: refreshingAllSubs }"
              />
              <span>手动刷新订阅</span>
            </button>
            <button
              v-else
              type="button"
              class="btn btn-primary"
              @click="navigateTo('subscriptions')"
            >
              <span>前往订阅管理</span>
            </button>
          </div>
        </div>

        <!-- Work List -->
        <div v-else-if="inbox" class="works-list">
          <WorkCard
            v-for="work in inbox.items"
            :key="work.id"
            :work="work"
            :now="now"
            :busy="busyWorkIds.has(work.id)"
            :active-subscription-id="inboxFilters.subscriptionId"
            :source-descriptors="sourceDescriptorMap"
            @toggle-read="toggleWorkRead"
            @open-reviews="navigateTo('reviews')"
            @select-subscription="filterInboxBySubscription"
          />

          <!-- Pagination -->
          <div v-if="inbox.total > inbox.limit" class="pagination-bar">
            <span class="pagination-info mono">
              显示第 {{ pageStart }} – {{ pageEnd }} 部，共 {{ inbox.total }} 部作品
            </span>
            <div class="pagination-actions">
              <button
                type="button"
                class="btn btn-secondary btn-sm"
                :disabled="inboxFilters.offset <= 0 || loading.inbox"
                @click="prevPage"
              >
                上一页
              </button>
              <button
                type="button"
                class="btn btn-secondary btn-sm"
                :disabled="
                  inboxFilters.offset + inboxFilters.limit >= inbox.total ||
                  loading.inbox
                "
                @click="nextPage"
              >
                下一页
              </button>
            </div>
          </div>
        </div>
      </template>
    </div>
  </div>
</template>

<style scoped>
.active-sub-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 2px 8px 2px 10px;
  border-radius: var(--radius-pill);
  background: var(--accent-soft);
  border: 1px solid var(--accent-border);
  color: var(--accent-hover);
  font-size: 13px;
  font-weight: 600;
}

.chip-clear-btn {
  width: 18px;
  height: 18px;
  border-radius: 50%;
  border: none;
  background: rgba(12, 116, 137, 0.14);
  color: var(--accent-hover);
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.chip-clear-btn:hover {
  background: var(--accent);
  color: #ffffff;
}

.filter-bar {
  padding: 12px 14px;
  margin-bottom: 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.status-pills {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.status-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  border-radius: var(--radius-pill);
  border: 1px solid var(--border);
  background: var(--surface-muted);
  color: var(--ink-muted);
  font-size: 13px;
  font-weight: 500;
  transition: all 0.14s ease;
}

.status-pill:hover {
  border-color: var(--border-strong);
  color: var(--ink-deep);
}

.status-pill.is-active {
  background: var(--ink-deep);
  border-color: var(--ink-deep);
  color: #ffffff;
  font-weight: 600;
}

.pill-count {
  min-width: 18px;
  padding: 0 5px;
  border-radius: var(--radius-pill);
  background: rgba(14, 34, 53, 0.08);
  color: var(--ink-slate);
  font-size: 11.5px;
  font-weight: 700;
  text-align: center;
}

.status-pill.is-active .pill-count {
  background: rgba(255, 255, 255, 0.18);
  color: #ffffff;
}

.pill-count.is-coral {
  background: var(--coral);
  color: #ffffff;
}

.filter-controls {
  display: grid;
  grid-template-columns: minmax(200px, 1fr) minmax(150px, 210px) minmax(140px, 190px);
  gap: 10px;
}

.search-box {
  position: relative;
  display: flex;
  align-items: center;
}

.search-icon {
  position: absolute;
  left: 11px;
  color: var(--ink-subtle);
  pointer-events: none;
}

.search-input {
  width: 100%;
  padding: 7px 32px 7px 34px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-strong);
  background: var(--surface);
  font-size: 13.5px;
  color: var(--ink-deep);
}

.search-input:focus {
  outline: none;
  border-color: var(--accent);
  box-shadow: 0 0 0 3px var(--accent-ring);
}

.search-clear {
  position: absolute;
  right: 7px;
  border: none;
  background: transparent;
  color: var(--ink-subtle);
  padding: 3px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 4px;
}

.search-clear:hover {
  color: var(--ink-deep);
  background: var(--canvas-subtle);
}

.filter-select {
  padding-top: 7px;
  padding-bottom: 7px;
}

.loading-box {
  text-align: center;
  color: var(--ink-muted);
}

.works-list {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.pagination-bar {
  margin-top: 8px;
  padding: 12px 16px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
}

.pagination-info {
  font-size: 12.5px;
  color: var(--ink-muted);
}

.pagination-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

@media (max-width: 760px) {
  .filter-controls {
    grid-template-columns: 1fr;
  }
}
</style>
