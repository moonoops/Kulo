import { z } from "zod";
import type { ExecutionTrustMode } from "./tickets.js";
import { isRecord } from "./zod-common.js";

// --- Computer Use (Browser + Desktop Automation) ---

export type ComputerUseTool = "browser" | "desktop";
export type ComputerScrollDirection = "up" | "down" | "left" | "right";
export type BrowserSnapshotMode = "interactive" | "compact";

export type BrowserBatchStep =
  | { action: "click"; ref: string }
  | { action: "fill" | "type"; ref: string; text: string }
  | { action: "scroll"; direction: ComputerScrollDirection; amount?: number }
  | { action: "wait"; ref?: string; text?: string; timeoutMs?: number }
  | { action: "back" | "forward" | "get-url" | "get-text" }
  | { action: "snapshot"; mode?: BrowserSnapshotMode };

export type ComputerUseRequest = (
  | { tool: "browser"; action: "status" }
  | { tool: "browser"; action: "open"; sessionId: string; url: string; returnSnapshot?: boolean; snapshotMode?: BrowserSnapshotMode }
  | { tool: "browser"; action: "snapshot"; sessionId: string; mode?: BrowserSnapshotMode }
  | { tool: "browser"; action: "get-url" | "get-text" | "close"; sessionId: string }
  | { tool: "browser"; action: "back" | "forward"; sessionId: string; returnSnapshot?: boolean; snapshotMode?: BrowserSnapshotMode }
  | { tool: "browser"; action: "click"; sessionId: string; ref: string; returnSnapshot?: boolean; snapshotMode?: BrowserSnapshotMode }
  | { tool: "browser"; action: "fill" | "type"; sessionId: string; ref: string; text: string; returnSnapshot?: boolean; snapshotMode?: BrowserSnapshotMode }
  | { tool: "browser"; action: "scroll"; sessionId: string; direction: ComputerScrollDirection; amount?: number; returnSnapshot?: boolean; snapshotMode?: BrowserSnapshotMode }
  | { tool: "browser"; action: "wait"; sessionId: string; ref?: string; text?: string; timeoutMs?: number }
  | { tool: "browser"; action: "batch"; sessionId: string; steps: BrowserBatchStep[]; returnSnapshot?: boolean; snapshotMode?: BrowserSnapshotMode }
  | { tool: "desktop"; action: "status" }
  | { tool: "desktop"; action: "permissions" }
  | { tool: "desktop"; action: "permission-guide"; kind?: "accessibility" | "screen" }
  | { tool: "desktop"; action: "snapshot"; sessionId: string; app: string }
  | { tool: "desktop"; action: "click"; sessionId: string; app: string; ref: string }
  | { tool: "desktop"; action: "type" | "set-value"; sessionId: string; app: string; ref: string; text: string }
  | { tool: "desktop"; action: "scroll"; sessionId: string; app: string; ref: string; direction: ComputerScrollDirection; amount?: number }
  | { tool: "desktop"; action: "wait"; sessionId: string; app: string; text: string; timeoutMs?: number }
  | { tool: "desktop"; action: "close"; sessionId: string }
) & { executionMode?: ExecutionTrustMode };

export interface ComputerUseResult {
  tool: ComputerUseTool; action: ComputerUseRequest["action"]; sessionId?: string;
  platform: string; ok: boolean; data?: unknown; error?: { code: string; message: string };
}

export const COMPUTER_USE_MAX_RESULT = 1024 * 1024;
export const BROWSER_V2_CAPABILITY = "agent-browser-v2" as const;
export const BROWSER_BATCH_MAX_STEPS = 5;
export const BROWSER_BATCH_MAX_WAIT_MS = 15_000;
export const BROWSER_BATCH_DEFAULT_WAIT_MS = 5_000;
export const BROWSER_BATCH_MAX_TEXT_BYTES = 20_000;

