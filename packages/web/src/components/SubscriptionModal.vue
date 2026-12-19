<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue';
import {
  getDefaultQueryParams,
  validateQueryParams,
  type QueryInput,
  type QueryKindDescriptor,
  type SourceView,
  type SubscriptionView,
} from '@shiome/shared';
import {
  AlertCircle,
  AlertTriangle,
  FlaskConical,
  Globe,
  Info,
  KeyRound,
  Lock,
  Plus,
  Trash2,
  X,
} from 'lucide-vue-next';
import { useShiome } from '../composables/useShiome';
import { toFriendlyErrorMessage } from '../api/client';
import {
  formatAuthStatus,
  formatFieldDefaultValue,
  formatInterval,
  formatSourceAccess,
  formatSourceCategory,
  groupSourcesForSelect,
  isFictionalSource,
} from '../utils/format';

interface QueryDraft {
  localId: number;
  source_id: string;
  kind: string;
  account_ref: string;
  params: Record<string, unknown>;
}

const INTERVAL_PRESETS = [
  { label: '60 秒', seconds: 60 },
  { label: '5 分钟', seconds: 300 },
  { label: '15 分钟', seconds: 900 },
  { label: '1 小时', seconds: 3600 },
  { label: '6 小时', seconds: 21600 },
];

const {
  subscriptionModal,
  sources,
  visibleSources,
  isAuthRestricted,
  closeSubscriptionModal,
  createSubscription,
  updateSubscription,
  openAuthModal,
  notify,
} = useShiome();

const isEditing = computed(() => subscriptionModal.editing !== null);
const groupedSources = computed(() =>
  groupSourcesForSelect(visibleSources.value),
);

let nextLocalId = 1;
const form = reactive({
  name: '',
  enabled: true,
  interval_s: 900,
});
const queryDrafts = ref<QueryDraft[]>([]);
const initialQueriesFingerprint = ref('');
const submitAttempted = ref(false);
const submitting = ref(false);
const formError = ref<string | null>(null);

function findSource(sourceId: string): SourceView | undefined {
  return sources.value.find((s) => s.descriptor.id === sourceId);
}

function findQueryDesc(
  sourceId: string,
  kind: string,
): QueryKindDescriptor | undefined {
  const src = findSource(sourceId);
  return src?.descriptor.queries.find((q) => q.kind === kind);
}

function pickDefaultSource(preferredSourceId?: string): SourceView | undefined {
  if (preferredSourceId) {
    const found = visibleSources.value.find(
      (s) => s.descriptor.id === preferredSourceId,
    );
    if (found) return found;
  }
  const realPublic = visibleSources.value.find(
    (s) => !isFictionalSource(s.descriptor) && s.descriptor.access === 'public',
  );
  if (realPublic) return realPublic;
  const anyReal = visibleSources.value.find(
    (s) => !isFictionalSource(s.descriptor),
  );
  return anyReal ?? visibleSources.value[0];
}

function buildInitialParams(
  queryDesc: QueryKindDescriptor,
): Record<string, unknown> {
  const params: Record<string, unknown> = { ...getDefaultQueryParams(queryDesc) };
  for (const field of queryDesc.fields) {
    if (
      params[field.key] === undefined &&
      field.type === 'select' &&
      field.required &&
      field.options &&
      field.options.length > 0
    ) {
      params[field.key] = field.options[0]!.value;
    }
  }
  return params;
}

function makeDefaultDraft(
  preferredSourceId?: string,
  preferredKind?: string,
): QueryDraft {
  const src = pickDefaultSource(preferredSourceId);
  const chosenKind =
    (preferredKind
      ? src?.descriptor.queries.find((q) => q.kind === preferredKind)
      : undefined) ?? src?.descriptor.queries[0];
  const defaultAccount =
    src?.descriptor.access === 'account'
      ? src.accounts.find((a) => a.auth_status === 'ready')?.account_ref ??
        src.accounts[0]?.account_ref ??
        ''
      : '';

  return {
    localId: nextLocalId++,
    source_id: src?.descriptor.id ?? '',
    kind: chosenKind?.kind ?? '',
    account_ref: defaultAccount,
    params: chosenKind ? buildInitialParams(chosenKind) : {},
  };
}

