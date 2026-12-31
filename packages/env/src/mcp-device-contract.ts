import {
  ANDROID_MCP_SHORTCUTS, ANDROID_TOOL_CATALOG, APPLE_HEALTH_BODY_METRICS_V2, APPLE_HEALTH_DAILY_METRIC_KEYS_V2,
  APPLE_HEALTH_TIMESERIES_METRICS, BROWSER_BATCH_MAX_STEPS, BROWSER_BATCH_MAX_TEXT_BYTES,
  BROWSER_BATCH_MAX_WAIT_MS, isAndroidAction, isAndroidArgs, isComputerUseRequest, mergeAndroidToolArgs,
  type AndroidAction, type AndroidJsonSchema,
} from "@kulo/protocol";
import { CTRL_RE, FORBIDDEN, isObj } from "./external-agent-rpc.js";
import { ordinaryArguments, type ToolContracts } from "./mcp-action-contract.js";
import { tryJson } from "./platform-fs.js";

type Args = Record<string, unknown>;
const nonblank = (v: unknown): v is string => typeof v === "string" && !!v.trim();
const only = (args: Args, keys: string[]) => Object.keys(args).every(key => keys.includes(key));

// Embedded JSON is still model input. Never reflect its contents in a correction.
function objectArgument(value: unknown): Args | undefined {
  if (value === undefined) return {};
  const parsed = typeof value === "string" ? tryJson(value) : undefined;
  return ordinaryArguments(parsed) ? parsed : undefined;
}

const profile = ["profile_ref"];
const snap = [...profile, "snapshot", "snapshot_mode"];
const browserInput = { required: ["ref", "text"], only: snap, usage: "Supply a snapshot ref like @e1 and text." };
const browserActions = {
  status: { only: profile, usage: "Check browser status." },
  open: { required: ["url"], only: snap, usage: "Use a complete HTTP(S) URL without embedded credentials." },
  snapshot: { only: [...profile, "snapshot_mode"], usage: "Optional snapshot_mode=interactive|compact. In a batch use mode." },
  "get-url": { only: profile, usage: "Read the current URL." },
  "get-text": { only: profile, usage: "Read page text." },
  click: { required: ["ref"], only: snap, usage: "Use a ref like @e1 from the current snapshot." },
  fill: browserInput, type: browserInput, "set-value": browserInput,
  read_all: {
    required: ["rowRole", "fields"], only: [...profile, "rootRef", "limit", "cursor"],
    usage: 'Use rowRole=row|listitem|article and fields=[{"key":"title","value":"text"}] with unique keys. Optional rootRef, limit and returned cursor.',
  },
  scroll: { required: ["direction"], only: [...snap, "amount"], usage: "direction=up|down|left|right, optional amount." },
  wait: { signature: "ref|text", only: [...profile, "ref", "text", "timeout_ms"], usage: "Use exactly one ref (@e1) or text (1–500 chars), optional timeout_ms." },
  back: { only: snap, usage: "History back. Optional snapshot and snapshot_mode." },
  forward: { only: snap, usage: "History forward. Optional snapshot and snapshot_mode." },
  batch: {
    required: ["steps"], only: snap,
    usage: `Use 1–${BROWSER_BATCH_MAX_STEPS} steps. Total waits ≤${BROWSER_BATCH_MAX_WAIT_MS} ms, text ≤${BROWSER_BATCH_MAX_TEXT_BYTES} UTF-8 bytes.`,
  },
  close: { only: profile, usage: "Close the browser session." },
  handoff: { required: ["reason"], only: ["url", "profile_ref"], usage: "Give a reason for user takeover." },
};
const desktopInput = { required: ["app", "ref", "text"], only: [], usage: "Use a current desktop ref (@s1:e1) and text up to 10,000 UTF-8 bytes." };
const desktopActions = {
  status: { only: [], usage: "No extra fields." }, close: { only: [], usage: "Close the session without app or ref." },
  snapshot: { required: ["app"], only: [], usage: "Supply the application name." },
  click: { required: ["app", "ref"], only: [], usage: "Use a ref like @s1:e1 from the latest desktop snapshot." },
  type: desktopInput, "set-value": desktopInput,
  scroll: { required: ["app", "ref", "direction"], only: ["amount"], usage: "Use a current ref (@s1:e1) and direction=up|down|left|right." },
  wait: { required: ["app", "text"], only: ["timeout_ms"], usage: "Use text (1–500 chars), optional timeout_ms." },
  handoff: { required: ["reason"], only: ["app"], usage: "Give a reason for user takeover." },
};

