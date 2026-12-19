<script setup lang="ts">
import { computed } from 'vue';
import {
  Activity,
  GitCompareArrows,
  Globe,
  Inbox,
  Plus,
  Rss,
  Server,
  ShieldAlert,
  X,
} from 'lucide-vue-next';
import BrandMark from './BrandMark.vue';
import { useShiome, type NavView } from '../composables/useShiome';

const {
  currentView,
  mobileDrawerOpen,
  subscriptions,
  runtime,
  totalUnreadCount,
  pendingReviewCount,
  subscriptionUnreadCounts,
  attentionAccountCount,
  failedQueryCount,
  hasActiveRefreshes,
  isAuthRestricted,
  isRemoteAuthAllowed,
  inboxFilters,
  navigateTo,
  filterInboxBySubscription,
  openCreateSubscriptionModal,
} = useShiome();

const navItems = computed<
  Array<{
    id: NavView;
    label: string;
    badge?: number;
    badgeTone?: 'coral' | 'amber' | 'accent';
    dot?: 'accent' | 'amber' | 'danger';
  }>
>(() => [
  {
    id: 'inbox',
    label: '收件箱',
    badge: totalUnreadCount.value > 0 ? totalUnreadCount.value : undefined,
    badgeTone: 'coral',
  },
  {
    id: 'reviews',
    label: '待核对',
    badge: pendingReviewCount.value > 0 ? pendingReviewCount.value : undefined,
    badgeTone: 'amber',
  },
  {
    id: 'subscriptions',
    label: '订阅管理',
    dot: hasActiveRefreshes.value
      ? 'accent'
      : failedQueryCount.value > 0
        ? 'danger'
        : undefined,
  },
  {
    id: 'sources',
    label: '来源与账号',
    badge:
      attentionAccountCount.value > 0
        ? attentionAccountCount.value
        : undefined,
    badgeTone: 'amber',
  },
]);

const poolText = computed(() => {
  if (!runtime.value) return '读取运行态…';
  const pool = runtime.value.ordinary_pool;
  const activeCount = runtime.value.active_refreshes.length;
  if (activeCount > 0) {
    return `${activeCount} 条刷新进行中 · 池 ${pool.used_slots}/${pool.max_slots}`;
  }
  const dedCount = runtime.value.dedicated_processes.length;
  return dedCount > 0
    ? `池 ${pool.used_slots}/${pool.max_slots} · 专用 ${dedCount}`
    : `普通池 ${pool.used_slots}/${pool.max_slots}`;
});

function selectNav(view: NavView) {
  if (view === 'inbox') {
    inboxFilters.subscriptionId = null;
    inboxFilters.offset = 0;
  }
  navigateTo(view);
}

function handleNewSubscription() {
  mobileDrawerOpen.value = false;
  openCreateSubscriptionModal();
}
</script>

