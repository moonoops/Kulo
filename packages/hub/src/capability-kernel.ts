import { createHash, randomUUID } from "node:crypto";
import type { SharedBrowserPool } from "@kulo/env";
import * as P from "@kulo/protocol";
import { canonicalFingerprint } from "./capability-helpers.js";
import { compact, isRecord } from "./core/validation.js";
import type { DeviceAlertPermit, PrepareDeviceAlert } from "./device-alert.js";
import type { KuloSearch } from "./search.js";
import type { SkillRuntimeContext } from "./skill-runtime.js";
import type { KuloSkills, ProjectableSkillBundle } from "./skills.js";
import { validatePublicWebUrl } from "./web-content.js";

const BROWSER_RO = new Set(["status", "open", "snapshot", "read_all", "get-url", "get-text", "close"]);
const DESKTOP_RO = new Set(["status", "snapshot", "close"]);
const ANDROID_ACT_SET = new Set<string>(P.ANDROID_ACTIONS);
const FORBIDDEN = new Set(["__proto__", "prototype", "constructor"]);
const SKILL_MGMT_ACTIONS = new Set(["import", "enable", "disable", "update", "rollback", "remove"]);
const publicSkill = ({ id, name, description, version, scope }: P.SkillRecord) =>
  compact({ id, name, description, version, scope });
const PRESENT_METHOD_MAP = {
  ui_show: "uiShow", ui_update: "uiUpdate", diagram: "diagram", publish_asset: "publishAsset",
  inspect_asset: "inspectAsset", synthesize_speech: "synthesizeSpeech", generate_image: "generateImage",
  generate_video: "generateVideo", media_status: "mediaStatus", report_progress: "reportProgress",
} as const;

export type PresentAction = keyof typeof PRESENT_METHOD_MAP;

// Only live runs retain intents. The device owns the durable receipt, including
// uncertain outcomes. Never keep screen contents or user input after dispatch.
interface AndroidIntent {
  fingerprint: string; deadline: number; pending?: Promise<unknown>; uncertain?: boolean;
  writeRequest?: string; running?: boolean; silenced?: boolean; alertPermit?: DeviceAlertPermit;
}
export type AndroidCalls = Map<string, AndroidIntent>;

