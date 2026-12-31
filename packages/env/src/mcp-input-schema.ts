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

/** Trusted schema paths only. A field name supplied by a caller could itself be sensitive. */
export function schemaIssue(v: unknown, f: SchemaField, noNull: boolean, path = "arguments"): string | undefined {
  if (f.type === "string") {
    if (typeof v !== "string" || (noNull && v.includes("\0"))) return `${path} must be a string.`;
    if (v.length < (f.minLength ?? 0) || v.length > (f.maxLength ?? 65_536))
      return `${path} must contain ${f.minLength ?? 0}–${f.maxLength ?? 65_536} characters.`;
    if (f.enum && !f.enum.includes(v)) return `${path} must be one of ${f.enum.join(", ")}.`;
    return;
  }
  if (f.type === "integer" || f.type === "number") {
    const min = f.minimum ?? Number.MIN_SAFE_INTEGER, max = f.maximum ?? Number.MAX_SAFE_INTEGER;
    if (typeof v !== "number" || !(f.type === "integer" ? Number.isSafeInteger(v) : Number.isFinite(v)) || v < min || v > max)
      return `${path} must be ${f.type} in [${min}, ${max}].`;
    return;
  }
  if (f.type === "boolean") return typeof v === "boolean" ? undefined : `${path} must be boolean.`;
  if (f.type === "array" && f.items) {
    if (!Array.isArray(v) || v.length < (f.minItems ?? 0) || v.length > (f.maxItems ?? 16))
      return `${path} must be an array of ${f.minItems ?? 0}–${f.maxItems ?? 16} items.`;
    for (let i = 0; i < v.length; i++) {
      const issue = schemaIssue(v[i], f.items, noNull, `${path}[${i}]`);
      if (issue) return issue;
    }
    return;
  }
  if (f.type === "object" && f.properties && isObj(v)) {
    const missing = (f.required ?? []).filter(k => !Object.hasOwn(v, k));
    if (missing.length) return `${path} requires ${missing.join(", ")}.`;
    for (const [k, val] of Object.entries(v)) {
      if (FORBIDDEN.has(k) || !Object.hasOwn(f.properties, k))
        return `Unknown field in ${path}.${path === "arguments" ? "" : " Allowed fields: " + Object.keys(f.properties).join(", ")}`;
      const issue = schemaIssue(val, f.properties[k]!, noNull, `${path}.${k}`);
      if (issue) return issue;
    }
    return;
  }
  return `${path} must be an object.`;
}

export function validBySchema(v: unknown, f: SchemaField, noNull: boolean): boolean {
  return schemaIssue(v, f, noNull) === undefined;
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
