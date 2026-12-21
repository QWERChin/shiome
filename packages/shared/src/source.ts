import { z } from 'zod';
import {
  AuthInputTypeSchema,
  AuthStatus,
  AuthStepStatusSchema,
  CoverageSchema,
  ErrorCodeSchema,
  ErrorScopeSchema,
  JsonObjectSchema,
  ProcessModelSchema,
  RefreshModeSchema,
  SourceAccessSchema,
  SourceCategorySchema,
} from './domain.js';

export const FIELD_TYPES = ['text', 'integer', 'boolean', 'select'] as const;
export const FieldTypeSchema = z.enum(FIELD_TYPES);
export type FieldType = z.infer<typeof FieldTypeSchema>;

export const FieldOptionSchema = z.object({
  value: z.string(),
  label: z.string(),
});
export type FieldOption = z.infer<typeof FieldOptionSchema>;

export const FieldDescriptorSchema = z.object({
  key: z.string().min(1),
  label: z.string().min(1),
  type: FieldTypeSchema,
  required: z.boolean().optional(),
  defaultValue: z.union([z.string(), z.number(), z.boolean()]).optional(),
  min: z.number().int().optional(),
  max: z.number().int().optional(),
  options: z.array(FieldOptionSchema).optional(),
  description: z.string().optional(),
  placeholder: z.string().optional(),
});
export type FieldDescriptor = z.infer<typeof FieldDescriptorSchema>;

export const QueryKindDescriptorSchema = z.object({
  kind: z.string().min(1),
  label: z.string().min(1),
  description: z.string().optional(),
  fields: z.array(FieldDescriptorSchema),
});
export type QueryKindDescriptor = z.infer<typeof QueryKindDescriptorSchema>;

export const SourceDescriptorSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string(),
  access: SourceAccessSchema,
  processModel: ProcessModelSchema,
  queries: z.array(QueryKindDescriptorSchema),
  category: SourceCategorySchema.optional(),
  is_fictional: z.boolean().optional(),
  allowed_hosts: z.array(z.string().min(1)).optional(),
  auth_hint: z.string().optional(),
});
export type SourceDescriptor = z.infer<typeof SourceDescriptorSchema>;

export type QueryParamValue = string | number | boolean;
export type ValidatedQueryParams = Record<string, QueryParamValue>;

export type ValidateQueryParamsResult =
  | { ok: true; value: ValidatedQueryParams }
  | { ok: false; errors: Record<string, string> };

export function getDefaultQueryParams(
  queryDesc: QueryKindDescriptor,
): ValidatedQueryParams {
  const defaults: ValidatedQueryParams = {};
  for (const field of queryDesc.fields) {
    if (field.defaultValue !== undefined) {
      defaults[field.key] = field.defaultValue;
    }
  }
  return defaults;
}

export function validateQueryParams(
  queryDesc: QueryKindDescriptor,
  params: Record<string, unknown> | null | undefined,
): ValidateQueryParamsResult {
  if (
    params !== null &&
    params !== undefined &&
    (typeof params !== 'object' || Array.isArray(params))
  ) {
    return {
      ok: false,
      errors: { _form: '查询参数必须是对象' },
    };
  }

  const input: Record<string, unknown> = params ?? {};
  const errors: Record<string, string> = {};
  const value: ValidatedQueryParams = {};
  const knownKeys = new Set(queryDesc.fields.map((field) => field.key));

  for (const key of Object.keys(input)) {
    if (!knownKeys.has(key)) {
      errors[key] = `不支持的参数字段：${key}`;
    }
  }

  for (const field of queryDesc.fields) {
    const raw = input[field.key];
    const isEmpty =
      raw === undefined ||
      raw === null ||
      (typeof raw === 'string' && raw.trim() === '');

    const candidate = isEmpty ? field.defaultValue : raw;

    if (candidate === undefined || candidate === null) {
      if (field.required) {
        errors[field.key] = `请填写${field.label}`;
      }
      continue;
    }

    switch (field.type) {
      case 'text': {
        if (typeof candidate !== 'string') {
          errors[field.key] = `${field.label}必须是文本`;
          break;
        }
        const trimmed = candidate.trim();
        if (trimmed.length === 0) {
          if (field.required) {
            errors[field.key] = `请填写${field.label}`;
          }
          break;
        }
        value[field.key] = trimmed;
        break;
      }

      case 'integer': {
        let parsed: number | null = null;
        if (typeof candidate === 'number') {
          if (Number.isInteger(candidate) && Number.isSafeInteger(candidate)) {
            parsed = candidate;
          }
        } else if (typeof candidate === 'string') {
          const trimmed = candidate.trim();
          if (/^-?\d+$/.test(trimmed)) {
            const num = Number(trimmed);
            if (Number.isSafeInteger(num)) {
              parsed = num;
            }
          }
        }

        if (parsed === null) {
          errors[field.key] = `${field.label}必须是整数`;
          break;
        }
        if (field.min !== undefined && parsed < field.min) {
          errors[field.key] = `${field.label}不能小于 ${field.min}`;
          break;
        }
        if (field.max !== undefined && parsed > field.max) {
          errors[field.key] = `${field.label}不能大于 ${field.max}`;
          break;
        }
        value[field.key] = parsed;
        break;
      }

      case 'boolean': {
        if (typeof candidate !== 'boolean') {
          errors[field.key] = `${field.label}必须是布尔值`;
          break;
        }
        value[field.key] = candidate;
        break;
      }

      case 'select': {
        if (typeof candidate !== 'string') {
          errors[field.key] = `${field.label}必须是有效选项`;
          break;
        }
        if (
          field.options &&
          !field.options.some((opt) => opt.value === candidate)
        ) {
          errors[field.key] = `${field.label}选项无效`;
          break;
        }
        value[field.key] = candidate;
        break;
      }
    }
  }

  if (Object.keys(errors).length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, value };
}