export interface CapabilityCallContext {
  progressEvidence?: import("./work-progress-evidence.js").ProgressEvidence;
  inputEntryId?: number;
  /** From the authenticated main turn only, never from presentation tool arguments. */
  reportReview?: { requestId: string; assistant: P.TopicAssistant };
  scope?: "main" | "worker"; conversationId?: number; workerConversationId?: number; topicId?: string; ticketId?: string;
  taskId?: string; runId?: string; runEpoch?: number; envId?: string; projectId?: string;
  readOnly?: boolean; ownerId?: string; audience?: P.SkillAudience; androidDeviceIds?: readonly string[];
  androidCalls?: AndroidCalls; assertScope?: () => Promise<void>;
  executionMode?: P.ExecutionTrustMode; signal?: AbortSignal; callId?: string; desktopSessionId?: string;
  browserSessionId?: string;
  skillRuntime?: SkillRuntimeContext;
  scopedChat?: boolean;
}
export interface CapabilityHandoffCardInput {
  ctx: CapabilityCallContext; target: P.ComputerUseTool; profileRef?: string;
  cardId: string; resumeToken: string; reason: string; url?: string; app?: string;
}
export interface CapabilityHandoffCardResult { requestId?: string; cardId?: string; expiresAt?: number }
export interface DesktopComputerUsePort {
  execute(envId: string, request: P.ComputerUseRequest, signal?: AbortSignal, ctx?: CapabilityCallContext): Promise<P.ComputerUseResult>;
  isEnabled?: () => boolean; defaultEnvId?: () => string | undefined;
  onHandoff?: (input: CapabilityHandoffCardInput) => Promise<CapabilityHandoffCardResult | void> | CapabilityHandoffCardResult | void;
}
export interface AndroidCapabilityPort {
  hubId(): string;
  canNotify?: () => Promise<boolean>;
  prepareDeviceAlert?: PrepareDeviceAlert;
  assertActive?(ctx: CapabilityCallContext, deviceId: string, allowPaused?: boolean): Promise<void>;
  execute(deviceId: string, request: P.AndroidRequest, signal?: AbortSignal, permit?: DeviceAlertPermit): Promise<P.AndroidResult>;
  listDevices?: (ctx: CapabilityCallContext) => Promise<unknown> | unknown;
  grantedDeviceIds?: (ctx: CapabilityCallContext, allowPaused?: boolean) => Promise<readonly string[]> | readonly string[];
  resolveInput?: (
    scope: { ctx: CapabilityCallContext; deviceId: string },
    action: P.AndroidAction,
    args: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>;
  resolveAssets?: (
    scope: { ctx: CapabilityCallContext; deviceId: string; stageForUser?: boolean; allowPaused: boolean }, result: P.AndroidResult,
  ) => Promise<{ stagedAssets?: Array<{ id: string; name: string; mimeType: string }> }>
    | { stagedAssets?: Array<{ id: string; name: string; mimeType: string }> };
}
export type PresentationHandlerFn = (
  ctx: CapabilityCallContext, action: PresentAction, args: Record<string, unknown>,
) => Promise<unknown>;
export interface PresentationPort {
  reportProgress?(ctx: CapabilityCallContext, args: Record<string, unknown>): Promise<unknown>;
  handle?: PresentationHandlerFn;
  uiShow?(ctx: CapabilityCallContext, args: Record<string, unknown>): Promise<unknown>;
  uiUpdate?(ctx: CapabilityCallContext, args: Record<string, unknown>): Promise<unknown>;
  diagram?(ctx: CapabilityCallContext, args: Record<string, unknown>): Promise<unknown>;
  publishAsset?(ctx: CapabilityCallContext, args: Record<string, unknown>): Promise<unknown>;
  inspectAsset?(ctx: CapabilityCallContext, args: Record<string, unknown>): Promise<unknown>;
  synthesizeSpeech?(ctx: CapabilityCallContext, args: Record<string, unknown>): Promise<unknown>;
  generateImage?(ctx: CapabilityCallContext, args: Record<string, unknown>): Promise<unknown>;
  generateVideo?(ctx: CapabilityCallContext, args: Record<string, unknown>): Promise<unknown>;
  mediaStatus?(ctx: CapabilityCallContext, args: Record<string, unknown>): Promise<unknown>;
}
export interface LivingSummaryReadInput {
  scope: "main" | "worker_project" | "worker_ephemeral";
  projectId?: string; ticketId?: string; conversationId?: number;
}
export interface CapabilityKernelDeps {
  browserPool?: SharedBrowserPool; isBrowserEnabled?: () => boolean;
  resolveBrowserPool?: (ctx: CapabilityCallContext) => SharedBrowserPool;
  onHandoffCard?: (input: CapabilityHandoffCardInput) => Promise<CapabilityHandoffCardResult | void> | CapabilityHandoffCardResult | void;
  computerUse?: DesktopComputerUsePort; defaultEnvId?: () => string | undefined;
  android?: AndroidCapabilityPort;
  skills?: Pick<KuloSkills, "snapshot" | "read">
    & Partial<Pick<KuloSkills, "catalog" | "resources" | "describe" | "manage" | "listProjectableSkillBundles">>;
  proposeSkill?: (conversationId: number, input: import("./settings-assistant-skills.js").SkillReviewInput) => Promise<unknown>;
  materializeSkill?: (ctx: CapabilityCallContext, input: { id?: string }) => Promise<unknown>;
  search?: Pick<KuloSearch, "search" | "fetch">; allowPrivateWebFetch?: (ctx: CapabilityCallContext) => boolean;
  presentation?: PresentationHandlerFn | PresentationPort;
  readLivingSummary?: (input: LivingSummaryReadInput, ctx: CapabilityCallContext) => Promise<string | undefined> | string | undefined;
  writeLivingSummary?: (
    input: LivingSummaryReadInput & { action: "update" | "append"; summary: string; section?: string },
    ctx: CapabilityCallContext,
  ) => Promise<unknown>;
}
export interface CapabilityKernel {
  browser(ctx: CapabilityCallContext, args: Record<string, unknown>): Promise<unknown>;
  desktop(ctx: CapabilityCallContext, args: Record<string, unknown>): Promise<unknown>;
  android(ctx: CapabilityCallContext, args: Record<string, unknown>): Promise<unknown>;
  skill(ctx: CapabilityCallContext, args: Record<string, unknown>): Promise<unknown>;
  web(ctx: CapabilityCallContext, args: Record<string, unknown>): Promise<unknown>;
  present(ctx: CapabilityCallContext, args: Record<string, unknown>): Promise<unknown>;
  livingSummary(ctx: CapabilityCallContext, args: Record<string, unknown>): Promise<unknown>;
}

/** Native projection and MCP materialization must expose the same verified versions. */
export async function workerSkillBundles(skills: NonNullable<CapabilityKernelDeps["skills"]>, runtime?: SkillRuntimeContext) {
  if (!skills.catalog || !skills.listProjectableSkillBundles) return [];
  const bundles = await skills.listProjectableSkillBundles();
  const versions = new Map((await skills.catalog("worker", runtime)).map(s => [s.id, s.version]));
  return bundles.filter(b => versions.get(b.id) === b.digest);
}

export class CapabilityKernelError extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = "CapabilityKernelError"; }
}
function fail(code: string, message: string): never { throw new CapabilityKernelError(code, message); }
function reqPort<T>(port: T | undefined, message: string): T {
  if (port === undefined) fail("capability_unavailable", message);
  return port;
}
const optStr = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const reqStr = (v: unknown, label: string): string => optStr(v) ?? fail("invalid_arguments", `缺少或无效的参数 '${label}'。`);
const optNum = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const optStrArr = (v: unknown): string[] | undefined =>
  Array.isArray(v) && v.every((i) => typeof i === "string") ? [...v] : undefined;
