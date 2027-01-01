import { AgentDoc, defineExtension, type ConversationId, type Extension, type ToolRegistration, type Tx } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { requestsChatAttachment } from "./attachment-request.js";
import { kset } from "./capability-helpers.js";
import { strEnum, toolObj } from "./core/tool-helpers.js";
import { executionToolNames } from "./execution-capabilities.js";
import { compact, isRecord, readNonEmptyString as nonEmpty } from "./core/validation.js";

export type ToolSurfaceAudience = "chat" | "settings" | "computer-worker" | "computer-subagent" | "android-worker" | "android-subagent";
export type ToolSurfaceTier = "resident" | "event" | "deferred";
export type ToolSurfaceScope = "global" | "window";

export interface ToolSurfaceRuntimeState {
  audience: ToolSurfaceAudience; isRootTopic?: boolean;
  memoryEnabled: boolean; sharedMemoryEnabled: boolean;
  ttsEnabled: boolean; webSearchAvailable: boolean; customizationEnabled: boolean;
  deviceInviteAvailable: boolean; computerUseBrowserEnabled?: boolean; computerUseDesktopEnabled?: boolean; artifactPreviewEnabled?: boolean;
  executionTrustMode?: P.ExecutionTrustMode; readOnly?: boolean; allowSubagents?: boolean; hasScratch?: boolean;
  settingsModule?: P.SettingsAssistantModule; settingsActive?: boolean;
  hasStagedDeviceJoin?: boolean; assistantActive?: boolean; androidTargets?: readonly P.EnvNodeDescriptor[];
}
export interface ClassifyToolActionInput {
  name: string; args?: Record<string, unknown>; status?: P.ToolActionStatus;
  redactText?: (text: string) => string; resolveConnectionLabel?: (connectionId: string) => string | undefined;
}
export interface FinalizeToolActionMetaInput {
  name: string; isError: boolean; content?: ReadonlyArray<{ type?: string; text?: string }>;
  details?: unknown; redactText?: (text: string) => string;
}
interface ActionResult { category: P.ToolActionCategory; labelKey: string; targetLabel?: string }
interface ActionCtx {
  args?: Record<string, unknown>; action?: string;
  redact: (t: string) => string; safe: (v: unknown) => string | undefined;
  connLabel?: (id: string) => string | undefined;
}
type TargetKind = "path" | "file" | "url" | "query" | "id" | "conn" | { literal: string };
interface ActionSpec {
  category?: P.ToolActionCategory; labelKey?: string; target?: TargetKind;
  privateResult?: boolean; classify?: (ctx: ActionCtx) => ActionResult;
}
export interface ToolSurfaceEntry {
  name: string; audiences: readonly ToolSurfaceAudience[]; tier: ToolSurfaceTier;
  tierFor?: (s: ToolSurfaceRuntimeState) => ToolSurfaceTier;
  scope: ToolSurfaceScope; windowGuard?: (s: ToolSurfaceRuntimeState) => boolean;
  requires?: (s: ToolSurfaceRuntimeState) => boolean;
  settingsKeywords?: string; preloadModules?: readonly P.SettingsAssistantModule[]; action?: ActionSpec;
}
export const ANDROID_HIGH_RISK_PERMISSIONS: Readonly<Record<string, string>> = {
  android_shell: "shell",
};

type Aud = readonly ToolSurfaceAudience[];
type S = ToolSurfaceRuntimeState;
type Mod = P.SettingsAssistantModule;
const O: Aud = ["chat", "settings"], C: Aud = ["computer-worker", "computer-subagent"], A: Aud = ["android-worker", "android-subagent"];
const CC: Aud = ["chat", ...C], OC: Aud = [...O, ...C], ALL: Aud = [...OC, ...A];
const PAR: Aud = ["computer-worker", "android-worker"], WIN: Aud = ["settings"], CH: Aud = ["chat"];
const R = "resident" as const, D = "deferred" as const, E = "event" as const;

const isComp = (a: ToolSurfaceAudience) => a === "computer-worker" || a === "computer-subagent";
const memG = (s: S) => Boolean(isComp(s.audience) ? s.sharedMemoryEnabled : s.memoryEnabled);
const trust = (s: S) => s.audience !== "chat" || s.executionTrustMode === "trusted";
const dSet = (s: S): ToolSurfaceTier => (s.audience === "settings" ? D : R);
const rSet = (s: S): ToolSurfaceTier => (s.audience === "settings" ? R : D);
const rOn = (...ms: Mod[]) => (s: S): ToolSurfaceTier => s.audience === "settings" && Boolean(s.settingsModule && ms.includes(s.settingsModule)) ? R : D;
const dUn = (...ms: Mod[]) => (s: S): ToolSurfaceTier => s.audience === "settings" && (!s.settingsModule || !ms.includes(s.settingsModule)) ? D : R;

