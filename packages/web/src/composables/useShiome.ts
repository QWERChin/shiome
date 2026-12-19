import { computed, reactive, ref } from 'vue';
import type {
  ApiSecurityStatus,
  CreateSubscriptionRequest,
  DemoWorldStateResponse,
  HealthResponse,
  InboxFilter,
  InboxResponse,
  PatchSubscriptionRequest,
  QueryRefreshTriggerResult,
  QueryView,
  ReadonlySummaryResponse,
  ReviewsListResponse,
  ReviewStatus,
  RuntimeStatusResponse,
  SourceView,
  SubscriptionView,
  WorkView,
} from '@shiome/shared';
import { api, toFriendlyErrorMessage } from '../api/client';
import { formatTriggerOutcome, isFictionalSource } from '../utils/format';

export type NavView = 'inbox' | 'reviews' | 'subscriptions' | 'sources';

export type ToastTone = 'jade' | 'accent' | 'amber' | 'danger';

export interface ToastMessage {
  id: number;
  tone: ToastTone;
  title: string;
  detail?: string;
}

const VIEW_PATHS: Record<NavView, string> = {
  inbox: '/',
  reviews: '/reviews',
  subscriptions: '/subscriptions',
  sources: '/sources',
};

function parseViewFromPath(pathname: string): NavView {
  if (pathname.startsWith('/reviews')) return 'reviews';
  if (pathname.startsWith('/subscriptions')) return 'subscriptions';
  if (pathname.startsWith('/sources')) return 'sources';
  return 'inbox';
}

// Singleton reactive store for Shiome Web
const currentView = ref<NavView>(
  typeof window !== 'undefined'
    ? parseViewFromPath(window.location.pathname)
    : 'inbox',
);
const mobileDrawerOpen = ref(false);
const initialized = ref(false);
const bootstrapping = ref(false);
const connectionError = ref<string | null>(null);
const now = ref(Date.now());

const health = ref<HealthResponse | null>(null);
const security = ref<ApiSecurityStatus | null>(null);
const sources = ref<SourceView[]>([]);
const subscriptions = ref<SubscriptionView[]>([]);
const inbox = ref<InboxResponse | null>(null);
const reviews = ref<ReviewsListResponse | null>(null);
const runtime = ref<RuntimeStatusResponse | null>(null);
const readonlySummary = ref<ReadonlySummaryResponse | null>(null);
const demoWorld = ref<DemoWorldStateResponse | null>(null);

const loading = reactive({
  inbox: false,
  reviews: false,
  subscriptions: false,
  sources: false,
  runtime: false,
  demoWorld: false,
});

const inboxFilters = reactive<{
  filter: InboxFilter;
  subscriptionId: number | null;
  sourceId: string | null;
  search: string;
  limit: number;
  offset: number;
}>({
  filter: 'unread',
  subscriptionId: null,
  sourceId: null,
  search: '',
  limit: 50,
  offset: 0,
});

const reviewStatusTab = ref<ReviewStatus>('pending');

// Modals
const subscriptionModal = reactive<{
  open: boolean;
  editing: SubscriptionView | null;
  presetSourceId: string | null;
  presetKind: string | null;
}>({
  open: false,
  editing: null,
  presetSourceId: null,
  presetKind: null,
});

const authModal = reactive<{
  open: boolean;
  sourceId: string | null;
  initialAccountRef: string;
}>({
  open: false,
  sourceId: null,
  initialAccountRef: '',
});

// In-flight button trackers
const busyWorkIds = reactive(new Set<number>());
const busySubIds = reactive(new Set<number>());
const busyQueryIds = reactive(new Set<number>());
const busySourceIds = reactive(new Set<string>());
const busyReviewKeys = reactive(new Set<string>());
const markingAllRead = ref(false);
const refreshingAllSubs = ref(false);
const switchingDemoStage = ref<number | null>(null);

// Toasts
const toasts = ref<ToastMessage[]>([]);
const toastTimers = new Map<number, number>();
let nextToastId = 1;

