import {
  BROWSER_BATCH_MAX_STEPS, BROWSER_BATCH_MAX_TEXT_BYTES, BROWSER_BATCH_MAX_WAIT_MS,
  BROWSER_MOUSE_BUTTONS, BROWSER_SNAPSHOT_MODES, BROWSER_SURFACE_MODES, BROWSER_TAB_OPS,
  COMPUTER_SCROLL_DIRECTIONS, isComputerUseRequest,
  type BrowserProfileMode, type ComputerUseRequest, type ComputerUseTool,
} from "./computer.js";
import type { ExecutionTrustMode } from "./tickets.js";
import { isRecord } from "./zod-common.js";

// --- Shared Single Source of Truth for kulo_browser & kulo_desktop Tool Schemas ---

export const KULO_BROWSER_ACTIONS = [
  "status", "devices", "open", "snapshot", "get-url", "get-text",
  "click", "fill", "type", "set-value", "press", "select", "hover", "upload",
  "read_all", "scroll", "wait", "back", "forward",
  "tabs", "screenshot", "click_xy", "batch", "close", "request_user",
] as const;
export type KuloBrowserAction = typeof KULO_BROWSER_ACTIONS[number];

export const KULO_BROWSER_BATCH_ACTIONS = [
  "click", "fill", "type", "set-value", "press", "select", "hover",
  "read_all", "scroll", "wait", "back", "forward", "get-url", "get-text", "snapshot",
] as const;
export type KuloBrowserBatchAction = typeof KULO_BROWSER_BATCH_ACTIONS[number];

export const KULO_DESKTOP_ACTIONS = [
  "status", "devices", "snapshot", "click", "type", "set-value", "scroll", "wait", "close", "request_user",
] as const;
export type KuloDesktopAction = typeof KULO_DESKTOP_ACTIONS[number];

export const BROWSER_READ_ALL_ROW_ROLES = ["row", "listitem", "article"] as const;
export const BROWSER_READ_ALL_FIELD_VALUES = ["text", "href", "label"] as const;

export interface ComputerToolJsonSchema {
  type: string; description?: string; minLength?: number; maxLength?: number;
  minimum?: number; maximum?: number; minItems?: number; maxItems?: number;
  enum?: readonly string[]; items?: ComputerToolJsonSchema;
  properties?: Record<string, ComputerToolJsonSchema>;
  required?: readonly string[]; additionalProperties?: boolean;
}
export interface ComputerToolActionSpec {
  required?: readonly string[]; only?: readonly string[]; signature?: string;
  units?: Readonly<Record<string, string>>; usage: string;
}

const S = (maxLength: number, minLength = 1): ComputerToolJsonSchema => ({ type: "string", minLength, maxLength });
const I = (minimum: number, maximum: number): ComputerToolJsonSchema => ({ type: "integer", minimum, maximum });
const N = (minimum: number, maximum: number): ComputerToolJsonSchema => ({ type: "number", minimum, maximum });
const B = (): ComputerToolJsonSchema => ({ type: "boolean" });
const E = (values: readonly string[]): ComputerToolJsonSchema => ({ type: "string", enum: values });
const O = (properties: Record<string, ComputerToolJsonSchema>, required: readonly string[] = []): ComputerToolJsonSchema =>
  ({ type: "object", properties, required, additionalProperties: false });
const A = (items: ComputerToolJsonSchema, maxItems = 16, minItems = 0): ComputerToolJsonSchema =>
  ({ type: "array", ...(minItems > 0 ? { minItems } : {}), maxItems, items });

const READ_ALL_FIELDS_SCHEMA: Record<string, ComputerToolJsonSchema> = {
  rootRef: S(64), rowRole: E(BROWSER_READ_ALL_ROW_ROLES), limit: I(1, 300), cursor: S(32),
  fields: A(O({ key: S(64), role: S(48), value: E(BROWSER_READ_ALL_FIELD_VALUES) }, ["key", "value"]), 16, 1),
};

