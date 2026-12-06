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

