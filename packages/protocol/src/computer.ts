import { z } from "zod";

// --- Computer Use (Browser + Desktop Automation) ---

export type ComputerUseTool = "browser" | "desktop";
export const DESKTOP_PERMISSION_KINDS = [
  "accessibility", "screen", "automation", "automation-mail", "automation-messages", "local-network", "full-disk-access", "files-folders",
] as const;
export type DesktopPermissionKind = typeof DESKTOP_PERMISSION_KINDS[number];
const desktopPermissionKind = z.enum(DESKTOP_PERMISSION_KINDS);
export type ComputerScrollDirection = "up" | "down" | "left" | "right";
export type BrowserSnapshotMode = "interactive" | "compact";

export const COMPUTER_USE_MAX_RESULT = 1024 * 1024;
export const BROWSER_V2_CAPABILITY = "agent-browser-v2" as const;
export const BROWSER_L0_CAPABILITY = "agent-browser-l0" as const;
export const BROWSER_BATCH_MAX_STEPS = 5;
export const BROWSER_BATCH_MAX_WAIT_MS = 15_000;
export const BROWSER_BATCH_DEFAULT_WAIT_MS = 5_000;
export const BROWSER_BATCH_MAX_TEXT_BYTES = 20_000;

const AUTO_SNAP_DEFAULT_TRUE = new Set(["open", "click", "scroll", "back", "forward"]);
const AUTO_SNAP_OPT_IN = new Set(["fill", "type", "set-value"]);
const BROWSER_READ_ONLY = new Set(["status", "open", "snapshot", "read_all", "get-url", "get-text", "close"]);
const DESKTOP_READ_ONLY = new Set(["status", "snapshot", "close"]);
export const isReadOnlyComputerAction = (tool: "browser" | "desktop", action: string) =>
  (tool === "browser" ? BROWSER_READ_ONLY : DESKTOP_READ_ONLY).has(action);
const BATCH_READ_ONLY = new Set(["snapshot", "get-url", "get-text", "read_all"]);
const utf8 = new TextEncoder();
const utf8Bytes = (s: string) => utf8.encode(s).byteLength;
const check = <T>(schema: z.ZodType<T>) => (v: unknown): v is T => schema.safeParse(v).success;
export const isDesktopPermissionKind = check(desktopPermissionKind);
const fitsJson = (value: unknown, max: number): boolean => {
  try {
    return JSON.stringify(value).length <= max;
  } catch {
    return false;
  }
};

const execModeSchema = z.enum(["trusted", "sandboxed"]).optional();
const sessionIdSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/);
const browserRefSchema = z.string().max(64).regex(/^@?e[0-9]+$/);
const desktopRefSchema = z.string().regex(/^@s[a-zA-Z0-9_-]+:e[0-9]+$/);
const scrollDirSchema = z.enum(["up", "down", "left", "right"]);
const snapModeSchema = z.enum(["interactive", "compact"]);
const appNameSchema = z.string().min(1).max(256).regex(/^[^\x00-\x1f]+$/);
const noNullStr = (min: number, max: number) => z.string().min(min).max(max).refine((s) => !s.includes("\0"));
const autoSnapOpts = { returnSnapshot: z.boolean().optional(), snapshotMode: snapModeSchema.optional() };
const httpUrlNoAuth = z.string().max(4096).refine((raw) => {
  try {
    const u = new URL(raw);
    return (u.protocol === "http:" || u.protocol === "https:") && !u.username && !u.password;
  } catch {
    return false;
  }
});
const browserWaitFields = {
  ref: browserRefSchema.optional(), text: noNullStr(1, 500).optional(),
  timeoutMs: z.number().int().min(100).max(BROWSER_BATCH_MAX_WAIT_MS).optional(),
};
const validWaitXor = (w: { ref?: string; text?: string }) => (w.ref !== undefined) !== (w.text !== undefined);
const scrollShape = { direction: scrollDirSchema, amount: z.number().int().min(1).max(4000).optional() };
const fillShape = { ref: browserRefSchema, text: noNullStr(0, BROWSER_BATCH_MAX_TEXT_BYTES) };

