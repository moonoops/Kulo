import { KuloHttpError } from "./errors.js";

type Simplify<T> = { [K in keyof T]: T[K] } & {};

export type Compact<T extends object> = Simplify<
  { [K in keyof T as undefined extends T[K] ? never : K]: T[K] } & {
    [K in keyof T as undefined extends T[K] ? K : never]?: Exclude<T[K], undefined>;
  }
>;

/** Shallow-copies `obj`, stripping keys whose value is `undefined`. */
export function compact<T extends Record<string, unknown>>(obj: T): Compact<T> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out as Compact<T>;
}

export interface SchemaIssue {
  readonly path?: ReadonlyArray<PropertyKey>;
  readonly message: string;
}

export type SafeParseResult<T> =
  | { readonly success: true; readonly data: T }
  | { readonly success: false; readonly error?: { readonly issues?: readonly SchemaIssue[]; readonly message?: string } };

export interface SafeParseSchema<T> {
  safeParse(input: unknown): SafeParseResult<T>;
}

export interface ParseSchemaOptions {
  status?: number;
  code?: string;
  message?: string;
}

export function formatSchemaIssues(issues?: readonly SchemaIssue[]): string | undefined {
  const first = issues?.[0];
  if (!first) return undefined;
  const prefix = first.path?.length ? `${first.path.map(String).join(".")}: ` : "";
  return `${prefix}${first.message}`;
}

export function parseWithSchema<T>(schema: SafeParseSchema<T>, input: unknown, opts: ParseSchemaOptions = {}): T {
  const parsed = schema.safeParse(input);
  if (parsed.success) return parsed.data;
  const detail = formatSchemaIssues(parsed.error?.issues) ?? parsed.error?.message;
  throw new KuloHttpError(opts.status ?? 400, opts.code ?? "invalid_request", opts.message ?? detail ?? "请求参数无效。");
}

export const zodParseOrThrow = parseWithSchema;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

export function readNonEmptyString(value: unknown, maxLength?: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed && (maxLength === undefined || trimmed.length <= maxLength) ? trimmed : undefined;
}

export interface BoundedStrOptions {
  min?: number; max?: number; trim?: boolean; allowControl?: boolean; label?: string; code?: string;
}
export interface SafeIdOptions {
  min?: number; max?: number; pattern?: RegExp; label?: string; code?: string;
}
export interface SafeIntOptions {
  min?: number; max?: number; label?: string; code?: string;
}

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const DEFAULT_SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

export function boundedStr(value: unknown, opts: BoundedStrOptions = {}): string {
  const code = opts.code ?? "invalid_request";
  const label = opts.label ?? "参数";
  if (typeof value !== "string") throw new KuloHttpError(400, code, `${label}必须是字符串。`);
  const text = opts.trim === false ? value : value.trim();
  const min = opts.min ?? 1;
  const max = opts.max ?? 4096;
  if (text.length < min || text.length > max) {
    throw new KuloHttpError(400, code, `${label}长度须在 ${min} 至 ${max} 个字符之间。`);
  }
  if (!opts.allowControl && CONTROL_CHARS_RE.test(text)) {
    throw new KuloHttpError(400, code, `${label}包含不支持的控制字符。`);
  }
  return text;
}

export function safeId(value: unknown, opts: SafeIdOptions = {}): string {
  const code = opts.code ?? "invalid_request";
  const label = opts.label ?? "标识";
  const text = boundedStr(value, { min: opts.min ?? 1, max: opts.max ?? 128, label, code });
  if (!(opts.pattern ?? DEFAULT_SAFE_ID_RE).test(text)) throw new KuloHttpError(400, code, `${label}格式无效。`);
  return text;
}

export function safeInt(value: unknown, opts: SafeIntOptions = {}): number {
  const code = opts.code ?? "invalid_request";
  const label = opts.label ?? "数值";
  if (typeof value !== "number" || !Number.isSafeInteger(value)) throw new KuloHttpError(400, code, `${label}必须是整数。`);
  if (opts.min !== undefined && value < opts.min) throw new KuloHttpError(400, code, `${label}不能小于 ${opts.min}。`);
  if (opts.max !== undefined && value > opts.max) throw new KuloHttpError(400, code, `${label}不能大于 ${opts.max}。`);
  return value;
}
