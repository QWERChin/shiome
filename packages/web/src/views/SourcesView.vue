<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import {
  ChevronDown,
  ChevronUp,
  FlaskConical,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-vue-next';
import SourceCard from '../components/SourceCard.vue';
import RuntimePanel from '../components/RuntimePanel.vue';
import DemoWorldPanel from '../components/DemoWorldPanel.vue';
import { useShiome } from '../composables/useShiome';
import {
  AUTH_PRIVATE_NETWORK_ONLY_BANNER,
  getEffectiveSourceCategory,
  isFictionalSource,
} from '../utils/format';

type SourceFilterTab =
  | 'all'
  | 'real'
  | 'channel'
  | 'manga'
  | 'comic'
  | 'av'
  | 'fictional';

const isDev = import.meta.env.DEV;

const {
  visibleSources,
  authNetworkState,
  isAuthRestricted,
  demoWorld,
  loading,
  now,
  busySourceIds,
  loadHealth,
  loadSources,
  loadRuntime,
  loadDemoWorld,
  toggleSourcePaused,
  openAuthModal,
  openCreateSubscriptionWithPreset,
} = useShiome();

const activeTab = ref<SourceFilterTab>('all');
const demoSectionExpanded = ref(false);
const userToggledDemoSection = ref(false);

const realSources = computed(() =>
  visibleSources.value.filter((s) => !isFictionalSource(s.descriptor)),
);

const fictionalSources = computed(() =>
  visibleSources.value.filter((s) => isFictionalSource(s.descriptor)),
);

const hasFictionalSources = computed(() => fictionalSources.value.length > 0);

const categoryCounts = computed(() => {
  let channel = 0;
  let manga = 0;
  let comic = 0;
  let av = 0;
  for (const s of realSources.value) {
    const cat = getEffectiveSourceCategory(s.descriptor);
    if (cat === 'channel') channel += 1;
    else if (cat === 'manga') manga += 1;
    else if (cat === 'comic') comic += 1;
    else if (cat === 'av') av += 1;
  }
  return {
    all: visibleSources.value.length,
    real: realSources.value.length,
    channel,
    manga,
    comic,
    av,
    fictional: fictionalSources.value.length,
  };
});

const filterTabs = computed<
  Array<{ id: SourceFilterTab; label: string; count: number; fictional?: boolean }>
>(() => {
  const tabs: Array<{
    id: SourceFilterTab;
    label: string;
    count: number;
    fictional?: boolean;
  }> = [{ id: 'all', label: '全部', count: categoryCounts.value.all }];

  // Only show the separate "real" and "fictional" tabs when fictional sources are present
  if (hasFictionalSources.value) {
    tabs.push({
      id: 'real',
      label: '真实来源',
      count: categoryCounts.value.real,
    });
  }

  tabs.push(
    { id: 'channel', label: '即时频道', count: categoryCounts.value.channel },
    { id: 'manga', label: '普通漫画', count: categoryCounts.value.manga },
    { id: 'comic', label: '漫画画廊（18x）', count: categoryCounts.value.comic },
    { id: 'av', label: '影视榜单与目录', count: categoryCounts.value.av },
  );

  if (hasFictionalSources.value) {
    tabs.push({
      id: 'fictional',
      label: '离线演练',
      count: categoryCounts.value.fictional,
      fictional: true,
    });
  }

  return tabs;
});

const filteredRealSources = computed(() => {
  if (activeTab.value === 'all' || activeTab.value === 'real') {
    return realSources.value;
  }
  if (
    activeTab.value === 'channel' ||
    activeTab.value === 'manga' ||
    activeTab.value === 'comic' ||
    activeTab.value === 'av'
  ) {
    return realSources.value.filter(
      (s) => getEffectiveSourceCategory(s.descriptor) === activeTab.value,
    );
  }
  return [];
});

const showRealSection = computed(() => activeTab.value !== 'fictional');

const showFictionalSection = computed(
  () =>
    isDev &&
    (activeTab.value === 'all' || activeTab.value === 'fictional') &&
    (hasFictionalSources.value || demoWorld.value !== null),
);

const realSectionTitle = computed(() => {
  switch (activeTab.value) {
    case 'channel':
      return '真实来源 · 即时频道';
    case 'manga':
      return '真实来源 · 普通漫画';
    case 'comic':
      return '真实来源 · 漫画画廊（18x）';
    case 'av':
      return '真实来源 · 影视榜单与目录';
    default:
      return '真实来源';
  }
});

// Keep offline demo collapsed when real sources exist under 'all' so it does not clutter daily use,
// and expand automatically when user selects 'fictional' or when no real sources are registered yet.
watch(
  [activeTab, () => realSources.value.length],
  ([tab, realCount]) => {
    if (tab === 'fictional') {
      demoSectionExpanded.value = true;
      return;
    }
    if (!userToggledDemoSection.value) {
      demoSectionExpanded.value = realCount === 0;
    }
  },
  { immediate: true },
);

function toggleDemoSection() {
  userToggledDemoSection.value = true;
  demoSectionExpanded.value = !demoSectionExpanded.value;
}

async function refreshPage() {
  await Promise.all([
    loadHealth(true),
    loadSources(false),
    loadRuntime(true),
    loadDemoWorld(true),
  ]);
}
</script>

<template>
  <div class="sources-view">
    <header class="view-header">
      <div class="view-header-inner">
        <div class="view-title-group">
          <h1 class="view-title">来源与账号</h1>
          <p class="view-subtitle">
            {{
              isDev
                ? '区分真实来源与离线演练，查看固定访问主机、进程模型、账号授权与运行态'
                : '查看内置来源的固定访问主机、进程模型、账号授权与运行态'
            }}
          </p>
        </div>

        <div class="view-actions">
          <span
            v-if="authNetworkState === 'loopback'"
            class="badge badge-jade"
            title="当前经由本机回环连接访问，可直接完成账号授权"
          >
            <ShieldCheck :size="12" />
            <span>本机回环连接</span>
          </span>
          <span
            v-else-if="authNetworkState === 'remote_allowed'"
            class="badge badge-accent"
            title="当前经由局域网或 Tailscale 私网连接访问，可直接完成账号授权"
          >
            <ShieldCheck :size="12" />
            <span>私网远程 · 可授权</span>
          </span>
          <span
            v-else-if="authNetworkState === 'restricted'"
            class="badge badge-amber"
            title="当前连接不在允许授权的私网范围内，账号授权已禁用，公开来源与只读浏览正常可用"
          >
            <ShieldAlert :size="12" />
            <span>非私网 · 禁止授权</span>
          </span>

          <button
            type="button"
            class="btn btn-secondary btn-sm"
            :disabled="loading.sources"
            @click="refreshPage"
          >
            <RefreshCw :size="14" :class="{ spin: loading.sources }" />
            <span>刷新状态</span>
          </button>
        </div>
      </div>
    </header>

    <div class="view-body sources-body">
      <!-- Non-private Network Auth Restriction Banner -->
      <section
        v-if="isAuthRestricted"
        class="callout callout-amber auth-security-banner"
        role="status"
      >
        <ShieldAlert :size="18" style="flex-shrink: 0; margin-top: 2px" />
        <div class="auth-banner-content">
          <div class="auth-banner-title">
            当前连接不在允许授权的私网范围内（账号授权已禁用）
          </div>
          <div>{{ AUTH_PRIVATE_NETWORK_ONLY_BANNER }}</div>
        </div>
      </section>

      <!-- Category Filter Tabs -->
      <section class="filter-bar card" aria-label="来源分类筛选">
        <div class="category-tabs" role="tablist">
          <button
            v-for="tab in filterTabs"
            :key="tab.id"
            type="button"
            role="tab"
            :aria-selected="activeTab === tab.id"
            class="category-tab"
            :class="{
              'is-active': activeTab === tab.id,
              'is-fictional-tab': tab.fictional,
            }"
            @click="activeTab = tab.id"
          >
            <FlaskConical v-if="tab.fictional" :size="13" />
            <span>{{ tab.label }}</span>
            <span class="tab-count tabular">{{ tab.count }}</span>
          </button>
        </div>
        <span class="filter-readonly-note">
          查看来源描述与授权状态绝不启动采集子进程，也不会访问外部站点。
        </span>
      </section>

      <!-- Loading Placeholder -->
      <div
        v-if="visibleSources.length === 0 && loading.sources"
        class="card card-padded muted-box"
      >
        正在加载内置来源…
      </div>

      <!-- Real Sources Section -->
      <section
        v-if="
          showRealSection &&
          (realSources.length > 0 || activeTab !== 'all')
        "
        class="sources-section"
      >
        <div class="section-bar">
          <div class="section-title-wrap">
            <h2 class="section-title">
              {{ realSectionTitle }}（{{ filteredRealSources.length }}）
            </h2>
            <span class="badge badge-accent">仅做只读发现 · 按需手动建订阅</span>
          </div>
          <span class="section-note">
            所有外部请求均受固定主机白名单约束；暂停来源会保留历史命中、进度与订阅自身启停状态。
          </span>
        </div>

        <div
          v-if="filteredRealSources.length === 0"
          class="card card-padded muted-box"
        >
          {{
            hasFictionalSources
              ? '当前分类下暂无已启用的真实来源。你可以切换至「全部」或「离线演练」查看其他内置来源。'
              : '当前分类下暂无已启用的真实来源。你可以切换至「全部」查看其他内置来源。'
          }}
        </div>

        <div v-else class="sources-grid">
          <SourceCard
            v-for="source in filteredRealSources"
            :key="source.descriptor.id"
            :source="source"
            :now="now"
            :busy="busySourceIds.has(source.descriptor.id)"
            :auth-restricted="isAuthRestricted"
            @toggle-paused="toggleSourcePaused"
            @open-auth="(sid, accRef) => openAuthModal(sid, accRef)"
            @create-subscription="
              (sid, kind) => openCreateSubscriptionWithPreset(sid, kind)
            "
          />
        </div>
      </section>

      <!-- Fictional Demo Section (Elevated to top when 'fictional' tab is active) -->
      <section
        v-if="showFictionalSection && activeTab === 'fictional'"
        class="offline-demo-zone card"
      >
        <div class="demo-zone-header">
          <div class="demo-zone-title-wrap">
            <div class="demo-zone-title-row">
              <FlaskConical :size="17" class="demo-zone-icon" />
              <h2 class="section-title">
                离线演练（虚构来源 · {{ fictionalSources.length }}）
              </h2>
              <span class="badge badge-fictional">
                虚构演练，不访问真实站点
              </span>
            </div>
            <p class="demo-zone-subtitle">
              用于离线验证基线、跨站合并、分页失效与人工核对；完全本地模拟，与真实来源相互隔离。
            </p>
          </div>
        </div>

        <div class="demo-zone-body">
          <div v-if="fictionalSources.length > 0" class="sources-grid">
            <SourceCard
              v-for="source in fictionalSources"
              :key="source.descriptor.id"
              :source="source"
              :now="now"
              :busy="busySourceIds.has(source.descriptor.id)"
              :auth-restricted="isAuthRestricted"
              @toggle-paused="toggleSourcePaused"
              @open-auth="(sid, accRef) => openAuthModal(sid, accRef)"
              @create-subscription="
                (sid, kind) => openCreateSubscriptionWithPreset(sid, kind)
              "
            />
          </div>

          <DemoWorldPanel :default-expanded="true" />
        </div>
      </section>

      <!-- Live Runtime Process Pool Observability -->
      <RuntimePanel />

      <!-- Collapsible Offline Demo Section under 'all' tab (kept separated from real sources) -->
      <section
        v-if="showFictionalSection && activeTab === 'all'"
        class="offline-demo-zone card"
      >
        <button
          type="button"
          class="demo-zone-toggle"
          :aria-expanded="demoSectionExpanded"
          @click="toggleDemoSection"
        >
          <div class="demo-zone-title-wrap">
            <div class="demo-zone-title-row">
              <FlaskConical :size="17" class="demo-zone-icon" />
              <h2 class="section-title">
                离线演练分区（虚构来源 · {{ fictionalSources.length }}）
              </h2>
              <span class="badge badge-fictional">
                虚构演练，不访问真实站点
              </span>
            </div>
            <p class="demo-zone-subtitle">
              独立于真实来源的本地模拟环境（含虚构目录/简报与演练阶段控制台），日常使用可保持折叠。
            </p>
          </div>

          <span class="demo-zone-toggle-cta">
            <span>{{ demoSectionExpanded ? '收起演练区' : '展开演练区' }}</span>
            <ChevronUp v-if="demoSectionExpanded" :size="17" />
            <ChevronDown v-else :size="17" />
          </span>
        </button>

        <div v-if="demoSectionExpanded" class="demo-zone-body">
          <div v-if="fictionalSources.length > 0" class="sources-grid">
            <SourceCard
              v-for="source in fictionalSources"
              :key="source.descriptor.id"
              :source="source"
              :now="now"
              :busy="busySourceIds.has(source.descriptor.id)"
              :auth-restricted="isAuthRestricted"
              @toggle-paused="toggleSourcePaused"
              @open-auth="(sid, accRef) => openAuthModal(sid, accRef)"
              @create-subscription="
                (sid, kind) => openCreateSubscriptionWithPreset(sid, kind)
              "
            />
          </div>

          <DemoWorldPanel :default-expanded="realSources.length === 0" />
        </div>
      </section>
    </div>
  </div>
