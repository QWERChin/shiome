<script setup lang="ts">
import { computed } from 'vue';
import type { ReviewStatus } from '@shiome/shared';
import {
  AlertTriangle,
  Calendar,
  Check,
  CheckCircle2,
  Clock,
  GitCompareArrows,
  Hash,
  Info,
  RefreshCw,
  X,
} from 'lucide-vue-next';
import { useShiome } from '../composables/useShiome';
import {
  formatMetadataKey,
  formatMetadataValue,
  formatTimestamp,
  formatWorkKeyBadge,
} from '../utils/format';

const {
  reviews,
  reviewStatusTab,
  loading,
  busyReviewKeys,
  loadReviews,
  acceptReview,
  rejectReview,
} = useShiome();

const tabs = computed<
  Array<{ id: ReviewStatus; label: string; count: number }>
>(() => [
  {
    id: 'pending',
    label: '待核对',
    count: reviews.value?.counts.pending ?? 0,
  },
  {
    id: 'accepted',
    label: '已合并',
    count: reviews.value?.counts.accepted ?? 0,
  },
  {
    id: 'rejected',
    label: '已否决',
    count: reviews.value?.counts.rejected ?? 0,
  },
]);

function isBusy(leftRef: number, rightRef: number): boolean {
  return busyReviewKeys.has(`${leftRef}:${rightRef}`);
}
</script>