const NonBlankStringSchema = z
  .string()
  .min(1)
  .refine((v) => v.trim().length > 0, {
    message: 'Value must not be blank',
  });

export const WorkKeySchema = z.object({
  namespace: NonBlankStringSchema,
  value: NonBlankStringSchema,
});
export type WorkKey = z.infer<typeof WorkKeySchema>;

export const RefItemSchema = z.object({
  id: NonBlankStringSchema,
  title: NonBlankStringSchema,
  metadata: JsonObjectSchema.optional(),
  key: WorkKeySchema.optional(),
});
export type RefItem = z.infer<typeof RefItemSchema>;

export const EntryItemSchema = z.object({
  id: NonBlankStringSchema,
  published: NonBlankStringSchema.optional(),
  refs: z.array(RefItemSchema).min(1),
});
export type EntryItem = z.infer<typeof EntryItemSchema>;

export const TelegramRawWebpageSchema = z.object({
  type: z.literal('webpage'),
  url: NonBlankStringSchema,
  title: z.string().nullable(),
});
export type TelegramRawWebpage = z.infer<typeof TelegramRawWebpageSchema>;

export const TelegramRawMessageBatchItemSchema = z.object({
  channel_id: NonBlankStringSchema,
  message_id: z.number().int().positive().safe(),
  date: NonBlankStringSchema,
  text: z.string(),
  hidden_links: z.array(z.string()),
  media: TelegramRawWebpageSchema.nullable(),
});
export type TelegramRawMessageBatchItem = z.infer<
  typeof TelegramRawMessageBatchItemSchema
>;

export const PageBatchSchema = z.object({
  type: z.literal('page'),
  number: z.number().int().min(1),
  scanned: z.number().int().min(0),
  items: z.array(EntryItemSchema),
  telegram_raw_messages: z.array(TelegramRawMessageBatchItemSchema).optional(),
});
export type PageBatch = z.infer<typeof PageBatchSchema>;
export type PageBatchInput = Omit<PageBatch, 'type'> & { type?: 'page' };

export const RefreshDoneSchema = z.object({
  type: z.literal('done'),
  coverage: CoverageSchema,
  checkpoint: JsonObjectSchema.nullable(),
});
export type RefreshDone = z.infer<typeof RefreshDoneSchema>;

export const RefreshErrorSchema = z.object({
  type: z.literal('error'),
  code: ErrorCodeSchema,
  message: z.string().optional(),
  scope: ErrorScopeSchema.optional(),
  retry_after_s: z.number().nonnegative().optional(),
});
export type RefreshError = z.infer<typeof RefreshErrorSchema>;

export type RefreshResult = RefreshDone | RefreshError;

export const RefreshInputSchema = z.object({
  mode: RefreshModeSchema,
  kind: NonBlankStringSchema,
  account_ref: NonBlankStringSchema.nullable(),
  params: JsonObjectSchema,
  checkpoint: JsonObjectSchema.nullable(),
});
export type RefreshInput = z.infer<typeof RefreshInputSchema>;

export const AuthStepSchema = z.object({
  session_id: NonBlankStringSchema,
  source_id: NonBlankStringSchema,
  account_ref: NonBlankStringSchema,
  status: AuthStepStatusSchema,
  prompt: z.string().optional(),
  input_label: z.string().optional(),
  input_placeholder: z.string().optional(),
  input_type: AuthInputTypeSchema.optional(),
  step_id: NonBlankStringSchema.optional(),
  hint: z.string().optional(),
  error: z.string().optional(),
  expires_at: z.number().int().optional(),
});
export type AuthStep = z.infer<typeof AuthStepSchema>;

export interface SourceContextBase {
  stateDir: string;
  reportAccountStatus(
    accountRef: string,
    status: AuthStatus,
    reason?: string,
  ): void;
}

export interface SourceRefreshContext extends SourceContextBase {
  emitPage(batch: PageBatchInput): Promise<void>;
  signal: AbortSignal;
}

export interface SourceAuthStartInput {
  session_id: string;
  account_ref: string;
  input?: string;
}

export interface SourceAuthSubmitInput {
  session_id: string;
  account_ref: string;
  input: string;
}

export interface SourceAuthCancelInput {
  session_id: string;
  account_ref: string;
}

export interface SourceRuntime {
  readonly id: string;
  init?(ctx: SourceContextBase): Promise<void>;
  refresh(
    input: RefreshInput,
    ctx: SourceRefreshContext,
  ): Promise<RefreshResult>;
  authStart?(
    input: SourceAuthStartInput,
    ctx: SourceContextBase,
  ): Promise<AuthStep>;
  authSubmit?(
    input: SourceAuthSubmitInput,
    ctx: SourceContextBase,
  ): Promise<AuthStep>;
  authCancel?(
    input: SourceAuthCancelInput,
    ctx: SourceContextBase,
  ): Promise<AuthStep>;
  closeAccount?(accountRef: string): Promise<void>;
  shutdown?(): Promise<void>;
}