const readAllShape = {
  action: z.literal("read_all"), rootRef: browserRefSchema.optional(), rowRole: z.enum(["row", "listitem", "article"]),
  fields: z.array(z.strictObject({
    key: z.string().min(1).max(64).regex(/^[\p{L}_][\p{L}\d_.-]*$/u)
      .refine(k => !["__proto__", "prototype", "constructor"].includes(k)),
    role: z.string().regex(/^[a-z][a-z0-9-]{0,47}$/).optional(),
    value: z.enum(["text", "href", "label"]),
  })).min(1).max(16).refine(fs => new Set(fs.map(f => f.key)).size === fs.length),
  limit: z.number().int().min(1).max(300).optional(),
  cursor: z.string().regex(/^[a-f0-9]{32}$/).optional(),
};
const BrowserReadAllSchema = z.strictObject(readAllShape);
export type BrowserReadAll = z.infer<typeof BrowserReadAllSchema>;

const BrowserBatchStepSchema = z.union([
  BrowserReadAllSchema,
  z.strictObject({ action: z.literal("click"), ref: browserRefSchema }),
  z.strictObject({ action: z.enum(["fill", "type", "set-value"]), ...fillShape }),
  z.strictObject({ action: z.literal("scroll"), ...scrollShape }),
  z.strictObject({ action: z.literal("wait"), ...browserWaitFields }).refine(validWaitXor),
  z.strictObject({ action: z.literal("snapshot"), mode: snapModeSchema.optional() }),
  z.strictObject({ action: z.enum(["back", "forward", "get-url", "get-text"]) }),
]);
export type BrowserBatchStep = z.infer<typeof BrowserBatchStepSchema>;
const BrowserBatchStepsSchema = z.array(BrowserBatchStepSchema).min(1).max(BROWSER_BATCH_MAX_STEPS).refine((steps) => {
  let waitMs = 0;
  let textBytes = 0;
  for (const s of steps) {
    if (s.action === "wait") {
      waitMs += s.timeoutMs ?? BROWSER_BATCH_DEFAULT_WAIT_MS;
      if (s.text !== undefined) textBytes += utf8Bytes(s.text);
    } else if (s.action === "fill" || s.action === "type" || s.action === "set-value") textBytes += utf8Bytes(s.text);
    if (waitMs > BROWSER_BATCH_MAX_WAIT_MS || textBytes > BROWSER_BATCH_MAX_TEXT_BYTES) return false;
  }
  return true;
});

const bReq = <S extends z.ZodRawShape>(shape: S) =>
  z.strictObject({ tool: z.literal("browser"), sessionId: sessionIdSchema, ...shape, executionMode: execModeSchema });
const bSnap = <S extends z.ZodRawShape>(shape: S) => bReq({ ...shape, ...autoSnapOpts });
const dTool = <S extends z.ZodRawShape>(shape: S) =>
  z.strictObject({ tool: z.literal("desktop"), ...shape, executionMode: execModeSchema });
const dReq = <S extends z.ZodRawShape>(shape: S) => dTool({ sessionId: sessionIdSchema, app: appNameSchema, ...shape });

const ComputerUseRequestSchema = z.union([
  z.strictObject({ tool: z.enum(["browser", "desktop"]), action: z.literal("status"), executionMode: execModeSchema }),
  bSnap({ action: z.literal("open"), url: httpUrlNoAuth }),
  bReq(readAllShape),
  bReq({ action: z.literal("snapshot"), mode: snapModeSchema.optional() }),
  bReq({ action: z.enum(["get-url", "get-text", "close"]) }),
  bSnap({ action: z.enum(["back", "forward"]) }),
  bSnap({ action: z.literal("click"), ref: browserRefSchema }),
  bSnap({ action: z.enum(["fill", "type", "set-value"]), ...fillShape }),
  bSnap({ action: z.literal("scroll"), ...scrollShape }),
  bReq({ action: z.literal("wait"), ...browserWaitFields }).refine(validWaitXor),
  bSnap({ action: z.literal("batch"), steps: BrowserBatchStepsSchema }),
  dTool({ action: z.literal("permissions") }),
  dTool({ action: z.literal("permission-guide"), kind: desktopPermissionKind.optional() }),
  dTool({ action: z.literal("close"), sessionId: sessionIdSchema }),
  dReq({ action: z.literal("snapshot") }),
  dReq({ action: z.literal("click"), ref: desktopRefSchema }),
  dReq({ action: z.enum(["type", "set-value"]), ref: desktopRefSchema, text: noNullStr(0, 20_000) }),
  dReq({ action: z.literal("scroll"), ref: desktopRefSchema, direction: scrollDirSchema, amount: z.number().int().min(1).max(20).optional() }),
  dReq({ action: z.literal("wait"), text: noNullStr(1, 500), timeoutMs: z.number().int().min(200).max(15_000).optional() }),
]);
export type ComputerUseRequest = z.infer<typeof ComputerUseRequestSchema>;
export interface ComputerUseResult {
  tool: ComputerUseTool; action: ComputerUseRequest["action"]; sessionId?: string;
  platform: string; ok: boolean; data?: unknown; error?: { code: string; message: string };
}