<template>
  <div class="reviews-view">
    <header class="view-header">
      <div class="view-header-inner">
        <div class="view-title-group">
          <h1 class="view-title">待核对</h1>
          <p class="view-subtitle">
            缺少可靠跨站标识的同名作品引用不自动合并，请对照元数据后人工确认
          </p>
        </div>

        <div class="view-actions">
          <button
            type="button"
            class="btn btn-secondary btn-sm"
            :disabled="loading.reviews"
            @click="loadReviews(reviewStatusTab, false)"
          >
            <RefreshCw :size="14" :class="{ spin: loading.reviews }" />
            <span>刷新候选</span>
          </button>
        </div>
      </div>
    </header>

    <div class="view-body">
      <div class="tabs-bar">
        <button
          v-for="tab in tabs"
          :key="tab.id"
          type="button"
          class="review-tab"
          :class="{ 'is-active': reviewStatusTab === tab.id }"
          @click="loadReviews(tab.id, false)"
        >
          <span>{{ tab.label }}</span>
          <span
            class="tab-count tabular"
            :class="{ 'is-amber': tab.id === 'pending' && tab.count > 0 }"
          >
            {{ tab.count }}
          </span>
        </button>
      </div>

      <div
        v-if="reviewStatusTab === 'pending' && (reviews?.reviews.length ?? 0) > 0"
        class="callout callout-info"
        style="margin-bottom: 16px"
      >
        <Info :size="16" style="flex-shrink: 0; margin-top: 2px" />
        <div>
          确认合并将保留最早发现的作品、全部标识与命中记录，并共享已读状态（任一已读即合并后已读；若包含未读新增则不会吞并未读）。选择「不是同一作品」后，后续刷新不再重复提示这对引用。
        </div>
      </div>

      <div
        v-if="!reviews && loading.reviews"
        class="card card-padded muted-center"
      >
        正在加载核对列表…
      </div>

      <div
        v-else-if="reviews && reviews.reviews.length === 0"
        class="empty-state"
      >
        <div class="empty-state-icon">
          <GitCompareArrows :size="24" />
        </div>
        <h2 class="empty-state-title">
          {{
            reviewStatusTab === 'pending'
              ? '暂无待核对候选'
              : reviewStatusTab === 'accepted'
                ? '暂无已合并记录'
                : '暂无已否决记录'
          }}
        </h2>
        <p class="empty-state-desc">
          {{
            reviewStatusTab === 'pending'
              ? '当不同来源出现同名作品但缺少共同标识时，Shiome 会在此列出对照证据，不会凭标题静默合并。'
              : '完成人工核对后的历史决定会留存在此，避免重复打扰。'
          }}
        </p>
      </div>

      <div v-else-if="reviews" class="review-list">
        <article
          v-for="review in reviews.reviews"
          :key="`${review.left_ref}-${review.right_ref}`"
          class="card review-card"
        >
          <div class="review-card-header">
            <div class="review-head-left">
              <span
                class="badge"
                :class="
                  review.status === 'pending'
                    ? 'badge-amber'
                    : review.status === 'accepted'
                      ? 'badge-jade'
                      : 'badge-neutral'
                "
              >
                {{
                  review.status === 'pending'
                    ? '待核对'
                    : review.status === 'accepted'
                      ? '已合并'
                      : '已否决'
                }}
              </span>
              <span class="mono pair-id">
                引用 #{{ review.left_ref }} ↔ 引用 #{{ review.right_ref }}
              </span>
            </div>

            <span v-if="review.reason" class="review-reason">
              提示原因：{{ review.reason }}
            </span>
          </div>

          <!-- Side-by-side comparison -->
          <div class="compare-grid">
            <div
              v-for="side in [
                { label: '作品引用 A', data: review.left },
                { label: '作品引用 B', data: review.right },
              ]"
              :key="side.label"
              class="side-card"
            >
              <div class="side-card-top">
                <span class="side-label">{{ side.label }}</span>
                <span class="badge badge-accent">
                  {{ side.data.source_name }}
                </span>
                <span
                  v-if="side.data.work_baseline"
                  class="badge badge-neutral"
                >
                  基线存量
                </span>
                <span
                  v-if="side.data.work_read_at !== null"
                  class="badge badge-jade"
                >
                  已读
                </span>
                <span
                  v-else-if="!side.data.work_baseline"
                  class="badge badge-coral"
                >
                  未读
                </span>
              </div>

              <h3 class="side-title">{{ side.data.title }}</h3>

              <div class="side-details">
                <div class="detail-row">
                  <span class="dk">所属作品</span>
                  <span class="dv mono">
                    #{{ side.data.work_id }}（{{ side.data.work_hit_count }} 次命中）
                  </span>
                </div>
                <div class="detail-row">
                  <span class="dk">来源条目 ID</span>
                  <span class="dv mono">{{ side.data.entry_remote_id }}</span>
                </div>
                <div class="detail-row">
                  <span class="dk">引用 ID</span>
                  <span class="dv mono">{{ side.data.ref_local_id }}</span>
                </div>
                <div class="detail-row">
                  <span class="dk">
                    <Clock :size="11" /> 首次发现
                  </span>
                  <span class="dv mono">
                    {{ formatTimestamp(side.data.work_first_seen_at) }}
                  </span>
                </div>
                <div v-if="side.data.entry_published" class="detail-row">
                  <span class="dk">
                    <Calendar :size="11" /> 原站日期
                  </span>
                  <span class="dv mono">{{ side.data.entry_published }}</span>
                </div>
              </div>

              <!-- Keys -->
              <div
                v-if="side.data.work_keys.length > 0 || side.data.key"
                class="side-keys"
              >
                <span
                  v-for="k in side.data.work_keys"
                  :key="`${k.namespace}:${k.value}`"
                  class="key-tag mono"
                  :title="formatWorkKeyBadge(k).namespaceLabel"
                >
                  <Hash :size="11" />
                  <span>{{ formatWorkKeyBadge(k).namespaceLabel }} · {{ k.namespace }}:{{ k.value }}</span>
                </span>
                <span
                  v-if="
                    side.data.key &&
                    !side.data.work_keys.some(
                      (wk) =>
                        wk.namespace === side.data.key?.namespace &&
                        wk.value === side.data.key?.value,
                    )
                  "
                  class="key-tag mono"
                  :title="formatWorkKeyBadge(side.data.key).namespaceLabel"
                >
                  <Hash :size="11" />
                  <span>{{ formatWorkKeyBadge(side.data.key).namespaceLabel }} · {{ side.data.key.namespace }}:{{ side.data.key.value }}</span>
                </span>
              </div>

              <!-- Metadata -->
              <div
                v-if="
                  side.data.metadata &&
                  Object.keys(side.data.metadata).length > 0
                "
                class="side-metadata"
              >
                <span
                  v-for="(val, key) in side.data.metadata"
                  :key="key"
                  class="side-meta-chip"
                >
                  <strong>{{ formatMetadataKey(String(key)) }}：</strong>{{ formatMetadataValue(val, String(key)) }}
                </span>
              </div>
            </div>
          </div>

          <!-- Matched & Conflicting fields -->
          <div
            v-if="
              review.matched_fields.length > 0 ||
              review.conflicting_fields.length > 0
            "
            class="diff-section"
          >
            <div v-if="review.matched_fields.length > 0" class="diff-group">
              <div class="diff-heading diff-heading-match">
                <CheckCircle2 :size="14" />
                <span>相符字段（{{ review.matched_fields.length }}）</span>
              </div>
              <div class="diff-chips">
                <span
                  v-for="item in review.matched_fields"
                  :key="`m-${item.field}`"
                  class="diff-chip diff-chip-match"
                >
                  <strong>{{ formatMetadataKey(item.field) }}：</strong>
                  <span>{{ item.left ?? item.right ?? '—' }}</span>
                </span>
              </div>
            </div>

            <div
              v-if="review.conflicting_fields.length > 0"
              class="diff-group"
            >
              <div class="diff-heading diff-heading-conflict">
                <AlertTriangle :size="14" />
                <span>差异 / 冲突字段（{{ review.conflicting_fields.length }}）</span>
              </div>
              <div class="diff-chips">
                <span
                  v-for="item in review.conflicting_fields"
                  :key="`c-${item.field}`"
                  class="diff-chip diff-chip-conflict"
                >
                  <strong>{{ formatMetadataKey(item.field) }}：</strong>
                  <span>A「{{ item.left ?? '无' }}」</span>
                  <span class="vs-sep">vs</span>
                  <span>B「{{ item.right ?? '无' }}」</span>
                </span>
              </div>
            </div>
          </div>

          <!-- Pending Actions -->
          <div v-if="review.status === 'pending'" class="review-actions">
            <button
              type="button"
              class="btn btn-secondary"
              :disabled="isBusy(review.left_ref, review.right_ref)"
              @click="rejectReview(review.left_ref, review.right_ref)"
            >
              <X :size="15" />
              <span>不是同一作品（不再提示）</span>
            </button>
            <button
              type="button"
              class="btn btn-primary"
              :disabled="isBusy(review.left_ref, review.right_ref)"
              @click="acceptReview(review.left_ref, review.right_ref)"
            >
              <Check :size="15" />
              <span>确认合并（共享已读）</span>
            </button>
          </div>
        </article>
      </div>
    </div>
  </div>
