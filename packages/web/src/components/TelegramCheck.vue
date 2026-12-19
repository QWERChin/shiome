<script setup lang="ts">
import { onBeforeUnmount, ref, shallowRef } from 'vue';
import type { QueryView } from '@shiome/shared';
import { ChevronDown, ListChecks } from 'lucide-vue-next';
import { api, toFriendlyErrorMessage } from '../api/client';
import { checkTelegram } from '../utils/telegramCheck';
import { formatTimestamp } from '../utils/format';

const props = defineProps<{ query: QueryView; enabled: boolean }>();
const open = ref(false);
const cursor = ref('');
const chooser = ref<HTMLInputElement>();
const result = shallowRef<Awaited<ReturnType<typeof checkTelegram>>>();
const error = ref('');
const busy = ref(false);
const labels: Record<string, string> = {
  waiting: '等待', accepted: '已受理', failed: '失败', skipped: '跳过',
};
let request: AbortController | undefined;

function close() {
  request?.abort();
  busy.value = open.value = false;
  cursor.value = error.value = '';
  result.value = undefined;
}
onBeforeUnmount(close);

async function check(file?: File) {
  const controller = new AbortController();
  request = controller;
  busy.value = true;
  error.value = '';
  result.value = undefined;
  if (file) cursor.value = '';
  try {
    const report = await checkTelegram(
      (after) => api.getTelegramMessages(props.query.id, after, controller.signal),
      file ?? cursor.value,
    );
    if (!controller.signal.aborted) result.value = report;
  } catch (err) {
    if (!controller.signal.aborted) error.value = toFriendlyErrorMessage(err);
  } finally {
    if (!controller.signal.aborted) busy.value = false;
  }
}

function chooseFile() {
  const file = chooser.value?.files?.[0];
  if (!file) return;
  chooser.value!.value = '';
  void check(file);
}
</script>

