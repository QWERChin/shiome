<script lang="ts">
import type { AuthStep } from '@shiome/shared';

export interface AuthModalDerivedState {
  isRawWaitingStatus: boolean;
  isExpiredByClock: boolean;
  isEffectivelyExpired: boolean;
  isWaitingInput: boolean;
  isTerminalSuccess: boolean;
  isTerminalEnded: boolean;
  terminalEndedHeading: string;
  terminalEndedMessage: string | null;
}

export function deriveAuthModalState(params: {
  activeStep: AuthStep | null;
  now: number;
  submitting: boolean;
  cancelling: boolean;
}): AuthModalDerivedState {
  const { activeStep, now, submitting, cancelling } = params;
  const isRawWaitingStatus =
    activeStep !== null &&
    (activeStep.status === 'pending_input' ||
      activeStep.status === 'confirmation_required');
  const isExpiredByClock =
    Boolean(activeStep?.expires_at) &&
    isRawWaitingStatus &&
    (activeStep?.expires_at ?? Infinity) <= now;
  const isEffectivelyExpired =
    activeStep?.status === 'expired' ||
    (isExpiredByClock && !submitting && !cancelling);
  const isWaitingInput = isRawWaitingStatus && !isEffectivelyExpired;
  const isTerminalSuccess = activeStep?.status === 'ready';
  const isTerminalEnded = activeStep !== null && !isWaitingInput;

  let terminalEndedHeading = '';
  if (activeStep) {
    if (activeStep.status === 'cancelled') {
      terminalEndedHeading = '授权已取消';
    } else if (isEffectivelyExpired) {
      terminalEndedHeading = '授权会话已过期';
    } else if (activeStep.status === 'auth_required') {
      terminalEndedHeading = '凭据校验未通过';
    } else {
      terminalEndedHeading = '授权未完成';
    }
  }

  let terminalEndedMessage: string | null = null;
  if (activeStep) {
    if (isEffectivelyExpired) {
      terminalEndedMessage =
        activeStep.status === 'expired' && activeStep.error
          ? activeStep.error
          : '本次授权会话已超时，请重新发起授权。';
    } else {
      terminalEndedMessage = activeStep.error || activeStep.prompt || null;
    }
  }

  return {
    isRawWaitingStatus,
    isExpiredByClock,
    isEffectivelyExpired,
    isWaitingInput,
    isTerminalSuccess,
    isTerminalEnded,
    terminalEndedHeading,
    terminalEndedMessage,
  };
}

export function shouldIgnoreAuthBackdropClick(params: {
  submitting: boolean;
  cancelling: boolean;
  isWaitingInput: boolean;
}): boolean {
  return params.submitting || params.cancelling || params.isWaitingInput;
}

export type AuthCloseAction = 'ignore' | 'cancel_and_close' | 'close_directly';

export function decideAuthCloseAction(params: {
  submitting: boolean;
  cancelling: boolean;
  isWaitingInput: boolean;
  isAuthRestricted: boolean;
}): AuthCloseAction {
  if (params.submitting || params.cancelling) {
    return 'ignore';
  }
  if (params.isWaitingInput && !params.isAuthRestricted) {
    return 'cancel_and_close';
  }
  return 'close_directly';
}

export type AuthCancelErrorAction =
  | 'close_expired'
  | 'mark_expired'
  | 'close_with_notice'
  | 'show_error';

export function decideAuthCancelErrorAction(params: {
  shouldCloseAfter: boolean;
  isSessionNotFound: boolean;
  isPrivateNetworkOnly: boolean;
}): AuthCancelErrorAction {
  if (params.isSessionNotFound) {
    return params.shouldCloseAfter ? 'close_expired' : 'mark_expired';
  }
  if (params.shouldCloseAfter && !params.isPrivateNetworkOnly) {
    return 'close_with_notice';
  }
  return 'show_error';
}