function notify(tone: ToastTone, title: string, detail?: string, ms = 3200) {
  const normalizedDetail = detail?.trim() || undefined;
  const dupIdx = toasts.value.findIndex(
    (t) => t.title === title && t.detail === normalizedDetail,
  );
  if (dupIdx !== -1) {
    const existing = toasts.value[dupIdx]!;
    const existingTimer = toastTimers.get(existing.id);
    if (existingTimer !== undefined) {
      window.clearTimeout(existingTimer);
      toastTimers.delete(existing.id);
    }
    toasts.value.splice(dupIdx, 1);
  }

  const id = nextToastId++;
  toasts.value.push({ id, tone, title, detail: normalizedDetail });
  while (toasts.value.length > 3) {
    const removed = toasts.value.shift();
    if (removed) {
      const t = toastTimers.get(removed.id);
      if (t !== undefined) {
        window.clearTimeout(t);
        toastTimers.delete(removed.id);
      }
    }
  }
  if (ms > 0) {
    const timer = window.setTimeout(() => {
      dismissToast(id);
    }, ms);
    toastTimers.set(id, timer);
  }
}

function dismissToast(id: number) {
  const timer = toastTimers.get(id);
  if (timer !== undefined) {
    window.clearTimeout(timer);
    toastTimers.delete(id);
  }
  const idx = toasts.value.findIndex((t) => t.id === id);
  if (idx !== -1) {
    toasts.value.splice(idx, 1);
  }
}

// Derived selectors
// Hide fictional demo sources outside Vite dev mode while keeping raw `sources` for historical lookup
const visibleSources = computed(() =>
  import.meta.env.DEV
    ? sources.value
    : sources.value.filter((s) => !isFictionalSource(s.descriptor)),
);

const activeQueryIdSet = computed(() => {
  const ids = new Set<number>();
  if (runtime.value) {
    for (const item of runtime.value.active_refreshes) {
      ids.add(item.query_id);
    }
  }
  for (const sub of subscriptions.value) {
    for (const q of sub.queries) {
      if (q.last_refresh?.status === 'running') {
        ids.add(q.id);
      }
    }
  }
  return ids;
});

const hasActiveRefreshes = computed(() => {
  if (activeQueryIdSet.value.size > 0) return true;
  if (runtime.value && runtime.value.ordinary_pool.queue.length > 0) {
    return true;
  }
  return false;
});

const totalUnreadCount = computed(() => {
  if (readonlySummary.value) return readonlySummary.value.counts.unread;
  return inbox.value?.counts.unread ?? 0;
});

const pendingReviewCount = computed(() => {
  if (reviews.value) return reviews.value.counts.pending;
  if (readonlySummary.value) return readonlySummary.value.counts.pending_reviews;
  return inbox.value?.counts.pending_reviews ?? 0;
});

const subscriptionUnreadCounts = computed<Record<number, number>>(() => {
  const map: Record<number, number> = {};
  const unreadWorks = readonlySummary.value?.unread_works ?? [];
  for (const work of unreadWorks) {
    const seenSubIds = new Set<number>();
    for (const hit of work.hits) {
      seenSubIds.add(hit.subscription_id);
    }
    for (const subId of seenSubIds) {
      map[subId] = (map[subId] ?? 0) + 1;
    }
  }
  return map;
});

const attentionAccountCount = computed(() => {
  let count = 0;
  for (const src of visibleSources.value) {
    for (const acc of src.accounts) {
      if (
        acc.auth_status === 'auth_required' ||
        acc.auth_status === 'confirmation_required'
      ) {
        count += 1;
      }
    }
  }
  return count;
});

const failedQueryCount = computed(() => {
  let count = 0;
  for (const sub of subscriptions.value) {
    for (const q of sub.queries) {
      if (
        q.last_refresh?.status === 'failed' ||
        q.last_refresh?.status === 'interrupted'
      ) {
        count += 1;
      }
    }
  }
  return count;
});

export type AuthNetworkState = 'loopback' | 'remote_allowed' | 'restricted';