const S_BB = kset("devices snapshot screenshot get-url get_url get-text get_text read read_all");
const S_BW = kset("click click_xy fill type set-value press select hover upload tabs navigate open scroll back forward close request_user");
const S_LR = kset("list_chats read_chat search_messages");
const S_SR = kset("status emails search thread events");
const S_HR = kset("status entities migration_guide list_automations get_automation get_traces get_history");
const S_HC = kset("propose_action propose_automation propose_delete_automation");
const S_LR_LIFE = kset("health_status health_profile_get health_digest health_baselines health_training_logs health_summary health_trends health_sleep health_sleep_stages health_workouts health_workout_detail health_timeseries ha_status ha_entities ha_list_automations ha_get_automation ha_get_traces ha_get_history");
const S_LC_LIFE = kset("ha_propose_action ha_propose_automation ha_propose_delete_automation");
const S_ANDROID_BY_ACT = new Map<string, P.AndroidToolDefinition>(P.ANDROID_TOOL_CATALOG.map((item) => [item.action, item]));
const S_CF = kset("awaiting_user_confirmation awaiting_user_decision awaiting_orchestrator_decision awaiting_user_handoff awaiting_confirm pending_confirmation");

function clip(raw: string | undefined, redact: (t: string) => string, max: number) {
  if (!raw) return undefined;
  const clean = P.redactSensitiveText(redact(raw)).replace(/[\r\n\t]+/g, " ").replace(/[\x00-\x1f\x7f]/g, "").replace(/\s+/g, " ").trim();
  return !clean ? undefined : clean.length <= max ? clean : `${clean.slice(0, Math.max(1, max - 1)).trimEnd()}…`;
}

export function extractSafeHostname(rawUrl: unknown, redact: (t: string) => string = P.redactSensitiveText): string | undefined {
  const val = nonEmpty(rawUrl);
  if (!val) return undefined;
  try {
    const u = new URL(val);
    return (u.protocol === "http:" || u.protocol === "https:") && u.hostname.trim() ? clip(u.hostname.trim().toLowerCase(), redact, 60) : undefined;
  } catch {
    return undefined;
  }
}

function baseName(raw: unknown, redact: (t: string) => string) {
  const val = nonEmpty(raw);
  if (!val) return undefined;
  const clean = P.redactSensitiveText(redact(val));
  return clip(clean.split(/[\\/]/).filter(Boolean).at(-1) ?? clean, redact, 60);
}

const ar = (category: P.ToolActionCategory, labelKey: string, targetLabel?: string): ActionResult =>
  ({ category, labelKey, ...(targetLabel ? { targetLabel } : {}) });
const withArgs = (fb: string, fn: (c: ActionCtx & { args: Record<string, unknown> }) => ActionResult): ActionSpec => ({
  classify: (c) => (c.args ? fn(c as ActionCtx & { args: Record<string, unknown> }) : ar("other", fb)),
});

const BY_ACT: Record<string, ActionSpec> = {
  host: { classify: ({ args, action, safe }) => action === "inspect" ? ar("other", "kulo_host_action_inspect") : ar("write", "kulo_host_action", args ? safe(args.summary) : undefined) },
  lark: withArgs("kulo_lark_bridge", ({ args, action, safe }) => {
    const p = nonEmpty(args.profile), lbl = p && p !== "default" ? safe(p) : undefined;
    if (action && S_LR.has(action)) return ar("read", `lark_${action}`, lbl);
    if (action === "propose_reply") return ar("confirm", "lark_propose_reply", lbl);
    if (action === "configure" || action === "sync_now") return ar("write", `lark_${action}`);
    return ar("write", "kulo_lark_bridge", lbl);
  }),
  browser: withArgs("kulo_browser", ({ args, action, redact }) => {
    const host = extractSafeHostname(args.url, redact);
    if (action === "request_user") return ar("confirm", "browser_interact", host);
    if (action === "tabs" && args.tab_op === "list") return ar("read", "browser_observe", host);
    if (action && (action === "status" || S_BB.has(action))) return ar("read", "browser_observe", host);
    if (action === "batch") {
      const ok = Array.isArray(args.steps) && args.steps.length > 0 && args.steps.every((x) => isRecord(x) && typeof x.action === "string" && S_BB.has(x.action));
      return ar(ok ? "read" : "write", ok ? "browser_observe" : "browser_interact");
    }
    return ar("write", action && S_BW.has(action) ? "browser_interact" : "kulo_browser", host);
  }),
  desktop: withArgs("kulo_desktop", ({ args, action, safe }) => {
    if (action === "request_user") return ar("confirm", "kulo_desktop", safe(args.app));
    const rd = action === "snapshot" || action === "status" || action === "devices";
    return ar(rd ? "read" : "write", rd ? "desktop_observe" : "kulo_desktop", safe(args.app));
  }),
  conn: withArgs("connection_use", ({ args, action, safe, connLabel }) => {
    const id = nonEmpty(args.connection_id), lbl = id ? safe(connLabel?.(id)) : undefined;
    const op = nonEmpty(args.operation), m = nonEmpty(args.method)?.toUpperCase();
    const rd = (op === "mcp" && action === "list_tools") || (op === "http" && (!m || m === "GET" || m === "HEAD"));
    return ar(rd ? "read" : "write", rd ? "connection_read" : "connection_use", lbl);
  }),
  spark: withArgs("kulo_spark_mail", ({ action }) =>
    action && S_SR.has(action) ? ar("read", "spark_mail_read") : action === "propose_draft" ? ar("confirm", "spark_mail_propose_draft") : ar("write", "kulo_spark_mail")),
  ha: withArgs("kulo_home_assistant", ({ args, action, safe }) =>
    action && S_HR.has(action) ? ar("read", "home_assistant_read", safe(args.area ?? args.domain))
      : action && S_HC.has(action) ? ar("confirm", "home_assistant_confirm", safe(args.title ?? args.domain))
        : ar("write", "home_assistant_write", safe(args.domain))),
  watch: withArgs("assistant_watch_write", ({ action }) => ar(action === "list" ? "read" : "write", action === "list" ? "assistant_watch_read" : "assistant_watch_write")),
  media: { classify: ({ args, action }) => args && (action === "list" || action === "status" || action === "inspect") ? ar("read", "kulo_inspect_asset") : ar("write", "generic_action") },
};

