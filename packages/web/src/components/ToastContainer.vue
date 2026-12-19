<script setup lang="ts">
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  Info,
  X,
} from 'lucide-vue-next';
import { useShiome } from '../composables/useShiome';

const { toasts, dismissToast } = useShiome();
</script>

<template>
  <div class="toast-stack" aria-live="polite" aria-atomic="true">
    <TransitionGroup name="toast">
      <div
        v-for="toast in toasts"
        :key="toast.id"
        class="toast-item"
        :class="`toast-${toast.tone}`"
        role="status"
      >
        <div class="toast-icon">
          <CheckCircle2 v-if="toast.tone === 'jade'" :size="17" />
          <AlertTriangle v-else-if="toast.tone === 'amber'" :size="17" />
          <AlertCircle v-else-if="toast.tone === 'danger'" :size="17" />
          <Info v-else :size="17" />
        </div>
        <div class="toast-content">
          <div class="toast-title">{{ toast.title }}</div>
          <div v-if="toast.detail" class="toast-detail">{{ toast.detail }}</div>
        </div>
        <button
          type="button"
          class="toast-close"
          aria-label="关闭通知"
          @click="dismissToast(toast.id)"
        >
          <X :size="14" />
        </button>
      </div>
    </TransitionGroup>
  </div>
</template>

<style scoped>
.toast-stack {
  position: fixed;
  right: 20px;
  bottom: 20px;
  z-index: 90;
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-width: 390px;
  width: calc(100vw - 32px);
  pointer-events: none;
}

.toast-item {
  pointer-events: auto;
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 12px 13px;
  border-radius: var(--radius-md);
  background: var(--surface);
  border: 1px solid var(--border);
  box-shadow: var(--shadow-md);
  border-left-width: 4px;
}

.toast-jade {
  border-left-color: var(--jade);
}

.toast-jade .toast-icon {
  color: var(--jade);
}

.toast-accent {
  border-left-color: var(--accent);
}

.toast-accent .toast-icon {
  color: var(--accent);
}

.toast-amber {
  border-left-color: var(--amber);
}

.toast-amber .toast-icon {
  color: var(--amber);
}

.toast-danger {
  border-left-color: var(--danger);
}

.toast-danger .toast-icon {
  color: var(--danger);
}

.toast-icon {
  flex-shrink: 0;
  margin-top: 1px;
}

.toast-content {
  flex: 1;
  min-width: 0;
}

.toast-title {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--ink-deep);
  line-height: 1.35;
}

.toast-detail {
  margin-top: 2px;
  font-size: 12.5px;
  color: var(--ink-muted);
  line-height: 1.4;
  word-break: break-word;
}

.toast-close {
  border: none;
  background: transparent;
  color: var(--ink-subtle);
  padding: 2px;
  border-radius: 4px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.toast-close:hover {
  color: var(--ink-deep);
  background: var(--canvas-subtle);
}

.toast-enter-active,
.toast-leave-active {
  transition: all 0.2s ease;
}

.toast-enter-from,
.toast-leave-to {
  opacity: 0;
  transform: translateY(10px) scale(0.98);
}

@media (max-width: 959px) {
  .toast-stack {
    right: 12px;
    left: 12px;
    bottom: 12px;
    width: auto;
    max-width: none;
    gap: 6px;
  }

  .toast-item {
    padding: 8px 11px;
    gap: 8px;
  }

  .toast-item:nth-last-child(n + 3) {
    display: none;
  }

  .toast-title {
    font-size: 13px;
  }

  .toast-detail {
    font-size: 12px;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
}
</style>