export const hasBrowserV2Capability = (capabilities: readonly string[]) => capabilities.includes(BROWSER_V2_CAPABILITY);
export const isBrowserBatchReadAction = (action: string) => BATCH_READ_ONLY.has(action);
export const isBrowserBatchReadOnly = (steps: readonly BrowserBatchStep[]) => steps.every((s) => isBrowserBatchReadAction(s.action));
export function browserRequestWantsAutoSnapshot(req: ComputerUseRequest): boolean {
  if (req.tool !== "browser") return false;
  if (AUTO_SNAP_DEFAULT_TRUE.has(req.action)) return (req as { returnSnapshot?: boolean }).returnSnapshot !== false;
  if (AUTO_SNAP_OPT_IN.has(req.action)) return (req as { returnSnapshot?: boolean }).returnSnapshot === true;
  return req.action === "batch" && req.returnSnapshot !== false && req.steps.at(-1)?.action !== "snapshot"
    && (req.returnSnapshot === true || req.steps.at(-1)?.action !== "read_all");
}
export function computerUseEnvDeadlineMs(req: ComputerUseRequest): number {
  if (req.action === "permission-guide") return 100_000;
  if (req.tool === "browser" && req.action === "batch") {
    let waitMs = 0;
    let nonWait = 0;
    for (const s of req.steps) {
      if (s.action === "wait") waitMs += s.timeoutMs ?? BROWSER_BATCH_DEFAULT_WAIT_MS;
      else nonWait++;
    }
    if (browserRequestWantsAutoSnapshot(req)) nonWait++;
    return Math.min(115_000, Math.max(30_000, 15_000 + nonWait * 10_000 + Math.min(waitMs, BROWSER_BATCH_MAX_WAIT_MS)));
  }
  return browserRequestWantsAutoSnapshot(req) ? 40_000 : 30_000;
}
export const computerUseRpcTimeoutMs = (req: ComputerUseRequest) => Math.max(45_000, computerUseEnvDeadlineMs(req) + 5_000);
export const isComputerUseRequest = check(ComputerUseRequestSchema);

const ComputerUseResultBaseSchema = z.strictObject({
  tool: z.enum(["browser", "desktop"]), action: z.string(), sessionId: z.string().optional(),
  platform: z.string().max(32), ok: z.boolean(), data: z.unknown().optional(),
  error: z.strictObject({ code: z.string().max(128), message: z.string().max(2000) }).optional(),
});
export function isComputerUseResult(value: unknown, request: ComputerUseRequest): value is ComputerUseResult {
  const parsed = ComputerUseResultBaseSchema.safeParse(value);
  if (!parsed.success) return false;
  const v = parsed.data;
  if (v.tool !== request.tool || v.action !== request.action || v.sessionId !== ("sessionId" in request ? request.sessionId : undefined)) return false;
  return (v.ok ? v.error === undefined : v.error !== undefined) && fitsJson(value, COMPUTER_USE_MAX_RESULT);
}

// --- Computer Preview ---

export const COMPUTER_PREVIEW_MAX_DATA = 4 * 1024 * 1024;
export const COMPUTER_PREVIEW_MAX_INPUT_TEXT = 512;
const coord = z.number().finite().min(-4096).max(16384);
const deltaCoord = z.number().finite().min(-10000).max(10000);
const modifiersSchema = z.number().int().min(0).max(15).optional();