const authNetworkState = computed<AuthNetworkState | null>(() => {
  if (security.value === null) return null;
  if (!security.value.auth_allowed) return 'restricted';
  return security.value.request_is_loopback ? 'loopback' : 'remote_allowed';
});

const isAuthRestricted = computed(() => authNetworkState.value === 'restricted');

const isRemoteAuthAllowed = computed(
  () => authNetworkState.value === 'remote_allowed',
);

function markAuthRestricted() {
  security.value = {
    auth_loopback_only: false,
    request_is_loopback: false,
    auth_allowed: false,
  };
}

// Loaders
async function loadHealth(silent = true) {
  try {
    const res = await api.getHealth();
    health.value = res;
    if (res.security) {
      security.value = res.security;
    }
    connectionError.value = null;
  } catch (err) {
    connectionError.value = toFriendlyErrorMessage(err);
    if (!silent) notify('danger', '健康检查失败', connectionError.value);
  }
}

async function loadSources(silent = false) {
  loading.sources = true;
  try {
    const res = await api.listSources();
    sources.value = res.sources;
  } catch (err) {
    if (!silent) notify('danger', '加载来源列表失败', toFriendlyErrorMessage(err));
  } finally {
    loading.sources = false;
  }
}

async function loadSubscriptions(silent = false) {
  loading.subscriptions = true;
  try {
    const res = await api.listSubscriptions();
    subscriptions.value = res.subscriptions;
  } catch (err) {
    if (!silent) notify('danger', '加载订阅列表失败', toFriendlyErrorMessage(err));
  } finally {
    loading.subscriptions = false;
  }
}

async function loadInbox(silent = false) {
  loading.inbox = true;
  try {
    inbox.value = await api.getInbox({
      filter: inboxFilters.filter,
      subscription_id: inboxFilters.subscriptionId ?? undefined,
      source_id: inboxFilters.sourceId ?? undefined,
      search: inboxFilters.search.trim() || undefined,
      limit: inboxFilters.limit,
      offset: inboxFilters.offset,
    });
  } catch (err) {
    if (!silent) notify('danger', '加载收件箱失败', toFriendlyErrorMessage(err));
  } finally {
    loading.inbox = false;
  }
}

async function loadReviews(status: ReviewStatus = reviewStatusTab.value, silent = false) {
  loading.reviews = true;
  try {
    reviewStatusTab.value = status;
    reviews.value = await api.listReviews(status);
  } catch (err) {
    if (!silent) notify('danger', '加载待核对列表失败', toFriendlyErrorMessage(err));
  } finally {
    loading.reviews = false;
  }
}

async function loadRuntime(silent = true) {
  loading.runtime = true;
  try {
    const res = await api.getRuntime();
    runtime.value = res;
    if (res.security) {
      security.value = res.security;
    }
    now.value = Date.now();
  } catch (err) {
    if (!silent) notify('danger', '加载进程运行态失败', toFriendlyErrorMessage(err));
  } finally {
    loading.runtime = false;
  }
}

async function loadReadonlySummary(silent = true) {
  try {
    readonlySummary.value = await api.getReadonlySummary(200);
  } catch (err) {
    if (!silent) notify('danger', '加载只读摘要失败', toFriendlyErrorMessage(err));
  }
}

async function loadDemoWorld(silent = true) {
  if (!import.meta.env.DEV) return;
  loading.demoWorld = true;
  try {
    demoWorld.value = await api.getDemoWorld();
  } catch (err) {
    // Demo world endpoint is optional in some deployments
    if (!silent) notify('amber', '读取演练世界状态失败', toFriendlyErrorMessage(err));
  } finally {
    loading.demoWorld = false;
  }
}

async function refreshAllCoreData(silent = true) {
  await Promise.all([
    loadHealth(silent),
    loadSources(silent),
    loadSubscriptions(silent),
    loadInbox(silent),
    loadReviews(reviewStatusTab.value, silent),
    loadRuntime(silent),
    loadReadonlySummary(silent),
  ]);
}