const SYNTH: Readonly<Record<string, ActionSpec>> = {
  kulo_memory: {
    privateResult: true,
    classify: ({ action }) =>
      action === "recall" ? ar("read", "memory_recall") : action === "history_search" ? ar("read", "kulo_history_search")
        : action === "history_read" || action === "history_recent" ? ar("read", "kulo_history_read")
        : action === "retain" ? ar("write", "memory_retain") : action === "forget" ? ar("write", "memory_forget") : ar("other", "memory_access"),
  },
  kulo_tasks: {
    classify: ({ action }) =>
      action === "stop" ? ar("write", "kulo_stop")
        : action === "steer" || action === "transfer" ? ar("write", "kulo_steer")
        : action === "approve_permission" ? ar("confirm", "kulo_external_permission")
        : action === "decide_host_action" ? ar("confirm", "kulo_host_action_decide")
        : action === "apply" ? ar("confirm", "kulo_apply_staged_changes")
        : action === "diff" ? ar("read", "kulo_inspect_staged_diff")
        : action === "inspect" ? ar("read", "kulo_inspect")
        : ar(action === "status" || action === "conversation" || action === "members" || action === "environment" ? "read" : "other", "kulo_status"),
  },
  kulo_messages: {
    classify: ({ action }) =>
      action === "lark_propose_reply" || action === "spark_propose_draft"
        ? ar("confirm", "kulo_assistant_digests")
        : action === "lark_sync"
          ? ar("write", "kulo_assistant_digests")
          : ar("read", "kulo_assistant_digests"),
  },
  kulo_schedule: {
    classify: ({ action }) =>
      action === "checkin_list" || action === "watch_list" || action === "plan_list" || action === "plan_history" || action === "prefs_read"
        ? ar("read", "assistant_watch_read")
        : action === "plan_create" || action === "plan_change" || action === "plan_pause_until"
          ? ar("confirm", "assistant_watch_write")
          : ar("write", "assistant_watch_write"),
  },
  kulo_life: {
    classify: ({ action }) =>
      action && S_LR_LIFE.has(action)
        ? ar("read", "kulo_life")
        : action && S_LC_LIFE.has(action)
          ? ar("confirm", "kulo_life")
          : ar("write", "kulo_life"),
  },
  kulo_android: {
    classify: ({ action, args }) => {
      if (action === "list_devices") return ar("read", "kulo_android");
      const def = action ? S_ANDROID_BY_ACT.get(action) : undefined;
      if (def) {
        let opArgs: Record<string, unknown> | undefined = args;
        if (typeof args?.args_json === "string") {
          try {
            const parsed = JSON.parse(args.args_json);
            if (isRecord(parsed)) opArgs = parsed;
          } catch { /* fall back to default action policy */ }
        }
        const mutating = opArgs && P.isAndroidArgs(def.action, opArgs)
          ? P.androidOperationPolicy(def.action, opArgs).mutating
          : (() => {
              const op = opArgs?.[def.permissionSelector ?? "operation"];
              if (typeof op === "string" && def.readOnlyOperations?.includes(op)) return false;
              return def.mutating;
            })();
        return ar(mutating ? "write" : "read", "kulo_android");
      }
      return ar("write", "kulo_android");
    },
  },
  kulo_skill: {
    classify: ({ action }) =>
      action === "read" || action === "list" || action === "inspect" || action === "list_bundles"
        ? ar("read", "kulo_skill")
        : ar("write", "kulo_skill"),
  },
  kulo_web: {
    classify: ({ action, args, safe }) =>
      action === "fetch" || action === "read"
        ? ar("read", "web_fetch", safe(args?.url))
        : ar("read", "web_search", safe(args?.query)),
  },
  kulo_present: withArgs("kulo_ui_show", ({ action }) =>
    action === "inspect_asset" || action === "media_status"
      ? ar("read", "kulo_inspect_asset")
      : ar("write", action === "report_progress" ? "kulo_report" : "kulo_ui_show")),
  kulo_task_context: { category: "read", labelKey: "kulo_task_context" },
  kulo_task_report: { category: "write", labelKey: "kulo_report" },
  kulo_agents: { category: "read", labelKey: "kulo_agents" },
  kulo_request_collaboration: { category: "write", labelKey: "kulo_request_collaboration" },
  kulo_child_task: { category: "read", labelKey: "kulo_inspect" },
  kulo_memory_ingest: { category: "write", labelKey: "memory_retain", privateResult: true },
  kulo_living_summary: {
    classify: ({ action }) => ar(action === "update" || action === "append" ? "write" : "read", "kulo_living_summary"),
  },
  kulo_collab_call: { category: "write", labelKey: "kulo_collab_call" },
};