const AUTO_SNAP_DEFAULT_TRUE = new Set(["open", "click", "scroll", "back", "forward"]);
const AUTO_SNAP_OPT_IN = new Set(["fill", "type"]);
const BATCH_READ_ONLY = new Set(["snapshot", "get-url", "get-text"]);
const utf8 = new TextEncoder();
const utf8Bytes = (s: string) => utf8.encode(s).byteLength;

export const hasBrowserV2Capability = (capabilities: readonly string[]) => capabilities.includes(BROWSER_V2_CAPABILITY);
export const isBrowserBatchReadOnly = (steps: readonly BrowserBatchStep[]) => steps.every((s) => BATCH_READ_ONLY.has(s.action));

export function browserRequestWantsAutoSnapshot(req: ComputerUseRequest): boolean {
  if (req.tool !== "browser") return false;
  if (AUTO_SNAP_DEFAULT_TRUE.has(req.action)) return (req as { returnSnapshot?: boolean }).returnSnapshot !== false;
  if (AUTO_SNAP_OPT_IN.has(req.action)) return (req as { returnSnapshot?: boolean }).returnSnapshot === true;
  if (req.action === "batch") return req.returnSnapshot !== false && req.steps.at(-1)?.action !== "snapshot";
  return false;
}

export function computerUseEnvDeadlineMs(req: ComputerUseRequest): number {
  if (req.tool === "browser" && req.action === "batch") {
    let waitMs = 0, nonWait = 0;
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

const execModeSchema = z.enum(["trusted", "sandboxed"]).optional();
const sessionIdSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/);
const browserRefSchema = z.string().regex(/^@?e[0-9]+$/);
const desktopRefSchema = z.string().regex(/^@s[a-zA-Z0-9_-]+:e[0-9]+$/);
const scrollDirSchema = z.enum(["up", "down", "left", "right"]);
const snapModeSchema = z.enum(["interactive", "compact"]);
const noNullStr = (min: number, max: number) => z.string().min(min).max(max).refine((s) => !s.includes("\0"));
const autoSnapOpts = { returnSnapshot: z.boolean().optional(), snapshotMode: snapModeSchema.optional() };
const httpUrlNoAuth = z.string().max(4096).refine((raw) => {
  try { const u = new URL(raw); return (u.protocol === "http:" || u.protocol === "https:") && !u.username && !u.password; } catch { return false; }
});
const browserWaitFields = { ref: browserRefSchema.optional(), text: noNullStr(1, 500).optional(), timeoutMs: z.number().int().min(100).max(BROWSER_BATCH_MAX_WAIT_MS).optional() };
const validWaitXor = (w: { ref?: string; text?: string }) => (w.ref !== undefined) !== (w.text !== undefined);

const BrowserBatchStepSchema = z.union([
  z.strictObject({ action: z.literal("click"), ref: browserRefSchema }),
  z.strictObject({ action: z.enum(["fill", "type"]), ref: browserRefSchema, text: noNullStr(0, BROWSER_BATCH_MAX_TEXT_BYTES) }),
  z.strictObject({ action: z.literal("scroll"), direction: scrollDirSchema, amount: z.number().int().min(1).max(4000).optional() }),
  z.strictObject({ action: z.literal("wait"), ...browserWaitFields }).refine(validWaitXor),
  z.strictObject({ action: z.literal("snapshot"), mode: snapModeSchema.optional() }),
  z.strictObject({ action: z.enum(["back", "forward", "get-url", "get-text"]) }),
]);
const BrowserBatchStepsSchema = z.array(BrowserBatchStepSchema).min(1).max(BROWSER_BATCH_MAX_STEPS).refine((steps) => {
  let waitMs = 0, textBytes = 0;
  for (const s of steps) {
    if (s.action === "wait") { waitMs += s.timeoutMs ?? BROWSER_BATCH_DEFAULT_WAIT_MS; if (s.text !== undefined) textBytes += utf8Bytes(s.text); }
    else if (s.action === "fill" || s.action === "type") textBytes += utf8Bytes(s.text);
    if (waitMs > BROWSER_BATCH_MAX_WAIT_MS || textBytes > BROWSER_BATCH_MAX_TEXT_BYTES) return false;
  }
  return true;
});

const appNameSchema = z.string().min(1).max(256).regex(/^[^\x00-\x1f]+$/);
const ComputerUseRequestSchema = z.union([
  z.strictObject({ tool: z.enum(["browser", "desktop"]), action: z.literal("status"), executionMode: execModeSchema }),
  z.strictObject({ tool: z.literal("browser"), action: z.literal("open"), sessionId: sessionIdSchema, url: httpUrlNoAuth, ...autoSnapOpts, executionMode: execModeSchema }),
  z.strictObject({ tool: z.literal("browser"), action: z.literal("snapshot"), sessionId: sessionIdSchema, mode: snapModeSchema.optional(), executionMode: execModeSchema }),
  z.strictObject({ tool: z.literal("browser"), action: z.enum(["get-url", "get-text", "close"]), sessionId: sessionIdSchema, executionMode: execModeSchema }),
  z.strictObject({ tool: z.literal("browser"), action: z.enum(["back", "forward"]), sessionId: sessionIdSchema, ...autoSnapOpts, executionMode: execModeSchema }),
  z.strictObject({ tool: z.literal("browser"), action: z.literal("click"), sessionId: sessionIdSchema, ref: browserRefSchema, ...autoSnapOpts, executionMode: execModeSchema }),
  z.strictObject({ tool: z.literal("browser"), action: z.enum(["fill", "type"]), sessionId: sessionIdSchema, ref: browserRefSchema, text: noNullStr(0, 20_000), ...autoSnapOpts, executionMode: execModeSchema }),
  z.strictObject({ tool: z.literal("browser"), action: z.literal("scroll"), sessionId: sessionIdSchema, direction: scrollDirSchema, amount: z.number().int().min(1).max(4000).optional(), ...autoSnapOpts, executionMode: execModeSchema }),
  z.strictObject({ tool: z.literal("browser"), action: z.literal("wait"), sessionId: sessionIdSchema, ...browserWaitFields, executionMode: execModeSchema }).refine(validWaitXor),
  z.strictObject({ tool: z.literal("browser"), action: z.literal("batch"), sessionId: sessionIdSchema, steps: BrowserBatchStepsSchema, ...autoSnapOpts, executionMode: execModeSchema }),
  z.strictObject({ tool: z.literal("desktop"), action: z.literal("permissions"), executionMode: execModeSchema }),
  z.strictObject({ tool: z.literal("desktop"), action: z.literal("permission-guide"), kind: z.enum(["accessibility", "screen"]).optional(), executionMode: execModeSchema }),
  z.strictObject({ tool: z.literal("desktop"), action: z.literal("close"), sessionId: sessionIdSchema, executionMode: execModeSchema }),
  z.strictObject({ tool: z.literal("desktop"), action: z.literal("snapshot"), sessionId: sessionIdSchema, app: appNameSchema, executionMode: execModeSchema }),
  z.strictObject({ tool: z.literal("desktop"), action: z.literal("click"), sessionId: sessionIdSchema, app: appNameSchema, ref: desktopRefSchema, executionMode: execModeSchema }),
  z.strictObject({ tool: z.literal("desktop"), action: z.enum(["type", "set-value"]), sessionId: sessionIdSchema, app: appNameSchema, ref: desktopRefSchema, text: noNullStr(0, 20_000), executionMode: execModeSchema }),
  z.strictObject({ tool: z.literal("desktop"), action: z.literal("scroll"), sessionId: sessionIdSchema, app: appNameSchema, ref: desktopRefSchema, direction: scrollDirSchema, amount: z.number().int().min(1).max(20).optional(), executionMode: execModeSchema }),
  z.strictObject({ tool: z.literal("desktop"), action: z.literal("wait"), sessionId: sessionIdSchema, app: appNameSchema, text: noNullStr(1, 500), timeoutMs: z.number().int().min(200).max(15_000).optional(), executionMode: execModeSchema }),
]);

export const isComputerUseRequest = (value: unknown): value is ComputerUseRequest => ComputerUseRequestSchema.safeParse(value).success;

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
  if (v.ok ? v.error !== undefined : v.error === undefined) return false;
  try { return JSON.stringify(value).length <= COMPUTER_USE_MAX_RESULT; } catch { return false; }
}

