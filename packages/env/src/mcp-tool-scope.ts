import {
  ANDROID_TOOL_CATALOG, androidOperationPolicy, isAndroidAction, isAndroidArgs, isBrowserBatchReadAction,
  isReadOnlyComputerAction, memberChatActionAllowed, mergeAndroidToolArgs,
} from "@kulo/protocol";
import { isObj } from "./external-agent-rpc.js";
import { tryJson } from "./platform-fs.js";
import { E, type SchemaField } from "./mcp-input-schema.js";
import type { ToolContracts } from "./mcp-action-contract.js";

type Definition = {
  name: string; inputSchema: SchemaField; description: string;
  annotations: { readonly readOnlyHint?: boolean; readonly openWorldHint: false };
};
type Scope = "member" | "worker" | "readOnly";
const reads: Record<string, string> = {
  kulo_memory: "history_recent(limit?), history_search(query), history_read(ref).",
  kulo_desktop: "Desktop status, snapshot(app), close.",
  kulo_browser: "Observe the browser. Batch steps: snapshot, read_all, get-url or get-text.",
  kulo_android: "Read-only. open only lists apps via args_json. virtual_screen status only. files grants/list/read only.",
  kulo_living_summary: "Read this task's summary.",
};

function allowed(scope: Scope, name: string, action: string) {
  if (scope === "worker") return true;
  if (scope === "member" || name === "kulo_skill") return memberChatActionAllowed(name, action);
  if (name === "kulo_browser") return action === "batch" || action === "tabs" || isReadOnlyComputerAction("browser", action);
  if (name === "kulo_desktop") return isReadOnlyComputerAction("desktop", action);
  if (name === "kulo_living_summary") return action === "read";
  if (name === "kulo_android") {
    const spec = ANDROID_TOOL_CATALOG.find(item => item.action === action);
    return action === "list_devices" || action === "open" || !!spec && (!spec.mutating || !!spec.readOnlyOperations?.length);
  }
  return true;
}

// Refinements are applied to a copy. Never mutate the declarations of other sessions.
export function scopeTool<T extends Definition>(tool: T, scope: Scope, contracts: ToolContracts): T {
  const { name, inputSchema } = tool;
  const fields: Record<string, SchemaField> = { ...inputSchema.properties };
  if (scope === "readOnly" && name === "kulo_connection_use") {
    for (const key of ["command", "timeout_ms", "body"]) delete fields[key];
    fields.operation = E(["http", "app", "mcp"]);
    fields.method = E(["GET", "HEAD"]);
    return { ...tool, description: "HTTP path (GET/HEAD), or authorized app/mcp action with params_json.", inputSchema: { ...inputSchema, properties: fields } };
  }
  if (!fields.action?.enum) return tool;
  const values = fields.action.enum.filter(a => allowed(scope, name, a));
  const restricted = values.length !== fields.action.enum.length;
  if (!restricted && name !== "kulo_skill") return tool;
  fields.action = E(values);
  const rules = contracts[name]?.actions;
  if (rules && values.every(a => rules[a]?.only)) {
    const keys = new Set(["action", ...values.flatMap(a => [...(rules[a]!.required ?? []), ...(rules[a]!.only ?? [])])]);
    for (const key of Object.keys(fields)) if (!keys.has(key)) delete fields[key];
  }
  if (scope === "readOnly" && name === "kulo_browser") {
    if (fields.tab_op) fields.tab_op = E(["list"]);
    delete fields.tab_index;
    const steps = fields.steps!, item = steps.items!, properties = item.properties!;
    const action = E(properties.action!.enum!.filter(isBrowserBatchReadAction));
    const keys = new Set(["action", "mode", ...rules?.read_all?.required ?? [], ...rules?.read_all?.only ?? []]);
    const permitted = Object.fromEntries(Object.entries(properties).filter(([key]) => keys.has(key)));
    fields.steps = { ...steps, items: { ...item, properties: { ...permitted, action } } };
  }
  const annotations = (name === "kulo_skill" || name === "kulo_living_summary") && restricted
    ? { ...tool.annotations, readOnlyHint: true } : tool.annotations;
  return { ...tool, description: reads[name] ?? tool.description, annotations, inputSchema: { ...inputSchema, properties: fields } };
}

/** Keep mixed-operation error hints and tool lists in the same scope. */
export function readOnlyWorkerContracts(base: ToolContracts): ToolContracts {
  const android = base.kulo_android!, actions = android.actions!;
  const browser = base.kulo_browser!, bActions = browser.actions!;
  return {
    ...base,
    kulo_browser: { ...browser, actions: {
      ...bActions,
      tabs: { required: ["tab_op"], only: ["device", "session", "mode"], usage: "tab_op=list only in read-only mode." },
    } },
    kulo_connection_use: { ...base.kulo_connection_use!, usage: "Use HTTP path and GET or HEAD, or an authorized app/mcp action with params_json." },
    kulo_android: { ...android, actions: {
      ...actions,
      open: { required: ["args_json"], only: ["device_id", "query"], usage: 'args_json must encode {"listApps":true} with optional query and limit.' },
      files: { ...actions.files, only: ["device_id", "args_json"], usage: "args_json operation: grants, list (grantId or fileId), read (fileId)." },
      virtual_screen: { ...actions.virtual_screen, usage: 'args_json must encode {"operation":"status"}.' },
    } },
  };
}

/** Mixed Android actions have a nested permission selector. Preserve Hub authorization even after narrowing the list. */
export function androidWrite(args: Record<string, unknown>): boolean {
  if (!isAndroidAction(args.action)) return false;
  const data = typeof args.args_json === "string" ? tryJson(args.args_json) : {};
  if (!isObj(data)) return false;
  const input = mergeAndroidToolArgs(args.action, args, data);
  if (args.action === "open" && input && !["app", "packageName", "url", "kind"].some(key => input[key] !== undefined)) return false;
  return !!input && isAndroidArgs(args.action, input) && androidOperationPolicy(args.action, input).mutating;
}