const ACT: Record<string, ActionSpec> = {
  r: { category: "read" }, w: { category: "write" }, c: { category: "confirm" },
  sr: { category: "read", labelKey: "kulo_settings_read" }, sw: { category: "write", labelKey: "kulo_settings_update" },
  sc: { category: "confirm", labelKey: "kulo_settings_update" }, mr: { category: "read", labelKey: "memory_recall" },
  mw: { category: "write", labelKey: "memory_retain" }, mf: { category: "write", labelKey: "memory_forget" },
  mrp: { category: "read", labelKey: "memory_recall", privateResult: true }, mwp: { category: "write", labelKey: "memory_retain", privateResult: true },
  pr: { category: "read", labelKey: "kulo_projects_read" }, pw: { category: "write", labelKey: "kulo_projects_write" },
};
type ActRef = keyof typeof ACT | ActionSpec;
type Opts = Partial<Omit<ToolSurfaceEntry, "name" | "audiences" | "tier" | "action">>;
const pfx = (pre: string, words: string) => words.split(" ").map((w) => pre + w);
const t = (name: string, audiences: Aud, tier: ToolSurfaceTier, act?: ActRef, opts?: Opts): ToolSurfaceEntry => ({
  name, audiences, tier, scope: "global", ...(act ? { action: typeof act === "string" ? ACT[act] : act } : {}), ...opts,
});
const g = (names: readonly string[], aud: Aud, tier: ToolSurfaceTier, act?: ActRef, opts?: Opts) => names.map((n) => t(n, aud, tier, act, opts));
const win = (guard: (s: S) => boolean, tier: ToolSurfaceTier, m: { r?: string[]; w?: string[]; c?: string[]; p?: string[] }) => [
  ...g(m.r ?? [], WIN, tier, "sr", { scope: "window", windowGuard: guard }),
  ...g(m.w ?? [], WIN, tier, "sw", { scope: "window", windowGuard: guard }),
  ...g(m.c ?? [], WIN, tier, "sc", { scope: "window", windowGuard: guard }),
  ...g(m.p ?? [], WIN, tier, undefined, { scope: "window", windowGuard: guard }),
];

const TD: Opts = { tierFor: dSet }, TR: Opts = { tierFor: rSet }, TI: Opts = { tierFor: rOn("identity") };
const TC: Opts = { tierFor: rOn("connections") }, TM: Opts = { tierFor: rOn("connections", "models") };
const kw = (settingsKeywords: string, extra?: Opts): Opts => ({ ...TD, settingsKeywords, ...extra });
const od = (name: string, act?: ActRef, opts?: Opts) => t(name, O, D, act, opts);
const unConn = dUn("connections"), unSched = dUn("schedules"), MEM: Opts = { requires: memG };