function normalizeQueryForCompare(q: {
  source_id: string;
  kind: string;
  account_ref: string | null;
  params: Record<string, unknown>;
}): string {
  const sortedKeys = Object.keys(q.params).sort();
  const sortedParams: Record<string, unknown> = {};
  for (const k of sortedKeys) {
    sortedParams[k] = q.params[k];
  }
  return JSON.stringify({
    source_id: q.source_id,
    kind: q.kind,
    account_ref: q.account_ref ?? null,
    params: sortedParams,
  });
}

function initFromModalState(
  editing: SubscriptionView | null,
  presetSourceId: string | null,
  presetKind: string | null,
) {
  submitAttempted.value = false;
  formError.value = null;

  if (editing) {
    form.name = editing.name;
    form.enabled = editing.enabled;
    form.interval_s = editing.interval_s;

    const activeQueries = editing.queries.filter((q) => q.retired_at === null);
    queryDrafts.value =
      activeQueries.length > 0
        ? activeQueries.map((q) => ({
            localId: nextLocalId++,
            source_id: q.source_id,
            kind: q.kind,
            account_ref: q.account_ref ?? '',
            params: { ...(q.params ?? {}) },
          }))
        : [makeDefaultDraft()];

    initialQueriesFingerprint.value = JSON.stringify(
      activeQueries.map((q) =>
        normalizeQueryForCompare({
          source_id: q.source_id,
          kind: q.kind,
          account_ref: q.account_ref,
          params: q.params ?? {},
        }),
      ),
    );
  } else {
    form.name = '';
    form.enabled = true;
    form.interval_s = 900;
    queryDrafts.value = [
      makeDefaultDraft(
        presetSourceId ?? undefined,
        presetKind ?? undefined,
      ),
    ];
    initialQueriesFingerprint.value = '';
  }
}

watch(
  () =>
    [
      subscriptionModal.open,
      subscriptionModal.editing,
      subscriptionModal.presetSourceId,
      subscriptionModal.presetKind,
    ] as const,
  ([open, editing, presetSourceId, presetKind]) => {
    if (open) {
      initFromModalState(editing, presetSourceId, presetKind);
    }
  },
  { immediate: true },
);

watch(
  () => visibleSources.value,
  (list) => {
    if (
      subscriptionModal.open &&
      !isEditing.value &&
      list.length > 0 &&
      queryDrafts.value.length === 1 &&
      queryDrafts.value[0]?.source_id === ''
    ) {
      queryDrafts.value = [
        makeDefaultDraft(
          subscriptionModal.presetSourceId ?? undefined,
          subscriptionModal.presetKind ?? undefined,
        ),
      ];
    }
  },
);

function onSourceChange(draft: QueryDraft, newSourceId: string) {
  draft.source_id = newSourceId;
  const src = findSource(newSourceId);
  const firstKind = src?.descriptor.queries[0];
  draft.kind = firstKind?.kind ?? '';
  draft.params = firstKind ? buildInitialParams(firstKind) : {};
  if (src?.descriptor.access === 'account') {
    draft.account_ref =
      src.accounts.find((a) => a.auth_status === 'ready')?.account_ref ??
      src.accounts[0]?.account_ref ??
      '';
  } else {
    draft.account_ref = '';
  }
}

function onKindChange(draft: QueryDraft, newKind: string) {
  draft.kind = newKind;
  const qDesc = findQueryDesc(draft.source_id, newKind);
  draft.params = qDesc ? buildInitialParams(qDesc) : {};
}

function addQueryDraft() {
  queryDrafts.value.push(makeDefaultDraft());
}

function removeQueryDraft(localId: number) {
  if (queryDrafts.value.length <= 1) return;
  queryDrafts.value = queryDrafts.value.filter((d) => d.localId !== localId);
}

function updateParamValue(
  draft: QueryDraft,
  key: string,
  value: unknown,
) {
  draft.params = { ...draft.params, [key]: value };
}

interface DraftValidation {
  ok: boolean;
  accountError?: string;
  sourceError?: string;
  fieldErrors: Record<string, string>;
  normalized?: QueryInput;
}