<template>
  <section class="telegram-check">
    <button
      class="btn btn-ghost btn-xs" type="button" :aria-expanded="open"
      @click="open ? close() : open = true"
    >
      <ListChecks :size="14" /> 按消息核对
      <ChevronDown :size="12" :class="{ flipped: open }" />
    </button>
    <div v-if="open" class="check-panel">
      <p>填写同一频道上次检查到的消息 ID。只查已收录的记录，不刷新频道、不标已读、不提交下载。</p>
      <form @submit.prevent="check()">
        <label>
          旧游标
          <input
            v-model="cursor" type="text" inputmode="numeric" class="input" required
            autocomplete="off" placeholder="0 查看全部" :disabled="busy"
            @input="result = undefined; error = ''"
          />
        </label>
        <button class="btn btn-primary btn-sm" type="submit" :disabled="busy">核对游标之后</button>
        <span>或</span>
        <input ref="chooser" type="file" hidden accept=".json,application/json" @change="chooseFile" />
        <button class="btn btn-secondary btn-sm" type="button" :disabled="busy" @click="chooser?.click()">
          选择旧账本并核对
        </button>
      </form>
      <p>选取 .organize-state.json 可同时核对游标和历史任务。文件只在浏览器内读取，不会上传。</p>
      <p v-if="busy" role="status">正在核对本地记录…</p>
      <p v-if="error" class="warning" role="alert">{{ error }}</p>

      <div v-if="result" class="report">
        <p class="summary" role="status">
          <strong>消息 #{{ result.after }} 之后 {{ result.newer.length }} 条</strong>
          <span>带媒体 {{ result.media }}</span>
          <span>基线 {{ result.baseline }}</span>
          <span>未读 {{ result.unread }}</span>
          <span>已读 {{ result.read }}</span>
        </p>
        <p>
          Shiome 检查点 {{ result.checkpoint ?? '暂无' }} ·
          上次成功 {{ result.lastSuccess ? formatTimestamp(result.lastSuccess) : '暂无' }}。
          一条消息可关联多部作品，状态可能重叠。编号不连续不代表遗漏。
        </p>
        <p v-if="!enabled || query.source_paused" class="warning">订阅或来源已停用，以下仅为已存记录。</p>
        <p v-if="result.refresh?.status !== 'ok' || result.checkpoint === null" class="warning">
          最近一次检查尚未成功或没有可用检查点。已存记录可能不完整，请勿据此推进旧进度。
        </p>
        <p v-else-if="result.checkpoint < result.after" class="warning">检查点尚未追上旧游标。</p>
        <p v-if="(query.last_refresh?.id ?? 0) > (result.refresh?.id ?? 0)" class="warning">
          频道又检查过了，请重新核对以查看最新结果。
        </p>
        <p v-if="result.filtered" class="warning">该查询设有筛选条件，未命中的消息不在结果中。</p>
        <details v-if="result.newer.length">
          <summary>查看游标后的消息编号</summary>
          <div class="message-list">
            <div v-for="m in result.newer" :key="m.message_id">
              <span class="mono">#{{ m.message_id }}</span>
              <span>{{ m.has_media === null ? '媒体未知' : m.has_media ? '带媒体' : '纯文字' }}</span>
              <span v-if="m.has_baseline">基线</span>
              <span v-if="m.has_unread">未读</span>
              <span v-if="m.has_read">已读</span>
            </div>
          </div>
        </details>
        <template v-if="result.groups">
          <strong>旧账本与本查询全部 {{ result.seen }} 条消息的交集</strong>
          <table>
            <thead><tr><th>任务</th><th>旧账本</th><th>已收录</th><th>未见</th></tr></thead>
            <tbody>
              <tr v-for="group in result.groups" :key="group.key">
                <th>{{ labels[group.key] }}</th>
                <td>{{ group.total }}</td>
                <td>{{ group.matches.length }}</td>
                <td>{{ group.unseen.length }}</td>
              </tr>
            </tbody>
          </table>
          <div v-if="result.groups.some((g) => g.albumHits)">
            <template v-for="group in result.groups" :key="group.key">
              <span v-if="group.albumHits">
                {{ labels[group.key] }}：已收录的消息中，{{ group.albumHits }} 条来自 {{ group.albumCount }} 个相册。
              </span>
            </template>
            相册按旧账本首条编号归组，不能据此判断是否收齐。
          </div>
          <details v-for="kind in (['matches', 'unseen'] as const)" :key="kind">
            <summary>查看各类{{ kind === 'matches' ? '命中' : '未见' }}编号</summary>
            <div class="message-list">
              <p v-for="group in result.groups" :key="group.key">
                {{ labels[group.key] }}：{{ group[kind].join('、') || '无' }}
              </p>
            </div>
          </details>
          <p>未见只表示本查询没有对应记录，不代表任务未完成。保留旧账本，不要据此补交。</p>
        </template>
      </div>
    </div>
  </section>
</template>

<style scoped>
.telegram-check { min-width: 0; font-size: 13px; color: var(--ink-muted); }
.flipped { transform: rotate(180deg); }
.check-panel, .report { display: grid; gap: 10px; line-height: 1.6; overflow-wrap: anywhere; }
.check-panel { margin-top: 6px; padding: 12px; border: 1px solid var(--accent-border); border-radius: var(--radius-sm); }
p { margin: 0; }
form, label, .summary, .message-list > div { display: flex; align-items: center; gap: 6px 12px; flex-wrap: wrap; }
.input { width: 140px; min-height: 32px; padding: 5px 8px; font-size: 13px; }
.summary { background: var(--accent-soft); padding: 9px 12px; border-radius: var(--radius-sm); color: var(--ink-slate); }
.warning { color: var(--ink-body); background: var(--amber-soft); padding: 6px 10px; }
summary { cursor: pointer; font-weight: 600; color: var(--accent-hover); }
.message-list { max-height: 240px; overflow: auto; }
.message-list > div, td, th { padding: 5px 8px; border-bottom: 1px solid var(--border); }
table { width: 100%; max-width: 520px; border-collapse: collapse; font-variant-numeric: tabular-nums; }
th, td { text-align: right; }
th:first-child { text-align: left; }
</style>