const CORE_TOOLS: readonly ToolSurfaceEntry[] = [
  t("kulo_batch_read", CH, D, { category: "read", labelKey: "kulo_inspect_asset", privateResult: true }),
  t("kulo_tool_output_read", CC, R, { category: "read", labelKey: "kulo_inspect_asset" }),
  t("read", OC, R, { category: "read", target: "path" }, TD),
  ...g(["write", "edit"], CC, R, { category: "write", target: "path" }),
  t("bash", CC, R, "w"), t("tool_search", ALL, R, "r"),
  t("web_fetch", OC, R, { category: "read", target: "url" }, kw("抓取网页 读取链接 URL", { preloadModules: ["capabilities", "models"] })),
  t("web_search", OC, R, { category: "read", target: "query" }, kw("联网搜索 网页查询", { requires: (s) => s.webSearchAvailable })),
  t("kulo_dispatch", CH, R, "w"),
  t("kulo_watch", CH, D, { category: "write", labelKey: "generic_action" }),
  t("kulo_status", O, R, "r", { tierFor: unSched, settingsKeywords: "查看工单状态 当前时间 定时队列", preloadModules: ["schedules"] }),
  t("kulo_steer", O, R, "w", kw("催办工单 补充指令 回复问题")),
  t("kulo_stop", O, R, "w", { tierFor: unSched, settingsKeywords: "停止工单 终止任务" }),
  od("kulo_inspect", "r"), od("kulo_close", "w"), t("kulo_task_board", CH, D, "r"),
  ...g(pfx("kulo_", "external_permission ticket_ask_user host_action_decide connection_decide"), O, E, "c"),
  t("kulo_inspect_staged_diff", O, E, "r"), t("kulo_apply_staged_changes", O, E, "c"),
  od("kulo_soul_read", "r", TI), od("kulo_soul_propose", "c", TI), od("kulo_proactive_preferences_read", "r", TI), od("kulo_proactive_preferences_write", undefined, TI),
  od("kulo_memory_forget", "mf", TI),
  od("kulo_expression"), t("kulo_device_invite", CH, D, undefined, { requires: (s) => s.deviceInviteAvailable }),
  t("kulo_report", PAR, R),
  t("kulo_artifact", ["computer-worker"], D, { category: "read", labelKey: "kulo_inspect_asset", privateResult: true },
    { requires: s => s.artifactPreviewEnabled === true && !s.readOnly }),
  t("kulo_report_progress", CH, D, { category: "write", labelKey: "kulo_report", privateResult: true }),
  t("kulo_subagent", PAR, R, undefined, { requires: (s) => Boolean(s.allowSubagents) }),
  t("kulo_browser", CC, D, BY_ACT.browser, { requires: (s) => s.computerUseBrowserEnabled !== false }),
  t("kulo_desktop", CC, D, BY_ACT.desktop, { requires: (s) => trust(s) && s.computerUseDesktopEnabled !== false }),
  t("kulo_ui_show", O, R, "w"), od("kulo_ui_update", "w"), t("kulo_ui_diagram", CH, D, "w"),
  t("kulo_publish_asset", OC, E, { category: "write", target: "file" }, { tierFor: (s) => (s.audience === "chat" || isComp(s.audience) ? D : E) }),
  t("kulo_inspect_asset", O, R, "r", kw("查看附件 检查图片 预览产物 审查素材")),
  t("kulo_skill_read", ALL, R, { category: "read", target: "id" }),
  t("kulo_skill_materialize", C, D, undefined, { requires: s => s.hasScratch !== false }),
  ...g(pfx("kulo_project", "s _conversations _history"), O, D, "pr"),
  ...g([...pfx("kulo_project_", "create update delete restore"), ...pfx("kulo_conversation_", "rename move restore")], O, D, "pw"),
  t("kulo_history_search", O, R, { category: "read", target: "query" }, kw("搜索聊天记录 查找历史对话 以前说过的话 回忆原文")),
  t("kulo_history_read", O, R, "r", kw("读取历史原文 查看旧消息详情")),
  t("kulo_host_action", OC, D, BY_ACT.host, { settingsKeywords: "本机诊断 进程列表 监听端口 宿主机排查 路径检查" }),
  t("kulo_connections", OC, D, "r", { tierFor: rOn("connections", "machines") }),
  t("kulo_connection_use", OC, D, BY_ACT.conn),
  t("kulo_connection_request", ["computer-worker"], D, { category: "confirm", target: "conn" }),
  od("kulo_connection_grant"), od("kulo_connection_describe", undefined, TC),
  t("kulo_media_capabilities", OC, D, "sr"), t("kulo_generate_image", OC, D, "w"),
  t("kulo_media_job", OC, D, BY_ACT.media),
  t("kulo_synthesize_speech", OC, D, "w", { requires: (s) => s.ttsEnabled && !s.readOnly }),
  t("kulo_memory_retain", OC, R, "mwp", kw("保存记忆 写入内置长期记忆", MEM)),
  t("kulo_memory_recall", OC, R, "mrp", kw("回忆 检索内置长期记忆", MEM)),
  od("kulo_customization", { classify: ({ action }) => action === "status" || action === "trial_status" || action === "source_status" || action === "read" || action === "source"
    ? ar("read", "kulo_settings_read") : ar(!action || ["validate", "withdraw", "trial", "source_apply", "source_restore"].includes(action) ? "confirm" : "write", "kulo_settings_update") },
    { requires: (s) => s.customizationEnabled }),
  od("kulo_official_update", "sr", { requires: (s) => s.customizationEnabled }),
  od("kulo_settings_read", "sr", TR), od("kulo_settings_update", "sc", { tierFor: rOn("models", "workers", "identity") }),
  od("kulo_local_model_register", "sc"), od("kulo_settings_navigate", undefined, TR),
  od("kulo_settings_appearance", "sw", { tierFor: rOn("appearance") }),
  t("kulo_connection_prepare", WIN, D, undefined, { scope: "window", ...TC }),
  t("kulo_settings_remove_connection", WIN, D, undefined, { scope: "window", tierFor: rOn("models") }),
  ...win((s) => s.settingsModule === "models", R, {
    r: ["kulo_model_metadata_lookup", "kulo_model_configuration_read"], w: ["kulo_model_configuration_update"],
    c: ["kulo_model_calibrate"], p: ["kulo_model_configuration_prepare", "kulo_model_configuration_discover"],
  }),
  ...win((s) => s.settingsModule === "workers" && s.settingsActive === true, R, {
    r: ["kulo_agent_configuration_scan"], c: ["kulo_agent_configuration_connect"],
  }),
  ...win((s) => s.settingsModule === "capabilities", R, { r: ["kulo_capabilities_read"], c: ["kulo_capability_configure"], p: ["kulo_image_draft"] }),
  ...win((s) => s.settingsModule === "capabilities", D, {
    c: ["kulo_capability_manage", "kulo_skill_manage", "kulo_image_models_import", "kulo_image_routing"],
    p: pfx("kulo_", "image_models_discover capability_input"),
  }),
  ...win((s) => s.settingsModule === "appearance", R, { c: ["kulo_appearance_propose"] }),
  ...win((s) => s.settingsModule === "machines" || Boolean(s.hasStagedDeviceJoin), R, { p: pfx("kulo_devices_", "manage ssh_add join leave") }),
  ...g(["kulo_assistant_digests", "kulo_assistant_event_read"], CH, D, "r", { requires: (s) => Boolean(s.assistantActive) }),
  ...g(["kulo_assistant_watch", "kulo_main_checkin"], CH, D, BY_ACT.watch),
  t("kulo_service", ["chat", "computer-worker"], R, { category: "confirm", labelKey: "assistant_watch_write" }),
  t("kulo_evolve", CH, R, { category: "confirm", labelKey: "assistant_watch_write" }),
  t("kulo_apple_health", CH, R, { category: "read", labelKey: "connection_read", target: { literal: "Apple Health" }, privateResult: true }),
  t("kulo_health_write", CH, D, { category: "write", privateResult: true }),
  od("kulo_assistant_read", "r", TM), od("kulo_assistant_configure", "w", TM), t("kulo_spark_mail", CH, D, BY_ACT.spark),
  t("kulo_home_assistant", CH, R, BY_ACT.ha),
  t("kulo_lark_bridge", O, R, BY_ACT.lark, { tierFor: unConn, settingsKeywords: "飞书 Lark 飞书消息 群聊 私聊", preloadModules: ["connections"] }),
];

