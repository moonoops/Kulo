import { isObj, FORBIDDEN } from "./external-agent-rpc.js";
import { MAX_ARGUMENT_ISSUES, schemaIssues, type ArgumentIssue, type SchemaField } from "./mcp-input-schema.js";
import type { InputCorrection } from "./main-brain-input-corrections.js";

/** Conditional constraints supplement (never replace) the wire schema. */
interface Action {
  required?: readonly string[];
  only?: readonly string[];
  usage?: string;
  signature?: string;
  fields?: Record<string, SchemaField>;
  units?: Record<string, string>;
  when?: { key: string; value: string; fields: Record<string, SchemaField> };
}
interface ToolContract {
  units?: Record<string, string>;
  usage?: string;
  actions?: Record<string, Action>;
  check?: (args: Record<string, unknown>) => string | undefined;
}
export type ToolContracts = Record<string, ToolContract>;
type Definition = { name: string; inputSchema: SchemaField; description?: string };

function ruleFor(contract: ToolContract, action: unknown): Action | undefined {
  const rules = contract.actions;
  return rules && typeof action === "string" && Object.hasOwn(rules, action) ? rules[action] : undefined;
}

function argumentIssues(contract: ToolContract, args: Record<string, unknown>, schema: SchemaField, budget: number) {
  const rule = ruleFor(contract, args.action);
  const variant = rule?.when && args[rule.when.key] === rule.when.value ? rule.when.fields : undefined;
  const shape = rule?.fields || variant ? { ...schema, properties: { ...schema.properties, ...rule?.fields, ...variant } } : schema;
  const issues = schemaIssues(args, shape, true, "arguments", budget, rule?.units ?? contract.units);
  for (const key of rule?.required ?? []) {
    if (issues.length >= budget) return issues;
    const value = args[key];
    if ((!Object.hasOwn(args, key) || (typeof value === "string" && !value.trim() && shape.properties?.[key]?.minLength !== 0))
      && !issues.some(i => i.path === "arguments." + key))
      issues.push({ path: "arguments." + key, kind: "missing", message: `Missing required field ${key}.` });
  }
  if (issues.length < budget && rule?.only && Object.keys(args).some(k => Object.hasOwn(schema.properties!, k)
    && k !== "action" && !rule.required?.includes(k) && !rule.only!.includes(k))) {
    issues.push({ path: "arguments", kind: "conditional", message: "Unsupported field for this action." });
  }
  // Cross-field parsers expect complete, well-typed data. Do not infer further errors from an invalid shape.
  if (!issues.length) {
    const message = contract.check?.(args);
    if (message) issues.push({ path: "arguments", kind: "conditional", message });
  }
  return issues;
}

export function actionIssue(contract: ToolContract, args: Record<string, unknown>, schema: SchemaField): string | undefined {
  return argumentIssues(contract, args, schema, 1)[0]?.message;
}

// Only trusted, catalogued names or positions may appear in a diagnostic or a prompt.
// Never echo a field supplied by the model, its values, or exceptions from parsers.
function actionSignatures(schema: SchemaField, contract: ToolContract) {
  const groups = new Map<string, string[]>();
  for (const action of schema.properties?.action?.enum ?? []) {
    const rule = ruleFor(contract, action), required = rule?.required ?? [];
    const fields = rule?.signature ?? [...new Set([...(schema.required ?? []), ...required])].filter(k => k !== "action").join(",");
    const values = groups.get(fields) ?? [];
    values.push(action);
    groups.set(fields, values);
  }
  return Array.from(groups, ([fields, names]) => `${names.join("|")}(${fields})`).join(" ");
}