async function bootstrap() {
  if (bootstrapping.value) return;
  bootstrapping.value = true;
  try {
    await Promise.all([
      loadHealth(true),
      loadSources(false),
      loadSubscriptions(false),
      loadInbox(false),
      loadReviews('pending', true),
      loadRuntime(true),
      loadReadonlySummary(true),
      loadDemoWorld(true),
    ]);
    // If default 'unread' is empty but there are works in 'all' (e.g. baseline only) and user hasn't switched yet,
    // keep 'unread' if subscriptions exist? Wait: keeping 'unread' or 'all' when empty?
    // Better to default cleanly: if unread === 0 and all > 0 on first boot, stay on 'all' so baseline items are immediately visible;
    // otherwise keep 'unread' (or if 0 subscriptions, empty welcome state shows regardless).
    if (
      !initialized.value &&
      inbox.value &&
      inbox.value.counts.unread === 0 &&
      inbox.value.counts.all > 0
    ) {
      inboxFilters.filter = 'all';
      await loadInbox(true);
    }
    initialized.value = true;
  } finally {
    bootstrapping.value = false;
  }
}

// Navigation
function navigateTo(view: NavView, pushHistory = true) {
  currentView.value = view;
  mobileDrawerOpen.value = false;
  if (pushHistory && typeof window !== 'undefined') {
    const targetPath = VIEW_PATHS[view];
    if (window.location.pathname !== targetPath) {
      window.history.pushState({ view }, '', targetPath);
    }
  }
  if (view === 'inbox') {
    void loadInbox(true);
    void loadReadonlySummary(true);
  } else if (view === 'reviews') {
    void loadReviews(reviewStatusTab.value, true);
  } else if (view === 'subscriptions') {
    void loadSubscriptions(true);
    void loadRuntime(true);
  } else if (view === 'sources') {
    void loadSources(true);
    void loadRuntime(true);
    void loadDemoWorld(true);
  }
}

function filterInboxBySubscription(subscriptionId: number | null) {
  inboxFilters.subscriptionId = subscriptionId;
  inboxFilters.offset = 0;
  navigateTo('inbox');
}

function setInboxFilter(filter: InboxFilter) {
  inboxFilters.filter = filter;
  inboxFilters.offset = 0;
  void loadInbox(false);
}

function resetInboxFilters() {
  inboxFilters.filter = 'all';
  inboxFilters.subscriptionId = null;
  inboxFilters.sourceId = null;
  inboxFilters.search = '';
  inboxFilters.offset = 0;
  void loadInbox(false);
}

// Work actions
async function toggleWorkRead(work: WorkView) {
  if (busyWorkIds.has(work.id)) return;
  busyWorkIds.add(work.id);
  try {
    if (work.read_at === null) {
      await api.markWorkRead(work.id);
      notify('jade', '已标为已读', work.title, 2600);
    } else {
      await api.markWorkUnread(work.id);
      notify('accent', '已恢复为未读', work.title, 2600);
    }
    await Promise.all([loadInbox(true), loadReadonlySummary(true)]);
  } catch (err) {
    notify('danger', '更新已读状态失败', toFriendlyErrorMessage(err));
  } finally {
    busyWorkIds.delete(work.id);
  }
}

async function markCurrentInboxRead() {
  if (markingAllRead.value || !inbox.value) return;
  if (
    inboxFilters.filter === 'baseline' ||
    inboxFilters.filter === 'read' ||
    inbox.value.filtered_unread <= 0
  ) {
    notify('amber', '当前筛选条件下没有未读作品');
    return;
  }

  const search = inboxFilters.search.trim();
  const payload: Parameters<typeof api.markWorksRead>[0] = {
    filter: inboxFilters.filter,
  };

  let hasScopedFilter = false;
  if (inboxFilters.subscriptionId !== null) {
    payload.subscription_id = inboxFilters.subscriptionId;
    hasScopedFilter = true;
  }
  if (inboxFilters.sourceId !== null) {
    payload.source_id = inboxFilters.sourceId;
    hasScopedFilter = true;
  }
  if (search.length > 0) {
    payload.search = search;
    hasScopedFilter = true;
  }
  if (!hasScopedFilter) {
    payload.all_unread = true;
  }

  markingAllRead.value = true;
  try {
    const res = await api.markWorksRead(payload);
    notify(
      'jade',
      res.updated_count > 0
        ? `已将 ${res.updated_count} 部作品标为已读`
        : '当前筛选下没有未读作品',
    );
    await Promise.all([loadInbox(true), loadReadonlySummary(true)]);
  } catch (err) {
    notify('danger', '批量标为已读失败', toFriendlyErrorMessage(err));
  } finally {
    markingAllRead.value = false;
  }
}