const draftValidations = computed<Record<number, DraftValidation>>(() => {
  const result: Record<number, DraftValidation> = {};
  for (const draft of queryDrafts.value) {
    const src = findSource(draft.source_id);
    const qDesc = findQueryDesc(draft.source_id, draft.kind);
    const fieldErrors: Record<string, string> = {};
    let sourceError: string | undefined;
    let accountError: string | undefined;

    if (!src) {
      sourceError = '请选择有效的来源';
    } else if (!qDesc) {
      sourceError = '请选择有效的查询类型';
    }

    let accountRef: string | null = null;
    if (src?.descriptor.access === 'account') {
      const trimmed = draft.account_ref.trim();
      if (!trimmed) {
        accountError = isFictionalSource(src.descriptor)
          ? '该来源需要指定逻辑账号引用（例如 demo-account）'
          : '该来源需要指定逻辑账号引用（例如 main）';
      } else {
        accountRef = trimmed;
      }
    }

    let validatedParams: Record<string, string | number | boolean> = {};
    let paramsOk = true;
    if (qDesc) {
      const cleaned: Record<string, unknown> = {};
      for (const field of qDesc.fields) {
        if (field.key in draft.params) {
          cleaned[field.key] = draft.params[field.key];
        }
      }
      const check = validateQueryParams(qDesc, cleaned);
      if (check.ok) {
        validatedParams = check.value;
      } else {
        paramsOk = false;
        Object.assign(fieldErrors, check.errors);
      }
    }

    const ok = !sourceError && !accountError && paramsOk && Boolean(qDesc);
    result[draft.localId] = {
      ok,
      sourceError,
      accountError,
      fieldErrors,
      normalized: ok
        ? {
            source_id: draft.source_id,
            kind: draft.kind,
            account_ref: accountRef,
            params: validatedParams,
          }
        : undefined,
    };
  }
  return result;
});

const nameError = computed(() => {
  const trimmed = form.name.trim();
  if (!trimmed) return '请填写订阅名称';
  if (trimmed.length > 200) return '订阅名称不能超过 200 个字符';
  return null;
});

const intervalError = computed(() => {
  if (!Number.isInteger(form.interval_s) || form.interval_s < 1) {
    return '刷新间隔必须是不少于 1 秒的整数';
  }
  if (form.interval_s > 86400 * 30) {
    return '刷新间隔不能超过 30 天（2592000 秒）';
  }
  return null;
});

const isFormValid = computed(() => {
  if (nameError.value || intervalError.value) return false;
  if (queryDrafts.value.length === 0) return false;
  return queryDrafts.value.every((d) => draftValidations.value[d.localId]?.ok);
});

function getAccountStatus(sourceId: string, accountRef: string) {
  const src = findSource(sourceId);
  if (!src) return null;
  const trimmed = accountRef.trim();
  if (!trimmed) return null;
  return src.accounts.find((a) => a.account_ref === trimmed) ?? null;
}

function handleGoAuth(sourceId: string, accountRef: string) {
  closeSubscriptionModal();
  openAuthModal(sourceId, accountRef.trim());
}

async function handleSubmit() {
  submitAttempted.value = true;
  formError.value = null;

  if (!isFormValid.value) {
    formError.value = '请先修正表单中的校验提示后再提交。';
    return;
  }

  const normalizedQueries: QueryInput[] = queryDrafts.value.map(
    (d) => draftValidations.value[d.localId]!.normalized!,
  );

  submitting.value = true;
  try {
    if (isEditing.value && subscriptionModal.editing) {
      const currentFingerprint = JSON.stringify(
        normalizedQueries.map((q) =>
          normalizeQueryForCompare({
            source_id: q.source_id,
            kind: q.kind,
            account_ref: q.account_ref ?? null,
            params: q.params,
          }),
        ),
      );
      const queriesChanged =
        currentFingerprint !== initialQueriesFingerprint.value;

      await updateSubscription(subscriptionModal.editing.id, {
        name: form.name.trim(),
        enabled: form.enabled,
        interval_s: form.interval_s,
        ...(queriesChanged ? { queries: normalizedQueries } : {}),
      });
    } else {
      await createSubscription({
        name: form.name.trim(),
        enabled: form.enabled,
        interval_s: form.interval_s,
        queries: normalizedQueries,
      });
    }
    closeSubscriptionModal();
  } catch (err) {
    const msg = toFriendlyErrorMessage(err);
    formError.value = msg;
    notify('danger', isEditing.value ? '保存订阅失败' : '创建订阅失败', msg);
  } finally {
    submitting.value = false;
  }
}
</script>

