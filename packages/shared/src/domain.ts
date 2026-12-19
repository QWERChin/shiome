import { z } from 'zod';

export const AUTH_STATUSES = [
  'unknown',
  'ready',
  'auth_required',
  'confirmation_required',
] as const;
export const AuthStatusSchema = z.enum(AUTH_STATUSES);
export type AuthStatus = z.infer<typeof AuthStatusSchema>;

export const AUTH_STEP_STATUSES = [
  'pending_input',
  'ready',
  'auth_required',
  'confirmation_required',
  'cancelled',
  'failed',
  'expired',
] as const;
export const AuthStepStatusSchema = z.enum(AUTH_STEP_STATUSES);
export type AuthStepStatus = z.infer<typeof AuthStepStatusSchema>;

export const REFRESH_STATUSES = [
  'running',
  'ok',
  'failed',
  'interrupted',
] as const;
export const RefreshStatusSchema = z.enum(REFRESH_STATUSES);
export type RefreshStatus = z.infer<typeof RefreshStatusSchema>;

export const COVERAGES = ['checkpoint', 'end', 'window'] as const;
export const CoverageSchema = z.enum(COVERAGES);
export type Coverage = z.infer<typeof CoverageSchema>;

export const REFRESH_MODES = ['baseline', 'incremental'] as const;
export const RefreshModeSchema = z.enum(REFRESH_MODES);
export type RefreshMode = z.infer<typeof RefreshModeSchema>;

export const ERROR_SCOPES = ['query', 'account', 'source'] as const;
export const ErrorScopeSchema = z.enum(ERROR_SCOPES);
export type ErrorScope = z.infer<typeof ErrorScopeSchema>;

export const ERROR_CODES = [
  'auth_required',
  'confirmation_required',
  'limited',
  'unreachable',
  'parse_failed',
  'invalid_query',
  'invalid_checkpoint',
  'cancelled',
  'timeout',
  'worker_crashed',
  'write_failed',
  'internal_error',
] as const;
export const ErrorCodeSchema = z.enum(ERROR_CODES);
export type ErrorCode = z.infer<typeof ErrorCodeSchema>;

export const REVIEW_STATUSES = ['pending', 'accepted', 'rejected'] as const;
export const ReviewStatusSchema = z.enum(REVIEW_STATUSES);
export type ReviewStatus = z.infer<typeof ReviewStatusSchema>;

export const PROCESS_MODELS = ['ordinary', 'dedicated'] as const;
export const ProcessModelSchema = z.enum(PROCESS_MODELS);
export type ProcessModel = z.infer<typeof ProcessModelSchema>;

export const SOURCE_ACCESSES = ['public', 'account'] as const;
export const SourceAccessSchema = z.enum(SOURCE_ACCESSES);
export type SourceAccess = z.infer<typeof SourceAccessSchema>;

export const SOURCE_CATEGORIES = [
  'fictional',
  'channel',
  'manga',
  'comic',
  'av',
] as const;
export const SourceCategorySchema = z.enum(SOURCE_CATEGORIES);
export type SourceCategory = z.infer<typeof SourceCategorySchema>;

export const AUTH_INPUT_TYPES = ['text', 'password', 'textarea'] as const;
export const AuthInputTypeSchema = z.enum(AUTH_INPUT_TYPES);
export type AuthInputType = z.infer<typeof AuthInputTypeSchema>;

export const JsonObjectSchema = z.record(z.string(), z.unknown());
export type JsonObject = z.infer<typeof JsonObjectSchema>;
