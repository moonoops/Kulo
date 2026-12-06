import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import {
  defineTool, type ToolControl, type ToolExecutionApi, type ToolExecutionResult, type ToolRegistration,
} from "@earendil-works/pi-durable";
import {
  arr, bool, compile, int, num, obj, oneOf, opt, str,
  type Annotations, type Optional, type Properties, type Schema, type StaticObject,
} from "@earendil-works/pi-schema";
import { isKuloHttpError } from "./errors.js";
import { parseWithSchema, type SafeParseSchema } from "./validation.js";

const RAW_RESULT_TAG = Symbol("kulo.tool.rawResult");

export type ToolArgsOf<TParameters extends object> = Parameters<ToolRegistration<TParameters, JsonValue>["execute"]>[0];
export type RawToolResult<TDetails extends JsonValue = JsonValue> = ToolExecutionResult<TDetails> & { readonly [RAW_RESULT_TAG]: true };
export type ToolResultOpts<TDetails extends JsonValue = JsonValue> = { details?: TDetails; control?: ToolControl; isError?: boolean };

export const rawToolResult = <TDetails extends JsonValue = JsonValue>(result: ToolExecutionResult<TDetails>): RawToolResult<TDetails> =>
  ({ ...result, [RAW_RESULT_TAG]: true });

export function textToolResult<TDetails extends JsonValue = JsonValue>(text: string, opts: ToolResultOpts<TDetails> = {}): ToolExecutionResult<TDetails> {
  return {
    output: [{ type: "text", text }],
    ...(opts.details !== undefined ? { details: opts.details } : {}),
    ...(opts.control ? { control: opts.control } : {}),
    ...(opts.isError ? { isError: true } : {}),
  };
}

export const jsonToolResult = <TDetails extends JsonValue = JsonValue>(value: unknown, opts: ToolResultOpts<TDetails> = {}): ToolExecutionResult<TDetails> =>
  textToolResult(JSON.stringify(value), opts);

export function toolErrorResult(error: string | Record<string, unknown>, opts: { code?: string; details?: Record<string, unknown> } = {}): ToolExecutionResult {
  const text = typeof error === "string"
    ? (opts.code || opts.details
      ? JSON.stringify({ error, ...(opts.code ? { code: opts.code } : {}), ...(opts.details ? { details: opts.details } : {}) })
      : error)
    : JSON.stringify(error);
  return { isError: true, output: [{ type: "text", text }] };
}

function catchDomainError(error: unknown): ToolExecutionResult | undefined {
  if (isKuloHttpError(error)) return toolErrorResult(error.message, { code: error.code, details: error.details });
  if (error instanceof Error && "status" in error && "code" in error) {
    const rec = error as Error & { code?: unknown; details?: unknown };
    if (typeof rec.code === "string") {
      const details = rec.details && typeof rec.details === "object" && !Array.isArray(rec.details) ? (rec.details as Record<string, unknown>) : undefined;
      return toolErrorResult(error.message, { code: rec.code, details });
    }
  }
  return undefined;
}

export interface JsonToolSpec<TParameters extends object, TDetails extends JsonValue = JsonValue>
  extends Omit<ToolRegistration<TParameters, TDetails>, "execute"> {
  guard?: (api: ToolExecutionApi<TDetails>, context: Context) => string | null | undefined | Promise<string | null | undefined>;
  validate?: SafeParseSchema<ToolArgsOf<TParameters>>;
  catchError?: (error: unknown) => ToolExecutionResult<TDetails> | null | undefined;
  execute(args: ToolArgsOf<TParameters>, api: ToolExecutionApi<TDetails>, context: Context): Promise<unknown>;
}

/** Wraps `defineTool` with optional auth guard, schema validation, JSON formatting, and error handling. */
export function defineJsonTool<TParameters extends object, TDetails extends JsonValue = JsonValue>(
  spec: JsonToolSpec<TParameters, TDetails>,
): ToolRegistration<TParameters, TDetails> {
  const { guard, validate, catchError, execute, ...base } = spec;
  return defineTool<TParameters, TDetails>({
    ...base,
    async execute(args, api, context) {
      if (guard) {
        const denied = await guard(api, context);
        if (denied) return toolErrorResult(denied) as ToolExecutionResult<TDetails>;
      }
      try {
        const parsed = validate ? parseWithSchema(validate, args) : args;
        const out = await execute(parsed as ToolArgsOf<TParameters>, api, context);
        return Boolean(out) && typeof out === "object" && RAW_RESULT_TAG in (out as object)
          ? (out as RawToolResult<TDetails>) : jsonToolResult<TDetails>(out);
      } catch (error) {
        const handled = catchError?.(error) ?? catchDomainError(error);
        if (handled) return handled as ToolExecutionResult<TDetails>;
        throw error;
      }
    },
  });
}

// Compact @earendil-works/pi-schema builders with explicit return types for `.d.ts` emit.
export const toolObj = <P extends Properties>(properties: P, open = false): Schema<StaticObject<P>> => open ? obj(properties, { open: true }) : obj(properties);
export const reqStr = (description?: string): Schema<string> => str(description ? { description } : undefined);
export const optStr = (description?: string): Optional<Schema<string>> => opt(reqStr(description));
export const optBool = (description?: string): Optional<Schema<boolean>> => opt(bool(description ? { description } : undefined));
export const optInt = (description?: string): Optional<Schema<number>> => opt(int(description ? { description } : undefined));
export const optNum = (description?: string): Optional<Schema<number>> => opt(num(description ? { description } : undefined));
export const optStrArr = (description?: string): Optional<Schema<string[]>> => opt(arr(str(), description ? { description } : undefined));
export const strEnum = <const V extends readonly string[]>(values: V, description?: string): Schema<V[number]> =>
  oneOf(values, description ? { description } : undefined);
export const optEnum = <const V extends readonly string[]>(values: V, options?: Annotations<V[number]>): Optional<Schema<V[number]>> =>
  opt(oneOf(values, options));
export const compileSchemaCheck = <T>(schema: Schema<T>): ((value: unknown) => value is T) => {
  const compiled = compile(schema);
  return (value: unknown): value is T => compiled.check(value);
};
export const safeJsonParse = <T = unknown>(raw: string, onInvalid: () => never, maxBytes?: number): T => {
  if (maxBytes !== undefined && Buffer.byteLength(raw, "utf8") > maxBytes) onInvalid();
  try {
    return JSON.parse(raw) as T;
  } catch {
    onInvalid();
  }
};