const hasGrant = (targets: readonly P.EnvNodeDescriptor[] | undefined, grant: string, action: string) =>
  Boolean(targets?.some(({ android }) => {
    if (!android?.enabled || !Array.isArray(android.grants) || !android.grants.includes(grant as never)) return false;
    const cap = android.capabilities?.find((e) => e.action === action);
    return cap ? cap.available !== false : true;
  }));

export const TOOL_SURFACE_ENTRIES: readonly ToolSurfaceEntry[] = [
  ...CORE_TOOLS,
  ...P.ANDROID_TOOL_CATALOG.map((item) => {
    const hr = ANDROID_HIGH_RISK_PERMISSIONS[item.name], init = (P.ANDROID_INITIAL_TOOLS as readonly string[]).includes(item.name);
    return t(item.name, [...A, ...C], init ? R : D, undefined, {
      tierFor: (s) => (s.audience === "android-worker" || s.audience === "android-subagent") && init && (!s.readOnly || !item.mutating) ? R : D,
      requires: (s) => (isComp(s.audience) && !s.androidTargets?.length ? false : hr ? hasGrant(s.androidTargets, hr, item.action) : true),
    });
  }),
];

export const TOOL_SURFACE_BY_NAME: ReadonlyMap<string, ToolSurfaceEntry> = (() => {
  const map = new Map<string, ToolSurfaceEntry>();
  for (const e of TOOL_SURFACE_ENTRIES) {
    if (map.has(e.name)) throw new Error(`Duplicate tool surface metadata entry: '${e.name}'`);
    map.set(e.name, e);
  }
  return map;
})();

function reqEntry(n: string): ToolSurfaceEntry {
  const found = TOOL_SURFACE_BY_NAME.get(n);
  if (!found) throw new Error(`Unregistered tool '${n}' is missing from TOOL_SURFACE_BY_NAME.`);
  return found;
}

export function assertUniqueExtensionTools(extensions: readonly { name: string; tools?: readonly ToolRegistration[] }[]): void {
  const owners = new Map<string, string>();
  for (const ext of extensions) {
    for (const tool of ext.tools ?? []) {
      const prior = owners.get(tool.name);
      if (prior && prior !== ext.name) throw new Error(`Duplicate tool registration '${tool.name}' across extensions '${prior}' and '${ext.name}'.`);
      owners.set(tool.name, ext.name);
    }
  }
}

/** Reuse the registered tools, without inheriting the main conversation's hooks. */
export function collectExecutionTools(extensions: readonly Pick<Extension, "tools">[]): readonly ToolRegistration[] {
  const tools = new Map<string, ToolRegistration>();
  for (const ext of extensions) for (const tool of ext.tools ?? []) {
    if (!executionToolNames.has(tool.name)) continue;
    if (tools.has(tool.name)) throw new Error(`Duplicate execution tool '${tool.name}'.`);
    const entry = reqEntry(tool.name);
    if (!entry.audiences.includes("computer-worker") || (entry.tier === D) !== Boolean(tool.deferred)) {
      throw new Error(`Inconsistent execution tool surface for '${tool.name}'.`);
    }
    tools.set(tool.name, tool);
  }
  for (const name of executionToolNames) {
    if (!tools.has(name)) throw new Error(`Missing execution tool '${name}'.`);
  }
  return [...tools.values()];
}

export function isToolSurfaceAllowed(name: string, state: S): boolean {
  const e = reqEntry(name);
  if (!e.audiences.includes(state.audience)) return false;
  if (e.scope === "window" && (state.audience !== "settings" || (e.windowGuard && !e.windowGuard(state)))) return false;
  return !e.requires || e.requires(state);
}

export function resolveToolTier(name: string, state: S): ToolSurfaceTier {
  const e = reqEntry(name);
  return e.tierFor ? e.tierFor(state) : e.tier;
}

export function resolveSurfaceTools(tools: readonly ToolRegistration[], state: S): ToolRegistration[] {
  const seen = new Set<string>();
  return tools.filter((x) => {
    if (seen.has(x.name)) return false;
    seen.add(x.name);
    return isToolSurfaceAllowed(x.name, state);
  });
}

