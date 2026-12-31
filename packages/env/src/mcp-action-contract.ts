import { isObj, FORBIDDEN } from "./external-agent-rpc.js";
import { schemaIssue, type SchemaField } from "./mcp-input-schema.js";
import type { InputCorrection } from "./main-brain-input-corrections.js";

/** Conditional constraints supplement (never replace) the wire schema. */
interface Action {
  required?: readonly string[];
  only?: readonly string[];
  usage?: string;
  signature?: string;
}
interface ToolContract {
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

export function actionIssue(contract: ToolContract, args: Record<string, unknown>, schema: SchemaField): string | undefined {
  const rule = ruleFor(contract, args.action);
  for (const key of rule?.required ?? []) {
    const value = args[key];
    if (!Object.hasOwn(args, key) || (typeof value === "string" && !value.trim() && schema.properties?.[key]?.minLength !== 0))
      return `Missing required field ${key}.`;
  }
  if (rule?.only && Object.keys(args).some(k => k !== "action" && !rule.required?.includes(k) && !rule.only!.includes(k))) {
    return "Unsupported field for this action.";
  }
  return contract.check?.(args);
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

export function argumentCorrection(tool: Definition, args: Record<string, unknown>, contract: ToolContract, hint?: InputCorrection): InputCorrection {
  const { name, inputSchema } = tool;
  const issue = schemaIssue(args, inputSchema, true) ?? actionIssue(contract, args, inputSchema);
  const action = typeof args.action === "string" && inputSchema.properties?.action?.enum?.includes(args.action) ? args.action : undefined;
  const guidance = usage(tool, contract, action);
  const reason = hint?.text ?? issue ?? "Invalid parameter combination.";
  return {
    code: hint?.code ?? "invalid_input",
    text: [
      `Invalid ${name} arguments. Nothing executed. ${reason}`, guidance,
      "Correct only this call and retry if authorized. Keep the original scope and limits. If required information is unavailable, do not guess or repeat earlier work.",
    ].join("\n"),
  };
}

/** An AGY session may see just call_mcp_tool and tool names, without a file reader.
 * Build its compact reference from the same per-run, permission-filtered definitions. */
export function mcpCallGuide(server: string, tools: readonly Definition[], contracts: ToolContracts): string {
  if (!tools.length) return "";
  const rows = tools.map(tool => {
    const contract = contracts[tool.name]!;
    const schema = tool.inputSchema;
    const signature = actionSignatures(schema, contract);
    const fields = Object.keys(schema.properties ?? {}).filter(k => k !== "action" || !signature);
    const main = signature ? `action: ${signature}`
      : fields.map(k => k + (schema.required?.includes(k) ? "" : "?")).join(",");
    const extra = signature ? fields.filter(k => !Object.values(contract.actions ?? {}).some(v => v.required?.includes(k))) : [];
    const hint = tool.name === "kulo_skill" || tool.name === "kulo_tool_output_read" ? contract.usage
      : ["kulo_android", "kulo_connections", "kulo_connection_use", "kulo_task_report", "kulo_service"].includes(tool.name)
        ? tool.description : "";
    return `${tool.name} ${main || "{}"}${extra.length ? " options: " + extra.join(",") : ""}${hint ? " " + hint : ""}`;
  });
  return [
    `Kulo MCP (${server}): use JSON arguments. action: read(id) means {"action":"read","id":"…"}. | separates choices. ? means optional. These are minimum fields. Follow conditional requirements.`,
    "If Kulo reports invalid arguments and nothing executed, correct that call in this turn. Never replay completed work.",
    ...rows,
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
