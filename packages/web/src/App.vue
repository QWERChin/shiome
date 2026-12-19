<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted } from 'vue';
import { AlertCircle, Menu } from 'lucide-vue-next';
import SidebarNav from './components/SidebarNav.vue';
import BrandMark from './components/BrandMark.vue';
import ToastContainer from './components/ToastContainer.vue';
import SubscriptionModal from './components/SubscriptionModal.vue';
import AuthModal from './components/AuthModal.vue';
import InboxView from './views/InboxView.vue';
import ReviewsView from './views/ReviewsView.vue';
import SubscriptionsView from './views/SubscriptionsView.vue';
import SourcesView from './views/SourcesView.vue';
import { stopBackgroundLoops, useShiome } from './composables/useShiome';

const {
  currentView,
  mobileDrawerOpen,
  totalUnreadCount,
  connectionError,
  bootstrap,
  startBackgroundLoops,
  refreshAllCoreData,
} = useShiome();

const currentViewTitle = computed(() => {
  switch (currentView.value) {
    case 'inbox':
      return '收件箱';
    case 'reviews':
      return '待核对';
    case 'subscriptions':
      return '订阅管理';
    case 'sources':
      return '来源与账号';
  }
});

onMounted(() => {
  void bootstrap();
  startBackgroundLoops();
});

onBeforeUnmount(() => {
  stopBackgroundLoops();
});
</script>

<template>
  <div class="app-shell">
    <SidebarNav />

    <div class="app-main">
      <!-- Mobile Sticky Header (< 960px) -->
      <div class="mobile-topbar">
        <div class="mobile-topbar-left">
          <button
            type="button"
            class="mobile-menu-btn"
            aria-label="打开导航菜单"
            @click="mobileDrawerOpen = true"
          >
            <Menu :size="19" />
          </button>
          <BrandMark :size="26" compact />
          <span class="mobile-topbar-title">
            Shiome · {{ currentViewTitle }}
          </span>
        </div>

        <span
          v-if="totalUnreadCount > 0"
          class="mobile-unread-badge tabular"
        >
          {{ totalUnreadCount }} 未读
        </span>
      </div>

      <!-- Global Connection Error Banner -->
      <div v-if="connectionError" class="connection-banner">
        <div class="connection-banner-inner">
          <AlertCircle :size="16" />
          <span>{{ connectionError }}</span>
          <button
            type="button"
            class="btn btn-secondary btn-xs"
            @click="refreshAllCoreData(false)"
          >
            重新连接
          </button>
        </div>
      </div>

      <!-- Active View -->
      <main class="main-view-slot">
        <InboxView v-if="currentView === 'inbox'" />
        <ReviewsView v-else-if="currentView === 'reviews'" />
        <SubscriptionsView v-else-if="currentView === 'subscriptions'" />
        <SourcesView v-else />
      </main>
    </div>

    <!-- Global Modals & Toast Stack -->
    <SubscriptionModal />
    <AuthModal />
    <ToastContainer />
  </div>
</template>

<style scoped>
.main-view-slot {
  flex: 1;
  display: flex;
  flex-direction: column;
}

.mobile-unread-badge {
  padding: 3px 9px;
  border-radius: var(--radius-pill);
  background: var(--coral);
  color: #ffffff;
  font-size: 12px;
  font-weight: 700;
  white-space: nowrap;
}

.connection-banner {
  background: var(--danger-soft);
  border-bottom: 1px solid var(--danger-border);
  color: #8f221b;
  padding: 10px 20px;
}

.connection-banner-inner {
  max-width: 1120px;
  margin: 0 auto;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
  font-size: 13px;
}
</style>