// Review actions
async function acceptReview(leftRef: number, rightRef: number) {
  const key = `${leftRef}:${rightRef}`;
  if (busyReviewKeys.has(key)) return;
  busyReviewKeys.add(key);
  try {
    const res = await api.acceptReview(leftRef, rightRef);
    notify(
      'jade',
      '已确认合并作品',
      res.merged_into_work_id
        ? `命中与已读状态已归并至作品 #${res.merged_into_work_id}`
        : '两条作品引用已合并并共享已读状态',
    );
    await Promise.all([
      loadReviews(reviewStatusTab.value, true),
      loadInbox(true),
      loadReadonlySummary(true),
    ]);
  } catch (err) {
    notify('danger', '合并作品失败', toFriendlyErrorMessage(err));
  } finally {
    busyReviewKeys.delete(key);
  }
}

async function rejectReview(leftRef: number, rightRef: number) {
  const key = `${leftRef}:${rightRef}`;
  if (busyReviewKeys.has(key)) return;
  busyReviewKeys.add(key);
  try {
    await api.rejectReview(leftRef, rightRef);
    notify('accent', '已否决合并', '已记录为不同作品，后续刷新不再重复提示');
    await Promise.all([
      loadReviews(reviewStatusTab.value, true),
      loadInbox(true),
      loadReadonlySummary(true),
    ]);
  } catch (err) {
    notify('danger', '提交核对决定失败', toFriendlyErrorMessage(err));
  } finally {
    busyReviewKeys.delete(key);
  }
}

// Subscription actions
async function createSubscription(body: CreateSubscriptionRequest) {
  const res = await api.createSubscription(body);
  notify('jade', '已创建订阅', `「${res.subscription.name}」包含 ${res.subscription.queries.length} 条查询`);
  await Promise.all([
    loadSubscriptions(true),
    loadSources(true),
    loadRuntime(true),
    loadReadonlySummary(true),
  ]);
  return res.subscription;
}

async function updateSubscription(id: number, body: PatchSubscriptionRequest) {
  const res = await api.patchSubscription(id, body);
  notify('jade', '已更新订阅', `「${res.subscription.name}」配置已保存`);
  await Promise.all([
    loadSubscriptions(true),
    loadSources(true),
    loadRuntime(true),
    loadInbox(true),
    loadReadonlySummary(true),
  ]);
  return res.subscription;
}

async function deleteSubscription(sub: SubscriptionView) {
  if (busySubIds.has(sub.id)) return;
  busySubIds.add(sub.id);
  try {
    await api.deleteSubscription(sub.id);
    if (inboxFilters.subscriptionId === sub.id) {
      inboxFilters.subscriptionId = null;
    }
    notify('accent', '已删除订阅', `「${sub.name}」已移除`);
    await Promise.all([
      loadSubscriptions(true),
      loadSources(true),
      loadRuntime(true),
      loadInbox(true),
      loadReadonlySummary(true),
    ]);
  } catch (err) {
    notify('danger', '删除订阅失败', toFriendlyErrorMessage(err));
  } finally {
    busySubIds.delete(sub.id);
  }
}