</template>

<style scoped>
.sources-body {
  display: flex;
  flex-direction: column;
  gap: 20px;
}

.auth-security-banner {
  padding: 13px 16px;
}

.auth-banner-content {
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.auth-banner-title {
  font-weight: 700;
  font-size: 13.5px;
}

.filter-bar {
  padding: 12px 14px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px 16px;
}

.category-tabs {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.category-tab {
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

.category-tab:hover {
  border-color: var(--border-strong);
  color: var(--ink-deep);
}

.category-tab.is-fictional-tab {
  border-style: dashed;
  border-color: #dfd2b5;
  background: #faf6ec;
  color: #755e36;
}

.category-tab.is-active {
  background: var(--ink-deep);
  border-color: var(--ink-deep);
  border-style: solid;
  color: #ffffff;
  font-weight: 600;
}

.category-tab.is-fictional-tab.is-active {
  background: #6d562d;
  border-color: #6d562d;
  color: #ffffff;
}

.tab-count {
  min-width: 18px;
  padding: 0 5px;
  border-radius: var(--radius-pill);
  background: rgba(14, 34, 53, 0.08);
  color: var(--ink-slate);
  font-size: 11.5px;
  font-weight: 700;
  text-align: center;
}

.category-tab.is-active .tab-count {
  background: rgba(255, 255, 255, 0.2);
  color: #ffffff;
}

.filter-readonly-note {
  font-size: 12px;
  color: var(--ink-subtle);
}

.sources-section {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.section-bar {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
}

.section-title-wrap {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.section-title {
  margin: 0;
  font-size: 16px;
  font-weight: 700;
  color: var(--ink-deep);
}

.section-note {
  font-size: 12.5px;
  color: var(--ink-muted);
}

.sources-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(340px, 1fr));
  gap: 16px;
}

.muted-box {
  color: var(--ink-muted);
  font-size: 13px;
}

/* Offline Demo Sandbox Zone */
.offline-demo-zone {
  border-color: #dfd2b5;
  border-style: dashed;
  background: #fcfaf4;
  overflow: hidden;
}

.demo-zone-header {
  padding: 16px 20px;
  border-bottom: 1px solid #ece3ce;
  background: linear-gradient(90deg, #f8f2e4 0%, #fcfaf4 100%);
}

.demo-zone-toggle {
  width: 100%;
  border: none;
  background: linear-gradient(90deg, #f8f2e4 0%, #fcfaf4 100%);
  padding: 16px 20px;
  text-align: left;
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 12px;
}

.demo-zone-title-wrap {
  flex: 1;
  min-width: 240px;
}

.demo-zone-title-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.demo-zone-icon {
  color: #755e36;
  flex-shrink: 0;
}

.demo-zone-subtitle {
  margin: 4px 0 0;
  font-size: 12.5px;
  color: var(--ink-muted);
}

.demo-zone-toggle-cta {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12.5px;
  font-weight: 600;
  color: #6d562d;
  padding: 5px 10px;
  border-radius: var(--radius-sm);
  background: rgba(117, 94, 54, 0.08);
  flex-shrink: 0;
}

.demo-zone-body {
  padding: 16px 20px 20px;
  border-top: 1px solid #ece3ce;
  display: flex;
  flex-direction: column;
  gap: 16px;
}

@media (max-width: 640px) {
  .sources-grid {
    grid-template-columns: minmax(0, 1fr);
    gap: 12px;
  }

  .filter-bar {
    padding: 10px 12px;
  }

  .category-tab {
    padding: 5px 10px;
    font-size: 12.5px;
  }

  .demo-zone-header,
  .demo-zone-toggle {
    padding: 13px 14px;
  }

  .demo-zone-body {
    padding: 12px 12px 14px;
    gap: 12px;
  }

  .demo-zone-title-wrap {
    min-width: 0;
  }
}
</style>