<template>
  <!-- Mobile Drawer Backdrop -->
  <div
    v-if="mobileDrawerOpen"
    class="drawer-backdrop"
    aria-hidden="true"
    @click="mobileDrawerOpen = false"
  />

  <aside
    class="sidebar"
    :class="{ 'is-open': mobileDrawerOpen }"
    aria-label="主导航"
  >
    <div class="sidebar-top">
      <button
        type="button"
        class="brand-button"
        @click="selectNav('inbox')"
      >
        <BrandMark :size="34" />
      </button>
      <button
        type="button"
        class="drawer-close"
        aria-label="关闭导航菜单"
        @click="mobileDrawerOpen = false"
      >
        <X :size="18" />
      </button>
    </div>

    <nav class="nav-primary">
      <button
        v-for="item in navItems"
        :key="item.id"
        type="button"
        class="nav-item"
        :class="{
          'is-active':
            currentView === item.id &&
            !(item.id === 'inbox' && inboxFilters.subscriptionId !== null),
        }"
        @click="selectNav(item.id)"
      >
        <span class="nav-item-left">
          <Inbox v-if="item.id === 'inbox'" :size="17" />
          <GitCompareArrows v-else-if="item.id === 'reviews'" :size="17" />
          <Rss v-else-if="item.id === 'subscriptions'" :size="17" />
          <Server v-else :size="17" />
          <span>{{ item.label }}</span>
        </span>
        <span
          v-if="item.badge !== undefined"
          class="nav-badge tabular"
          :class="`tone-${item.badgeTone ?? 'coral'}`"
        >
          {{ item.badge }}
        </span>
        <span
          v-else-if="item.dot"
          class="nav-dot"
          :class="[`dot-${item.dot}`, item.dot === 'accent' ? 'pulse-dot' : '']"
        />
      </button>
    </nav>

    <div class="sidebar-section">
      <div class="sidebar-section-header">
        <span>按订阅筛选</span>
        <button
          type="button"
          class="sidebar-mini-btn"
          title="新建订阅"
          @click="handleNewSubscription"
        >
          <Plus :size="14" />
          <span>新建</span>
        </button>
      </div>

      <div v-if="subscriptions.length === 0" class="sidebar-empty">
        暂无订阅，可先查看来源或在右侧创建。
      </div>

      <div v-else class="sub-filter-list">
        <button
          type="button"
          class="sub-filter-item"
          :class="{
            'is-active':
              currentView === 'inbox' && inboxFilters.subscriptionId === null,
          }"
          @click="filterInboxBySubscription(null)"
        >
          <span class="sub-filter-name">全部订阅</span>
          <span
            v-if="totalUnreadCount > 0"
            class="sub-unread-pill tabular"
          >
            {{ totalUnreadCount }}
          </span>
        </button>

        <button
          v-for="sub in subscriptions"
          :key="sub.id"
          type="button"
          class="sub-filter-item"
          :class="{
            'is-active':
              currentView === 'inbox' && inboxFilters.subscriptionId === sub.id,
            'is-paused': !sub.enabled,
          }"
          @click="filterInboxBySubscription(sub.id)"
        >
          <span class="sub-filter-main">
            <span
              class="sub-state-dot"
              :class="{ 'is-enabled': sub.enabled }"
            />
            <span class="sub-filter-name" :title="sub.name">{{ sub.name }}</span>
          </span>
          <span
            v-if="(subscriptionUnreadCounts[sub.id] ?? 0) > 0"
            class="sub-unread-pill tabular"
          >
            {{ subscriptionUnreadCounts[sub.id] }}
          </span>
        </button>
      </div>
    </div>

    <div class="sidebar-footer">
      <button
        type="button"
        class="runtime-pill"
        title="查看采集进程池与运行态"
        @click="navigateTo('sources')"
      >
        <div class="runtime-pill-top">
          <span
            class="runtime-led"
            :class="{
              'is-busy': hasActiveRefreshes,
              'is-ok': !hasActiveRefreshes && runtime?.scheduler_running,
              'is-off': runtime && !runtime.scheduler_running,
            }"
          />
          <span class="runtime-pill-title">
            {{
              !runtime
                ? '连接服务中'
                : hasActiveRefreshes
                  ? '采集运行中'
                  : runtime.scheduler_running
                    ? '调度运行中'
                    : '调度已停止'
            }}
          </span>
          <Activity :size="13" class="runtime-pill-icon" />
        </div>
        <div class="runtime-pill-meta mono">{{ poolText }}</div>
        <div v-if="isAuthRestricted" class="runtime-pill-restricted">
          <ShieldAlert :size="11" />
          <span>非私网 · 禁止授权</span>
        </div>
        <div v-else-if="isRemoteAuthAllowed" class="runtime-pill-remote">
          <Globe :size="11" />
          <span>私网远程 · 允许授权</span>
        </div>
      </button>
    </div>
  </aside>
</template>

<style scoped>
.drawer-backdrop {
  display: none;
}

