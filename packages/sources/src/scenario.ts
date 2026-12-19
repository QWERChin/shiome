import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  AuthStatusSchema,
  CoverageSchema,
  JsonObjectSchema,
  PageBatchSchema,
  RefreshDoneSchema,
  RefreshErrorSchema,
  RefreshModeSchema,
  type PageBatchInput,
  type RefreshInput,
  type RefreshResult,
  type SourceRefreshContext,
} from '@shiome/shared';
import {
  hangUntilAborted,
  sanitizePathSegment,
  sleepWithSignal,
  throwIfAborted,
  writeFileAtomicSync,
} from './utils.js';

const PageBatchInputSchema = PageBatchSchema.omit({ type: true }).extend({
  type: z.literal('page').optional(),
});

export const ScenarioBatchActionSchema = z.object({
  batch: PageBatchInputSchema,
  delay_ms: z.number().int().nonnegative().optional(),
  delay_after_ack_ms: z.number().int().nonnegative().optional(),
  crash_before_emit: z.boolean().optional(),
  crash_after_ack: z.boolean().optional(),
  crash_exit_code: z.number().int().min(0).max(255).optional(),
  hang_before_emit: z.boolean().optional(),
  hang_after_ack: z.boolean().optional(),
  ignore_cancel: z.boolean().optional(),
});
export type ScenarioBatchAction = z.infer<typeof ScenarioBatchActionSchema>;

export const ScenarioLateMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('page'),
    refresh_id: z.number().int().positive().optional(),
    batch: PageBatchInputSchema,
  }),
  z.object({
    type: z.literal('done'),
    refresh_id: z.number().int().positive().optional(),
    coverage: CoverageSchema,
    checkpoint: JsonObjectSchema.nullable(),
  }),
]);
export type ScenarioLateMessage = z.infer<typeof ScenarioLateMessageSchema>;

export const ScenarioStepMatchSchema = z.object({
  kind: z.string().min(1).optional(),
  mode: RefreshModeSchema.optional(),
  account_ref: z.string().min(1).nullable().optional(),
  params: JsonObjectSchema.optional(),
});
export type ScenarioStepMatch = z.infer<typeof ScenarioStepMatchSchema>;

export const ScenarioStepSchema = z.object({
  id: z.string().min(1).optional(),
  match: ScenarioStepMatchSchema.optional(),
  repeat: z.boolean().optional(),
  initial_delay_ms: z.number().int().nonnegative().optional(),
  ignore_cancel: z.boolean().optional(),
  require_auth: z.boolean().optional(),
  batches: z.array(ScenarioBatchActionSchema).optional(),
  result: z.union([RefreshDoneSchema, RefreshErrorSchema]).optional(),
  throw_error: z.string().optional(),
  hang_after_batches: z.boolean().optional(),
  exit_without_done: z.boolean().optional(),
  crash_before_done: z.boolean().optional(),
  late_message_after_ms: z.number().int().nonnegative().optional(),
  late_message_trigger: z.enum(['after_end', 'on_cancel', 'both']).optional(),
  late_message: ScenarioLateMessageSchema.optional(),
  report_account_status: z
    .object({
      account_ref: z.string().min(1).optional(),
      status: AuthStatusSchema,
      reason: z.string().optional(),
    })
    .optional(),
});
export type ScenarioStep = z.infer<typeof ScenarioStepSchema>;

export const ScenarioAuthBehaviorSchema = z.object({
  delay_ms: z.number().int().nonnegative().optional(),
  accept_code: z.string().optional(),
  require_confirmation_code: z.string().optional(),
  confirmation_code: z.string().optional(),
  expires_in_ms: z.number().int().positive().optional(),
  fail_with_error: z.string().optional(),
  hang: z.boolean().optional(),
});
export type ScenarioAuthBehavior = z.infer<typeof ScenarioAuthBehaviorSchema>;

export const SourceScenarioScriptSchema = z.object({
  script_id: z.string().min(1).optional(),
  steps: z.array(ScenarioStepSchema).optional(),
  repeat_last: z.boolean().optional(),
  auth_behavior: ScenarioAuthBehaviorSchema.optional(),
});
export type SourceScenarioScript = z.infer<typeof SourceScenarioScriptSchema>;

export interface ScenarioTraceEntry {
  source_id: string;
  pid: number;
  step_id: string | null;
  started_at: number;
  ended_at: number;
  input: RefreshInput;
  connection_id: string | null;
  batches_emitted: number;
  cancelled: boolean;
  outcome:
    | 'done'
    | 'error'
    | 'thrown'
    | 'cancelled'
    | 'crashed'
    | 'exit_without_done';
  error_message?: string;
}