<template>
  <Teleport to="body">
    <div
      v-if="subscriptionModal.open"
      class="modal-backdrop"
      @click.self="closeSubscriptionModal"
    >
      <div
        class="modal-dialog"
        role="dialog"
        aria-modal="true"
        :aria-label="isEditing ? '编辑订阅' : '新建订阅'"
      >
        <div class="modal-header">
          <h2 class="modal-title">
            {{ isEditing ? '编辑订阅' : '新建订阅' }}
          </h2>
          <button
            type="button"
            class="btn btn-ghost btn-icon"
            aria-label="关闭窗口"
            @click="closeSubscriptionModal"
          >
            <X :size="18" />
          </button>
        </div>

        <form class="modal-form-wrap" @submit.prevent="handleSubmit">
          <div class="modal-body">
            <div class="callout callout-info">
              <Info :size="16" style="flex-shrink: 0; margin-top: 2px" />
              <div v-if="isEditing">
                修改名称、频率或启停不会重建基线；更改来源、账号、类型或筛选条件将停用旧查询并建立新基线，历史命中会保留。所有查询仅做只读发现。
              </div>
              <div v-else>
                真实订阅默认由用户按需手动创建，Shiome 仅做只读发现与跨站去重，绝不触发下载、发帖或修改订阅源账号。首次同步将建立存量基线，不会将历史作品误计为未读。
              </div>
            </div>

            <div v-if="formError" class="callout callout-danger">
              <AlertCircle :size="16" style="flex-shrink: 0; margin-top: 2px" />
              <div>{{ formError }}</div>
            </div>

            <!-- Subscription Name & Enabled -->
            <div class="top-fields-grid">
              <div class="field-group">
                <label class="field-label" for="sub-name">
                  <span>订阅名称</span>
                  <span class="field-required">*</span>
                </label>
                <input
                  id="sub-name"
                  v-model="form.name"
                  type="text"
                  class="input"
                  :class="{ 'is-invalid': submitAttempted && nameError }"
                  placeholder="例如：本周榜单追踪、某频道更新、某作者作品"
                  autocomplete="off"
                />
                <p v-if="submitAttempted && nameError" class="field-error">
                  {{ nameError }}
                </p>
              </div>

              <div class="field-group">
                <span class="field-label">自动调度</span>
                <div class="enabled-box">
                  <label class="switch">
                    <input v-model="form.enabled" type="checkbox" />
                    <span class="switch-track">
                      <span class="switch-thumb" />
                    </span>
                    <span class="switch-label">
                      {{ form.enabled ? '已启用定时刷新' : '暂停定时刷新' }}
                    </span>
                  </label>
                </div>
              </div>
            </div>

            <!-- Refresh Interval -->
            <div class="field-group">
              <label class="field-label" for="sub-interval">
                <span>刷新频率</span>
                <span class="field-required">*</span>
                <span class="interval-preview badge badge-neutral">
                  {{ formatInterval(form.interval_s) }}
                </span>
              </label>

              <div class="preset-row">
                <button
                  v-for="preset in INTERVAL_PRESETS"
                  :key="preset.seconds"
                  type="button"
                  class="preset-chip"
                  :class="{ 'is-active': form.interval_s === preset.seconds }"
                  @click="form.interval_s = preset.seconds"
                >
                  {{ preset.label }}
                </button>
              </div>

              <div class="custom-interval-row">
                <input
                  id="sub-interval"
                  v-model.number="form.interval_s"
                  type="number"
                  min="1"
                  max="2592000"
                  step="1"
                  class="input mono"
                  :class="{ 'is-invalid': submitAttempted && intervalError }"
                  style="max-width: 180px"
                />
                <span class="field-hint">秒（范围 1 ~ 2592000 秒）</span>
              </div>
              <p v-if="submitAttempted && intervalError" class="field-error">
                {{ intervalError }}
              </p>
            </div>

            <!-- Dynamic Queries List -->
            <div class="queries-section">
              <div class="queries-section-header">
                <div>
                  <div class="section-heading">
                    查询条件（{{ queryDrafts.length }}）
                  </div>
                  <p class="field-hint">
                    一条订阅可以组合多条不同来源或不同类型的查询，各自独立维护基线、游标与限流状态。
                  </p>
                </div>
                <button
                  type="button"
                  class="btn btn-soft-accent btn-sm"
                  :disabled="visibleSources.length === 0"
                  @click="addQueryDraft"
                >
                  <Plus :size="14" />
                  <span>添加查询</span>
                </button>
              </div>

              <div v-if="sources.length === 0" class="callout callout-amber">
                <AlertTriangle :size="16" style="flex-shrink: 0" />
                <div>尚未读取到可用来源描述，请先确认后端服务正常。</div>
              </div>

              <div v-else class="query-draft-list">
                <div
                  v-for="(draft, idx) in queryDrafts"
                  :key="draft.localId"
                  class="query-draft-card"
                  :class="{
                    'is-fictional-draft':
                      findSource(draft.source_id) &&
                      isFictionalSource(findSource(draft.source_id)!.descriptor),
                  }"
                >
                  <div class="query-draft-top">
                    <div class="query-draft-title-row">
                      <span class="query-draft-title">查询 #{{ idx + 1 }}</span>
                      <template v-if="findSource(draft.source_id)">
                        <span
                          class="badge"
                          :class="`badge-${formatSourceCategory(findSource(draft.source_id)!.descriptor).tone}`"
                        >
                          <FlaskConical
                            v-if="
                              isFictionalSource(
                                findSource(draft.source_id)!.descriptor,
                              )
                            "
                            :size="11"
                          />
                          <span>
                            {{
                              formatSourceCategory(
                                findSource(draft.source_id)!.descriptor,
                              ).label
                            }}
                          </span>
                        </span>
                        <span class="badge badge-neutral">
                          {{
                            formatSourceAccess(
                              findSource(draft.source_id)!.descriptor.access,
                            )
                          }}
                        </span>
                      </template>
                    </div>

                    <button
                      v-if="queryDrafts.length > 1"
                      type="button"
                      class="btn btn-ghost btn-xs"
                      title="移除这条查询"
                      @click="removeQueryDraft(draft.localId)"
                    >
                      <Trash2 :size="13" />
                      <span>移除</span>
                    </button>
                  </div>

                  <div class="query-select-grid">
                    <!-- Grouped Source Selector -->
                    <div class="field-group">
                      <label class="field-label">
                        <span>来源</span>
                        <span class="field-required">*</span>
                      </label>
                      <select
                        class="select"
                        :value="draft.source_id"
                        @change="
                          onSourceChange(
                            draft,
                            ($event.target as HTMLSelectElement).value,
                          )
                        "
                      >
                        <option
                          v-if="
                            draft.source_id &&
                            !visibleSources.some(
                              (s) => s.descriptor.id === draft.source_id,
                            )
                          "
                          :value="draft.source_id"
                        >
                          {{
                            findSource(draft.source_id)
                              ? `${findSource(draft.source_id)!.descriptor.name}（保留历史来源）`
                              : `${draft.source_id}（当前不可用）`
                          }}
                        </option>
                        <optgroup
                          v-for="group in groupedSources"
                          :key="group.key"
                          :label="group.label"
                        >
                          <option
                            v-for="src in group.sources"
                            :key="src.descriptor.id"
                            :value="src.descriptor.id"
                          >
                            {{ src.descriptor.name }}（{{
                              formatSourceAccess(src.descriptor.access)
                            }}）
                          </option>
                        </optgroup>
                      </select>
                    </div>

                    <!-- Query Kind Selector -->
                    <div class="field-group">
                      <label class="field-label">
                        <span>查询类型</span>
                        <span class="field-required">*</span>
                      </label>
                      <select
                        class="select"
                        :value="draft.kind"
                        @change="
                          onKindChange(
                            draft,
                            ($event.target as HTMLSelectElement).value,
                          )
                        "
                      >
                        <option
                          v-for="qKind in findSource(draft.source_id)
                            ?.descriptor.queries ?? []"
                          :key="qKind.kind"
                          :value="qKind.kind"
                        >
                          {{ qKind.label }}
                        </option>
                      </select>
                    </div>
                  </div>

                  <!-- Source Context: Fictional Notice or Fixed Allowed Hosts -->
                  <div
                    v-if="
                      findSource(draft.source_id) &&
                      isFictionalSource(findSource(draft.source_id)!.descriptor)
                    "
                    class="source-meta-note is-fictional"
                  >
                    <FlaskConical :size="13" style="flex-shrink: 0" />
                    <span>
                      当前为离线虚构演练来源，仅读取本地模拟快照，不会访问真实站点。
                    </span>
                  </div>
                  <div
                    v-else-if="
                      (findSource(draft.source_id)?.descriptor.allowed_hosts
                        ?.length ?? 0) > 0
                    "
                    class="source-meta-note"
                  >
                    <Globe :size="13" style="flex-shrink: 0" />
                    <span>固定允许访问主机：</span>
                    <span
                      v-for="host in findSource(draft.source_id)?.descriptor
                        .allowed_hosts ?? []"
                      :key="host"
                      class="mini-host-chip mono"
                    >
                      {{ host }}
                    </span>
                  </div>

                  <p
                    v-if="findQueryDesc(draft.source_id, draft.kind)?.description"
                    class="field-hint"
                  >
                    {{ findQueryDesc(draft.source_id, draft.kind)?.description }}
                  </p>

                  <!-- Account Ref Input for account-based sources -->
                  <div
                    v-if="findSource(draft.source_id)?.descriptor.access === 'account'"
                    class="account-section"
                  >
                    <div class="field-group">
                      <label class="field-label">
                        <KeyRound :size="13" />
                        <span>逻辑账号引用</span>
                        <span class="field-required">*</span>
                      </label>
                      <input
                        v-model="draft.account_ref"
                        type="text"
                        class="input mono"
                        :class="{
                          'is-invalid':
                            (submitAttempted || draft.account_ref.length > 0) &&
                            draftValidations[draft.localId]?.accountError,
                        }"
                        :placeholder="
                          findSource(draft.source_id) &&
                          isFictionalSource(
                            findSource(draft.source_id)!.descriptor,
                          )
                            ? '输入逻辑账号标识，例如 demo-account'
                            : '输入逻辑账号标识，例如 main'
                        "
                      />
                      <p
                        v-if="
                          submitAttempted &&
                          draftValidations[draft.localId]?.accountError
                        "
                        class="field-error"
                      >
                        {{ draftValidations[draft.localId]?.accountError }}
                      </p>
                    </div>

                    <!-- Known accounts quick picker -->
                    <div
                      v-if="(findSource(draft.source_id)?.accounts.length ?? 0) > 0"
                      class="known-accounts"
                    >
                      <span class="known-accounts-label">已有账号：</span>
                      <button
                        v-for="acc in findSource(draft.source_id)?.accounts ?? []"
                        :key="acc.account_ref"
                        type="button"
                        class="account-pick-chip"
                        :class="{
                          'is-selected': draft.account_ref.trim() === acc.account_ref,
                        }"
                        @click="draft.account_ref = acc.account_ref"
                      >
                        <span class="mono">{{ acc.account_ref }}</span>
                        <span
                          class="badge"
                          :class="`badge-${formatAuthStatus(acc.auth_status).tone}`"
                        >
                          {{ formatAuthStatus(acc.auth_status).label }}
                        </span>
                      </button>
                    </div>

                    <!-- Warning if account not yet ready -->
                    <div
                      v-if="
                        draft.account_ref.trim() &&
                        getAccountStatus(draft.source_id, draft.account_ref)
                          ?.auth_status !== 'ready'
                      "
                      class="account-notice"
                    >
                      <AlertTriangle :size="14" style="flex-shrink: 0" />
                      <span>
                        账号
                        <strong class="mono">{{ draft.account_ref.trim() }}</strong>
                        当前尚未完成授权（状态：{{
                          formatAuthStatus(
                            getAccountStatus(draft.source_id, draft.account_ref)
                              ?.auth_status,
                          ).label
                        }}）。可先保存订阅{{
                          isAuthRestricted
                            ? '；当前连接不在允许授权的私网范围内，请改用本机、局域网或 Tailscale 私网连接完成账号授权。'
                            : '，再前往完成账号授权。'
                        }}
                      </span>
                      <button
                        type="button"
                        class="btn btn-soft-amber btn-xs"
                        @click="handleGoAuth(draft.source_id, draft.account_ref)"
                      >
                        <Lock v-if="isAuthRestricted" :size="11" />
                        <span>{{ isAuthRestricted ? '查看授权说明' : '授权账号' }}</span>
                      </button>
                    </div>
                  </div>

                  <!-- Dynamic Fields from descriptor.queries[].fields -->
                  <div
                    v-if="
                      (findQueryDesc(draft.source_id, draft.kind)?.fields.length ??
                        0) > 0
                    "
                    class="dynamic-fields-grid"
                  >
                    <div
                      v-for="field in findQueryDesc(draft.source_id, draft.kind)
                        ?.fields ?? []"
                      :key="field.key"
                      class="field-group"
                      :class="{
                        'span-full':
                          field.type === 'boolean' ||
                          (findQueryDesc(draft.source_id, draft.kind)?.fields
                            .length ?? 0) === 1,
                      }"
                    >
                      <template v-if="field.type === 'boolean'">
                        <div class="bool-field-row">
                          <label class="switch">
                            <input
                              type="checkbox"
                              :checked="
                                Boolean(
                                  draft.params[field.key] ?? field.defaultValue,
                                )
                              "
                              @change="
                                updateParamValue(
                                  draft,
                                  field.key,
                                  ($event.target as HTMLInputElement).checked,
                                )
                              "
                            />
                            <span class="switch-track">
                              <span class="switch-thumb" />
                            </span>
                            <span class="field-label">
                              <span>{{ field.label }}</span>
                              <span v-if="field.required" class="field-required">*</span>
                            </span>
                          </label>
                          <span
                            v-if="formatFieldDefaultValue(field) !== null"
                            class="field-default-tag"
                          >
                            默认：{{ formatFieldDefaultValue(field) }}
                          </span>
                        </div>
                        <p v-if="field.description" class="field-hint">
                          {{ field.description }}
                        </p>
                      </template>

                      <template v-else>
                        <label class="field-label field-label-wrap">
                          <span>{{ field.label }}</span>
                          <span v-if="field.required" class="field-required">*</span>
                          <span
                            v-if="
                              field.type === 'integer' &&
                              (field.min !== undefined || field.max !== undefined)
                            "
                            class="field-range mono"
                          >
                            范围 {{ field.min ?? '−∞' }} ~ {{ field.max ?? '+∞' }}
                          </span>
                          <span
                            v-if="formatFieldDefaultValue(field) !== null"
                            class="field-default-tag"
                          >
                            默认：{{ formatFieldDefaultValue(field) }}
                          </span>
                        </label>

                        <select
                          v-if="field.type === 'select'"
                          class="select"
                          :class="{
                            'is-invalid':
                              draftValidations[draft.localId]?.fieldErrors[
                                field.key
                              ] &&
                              (submitAttempted ||
                                draft.params[field.key] !== undefined),
                          }"
                          :value="
                            draft.params[field.key] !== undefined
                              ? String(draft.params[field.key])
                              : ''
                          "
                          @change="
                            updateParamValue(
                              draft,
                              field.key,
                              ($event.target as HTMLSelectElement).value,
                            )
                          "
                        >
                          <option v-if="!field.required" value="">
                            （不限 / 默认）
                          </option>
                          <option
                            v-for="opt in field.options ?? []"
                            :key="opt.value"
                            :value="opt.value"
                          >
                            {{ opt.label }}
                          </option>
                        </select>

                        <input
                          v-else-if="field.type === 'integer'"
                          type="number"
                          step="1"
                          :min="field.min"
                          :max="field.max"
                          class="input mono"
                          :class="{
                            'is-invalid':
                              draftValidations[draft.localId]?.fieldErrors[
                                field.key
                              ] &&
                              (submitAttempted ||
                                (draft.params[field.key] !== undefined &&
                                  draft.params[field.key] !== '')),
                          }"
                          :placeholder="
                            field.placeholder ??
                            (field.defaultValue !== undefined
                              ? `默认 ${String(field.defaultValue)}`
                              : '')
                          "
                          :value="
                            draft.params[field.key] !== undefined
                              ? String(draft.params[field.key])
                              : ''
                          "
                          @input="
                            updateParamValue(
                              draft,
                              field.key,
                              ($event.target as HTMLInputElement).value,
                            )
                          "
                        />

                        <input
                          v-else
                          type="text"
                          class="input"
                          :class="{
                            'is-invalid':
                              draftValidations[draft.localId]?.fieldErrors[
                                field.key
                              ] &&
                              (submitAttempted ||
                                (typeof draft.params[field.key] === 'string' &&
                                  (draft.params[field.key] as string).length > 0)),
                          }"
                          :placeholder="
                            field.placeholder ??
                            (field.defaultValue !== undefined
                              ? `默认 ${String(field.defaultValue)}`
                              : '')
                          "
                          :value="
                            draft.params[field.key] !== undefined
                              ? String(draft.params[field.key])
                              : ''
                          "
                          @input="
                            updateParamValue(
                              draft,
                              field.key,
                              ($event.target as HTMLInputElement).value,
                            )
                          "
                        />

                        <p v-if="field.description" class="field-hint">
                          {{ field.description }}
                        </p>
                      </template>

                      <p
                        v-if="
                          draftValidations[draft.localId]?.fieldErrors[field.key] &&
                          (submitAttempted ||
                            (draft.params[field.key] !== undefined &&
                              draft.params[field.key] !== ''))
                        "
                        class="field-error"
                      >
                        {{ draftValidations[draft.localId]?.fieldErrors[field.key] }}
                      </p>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <div class="modal-footer">
            <button
              type="button"
              class="btn btn-secondary"
              :disabled="submitting"
              @click="closeSubscriptionModal"
            >
              取消
            </button>
            <button
              type="submit"
              class="btn btn-primary"
              :disabled="submitting || sources.length === 0"
            >
              {{
                submitting
                  ? '保存中…'
                  : isEditing
                    ? '保存修改'
                    : '创建订阅'
              }}
            </button>
          </div>
        </form>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.modal-form-wrap {
  display: flex;
  flex-direction: column;
  min-height: 0;
  flex: 1;
  overflow: hidden;
}

