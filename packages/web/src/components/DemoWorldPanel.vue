<script setup lang="ts">
import { ref, watch } from 'vue';
import {
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Compass,
  FlaskConical,
  Info,
  RefreshCw,
} from 'lucide-vue-next';
import { useShiome } from '../composables/useShiome';
import { formatTimestamp } from '../utils/format';

const props = withDefaults(
  defineProps<{
    defaultExpanded?: boolean;
  }>(),
  {
    defaultExpanded: false,
  },
);

const {
  demoWorld,
  loading,
  switchingDemoStage,
  loadDemoWorld,
  switchDemoWorldStage,
} = useShiome();

const expanded = ref(props.defaultExpanded);
const userToggled = ref(false);

watch(
  () => props.defaultExpanded,
  (val) => {
    if (!userToggled.value) {
      expanded.value = val;
    }
  },
);

function toggleExpanded() {
  userToggled.value = true;
  expanded.value = !expanded.value;
}
</script>

<template>
  <section v-if="demoWorld" class="card demo-panel">
    <div class="demo-header">
      <button
        type="button"
        class="demo-header-toggle"
        :aria-expanded="expanded"
        @click="toggleExpanded"
      >
        <div class="demo-icon">
          <Compass :size="18" />
        </div>
        <div class="demo-title-block">
          <div class="demo-title-row">
            <h3 class="demo-title">离线演练阶段控制台</h3>
            <span class="badge badge-fictional">
              <FlaskConical :size="11" />
              <span>虚构演练，不访问真实站点</span>
            </span>
            <span class="badge badge-ink">当前阶段 {{ demoWorld.stage }}</span>
          </div>
          <p class="demo-subtitle">
            仅用于离线切换虚构来源（潮汐目录 / 汐信简报）的本地模拟快照，验证基线、跨站合并、限流失效与人工核对流程。
          </p>
        </div>
        <ChevronUp v-if="expanded" :size="18" class="toggle-chevron" />
        <ChevronDown v-else :size="18" class="toggle-chevron" />
      </button>
    </div>

    <div v-if="expanded" class="demo-body">
      <div class="callout callout-info">
        <Info :size="16" style="flex-shrink: 0; margin-top: 2px" />
        <div>
          此控制台仅影响本地虚构演练数据，绝不会访问任何真实站点，也不会私自创建订阅。切换阶段后请在「订阅管理」手动刷新对应虚构订阅或等待调度生效。
          <span v-if="demoWorld.updated_at" class="mono muted-note">
            （上次切换：{{ formatTimestamp(demoWorld.updated_at) }}）
          </span>
        </div>
      </div>

      <div class="stages-grid">
        <div
          v-for="item in demoWorld.stages"
          :key="item.stage"
          class="stage-card"
          :class="{ 'is-active': demoWorld.stage === item.stage }"
        >
          <div class="stage-top">
            <span class="stage-num mono">阶段 {{ item.stage }}</span>
            <span
              v-if="demoWorld.stage === item.stage"
              class="badge badge-jade"
            >
              <CheckCircle2 :size="12" />
              <span>当前快照</span>
            </span>
          </div>

          <h4 class="stage-title">{{ item.title }}</h4>
          <p class="stage-desc">{{ item.description }}</p>

          <ul v-if="item.highlights.length > 0" class="stage-highlights">
            <li v-for="(h, idx) in item.highlights" :key="idx">{{ h }}</li>
          </ul>

          <div class="stage-footer">
            <button
              type="button"
              class="btn btn-sm"
              :class="
                demoWorld.stage === item.stage
                  ? 'btn-soft-jade'
                  : 'btn-secondary'
              "
              :disabled="
                demoWorld.stage === item.stage || switchingDemoStage !== null
              "
              @click="switchDemoWorldStage(item.stage)"
            >
              <RefreshCw
                v-if="switchingDemoStage === item.stage"
                :size="13"
                class="spin"
              />
              <span>
                {{
                  demoWorld.stage === item.stage
                    ? '已处于此阶段'
                    : switchingDemoStage === item.stage
                      ? '切换中…'
                      : '切换至此阶段'
                }}
              </span>
            </button>
          </div>
        </div>
      </div>

      <div class="demo-bottom-bar">
        <button
          type="button"
          class="btn btn-ghost btn-sm"
          :disabled="loading.demoWorld"
          @click="loadDemoWorld(false)"
        >
          <RefreshCw :size="13" :class="{ spin: loading.demoWorld }" />
          <span>重新读取演练快照</span>
        </button>
      </div>
    </div>
  </section>
</template>

<style scoped>
.demo-panel {
  overflow: hidden;
  border-color: #dfd2b5;
  border-style: dashed;
  background: #fdfcf9;
}

.demo-header {
  border-bottom: 1px solid #ece3ce;
  background: linear-gradient(90deg, #faf6ec 0%, #fdfcf9 100%);
}

.demo-header-toggle {
  width: 100%;
  border: none;
  background: transparent;
  padding: 15px 18px;
  text-align: left;
  display: flex;
  align-items: center;
  gap: 12px;
}

.demo-icon {
  width: 34px;
  height: 34px;
  border-radius: var(--radius-sm);
  background: #efe6d1;
  color: #6d562d;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.demo-title-block {
  flex: 1;
  min-width: 0;
}

.demo-title-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.demo-title {
  margin: 0;
  font-size: 15px;
  font-weight: 700;
  color: var(--ink-deep);
}

.demo-subtitle {
  margin: 3px 0 0;
  font-size: 12.5px;
  color: var(--ink-muted);
}

.toggle-chevron {
  color: var(--ink-muted);
  flex-shrink: 0;
}

.demo-body {
  padding: 16px 18px 18px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.muted-note {
  font-size: 12px;
  opacity: 0.85;
}

.stages-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 12px;
}

.stage-card {
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  padding: 14px;
  background: var(--surface);
  display: flex;
  flex-direction: column;
  gap: 8px;
  transition: border-color 0.14s ease, box-shadow 0.14s ease;
}

.stage-card.is-active {
  border-color: var(--accent);
  background: #f5fbfc;
  box-shadow: 0 0 0 2px rgba(12, 116, 137, 0.12);
}

.stage-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.stage-num {
  font-size: 12px;
  font-weight: 700;
  color: var(--accent-hover);
}

.stage-title {
  margin: 0;
  font-size: 14px;
  font-weight: 700;
  color: var(--ink-deep);
}

.stage-desc {
  margin: 0;
  font-size: 12.5px;
  color: var(--ink-muted);
  line-height: 1.5;
}

.stage-highlights {
  margin: 2px 0 0;
  padding-left: 16px;
  font-size: 12px;
  color: var(--ink-slate);
  display: flex;
  flex-direction: column;
  gap: 3px;
  flex: 1;
}

.stage-footer {
  margin-top: 6px;
  padding-top: 8px;
  border-top: 1px solid #edf2f6;
}

.demo-bottom-bar {
  display: flex;
  justify-content: flex-end;
}
</style>