function usage(tool: Definition, contract: ToolContract, action?: string): string {
  const schema = tool.inputSchema;
  const rule = ruleFor(contract, action);
  const required = new Set([...(schema.required ?? []), ...(rule?.required ?? [])]);
  const params = Object.entries(schema.properties ?? {}).filter(([k]) =>
    !rule?.only || required.has(k) || k === "action" || rule.only.includes(k));
  if (!params.length) return "Use {} with no fields.";
  const signature = params.map(([key, field]) => {
    const type = key === "action" && rule ? JSON.stringify(action)
      : field.enum ? field.enum.join("|")
      : field.type === "array" ? `${field.items?.type ?? "value"}[]` : field.type;
    return `${key}${required.has(key) ? "" : "?"}:${type}`;
  }).join(", ");
  const choices = !rule && contract.actions ? actionSignatures(schema, contract) : "";
  return [`Use ${tool.name}({${signature}}). ? means optional.`, choices, rule ? rule.usage : contract.usage].filter(Boolean).join(" ");
}

function recovery(name: string, action: string | undefined, issues: ArgumentIssue[], canDispatch: boolean) {
  const over = issues.some(i => i.kind === "too_long");
  if (name === "kulo_dispatch")
    return "No task was created. Use kulo_dispatch({}) for this request. Omit inline_wait_ms for the default. Create files in execution. Never paste, shorten or split a deliverable into task fields.";
  if (name === "kulo_present" && action === "inspect_asset")
    return "Keep the authorized asset_id. Omit limit for the default page. Use offset=nextOffset only if more text is needed.";
  if (name === "kulo_tool_output_read") return "Keep the receipt ID and page by start_line/end_line with a smaller max_bytes.";
  if (!over) return;
  if (name === "kulo_present" && (action === "generate_image" || action === "generate_video"))
    return "Keep operation_id. Only use a shorter prompt if it preserves the request. Otherwise explain the limit and stop.";
  if (name === "kulo_present" && ["diagram", "ui_show", "ui_update"].includes(action ?? "") && canDispatch)
    return "If a file meets the request, use kulo_dispatch({}) to create it in execution. Otherwise explain the limit. Never truncate the content.";
  if (name === "kulo_task_report") return "In summary keep results, checks and untested scope. For file-only results, authorized files and summary suffice. Use deliverable for separate requested text, usage, sources or evidence. Explain any limit. Never invent files or repeat the work.";
  return "Do not truncate or split the payload. If no authorized representation fits, explain the limit and stop.";
}

export function argumentCorrection(
  tool: Definition, args: Record<string, unknown>, contract: ToolContract, hint?: InputCorrection, canDispatch = false,
) {
  const { name, inputSchema } = tool;
  const issues = argumentIssues(contract, args, inputSchema, MAX_ARGUMENT_ISSUES);
  const action = typeof args.action === "string" && inputSchema.properties?.action?.enum?.includes(args.action) ? args.action : undefined;
  const method = recovery(name, action, issues, canDispatch);
  return {
    code: hint?.code ?? "invalid_input", action, issues,
    text: [
      `Invalid ${name} arguments. Nothing executed.`, hint?.text, ...issues.map(i => i.message),
      method, usage(tool, contract, action),
      "Preserve scope and limits. Only retry an authorized correction. Never guess or replay completed work.",
    ].filter(Boolean).join("\n"),
  };
}

// AGY may see only call_mcp_tool. Other clients also have tools/list and only need the
// short-field limits omitted from that compact schema, plus action-specific requirements.
function valueGuide(field: SchemaField): string {
  if (field.enum) return "=" + field.enum.join("|");
  if (field.type === "string") return field.minLength === 1 ? `≤${field.maxLength}` : `:${field.minLength ?? 0}..${field.maxLength}`;
  if (field.type === "boolean") return ":bool";
  if (field.type === "array" && field.items) return `[${field.minItems ?? 0}..${field.maxItems}]${valueGuide(field.items)}`;
  if (field.type === "object") return "{" + fieldGuide(field, false) + "}";
  const max = field.maximum === Number.MAX_SAFE_INTEGER ? "safe" : field.maximum;
  return `:${field.minimum ?? ""}..${max ?? ""}`;
}