.top-fields-grid {
  display: grid;
  grid-template-columns: 1fr auto;
  gap: 14px;
  align-items: start;
}

.enabled-box {
  height: 38px;
  display: flex;
  align-items: center;
  padding: 0 12px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border);
  background: var(--surface-muted);
}

.switch-label {
  font-size: 13px;
  color: var(--ink-slate);
  font-weight: 500;
}

.interval-preview {
  margin-left: 4px;
}

.preset-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.preset-chip {
  padding: 5px 11px;
  border-radius: var(--radius-pill);
  border: 1px solid var(--border-strong);
  background: var(--surface);
  color: var(--ink-slate);
  font-size: 12.5px;
  font-weight: 500;
  transition: all 0.14s ease;
}

.preset-chip:hover {
  border-color: var(--accent);
  color: var(--accent-hover);
}

.preset-chip.is-active {
  background: var(--accent);
  border-color: var(--accent);
  color: #ffffff;
}

.custom-interval-row {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.queries-section {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding-top: 6px;
  border-top: 1px solid var(--border);
}

.queries-section-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.section-heading {
  font-size: 14px;
  font-weight: 700;
  color: var(--ink-deep);
}

.query-draft-list {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.query-draft-card {
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-md);
  background: var(--surface-muted);
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.query-draft-card.is-fictional-draft {
  border-color: #dfd2b5;
  border-style: dashed;
  background: #fdfbf6;
}

.query-draft-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
}

.query-draft-title-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 7px;
}