export function toExpiredAuthStep(
  step: AuthStep,
  message?: string,
): AuthStep {
  return {
    ...step,
    status: 'expired',
    error: message || '授权会话已过期或已失效，请重新发起授权',
  };
}
</script>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  Globe,
  Info,
  KeyRound,
  Lock,
  ShieldAlert,
  ShieldCheck,
  X,
} from 'lucide-vue-next';
import {
  api,
  isAuthPrivateNetworkOnlyError,
  isAuthSessionNotFoundError,
  toFriendlyErrorMessage,
} from '../api/client';
import { useShiome } from '../composables/useShiome';
import {
  AUTH_PRIVATE_NETWORK_ONLY_BANNER,
  formatAuthStatus,
  formatAuthStepId,
  formatFutureCountdown,
  isFictionalSource,
} from '../utils/format';

const {
  authModal,
  sources,
  security,
  isAuthRestricted,
  isRemoteAuthAllowed,
  now,
  closeAuthModal,
  loadHealth,
  loadSources,
  loadSubscriptions,
  loadRuntime,
  loadReadonlySummary,
  markAuthRestricted,
  notify,
} = useShiome();

const accountRefInput = ref('');
const stepInput = ref('');
const activeStep = ref<AuthStep | null>(null);
const submitting = ref(false);
const cancelling = ref(false);
const localError = ref<string | null>(null);
const stepInputEl = ref<HTMLInputElement | HTMLTextAreaElement | null>(null);

const targetSource = computed(() =>
  sources.value.find((s) => s.descriptor.id === authModal.sourceId) ?? null,
);

const targetIsFictional = computed(() =>
  targetSource.value ? isFictionalSource(targetSource.value.descriptor) : false,
);

const isHttpPage =
  typeof window !== 'undefined' && window.location.protocol === 'http:';

const showRemoteHttpHint = computed(
  () => isRemoteAuthAllowed.value && isHttpPage,
);

const derivedState = computed(() =>
  deriveAuthModalState({
    activeStep: activeStep.value,
    now: now.value,
    submitting: submitting.value,
    cancelling: cancelling.value,
  }),
);

const isExpiredByClock = computed(() => derivedState.value.isExpiredByClock);
const isEffectivelyExpired = computed(
  () => derivedState.value.isEffectivelyExpired,
);
const isWaitingInput = computed(() => derivedState.value.isWaitingInput);
const isTerminalSuccess = computed(() => derivedState.value.isTerminalSuccess);
const isTerminalEnded = computed(() => derivedState.value.isTerminalEnded);
const terminalEndedHeading = computed(
  () => derivedState.value.terminalEndedHeading,
);
const terminalEndedMessage = computed(
  () => derivedState.value.terminalEndedMessage,
);

const currentInputType = computed<'text' | 'password' | 'textarea'>(() => {
  const raw = activeStep.value?.input_type;
  if (raw === 'password' || raw === 'textarea') return raw;
  return 'text';
});

const stepBadgeLabel = computed(() =>
  formatAuthStepId(activeStep.value?.step_id),
);

function wipeSensitiveInput() {
  stepInput.value = '';
}

watch(
  () => [authModal.open, authModal.sourceId, authModal.initialAccountRef] as const,
  ([open, sourceId, initialRef]) => {
    wipeSensitiveInput();
    localError.value = null;

    if (!open) {
      activeStep.value = null;
      return;
    }

    if (security.value === null) {
      void loadHealth(true);
    }

    const src = sources.value.find((s) => s.descriptor.id === sourceId);
    const chosenRef = initialRef || src?.accounts[0]?.account_ref || '';
    accountRefInput.value = chosenRef;

    // Resume an active auth session if the backend already reports one for this account
    const matchingAccount = src?.accounts.find(
      (a) => a.account_ref === chosenRef,
    );
    if (
      matchingAccount?.active_auth_session &&
      (matchingAccount.active_auth_session.status === 'pending_input' ||
        matchingAccount.active_auth_session.status === 'confirmation_required') &&
      (!matchingAccount.active_auth_session.expires_at ||
        matchingAccount.active_auth_session.expires_at > now.value)
    ) {
      activeStep.value = matchingAccount.active_auth_session;
    } else {
      activeStep.value = null;
    }
  },
  { immediate: true },
);

async function focusStepInput() {
  if (!isWaitingInput.value || isAuthRestricted.value || submitting.value) {
    return;
  }
  await nextTick();
  stepInputEl.value?.focus();
}

watch(
  () => [activeStep.value?.session_id, activeStep.value?.step_id, activeStep.value?.status] as const,
  async () => {
    wipeSensitiveInput();
    await focusStepInput();
  },
);