interface ScenarioCursorState {
  script_key: string;
  next_index: number;
  consumed_step_indices: number[];
}

export function getScenarioDir(stateDir: string, override?: string): string {
  if (override && override.trim().length > 0) {
    return path.resolve(override.trim());
  }
  return path.join(stateDir, 'test-scenarios');
}

export function getScenarioFilePath(
  stateDir: string,
  sourceId: string,
  scenarioDir?: string,
): string {
  return path.join(
    getScenarioDir(stateDir, scenarioDir),
    `${sanitizePathSegment(sourceId)}.json`,
  );
}

function getScenarioStatePath(
  stateDir: string,
  sourceId: string,
  scenarioDir?: string,
): string {
  return path.join(
    getScenarioDir(stateDir, scenarioDir),
    `${sanitizePathSegment(sourceId)}.state.json`,
  );
}

function getScenarioTracePath(
  stateDir: string,
  sourceId: string,
  scenarioDir?: string,
): string {
  return path.join(
    getScenarioDir(stateDir, scenarioDir),
    `${sanitizePathSegment(sourceId)}.trace.jsonl`,
  );
}

export function hasScenarioScript(
  stateDir: string,
  sourceId: string,
  scenarioDir?: string,
): boolean {
  return fs.existsSync(getScenarioFilePath(stateDir, sourceId, scenarioDir));
}

export function readScenarioScript(
  stateDir: string,
  sourceId: string,
  scenarioDir?: string,
): { script: SourceScenarioScript; scriptKey: string } | null {
  const filePath = getScenarioFilePath(stateDir, sourceId, scenarioDir);
  if (!fs.existsSync(filePath)) {
    return null;
  }
  const stat = fs.statSync(filePath);
  const raw = fs.readFileSync(filePath, 'utf8');
  const script = SourceScenarioScriptSchema.parse(JSON.parse(raw));
  const scriptKey = script.script_id ?? `${stat.mtimeMs}:${stat.size}`;
  return { script, scriptKey };
}

export function writeSourceScenario(
  stateDir: string,
  sourceId: string,
  script: SourceScenarioScript,
  scenarioDir?: string,
): string {
  const validated = SourceScenarioScriptSchema.parse(script);
  const filePath = getScenarioFilePath(stateDir, sourceId, scenarioDir);
  writeFileAtomicSync(filePath, `${JSON.stringify(validated, null, 2)}\n`);
  // Reset persistent cursor so the newly written scenario starts from step 0.
  const statePath = getScenarioStatePath(stateDir, sourceId, scenarioDir);
  fs.rmSync(statePath, { force: true });
  return filePath;
}

export function clearSourceScenario(
  stateDir: string,
  sourceId: string,
  scenarioDir?: string,
): void {
  fs.rmSync(getScenarioFilePath(stateDir, sourceId, scenarioDir), {
    force: true,
  });
  fs.rmSync(getScenarioStatePath(stateDir, sourceId, scenarioDir), {
    force: true,
  });
  fs.rmSync(getScenarioTracePath(stateDir, sourceId, scenarioDir), {
    force: true,
  });
}