async function toggleSubscriptionEnabled(sub: SubscriptionView) {
  if (busySubIds.has(sub.id)) return;
  busySubIds.add(sub.id);
  try {
    const nextEnabled = !sub.enabled;
    await api.patchSubscription(sub.id, { enabled: nextEnabled });
    notify(
      nextEnabled ? 'jade' : 'amber',
      nextEnabled ? '已启用订阅' : '已暂停订阅',
      `「${sub.name}」${nextEnabled ? '已恢复自动调度' : '已停止自动调度，历史命中与进度保留'}`,
    );
    await Promise.all([
      loadSubscriptions(true),
      loadSources(true),
      loadRuntime(true),
    ]);
  } catch (err) {
    notify('danger', '切换订阅状态失败', toFriendlyErrorMessage(err));
  } finally {
    busySubIds.delete(sub.id);
  }
}

function summarizeTriggerResults(
  title: string,
  results: QueryRefreshTriggerResult[],
) {
  if (results.length === 0) {
    notify('amber', title, '该订阅下暂无活跃查询');
    return;
  }
  const counts = new Map<string, number>();
  for (const r of results) {
    counts.set(r.outcome, (counts.get(r.outcome) ?? 0) + 1);
  }
  const parts: string[] = [];
  for (const [outcome, count] of counts.entries()) {
    const label = formatTriggerOutcome(
      outcome as QueryRefreshTriggerResult['outcome'],
    );
    parts.push(results.length === 1 ? label : `${label} ${count} 条`);
  }
  const hasStart =
    (counts.get('started') ?? 0) > 0 || (counts.get('queued') ?? 0) > 0;
  const hasBlocker =
    (counts.get('rate_limited') ?? 0) > 0 ||
    (counts.get('auth_required') ?? 0) > 0 ||
    (counts.get('source_paused') ?? 0) > 0 ||
    (counts.get('source_missing') ?? 0) > 0;
  const tone: ToastTone = hasStart ? 'accent' : hasBlocker ? 'amber' : 'jade';
  notify(tone, title, parts.join(' · '));
}

async function triggerSubscriptionRefresh(sub: SubscriptionView) {
  if (busySubIds.has(sub.id)) return;
  busySubIds.add(sub.id);
  try {
    const res = await api.refreshSubscription(sub.id);
    summarizeTriggerResults(`刷新「${sub.name}」`, res.results);
    await Promise.all([
      loadSubscriptions(true),
      loadRuntime(true),
      loadSources(true),
    ]);
    scheduleFastPoll();
  } catch (err) {
    notify('danger', `刷新「${sub.name}」失败`, toFriendlyErrorMessage(err));
  } finally {
    busySubIds.delete(sub.id);
  }
}

async function triggerQueryRefresh(query: QueryView) {
  if (busyQueryIds.has(query.id)) return;
  busyQueryIds.add(query.id);
  try {
    const res = await api.refreshQuery(query.id);
    const label = formatTriggerOutcome(res.result.outcome);
    const tone: ToastTone =
      res.result.outcome === 'started' || res.result.outcome === 'queued'
        ? 'accent'
        : res.result.outcome === 'already_running'
          ? 'jade'
          : 'amber';
    notify(tone, `查询 #${query.id}：${label}`, res.result.message);
    await Promise.all([
      loadSubscriptions(true),
      loadRuntime(true),
      loadSources(true),
    ]);
    scheduleFastPoll();
  } catch (err) {
    notify('danger', `刷新查询 #${query.id} 失败`, toFriendlyErrorMessage(err));
  } finally {
    busyQueryIds.delete(query.id);
  }
}

async function triggerAllEnabledRefreshes() {
  if (refreshingAllSubs.value) return;
  const targets = subscriptions.value.filter((s) => s.enabled);
  if (targets.length === 0) {
    notify('amber', '没有可刷新的已启用订阅');
    return;
  }
  refreshingAllSubs.value = true;
  try {
    const allResults: QueryRefreshTriggerResult[] = [];
    for (const sub of targets) {
      try {
        const res = await api.refreshSubscription(sub.id);
        allResults.push(...res.results);
      } catch (err) {
        notify('danger', `触发「${sub.name}」失败`, toFriendlyErrorMessage(err));
      }
    }
    if (allResults.length > 0) {
      summarizeTriggerResults(`已触发 ${targets.length} 条订阅刷新`, allResults);
    }
    await Promise.all([
      loadSubscriptions(true),
      loadRuntime(true),
      loadSources(true),
    ]);
    scheduleFastPoll();
  } finally {
    refreshingAllSubs.value = false;
  }
}