export const KULO_BROWSER_BATCH_STEP_SCHEMA: ComputerToolJsonSchema = O({
  ...READ_ALL_FIELDS_SCHEMA,
  action: E(KULO_BROWSER_BATCH_ACTIONS), ref: S(64), text: S(BROWSER_BATCH_MAX_TEXT_BYTES, 0),
  key: S(64), values: A(S(1024, 0), 32, 1), direction: E(COMPUTER_SCROLL_DIRECTIONS),
  amount: I(1, 4000), timeout_ms: I(100, BROWSER_BATCH_MAX_WAIT_MS), mode: E(BROWSER_SNAPSHOT_MODES),
}, ["action"]);

export const KULO_BROWSER_TOOL_DESCRIPTION =
  "Browser(device?,session?,mode?:managed|live). @e1; devices,batch(1-5),request_user(reason:CAPTCHA/login/OTP). Confirm irreversible acts.";

export const KULO_DESKTOP_TOOL_DESCRIPTION =
  "Desktop(device?,app except status/devices/close/request_user). @s1:e1; request_user(reason).";

export const KULO_BROWSER_TOOL_SCHEMA: ComputerToolJsonSchema = O({
  action: E(KULO_BROWSER_ACTIONS), device: S(128), session: S(64), mode: E(BROWSER_SURFACE_MODES),
  url: S(4096), ref: S(64), text: S(BROWSER_BATCH_MAX_TEXT_BYTES, 0), key: S(64),
  values: A(S(1024, 0), 32, 1), files: A(S(2048), 16, 1), x: N(0, 16384), y: N(0, 16384),
  button: E(BROWSER_MOUSE_BUTTONS), full_page: B(), tab_op: E(BROWSER_TAB_OPS), tab_index: I(0, 255),
  cdp_port: I(1, 65535), direction: E(COMPUTER_SCROLL_DIRECTIONS), amount: I(1, 4000),
  timeout_ms: I(100, BROWSER_BATCH_MAX_WAIT_MS), snapshot: B(), snapshot_mode: E(BROWSER_SNAPSHOT_MODES),
  steps: A(KULO_BROWSER_BATCH_STEP_SCHEMA, BROWSER_BATCH_MAX_STEPS, 1),
  ...READ_ALL_FIELDS_SCHEMA, reason: S(400),
}, ["action"]);

export const KULO_DESKTOP_TOOL_SCHEMA: ComputerToolJsonSchema = O({
  action: E(KULO_DESKTOP_ACTIONS), device: S(128), app: S(256), ref: S(128),
  text: S(10_000, 0), direction: E(COMPUTER_SCROLL_DIRECTIONS), amount: I(1, 20),
  timeout_ms: I(200, BROWSER_BATCH_MAX_WAIT_MS), reason: S(400),
}, ["action"]);

const TARGET = ["device", "session", "mode"] as const;
const SNAP = [...TARGET, "snapshot", "snapshot_mode"] as const;
const BROWSER_TEXT_INPUT: ComputerToolActionSpec = { required: ["ref", "text"], only: SNAP, usage: "Supply a snapshot ref like @e1 and text." };