const ComputerPreviewTargetSchema = z.strictObject({ tool: z.enum(["browser", "desktop"]), sessionId: sessionIdSchema });
export type ComputerPreviewTarget = z.infer<typeof ComputerPreviewTargetSchema>;
const ComputerPreviewFrameSchema = z.strictObject({
  mimeType: z.enum(["image/jpeg", "image/png"]),
  data: z.string().min(1).max(COMPUTER_PREVIEW_MAX_DATA).refine((s) => s.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(s)),
  capturedAt: z.number().refine((n) => Number.isSafeInteger(n) && n > 0),
  deviceWidth: z.number().refine((n) => Number.isSafeInteger(n) && n > 0 && n <= 16384).optional(),
  deviceHeight: z.number().refine((n) => Number.isSafeInteger(n) && n > 0 && n <= 16384).optional(),
});
export type ComputerPreviewFrame = z.infer<typeof ComputerPreviewFrameSchema>;
const ComputerPreviewUpdateSchema = z.strictObject({
  state: z.enum(["connecting", "live", "unavailable", "closed"]), message: z.string().max(2000).optional(),
  permissionRequired: z.enum(["accessibility", "screen"]).optional(), frame: ComputerPreviewFrameSchema.optional(),
}).refine((u) => (u.permissionRequired === undefined || u.state === "unavailable") && (u.frame === undefined || u.state === "live"));
export type ComputerPreviewUpdate = z.infer<typeof ComputerPreviewUpdateSchema>;
const ComputerPreviewInputEventSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("input_mouse"), eventType: z.enum(["mousePressed", "mouseReleased", "mouseMoved", "mouseWheel"]),
    x: coord, y: coord, button: z.enum(["left", "right", "middle", "none"]).optional(),
    clickCount: z.number().int().min(0).max(4).optional(), deltaX: deltaCoord.optional(), deltaY: deltaCoord.optional(), modifiers: modifiersSchema,
  }),
  z.strictObject({
    type: z.literal("input_keyboard"), eventType: z.enum(["keyDown", "keyUp", "char"]),
    key: z.string().max(64).optional(), code: z.string().max(64).optional(), text: z.string().max(64).optional(),
    windowsVirtualKeyCode: z.number().int().min(0).max(255).optional(), modifiers: modifiersSchema,
  }),
  z.strictObject({
    type: z.literal("input_touch"), eventType: z.enum(["touchStart", "touchMove", "touchEnd"]),
    touchPoints: z.array(z.object({ x: coord, y: coord, id: z.number().int().optional() })).max(10),
  }),
  z.strictObject({ type: z.literal("input_text"), text: noNullStr(1, COMPUTER_PREVIEW_MAX_INPUT_TEXT) }),
]);
export type ComputerPreviewInputEvent = z.infer<typeof ComputerPreviewInputEventSchema>;
export interface ComputerPreviewHandoffView {
  requestId: string; cardId?: string; reason: string; target: ComputerUseTool;
  expiresAt: number; url?: string; app?: string; interactive: boolean;
}
export interface ComputerPreviewSessionView {
  id: string; ticketId: string; tool: ComputerUseTool; envId: string;
  deviceName: string; title: string; app?: string; handoff?: ComputerPreviewHandoffView;
}
export type ComputerPreviewServerMessage =
  | { type: "preview.sessions"; sessions: ComputerPreviewSessionView[] }
  | { type: "preview.update"; id: string; update: ComputerPreviewUpdate }
  | { type: "preview.error"; message: string };
export const isComputerPreviewTarget = check(ComputerPreviewTargetSchema);
export const isComputerPreviewInputEvent = check(ComputerPreviewInputEventSchema);
export const isComputerPreviewUpdate = check(ComputerPreviewUpdateSchema);

// --- Host Maintenance Actions ---

export type HostInspectScope = "summary" | "processes" | "ports";
export interface HostProcessEntry { pid: number; ppid?: number; cpu?: string; mem?: string; name: string; command: string }
export interface HostPortEntry { protocol: string; localAddress: string; port: number; pid?: number; processName?: string }
export interface HostPathCheck {
  path: string; resolvedPath?: string; status: "file" | "directory" | "symlink" | "missing" | "denied" | "error";
  entries?: string[]; truncated?: boolean; protectedEntriesOmitted?: boolean;
}
export interface HostActionStepResult { command: string; exitCode: number }
export const HOST_ACTION_MAX_RESULT = 256 * 1024;
export const HOST_ACTION_MAX_COMMANDS = 8;
export const HOST_ACTION_MAX_COMMAND_CHARS = 8_000;
export const HOST_ACTION_MAX_PATHS = 32;
export const HOST_ACTION_MAX_TIMEOUT_MS = 600_000;
const nonCtrlStr = (max: number, requireNonBlank = false) =>
  z.string().max(max).refine((s) => (!requireNonBlank || s.trim().length > 0) && !/[\x00-\x1f\x7f]/.test(s));

const HostActionRequestSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("inspect"), scope: z.enum(["summary", "processes", "ports"]),
    filter: nonCtrlStr(120).optional(), paths: z.array(nonCtrlStr(1024, true)).max(HOST_ACTION_MAX_PATHS).optional(),
    limit: z.number().int().min(1).max(200).optional(), executionMode: execModeSchema,
  }),
  z.strictObject({
    kind: z.literal("run"),
    commands: z.array(noNullStr(1, HOST_ACTION_MAX_COMMAND_CHARS).refine((s) => s.trim().length > 0)).min(1).max(HOST_ACTION_MAX_COMMANDS),
    cwd: nonCtrlStr(4096, true).optional(), timeoutMs: z.number().int().min(1_000).max(HOST_ACTION_MAX_TIMEOUT_MS).optional(),
    executionMode: execModeSchema,
  }),
]);
export type HostActionRequest = z.infer<typeof HostActionRequestSchema>;
export interface HostActionResult {
  kind: HostActionRequest["kind"]; platform: string; ok: boolean; homeDir?: string; hostname?: string; arch?: string;
  processes?: HostProcessEntry[]; ports?: HostPortEntry[]; paths?: HostPathCheck[];
  exitCode?: number; stdout?: string; stderr?: string; truncated?: boolean; steps?: HostActionStepResult[]; error?: string;
}
export const isHostActionRequest = check(HostActionRequestSchema);

const HostActionResultSchema = z.strictObject({
  kind: z.enum(["inspect", "run"]), platform: z.string().max(32), ok: z.boolean(),
  homeDir: z.unknown().optional(), hostname: z.unknown().optional(), arch: z.unknown().optional(),
  processes: z.unknown().optional(), ports: z.unknown().optional(), paths: z.unknown().optional(),
  exitCode: z.number().int().optional(), stdout: z.string().optional(), stderr: z.string().optional(),
  truncated: z.unknown().optional(), steps: z.unknown().optional(), error: z.string().max(4000).optional(),
});
export const isHostActionResult = (value: unknown, request: HostActionRequest): value is HostActionResult => {
  const parsed = HostActionResultSchema.safeParse(value);
  return parsed.success && parsed.data.kind === request.kind && fitsJson(value, HOST_ACTION_MAX_RESULT);
};

// --- System & Desktop Permissions ---

export type SystemPermissionKind = "microphone" | "camera" | "notifications" | DesktopPermissionKind;
export type NativeAppPermissionKind = "full-disk-access" | "automation" | "local-network";
export type SystemPermissionSettingsKind = Exclude<SystemPermissionKind, "automation-mail" | "automation-messages">;
const permissionState = z.enum(["granted", "not-determined", "denied", "restricted", "unknown", "unsupported", "not-required"]);
export type SystemPermissionState = z.infer<typeof permissionState>;
export interface SystemPermissionStatus { kind: SystemPermissionKind; state: SystemPermissionState; detail?: string }
export interface DesktopSystemPermissions {
  platform: string; permissions: SystemPermissionStatus[]; guide?: "started" | "already_running" | "not_needed";
  linuxSession?: "wayland" | "x11" | "headless";
}
export const isNativeAppPermissionKind = (v: unknown): v is NativeAppPermissionKind =>
  v === "full-disk-access" || v === "automation" || v === "local-network";

const DesktopSystemPermissionsSchema = z.strictObject({
  platform: z.string().min(1).max(32), guide: z.enum(["started", "already_running", "not_needed"]).optional(),
  linuxSession: z.enum(["wayland", "x11", "headless"]).optional(),
  permissions: z.array(z.strictObject({
    kind: desktopPermissionKind, state: permissionState,
    detail: z.string().max(1000).optional(),
  })).min(2).max(DESKTOP_PERMISSION_KINDS.length),
}).refine(({ platform, permissions, linuxSession }) => {
  const kinds = new Set(permissions.map((p) => p.kind));
  if (kinds.size !== permissions.length || !kinds.has("accessibility") || !kinds.has("screen")) return false;
  if (linuxSession && platform !== "linux") return false;
  if (platform !== "darwin" && kinds.size !== 2) return false;
  return permissions.every(({ kind, state }) => {
    if (kind === "full-disk-access" || kind === "files-folders" || kind === "local-network") return state === "unknown" || state === "unsupported";
    return state !== "not-required" || ((platform === "linux" || platform === "win32") && kind === "screen");
  });
});
export const isDesktopSystemPermissions = check(DesktopSystemPermissionsSchema);