</template>

<style scoped>
.tabs-bar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 16px;
}

.review-tab {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 7px 14px;
  border-radius: var(--radius-pill);
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--ink-muted);
  font-size: 13.5px;
  font-weight: 500;
  transition: all 0.14s ease;
}

.review-tab:hover {
  border-color: var(--border-strong);
  color: var(--ink-deep);
}

.review-tab.is-active {
  background: var(--ink-deep);
  border-color: var(--ink-deep);
  color: #ffffff;
  font-weight: 600;
}

.tab-count {
  min-width: 19px;
  padding: 0 6px;
  border-radius: var(--radius-pill);
  background: var(--canvas-subtle);
  color: var(--ink-slate);
  font-size: 11.5px;
  font-weight: 700;
  text-align: center;
}

.review-tab.is-active .tab-count {
  background: rgba(255, 255, 255, 0.2);
  color: #ffffff;
}

.tab-count.is-amber {
  background: var(--amber);
  color: #ffffff;
}

.muted-center {
  text-align: center;
  color: var(--ink-muted);
}

.review-list {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.review-card {
  overflow: hidden;
}

.review-card-header {
  padding: 13px 18px;
  background: var(--surface-muted);
  border-bottom: 1px solid var(--border);
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
}

.review-head-left {
  display: flex;
  align-items: center;
  gap: 10px;
}

.pair-id {
  font-size: 12.5px;
  color: var(--ink-muted);
}

.review-reason {
  font-size: 12.5px;
  color: var(--ink-slate);
  font-weight: 500;
}

.compare-grid {
  padding: 16px 18px;
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 14px;
}

.side-card {
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: #fcfdfe;
  padding: 14px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.side-card-top {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.side-label {
  font-size: 11.5px;
  font-weight: 700;
  color: var(--ink-subtle);
  margin-right: 2px;
}

.side-title {
  margin: 0;
  font-size: 15.5px;
  font-weight: 700;
  color: var(--ink-deep);
  line-height: 1.4;
}

.side-details {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.detail-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
  font-size: 12.5px;
}

.dk {
  color: var(--ink-subtle);
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.dv {
  color: var(--ink-deep);
  text-align: right;
  word-break: break-all;
}

.side-keys {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.key-tag {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 2px 7px;
  border-radius: var(--radius-xs);
  background: #eef3f8;
  border: 1px solid var(--border);
  font-size: 11.5px;
  color: var(--ink-slate);
}

.side-metadata {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  padding-top: 8px;
  border-top: 1px dashed var(--border);
}

.side-meta-chip {
  font-size: 12px;
  color: var(--ink-muted);
  background: var(--surface);
  border: 1px solid var(--border);
  padding: 2px 8px;
  border-radius: var(--radius-xs);
}

.side-meta-chip strong {
  color: var(--ink-slate);
}

.diff-section {
  padding: 12px 18px 14px;
  border-top: 1px solid var(--border);
  background: #fbfdfe;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.diff-group {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.diff-heading {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12.5px;
  font-weight: 700;
}

.diff-heading-match {
  color: var(--accent-hover);
}

.diff-heading-conflict {
  color: var(--amber);
}

.diff-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.diff-chip {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
  padding: 3px 9px;
  border-radius: var(--radius-xs);
  font-size: 12.5px;
  border: 1px solid transparent;
}

.diff-chip-match {
  background: var(--accent-soft);
  border-color: var(--accent-border);
  color: #094f5d;
}

.diff-chip-conflict {
  background: var(--amber-soft);
  border-color: var(--amber-border);
  color: #7c4d03;
}

.vs-sep {
  opacity: 0.65;
  font-size: 11.5px;
}

.review-actions {
  padding: 13px 18px;
  border-top: 1px solid var(--border);
  background: var(--surface-muted);
  display: flex;
  align-items: center;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 10px;
}

@media (max-width: 760px) {
  .compare-grid {
    grid-template-columns: 1fr;
  }

  .review-actions {
    justify-content: stretch;
  }

  .review-actions .btn {
    flex: 1;
  }
}
</style>