// Request shapes are defined by protocol/computer. Project the MCP field names
// before checking them. Never create a real session or send the preview.
function checkComputer(tool: "browser" | "desktop", args: Args) {
  if (args.action === "handoff") return;
  const { profile_ref, timeout_ms, snapshot, snapshot_mode, steps, ...rest } = args;
  if (profile_ref !== undefined && !nonblank(profile_ref)) return "Supply an exact profile_ref or omit it.";
  if (typeof args.url === "string" && CTRL_RE.test(args.url)) return browserActions.open.usage;
  if (args.action === "wait" && args.text !== undefined && !nonblank(args.text)) return "Use nonblank text for wait.";
  const req: Args = { tool, ...rest };
  if (args.action !== "status") req.sessionId = "preview";
  if (timeout_ms !== undefined) req.timeoutMs = timeout_ms;
  if (snapshot !== undefined) req.returnSnapshot = snapshot;
  if (snapshot_mode !== undefined) req[args.action === "snapshot" ? "mode" : "snapshotMode"] = snapshot_mode;
  if (Array.isArray(steps)) {
    if (steps.some(step => step.action === "wait" && step.text !== undefined && !nonblank(step.text))) return "Use nonblank text for wait.";
    req.steps = steps.map(({ timeout_ms, ...step }) => timeout_ms === undefined ? step : { ...step, timeoutMs: timeout_ms });
  }
  if (tool === "desktop" && typeof args.text === "string" && Buffer.byteLength(args.text) > 10_000) {
    return "Desktop text exceeds 10,000 UTF-8 bytes.";
  }
  if (isComputerUseRequest(req)) return;
  if (args.action === "batch" && Array.isArray(req.steps)) {
    for (const [i, step] of req.steps.entries()) {
      if (isComputerUseRequest({ ...req, steps: [step] })) continue;
      const action = step.action as keyof typeof browserActions;
      if (Object.hasOwn(browserActions, action)) return `Invalid steps[${i}]. ${browserActions[action].usage}`;
    }
    return browserActions.batch.usage;
  }
  return "Check the target format and omit fields for other actions.";
}

const androidTips: Partial<Record<AndroidAction, string>> = {
  screen: "For waits use args_json with waitText or waitPackage. stage_for_user stages a screenshot for later delivery.",
  tap: "Use ref=screen:id from the latest screen or screen with x,y.",
  type: "Use ref=screen:id and text.",
  scroll: "Use ref=screen and direction, or screen with pointers.",
  key: 'Example format {"action":"key","args_json":"{\\"key\\":\\"back\\"}"}.',
  open: "Choose listApps=true, an app, packageName, a URL or a system intent kind.",
  files: "For list use grantId or fileId, for read use fileId, for export use grantId, name and text.",
};

function androidUsage(action: AndroidAction, schema: AndroidJsonSchema): string {
  const fields = Object.entries(schema.properties ?? {}).map(([key, field]) => {
    const kind = field.enum?.join("|") ?? (field.maxLength ? `string(≤${field.maxLength})`
      : field.minimum !== undefined && field.maximum !== undefined ? `${field.type}(${field.minimum}–${field.maximum})` : field.type);
    return `${key}${schema.required?.includes(key) ? "" : "?"}:${kind}`;
  });
  if (!fields.length) return "Optional device_id only.";
  return [androidTips[action], `args_json encodes an object with ${fields.join(", ")}.`].filter(Boolean).join(" ");
}

// Only advertise shortcuts for fields understood by this device operation.
const androidActions = {
  list_devices: { only: [], usage: "List available devices with no additional fields." },
  ...Object.fromEntries(ANDROID_TOOL_CATALOG.map(({ action, parameters }) => {
    const only = new Set(["device_id", "args_json"]);
    for (const key of Object.keys(parameters.properties ?? {})) {
      const shortcut = ANDROID_MCP_SHORTCUTS.get(key);
      if (shortcut) only.add(shortcut);
    }
    if (action === "screen") only.add("stage_for_user");
    const required = parameters.required?.some(key => !ANDROID_MCP_SHORTCUTS.has(key)) ? ["args_json"] : [];
    return [action, { only: [...only], required, usage: androidUsage(action, parameters) }];
  })),
};