watch(isEffectivelyExpired, (expired) => {
  if (expired) {
    wipeSensitiveInput();
  }
});

onBeforeUnmount(() => {
  wipeSensitiveInput();
});

async function syncAfterAuthChange() {
  await Promise.all([
    loadSources(true),
    loadSubscriptions(true),
    loadRuntime(true),
    loadReadonlySummary(true),
  ]);
}

function markSessionExpired(err: unknown) {
  wipeSensitiveInput();
  const message =
    toFriendlyErrorMessage(err) || '授权会话已过期或已失效，请重新发起授权';
  localError.value = null;
  if (activeStep.value) {
    activeStep.value = toExpiredAuthStep(activeStep.value, message);
  } else {
    localError.value = message;
  }
}

function handleAuthApiError(err: unknown) {
  wipeSensitiveInput();
  if (isAuthPrivateNetworkOnlyError(err)) {
    markAuthRestricted();
    localError.value = AUTH_PRIVATE_NETWORK_ONLY_BANNER;
    return;
  }
  localError.value = toFriendlyErrorMessage(err);
}

async function handleStartAuth() {
  if (
    !targetSource.value ||
    isAuthRestricted.value ||
    submitting.value ||
    cancelling.value
  ) {
    return;
  }
  const trimmed = accountRefInput.value.trim();
  if (!trimmed) {
    localError.value = targetIsFictional.value
      ? '请填写逻辑账号标识（例如 demo-account）'
      : '请填写逻辑账号标识（例如 main 或 personal）';
    return;
  }

  const sourceId = targetSource.value.descriptor.id;
  localError.value = null;
  submitting.value = true;
  try {
    const res = await api.startSourceAuth(sourceId, {
      account_ref: trimmed,
    });
    if (authModal.open && authModal.sourceId === sourceId) {
      activeStep.value = res.step;
    }
    wipeSensitiveInput();
    await syncAfterAuthChange();
    if (res.step.status === 'ready') {
      notify('jade', '账号授权已完成', `${trimmed} 已进入就绪状态`);
    }
  } catch (err) {
    handleAuthApiError(err);
  } finally {
    wipeSensitiveInput();
    submitting.value = false;
    void focusStepInput();
  }
}

async function handleSubmitStep() {
  if (
    !targetSource.value ||
    !activeStep.value ||
    !isWaitingInput.value ||
    submitting.value ||
    cancelling.value ||
    isAuthRestricted.value
  ) {
    return;
  }
  const payloadInput = stepInput.value;
  // Clear sensitive input from reactive state immediately on submit
  wipeSensitiveInput();
  if (!payloadInput.trim()) return;

  const sourceId = targetSource.value.descriptor.id;
  const sourceName = targetSource.value.descriptor.name;
  const sessionId = activeStep.value.session_id;
  localError.value = null;
  submitting.value = true;
  try {
    const res = await api.submitSourceAuth(sourceId, sessionId, {
      input: payloadInput,
    });
    if (authModal.open && authModal.sourceId === sourceId) {
      activeStep.value = res.step;
    }
    await syncAfterAuthChange();
    if (res.step.status === 'ready') {
      notify(
        'jade',
        '账号授权成功',
        `${sourceName} · ${res.step.account_ref} 已就绪`,
      );
    }
  } catch (err) {
    if (isAuthSessionNotFoundError(err)) {
      markSessionExpired(err);
      void syncAfterAuthChange();
    } else {
      handleAuthApiError(err);
    }
  } finally {
    wipeSensitiveInput();
    submitting.value = false;
    void focusStepInput();
  }
}

