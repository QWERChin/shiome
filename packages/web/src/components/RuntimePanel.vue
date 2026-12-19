<script setup lang="ts">
import { computed } from 'vue';
import {
  Activity,
  Cpu,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-vue-next';
import { useShiome } from '../composables/useShiome';
import {
  formatDurationMs,
  formatProcessState,
  formatRelativeTime,
  formatTimestamp,
} from '../utils/format';

const {
  health,
  authNetworkState,
  runtime,
  sources,
  loading,
  now,
  hasActiveRefreshes,
  loadRuntime,
} = useShiome();

const sourceNameMap = computed(() => {
  const map = new Map<string, string>();
  for (const s of sources.value) {
    map.set(s.descriptor.id, s.descriptor.name);
  }
  return map;
});

function sourceLabel(sourceId: string): string {
  return sourceNameMap.value.get(sourceId) ?? sourceId;
}

const poolPercent = computed(() => {
  if (!runtime.value || runtime.value.ordinary_pool.max_slots <= 0) return 0;
  return Math.min(
    100,
    Math.round(
      (runtime.value.ordinary_pool.used_slots /
        runtime.value.ordinary_pool.max_slots) *
        100,
    ),
  );
});
</script>

<template>
  <section class="card runtime-panel">
    <div class="panel-header">
      <div class="panel-title-wrap">
        <div class="panel-icon">
          <Cpu :size="18" />
        </div>
        <div>
          <h3 class="panel-title">采集进程池运行态</h3>
          <p class="panel-subtitle">
            实时观察普通来源池、排队队列与专用常驻进程；查询运行态不会启动任何子进程。
          </p>
        </div>
      </div>

      <div class="panel-header-right">
        <span
          v-if="authNetworkState === 'restricted'"
          class="badge badge-amber"
          title="非私网连接：账号授权已禁用，公开来源与只读查询正常运行"
        >
          <ShieldAlert :size="12" />
          <span>非私网连接 · 禁止授权</span>
        </span>
        <span
          v-else-if="authNetworkState === 'remote_allowed'"
          class="badge badge-accent"
          title="局域网或 Tailscale 私网连接：可直接完成来源账号授权"
        >
          <ShieldCheck :size="12" />
          <span>私网远程 · 允许授权</span>
        </span>
        <span
          v-else-if="authNetworkState === 'loopback'"
          class="badge badge-jade"
          title="本机回环连接：可直接完成来源账号授权"
        >
          <ShieldCheck :size="12" />
          <span>本机回环 · 允许授权</span>
        </span>
        <span
          v-if="hasActiveRefreshes"
          class="badge badge-accent"
        >
          <Activity :size="12" class="pulse-dot" />
          <span>每 2 秒自动同步</span>
        </span>
        <button
          type="button"
          class="btn btn-secondary btn-sm"
          :disabled="loading.runtime"
          @click="loadRuntime(false)"
        >
          <RefreshCw :size="13" :class="{ spin: loading.runtime }" />
          <span>刷新运行态</span>
        </button>
      </div>
    </div>

    <div v-if="!runtime" class="panel-empty">正在读取进程运行态…</div>

    <div v-else class="panel-body">
      <!-- Top Summary Metrics -->
      <div class="metrics-grid">
        <div class="metric-box">
          <div class="metric-label">调度器状态</div>
          <div class="metric-value">
            <span
              class="badge"
              :class="runtime.scheduler_running ? 'badge-jade' : 'badge-amber'"
            >
              {{ runtime.scheduler_running ? '运行中' : '已停止' }}
            </span>
          </div>
          <div class="metric-sub mono">
            快照 {{ formatTimestamp(runtime.now) }}
            <template v-if="health">
              · v{{ health.version }}（已运行 {{ formatDurationMs(health.uptime_ms) }}）
            </template>
          </div>
        </div>

        <div class="metric-box">
          <div class="metric-label">普通来源池槽位</div>
          <div class="metric-value mono">
            {{ runtime.ordinary_pool.used_slots }} /
            {{ runtime.ordinary_pool.max_slots }}
          </div>
          <div class="slot-bar" aria-hidden="true">
            <div class="slot-bar-fill" :style="{ width: `${poolPercent}%` }" />
          </div>
          <div class="metric-sub">
            空闲回收时长 {{ formatDurationMs(runtime.ordinary_pool.idle_ttl_ms) }}
          </div>
        </div>

        <div class="metric-box">
          <div class="metric-label">专用常驻进程</div>
          <div class="metric-value mono">
            {{ runtime.dedicated_processes.length }}
          </div>
          <div class="metric-sub">不占用普通池名额</div>
        </div>

        <div class="metric-box">
          <div class="metric-label">在途刷新</div>
          <div class="metric-value mono">
            {{ runtime.active_refreshes.length }}
          </div>
          <div class="metric-sub">
            等待队列 {{ runtime.ordinary_pool.queue.length }} 个来源
          </div>
        </div>
      </div>

      <!-- Active Refreshes -->
      <div v-if="runtime.active_refreshes.length > 0" class="sub-block">
        <div class="sub-block-title">进行中的刷新</div>
        <div class="runtime-table-wrap">
          <table class="runtime-table">
            <thead>
              <tr>
                <th>刷新 ID</th>
                <th>来源</th>
                <th>查询 / 账号</th>
                <th>已提交批次</th>
                <th>已检查条目</th>
                <th>耗时</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="ar in runtime.active_refreshes"
                :key="ar.refresh_id"
              >
                <td class="mono">#{{ ar.refresh_id }}</td>
                <td>{{ sourceLabel(ar.source_id) }}</td>
                <td class="mono">
                  查询 #{{ ar.query_id }}
                  <span v-if="ar.account_ref" class="muted">
                    · {{ ar.account_ref }}
                  </span>
                </td>
                <td class="mono">{{ ar.batches }}</td>
                <td class="mono">{{ ar.scanned }}</td>
                <td class="mono">{{ formatDurationMs(now - ar.started_at) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <!-- Ordinary Pool Slots & Dedicated Processes -->
      <div class="two-col-blocks">
        <div class="sub-block">
          <div class="sub-block-title">
            普通来源池进程（{{ runtime.ordinary_pool.slots.length }}）
          </div>
          <div
            v-if="runtime.ordinary_pool.slots.length === 0"
            class="quiet-empty"
          >
            当前没有驻留的普通来源子进程（按需启动）。
          </div>
          <div v-else class="slot-list">
            <div
              v-for="slot in runtime.ordinary_pool.slots"
              :key="`${slot.source_id}-${slot.pid}`"
              class="slot-card"
            >
              <div class="slot-card-top">
                <span class="slot-name">{{ sourceLabel(slot.source_id) }}</span>
                <span
                  class="badge"
                  :class="`badge-${formatProcessState(slot.state).tone}`"
                >
                  {{ formatProcessState(slot.state).label }}
                </span>
              </div>
              <div class="slot-meta mono">
                <span>PID {{ slot.pid ?? '—' }}</span>
                <span v-if="slot.active_refresh_id">
                  刷新 #{{ slot.active_refresh_id }}
                </span>
                <span v-else-if="slot.active_auth_session_id">
                  授权中
                </span>
                <span>最近活跃 {{ formatRelativeTime(slot.last_active_at, now) }}</span>
              </div>
            </div>
          </div>

          <!-- FIFO Queue -->
          <div
            v-if="runtime.ordinary_pool.queue.length > 0"
            class="queue-box"
          >
            <div class="queue-title">普通池等待队列（按来源先进先出）</div>
            <div class="queue-items">
              <div
                v-for="(q, idx) in runtime.ordinary_pool.queue"
                :key="q.source_id"
                class="queue-item"
              >
                <span class="mono">#{{ idx + 1 }}</span>
                <span>{{ sourceLabel(q.source_id) }}</span>
                <span class="badge badge-amber">{{ q.queued_queries }} 条查询</span>
                <span class="mono muted">
                  {{ formatRelativeTime(q.enqueued_at, now) }}入队
                </span>
              </div>
            </div>
          </div>
        </div>

        <div class="sub-block">
          <div class="sub-block-title">
            专用常驻进程（{{ runtime.dedicated_processes.length }}）
          </div>
          <div
            v-if="runtime.dedicated_processes.length === 0"
            class="quiet-empty"
          >
            当前没有运行中的专用来源进程（发起授权或刷新时按需启动）。
          </div>
          <div v-else class="slot-list">
            <div
              v-for="slot in runtime.dedicated_processes"
              :key="`${slot.source_id}-${slot.pid}`"
              class="slot-card"
            >
              <div class="slot-card-top">
                <span class="slot-name">{{ sourceLabel(slot.source_id) }}</span>
                <span
                  class="badge"
                  :class="`badge-${formatProcessState(slot.state).tone}`"
                >
                  {{ formatProcessState(slot.state).label }}
                </span>
              </div>
              <div class="slot-meta mono">
                <span>PID {{ slot.pid ?? '—' }}</span>
                <span v-if="slot.active_refresh_id">
                  刷新 #{{ slot.active_refresh_id }}
                </span>
                <span v-else-if="slot.active_auth_session_id">
                  授权会话进行中
                </span>
                <span>启动于 {{ formatRelativeTime(slot.started_at, now) }}</span>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.runtime-panel {
  overflow: hidden;
}

.panel-header {
  padding: 16px 20px;
  border-bottom: 1px solid var(--border);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  flex-wrap: wrap;
}

.panel-title-wrap {
  display: flex;
  align-items: center;
  gap: 12px;
}

.panel-icon {
  width: 36px;
  height: 36px;
  border-radius: var(--radius-sm);
  background: var(--accent-soft);
  color: var(--accent);
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.panel-title {
  margin: 0;
  font-size: 15.5px;
  font-weight: 700;
  color: var(--ink-deep);
}

.panel-subtitle {
  margin: 2px 0 0;
  font-size: 12.5px;
  color: var(--ink-muted);
}

.panel-header-right {
  display: flex;
  align-items: center;
  gap: 8px;
}

.panel-empty {
  padding: 24px 20px;
  font-size: 13px;
  color: var(--ink-muted);
}

.panel-body {
  padding: 18px 20px 20px;
  display: flex;
  flex-direction: column;
  gap: 18px;
}

.metrics-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(190px, 1fr));
  gap: 12px;
}

.metric-box {
  padding: 12px 14px;
  border-radius: var(--radius-sm);
  background: var(--surface-muted);
  border: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.metric-label {
  font-size: 12px;
  color: var(--ink-muted);
  font-weight: 500;
}

.metric-value {
  font-size: 20px;
  font-weight: 700;
  color: var(--ink-deep);
  line-height: 1.25;
}

.metric-sub {
  font-size: 11.5px;
  color: var(--ink-subtle);
}

.slot-bar {
  height: 5px;
  border-radius: var(--radius-pill);
  background: var(--border);
  overflow: hidden;
}

.slot-bar-fill {
  height: 100%;
  background: var(--accent);
  transition: width 0.2s ease;
}

.sub-block {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.sub-block-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--ink-slate);
}

.two-col-blocks {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(290px, 1fr));
  gap: 16px;
}

.quiet-empty {
  padding: 14px;
  border-radius: var(--radius-sm);
  border: 1px dashed var(--border-strong);
  background: var(--surface-muted);
  font-size: 12.5px;
  color: var(--ink-muted);
}

.slot-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.slot-card {
  padding: 10px 12px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border);
  background: var(--surface);
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.slot-card-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.slot-name {
  font-weight: 600;
  color: var(--ink-deep);
}

.slot-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  font-size: 12px;
  color: var(--ink-muted);
}

.queue-box {
  padding: 10px 12px;
  border-radius: var(--radius-sm);
  background: var(--amber-soft);
  border: 1px solid var(--amber-border);
}

.queue-title {
  font-size: 12px;
  font-weight: 600;
  color: #8f5802;
  margin-bottom: 6px;
}

.queue-items {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.queue-item {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  font-size: 12.5px;
  color: var(--ink-deep);
}

.runtime-table-wrap {
  overflow-x: auto;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
}

.runtime-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12.5px;
}

.runtime-table th,
.runtime-table td {
  padding: 8px 12px;
  text-align: left;
  border-bottom: 1px solid var(--border);
}

.runtime-table th {
  background: var(--surface-muted);
  color: var(--ink-muted);
  font-weight: 600;
}

.runtime-table tbody tr:last-child td {
  border-bottom: none;
}

.muted {
  color: var(--ink-subtle);
}
</style>