function fieldGuide(schema: SchemaField, action: boolean, listed?: SchemaField): string {
  return Object.entries(schema.properties ?? {}).flatMap(([k, field]) => {
    if (k === "action" && action) return [];
    const wire = listed?.properties?.[k];
    if (wire) {
      // The array itself and enum values are already advertised. Keep only missing item constraints.
      if (field.items && wire.items) {
        if (field.items.properties) {
          const nested = fieldGuide(field.items, false, wire.items);
          return nested ? [k + "[]{" + nested + "}"] : [];
        }
        if (field.items.maxLength !== wire.items.maxLength) return [k + "[]" + valueGuide(field.items)];
      }
      if (field.maxLength === wire.maxLength) return [];
    }
    return [k + (!action && !schema.required?.includes(k) && !listed ? "?" : "") + valueGuide(field)];
  }).join(",");
}

function actionLimits(schema: SchemaField, contract: ToolContract) {
  const limits = Object.entries(contract.units ?? {}).map(([key, unit]) => key + " in " + unit);
  for (const action of schema.properties?.action?.enum ?? []) {
    const rule = ruleFor(contract, action);
    const format = (fields: Record<string, SchemaField>) => Object.entries(fields).map(([key, f]) => key + valueGuide(f)).join(",");
    if (rule?.fields) limits.push(action + "(" + format(rule.fields) + ")");
    if (rule?.when) limits.push(action + "[" + rule.when.key + "=" + rule.when.value + "](" + format(rule.when.fields) + ")");
    if (rule?.units) limits.push(action + "(" + Object.entries(rule.units).map(([key, unit]) => key + " in " + unit).join(",") + ")");
  }
  return limits.join(" ");
}

export function mcpCallGuide(
  server: string, tools: readonly Definition[], contracts: ToolContracts, listed?: ReadonlyMap<string, Definition>,
): string {
  if (!tools.length) return "";
  const rows = tools.map(tool => {
    const contract = contracts[tool.name]!, schema = tool.inputSchema;
    const signature = actionSignatures(schema, contract);
    const fields = fieldGuide(schema, !!signature, listed?.get(tool.name)?.inputSchema);
    const hint = tool.name === "kulo_skill" || tool.name === "kulo_tool_output_read" ? contract.usage
      : tool.name === "kulo_dispatch" ? [!listed && tool.description, "Default inline_wait_ms=0. Repeats need zoned ISO execute_at."].filter(Boolean).join(" ")
      : tool.name === "kulo_tasks" && !listed ? "diff/apply only for staged projects."
      : tool.name === "kulo_present" ? "Check published per file. For inspect_asset (asset_id, user_avatar, or agent_avatar) omit limit for a full page. Use offset=nextOffset as needed."
      : !listed && ["kulo_android", "kulo_connections", "kulo_connection_use", "kulo_task_report", "kulo_service", "kulo_work", "kulo_context", "kulo_artifact"].includes(tool.name)
        ? tool.description : "";
    const parts = [signature && "action: " + signature, fields, actionLimits(schema, contract), hint].filter(Boolean);
    if (listed && !parts.length) return "";
    return tool.name + " " + (parts.join(" ") || "{}");
  });
  return [
    `Kulo MCP (${server}): JSON. read(id) means {"action":"read","id":"…"}. () required fields, | choices, ? optional, [] item count, safe=9007199254740991.`,
    "Strings default to nonempty. Host lengths use UTF-16 units (emoji may use 2), JSON Schema counts code points. _ms=milliseconds.",
    "Correct rejected inputs only if nothing ran. Never replay completed work.",
    ...rows.filter(Boolean),
  ].join("\n");
}

// A malformed envelope, prototype keys and NULs are transport failures, not ordinary model mistakes.
export function ordinaryArguments(args: unknown): args is Record<string, unknown> {
  if (!isObj(args)) return false;
  const stack: unknown[] = [args];
  while (stack.length) {
    const node = stack.pop();
    if (typeof node === "string" && node.includes("\0")) return false;
    if (node && typeof node === "object") {
      for (const [key, value] of Object.entries(node)) {
        if (FORBIDDEN.has(key) || key.includes("\0")) return false;
        stack.push(value);
      }
    }
  }
  return true;
}