const toJson = <T>(v: T): unknown => (v === undefined ? null : JSON.parse(JSON.stringify(v)));
const sha = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const ownerIdFor = (ctx: CapabilityCallContext) =>
  ctx.ownerId?.trim() || (ctx.ticketId ? `ticket:${ctx.ticketId}` : `main:${ctx.conversationId ?? 0}`);
export const resolveDesktopSessionId = (ctx: CapabilityCallContext) => ctx.desktopSessionId ??
  `kulo-${sha(`${ctx.ticketId ?? `main:${ctx.conversationId ?? 0}`}:${ctx.conversationId ?? 0}:${ctx.runEpoch ?? 1}`).slice(0, 32)}`;

export function assertSafeObject(v: unknown, label: string): Record<string, unknown> {
  if (!isRecord(v)) fail("invalid_arguments", `${label}必须是 JSON 对象。`);
  const seen = new Set<object>();
  for (const stack: unknown[] = [v]; stack.length; ) {
    const cur = stack.pop();
    if (typeof cur === "string") {
      if (cur.includes("\0")) fail("invalid_arguments", `${label}包含非法空字符。`);
      continue;
    }
    if (!cur || typeof cur !== "object") continue;
    if (seen.has(cur)) fail("invalid_arguments", `${label}包含循环引用。`);
    seen.add(cur);
    if (Array.isArray(cur)) { cur.forEach((x) => stack.push(x)); continue; }
    const proto = Object.getPrototypeOf(cur);
    if (proto !== Object.prototype && proto !== null) fail("invalid_arguments", `${label}必须是普通 JSON 对象。`);
    for (const [k, val] of Object.entries(cur)) {
      if (FORBIDDEN.has(k)) fail("invalid_arguments", `${label}包含禁止字段 '${k}'。`);
      stack.push(val);
    }
  }
  return v;
}

/** A nested local read can only narrow the capabilities of its authenticated parent. */
export function permitsBatchRead(ctx: CapabilityCallContext, name: string, enabled: readonly string[], scoped?: readonly string[]) {
  const allows = (tool: string) => enabled.includes(tool) && (!scoped || scoped.includes(tool));
  return ctx.scope === "main" && !!ctx.conversationId && !ctx.ticketId && !ctx.signal?.aborted
    && allows("kulo_batch_read") && allows(name);
}

function normalizeBrowserSteps(raw: unknown): Array<Record<string, unknown>> | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.map((step) => {
    if (!isRecord(step)) fail("invalid_arguments", "浏览器批处理步骤无效。");
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(step)) {
      if (v !== undefined) out[k === "timeout_ms" && step.timeoutMs === undefined ? "timeoutMs" : k] = v;
    }
    return out;
  });
}

function mergeAndroidArgs(action: P.AndroidAction, args: Record<string, unknown>): Record<string, unknown> {
  let out: Record<string, unknown> = {};
  if (args.args_json !== undefined) {
    if (typeof args.args_json !== "string") fail("invalid_arguments", "args_json 必须是字符串。");
    let parsed: unknown;
    try { parsed = JSON.parse(args.args_json); } catch { fail("invalid_arguments", "args_json 必须是有效 JSON。"); }
    out = { ...assertSafeObject(parsed, "args_json") };
  }
  const ref = optStr(args.ref);
  if (ref) {
    const colon = /^([A-Za-z0-9_-]+):([0-9]+)$/.exec(ref);
    if (colon) { out.screen ??= colon[1]; out.id ??= Number(colon[2]); }
    else if (/^[0-9]+$/.test(ref)) out.id ??= Number(ref);
    else out.screen ??= ref;
  }
  if (typeof args.text === "string" && out.text === undefined) out.text = args.text;
  const setIfOptStr = (key: string, val: unknown) => { const s = optStr(val); if (s && out[key] === undefined) out[key] = s; };
  setIfOptStr("packageName", args.package_name);
  setIfOptStr("url", args.url);
  setIfOptStr("direction", args.direction);
  setIfOptStr("query", args.query);
  setIfOptStr("reason", args.reason);
  if (typeof args.image === "boolean" && out.image === undefined) out.image = args.image;
  if (typeof args.marks === "boolean" && out.marks === undefined) out.marks = args.marks;
  if (action === "screen" && args.stage_for_user === true) {
    out.image = true;
    if (out.marks === undefined) out.marks = false;
  }
  return out;
}

