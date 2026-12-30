import { FORBIDDEN, isObj } from "./external-agent-rpc.js";

export interface SchemaField {
  type: string; description?: string; minLength?: number; maxLength?: number;
  minimum?: number; maximum?: number; minItems?: number; maxItems?: number; enum?: readonly string[];
  items?: SchemaField; properties?: Record<string, SchemaField>;
  required?: readonly string[]; additionalProperties?: boolean;
  if?: { properties: { action: { const: string } } };
  then?: { required: string[]; properties: { query: { pattern: string } } };
  else?: { if: { properties: { action: { const: string } } }; then: { propertyNames: { enum: readonly string[] } } };
}

export const S = (maxLength: number, minLength = 1): SchemaField => ({ type: "string", minLength, maxLength });
export const I = (minimum: number, maximum: number): SchemaField => ({ type: "integer", minimum, maximum });
export const B = (): SchemaField => ({ type: "boolean" });
export const E = (values: readonly string[]): SchemaField => ({ type: "string", enum: values });
export const O = (properties: Record<string, SchemaField>, required: readonly string[] = []): SchemaField =>
  ({ type: "object", properties, required, additionalProperties: false });
export const A = (items: SchemaField, maxItems = 16, minItems = 0): SchemaField =>
  ({ type: "array", ...(minItems > 0 ? { minItems } : {}), maxItems, items });

export function validBySchema(v: unknown, f: SchemaField, noNull: boolean): boolean {
  if (f.type === "string") {
    return typeof v === "string" && (!noNull || !v.includes("\0")) &&
      v.length >= (f.minLength ?? 0) && v.length <= (f.maxLength ?? 65_536) && (!f.enum || f.enum.includes(v));
  }
  if (f.type === "integer" || f.type === "number") {
    return typeof v === "number" && (f.type === "integer" ? Number.isSafeInteger(v) : Number.isFinite(v)) &&
      v >= (f.minimum ?? Number.MIN_SAFE_INTEGER) && v <= (f.maximum ?? Number.MAX_SAFE_INTEGER);
  }
  if (f.type === "boolean") return typeof v === "boolean";
  if (f.type === "array" && f.items) {
    return Array.isArray(v) && v.length >= (f.minItems ?? 0) && v.length <= (f.maxItems ?? 16) &&
      v.every((x) => validBySchema(x, f.items!, noNull));
  }
  if (f.type === "object" && f.properties) {
    return isObj(v) && (f.required ?? []).every((k) => Object.hasOwn(v, k)) &&
      Object.entries(v).every(([k, val]) => !FORBIDDEN.has(k) && Object.hasOwn(f.properties!, k) && validBySchema(val, f.properties![k]!, noNull));
  }
  return false;
}

// Only compact the model-facing copy. Keep types, enums, required keys, nested shapes,
// array/page limits and common text budgets. mainValidators retains every bound.
export function advertisedSchema(field: SchemaField, name?: string): SchemaField {
  const out = { ...field };
  if (out.type === "string") {
    if (name !== "execute_at") delete out.minLength;
    if (!["code", "content", "ref", "text"].includes(name ?? "")) delete out.maxLength;
  }
  if (name !== "repeat_every_seconds" && (out.minimum === 0 || out.minimum === 1)) delete out.minimum;
  if (out.required?.length === 0) delete out.required;
  if (out.maximum === Number.MAX_SAFE_INTEGER) delete out.maximum;
  if (out.items) out.items = advertisedSchema(out.items);
  if (out.properties) out.properties = Object.fromEntries(Object.entries(out.properties).map(([k, f]) => [k, advertisedSchema(f, k)]));
  return out;
}