async function handleCancelSession(shouldCloseAfter = false) {
  if (submitting.value || cancelling.value) {
    return;
  }
  wipeSensitiveInput();
  if (
    !targetSource.value ||
    !activeStep.value ||
    !isWaitingInput.value ||
    isAuthRestricted.value
  ) {
    if (shouldCloseAfter) {
      activeStep.value = null;
      localError.value = null;
      closeAuthModal();
    }
    return;
  }
  const sourceId = targetSource.value.descriptor.id;
  const sessionId = activeStep.value.session_id;
  cancelling.value = true;
  localError.value = null;
  try {
    const res = await api.cancelSourceAuth(sourceId, sessionId);
    if (authModal.open && authModal.sourceId === sourceId) {
      activeStep.value = res.step;
    }
    await syncAfterAuthChange();
    notify('amber', '已取消授权会话', `${res.step.account_ref}`);
    if (shouldCloseAfter) {
      activeStep.value = null;
      localError.value = null;
      closeAuthModal();
    }
  } catch (err) {
    const action = decideAuthCancelErrorAction({
      shouldCloseAfter,
      isSessionNotFound: isAuthSessionNotFoundError(err),
      isPrivateNetworkOnly: isAuthPrivateNetworkOnlyError(err),
    });
    if (action === 'close_expired') {
      void syncAfterAuthChange();
      activeStep.value = null;
      localError.value = null;
      closeAuthModal();
    } else if (action === 'mark_expired') {
      void syncAfterAuthChange();
      markSessionExpired(err);
    } else if (action === 'close_with_notice') {
      wipeSensitiveInput();
      notify('amber', '授权窗口已关闭', toFriendlyErrorMessage(err));
      activeStep.value = null;
      localError.value = null;
      closeAuthModal();
    } else {
      handleAuthApiError(err);
    }
  } finally {
    wipeSensitiveInput();
    cancelling.value = false;
  }
}

function handleRestart() {
  if (submitting.value || cancelling.value) {
    return;
  }
  wipeSensitiveInput();
  activeStep.value = null;
  localError.value = null;
}

function handleClose() {
  const action = decideAuthCloseAction({
    submitting: submitting.value,
    cancelling: cancelling.value,
    isWaitingInput: isWaitingInput.value,
    isAuthRestricted: isAuthRestricted.value,
  });
  if (action === 'ignore') {
    return;
  }
  wipeSensitiveInput();
  if (action === 'cancel_and_close') {
    void handleCancelSession(true);
    return;
  }
  activeStep.value = null;
  localError.value = null;
  closeAuthModal();
}

function handleBackdropClick() {
  if (
    shouldIgnoreAuthBackdropClick({
      submitting: submitting.value,
      cancelling: cancelling.value,
      isWaitingInput: isWaitingInput.value,
    })
  ) {
    return;
  }
  handleClose();
}
</script>

