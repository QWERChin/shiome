<script setup lang="ts">
withDefaults(
  defineProps<{
    size?: number;
    compact?: boolean;
  }>(),
  {
    size: 32,
    compact: false,
  },
);
</script>

<template>
  <div class="brand-lockup" :class="{ 'is-compact': compact }">
    <svg
      class="brand-emblem"
      :width="size"
      :height="size"
      viewBox="0 0 36 36"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
    >
      <rect
        x="1"
        y="1"
        width="34"
        height="34"
        rx="9"
        fill="#16314a"
        stroke="rgba(182, 221, 230, 0.28)"
        stroke-width="1.2"
      />
      <!-- Deep current rising from lower-left to upper-right -->
      <path
        d="M5.5 23C10 15.8 14.2 15.4 18 18C21.8 20.6 26 20.2 30.5 13"
        stroke="#22a6bd"
        stroke-width="2.6"
        stroke-linecap="round"
      />
      <!-- Surface tide descending from upper-left to lower-right -->
      <path
        d="M5.5 13C10 20.2 14.2 20.6 18 18C21.8 15.4 26 15.8 30.5 23"
        stroke="#e6f4f7"
        stroke-width="2.2"
        stroke-linecap="round"
        stroke-opacity="0.92"
      />
      <!-- Confluence buoy mark (where two currents meet) -->
      <circle cx="18" cy="18" r="3" fill="#d95830" stroke="#0e2235" stroke-width="1.2" />
    </svg>
    <div v-if="!compact" class="brand-text">
      <div class="brand-name">
        <span class="brand-latin">Shiome</span>
        <span class="brand-dot">·</span>
        <span class="brand-cn">潮目</span>
      </div>
      <div class="brand-tagline">作品更新收件箱</div>
    </div>
  </div>
</template>

<style scoped>
.brand-lockup {
  display: inline-flex;
  align-items: center;
  gap: 11px;
  min-width: 0;
}

.brand-emblem {
  flex-shrink: 0;
  display: block;
}

.brand-text {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}

.brand-name {
  display: flex;
  align-items: baseline;
  gap: 5px;
  color: #ffffff;
  line-height: 1.15;
}

.brand-latin {
  font-size: 16px;
  font-weight: 700;
  letter-spacing: -0.02em;
}

.brand-dot {
  color: #36b5ca;
  font-weight: 700;
}

.brand-cn {
  font-size: 15px;
  font-weight: 600;
  letter-spacing: 0.04em;
  color: #d9edf2;
}

.brand-tagline {
  font-size: 11.5px;
  color: var(--sidebar-muted);
  letter-spacing: 0.02em;
}
</style>