export const KULO_BROWSER_ACTION_SPECS: Readonly<Record<KuloBrowserAction, ComputerToolActionSpec>> = {
  devices: { only: [], usage: "List online devices, live browser readiness, and active topic surfaces." },
  status: { only: TARGET, usage: "Check browser status and live Chrome readiness." },
  open: { only: [...SNAP, "url", "cdp_port"], usage: "Open an HTTP(S) URL (managed) or attach to user Chrome with mode='live' (url/cdp_port optional)." },
  snapshot: { only: [...TARGET, "snapshot_mode"], usage: "Optional snapshot_mode=interactive|compact. In a batch use mode." },
  "get-url": { only: TARGET, usage: "Read the current URL." },
  "get-text": { only: TARGET, usage: "Read page text." },
  click: { required: ["ref"], only: SNAP, usage: "Click a ref like @e1 from the current snapshot." },
  fill: BROWSER_TEXT_INPUT, type: BROWSER_TEXT_INPUT, "set-value": BROWSER_TEXT_INPUT,
  press: { required: ["key"], only: SNAP, usage: "Press a key or chord such as Enter, Tab, Escape, or Control+a." },
  select: { required: ["ref", "values"], only: SNAP, usage: "Select 1-32 option values on a <select> ref like @e1." },
  hover: { required: ["ref"], only: SNAP, usage: "Hover over an element ref like @e1." },
  upload: { required: ["ref", "files"], only: SNAP, usage: "Upload 1-16 allowed file paths to a file input ref like @e1." },
  read_all: {
    required: ["rowRole", "fields"], only: [...TARGET, "rootRef", "limit", "cursor"],
    usage: 'Use rowRole=row|listitem|article and fields=[{"key":"title","value":"text"}] with unique keys. Optional rootRef, limit and cursor.',
  },
  scroll: { required: ["direction"], only: [...SNAP, "amount"], usage: "direction=up|down|left|right, optional amount (1-4000)." },
  wait: { signature: "ref|text", only: [...TARGET, "ref", "text", "timeout_ms"], usage: "Use exactly one ref (@e1) or text (1-500 chars), optional timeout_ms." },
  back: { only: SNAP, usage: "History back. Optional snapshot and snapshot_mode." },
  forward: { only: SNAP, usage: "History forward. Optional snapshot and snapshot_mode." },
  tabs: { required: ["tab_op"], only: [...SNAP, "tab_index", "url"], usage: "tab_op=list|new|select|close (tab_index required for select, optional for close; url optional for new)." },
  screenshot: { only: [...TARGET, "full_page"], usage: "Capture a visual JPEG screenshot (optional full_page)." },
  click_xy: { required: ["x", "y"], only: [...SNAP, "button"], usage: "Click viewport CSS coordinates x, y (optional button=left|right|middle)." },
  batch: {
    required: ["steps"], only: SNAP,
    usage: `Use 1-${BROWSER_BATCH_MAX_STEPS} steps. Total waits <=${BROWSER_BATCH_MAX_WAIT_MS} ms, text <=${BROWSER_BATCH_MAX_TEXT_BYTES} UTF-8 bytes. End the batch after a page-changing step.`,
  },
  close: { only: TARGET, usage: "Close a managed surface or disconnect from a live Chrome surface." },
  request_user: { required: ["reason"], only: TARGET, usage: "Ask the user to complete a step (login, CAPTCHA, OTP) in the live preview." },
};

const DESKTOP_TEXT_INPUT: ComputerToolActionSpec = {
  required: ["app", "ref", "text"], only: ["device"], units: { text: "UTF-8 bytes" },
  usage: "Use a current desktop ref (@s1:e1) and text up to 10,000 UTF-8 bytes.",
};

export const KULO_DESKTOP_ACTION_SPECS: Readonly<Record<KuloDesktopAction, ComputerToolActionSpec>> = {
  devices: { only: [], usage: "List online devices and active topic surfaces." },
  status: { only: ["device"], usage: "Check desktop automation status." },
  close: { only: ["device"], usage: "Close the desktop session without closing the user's app." },
  snapshot: { required: ["app"], only: ["device"], usage: "Supply the application name." },
  click: { required: ["app", "ref"], only: ["device"], usage: "Use a ref like @s1:e1 from the latest desktop snapshot." },
  type: DESKTOP_TEXT_INPUT, "set-value": DESKTOP_TEXT_INPUT,
  scroll: { required: ["app", "ref", "direction"], only: ["device", "amount"], usage: "Use a current ref (@s1:e1) and direction=up|down|left|right." },
  wait: { required: ["app", "text"], only: ["device", "timeout_ms"], usage: "Use text (1-500 chars), optional timeout_ms." },
  request_user: { required: ["reason"], only: ["device", "app"], usage: "Ask the user to complete a desktop step." },
};

export const isHubOnlyComputerAction = (action: unknown): action is "devices" | "request_user" =>
  action === "devices" || action === "request_user";