// --- Computer Preview ---

export interface ComputerPreviewTarget { tool: ComputerUseTool; sessionId: string }
export interface ComputerPreviewFrame { mimeType: "image/jpeg" | "image/png"; data: string; capturedAt: number; deviceWidth?: number; deviceHeight?: number }
export interface ComputerPreviewUpdate { state: "connecting" | "live" | "unavailable" | "closed"; frame?: ComputerPreviewFrame; message?: string; permissionRequired?: "accessibility" | "screen" }
export interface ComputerPreviewHandoffView { requestId: string; cardId?: string; reason: string; target: ComputerUseTool; expiresAt: number; url?: string; app?: string; interactive: boolean }
export interface ComputerPreviewSessionView { id: string; ticketId: string; tool: ComputerUseTool; envId: string; deviceName: string; title: string; app?: string; handoff?: ComputerPreviewHandoffView }

export type ComputerPreviewInputEvent =
  | { type: "input_mouse"; eventType: "mousePressed" | "mouseReleased" | "mouseMoved" | "mouseWheel"; x: number; y: number; button?: "left" | "right" | "middle" | "none"; clickCount?: number; deltaX?: number; deltaY?: number; modifiers?: number }
  | { type: "input_keyboard"; eventType: "keyDown" | "keyUp" | "char"; key?: string; code?: string; text?: string; windowsVirtualKeyCode?: number; modifiers?: number }
  | { type: "input_touch"; eventType: "touchStart" | "touchMove" | "touchEnd"; touchPoints: Array<{ x: number; y: number; id?: number }> }
  | { type: "input_text"; text: string };

