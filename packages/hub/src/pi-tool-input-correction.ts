import type { Context } from "@earendil-works/chord/context";
import type { HookApi, ToolExecutionResult, ToolHookCall } from "@earendil-works/pi-durable";
import { compile } from "@earendil-works/pi-schema";
import { formats } from "@earendil-works/pi-schema/formats";
import { isRecord } from "./core/validation.js";

// Pi rejects these before committing an execution intent. Never suggest replay
// for a tool error, a blocked call, a partial result, or a nested invocation.
export function isPiInputRejection(call: ToolHookCall, res: ToolExecutionResult) {
  const d = res.diagnostics?.[0];
  return !call.parent && res.isError === true && res.output?.length === 0 && res.diagnostics?.length === 1
    && d?.severity === "error" && d.code === "invalid_arguments"
    && res.details === undefined && res.control === undefined && res.usage === undefined && res.structuredOutput === undefined;
}

function usage(schema: unknown, args: unknown, depth = 0): string {
  if (!isRecord(schema)) return "value";
  if (Array.isArray(schema.enum)) return schema.enum.map(v => JSON.stringify(v)).join("|");
  if (schema.const !== undefined) return JSON.stringify(schema.const);
  if (depth < 3 && schema.type === "array") return `[${usage(schema.items, Array.isArray(args) ? args[0] : undefined, depth + 1)}]`;
  if (depth < 3 && isRecord(schema.properties)) {
    const required = new Set(Array.isArray(schema.required) ? schema.required : []);
    const values = isRecord(args) ? args : {};
    const fields = Object.keys(schema.properties);
    const rank = (key: string) => required.has(key) ? 0 : Object.hasOwn(values, key) ? 1 : 2;
    const props = schema.properties;
    const lines = fields.sort((a, b) => rank(a) - rank(b)).map(key =>
      `${key}${required.has(key) ? "" : "?"}: ${usage(props[key], values[key], depth + 1)}`);
    return `{${lines.join(", ")}}`;
  }
  const bounds = ["minLength", "maxLength", "minimum", "maximum"].filter(k => typeof schema[k] === "number");
  return [schema.type ?? "value", ...bounds.map(k => `${k}=${schema[k]}`)].join(" ");
}

// Pi's original validation message can contain every supplied value and
// untrusted property name. Reconstruct feedback from the current schema only.
export async function correctPiInput(call: ToolHookCall, res: ToolExecutionResult, api: HookApi, ctx: Context): Promise<ToolExecutionResult> {
  const diagnostic = (message: string) => ({ ...res, diagnostics: [{ ...res.diagnostics![0]!, message }] });
  const fallback = diagnostic("Invalid tool arguments. This call did not run. Check the tools currently offered.");
  try {
    const tool = (await api.agent(ctx)).tools.find(t => t.name === call.name);
    if (!tool) return fallback;
    const schema = tool.parameters;
    const args = isRecord(call.arguments) ? call.arguments : {};
    const hints: string[] = [];
    if (call.argumentsError) hints.push("Pass a complete JSON object.");
    else if (isRecord(schema) && isRecord(schema.properties)) {
      // Match Pi's coercion. Only use declared field names and validation
      // keywords, never echo raw messages, values or unknown keys.
      const result = compile(schema, { formats, coerce: true, unresolvedRefs: "reject" }).parse(structuredClone(args));
      if (!result.ok) {
        const missing = new Set<string>(), invalid = new Set<string>();
        for (const { path, keyword } of result.errors) {
          const key = path.split("/", 2)[1];
          if (key && Object.hasOwn(schema.properties, key)) {
            if (keyword === "required" && path === "/" + key) missing.add(key);
            else invalid.add(`${key} (${keyword})`);
          }
        }
        if (missing.size) hints.push(`Missing required: ${[...missing].join(", ")}.`);
        if (invalid.size) hints.push(`Check: ${[...invalid].slice(0, 8).join(", ")}.`);
        if (result.errors.some(e => e.keyword === "additionalProperties")) hints.push("Remove undeclared fields.");
      }
    }
    // Preview workers see a narrower report schema at generation time.
    const signature = tool.name === "kulo_report" ? "Use the offered state and summary. For blocked include question."
      : `Usage (? optional): ${usage(schema, args).slice(0, 1600)}`;
    return diagnostic([`Invalid arguments for ${tool.name}. This call did not run.`, ...hints, signature,
      "Correct only this call and retry if still authorized. Never invent IDs or repeat other actions."].join(" "));
  } catch (error) {
    if (ctx.abortSignal?.aborted) throw error;
    // Diagnostic enrichment must never expose the discarded argument dump or
    // make the tool-result hook fail if the registration can no longer resolve.
    return fallback;
  }
}