// Source actions
async function toggleSourcePaused(source: SourceView) {
  const sourceId = source.descriptor.id;
  if (busySourceIds.has(sourceId)) return;
  busySourceIds.add(sourceId);
  try {
    const nextPaused = !source.paused;
    await api.patchSource(sourceId, { paused: nextPaused });
    notify(
      nextPaused ? 'amber' : 'jade',
      nextPaused ? `已暂停来源「${source.descriptor.name}」` : `已恢复来源「${source.descriptor.name}」`,
      nextPaused
        ? '已停止调度并中断在途刷新，历史命中、进度与订阅自身启停状态保持不变'
        : '来源已恢复可用',
    );
    await Promise.all([
      loadSources(true),
      loadSubscriptions(true),
      loadRuntime(true),
    ]);
  } catch (err) {
    notify('danger', '更新来源状态失败', toFriendlyErrorMessage(err));
  } finally {
    busySourceIds.delete(sourceId);
  }
}

async function switchDemoWorldStage(stage: number) {
  if (!import.meta.env.DEV) return;
  if (switchingDemoStage.value !== null) return;
  switchingDemoStage.value = stage;
  try {
    const updated = await api.updateDemoWorld(stage);
    demoWorld.value = updated;
    const info = updated.stages.find((s) => s.stage === stage);
    notify(
      'jade',
      `演练快照已切换至阶段 ${stage}`,
      info ? `${info.title}（请在订阅管理手动刷新或等待调度生效）` : undefined,
    );
  } catch (err) {
    notify('danger', '切换演练阶段失败', toFriendlyErrorMessage(err));
  } finally {
    switchingDemoStage.value = null;
  }
}

// Modals
function openCreateSubscriptionModal() {
  subscriptionModal.editing = null;
  subscriptionModal.presetSourceId = null;
  subscriptionModal.presetKind = null;
  subscriptionModal.open = true;
}

function openCreateSubscriptionWithPreset(sourceId: string, kind?: string) {
  subscriptionModal.editing = null;
  subscriptionModal.presetSourceId = sourceId;
  subscriptionModal.presetKind = kind ?? null;
  subscriptionModal.open = true;
}

function openEditSubscriptionModal(sub: SubscriptionView) {
  subscriptionModal.editing = sub;
  subscriptionModal.presetSourceId = null;
  subscriptionModal.presetKind = null;
  subscriptionModal.open = true;
}

function closeSubscriptionModal() {
  subscriptionModal.open = false;
  subscriptionModal.editing = null;
  subscriptionModal.presetSourceId = null;
  subscriptionModal.presetKind = null;
}

function openAuthModal(sourceId: string, initialAccountRef = '') {
  authModal.sourceId = sourceId;
  authModal.initialAccountRef = initialAccountRef;
  authModal.open = true;
}

function closeAuthModal() {
  authModal.open = false;
  authModal.sourceId = null;
  authModal.initialAccountRef = '';
}

// Adaptive Polling & Clock Loop
let pollTimer: number | null = null;
let clockTimer: number | null = null;
let wasActiveLastPoll = false;
let fastBurstCycles = 0;
let startedLoops = false;

function scheduleFastPoll() {
  fastBurstCycles = 4; // keep fast 2s polling briefly right after manual trigger
  if (pollTimer !== null) {
    window.clearTimeout(pollTimer);
    pollTimer = null;
  }
  scheduleNextPoll(1200);
}

function scheduleNextPoll(overrideDelayMs?: number) {
  if (typeof window === 'undefined') return;
  if (pollTimer !== null) {
    window.clearTimeout(pollTimer);
  }
  const active = hasActiveRefreshes.value || fastBurstCycles > 0;
  const delay = overrideDelayMs ?? (active ? 2000 : 15000);
  pollTimer = window.setTimeout(() => {
    void runPollTick();
  }, delay);
}