export const createSettingsTierExtension = () => defineExtension({
  name: "kulo-settings-tier",
  wraps: [
    { kind: "tool", tool: "read", wrap: (x: ToolRegistration): ToolRegistration => ({ ...x, deferred: true }) },
    ...TOOL_SURFACE_ENTRIES.filter((e) => e.settingsKeywords).map(({ name, settingsKeywords }) => ({
      kind: "tool" as const,
      tool: name,
      wrap: (x: ToolRegistration): ToolRegistration => ({
        ...x, deferred: true,
        ...(name === "kulo_lark_bridge"
          ? { parameters: toolObj({ action: strEnum(["status"]) }), description: "Check whether Lark / 飞书 is managed in Connections." }
          : { description: x.description.includes(settingsKeywords!) ? x.description : `${x.description} (${settingsKeywords!})` }),
      }),
    })),
    ...["kulo_settings_read", "kulo_settings_navigate"].map((tool) => ({
      kind: "tool" as const, tool, wrap: ({ deferred: _d, ...res }: ToolRegistration): ToolRegistration => res,
    })),
  ],
});

export function resolveSettingsPreloadedTools(state: S): string[] {
  if (state.audience !== "settings") return [];
  return TOOL_SURFACE_ENTRIES.filter((e) =>
    e.name !== "kulo_settings_read" && e.name !== "kulo_settings_navigate" && isToolSurfaceAllowed(e.name, state)
    && ((resolveToolTier(e.name, state) === R && e.tier !== R) || Boolean(state.settingsModule && e.preloadModules?.includes(state.settingsModule))),
  ).map((e) => e.name);
}

export function filterDeferredLoadableTools(deferred: readonly Pick<ToolRegistration, "name">[], cands: readonly string[]) {
  const ok = new Set(deferred.map((x) => x.name));
  return cands.filter((n) => ok.has(n));
}

export async function resolveDeferredAddTools<Ctx>(
  api: { agent?: (c: Ctx) => Promise<{ deferred: readonly Pick<ToolRegistration, "name">[] }> } | undefined,
  ctx: Ctx, cands: readonly string[],
): Promise<string[]> {
  return api && typeof api.agent === "function" ? filterDeferredLoadableTools((await api.agent(ctx)).deferred, cands) : [];
}

// Preload the deferred publisher for a file request only. The tool still checks
// the caller, file ownership and project grant before attaching anything.
export function wantsChatAttachment(text: string): boolean {
  if (requestsChatAttachment(text)) return true;
  const content = text.slice(0, 4_000);
  return /(?:文件|文档|报告|附件|表格|演示稿|幻灯片|网页|压缩包|html?|pdf|docx?|xlsx?|pptx?|csv|zip|markdown|\b(?:file|report|document|spreadsheet|slides|attachment)s?\b)/iu.test(content)
    && /(?:导出|生成|整理|做成?|写成?|交付|给我|发我|发送|提供|下载|附上|打包|\b(?:create|make|export|send|share|attach|deliver|generate|save|write|download)\b)/iu.test(content);
}

export async function injectEventToolsInTx(tx: Tx, conversationId: ConversationId | number, names: readonly string[]): Promise<void> {
  if (!names.length) return;
  const agent = await tx.doc(AgentDoc, conversationId as ConversationId), mt = agent.modelTools;
  if (Array.isArray(mt)) {
    const added = names.filter((n) => !mt.includes(n));
    if (added.length) agent.modelTools = [...mt, ...added];
    return;
  }
  const remove = (mt?.remove ?? []).filter((n) => !names.includes(n)), add = [...(mt?.add ?? [])];
  const added = names.filter((n) => !add.includes(n));
  if (added.length || remove.length !== (mt?.remove?.length ?? 0)) {
    agent.modelTools = compact({ remove: remove.length ? remove : undefined, add: [...add, ...added] });
  }
}

export async function pruneIdleDeferredToolsInTx(tx: Tx, conversationId: ConversationId | number, retained: ReadonlySet<string>): Promise<string[]> {
  const agent = await tx.doc(AgentDoc, conversationId as ConversationId), mt = agent.modelTools;
  if (!mt || Array.isArray(mt) || !mt.add?.length) return [];
  const nextAdd = mt.add.filter((n) => retained.has(n)), pruned = mt.add.filter((n) => !retained.has(n));
  if (pruned.length) {
    if (!nextAdd.length && !mt.remove?.length) delete agent.modelTools;
    else agent.modelTools = compact({ remove: mt.remove?.length ? [...mt.remove] : undefined, add: nextAdd.length ? nextAdd : undefined });
  }
  return pruned;
}

const MCP_TOOL_NAME_PATTERN = [...new Set([...P.MAIN_BRAIN_MCP_TOOL_NAMES, ...P.EXTERNAL_AGENT_MCP_TOOL_NAMES])]
  .sort((a, b) => b.length - a.length)
  .join("|");
const MCP_TOOL_RE = new RegExp(`^(?:run\\s+)?mcp(?:_kulo[-_](?:brain|task)_|__kulo[-_](?:brain|task)__)(${MCP_TOOL_NAME_PATTERN})\\b`, "i");

export function normalizeToolActionName(raw: string): string {
  const s = raw.trim(), m = MCP_TOOL_RE.exec(s);
  return m ? m[1]!.toLowerCase() : /^search_web\b/i.test(s) ? "web_search" : s;
}