export function readSourceScenarioTrace(
  stateDir: string,
  sourceId: string,
  scenarioDir?: string,
): ScenarioTraceEntry[] {
  const tracePath = getScenarioTracePath(stateDir, sourceId, scenarioDir);
  if (!fs.existsSync(tracePath)) {
    return [];
  }
  const lines = fs
    .readFileSync(tracePath, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return lines.map((line) => JSON.parse(line) as ScenarioTraceEntry);
}

function appendTraceEntry(
  stateDir: string,
  sourceId: string,
  entry: ScenarioTraceEntry,
  scenarioDir?: string,
): void {
  const tracePath = getScenarioTracePath(stateDir, sourceId, scenarioDir);
  fs.mkdirSync(path.dirname(tracePath), { recursive: true });
  fs.appendFileSync(tracePath, `${JSON.stringify(entry)}\n`, 'utf8');
}

function readCursorState(
  statePath: string,
  scriptKey: string,
): ScenarioCursorState {
  try {
    const raw = fs.readFileSync(statePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<ScenarioCursorState>;
    if (
      parsed.script_key === scriptKey &&
      typeof parsed.next_index === 'number' &&
      Array.isArray(parsed.consumed_step_indices)
    ) {
      return {
        script_key: scriptKey,
        next_index: parsed.next_index,
        consumed_step_indices: parsed.consumed_step_indices.filter(
          (n): n is number => typeof n === 'number',
        ),
      };
    }
  } catch {
    // start fresh
  }
  return {
    script_key: scriptKey,
    next_index: 0,
    consumed_step_indices: [],
  };
}

function matchesStep(
  match: ScenarioStepMatch,
  input: RefreshInput,
): boolean {
  if (match.kind !== undefined && match.kind !== input.kind) {
    return false;
  }
  if (match.mode !== undefined && match.mode !== input.mode) {
    return false;
  }
  if (
    match.account_ref !== undefined &&
    match.account_ref !== input.account_ref
  ) {
    return false;
  }
  if (match.params !== undefined) {
    for (const [key, expected] of Object.entries(match.params)) {
      if (input.params[key] !== expected) {
        return false;
      }
    }
  }
  return true;
}

export function selectAndAdvanceScenarioStep(
  stateDir: string,
  sourceId: string,
  input: RefreshInput,
  scenarioDir?: string,
): { step: ScenarioStep; index: number } | null {
  const loaded = readScenarioScript(stateDir, sourceId, scenarioDir);
  if (!loaded) {
    return null;
  }

  const { script, scriptKey } = loaded;
  const steps = script.steps;
  if (!steps || steps.length === 0) {
    return null;
  }
  const statePath = getScenarioStatePath(stateDir, sourceId, scenarioDir);
  const state = readCursorState(statePath, scriptKey);
  const consumed = new Set(state.consumed_step_indices);

  // 1. Check explicitly matched steps first
  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    if (!step.match) {
      continue;
    }
    if (!step.repeat && consumed.has(i)) {
      continue;
    }
    if (matchesStep(step.match, input)) {
      if (!step.repeat) {
        consumed.add(i);
        state.consumed_step_indices = [...consumed].sort((a, b) => a - b);
        writeFileAtomicSync(statePath, `${JSON.stringify(state)}\n`);
      }
      return { step, index: i };
    }
  }

  // 2. Fall back to sequential positional steps (steps without `match`)
  const positionalIndices: number[] = [];
  for (let i = 0; i < steps.length; i += 1) {
    if (!steps[i].match) {
      positionalIndices.push(i);
    }
  }

  if (positionalIndices.length === 0) {
    return null;
  }

  let selectedPos = state.next_index;
  if (selectedPos >= positionalIndices.length) {
    if (script.repeat_last) {
      selectedPos = positionalIndices.length - 1;
    } else {
      return null;
    }
  } else {
    state.next_index += 1;
    writeFileAtomicSync(statePath, `${JSON.stringify(state)}\n`);
  }

  const stepIndex = positionalIndices[selectedPos];
  return { step: steps[stepIndex], index: stepIndex };
}

function scheduleLateMessage(
  step: ScenarioStep,
  ctx: SourceRefreshContext,
): void {
  if (
    step.late_message_after_ms === undefined ||
    !step.late_message ||
    typeof process.send !== 'function'
  ) {
    return;
  }

  const delayMs = step.late_message_after_ms;
  const late = step.late_message;
  const ctxRefreshId = (ctx as { refreshId?: number }).refreshId;
  const refreshId = late.refresh_id ?? ctxRefreshId ?? 1;

  const timer = setTimeout(() => {
    if (typeof process.send !== 'function' || !process.connected) {
      return;
    }
    try {
      if (late.type === 'page') {
        const batch: PageBatchInput = late.batch;
        process.send({
          type: 'page',
          refresh_id: refreshId,
          batch: { ...batch, type: 'page' },
        });
      } else {
        process.send({
          type: 'done',
          refresh_id: refreshId,
          coverage: late.coverage,
          checkpoint: late.checkpoint,
        });
      }
    } catch {
      // Ignore closed IPC channel
    }
  }, delayMs);
  timer.unref();
}

export interface RunScenarioRefreshOptions {
  scenarioDir?: string;
  connectionId?: string | null;
  preselectedStep?: { step: ScenarioStep; index: number };
}

export async function runScenarioRefresh(
  sourceId: string,
  input: RefreshInput,
  ctx: SourceRefreshContext,
  options: RunScenarioRefreshOptions = {},
): Promise<RefreshResult | null> {
  const selected =
    options.preselectedStep ??
    selectAndAdvanceScenarioStep(
      ctx.stateDir,
      sourceId,
      input,
      options.scenarioDir,
    );
  if (!selected) {
    return null;
  }

  const { step, index } = selected;
  const stepId = step.id ?? `step-${index}`;
  const startedAt = Date.now();
  let batchesEmitted = 0;
  let lateScheduled = false;

  const triggerLateIfNeeded = (reason: 'after_end' | 'on_cancel'): void => {
    if (lateScheduled || !step.late_message) {
      return;
    }
    const mode = step.late_message_trigger ?? 'both';
    if (mode === 'both' || mode === reason) {
      lateScheduled = true;
      scheduleLateMessage(step, ctx);
    }
  };

  const onAbortForLate = (): void => {
    triggerLateIfNeeded('on_cancel');
  };
  ctx.signal.addEventListener('abort', onAbortForLate, { once: true });

  const recordTrace = (
    outcome: ScenarioTraceEntry['outcome'],
    cancelled: boolean,
    errorMessage?: string,
  ): void => {
    appendTraceEntry(
      ctx.stateDir,
      sourceId,
      {
        source_id: sourceId,
        pid: process.pid,
        step_id: stepId,
        started_at: startedAt,
        ended_at: Date.now(),
        input,
        connection_id: options.connectionId ?? null,
        batches_emitted: batchesEmitted,
        cancelled,
        outcome,
        ...(errorMessage ? { error_message: errorMessage } : {}),
      },
      options.scenarioDir,
    );
  };

  try {
    if (step.report_account_status) {
      const targetAccount =
        step.report_account_status.account_ref ??
        input.account_ref ??
        'default';
      ctx.reportAccountStatus(
        targetAccount,
        step.report_account_status.status,
        step.report_account_status.reason,
      );
    }

    if (step.initial_delay_ms !== undefined && step.initial_delay_ms > 0) {
      await sleepWithSignal(
        step.initial_delay_ms,
        ctx.signal,
        step.ignore_cancel ?? false,
      );
    }

    for (const batchAction of step.batches ?? []) {
      const ignoreCancel =
        batchAction.ignore_cancel ?? step.ignore_cancel ?? false;

      if (batchAction.hang_before_emit) {
        await hangUntilAborted(ctx.signal, ignoreCancel);
      }

      if (batchAction.delay_ms !== undefined && batchAction.delay_ms > 0) {
        await sleepWithSignal(batchAction.delay_ms, ctx.signal, ignoreCancel);
      }

      if (batchAction.crash_before_emit) {
        recordTrace('crashed', false, 'crash_before_emit');
        process.exit(batchAction.crash_exit_code ?? 1);
      }

      if (!ignoreCancel) {
        throwIfAborted(ctx.signal);
      }

      await ctx.emitPage(batchAction.batch);
      batchesEmitted += 1;

      if (
        batchAction.delay_after_ack_ms !== undefined &&
        batchAction.delay_after_ack_ms > 0
      ) {
        await sleepWithSignal(
          batchAction.delay_after_ack_ms,
          ctx.signal,
          ignoreCancel,
        );
      }

      if (batchAction.crash_after_ack) {
        recordTrace('crashed', false, 'crash_after_ack');
        process.exit(batchAction.crash_exit_code ?? 1);
      }

      if (batchAction.hang_after_ack) {
        await hangUntilAborted(ctx.signal, ignoreCancel);
      }
    }

    if (step.hang_after_batches) {
      await hangUntilAborted(ctx.signal, step.ignore_cancel ?? false);
    }

    if (step.exit_without_done) {
      recordTrace('exit_without_done', false, 'exit_without_done');
      process.exit(0);
    }

    if (step.crash_before_done) {
      recordTrace('crashed', false, 'crash_before_done');
      process.exit(1);
    }

    if (step.throw_error !== undefined) {
      recordTrace('thrown', false, step.throw_error);
      throw new Error(step.throw_error);
    }

    if (!step.ignore_cancel) {
      throwIfAborted(ctx.signal);
    }

    const result: RefreshResult = step.result ?? {
      type: 'done',
      coverage: 'end',
      checkpoint: input.checkpoint,
    };

    recordTrace(
      result.type === 'done' ? 'done' : 'error',
      false,
      result.type === 'error' ? result.message : undefined,
    );
    triggerLateIfNeeded('after_end');
    return result;
  } catch (err) {
    const isAbort =
      (err instanceof Error && err.name === 'AbortError') || ctx.signal.aborted;
    if (isAbort) {
      recordTrace(
        'cancelled',
        true,
        err instanceof Error ? err.message : 'aborted',
      );
      triggerLateIfNeeded('on_cancel');
    }
    throw err;
  } finally {
    ctx.signal.removeEventListener('abort', onAbortForLate);
  }
}