async function runPollTick() {
  if (typeof document !== 'undefined' && document.hidden) {
    scheduleNextPoll(5000);
    return;
  }

  const prevActive = wasActiveLastPoll || hasActiveRefreshes.value;
  if (fastBurstCycles > 0) {
    fastBurstCycles -= 1;
  }

  await loadRuntime(true);
  const nowActive = hasActiveRefreshes.value;

  if (nowActive || prevActive) {
    await Promise.all([loadSubscriptions(true), loadSources(true)]);
    // Refresh inbox / reviews / summary on completion or while watching inbox
    if (
      (prevActive && !nowActive) ||
      currentView.value === 'inbox' ||
      currentView.value === 'reviews'
    ) {
      await Promise.all([
        loadInbox(true),
        loadReviews(reviewStatusTab.value, true),
        loadReadonlySummary(true),
      ]);
    }
  } else {
    // Gentle idle check so scheduled refreshes reflect naturally
    await Promise.all([
      loadReadonlySummary(true),
      currentView.value === 'subscriptions'
        ? loadSubscriptions(true)
        : Promise.resolve(),
      currentView.value === 'sources' ? loadSources(true) : Promise.resolve(),
    ]);
  }

  wasActiveLastPoll = nowActive;
  scheduleNextPoll();
}

function startBackgroundLoops() {
  if (startedLoops || typeof window === 'undefined') return;
  startedLoops = true;

  window.addEventListener('popstate', () => {
    currentView.value = parseViewFromPath(window.location.pathname);
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && initialized.value) {
      now.value = Date.now();
      scheduleNextPoll(400);
    }
  });

  clockTimer = window.setInterval(() => {
    now.value = Date.now();
  }, 1000);

  scheduleNextPoll(3000);
}

export function stopBackgroundLoops() {
  if (pollTimer !== null) {
    window.clearTimeout(pollTimer);
    pollTimer = null;
  }
  if (clockTimer !== null) {
    window.clearInterval(clockTimer);
    clockTimer = null;
  }
  startedLoops = false;
}

export function useShiome() {
  return {
    // state
    currentView,
    mobileDrawerOpen,
    initialized,
    bootstrapping,
    connectionError,
    now,
    health,
    security,
    sources,
    subscriptions,
    inbox,
    reviews,
    runtime,
    readonlySummary,
    demoWorld,
    loading,
    inboxFilters,
    reviewStatusTab,
    subscriptionModal,
    authModal,
    busyWorkIds,
    busySubIds,
    busyQueryIds,
    busySourceIds,
    busyReviewKeys,
    markingAllRead,
    refreshingAllSubs,
    switchingDemoStage,
    toasts,

    // computed
    visibleSources,
    activeQueryIdSet,
    hasActiveRefreshes,
    totalUnreadCount,
    pendingReviewCount,
    subscriptionUnreadCounts,
    attentionAccountCount,
    failedQueryCount,
    authNetworkState,
    isAuthRestricted,
    isRemoteAuthAllowed,

    // actions
    notify,
    dismissToast,
    markAuthRestricted,
    bootstrap,
    startBackgroundLoops,
    refreshAllCoreData,
    loadHealth,
    loadSources,
    loadSubscriptions,
    loadInbox,
    loadReviews,
    loadRuntime,
    loadReadonlySummary,
    loadDemoWorld,
    navigateTo,
    filterInboxBySubscription,
    setInboxFilter,
    resetInboxFilters,
    toggleWorkRead,
    markCurrentInboxRead,
    acceptReview,
    rejectReview,
    createSubscription,
    updateSubscription,
    deleteSubscription,
    toggleSubscriptionEnabled,
    triggerSubscriptionRefresh,
    triggerQueryRefresh,
    triggerAllEnabledRefreshes,
    toggleSourcePaused,
    switchDemoWorldStage,
    openCreateSubscriptionModal,
    openCreateSubscriptionWithPreset,
    openEditSubscriptionModal,
    closeSubscriptionModal,
    openAuthModal,
    closeAuthModal,
    scheduleFastPoll,
  };
}