.query-draft-title {
  font-size: 13px;
  font-weight: 700;
  color: var(--accent-hover);
}

.query-select-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}

.source-meta-note {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  padding: 6px 10px;
  border-radius: var(--radius-xs);
  background: var(--surface);
  border: 1px solid var(--border);
  font-size: 12px;
  color: var(--ink-muted);
}

.source-meta-note.is-fictional {
  background: #f5f0e4;
  border-color: #dfd2b5;
  color: #6d562d;
}

.mini-host-chip {
  font-size: 11.5px;
  color: var(--ink-slate);
  background: var(--surface-muted);
  border: 1px solid var(--border);
  padding: 0 6px;
  border-radius: var(--radius-xs);
}

.account-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 11px 12px;
  border-radius: var(--radius-sm);
  background: var(--surface);
  border: 1px solid var(--border);
}

.known-accounts {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.known-accounts-label {
  font-size: 12px;
  color: var(--ink-muted);
}

.account-pick-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 8px;
  border-radius: var(--radius-pill);
  border: 1px solid var(--border-strong);
  background: var(--surface-muted);
  font-size: 12px;
}

.account-pick-chip.is-selected {
  border-color: var(--accent);
  background: var(--accent-soft);
}

.account-notice {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  padding: 8px 10px;
  border-radius: var(--radius-xs);
  background: var(--amber-soft);
  border: 1px solid var(--amber-border);
  font-size: 12px;
  color: #7c4d03;
}

.dynamic-fields-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
  padding-top: 8px;
  border-top: 1px dashed var(--border-strong);
}

.span-full {
  grid-column: 1 / -1;
}

.bool-field-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.field-label-wrap {
  flex-wrap: wrap;
}

.field-range {
  font-size: 11px;
  font-weight: 500;
  color: var(--ink-subtle);
  background: var(--surface);
  border: 1px solid var(--border);
  padding: 0 5px;
  border-radius: var(--radius-xs);
}

.field-default-tag {
  font-size: 11px;
  font-weight: 500;
  color: var(--ink-muted);
  background: var(--canvas-subtle);
  padding: 0 6px;
  border-radius: var(--radius-xs);
}

@media (max-width: 640px) {
  .top-fields-grid,
  .query-select-grid,
  .dynamic-fields-grid {
    grid-template-columns: 1fr;
  }
}
</style>