function checkAndroid(args: Args) {
  const act = args.action;
  if (!isAndroidAction(act)) return;
  if (args.device_id !== undefined && !nonblank(args.device_id)) return "Use a device_id from list_devices.";
  if (args.ref !== undefined && !nonblank(args.ref)) return "Use a current screen ID or screen:id.";
  const detail = objectArgument(args.args_json);
  if (!detail) return "args_json must encode a JSON object.";
  const input = mergeAndroidToolArgs(act, args, detail);
  if (!input) return "Conflicting shortcuts and args_json. Use one source per field. stage_for_user=true requires a screen image.";
  if (!isAndroidArgs(act, input)) return "Check the fields inside args_json and the top-level shortcuts for this Android action.";
  if (act === "tap" && input.id !== undefined && (input.x !== undefined || input.y !== undefined)) {
    return "Use either the element ID or the coordinate pair on the latest screen.";
  }
  if (act === "scroll" && input.direction !== undefined && input.pointers !== undefined) return "Choose direction or pointers.";
  if (act === "open") {
    if (input.listApps === true && !only(input, ["listApps", "query", "limit"])) return "Use only query and limit with listApps=true.";
    if (input.listApps !== true && ![input.kind, input.app, input.packageName, input.url].some(nonblank)) return "Missing open target. See the allowed choices below.";
  }
  if (act === "files") {
    if (input.operation === "read" && !nonblank(input.fileId)) return "read requires fileId.";
    if (input.operation === "list" && !nonblank(input.grantId) && !nonblank(input.fileId)) return "list requires grantId or fileId.";
    if (input.operation === "export" && (!nonblank(input.grantId) || !nonblank(input.name) || typeof input.text !== "string")) {
      return "export requires grantId, name and text.";
    }
  }
}

const connectionUsage = (field: "sub_action" | "action") =>
  `ssh(command,timeout_ms?) or http(path,method?,body?,content_type?). For app/mcp use ${field} and params_json (JSON object string). MCP uses list_tools or call_tool.`;
const mainConnectionActions = {
  list: { only: [], usage: "List connections with no extra fields." },
  use: { required: ["connection_id", "operation"], only: ["command", "timeout_ms", "path", "method", "body", "content_type", "sub_action", "params_json"],
    usage: connectionUsage("sub_action") },
  grant: { required: ["ticket_id", "connection_ids"], only: [], usage: "Supply the ticket and a nonempty list of authorized connection IDs." },
  decide: { required: ["request_id", "decision"], only: [], usage: "Use the existing request_id and decision=approve|reject." },
  describe: { required: ["connection_id", "expected_revision"], only: ["name", "type_label", "category", "instructions"],
    usage: "Updates metadata. Supply the current revision." },
};

function checkConnection(args: Args, field: "sub_action" | "action") {
  const base = field === "action" ? ["connection_id", "operation"] : ["action", "connection_id", "operation"];
  if (!nonblank(args.connection_id)) return "Use a connection_id from the authorized list.";
  if (field === "action" && (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/.test(args.connection_id) || FORBIDDEN.has(args.connection_id))) {
    return "Use the exact Worker connection ID (up to 120 chars).";
  }
  if (args.operation === "ssh") {
    if (!nonblank(args.command) || !only(args, [...base, "command", "timeout_ms"])) {
      return "SSH requires command and accepts only optional timeout_ms.";
    }
    return;
  }
  if (args.operation === "http") {
    if (!only(args, [...base, "path", "method", "body", "content_type"])) {
      return "HTTP uses path, method, body and content_type.";
    }
    if (!nonblank(args.path) || !/^\/(?!\/)/.test(args.path) || /[\x00-\x20\x7f\\]/.test(args.path)) return "Use an origin-relative path such as /items.";
    if (args.body !== undefined && (args.method === undefined || args.method === "GET" || args.method === "HEAD")) {
      return "GET (default) and HEAD cannot carry a body. Do not change the requested method.";
    }
    if (args.content_type !== undefined && (!nonblank(args.content_type) || !/^[^\s/]+\/[^\s/;]+(?: *;[^\x00-\x1f\x7f]+)?$/.test(args.content_type))) {
      return "Use a valid content_type such as application/json.";
    }
    return;
  }
  if (!only(args, [...base, field, "params_json"])) return `For app/mcp use only ${field} and params_json with the connection and operation.`;
  const op = args[field];
  const params = objectArgument(args.params_json);
  if (!params) return "params_json must encode a JSON object.";
  if (field === "sub_action" && typeof args.params_json === "string" && Buffer.byteLength(args.params_json) > 65_536) {
    return "params_json exceeds 65,536 UTF-8 bytes.";
  }
  if (args.operation === "app") {
    if (!nonblank(op) || !/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*$/.test(op)) return `Use the advertised app ${field}, e.g. notes.list.`;
    return;
  }
  if (op === "list_tools") {
    if (!only(params, ["query", "refresh", "limit"]) ||
        params.query !== undefined && (typeof params.query !== "string" || params.query.length > 256) ||
        params.refresh !== undefined && typeof params.refresh !== "boolean" ||
        params.limit !== undefined && (!Number.isSafeInteger(params.limit) || Number(params.limit) < 1 || Number(params.limit) > 30)) {
      return "list_tools accepts only optional query (up to 256 chars), refresh (boolean), limit (integer 1–30) in params_json.";
    }
  } else if (op === "call_tool") {
    if (!only(params, ["tool", "arguments"]) || !nonblank(params.tool) || !/^[A-Za-z0-9_][A-Za-z0-9._:/-]{0,127}$/.test(params.tool) ||
        params.arguments !== undefined && !isObj(params.arguments)) {
      return 'call_tool requires params_json encoding {"tool":"<listed name>","arguments":{}}. Use list_tools to inspect available definitions.';
    }
  } else return `For MCP use ${field}=list_tools or call_tool.`;
}