export type ComputerPreviewServerMessage =
  | { type: "preview.sessions"; sessions: ComputerPreviewSessionView[] }
  | { type: "preview.update"; id: string; update: ComputerPreviewUpdate }
  | { type: "preview.error"; message: string };

export const COMPUTER_PREVIEW_MAX_DATA = 4 * 1024 * 1024;
export const COMPUTER_PREVIEW_MAX_INPUT_TEXT = 512;

const coord = z.number().finite().min(-4096).max(16384);
const deltaCoord = z.number().finite().min(-10000).max(10000);
const modifiersSchema = z.number().int().min(0).max(15).optional();

const ComputerPreviewTargetSchema = z.strictObject({ tool: z.enum(["browser", "desktop"]), sessionId: sessionIdSchema });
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
const ComputerPreviewUpdateSchema = z.strictObject({
  state: z.enum(["connecting", "live", "unavailable", "closed"]),
  message: z.string().max(2000).optional(),
  permissionRequired: z.enum(["accessibility", "screen"]).optional(),
  frame: z.strictObject({
    mimeType: z.enum(["image/jpeg", "image/png"]),
    data: z.string().min(1).max(COMPUTER_PREVIEW_MAX_DATA).refine((s) => s.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(s)),
    capturedAt: z.number().refine((n) => Number.isSafeInteger(n) && n > 0),
    deviceWidth: z.number().refine((n) => Number.isSafeInteger(n) && n > 0 && n <= 16384).optional(),
    deviceHeight: z.number().refine((n) => Number.isSafeInteger(n) && n > 0 && n <= 16384).optional(),
  }).optional(),
}).refine((u) => (u.permissionRequired === undefined || u.state === "unavailable") && (u.frame === undefined || u.state === "live"));

export const isComputerPreviewTarget = (v: unknown): v is ComputerPreviewTarget => ComputerPreviewTargetSchema.safeParse(v).success;
export const isComputerPreviewInputEvent = (v: unknown): v is ComputerPreviewInputEvent => ComputerPreviewInputEventSchema.safeParse(v).success;
export const isComputerPreviewUpdate = (v: unknown): v is ComputerPreviewUpdate => ComputerPreviewUpdateSchema.safeParse(v).success;

// --- Host Maintenance Actions ---