function resolveTarget(spec: TargetKind | undefined, ctx: ActionCtx): string | undefined {
  if (!spec) return undefined;
  if (typeof spec === "object") return spec.literal;
  if (!ctx.args) return undefined;
  const a = ctx.args;
  if (spec === "path" || spec === "file") return baseName(a.path ?? a.file_path ?? (spec === "path" ? a.target_path : undefined), ctx.redact);
  if (spec === "url") return extractSafeHostname(a.url, ctx.redact);
  if (spec === "query" || spec === "id") return ctx.safe(a[spec]);
  const id = nonEmpty(a.connection_id);
  return id ? ctx.safe(ctx.connLabel?.(id)) : undefined;
}

const getAct = (n: string) => TOOL_SURFACE_BY_NAME.get(n)?.action ?? SYNTH[n];

export function classifyToolAction(input: ClassifyToolActionInput): P.ToolActionMeta {
  const redact = input.redactText ?? P.redactSensitiveText, name = normalizeToolActionName(input.name), spec = getAct(name);
  const ctx: ActionCtx = {
    args: input.args, action: input.args ? nonEmpty(input.args.action) : undefined,
    redact, safe: (v) => clip(nonEmpty(v), redact, 60), connLabel: input.resolveConnectionLabel,
  };
  const core: ActionResult = spec?.classify ? spec.classify(ctx)
    : spec?.category ? ar(spec.category, spec.labelKey ?? name, resolveTarget(spec.target, ctx)) : ar("other", "generic_action");
  return compact({ ...core, status: input.status ?? "running" });
}

export const buildLiveToolActionMeta = (name: string): P.ToolActionMeta => classifyToolAction({ name, status: "running" });

function parseJsonObj(content?: ReadonlyArray<{ type?: string; text?: string }>) {
  const txt = Array.isArray(content) ? content.find((p) => p?.type === "text" && typeof p.text === "string")?.text?.trim() : undefined;
  if (!txt?.startsWith("{")) return undefined;
  try {
    const p = JSON.parse(txt) as unknown;
    return isRecord(p) ? p : undefined;
  } catch {
    return undefined;
  }
}

const isAwaiting = (name: string, p: unknown) =>
  isRecord(p) && ((typeof p.status === "string" && S_CF.has(p.status)) || p.requiresConfirmation === true || p.requiresUserConfirmation === true || p.proposed === true || (name === "kulo_connection_request" && p.status === "pending"));

export function finalizeToolActionMeta(current: P.ToolActionMeta, input: FinalizeToolActionMetaInput): P.ToolActionMeta {
  const redact = input.redactText ?? P.redactSensitiveText;
  const base = { category: current.category, labelKey: current.labelKey, targetLabel: current.targetLabel };
  if (input.isError) {
    let errorBrief: string | undefined;
    if (!getAct(normalizeToolActionName(input.name))?.privateResult && Array.isArray(input.content)) {
      const raw = input.content.filter((p) => p?.type === "text" && typeof p.text === "string").map((p) => p.text!).join("\n").trim();
      if (raw) {
        const p = parseJsonObj(input.content);
        const cand = (isRecord(p?.error) && nonEmpty(p.error.message)) || nonEmpty(p?.error) || nonEmpty(p?.message) || raw;
        errorBrief = clip(P.redactSensitiveText(redact(cand)).split(/[\r\n]/, 1)[0] ?? "", redact, 96);
      }
    }
    return compact({ ...base, status: "error" as const, errorBrief });
  }
  const awaiting = isAwaiting(input.name, input.details) || isAwaiting(input.name, parseJsonObj(input.content));
  return compact({ ...base, status: (awaiting ? "awaiting_confirm" : "ok") as P.ToolActionStatus });
}

interface CommonParts {
  redactionExt: Extension; codingToolsExt: Extension; computerUseExt: Extension; toolSearchExt: Extension;
  contentExt: Extension; skillExt: Extension; runHealthExt: Extension; mediaExt: Extension; voiceExt: Extension; contextCompactionExt: Extension;
}
export interface OrchestratorExtensionParts extends CommonParts {
  handoverExt?: Extension; nativeMediaScopeExt?: Extension;
  toolOverflowExt: Extension; orchestratorExt: Extension; orchestratorGuardExt: Extension; projectExt: Extension;
  orchestratorTailExt: Extension; builtinMemoryRecallExt?: Extension; healthOrchestratorExts: readonly Extension[];
  historyExt: Extension; assistantToolsExt: Extension;
  globalSettingsExt: Extension; customizationExtensions: readonly Extension[];
}

export const composeOrchestratorExtensions = (p: OrchestratorExtensionParts, _opts?: { isRoot?: boolean }): Extension[] => [
  ...(p.handoverExt ? [p.handoverExt] : []), p.redactionExt, p.toolOverflowExt, p.orchestratorExt, p.codingToolsExt, p.orchestratorGuardExt,
  p.computerUseExt, p.toolSearchExt, p.contentExt, p.projectExt, p.skillExt, p.orchestratorTailExt,
  ...(p.builtinMemoryRecallExt ? [p.builtinMemoryRecallExt] : []), ...p.healthOrchestratorExts,
  p.runHealthExt, p.mediaExt, p.voiceExt,
  p.historyExt, p.assistantToolsExt, p.globalSettingsExt, ...p.customizationExtensions,
  ...(p.nativeMediaScopeExt ? [p.nativeMediaScopeExt] : []),
  p.contextCompactionExt, // Measure the projected request after turn-context has frozen its messages.
];
