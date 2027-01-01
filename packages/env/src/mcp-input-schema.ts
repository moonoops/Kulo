import { FORBIDDEN, isObj } from "./external-agent-rpc.js";

export interface SchemaField {
  type: string; description?: string; minLength?: number; maxLength?: number;
  minimum?: number; maximum?: number; minItems?: number; maxItems?: number; enum?: readonly string[];
  items?: SchemaField; uniqueItems?: boolean; properties?: Record<string, SchemaField>;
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

export interface ArgumentIssue {
  path: string;
  kind: "missing" | "unknown" | "type" | "enum" | "too_long" | "too_short" | "range" | "conditional";
  message: string;
  actual?: number;
  minimum?: number;
  maximum?: number;
  unit?: string;
}

const numericUnits: Record<string, string> = {
  inline_wait_ms: "ms", timeout_ms: "ms", next_at: "ms", expected_at: "ms",
  max_bytes: "bytes", repeat_every_seconds: "s", every_seconds: "s", duration_seconds: "s", timeout_seconds: "s",
  max_chars: "UTF-16 units", hours: "hours", expires_in_hours: "hours", days: "days", limit: "items", count: "items",
};

export const MAX_ARGUMENT_ISSUES = 12;

// Report only schema names, known positions and sizes. Never reflect unknown keys, IDs, content or parser errors.
// Use the same traversal with a single-issue budget for the hot validation and permission paths.
export function schemaIssues(
  value: unknown, schema: SchemaField, noNull: boolean, root = "arguments",
  budget = MAX_ARGUMENT_ISSUES, units: Readonly<Record<string, string>> = {},
): ArgumentIssue[] {
  const issues: ArgumentIssue[] = [];
  function visit(v: unknown, f: SchemaField, path: string, key = "") {
    if (issues.length >= budget) return;
    const fail = (kind: ArgumentIssue["kind"], message: string) => { issues.push({ path, kind, message }); };
    const bounds = (min: number, max: number, unit: string, actual?: number) => {
      const kind = f.type === "string" || f.type === "array" ? (actual! > max ? "too_long" : "too_short") : "range";
      const message = `${path} must be in [${min}, ${max}] ${unit}.${actual === undefined ? "" : ` Actual: ${actual} ${unit}.`}`;
      issues.push({ path, kind, message, minimum: min, maximum: max, unit, ...(actual !== undefined && { actual }) });
    };
    if (f.type === "string") {
      if (typeof v !== "string" || (noNull && v.includes("\0"))) return fail("type", `${path} must be a string.`);
      if (f.enum && !f.enum.includes(v)) return fail("enum", `${path} must be one of ${f.enum.join(", ")}.`);
      const min = f.minLength ?? 0, max = f.maxLength ?? 65_536;
      const unit = units[key] ?? "UTF-16 units";
      const length = unit === "UTF-8 bytes" ? Buffer.byteLength(v) : v.length;
      if (length < min || length > max) bounds(min, max, unit, length);
      return;
    }
    if (f.type === "integer" || f.type === "number") {
      const min = f.minimum ?? Number.MIN_SAFE_INTEGER, max = f.maximum ?? Number.MAX_SAFE_INTEGER;
      if (typeof v !== "number" || !(f.type === "integer" ? Number.isSafeInteger(v) : Number.isFinite(v)))
        return fail("type", `${path} must be ${f.type} in [${min}, ${max}].`);
      const unit = units[key] ?? numericUnits[key];
      if (v < min || v > max) bounds(min, max, unit ?? f.type, unit ? v : undefined);
      return;
    }
    if (f.type === "boolean") {
      if (typeof v !== "boolean") fail("type", `${path} must be boolean.`);
      return;
    }
    if (f.type === "array" && f.items) {
      if (!Array.isArray(v)) return fail("type", `${path} must be an array.`);
      const min = f.minItems ?? 0, max = f.maxItems ?? 16;
      if (v.length < min || v.length > max) bounds(min, max, "items", v.length);
      for (let i = 0; i < Math.min(v.length, max) && issues.length < budget; i++)
        visit(v[i], f.items, `${path}[${i}]`);
      if (f.uniqueItems && issues.length < budget && v.length <= max && new Set(v).size !== v.length)
        fail("conditional", `${path} must contain distinct values.`);
      return;
    }
    if (f.type !== "object" || !f.properties || !isObj(v)) return fail("type", `${path} must be an object.`);
    // Visit declared fields first so a large set of unknown names cannot hide actionable errors.
    for (const [k, field] of Object.entries(f.properties)) {
      if (issues.length >= budget) return;
      if (Object.hasOwn(v, k)) visit(v[k], field, `${path}.${k}`, k);
      else if (f.required?.includes(k)) issues.push({ path: `${path}.${k}`, kind: "missing", message: `${path} requires ${k}.` });
    }
    if (issues.length < budget && Object.keys(v).some(k => FORBIDDEN.has(k) || !Object.hasOwn(f.properties!, k)))
      fail("unknown", `Unknown field in ${path}.${path === root ? "" : " Allowed fields: " + Object.keys(f.properties).join(", ")}`);
  }
  visit(value, schema, root);
  return issues;
}

export function schemaIssue(v: unknown, f: SchemaField, noNull: boolean, path = "arguments"): string | undefined {
  return schemaIssues(v, f, noNull, path, 1)[0]?.message;
}

export function validBySchema(v: unknown, f: SchemaField, noNull: boolean): boolean {
  return schemaIssue(v, f, noNull) === undefined;
}

// The MCP instructions and AGY guide carry the remaining short-string and numeric/array bounds from the same scoped schema.
export function advertisedSchema(field: SchemaField, name?: string): SchemaField {
  const out = { ...field };
  if (out.type === "string") {
    if (name !== "execute_at" && name !== "goal" && out.minLength !== 0) delete out.minLength;
    if ((out.maxLength ?? 0) < 1000 && !["ref", "text"].includes(name ?? "")) delete out.maxLength;
  }
  if (out.type === "array") {
    delete out.minItems;
    if (name !== "context_entry_ids" && name !== "actions") delete out.maxItems;
  }
  if (out.type === "integer" || out.type === "number") {
    if (name !== "repeat_every_seconds" && name !== "inline_wait_ms" && name !== "limit" && name !== "context_entry_ids[]") delete out.minimum;
    if (name !== "limit" && name !== "inline_wait_ms") delete out.maximum;
  }
  if (out.required?.length === 0) delete out.required;
  if (out.maximum === Number.MAX_SAFE_INTEGER) delete out.maximum;
  if (out.items) out.items = advertisedSchema(out.items, name === "context_entry_ids" ? "context_entry_ids[]" : undefined);
  if (out.properties) out.properties = Object.fromEntries(Object.entries(out.properties).map(([k, f]) => [k, advertisedSchema(f, k)]));
  return out;
}