export type HostInspectScope = "summary" | "processes" | "ports";
export type HostActionRequest =
  | { kind: "inspect"; scope: HostInspectScope; filter?: string; paths?: string[]; limit?: number; executionMode?: ExecutionTrustMode }
  | { kind: "run"; commands: string[]; cwd?: string; timeoutMs?: number; executionMode?: ExecutionTrustMode };
export interface HostProcessEntry { pid: number; ppid?: number; cpu?: string; mem?: string; name: string; command: string }
export interface HostPortEntry { protocol: string; localAddress: string; port: number; pid?: number; processName?: string }
export interface HostPathCheck { path: string; resolvedPath?: string; status: "file" | "directory" | "symlink" | "missing" | "denied" | "error"; entries?: string[]; truncated?: boolean; protectedEntriesOmitted?: boolean }
export interface HostActionStepResult { command: string; exitCode: number }
export interface HostActionResult {
  kind: HostActionRequest["kind"]; platform: string; ok: boolean; homeDir?: string; hostname?: string; arch?: string;
  processes?: HostProcessEntry[]; ports?: HostPortEntry[]; paths?: HostPathCheck[];
  exitCode?: number; stdout?: string; stderr?: string; truncated?: boolean; steps?: HostActionStepResult[]; error?: string;
}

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
export const isHostActionRequest = (v: unknown): v is HostActionRequest => HostActionRequestSchema.safeParse(v).success;

const HOST_RESULT_FIELDS = new Set(["kind", "platform", "ok", "homeDir", "hostname", "arch", "processes", "ports", "paths", "exitCode", "stdout", "stderr", "truncated", "steps", "error"]);
export function isHostActionResult(value: unknown, request: HostActionRequest): value is HostActionResult {
  if (!isRecord(value) || Object.keys(value).some((k) => !HOST_RESULT_FIELDS.has(k))) return false;
  if (value.kind !== request.kind || typeof value.platform !== "string" || value.platform.length > 32 || typeof value.ok !== "boolean") return false;
  if (value.error !== undefined && (typeof value.error !== "string" || value.error.length > 4000)) return false;
  if ((value.stdout !== undefined && typeof value.stdout !== "string") || (value.stderr !== undefined && typeof value.stderr !== "string")) return false;
  if (value.exitCode !== undefined && (typeof value.exitCode !== "number" || !Number.isInteger(value.exitCode))) return false;
  try { return JSON.stringify(value).length <= HOST_ACTION_MAX_RESULT; } catch { return false; }
}

// --- System & Desktop Permissions ---

export type SystemPermissionKind = "microphone" | "accessibility" | "screen";
export type NativeAppPermissionKind = "full-disk-access" | "automation" | "local-network";
export type SystemPermissionSettingsKind = SystemPermissionKind | NativeAppPermissionKind | "notifications";
export type SystemPermissionState = "granted" | "not-determined" | "denied" | "restricted" | "unknown" | "unsupported";
export interface SystemPermissionStatus { kind: SystemPermissionKind; state: SystemPermissionState; detail?: string }
export interface DesktopSystemPermissions { platform: string; permissions: SystemPermissionStatus[]; guide?: "started" | "already_running" | "not_needed" }

export const isNativeAppPermissionKind = (v: unknown): v is NativeAppPermissionKind =>
  v === "full-disk-access" || v === "automation" || v === "local-network";

const DesktopSystemPermissionsSchema = z.strictObject({
  platform: z.string().min(1).max(32),
  guide: z.enum(["started", "already_running", "not_needed"]).optional(),
  permissions: z.array(z.strictObject({
    kind: z.enum(["accessibility", "screen"]),
    state: z.enum(["granted", "not-determined", "denied", "restricted", "unknown", "unsupported"]),
    detail: z.string().max(1000).optional(),
  })).length(2).refine((items) => items.length === 2 && items[0]?.kind !== items[1]?.kind),
});
export const isDesktopSystemPermissions = (v: unknown): v is DesktopSystemPermissions => DesktopSystemPermissionsSchema.safeParse(v).success;