<template>
  <Teleport to="body">
    <div
      v-if="authModal.open && targetSource"
      class="modal-backdrop"
      @click.self="handleBackdropClick"
    >
      <div
        class="modal-dialog modal-dialog-sm"
        role="dialog"
        aria-modal="true"
        aria-label="来源账号授权"
      >
        <div class="modal-header">
          <div class="auth-header-title">
            <KeyRound :size="18" class="auth-header-icon" />
            <div>
              <div class="auth-title-row">
                <h2 class="modal-title">
                  {{ targetSource.descriptor.name }} · 账号授权
                </h2>
                <span
                  v-if="targetIsFictional"
                  class="badge badge-fictional"
                >
                  虚构演练
                </span>
              </div>
              <div class="auth-subtitle mono">
                {{ targetSource.descriptor.id }}
              </div>
            </div>
          </div>
          <button
            type="button"
            class="btn btn-ghost btn-icon"
            aria-label="关闭窗口"
            :disabled="cancelling || submitting"
            @click="handleClose"
          >
            <X :size="18" />
          </button>
        </div>

        <div class="modal-body">
          <!-- Non-private Network Auth Restriction Banner -->
          <div
            v-if="isAuthRestricted"
            class="callout callout-amber auth-restricted-banner"
            role="alert"
          >
            <ShieldAlert :size="17" style="flex-shrink: 0; margin-top: 2px" />
            <div>
              <div class="banner-heading">
                <Lock :size="13" />
                <span>当前连接不在允许授权的私网范围内，账号授权已禁用</span>
              </div>
              <div>{{ AUTH_PRIVATE_NETWORK_ONLY_BANNER }}</div>
            </div>
          </div>

          <!-- Source-specific auth_hint (independent local credentials, never shared) -->
          <div
            v-if="targetSource.descriptor.auth_hint"
            class="callout callout-info"
          >
            <ShieldCheck :size="16" style="flex-shrink: 0; margin-top: 2px" />
            <div>
              <div class="hint-heading">独立授权说明</div>
              <div>{{ targetSource.descriptor.auth_hint }}</div>
            </div>
          </div>

          <!-- Fixed Allowed Hosts Preview -->
          <div
            v-if="
              targetSource.descriptor.allowed_hosts &&
              targetSource.descriptor.allowed_hosts.length > 0
            "
            class="auth-hosts-strip"
          >
            <Globe :size="13" class="hosts-icon" />
            <span class="hosts-label">固定访问主机：</span>
            <span
              v-for="host in targetSource.descriptor.allowed_hosts"
              :key="host"
              class="host-chip mono"
            >
              {{ host }}
            </span>
          </div>

          <!-- Non-blocking HTTP notice for remote private-network auth -->
          <div
            v-if="showRemoteHttpHint && !isTerminalEnded"
            class="callout callout-amber remote-http-hint"
            role="note"
          >
            <Info :size="15" style="flex-shrink: 0; margin-top: 2px" />
            <div>此页使用 HTTP，请仅在可信网络或 Tailscale 连接下提交</div>
          </div>

          <!-- Step 1: Choose or enter account_ref -->
          <template v-if="!activeStep">
            <div
              v-if="!targetSource.descriptor.auth_hint"
              class="callout callout-info"
            >
              <Info :size="16" style="flex-shrink: 0; margin-top: 2px" />
              <div>
                逻辑账号引用用于关联订阅查询与来源会话。凭据仅保存在本地受限状态目录（权限 0600），不写入业务数据库，也不与其他工具共用会话。
              </div>
            </div>

            <div v-if="localError" class="callout callout-danger">
              <AlertCircle :size="16" style="flex-shrink: 0; margin-top: 2px" />
              <div>{{ localError }}</div>
            </div>

            <form class="auth-form" @submit.prevent="handleStartAuth">
              <div class="field-group">
                <label class="field-label" for="auth-account-ref">
                  <span>逻辑账号标识</span>
                  <span class="field-required">*</span>
                </label>
                <input
                  id="auth-account-ref"
                  v-model="accountRefInput"
                  type="text"
                  class="input mono"
                  :placeholder="
                    targetIsFictional
                      ? '例如：demo-account'
                      : '例如：main 或 personal'
                  "
                  :disabled="isAuthRestricted || submitting"
                  autocomplete="off"
                />
                <p class="field-hint">
                  同一账号下的多条订阅查询将复用该授权状态，无需重复登录；请勿将密码或 Cookie 填在此处。
                </p>
              </div>

              <div
                v-if="targetSource.accounts.length > 0"
                class="existing-accounts"
              >
                <div class="existing-label">快速选择已有账号：</div>
                <div class="existing-list">
                  <button
                    v-for="acc in targetSource.accounts"
                    :key="acc.account_ref"
                    type="button"
                    class="existing-chip"
                    :class="{
                      'is-selected': accountRefInput.trim() === acc.account_ref,
                    }"
                    :disabled="isAuthRestricted || submitting"
                    @click="accountRefInput = acc.account_ref"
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
              </div>

              <div class="auth-inline-actions">
                <button
                  type="button"
                  class="btn btn-secondary"
                  :disabled="submitting || cancelling"
                  @click="handleClose"
                >
                  关闭
                </button>
                <button
                  type="submit"
                  class="btn btn-primary"
                  :disabled="submitting || isAuthRestricted"
                >
                  <Lock v-if="isAuthRestricted" :size="13" />
                  <span>
                    {{
                      isAuthRestricted
                        ? '仅本机或私网可授权'
                        : submitting
                          ? '发起授权中…'
                          : '开始授权'
                    }}
                  </span>
                </button>
              </div>
            </form>
          </template>

          <!-- Step 2: Interactive Auth Session -->
          <template v-else>
            <div class="session-meta-bar">
              <div class="session-meta-left">
                <span class="mono session-account">
                  账号：{{ activeStep.account_ref }}
                </span>
                <span v-if="stepBadgeLabel" class="badge badge-neutral mono">
                  {{ stepBadgeLabel }}
                </span>
              </div>
              <span
                v-if="
                  activeStep.expires_at &&
                  (isWaitingInput || isEffectivelyExpired)
                "
                class="countdown-pill mono"
                :class="{ 'is-expired': isExpiredByClock || isEffectivelyExpired }"
              >
                <Clock :size="12" />
                <span>
                  {{
                    isExpiredByClock || isEffectivelyExpired
                      ? '会话已超时'
                      : `剩余 ${formatFutureCountdown(activeStep.expires_at, now)}`
                  }}
                </span>
              </span>
            </div>

            <!-- Ready / Success -->
            <div v-if="isTerminalSuccess" class="callout callout-jade">
              <ShieldCheck :size="18" style="flex-shrink: 0; margin-top: 1px" />
              <div>
                <strong>授权已完成</strong>
                <div>
                  {{
                    activeStep.prompt ||
                    `账号 ${activeStep.account_ref} 已就绪，可立即刷新订阅。`
                  }}
                </div>
              </div>
            </div>

            <!-- Active prompt (pending_input or confirmation_required) -->
            <template v-else-if="isWaitingInput">
              <div
                class="callout"
                :class="
                  activeStep.status === 'confirmation_required'
                    ? 'callout-amber'
                    : 'callout-info'
                "
              >
                <Info :size="16" style="flex-shrink: 0; margin-top: 2px" />
                <div>
                  <div class="step-status-tag">
                    {{
                      activeStep.status === 'confirmation_required'
                        ? '需要人工确认'
                        : '等待输入验证信息'
                    }}
                  </div>
                  <div class="step-prompt">
                    {{ activeStep.prompt || '请按来源提示提交验证信息。' }}
                  </div>
                </div>
              </div>

              <div v-if="activeStep.hint" class="hint-box">
                <span class="hint-label">步骤提示：</span>
                <span>{{ activeStep.hint }}</span>
              </div>

              <div
                v-if="activeStep.error || localError"
                class="callout callout-danger"
              >
                <AlertCircle :size="16" style="flex-shrink: 0; margin-top: 2px" />
                <div>{{ localError || activeStep.error }}</div>
              </div>

              <form class="auth-form" @submit.prevent="handleSubmitStep">
                <div class="field-group">
                  <label class="field-label" for="auth-step-input">
                    <span>{{ activeStep.input_label || '验证输入' }}</span>
                    <span class="field-required">*</span>
                    <span
                      v-if="currentInputType === 'password'"
                      class="badge badge-neutral secret-tag"
                    >
                      <Lock :size="10" />
                      <span>密文输入 · 提交后立即清空</span>
                    </span>
                  </label>

                  <textarea
                    v-if="currentInputType === 'textarea'"
                    id="auth-step-input"
                    ref="stepInputEl"
                    v-model="stepInput"
                    rows="4"
                    class="textarea mono"
                    :placeholder="
                      activeStep.input_placeholder || '请粘贴所需验证内容'
                    "
                    :disabled="isAuthRestricted || submitting || cancelling"
                    autocomplete="off"
                    spellcheck="false"
                  />

                  <input
                    v-else-if="currentInputType === 'password'"
                    id="auth-step-input"
                    ref="stepInputEl"
                    v-model="stepInput"
                    type="password"
                    class="input mono"
                    :placeholder="
                      activeStep.input_placeholder || '请输入敏感凭据或密码'
                    "
                    :disabled="isAuthRestricted || submitting || cancelling"
                    autocomplete="off"
                    spellcheck="false"
                  />

                  <input
                    v-else
                    id="auth-step-input"
                    ref="stepInputEl"
                    v-model="stepInput"
                    type="text"
                    class="input mono"
                    :placeholder="
                      activeStep.input_placeholder || '请输入验证码或确认信息'
                    "
                    :disabled="isAuthRestricted || submitting || cancelling"
                    autocomplete="off"
                    spellcheck="false"
                  />

                  <p class="field-hint">
                    提交或关闭窗口后会立即清空本地输入内容，界面绝不回显或缓存已提交的凭据。
                  </p>
                </div>

                <div class="auth-inline-actions">
                  <button
                    type="button"
                    class="btn btn-danger"
                    :disabled="cancelling || submitting || isAuthRestricted"
                    @click="handleCancelSession(false)"
                  >
                    {{ cancelling ? '取消中…' : '取消本次授权' }}
                  </button>
                  <button
                    type="submit"
                    class="btn btn-primary"
                    :disabled="
                      submitting ||
                      cancelling ||
                      isAuthRestricted ||
                      !stepInput.trim()
                    "
                  >
                    <Lock v-if="isAuthRestricted" :size="13" />
                    <span>
                      {{
                        isAuthRestricted
                          ? '仅本机或私网可提交'
                          : submitting
                            ? '提交验证中…'
                            : '提交验证'
                      }}
                    </span>
                  </button>
                </div>
              </form>
            </template>

            <!-- Ended with non-ready state (cancelled / expired / failed / auth_required) -->
            <template v-else>
              <div class="callout callout-amber">
                <AlertCircle :size="16" style="flex-shrink: 0; margin-top: 2px" />
                <div>
                  <strong>{{ terminalEndedHeading }}</strong>
                  <div v-if="terminalEndedMessage">
                    {{ terminalEndedMessage }}
                  </div>
                </div>
              </div>
            </template>

            <div v-if="isTerminalEnded" class="auth-inline-actions">
              <button
                v-if="!isTerminalSuccess && !isAuthRestricted"
                type="button"
                class="btn btn-secondary"
                :disabled="submitting || cancelling"
                @click="handleRestart"
              >
                重新发起授权
              </button>
              <button
                type="button"
                class="btn btn-primary"
                :disabled="submitting || cancelling"
                @click="handleClose"
              >
                <CheckCircle2 v-if="isTerminalSuccess" :size="15" />
                <span>{{ isTerminalSuccess ? '完成并关闭' : '关闭' }}</span>
              </button>
            </div>
          </template>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.auth-header-title {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.auth-header-icon {
  color: var(--accent);
  flex-shrink: 0;
}

.auth-title-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 7px;
}