const BROWSER_TOOL_ALIASES: Readonly<Record<string, string>> = {
  root_ref: "rootRef", row_role: "rowRole", fullPage: "full_page", tabOp: "tab_op",
  tabIndex: "tab_index", cdpPort: "cdp_port", timeoutMs: "timeout_ms",
  snapshotMode: "snapshot_mode", returnSnapshot: "snapshot",
};
const DESKTOP_TOOL_ALIASES: Readonly<Record<string, string>> = { timeoutMs: "timeout_ms" };

function mapAliases(raw: Record<string, unknown>, aliases: Readonly<Record<string, string>>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined) continue;
    const target = Object.hasOwn(aliases, k) ? aliases[k]! : k;
    if (target === k || !Object.hasOwn(raw, target) || raw[target] === undefined) out[target] = v;
  }
  return out;
}

/** Normalizes incoming MCP/Pi tool arguments to canonical tool-schema keys without mutating input. */
export function normalizeComputerToolArgs(tool: ComputerUseTool, raw: Record<string, unknown>): Record<string, unknown> {
  const out = mapAliases(raw, tool === "browser" ? BROWSER_TOOL_ALIASES : DESKTOP_TOOL_ALIASES);
  if (tool === "browser" && Array.isArray(out.steps)) {
    out.steps = out.steps.map((s) => (isRecord(s) ? mapAliases(s, { root_ref: "rootRef", row_role: "rowRole", timeoutMs: "timeout_ms" }) : s));
  }
  return out;
}

/** Normalizes a batch step from tool-schema form into wire `BrowserBatchStep` form. */
export function normalizeBrowserBatchStep(raw: Record<string, unknown>): Record<string, unknown> {
  return mapAliases(raw, { root_ref: "rootRef", row_role: "rowRole", timeout_ms: "timeoutMs" });
}

export interface BuildComputerRequestContext {
  sessionId?: string; profile?: BrowserProfileMode; executionMode?: ExecutionTrustMode;
}

/** Projects tool arguments into a strictly validated wire `ComputerUseRequest`, or `undefined` if Hub-only or invalid. */
export function buildComputerUseRequest(
  tool: ComputerUseTool, rawArgs: Record<string, unknown>, ctx: BuildComputerRequestContext = {},
): ComputerUseRequest | undefined {
  const args = normalizeComputerToolArgs(tool, rawArgs);
  const action = args.action;
  if (typeof action !== "string" || isHubOnlyComputerAction(action)) return undefined;
  const {
    device: _dev, session: _sess, mode, timeout_ms, snapshot, snapshot_mode,
    full_page, tab_op, tab_index, cdp_port, steps, reason: _reason, ...rest
  } = args;
  const req: Record<string, unknown> = { tool, ...rest };
  if (action !== "status" && ctx.sessionId !== undefined) req.sessionId = ctx.sessionId;
  if (ctx.executionMode !== undefined) req.executionMode = ctx.executionMode;
  if (timeout_ms !== undefined) req.timeoutMs = timeout_ms;
  if (tool === "browser") {
    if (action === "open") {
      if (mode !== undefined) req.mode = mode;
      if (ctx.profile !== undefined) req.profile = ctx.profile;
      if (cdp_port !== undefined) req.cdpPort = cdp_port;
    } else if (action === "tabs") {
      if (tab_op !== undefined) req.op = tab_op;
      if (tab_index !== undefined) req.index = tab_index;
    } else if (action === "screenshot" && full_page !== undefined) {
      req.fullPage = full_page;
    }
    if (snapshot !== undefined) req.returnSnapshot = snapshot;
    if (snapshot_mode !== undefined) req[action === "snapshot" ? "mode" : "snapshotMode"] = snapshot_mode;
    if (action === "batch" && Array.isArray(steps)) req.steps = steps.map((s) => (isRecord(s) ? normalizeBrowserBatchStep(s) : s));
  }
  return isComputerUseRequest(req) ? req : undefined;
}