.sidebar {
  position: fixed;
  top: 0;
  left: 0;
  bottom: 0;
  width: var(--sidebar-width);
  background: linear-gradient(180deg, #0e2235 0%, #0b1c2c 100%);
  color: var(--sidebar-text);
  border-right: 1px solid rgba(182, 221, 230, 0.1);
  display: flex;
  flex-direction: column;
  z-index: 45;
  overflow: hidden;
}

.sidebar-top {
  padding: 18px 16px 14px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  border-bottom: 1px solid var(--sidebar-border);
}

.brand-button {
  background: transparent;
  border: none;
  padding: 0;
  text-align: left;
  color: inherit;
}

.drawer-close {
  display: none;
  border: none;
  background: rgba(255, 255, 255, 0.08);
  color: #e6eef5;
  width: 30px;
  height: 30px;
  border-radius: var(--radius-sm);
  align-items: center;
  justify-content: center;
}

.nav-primary {
  padding: 12px 10px 10px;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.nav-item {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 9px 12px;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: #c8d8e6;
  font-size: 13.5px;
  font-weight: 500;
  transition: background-color 0.14s ease, color 0.14s ease;
}

.nav-item:hover {
  background: var(--sidebar-hover);
  color: #ffffff;
}

.nav-item.is-active {
  background: var(--sidebar-active);
  color: #ffffff;
  font-weight: 600;
  box-shadow: inset 3px 0 0 #29b3cb;
}

.nav-item-left {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.nav-badge {
  min-width: 20px;
  height: 20px;
  padding: 0 6px;
  border-radius: var(--radius-pill);
  font-size: 11.5px;
  font-weight: 700;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.nav-badge.tone-coral {
  background: var(--coral);
  color: #ffffff;
}

.nav-badge.tone-amber {
  background: var(--amber);
  color: #ffffff;
}

.nav-badge.tone-accent {
  background: var(--accent);
  color: #ffffff;
}

.nav-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
}

.dot-accent {
  background: #29b3cb;
}

.dot-amber {
  background: #f0a52a;
}

.dot-danger {
  background: #e2574c;
}

.sidebar-section {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  padding: 12px 10px 8px;
  border-top: 1px solid var(--sidebar-border);
  overflow: hidden;
}

.sidebar-section-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 8px 8px;
  font-size: 11.5px;
  font-weight: 600;
  letter-spacing: 0.04em;
  color: var(--sidebar-muted);
}

.sidebar-mini-btn {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  border: 1px solid rgba(255, 255, 255, 0.14);
  background: rgba(255, 255, 255, 0.05);
  color: #d7e6f2;
  padding: 2px 7px;
  border-radius: var(--radius-xs);
  font-size: 11.5px;
  transition: background-color 0.14s ease;
}

.sidebar-mini-btn:hover {
  background: rgba(255, 255, 255, 0.14);
  color: #ffffff;
}

.sidebar-empty {
  padding: 10px 8px;
  font-size: 12px;
  color: var(--sidebar-muted);
  line-height: 1.5;
}

.sub-filter-list {
  flex: 1;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding-right: 2px;
}

.sub-filter-item {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 10px;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: #bdd0e0;
  font-size: 13px;
  text-align: left;
  transition: background-color 0.14s ease, color 0.14s ease;
}

.sub-filter-item:hover {
  background: var(--sidebar-hover);
  color: #ffffff;
}

.sub-filter-item.is-active {
  background: rgba(12, 116, 137, 0.24);
  color: #ffffff;
  font-weight: 600;
}

.sub-filter-item.is-paused {
  opacity: 0.62;
}

.sub-filter-main {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1;
}

.sub-state-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #667d92;
  flex-shrink: 0;
}

.sub-state-dot.is-enabled {
  background: #27a983;
}

.sub-filter-name {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.sub-unread-pill {
  flex-shrink: 0;
  min-width: 18px;
  height: 18px;
  padding: 0 5px;
  border-radius: var(--radius-pill);
  background: rgba(217, 88, 48, 0.9);
  color: #ffffff;
  font-size: 11px;
  font-weight: 700;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.sidebar-footer {
  padding: 12px 12px 14px;
  border-top: 1px solid var(--sidebar-border);
}

.runtime-pill {
  width: 100%;
  text-align: left;
  background: rgba(255, 255, 255, 0.05);
  border: 1px solid rgba(255, 255, 255, 0.1);
  border-radius: var(--radius-md);
  padding: 9px 11px;
  color: #d8e7f2;
  display: flex;
  flex-direction: column;
  gap: 3px;
  transition: background-color 0.14s ease, border-color 0.14s ease;
}

.runtime-pill:hover {
  background: rgba(255, 255, 255, 0.09);
  border-color: rgba(41, 179, 203, 0.45);
}

.runtime-pill-top {
  display: flex;
  align-items: center;
  gap: 7px;
}

.runtime-led {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #7c93a8;
  flex-shrink: 0;
}

.runtime-led.is-ok {
  background: #25b084;
  box-shadow: 0 0 0 3px rgba(37, 176, 132, 0.22);
}

.runtime-led.is-busy {
  background: #33bfd6;
  box-shadow: 0 0 0 3px rgba(51, 191, 214, 0.28);
  animation: pulse-dot 1.4s ease-in-out infinite;
}

.runtime-led.is-off {
  background: #d9822b;
}

.runtime-pill-title {
  font-size: 12.5px;
  font-weight: 600;
  color: #ffffff;
  flex: 1;
}

.runtime-pill-icon {
  color: var(--sidebar-muted);
}

.runtime-pill-meta {
  font-size: 11.5px;
  color: var(--sidebar-muted);
  padding-left: 15px;
}

.runtime-pill-restricted,
.runtime-pill-remote {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding-left: 15px;
  margin-top: 2px;
  font-size: 11px;
}

.runtime-pill-restricted {
  color: #f3c674;
}

.runtime-pill-remote {
  color: #7cd4e5;
}

@media (max-width: 959px) {
  .drawer-backdrop {
    display: block;
    position: fixed;
    inset: 0;
    background: rgba(14, 34, 53, 0.56);
    backdrop-filter: blur(2px);
    z-index: 44;
  }

  .sidebar {
    transform: translateX(-100%);
    transition: transform 0.22s ease;
    width: min(290px, 84vw);
  }

  .sidebar.is-open {
    transform: translateX(0);
    box-shadow: var(--shadow-lg);
  }

  .drawer-close {
    display: inline-flex;
  }
}
</style>