.auth-subtitle {
  font-size: 11.5px;
  color: var(--ink-subtle);
}

.banner-heading {
  display: flex;
  align-items: center;
  gap: 5px;
  font-weight: 700;
  margin-bottom: 3px;
}

.hint-heading {
  font-weight: 700;
  font-size: 12.5px;
  margin-bottom: 2px;
}

.remote-http-hint {
  padding: 8px 11px;
  font-size: 12.5px;
}

.auth-hosts-strip {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  padding: 7px 11px;
  border-radius: var(--radius-sm);
  background: var(--surface-muted);
  border: 1px solid var(--border);
  font-size: 12px;
}

.hosts-icon {
  color: var(--ink-subtle);
  flex-shrink: 0;
}

.hosts-label {
  color: var(--ink-muted);
  font-weight: 500;
}

.host-chip {
  font-size: 11.5px;
  color: var(--ink-slate);
  background: var(--surface);
  border: 1px solid var(--border);
  padding: 1px 6px;
  border-radius: var(--radius-xs);
}

.auth-form {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.existing-accounts {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.existing-label {
  font-size: 12px;
  color: var(--ink-muted);
}

.existing-list {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.existing-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 9px;
  border-radius: var(--radius-pill);
  border: 1px solid var(--border-strong);
  background: var(--surface-muted);
  font-size: 12px;
}

.existing-chip:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.existing-chip.is-selected {
  border-color: var(--accent);
  background: var(--accent-soft);
}

.session-meta-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  padding: 8px 12px;
  border-radius: var(--radius-sm);
  background: var(--surface-muted);
  border: 1px solid var(--border);
  font-size: 12.5px;
}

.session-meta-left {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 7px;
}

.session-account {
  font-weight: 600;
  color: var(--ink-deep);
}

.countdown-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 12px;
  color: var(--accent-hover);
}

.countdown-pill.is-expired {
  color: var(--danger);
}

.step-status-tag {
  font-size: 12px;
  font-weight: 700;
  margin-bottom: 2px;
}

.step-prompt {
  line-height: 1.5;
}

.hint-box {
  padding: 10px 12px;
  border-radius: var(--radius-sm);
  background: #f5f8fb;
  border: 1px dashed var(--border-strong);
  font-size: 12.5px;
  color: var(--ink-slate);
  line-height: 1.55;
}

.hint-label {
  font-weight: 700;
  color: var(--ink-deep);
}

.secret-tag {
  font-size: 11px;
  font-weight: 500;
  padding: 1px 7px;
}

.auth-inline-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 10px;
  padding-top: 6px;
}
</style>