const lifeActions = {
  health_status: { only: [], usage: "No extra fields." },
  health_summary: { only: ["date", "days", "activity_type", "limit"], usage: "Optional end date (YYYY-MM-DD) and days (1–90)." },
  health_trends: { only: ["date", "days", "metric"], usage: "Use date and days, optional daily metric." },
  health_sleep: { only: ["date", "days"], usage: "Optional end date (YYYY-MM-DD) and days (1–90)." },
  health_sleep_stages: { only: ["date", "days", "limit"], usage: "Optional date, days and segment limit." },
  health_workouts: { only: ["date", "days", "activity_type", "limit"], usage: "Optional date, days, activity_type and limit." },
  health_workout_detail: { required: ["workout_id"], only: [], usage: "Use the exact workout_id from the workout list." },
  health_timeseries: { only: ["date", "days", "metric"], usage: "Use date and days, optional time series metric." },
  health_profile_get: { only: [], usage: "No extra fields." },
  health_baselines: { only: ["date"], usage: "Optional date (YYYY-MM-DD)." },
  health_digest: { only: ["date"], usage: "Optional date (YYYY-MM-DD)." },
  health_training_logs: { only: ["days"], usage: "Optional days (1–365)." },
};
const trendMetrics = new Set<string>([...APPLE_HEALTH_DAILY_METRIC_KEYS_V2, ...APPLE_HEALTH_BODY_METRICS_V2, "sleep_hours"]);

export const deviceContracts: ToolContracts = {
  kulo_browser: { actions: browserActions, check: args => checkComputer("browser", args) },
  kulo_desktop: { actions: desktopActions, check: args => checkComputer("desktop", args) },
  kulo_android: { actions: androidActions, check: checkAndroid },
  kulo_connections: {
    actions: mainConnectionActions,
    check: args => {
      if (args.action === undefined && Object.keys(args).length) return "Omit all fields to list connections, or choose an explicit action.";
      if (args.action === "use") return checkConnection(args, "sub_action");
      if (args.action === "grant" && (!Array.isArray(args.connection_ids) || !args.connection_ids.length || !args.connection_ids.every(nonblank))) {
        return "Supply 1–32 connection IDs from the authorized list.";
      }
    },
  },
  kulo_connection_use: { usage: connectionUsage("action"), check: args => checkConnection(args, "action") },
  kulo_life: {
    actions: lifeActions,
    check: args => {
      if (typeof args.date === "string") {
        const date = new Date(`${args.date}T00:00:00Z`);
        if (!Number.isFinite(date.valueOf()) || date.toISOString().slice(0, 10) !== args.date) return "Use a valid calendar date (YYYY-MM-DD).";
      }
      if ((args.action === "health_summary" || args.action === "health_sleep") && Number(args.days) > 90) return "Use 1–90 days per window.";
      if (typeof args.metric === "string") {
        if (args.action === "health_timeseries" && !APPLE_HEALTH_TIMESERIES_METRICS.some(metric => metric === args.metric)) {
          return `Use one of ${APPLE_HEALTH_TIMESERIES_METRICS.join(", ")}.`;
        }
        if (args.action === "health_trends" && !trendMetrics.has(args.metric)) return "Use a daily metric like steps, a body metric, or sleep_hours.";
      }
    },
  },
};
