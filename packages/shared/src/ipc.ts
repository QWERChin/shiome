import { z } from 'zod';
import {
  AuthStatusSchema,
  CoverageSchema,
  ErrorCodeSchema,
  ErrorScopeSchema,
  JsonObjectSchema,
} from './domain.js';
import {
  AuthStepSchema,
  PageBatchSchema,
  RefreshInputSchema,
} from './source.js';

export const IpcInitMessageSchema = z.object({
  type: z.literal('init'),
  source_id: z.string().min(1),
  state_dir: z.string().min(1),
  world_path: z.string().min(1).optional(),
  config: JsonObjectSchema.optional(),
});
export type IpcInitMessage = z.infer<typeof IpcInitMessageSchema>;

export const IpcRefreshStartMessageSchema = z.object({
  type: z.literal('refresh_start'),
  refresh_id: z.number().int().positive(),
  input: RefreshInputSchema,
});
export type IpcRefreshStartMessage = z.infer<
  typeof IpcRefreshStartMessageSchema
>;

export const IpcPageAckMessageSchema = z.object({
  type: z.literal('page_ack'),
  refresh_id: z.number().int().positive(),
  number: z.number().int().min(1),
  ok: z.boolean(),
  error: z.string().optional(),
});
export type IpcPageAckMessage = z.infer<typeof IpcPageAckMessageSchema>;

export const IpcRefreshCancelMessageSchema = z.object({
  type: z.literal('refresh_cancel'),
  refresh_id: z.number().int().positive(),
  reason: z.string().optional(),
});
export type IpcRefreshCancelMessage = z.infer<
  typeof IpcRefreshCancelMessageSchema
>;

export const IpcAuthStartMessageSchema = z.object({
  type: z.literal('auth_start'),
  session_id: z.string().min(1),
  account_ref: z.string().min(1),
  input: z.string().optional(),
});
export type IpcAuthStartMessage = z.infer<typeof IpcAuthStartMessageSchema>;

export const IpcAuthSubmitMessageSchema = z.object({
  type: z.literal('auth_submit'),
  session_id: z.string().min(1),
  account_ref: z.string().min(1),
  input: z.string(),
});
export type IpcAuthSubmitMessage = z.infer<typeof IpcAuthSubmitMessageSchema>;

export const IpcAuthCancelMessageSchema = z.object({
  type: z.literal('auth_cancel'),
  session_id: z.string().min(1),
  account_ref: z.string().min(1),
});
export type IpcAuthCancelMessage = z.infer<typeof IpcAuthCancelMessageSchema>;

export const IpcShutdownMessageSchema = z.object({
  type: z.literal('shutdown'),
  reason: z.string().optional(),
});
export type IpcShutdownMessage = z.infer<typeof IpcShutdownMessageSchema>;

export const MainToWorkerMessageSchema = z.discriminatedUnion('type', [
  IpcInitMessageSchema,
  IpcRefreshStartMessageSchema,
  IpcPageAckMessageSchema,
  IpcRefreshCancelMessageSchema,
  IpcAuthStartMessageSchema,
  IpcAuthSubmitMessageSchema,
  IpcAuthCancelMessageSchema,
  IpcShutdownMessageSchema,
]);
export type MainToWorkerMessage = z.infer<typeof MainToWorkerMessageSchema>;

export const IpcReadyMessageSchema = z.object({
  type: z.literal('ready'),
  source_id: z.string().min(1),
  pid: z.number().int().positive(),
});
export type IpcReadyMessage = z.infer<typeof IpcReadyMessageSchema>;

export const IpcPageMessageSchema = z.object({
  type: z.literal('page'),
  refresh_id: z.number().int().positive(),
  batch: PageBatchSchema,
});
export type IpcPageMessage = z.infer<typeof IpcPageMessageSchema>;

export const IpcDoneMessageSchema = z.object({
  type: z.literal('done'),
  refresh_id: z.number().int().positive(),
  coverage: CoverageSchema,
  checkpoint: JsonObjectSchema.nullable(),
});
export type IpcDoneMessage = z.infer<typeof IpcDoneMessageSchema>;

export const IpcErrorMessageSchema = z.object({
  type: z.literal('error'),
  refresh_id: z.number().int().positive().optional(),
  session_id: z.string().min(1).optional(),
  code: ErrorCodeSchema,
  message: z.string().optional(),
  scope: ErrorScopeSchema.optional(),
  retry_after_s: z.number().nonnegative().optional(),
});
export type IpcErrorMessage = z.infer<typeof IpcErrorMessageSchema>;

export const IpcCancelAckMessageSchema = z.object({
  type: z.literal('cancel_ack'),
  refresh_id: z.number().int().positive(),
});
export type IpcCancelAckMessage = z.infer<typeof IpcCancelAckMessageSchema>;

export const IpcAuthUpdateMessageSchema = z.object({
  type: z.literal('auth_update'),
  step: AuthStepSchema,
});
export type IpcAuthUpdateMessage = z.infer<typeof IpcAuthUpdateMessageSchema>;

export const IpcAccountStatusMessageSchema = z.object({
  type: z.literal('account_status'),
  source_id: z.string().min(1),
  account_ref: z.string().min(1),
  auth_status: AuthStatusSchema,
  reason: z.string().optional(),
});
export type IpcAccountStatusMessage = z.infer<
  typeof IpcAccountStatusMessageSchema
>;

export const IpcShutdownAckMessageSchema = z.object({
  type: z.literal('shutdown_ack'),
  source_id: z.string().min(1),
});
export type IpcShutdownAckMessage = z.infer<
  typeof IpcShutdownAckMessageSchema
>;

export const WorkerToMainMessageSchema = z.discriminatedUnion('type', [
  IpcReadyMessageSchema,
  IpcPageMessageSchema,
  IpcDoneMessageSchema,
  IpcErrorMessageSchema,
  IpcCancelAckMessageSchema,
  IpcAuthUpdateMessageSchema,
  IpcAccountStatusMessageSchema,
  IpcShutdownAckMessageSchema,
]);
export type WorkerToMainMessage = z.infer<typeof WorkerToMainMessageSchema>;