/** Creates the unified Hub capability execution kernel shared across Main Brain and Workers. */
export function createCapabilityKernel(deps: CapabilityKernelDeps): CapabilityKernel {
  const triggerHandoff = async (
    target: P.ComputerUseTool, ctx: CapabilityCallContext,
    input: { reason: string; url?: string; app?: string; profileRef?: string; cardId?: string },
  ) => {
    const ownerId = ownerIdFor(ctx);
    const pool = target === "browser" && !ctx.browserSessionId ? deps.resolveBrowserPool?.(ctx) ?? deps.browserPool : undefined;
    // SharedBrowserPool.beginHandoff defaults profileRef to "default" as const, narrowing its inferred parameter type.
    const handoff = target === "browser" && !ctx.browserSessionId
      ? pool!.beginHandoff(ownerId, input.profileRef as "default" | undefined, compact({ reason: input.reason, url: input.url, cardId: input.cardId }))
      : { status: "awaiting_user_handoff" as const, cardId: input.cardId ?? `handoff-${randomUUID().slice(0, 12)}`, resumeToken: randomUUID(), profileRef: input.profileRef };
    const cb = target === "desktop" ? (deps.computerUse?.onHandoff ?? deps.onHandoffCard) : deps.onHandoffCard;
    const cardMeta = await cb?.(compact({
      ctx, target, profileRef: handoff.profileRef, cardId: handoff.cardId, resumeToken: handoff.resumeToken,
      reason: input.reason, url: input.url, app: input.app,
    }));
    return toJson(compact({
      status: handoff.status, target, handoffRequired: target === "browser" ? true : undefined, cardId: cardMeta?.cardId ?? handoff.cardId, requestId: cardMeta?.requestId,
      resumeToken: handoff.resumeToken, profileRef: handoff.profileRef, expiresAt: cardMeta?.expiresAt,
      reason: input.reason, url: input.url, app: input.app,
    }));
  };

  return {
    async browser(ctx, rawArgs) {
      if (deps.isBrowserEnabled && !deps.isBrowserEnabled()) fail("capability_disabled", "浏览器操控已关闭，请在设置中开启。");
      if (ctx.skillRuntime && !ctx.skillRuntime.capabilities.includes("agent-browser")) fail("capability_disabled", "当前设备未授权浏览器操控。");
      const args = assertSafeObject(rawArgs, "browser args"), action = reqStr(args.action, "action");
      const ownerId = ownerIdFor(ctx), profileRef = optStr(args.profile_ref ?? args.profileRef);
      const pool = () => {
        if (ctx.browserSessionId) fail("capability_forbidden", "独立浏览器会话不能操作共享租约。");
        return reqPort(deps.resolveBrowserPool?.(ctx) ?? deps.browserPool, "浏览器池未启用。");
      };

      if (action === "acquire") return toJson({ lease: pool().acquire(ownerId, profileRef) });
      if (action === "release") return toJson({ released: pool().release(ownerId, profileRef), profileRef: profileRef ?? "default" });
      if (action === "transfer") {
        if (ctx.readOnly) fail("capability_readonly", "只读模式下禁止转移浏览器租约。");
        return toJson({ lease: pool().transfer(optStr(args.from_owner_id ?? args.fromOwnerId) ?? ownerId, reqStr(args.to_owner_id ?? args.toOwnerId, "to_owner_id"), profileRef) });
      }
      if (action === "complete_handoff") {
        if (ctx.readOnly) fail("capability_readonly", "只读模式下禁止完成人工接管。");
        const outcome = isRecord(args.outcome) ? args.outcome : optStr(args.outcome);
        return toJson({ lease: pool().completeHandoff(reqStr(args.resume_token ?? args.resumeToken, "resume_token"), outcome as never) });
      }
      const steps = action === "batch" ? normalizeBrowserSteps(args.steps) : undefined;
      if (ctx.readOnly && !BROWSER_RO.has(action)) {
        if (action !== "batch" || !steps?.length || !P.isBrowserBatchReadOnly(steps as P.BrowserBatchStep[])) {
          fail("capability_readonly", "当前角色只读，禁止修改浏览器状态。");
        }
      }
      if (action === "handoff") {
        return triggerHandoff("browser", ctx, {
          reason: reqStr(args.reason, "reason").slice(0, 400),
          url: optStr(args.url)?.slice(0, 2000), profileRef, cardId: optStr(args.card_id ?? args.cardId),
        });
      }
      const snapshotMode = optStr(args.snapshot_mode ?? args.snapshotMode);
      const baseReq = compact({
        tool: "browser" as const, action,
        sessionId: action === "status" ? undefined : (ctx.browserSessionId ?? "kulo-pool-default"),
        url: optStr(args.url), ref: optStr(args.ref),
        rootRef: args.rootRef, rowRole: args.rowRole, fields: args.fields, limit: args.limit, cursor: args.cursor,
        text: typeof args.text === "string" ? args.text : undefined, direction: optStr(args.direction),
        amount: optNum(args.amount), timeoutMs: optNum(args.timeout_ms ?? args.timeoutMs),
        returnSnapshot: typeof args.snapshot === "boolean" ? args.snapshot : undefined,
        mode: action === "snapshot" ? snapshotMode : undefined,
        snapshotMode: action !== "snapshot" ? snapshotMode : undefined,
        steps, executionMode: ctx.executionMode,
      });
      if (!P.isComputerUseRequest(baseReq)) fail("invalid_arguments", "浏览器操作参数无效。");
      const res = ctx.browserSessionId
        ? await reqPort(deps.computerUse, "浏览器会话未启用。").execute(reqPort(ctx.envId, "缺少浏览器设备。"), baseReq, ctx.signal, ctx)
        : await pool().execute(ownerId, compact({ ...baseReq, sessionId: undefined, profileRef }) as never, ctx.signal);
      if (!ctx.readOnly && isRecord(res.data) && (res.data.handoffRequired === true || res.data.requiresHandoff === true || res.data.needsHuman === true)) {
        return triggerHandoff("browser", ctx, {
          reason: optStr(res.data.handoffReason ?? res.data.reason) ?? "页面需要人工完成验证或登录。",
          url: optStr(res.data.url ?? args.url)?.slice(0, 2000), profileRef,
        });
      }
      return toJson(res);
    },

    async desktop(ctx, rawArgs) {
      const cu = reqPort(deps.computerUse, "桌面控制能力未启用。");
      if (cu.isEnabled && !cu.isEnabled()) fail("capability_disabled", "桌面操控已关闭，请在设置中开启。");
      if (ctx.skillRuntime && !ctx.skillRuntime.capabilities.includes("agent-desktop")) fail("capability_disabled", "当前设备未授权桌面操控。");
      const args = assertSafeObject(rawArgs, "desktop args"), action = reqStr(args.action, "action");
      if (action === "permissions" || action === "permission-guide") fail("capability_forbidden", "系统权限须由用户在设置中检查和授权。");
      if (ctx.readOnly && !DESKTOP_RO.has(action)) fail("capability_readonly", "当前角色只读，仅允许执行桌面只读观察操作。");
      if (action === "handoff") {
        return triggerHandoff("desktop", ctx, {
          reason: reqStr(args.reason, "reason").slice(0, 400),
          app: optStr(args.app)?.slice(0, 200), cardId: optStr(args.card_id ?? args.cardId),
        });
      }
      const envId = ctx.envId ?? cu.defaultEnvId?.() ?? deps.defaultEnvId?.();
      if (!envId) fail("capability_unavailable", "桌面控制缺少可用设备 envId。");
      const request = compact({
        tool: "desktop" as const, action,
        sessionId: action === "status" ? undefined : resolveDesktopSessionId(ctx),
        app: optStr(args.app), ref: optStr(args.ref),
        text: typeof args.text === "string" ? args.text : undefined,
        direction: optStr(args.direction), amount: optNum(args.amount),
        timeoutMs: optNum(args.timeout_ms ?? args.timeoutMs), executionMode: ctx.executionMode,
      });
      if (!P.isComputerUseRequest(request)) fail("invalid_arguments", "桌面操作参数无效。");
      return toJson({ envId, ...(await cu.execute(envId, request, ctx.signal, ctx)) });
    },

    async android(ctx, rawArgs) {
      const port = reqPort(deps.android, "Android 设备控制未启用。");
      const args = assertSafeObject(rawArgs, "android args"), action = reqStr(args.action, "action");
      if (action === "list_devices") {
        if (port.listDevices) return toJson(await port.listDevices(ctx));
        const ids = ctx.androidDeviceIds ?? await port.grantedDeviceIds?.(ctx) ?? [];
        return toJson({ devices: [...new Set(ids)].map((id) => ({ id })) });
      }
      if (!ANDROID_ACT_SET.has(action)) fail("invalid_arguments", `不支持的 Android 操作 '${action}'。`);
      const act = action as P.AndroidAction, requested = optStr(args.device_id ?? args.deviceId);
      let actionArgs = mergeAndroidArgs(act, args);
      if (!P.isAndroidArgs(act, actionArgs)) fail("invalid_arguments", "Android 操作参数无效。");
      const { mutating, localStatus, cleanup } = P.androidOperationPolicy(act, actionArgs);
      const allowPaused = localStatus || cleanup || act === "capabilities";
      const granted = [...new Set(ctx.androidDeviceIds ?? await port.grantedDeviceIds?.(ctx, allowPaused) ?? [])];
      const deviceId = requested ?? (granted.length === 1 ? granted[0] : undefined);
      if (!deviceId || !granted.includes(deviceId)) {
        fail("android_grant_denied", "只能操作已获准的 Android 设备；多设备场景请指定 device_id。");
      }
      if (ctx.readOnly && mutating) {
        fail("capability_readonly", "当前角色只读，不能执行此手机修改操作。");
      }
      if (act === "audio_transcribe" && (actionArgs.audioRef !== undefined || actionArgs.filePath !== undefined)) {
        if (!port.resolveInput) fail("capability_unavailable", "音频附件需要当前Hub验证资源归属，不能直接访问文件路径。");
        actionArgs = await port.resolveInput({ ctx, deviceId }, act, actionArgs);
        if (!P.isAndroidArgs(act, actionArgs)) fail("invalid_arguments", "音频附件引用无效。");
      }
      const cid = ctx.ticketId ? (ctx.workerConversationId ?? ctx.conversationId ?? 0) : (ctx.conversationId ?? 0);
      const tid = ctx.ticketId ?? `main:${cid}`, runEpoch = ctx.runEpoch ?? 1;
      const stageForUser = act === "screen" && args.stage_for_user === true;
      const check = async () => {
        await port.assertActive?.(ctx, deviceId, allowPaused);
        ctx.signal?.throwIfAborted();
      };
      await check();
      const now = Date.now(), hubId = port.hubId();
      const run = [hubId, tid, cid, runEpoch, ctx.envId, ctx.runId], callId = ctx.callId || randomUUID();
      const key = sha([...run, callId]);
      const fingerprint = canonicalFingerprint([...run, deviceId, act, actionArgs, stageForUser]);
      const calls = ctx.androidCalls;
      const prior = calls?.get(key);
      if (prior && prior.fingerprint !== fingerprint) fail("android_intent_changed", "Android 操作意图已改变，不能复用旧调用。");
      // A reconnect may change the session or retry with a new request number.
      // Preserve unresolved effects across both changes, but let clients inspect
      // the device and perform unrelated actions during the same run.
      const writeRequest = mutating || stageForUser
        ? sha([...run, deviceId, P.androidMcpRequestDigest(callId) ?? callId]) : undefined;
      if (calls && writeRequest && !prior) for (const other of calls.values()) {
        if (other.writeRequest && (other.uncertain || other.pending || other.running) &&
            (other.writeRequest === writeRequest || other.fingerprint === fingerprint)) {
          fail("android_outcome_unknown", "Android 操作结果不明，请先核对设备状态。");
        }
      }
      const intent: AndroidIntent = prior ?? { fingerprint, writeRequest, deadline: now + 120_000 };
      if (intent.deadline <= now) fail("android_intent_expired", "Android 操作已超过原始期限，请先核对设备状态。");
      if (intent.uncertain) fail("android_outcome_unknown", "Android 操作结果不明，请先核对设备状态。");
      if (intent.pending) return intent.pending;
      const req: P.AndroidRequest = {
        version: 1, hubId, deviceId, ticketId: tid, conversationId: cid, runEpoch,
        operationId: `android-${sha([key, deviceId, act, stageForUser])}`,
        action: act, args: actionArgs, deadline: intent.deadline,
      };
      if (!P.isAndroidRequest(req)) fail("invalid_arguments", "Android 请求构建失败。");
      // Mirror the native receipt limit. Evicting a live intent could extend its deadline.
      if (!prior && calls && calls.size >= 1024) fail("android_intent_limit", "本轮手机操作已达上限。");
      calls?.set(key, intent);
      let staging = false;
      const send = async () => {
        if (act === "notify") {
          let allowed = false;
          if (!intent.silenced) {
            try {
              if (port.prepareDeviceAlert) {
                const permit = intent.alertPermit ??= await port.prepareDeviceAlert({
                  eventId: req.operationId, target: deviceId, kind: "android_notify",
                  text: [actionArgs.title, actionArgs.text].filter(Boolean).join("\n").slice(0, 512),
                  createdAt: intent.deadline - 120_000, expiresAt: intent.deadline,
                });
                if (permit?.eventId !== undefined) req.quietEventId = permit.eventId;
                allowed = !!permit && P.isAndroidRequest(req) && await permit.recheck();
              } else {
                allowed = await port.canNotify?.() === true;
              }
            } catch { console.warn("Android notification policy could not be verified."); }
          }
          if (allowed) await check();
          if (!allowed || (intent.alertPermit && !intent.alertPermit.isCurrent())) {
            intent.silenced = true;
            return toJson({ deviceId, ...P.suppressedAndroidNotification(req) });
          }
        }
        const res = await port.execute(deviceId, req, ctx.signal, intent.alertPermit);
        if (!P.isAndroidResult(res, req)) fail("android_receipt_mismatch", "Android 操作回执与当前任务不匹配。");
        if (act === "notify" && res.status === "cancelled" && isRecord(res.data) && res.data.skippedReason === "quiet_hours") {
          intent.silenced = true;
        }
        intent.running = res.status === "running";
        if (res.status === "unknown") intent.uncertain = true;
        await check();
        staging = res.status === "completed" && stageForUser && Boolean(port.resolveAssets);
        const resolved = res.status === "completed" && port.resolveAssets
          ? await port.resolveAssets({ ctx, deviceId, stageForUser, allowPaused }, res) : undefined;
        return toJson(compact({ deviceId, ...res, stagedAssets: resolved?.stagedAssets?.length ? resolved.stagedAssets : undefined }));
      };
      intent.pending = send();
      try { return await intent.pending; }
      catch (err) {
        if (mutating || staging) intent.uncertain = true;
        throw err;
      } finally { delete intent.pending; }
    },

    async skill(ctx, rawArgs) {
      const skills = reqPort(deps.skills, "Skill 服务未启用。");
      const args = assertSafeObject(rawArgs, "skill args"), action = reqStr(args.action, "action");
      const audience: P.SkillAudience = ctx.audience ?? (ctx.ticketId ? "worker" : "chat");
      const limited = !!(ctx.scopedChat || ctx.ticketId);
      if (ctx.scopedChat && !["list", "read", "inspect"].includes(action)) {
        fail("capability_forbidden", "当前会话只能查看适用的技能。");
      }
      if (action === "list") {
        const snap = await skills.snapshot();
        const items = limited && skills.catalog
          ? await skills.catalog(audience, ctx.skillRuntime)
          : limited ? snap.skills.filter((s) => s.enabled && s.audiences.includes(audience)) : snap.skills;
        const scopeFilter = optStr(args.scope);
        const selected = scopeFilter ? items.filter((s) => s.scope === scopeFilter) : items;
        return toJson({ revision: snap.revision, skills: limited ? selected.map(publicSkill) : selected });
      }
      if (action === "read") {
        const id = reqStr(args.id, "id"), resource = optStr(args.resource) ?? "SKILL.md", version = optStr(args.version);
        const content = await skills.read(id, resource, audience, version, ctx.skillRuntime);
        const resources = !ctx.scopedChat && skills.resources && resource === "SKILL.md"
          ? await skills.resources(id, audience, version, ctx.skillRuntime).catch(() => undefined) : undefined;
        return toJson(compact({ id, resource, version, content, resources }));
      }
      if (action === "inspect") {
        const id = reqStr(args.id, "id"), version = optStr(args.version);
        const skill = skills.describe
          ? await skills.describe(id, audience, version, ctx.skillRuntime)
          : (await skills.snapshot()).skills.find((s) => s.id === id);
        if (!skill || (limited && (!skill.enabled || !skill.audiences.includes(audience)))) fail("skill_not_found", `Skill '${id}' 不存在。`);
        const resources = !ctx.scopedChat && skills.resources ? await skills.resources(id, audience, version, ctx.skillRuntime) : undefined;
        return toJson(compact({ skill: limited ? publicSkill(skill) : skill, resources }));
      }
      if (action === "list_bundles" || action === "materialize") {
        const id = optStr(args.id);
        if (action === "materialize" && deps.materializeSkill) return toJson(await deps.materializeSkill(ctx, compact({ id })));
        const bundles: ProjectableSkillBundle[] = ctx.ticketId
          ? await workerSkillBundles(skills, ctx.skillRuntime) : await skills.listProjectableSkillBundles?.() ?? [];
        if (action === "materialize" && id) {
          const content = await skills.read(id, "SKILL.md", audience, optStr(args.version), ctx.skillRuntime);
          return toJson({ id, bundle: bundles.find((b) => b.id === id) ?? null, content });
        }
        return toJson({ bundles: id ? bundles.filter((b) => b.id === id) : bundles });
      }
      if (SKILL_MGMT_ACTIONS.has(action)) {
        if (ctx.scope !== "main" || ctx.ticketId || ctx.readOnly || !ctx.conversationId) fail("capability_forbidden", "仅主对话可以管理 Skill。");
        if (!deps.proposeSkill || action === "import" || action === "update")
          return { status: "manual_review_required", message: "尚未修改 Skill。请在设置页核对具体内容与版本后手动操作。" };
        const request = compact({
          action: action as "enable" | "disable" | "remove" | "rollback", id: reqStr(args.id, "id"),
          audiences: optStrArr(args.audiences) as P.SkillAudience[] | undefined,
          expectedRevision: optNum(args.expected_revision ?? args.expectedRevision),
        });
        const origin = ctx.inputEntryId ? [ctx.inputEntryId, request] : ctx.callId ?? randomUUID();
        return toJson(await deps.proposeSkill(ctx.conversationId, {
          ...request, commandId: "skill-review:" + canonicalFingerprint([ctx.conversationId, origin]),
        }));
      }
      fail("invalid_arguments", `不支持的 skill 操作 '${action}'。`);
    },

    async web(ctx, rawArgs) {
      const search = reqPort(deps.search, "Web 搜索与网页读取服务未启用。");
      const args = assertSafeObject(rawArgs, "web args"), action = reqStr(args.action, "action");
      if (action === "search") {
        const rawMax = args.max_results ?? args.maxResults;
        if (rawMax !== undefined && (typeof rawMax !== "number" || !Number.isSafeInteger(rawMax) || rawMax < 1 || rawMax > 10)) {
          fail("invalid_arguments", "max_results 须为 1 到 10 的整数。");
        }
        const timeRange = optStr(args.time_range ?? args.timeRange);
        if (timeRange !== undefined && !["day", "week", "month", "year"].includes(timeRange)) {
          fail("invalid_arguments", "time_range 仅支持 day/week/month/year。");
        }
        return toJson(await search.search(compact({
          query: reqStr(args.query, "query"), maxResults: rawMax as number | undefined,
          includeDomains: optStrArr(args.include_domains ?? args.includeDomains),
          excludeDomains: optStrArr(args.exclude_domains ?? args.excludeDomains),
          timeRange: timeRange as P.WebSearchInput["timeRange"],
        }), ctx.signal));
      }
      if (action === "fetch") {
        const allowPrivateNetwork = deps.allowPrivateWebFetch?.(ctx) ?? (ctx.executionMode === "trusted");
        const parsed = validatePublicWebUrl(reqStr(args.url, "url"), { allowPrivateNetwork });
        return toJson(await search.fetch(parsed.href, ctx.signal, { allowPrivateNetwork }));
      }
      fail("invalid_arguments", `不支持的 web 操作 '${action}'。`);
    },

    async present(ctx, rawArgs) {
      const handler = reqPort(deps.presentation, "演示与媒体生成能力未启用。");
      const args = assertSafeObject(rawArgs, "present args"), action = reqStr(args.action, "action");
      if (!Object.hasOwn(PRESENT_METHOD_MAP, action)) fail("invalid_arguments", `不支持的 present 操作 '${action}'。`);
      const act = action as PresentAction;
      if (act === "report_progress" && (ctx.scope !== "main" || ctx.topicId !== "root" || ctx.ticketId || !ctx.inputEntryId)) {
        fail("capability_forbidden", "只有当前主会话可以发表进展。");
      }
      if (ctx.readOnly && act !== "inspect_asset" && act !== "media_status") {
        fail("capability_readonly", "当前角色只读，禁止修改展示卡片或生成媒体资产。");
      }
      if (typeof handler === "function") return toJson(await handler(ctx, act, args));
      const specific = handler[PRESENT_METHOD_MAP[act]] as ((c: CapabilityCallContext, a: Record<string, unknown>) => Promise<unknown>) | undefined;
      if (specific) return toJson(await specific.call(handler, ctx, args));
      if (handler.handle) return toJson(await handler.handle(ctx, act, args));
      fail("capability_unavailable", `演示/媒体能力 '${act}' 未启用。`);
    },

    async livingSummary(ctx, rawArgs) {
      const args = assertSafeObject(rawArgs, "livingSummary args"), action = optStr(args.action) ?? "read";
      const reqTicketId = optStr(args.ticket_id ?? args.ticketId);
      // Only the host's verified context can select a summary. A missing worker ticket never implies main.
      if ((ctx.scope !== "main" && ctx.scope !== "worker")
        || (ctx.scope === "worker" && !optStr(ctx.ticketId))
        || (ctx.scope === "main" && ctx.ticketId !== undefined)
        || (ctx.projectId !== undefined && !optStr(ctx.projectId))
        || (reqTicketId && reqTicketId !== ctx.ticketId)) {
        fail("capability_forbidden", "只能访问当前任务所属的 Living Summary。");
      }
      const section = optStr(args.section);
      if (section !== undefined && !["progress", "decisions", "findings", "blockers", "handoff"].includes(section)) {
        fail("invalid_arguments", "section 仅支持 progress/decisions/findings/blockers/handoff。");
      }
      const scope: LivingSummaryReadInput["scope"] = ctx.scope === "main" ? "main" : ctx.projectId ? "worker_project" : "worker_ephemeral";
      const target: LivingSummaryReadInput = compact({
        scope, projectId: scope === "worker_ephemeral" ? undefined : ctx.projectId, ticketId: ctx.ticketId, conversationId: ctx.conversationId,
      });
      if (action === "read") {
        if (scope === "worker_ephemeral") return { scope, summary: "" };
        const readFn = reqPort(deps.readLivingSummary, "Living Summary 读取端口未启用。");
        return toJson(compact({ scope, projectId: target.projectId, summary: (await readFn(target, ctx)) ?? "" }));
      }
      if (action === "update" || action === "append") {
        if (ctx.readOnly || scope === "worker_ephemeral" || !deps.writeLivingSummary) {
          fail("living_summary_readonly", "Living Summary 在当前上下文为只读，请通过 kulo_task_report 的 proposed_facts 字段提交新事实。");
        }
        const summary = reqStr(args.summary, "summary");
        if (summary.length > 16_000) fail("invalid_arguments", "summary 长度超出限制。");
        return toJson(await deps.writeLivingSummary(compact({
          ...target, action: action as "update" | "append", summary, section,
        }), ctx));
      }
      fail("invalid_arguments", `不支持的 livingSummary 操作 '${action}'。`);
    },
  };
}
