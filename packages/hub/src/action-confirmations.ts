import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { defineDoc, type Harness, type JsonObject, type Tx } from "@earendil-works/pi-durable";
import type {
  ActionConfirmationKind, ActionEffectState, ComputerUseTool, ExecutionTrustMode, ExternalAgentPermission,
  InheritedBrowserSession, TicketWaitOption, UiCardInput, UiCardSnapshot, UiValues,
} from "@kulo/protocol";
import { canonicalFingerprint, cloneDoc as clone, sha256 } from "./capability-helpers.js";
import { KuloHttpError } from "./core/errors.js";
import { compact, isRecord } from "./core/validation.js";
import { KuloStateDoc } from "./state.js";
import type { TicketControlCasSnapshot } from "./ticket-review.js";
import { UiCardsDoc, type KuloUiCards } from "./ui-cards.js";

export type { ActionConfirmationKind };
export const COMPUTER_HANDOFF_TTL_MS = 10 * 60_000;
export const BROWSER_SESSION_TOMBSTONE_TTL_MS = 5 * 60_000;
export const BROWSER_SESSION_TRANSFERRED_ERROR = "浏览器会话已移交后台任务，请勿继续操作旧页面。";
export const hashConfirmationValue = (value: unknown): string => sha256(JSON.stringify(value));

const clip = (text: string, max: number) => { const s = text.trim(); return s.length <= max ? s : `${s.slice(0, Math.max(1, max - 1))}…`; };
const textEl = (text: string) => ({ type: "Text" as const, props: { text } });
const codeEl = (fileName: string, code: string) => ({ type: "Code" as const, props: { fileName, code } });

export type BrowserProfileMode = "persistent" | "ephemeral" | "auto_connect";
export type BrowserSessionInheritRejectReason =
  | "not_orchestrator" | "unsupported_domain" | "external_agent" | "scheduled_ticket"
  | "not_trusted_mode" | "read_only_worker" | "no_active_session" | "env_mismatch"
  | "auto_connect_session" | "active_handoff" | "concurrent_browser_call" | "worker_queued"
  | "transfer_commit_race";
export interface OrchestratorBrowserTransferCandidate {
  topicId: string; envId: string; sessionId: string;
  profileMode?: BrowserProfileMode; hasActiveHandoff: boolean; hasInFlightCall: boolean;
}
export interface ComputerBrowserTransferPort {
  activeOrchestratorBrowserEnvId(topicId: string): string | undefined;
  inspectOrchestratorBrowserForTransfer(topicId: string, targetEnvId?: string): OrchestratorBrowserTransferCandidate | undefined;
  commitOrchestratorBrowserTransferToTicket(input: {
    topicId: string; expectedSessionId: string; envId: string;
    ticketId: string; workerConversationId?: number; runEpoch: number;
  }): boolean;
}
export interface BrowserSessionTransferEligibilityInput {
  requested: boolean; isOrchestratorCaller: boolean; executionDomain: "computer" | "android";
  isExternalAgent: boolean; isScheduled: boolean; workerEffectiveMode: ExecutionTrustMode;
  isReadOnly: boolean; targetEnvId: string; candidate?: OrchestratorBrowserTransferCandidate;
  hasSameTurnBrowserCall: boolean; hasImmediateWorkerSlot: boolean;
}
export type BrowserSessionTransferDecision =
  | { eligible: true; candidate: InheritedBrowserSession }
  | { eligible: false; reason: BrowserSessionInheritRejectReason };

/** Evaluates all security & liveness gates for Orchestrator -> Worker browser session transfer. */
export function evaluateBrowserSessionTransferEligibility(i: BrowserSessionTransferEligibilityInput): BrowserSessionTransferDecision {
  const c = i.candidate;
  const rules: Array<[boolean, BrowserSessionInheritRejectReason]> = [
    [!i.isOrchestratorCaller, "not_orchestrator"], [i.executionDomain !== "computer", "unsupported_domain"],
    [i.isScheduled, "scheduled_ticket"],
    [i.isReadOnly, "read_only_worker"], [i.workerEffectiveMode !== "trusted", "not_trusted_mode"],
    [!c, "no_active_session"], [Boolean(c && c.envId !== i.targetEnvId), "env_mismatch"],
    [c?.profileMode === "auto_connect", "auto_connect_session"], [Boolean(c?.hasActiveHandoff), "active_handoff"],
    [Boolean(c?.hasInFlightCall || i.hasSameTurnBrowserCall), "concurrent_browser_call"], [!i.hasImmediateWorkerSlot, "worker_queued"],
  ];
  const fail = rules.find(([cond]) => cond);
  return fail ? { eligible: false, reason: fail[1] } : { eligible: true, candidate: { envId: c!.envId, sessionId: c!.sessionId } };
}
export const hasImmediateWorkerSlotForNewTicket = (i: {
  paused: boolean; maxConcurrentWorkers: number; activeHolders: readonly string[];
  queuedRunnableAheadCount: number; writeConflictExists: boolean; targetDevicesOnline: boolean;
}): boolean => !i.paused && i.targetDevicesOnline && !i.writeConflictExists && i.activeHolders.length + i.queuedRunnableAheadCount < i.maxConcurrentWorkers;

export class TransferredBrowserSessionTombstones {
  readonly #ttlMs: number;
  readonly #entries = new Map<string, number>();
  constructor(ttlMs = BROWSER_SESSION_TOMBSTONE_TTL_MS) { this.#ttlMs = ttlMs; }
  mark(sessionId: string, now = Date.now()): void {
    for (const [k, exp] of this.#entries) if (exp <= now) this.#entries.delete(k);
    this.#entries.set(sessionId, now + this.#ttlMs);
  }
  has(sessionId: string, now = Date.now()): boolean {
    const exp = this.#entries.get(sessionId);
    if (exp === undefined) return false;
    if (exp > now) return true;
    this.#entries.delete(sessionId);
    return false;
  }
  clear(): void { this.#entries.clear(); }
}
export const extractBrowserProfileModeFromResult = (data: unknown): BrowserProfileMode | undefined => {
  const m = isRecord(data) ? data.profileMode : undefined;
  return m === "persistent" || m === "ephemeral" || m === "auto_connect" ? m : undefined;
};
export const assistantEntryHasBrowserCall = (entry: { model?: ReadonlyArray<{ role?: string; content?: unknown }> } | undefined): boolean => {
  const msg = entry?.model?.[0];
  return Boolean(msg?.role === "assistant" && Array.isArray(msg.content) && msg.content.some((b) => isRecord(b) && b.type === "toolCall" && b.name === "kulo_browser"));
};
export const formatInheritedBrowserSessionNote = (inh: Readonly<InheritedBrowserSession> | undefined): string | undefined =>
  inh
    ? [
        "<inherited_browser_session>",
        `已从主对话继承设备 ${inh.envId} 上已打开的浏览器会话（保留当前页面与登录状态）。`,
        "请先调用 `kulo_browser(action='get-url')` 或 `kulo_browser(action='snapshot')` 确认当前页面状态后再继续操作，无需重新登录或重新打开已登录的页面。",
        "</inherited_browser_session>",
      ].join("\n")
    : undefined;

export interface ConfirmButtonSpec {
  id: string; elementId?: string; logicalId?: string; label: string;
  kind: "submit" | "cancel"; variant: "primary" | "secondary" | "danger";
}
export interface ConfirmCardSpec {
  title: string; description?: string; fallbackText: string;
  body: Record<string, UiCardInput["spec"]["elements"][string]>;
  bodyOrder?: string[]; buttons: ConfirmButtonSpec[];
  actionsLayout?: "grid1" | "grid2" | "stack"; manual?: false | string;
}

export function buildConfirmCard(spec: ConfirmCardSpec): { input: UiCardInput; logicalIds: string[] } {
  const bodyChildren = [...(spec.bodyOrder ?? Object.keys(spec.body))];
  const elements: UiCardInput["spec"]["elements"] = {
    root: { type: "Card", props: compact({ title: spec.title, description: spec.description }), children: ["body"] },
    body: { type: "Stack", props: { gap: "sm" }, children: bodyChildren },
    ...spec.body,
  };
  const actions: UiCardInput["actions"] = [];
  const logicalIds: string[] = [];

  if (spec.buttons.length) {
    const layout = spec.actionsLayout ?? "grid2";
    const buttonIds = spec.buttons.map((b) => {
      const elId = b.elementId ?? b.id;
      elements[elId] = { type: "Button", props: { actionId: b.id, label: b.label, variant: b.variant } };
      actions.push({ id: b.id, label: b.label, kind: b.kind }); logicalIds.push(b.logicalId ?? b.id); return elId;
    });
    bodyChildren.push("actions");
    elements.actions = layout === "stack" ? { type: "Stack", props: { gap: "sm" }, children: buttonIds } : { type: "Grid", props: { columns: layout === "grid1" ? 1 : 2 }, children: buttonIds };
  }
  if (spec.manual !== false) {
    const label = spec.manual ?? "按说明处理";
    bodyChildren.push("manual_input", "btn_manual");
    elements.manual_input = { type: "TextField", props: { field: "instruction", label: "手动输入", placeholder: "输入补充说明或替代要求…", multiline: false, maxLength: 2000 } };
    elements.btn_manual = { type: "Button", props: { actionId: "manual", label, variant: "secondary" } };
    actions.push({ id: "manual", label, kind: "submit", fields: [{ name: "instruction", type: "string", label: "手动输入", required: true, maxLength: 2000 }] });
    logicalIds.push("manual");
  }
  return { input: { title: spec.title, fallbackText: spec.fallbackText, spec: { root: "root", elements }, actions }, logicalIds };
}

const BINARY_BUTTONS = (confirmLabel = "允许", cancelLabel = "拒绝"): ConfirmButtonSpec[] => [
  { id: "confirm", elementId: "btn_confirm", label: confirmLabel, kind: "submit", variant: "primary" },
  { id: "cancel", elementId: "btn_cancel", label: cancelLabel, kind: "cancel", variant: "secondary" },
];
const mapChoiceButtons = (
  items: ReadonlyArray<{ id: string; label?: string; action?: string; tone?: ConfirmButtonSpec["variant"] }>,
): ConfirmButtonSpec[] => items.slice(0, 11).map((c, idx) => ({
  id: `choice_${idx}`, logicalId: c.id, label: clip(c.label || c.id, 200),
  kind: c.action === "stop" ? "cancel" : "submit", variant: c.tone ?? (idx === 0 ? "primary" : "secondary"),
}));

export const customizationValidateFingerprint = (sessionId: string, revision: number, changedFiles: readonly string[],
  scope?: import("./customization-review.js").CustomizationScope, evolverBinding?: string): string =>
  canonicalFingerprint(["customization_validate", sessionId, revision, [...changedFiles].sort(), scope, ...(evolverBinding ? [evolverBinding] : [])]);
export const externalPermissionFingerprint = (ticketId: string, runEpoch: number, permission: Readonly<ExternalAgentPermission>, runId: string): string =>
  canonicalFingerprint(["external_permission", ticketId, runEpoch, runId, permission]);
export const stagedApplyFingerprint = (i: {
  expectedDigest?: string;
  ticketId: string; runEpoch: number; paths?: readonly string[];
  allowConflicts: boolean; sensitivePaths: readonly string[]; conflictFiles: readonly string[];
}): string => hashConfirmationValue([
  "staged_apply", i.ticketId, i.runEpoch, i.expectedDigest ?? null, i.paths ? [...i.paths].sort() : null,
  i.allowConflicts, [...i.sensitivePaths].sort(), [...i.conflictFiles].sort(),
]);
export const hostActionFingerprint = (i: {
  envId: string; commands: readonly string[]; cwd?: string; ticketId?: string; runEpoch?: number; requestId?: string;
}): string => hashConfirmationValue([
  "host_action", i.envId, [...i.commands], i.cwd ?? null, i.ticketId ?? null, i.runEpoch ?? null, i.requestId ?? null,
]);
export const ticketDecisionFingerprint = (i: {
  ticketId: string; runEpoch: number; question: string; options: readonly TicketWaitOption[];
}): string => hashConfirmationValue([
  "ticket_decision", i.ticketId, i.runEpoch, i.question, i.options.map((o) => [o.id, o.label, o.value ?? null, o.action ?? "reply"]),
]);
export const computerHandoffFingerprint = (i: {
  ticketId: string; runEpoch: number; target: ComputerUseTool; sessionId: string; reason: string;
}): string => hashConfirmationValue(["computer_handoff", i.ticketId, i.runEpoch, i.target, i.sessionId, i.reason.trim()]);

export function buildHostActionConfirmCard(i: { envName: string; summary: string; commands: readonly string[]; cwd?: string; reason?: string }) {
  const title = clip(`在 ${i.envName} 执行本机操作`, 120), description = clip(i.reason?.trim() ? `${i.summary}（${i.reason.trim()}）` : i.summary, 240);
  return buildConfirmCard({ title, description, fallbackText: clip(`${title}：${description}`, 400), buttons: BINARY_BUTTONS(), body: { commands: codeEl(clip(i.cwd ? `${i.envName} · ${i.cwd}` : i.envName, 120), i.commands.join("\n")) } });
}
export function buildCustomizationConfirmCard(summary: string, changedFiles: readonly string[], review?: { scope: import("./customization-review.js").CustomizationScope; diff: string }) {
  const artifact = review?.scope.artifact, undo = review?.scope.withdrawal;
  const title = undo ? "撤回这次界面改动" : artifact ? "下次启动应用已验证的界面" : "仅构建和验证界面副本";
  const detail = undo ? (undo.currentId === undo.previousId ? "取消下次启动的改动，保留当前界面。" : "下次启动切回修改前的界面，当前对话不会中断。")
    : artifact ? `不会立即重启。制品 ${artifact.hash}\n检查通过：${artifact.checks.join("、")}` : "本次不会替换运行版本。验证通过后另行确认生效。";
  const where = review ? `需在运行 Kulo 的电脑上确认${undo ? "" : ` · 基线 ${review.scope.baseReleaseId}`} · 15 分钟内有效\n` : "";
  return buildConfirmCard({ title, description: clip(summary, 240), fallbackText: title, manual: false,
    body: { target: textEl(where + detail), files: codeEl(`变更文件（${changedFiles.length}）`, review?.diff ?? changedFiles.join("\n")) },
    buttons: BINARY_BUTTONS(undo ? "确认撤回" : artifact ? "安排生效" : "仅验证") });
}
export function buildExternalPermissionCard(permissionTitle: string, choices: ReadonlyArray<{ id: string; label: string }>, reason?: string) {
  return buildConfirmCard({ title: "外部智能体权限请求", description: reason?.trim() ? clip(reason, 240) : undefined, fallbackText: clip(permissionTitle, 400), body: { prompt: textEl(clip(permissionTitle, 4000)) }, buttons: mapChoiceButtons(choices), actionsLayout: "stack" });
}
export function buildTicketDecisionCard(i: { title: string; question: string; options: readonly TicketWaitOption[] }) {
  const buttons = mapChoiceButtons(i.options);
  return buildConfirmCard({ title: clip(i.title || "任务需要你的决定", 120), fallbackText: clip(i.question, 400), body: { prompt: textEl(clip(i.question, 4000)) }, buttons, actionsLayout: buttons.length <= 1 ? "grid1" : buttons.length === 2 ? "grid2" : "stack", manual: buttons.length ? "按说明处理" : "提交回复" });
}
export function buildStagedApplyConfirmCard(i: { ticketId: string; title?: string; sensitivePaths: readonly string[]; conflictFiles: readonly string[]; allowConflicts: boolean }) {
  if (!i.sensitivePaths.length && !i.conflictFiles.length && !i.allowConflicts) {
    const title = clip(i.title || i.ticketId, 180);
    return buildConfirmCard({ title: "确认应用修改", fallbackText: `确认将「${title}」的修改应用到原目录`, body: { task: textEl(title) }, buttons: BINARY_BUTTONS("应用", "不应用") });
  }
  const lines = [...i.sensitivePaths.slice(0, 15).map((f) => `[敏感] ${f}`), ...i.conflictFiles.slice(0, 15).map((f) => `[冲突] ${f}`)];
  if (!lines.length && i.allowConflicts) lines.push("[强制合并冲突]");
  const chips: string[] = [], body: ConfirmCardSpec["body"] = { tags: { type: "Grid", props: { columns: 2 }, children: chips }, files: codeEl(`${i.ticketId} 需确认路径`, lines.join("\n")) };
  if (i.sensitivePaths.length) { chips.push("chip_sensitive"); body.chip_sensitive = { type: "Chip", props: { text: `敏感路径 (${i.sensitivePaths.length})`, tone: "warning" } }; }
  if (i.conflictFiles.length || i.allowConflicts) { chips.push("chip_conflict"); body.chip_conflict = { type: "Chip", props: { text: `并发冲突 (${i.conflictFiles.length})`, tone: "danger" } }; }
  return buildConfirmCard({ title: "确认合并高风险改动", fallbackText: `确认合并 ${i.ticketId} 的敏感路径或冲突变更`, body, bodyOrder: ["tags", "files"], buttons: BINARY_BUTTONS() });
}
export interface ActiveComputerHandoff {
  requestId: string; cardId?: string; ticketId: string; runEpoch: number; envId: string;
  tool: ComputerUseTool; sessionId: string; conversationId: number; originConversationId: number;
  reason: string; url?: string; app?: string; expiresAt: number;
}
export function buildComputerHandoffCard(i: {
  target: ComputerUseTool; deviceName: string; reason: string; url?: string; app?: string;
}): { input: UiCardInput; logicalIds: string[] } {
  const browser = i.target === "browser";
  const title = browser ? "需要你接管浏览器操作" : "需要你协助操作桌面应用";
  const lines = [
    `设备：${i.deviceName}`, ...(i.url ? [`页面：${i.url}`] : []), ...(i.app ? [`应用：${i.app}`] : []), `原因：${i.reason}`,
    browser
      ? "请点击任务卡中的「接管操作」或放大预览窗口直接完成登录/验证，再点击「已完成，请继续」。"
      : `请在「${i.deviceName}」桌面完成操作后，点击「已完成，请继续」。`,
  ];
  return buildConfirmCard({
    title, fallbackText: `${title}：${i.reason}`, manual: false,
    body: { summary: textEl(lines.join("\n")) }, buttons: BINARY_BUTTONS("已完成，请继续", "跳过并停止"),
  });
}
export function formatComputerHandoffResumePrompt(p: {
  action: "done" | "cancel" | "expired"; target: ComputerUseTool; reason: string; manualInstruction?: string;
}): string {
  if (p.action === "done") {
    const verify = p.target === "browser"
      ? "你必须先调用 `kulo_browser(action='get-url')` 与 `kulo_browser(action='snapshot')` 重新读取当前真实页面和登录状态，再基于最新快照元素引用继续执行；严禁沿用接管前的旧 `@eN` 引用或未经核实直接宣称成功。"
      : "你必须先调用 `kulo_desktop(action='snapshot')` 重新读取当前真实窗口状态，再基于最新快照继续执行；严禁沿用接管前的旧元素引用或未经核实直接宣称成功。";
    const note = p.manualInstruction?.trim() ? `\n用户补充说明：${p.manualInstruction.trim()}` : "";
    return `用户已完成人工接管操作（「${p.reason}」）。${note}\n${verify}`;
  }
  return p.action === "expired"
    ? `人工接管等待已超过 10 分钟并自动结束（原原因：「${p.reason}」），浏览器/设备会话已释放。请不要继续等待，直接向主智能体汇报当前受阻情况。`
    : `用户选择了跳过人工接管操作（「${p.reason}」），相关浏览器会话已关闭。请勿重复请求接管，直接按现状向主智能体汇报。`;
}

export class ActiveComputerHandoffTracker {
  readonly #byTicket = new Map<string, ActiveComputerHandoff & { timer: ReturnType<typeof setTimeout> }>();
  register(entry: ActiveComputerHandoff, onExpire: (expired: ActiveComputerHandoff) => void | Promise<void>): void {
    this.clear(entry.ticketId);
    const timer = setTimeout(() => {
      if (this.#byTicket.get(entry.ticketId)?.requestId !== entry.requestId) return;
      this.#byTicket.delete(entry.ticketId);
      void Promise.resolve(onExpire(entry)).catch(() => {});
    }, Math.max(1_000, entry.expiresAt - Date.now()));
    timer.unref();
    this.#byTicket.set(entry.ticketId, { ...entry, timer });
  }
  get(ticketId: string, target?: Pick<ActiveComputerHandoff, "tool" | "sessionId">): ActiveComputerHandoff | undefined {
    const e = this.#byTicket.get(ticketId);
    // A single Worker run can use the same session ID for both tools.
    if (e && target && (target.tool !== e.tool || target.sessionId !== e.sessionId)) return;
    return e && Date.now() < e.expiresAt ? e : undefined;
  }
  hasActiveHandoff(ticketId: string, sessionId?: string): boolean {
    const e = this.get(ticketId);
    return Boolean(e && (sessionId === undefined || e.sessionId === sessionId));
  }
  clear(ticketId: string): ActiveComputerHandoff | undefined {
    const e = this.#byTicket.get(ticketId);
    if (!e) return undefined;
    clearTimeout(e.timer); this.#byTicket.delete(ticketId); return e;
  }
  closeAll(): void { for (const e of this.#byTicket.values()) clearTimeout(e.timer); this.#byTicket.clear(); }
}

export type ActionConfirmationPayload =
  | { kind: "settings_update"; proposal: import("./settings-doc.js").StoredSettingsAction }
  | { kind: "customization_validate"; sessionId: string; sourceEntryId?: number; revision: number; summary: string; changedFiles: string[]; scope?: import("./customization-review.js").CustomizationScope }
  | { kind: "external_permission"; ticketId: string; runEpoch: number; permissionId: string; title: string; choices: ExternalAgentPermission["choices"] }
  | { kind: "staged_apply"; expectedDigest?: string; ticketId: string; runEpoch: number; commandId: string; paths?: string[]; allowConflicts: boolean; sensitivePaths: string[]; conflictFiles: string[] }
  | { kind: "host_action"; envId: string; envName: string; summary: string; commands: string[]; cwd?: string; timeoutMs?: number; ticketId?: string; runEpoch?: number; requestId?: string; executionMode?: ExecutionTrustMode }
  | { kind: "ticket_decision"; ticketId: string; runEpoch: number; question: string; options: TicketWaitOption[]; expectedControl?: TicketControlCasSnapshot }
  | { kind: "computer_handoff"; ticketId: string; runEpoch: number; envId: string; target: ComputerUseTool; sessionId: string; reason: string; url?: string; app?: string; expiresAt: number };

export interface ActionConfirmationCardCas {
  requestId?: string; cardId?: string; expectedCardRevision?: number; expectedCardInstanceId?: string;
  expectedWaitingRequestId?: string; rejectedWhileNotActiveWait?: boolean;
}

export interface PendingActionConfirmation {
  id: string; callId?: string; cardId?: string; cardInstanceId?: string; cardRevision?: number; cardRevisionHighWater?: number; cardMountSeq?: number;
  supersededByWait?: boolean; conversationId: number; kind: ActionConfirmationKind; fingerprint: string;
  status: "pending_orchestrator" | "pending" | "approved" | "denied"; actionMap: Record<string, string>;
  createdAt: number; resolvedAt?: number; selectedChoiceId?: string; manualInstruction?: string;
  executed?: boolean; effect?: ActionEffectState; dispatchedAt?: number; lastError?: string;
  payload: ActionConfirmationPayload;
}
export interface ActionConfirmationsState {
  byCardId: Record<string, PendingActionConfirmation>; byScopeFingerprint: Record<string, string>;
  byId?: Record<string, PendingActionConfirmation>; ticketCardRevisionHighWater?: Record<string, number>;
}
export const ActionConfirmationsDoc = defineDoc<ActionConfirmationsState & JsonObject>({
  kind: "kulo.action-confirmations", version: 1, scope: "session",
  initial: () => ({ byCardId: {}, byScopeFingerprint: {}, byId: {} }) as ActionConfirmationsState & JsonObject,
  checkpointWhen: (_v, _o, info) => info.deltasSinceBase >= 32,
});

const cloneOpt = <T>(v: T | undefined) => (v ? clone(v) : undefined);
const scopeKey = (cid: number, kind: ActionConfirmationKind, fp: string) => `${cid}:${kind}:${fp}`;
const isPending = (s: PendingActionConfirmation["status"]) => s === "pending_orchestrator" || s === "pending";
const makeId = (cid: number, kind: ActionConfirmationKind, fp: string, callId?: string, prev?: PendingActionConfirmation) =>
  `cfm_${hashConfirmationValue([cid, kind, fp, callId || null, prev?.id ?? null, randomUUID()]).slice(0, 24)}`;
const mintCardInstanceId = (requestId: string, mountSeq: number): string =>
  `ci_${hashConfirmationValue([requestId, mountSeq, randomUUID()]).slice(0, 24)}`;
export const effectiveConfirmationEffect = (r: Readonly<PendingActionConfirmation>): ActionEffectState =>
  r.effect ?? (r.executed ? "confirmed" : "none");

const findRecord = (doc: ActionConfirmationsState | undefined, idOrCardId: string) =>
  doc ? (doc.byId?.[idOrCardId] ?? doc.byCardId?.[idOrCardId] ?? Object.values(doc.byCardId ?? {}).find((r) => r.id === idOrCardId)) : undefined;
const writeRecord = (doc: ActionConfirmationsState, record: PendingActionConfirmation) => {
  const stored = compact({ ...record, payload: compact(record.payload as Record<string, unknown>) as unknown as ActionConfirmationPayload }) as PendingActionConfirmation & JsonObject;
  if (!doc.byId) doc.byId = {};
  doc.byId[record.id] = stored;
  if (record.cardId) doc.byCardId[record.cardId] = stored;
};
const pendingCardAction = (doc: ActionConfirmationsState, cardId: string, actionId: string) => {
  const record = doc.byCardId[cardId];
  const logical = record?.status === "pending" ? record.actionMap[actionId] : undefined;
  return record && logical ? { record, logical } : undefined;
};
function* iterRecords(doc: ActionConfirmationsState | undefined) {
  if (!doc) return;
  const seen = new Set<string>();
  for (const map of [doc.byId, doc.byCardId]) {
    for (const r of Object.values(map ?? {})) {
      if (!r || seen.has(r.id)) continue;
      seen.add(r.id);
      yield r;
    }
  }
}

/** Atomically marks a card-bound confirmation as denied + executed inside an existing durable tx. */
export async function resolveCardConfirmationDeniedInTx(
  tx: Tx, cardId: string, actionId: string, cas?: ActionConfirmationCardCas,
): Promise<PendingActionConfirmation | undefined> {
  const doc = await tx.doc(ActionConfirmationsDoc);
  const hit = pendingCardAction(doc, cardId, actionId);
  if (!hit || hit.record.executed || (hit.record.effect !== undefined && hit.record.effect !== "none")) return undefined;
  const liveById = doc.byId?.[hit.record.id];
  if (liveById && (liveById.status !== "pending" || liveById.cardId !== cardId || liveById.cardInstanceId !== hit.record.cardInstanceId)) {
    return undefined;
  }
  if (cas?.requestId !== undefined && hit.record.id !== cas.requestId) return undefined;
  if (cas?.cardId !== undefined && hit.record.cardId !== cas.cardId) return undefined;
  if (cas?.expectedCardRevision !== undefined && hit.record.cardRevision !== undefined && hit.record.cardRevision !== cas.expectedCardRevision) return undefined;
  if (cas?.expectedCardInstanceId !== undefined && hit.record.cardInstanceId !== cas.expectedCardInstanceId) return undefined;
  const nextRev = (hit.record.cardRevision ?? 1) + 1;
  Object.assign(hit.record, {
    status: "denied", selectedChoiceId: hit.logical, resolvedAt: Date.now(), executed: true,
    effect: "confirmed", cardRevision: nextRev, cardRevisionHighWater: Math.max(hit.record.cardRevisionHighWater ?? 0, nextRev),
  });
  writeRecord(doc, hit.record);
  return clone(hit.record);
}

export class KuloActionConfirmations {
  readonly #harness: Harness;
  readonly #uiCards: KuloUiCards;
  constructor(options: { harness: Harness; uiCards: KuloUiCards }) {
    this.#harness = options.harness;
    this.#uiCards = options.uiCards;
  }

  #snap(ctx: Context) { return this.#harness.snapshot(ActionConfirmationsDoc, ctx); }
  #commit<T>(fn: (doc: ActionConfirmationsState, tx: Tx) => T | Promise<T>, ctx: Context) {
    return this.#harness.commit(async (tx) => fn(await tx.doc(ActionConfirmationsDoc), tx), ctx);
  }
  #mutate<T>(idOrCardId: string, fn: (record: PendingActionConfirmation, doc: ActionConfirmationsState) => T, fallback: T, ctx: Context) {
    return this.#commit((doc) => {
      const record = findRecord(doc, idOrCardId);
      if (!record) return fallback;
      const out = fn(record, doc);
      writeRecord(doc, record);
      return out;
    }, ctx);
  }
  async #showMappedCard(
    cardInput: UiCardInput, logicalIds: readonly string[],
    source: { conversationId: number; callId: string; toolCallId: string; topicId?: string; ticketId?: string; initialRevision?: number },
    register?: (tx: Tx, card: UiCardSnapshot, actionMap: Record<string, string>) => Promise<void>,
  ) {
    const map = (card: UiCardSnapshot) => Object.fromEntries(card.actions.flatMap((a, i) => (logicalIds[i] !== undefined ? [[a.id, logicalIds[i]!]] : [])));
    const card = await this.#uiCards.show(cardInput, compact({
      ...source, registerConfirmation: register && ((tx: Tx, c: UiCardSnapshot) => register(tx, c, map(c))),
    }));
    return { card, actionMap: map(card) };
  }

  async lookup(cid: number, kind: ActionConfirmationKind, fp: string, ctx: Context = BACKGROUND_CONTEXT): Promise<PendingActionConfirmation | undefined> {
    const doc = await this.#snap(ctx);
    const ref = doc?.byScopeFingerprint?.[scopeKey(cid, kind, fp)];
    return cloneOpt(ref ? findRecord(doc, ref) : undefined);
  }
  async getById(idOrCardId: string, ctx: Context = BACKGROUND_CONTEXT): Promise<PendingActionConfirmation | undefined> {
    return cloneOpt(findRecord(await this.#snap(ctx), idOrCardId));
  }
  async getByCardId(cardId: string, ctx: Context = BACKGROUND_CONTEXT): Promise<PendingActionConfirmation | undefined> {
    return cloneOpt((await this.#snap(ctx))?.byCardId?.[cardId]);
  }
  async listPendingForConversation(cid: number, ctx: Context = BACKGROUND_CONTEXT): Promise<PendingActionConfirmation[]> {
    return [...iterRecords(await this.#snap(ctx))].filter((r) => r.conversationId === cid && isPending(r.status)).map(clone);
  }

  async createPendingOrchestratorRequest(params: {
    conversationId: number; kind: ActionConfirmationKind; fingerprint: string; payload: ActionConfirmationPayload; callId?: string;
  }, ctx: Context = BACKGROUND_CONTEXT): Promise<PendingActionConfirmation> {
    return this.#commit((doc) => {
      const sk = scopeKey(params.conversationId, params.kind, params.fingerprint);
      const ex = doc.byScopeFingerprint[sk] ? findRecord(doc, doc.byScopeFingerprint[sk]!) : undefined;
      const tId = "ticketId" in params.payload ? params.payload.ticketId : undefined;
      const isWait = Boolean(tId && !tId.startsWith("chat:") && (params.kind === "ticket_decision" || params.kind === "computer_handoff" || params.kind === "host_action"));
      if (ex && isPending(ex.status) && (!isWait || !params.callId || !ex.callId || ex.callId === params.callId)) return clone(ex);
      const record: PendingActionConfirmation = compact({
        id: makeId(params.conversationId, params.kind, params.fingerprint, params.callId, ex),
        callId: params.callId || undefined, conversationId: params.conversationId, kind: params.kind, fingerprint: params.fingerprint,
        status: "pending_orchestrator" as const, actionMap: {}, createdAt: Date.now(), cardRevisionHighWater: 0, cardMountSeq: 0, payload: clone(params.payload),
      });
      writeRecord(doc, record); doc.byScopeFingerprint[sk] = record.id;
      return clone(record);
    }, ctx);
  }

  async attachCardToRequest(
    idOrCardId: string,
    params: {
      topicId?: string; ticketId?: string; callId: string; cardInput: UiCardInput; logicalIds: readonly string[];
      expectedRunEpoch?: number; requireActiveTicketWait?: boolean;
      bindInTx?: (tx: Tx, request: PendingActionConfirmation) => Promise<void>;
    },
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<{ confirmation: PendingActionConfirmation; card: UiCardSnapshot | undefined }> {
    const existing = await this.getById(idOrCardId, ctx);
    if (!existing) throw new Error("未找到对应的待处理请求。");
    const isWaitKind = (k: ActionConfirmationKind, tid?: string) => Boolean(tid && !tid.startsWith("chat:") && (k === "ticket_decision" || k === "computer_handoff" || k === "host_action"));
    const tId0 = params.ticketId ?? ("ticketId" in existing.payload ? existing.payload.ticketId : undefined);
    const tk0 = isWaitKind(existing.kind, tId0) ? (await this.#harness.snapshot(KuloStateDoc, ctx))?.tickets?.[tId0!] : undefined;
    if (existing.status === "pending" && existing.cardId) {
      if (!isWaitKind(existing.kind, tId0) || (Boolean(params.callId && existing.callId === params.callId)
          && tk0?.status === "waiting" && tk0.waiting?.requestId === existing.id && tk0.waiting?.cardId === existing.cardId)) {
        return { confirmation: existing, card: await this.#uiCards.get(existing.cardId) };
      }
      throw new Error("该确认请求对应的等待状态已变更。");
    }
    if (!params.requireActiveTicketWait) {
      if (existing.status !== "pending_orchestrator") throw new Error("该权限请求已经处理完成。");
      if (tk0?.waiting?.requestId && tk0.waiting.requestId !== existing.id) throw new Error("任务已切换至新的等待请求，旧权限请求已失效。");
    }
    const nextMountSeq = (existing.cardMountSeq ?? 0) + 1;
    const nextCardRevision = Math.max(existing.cardRevisionHighWater ?? 0, existing.cardRevision ?? 0, (existing.cardMountSeq ?? 0) > 0 ? 1 : 0) + 1;
    const cardInstanceId = mintCardInstanceId(existing.id, nextMountSeq);
    const uiCallId = nextMountSeq > 1 ? `confirm:${existing.id}:${params.callId}:m${nextMountSeq}` : `confirm:${existing.id}:${params.callId}`;
    let committedInTx = false;
    const { card } = await this.#showMappedCard(params.cardInput, params.logicalIds, {
      conversationId: existing.conversationId, callId: uiCallId,
      toolCallId: params.callId, topicId: params.topicId, ticketId: params.ticketId, initialRevision: nextCardRevision,
    }, async (tx, snapshot, actionMap) => {
      const [doc, stateDoc] = await Promise.all([tx.doc(ActionConfirmationsDoc), tx.doc(KuloStateDoc)]);
      const live = findRecord(doc, existing.id), cur = live ?? existing;
      const tId = params.ticketId ?? ("ticketId" in cur.payload ? cur.payload.ticketId : undefined);
      const isTicketWait = isWaitKind(cur.kind, tId), tk = isTicketWait ? stateDoc.tickets?.[tId!] : undefined;
      const expEpoch = params.expectedRunEpoch ?? ("runEpoch" in cur.payload && typeof cur.payload.runEpoch === "number" ? cur.payload.runEpoch : undefined);
      const parkedOk = (cur.kind === "computer_handoff" || cur.kind === "host_action") && expEpoch !== undefined && tk?.runEpoch === expEpoch + 1 && tk.waiting?.requestId === existing.id;
      const epochOk = !isTicketWait || expEpoch === undefined || tk?.runEpoch === expEpoch || parkedOk;
      const callOk = !isTicketWait || !params.callId || !live?.callId || live.callId === params.callId;
      const waitOk = !isTicketWait || Boolean(tk && tk.status === "waiting" && (params.requireActiveTicketWait
        ? tk.waiting?.requestId === existing.id
        : (!tk.waiting?.requestId || tk.waiting.requestId === existing.id)));
      if (!live || live.status !== "pending_orchestrator" || live.executed || live.supersededByWait || !callOk || !epochOk || !waitOk) {
        if (tId && !tId.startsWith("chat:")) {
          snapshot.revision = Math.max(snapshot.revision, (doc.ticketCardRevisionHighWater?.[tId] ?? 0) + 1);
          (doc.ticketCardRevisionHighWater ??= {})[tId] = snapshot.revision;
        }
        if (live && (!live.cardId || isPending(live.status))) {
          Object.assign(live, compact({
            status: "denied" as const, resolvedAt: live.resolvedAt ?? Date.now(), executed: false, effect: "failed_pre_dispatch" as const,
            supersededByWait: true, cardId: snapshot.cardId, cardInstanceId, cardRevision: snapshot.revision, cardMountSeq: nextMountSeq, actionMap,
            cardRevisionHighWater: Math.max(live.cardRevisionHighWater ?? 0, snapshot.revision), lastError: "任务已进入新的等待确认请求",
          }));
          writeRecord(doc, live);
        }
        snapshot.status = "cancelled"; snapshot.resultSummary = "任务已进入新的等待确认请求"; return;
      }
      if (tId && !tId.startsWith("chat:") && params.requireActiveTicketWait) {
        const hw = doc.ticketCardRevisionHighWater?.[tId] ?? 0, reserved = (live.cardRevisionHighWater ?? 0) + 1;
        snapshot.revision = Math.max(snapshot.revision, hw > reserved ? hw + 1 : hw);
      }
      delete live.manualInstruction;
      Object.assign(live, compact({
        callId: params.callId || live.callId, cardId: snapshot.cardId, cardInstanceId, cardRevision: snapshot.revision,
        cardRevisionHighWater: Math.max(live.cardRevisionHighWater ?? 0, snapshot.revision), cardMountSeq: nextMountSeq, actionMap, status: "pending" as const,
      }));
      if (params.bindInTx) await params.bindInTx(tx, live);
      writeRecord(doc, live);
      doc.byScopeFingerprint[scopeKey(live.conversationId, live.kind, live.fingerprint)] = live.id;
      if (tId && !tId.startsWith("chat:")) {
        (doc.ticketCardRevisionHighWater ??= {})[tId] = Math.max(doc.ticketCardRevisionHighWater[tId] ?? 0, snapshot.revision);
        if (tk && tk.status === "waiting" && tk.waiting && (!tk.waiting.requestId || tk.waiting.requestId === live.id)) {
          tk.waiting.requestId = live.id; tk.waiting.cardId = snapshot.cardId;
        }
      }
      committedInTx = true;
    });
    const post = await this.#commit(async (doc, tx) => {
      const [uiDoc, stateDoc] = await Promise.all([tx.doc(UiCardsDoc), tx.doc(KuloStateDoc)]);
      const live = findRecord(doc, existing.id), cur = live ?? existing, liveCard = uiDoc.cards?.[card.cardId] ?? card;
      const tId = params.ticketId ?? ("ticketId" in cur.payload ? cur.payload.ticketId : undefined);
      const waitKind = isWaitKind(cur.kind, tId), tk = waitKind && tId ? stateDoc.tickets?.[tId] : undefined;
      const activeSameReplay = Boolean(
        live?.status === "pending" && live.cardId === card.cardId && (!params.callId || !live.callId || live.callId === params.callId)
        && (!waitKind || (tk?.status === "waiting" && tk.waiting?.requestId === live.id && tk.waiting?.cardId === card.cardId)),
      );
      if ((committedInTx && live?.cardId === card.cardId) || activeSameReplay) return { confirmation: clone(live!), card: clone(liveCard) };
      const boundOwner = doc.byCardId?.[card.cardId];
      const inUse = (live?.status === "pending" && live.cardId === card.cardId) || (boundOwner?.status === "pending" && boundOwner.cardId === card.cardId) || (tk?.status === "waiting" && tk.waiting?.cardId === card.cardId);
      const settled = !inUse && liveCard.status === "ready" ? await this.#uiCards.settleInTx(tx, card.cardId, { status: "cancelled", resultSummary: "请求已被其他操作处理" }) : undefined;
      return { confirmation: clone(cur), card: settled ?? clone(liveCard), settled };
    }, ctx);
    if (post.settled) await this.#uiCards.notifyCardChanged(post.settled);
    return { confirmation: post.confirmation, card: post.card };
  }

  async supersedePendingForTicketInTx(
    tx: Tx, ticketId: string, resultSummary: string, excludeRequestId?: string,
  ): Promise<{ settledCards: UiCardSnapshot[]; highWaterRevision: number }> {
    const [doc, uiDoc] = await Promise.all([tx.doc(ActionConfirmationsDoc), tx.doc(UiCardsDoc)]);
    const settledCards: UiCardSnapshot[] = [];
    const openCards = new Set<string>();
    const now = Date.now();
    let highWater = doc.ticketCardRevisionHighWater?.[ticketId] ?? 0;
    for (const r of iterRecords(doc)) {
      if (!("ticketId" in r.payload) || r.payload.ticketId !== ticketId || r.id === excludeRequestId) continue;
      if (r.kind !== "ticket_decision" && r.kind !== "computer_handoff" && r.kind !== "host_action") continue;
      const uiRev = r.cardId ? (uiDoc.cards?.[r.cardId]?.revision ?? 0) : 0;
      highWater = Math.max(highWater, r.cardRevisionHighWater ?? 0, r.cardRevision ?? 0, uiRev);
      if (!isPending(r.status) || r.executed || effectiveConfirmationEffect(r) !== "none") continue;
      const nextRev = Math.max(r.cardRevisionHighWater ?? 0, (r.cardRevision ?? uiRev) + (r.cardId ? 1 : 0));
      highWater = Math.max(highWater, nextRev);
      Object.assign(r, {
        status: "denied", resolvedAt: now, executed: false, effect: "failed_pre_dispatch" as const,
        supersededByWait: true, lastError: resultSummary,
        ...(r.cardId ? { cardRevision: nextRev, cardRevisionHighWater: nextRev } : {}),
      });
      if (r.cardId) openCards.add(r.cardId);
      writeRecord(doc, r);
    }
    for (const cardId of openCards) {
      const sc = await this.#uiCards.settleInTx(tx, cardId, { status: "cancelled", resultSummary });
      if (sc) { settledCards.push(sc); highWater = Math.max(highWater, sc.revision); }
    }
    doc.ticketCardRevisionHighWater ??= {};
    doc.ticketCardRevisionHighWater[ticketId] = Math.max(doc.ticketCardRevisionHighWater[ticketId] ?? 0, highWater);
    return { settledCards, highWaterRevision: doc.ticketCardRevisionHighWater[ticketId]! };
  }

  async ensurePendingCard(params: {
    conversationId: number; topicId?: string; ticketId?: string; callId: string; kind: ActionConfirmationKind;
    fingerprint: string; cardInput: UiCardInput; logicalIds: readonly string[]; payload: ActionConfirmationPayload;
    supersedeTicketWait?: boolean; expectedRunEpoch?: number; expectedPriorWaitingRequestId?: string; hasExpectedPriorWait?: boolean;
    preBindInTx?: (tx: Tx, request: PendingActionConfirmation) => Promise<void>;
    bindInTx?: (tx: Tx, request: PendingActionConfirmation) => Promise<void>;
  }, ctx: Context = BACKGROUND_CONTEXT): Promise<{ confirmation: PendingActionConfirmation; card: UiCardSnapshot | undefined }> {
    const tId = params.ticketId ?? ("ticketId" in params.payload ? params.payload.ticketId : undefined);
    const isTicketWaitKind = Boolean(tId && !tId.startsWith("chat:") && (params.kind === "ticket_decision" || params.kind === "computer_handoff" || params.kind === "host_action"));
    if (params.supersedeTicketWait && isTicketWaitKind && tId) {
      const expEpoch = params.expectedRunEpoch ?? ("runEpoch" in params.payload && typeof params.payload.runEpoch === "number" ? params.payload.runEpoch : undefined);
      let supersededCards: UiCardSnapshot[] = [];
      const pre = await this.#commit(async (doc, tx) => {
        const liveTk = (await tx.doc(KuloStateDoc)).tickets?.[tId];
        if (!liveTk || liveTk.status !== "waiting" || (expEpoch !== undefined && liveTk.runEpoch !== expEpoch)) {
          throw new KuloHttpError(409, "ticket_epoch_changed", "任务运行代次或等待状态已变更，旧等待确认请求已失效。");
        }
        const sk = scopeKey(params.conversationId, params.kind, params.fingerprint);
        const ex = doc.byScopeFingerprint[sk] ? findRecord(doc, doc.byScopeFingerprint[sk]!) : undefined;
        if (ex?.status === "pending" && ex.cardId && params.callId && ex.callId === params.callId
            && liveTk.waiting?.requestId === ex.id && liveTk.waiting?.cardId === ex.cardId) {
          return { reused: true as const, record: clone(ex), runEpoch: expEpoch ?? liveTk.runEpoch };
        }
        if (ex?.status === "pending_orchestrator" && (!ex.callId || ex.callId === params.callId)
            && (!liveTk.waiting?.requestId || liveTk.waiting.requestId === ex.id)) {
          return { reused: false as const, record: clone(ex), runEpoch: expEpoch ?? liveTk.runEpoch };
        }
        const id = makeId(params.conversationId, params.kind, params.fingerprint, params.callId, ex);
        if (params.hasExpectedPriorWait && (liveTk.waiting?.requestId ?? undefined) !== params.expectedPriorWaitingRequestId) {
          const reservedRev = (doc.ticketCardRevisionHighWater?.[tId] ?? 0) + 1;
          (doc.ticketCardRevisionHighWater ??= {})[tId] = reservedRev;
          const staleDraft: PendingActionConfirmation = {
            id, callId: params.callId || undefined, conversationId: params.conversationId, kind: params.kind, fingerprint: params.fingerprint,
            status: "pending_orchestrator", supersededByWait: true, actionMap: {}, createdAt: Date.now(), cardRevisionHighWater: reservedRev - 1, cardMountSeq: 0, payload: clone(params.payload),
          };
          writeRecord(doc, staleDraft);
          return { reused: false as const, record: clone(staleDraft), runEpoch: expEpoch ?? liveTk.runEpoch };
        }
        const sup = await this.supersedePendingForTicketInTx(tx, tId, "任务已进入新的等待确认请求", id);
        supersededCards = sup.settledCards;
        const reservedRev = sup.highWaterRevision + 1;
        (doc.ticketCardRevisionHighWater ??= {})[tId] = reservedRev;
        const draft: PendingActionConfirmation = {
          id, callId: params.callId || undefined, conversationId: params.conversationId, kind: params.kind,
          fingerprint: params.fingerprint, status: "pending_orchestrator", actionMap: {}, createdAt: Date.now(),
          cardRevisionHighWater: reservedRev - 1, cardMountSeq: 0, payload: clone(params.payload),
        };
        if (params.preBindInTx) await params.preBindInTx(tx, draft);
        else {
          liveTk.status = "waiting";
          liveTk.waiting = compact({ ...(liveTk.waiting ?? { reason: "user" as const, since: draft.createdAt }), requestId: id, cardId: undefined });
        }
        writeRecord(doc, draft); doc.byScopeFingerprint[sk] = id;
        return { reused: false as const, record: clone(draft), runEpoch: expEpoch ?? liveTk.runEpoch };
      }, ctx);
      for (const sc of supersededCards) await this.#uiCards.notifyCardChanged(sc);
      if (pre.reused && pre.record.cardId) return { confirmation: pre.record, card: await this.#uiCards.get(pre.record.cardId) };
      return this.attachCardToRequest(pre.record.id, { ...params, expectedRunEpoch: pre.runEpoch, requireActiveTicketWait: true, bindInTx: params.bindInTx }, ctx);
    }
    const existing = await this.lookup(params.conversationId, params.kind, params.fingerprint, ctx);
    const liveTk = isTicketWaitKind ? (await this.#harness.snapshot(KuloStateDoc, ctx))?.tickets?.[tId!] : undefined;
    const preWaitReqId = liveTk?.waiting?.requestId;
    if (existing?.status === "pending" && existing.cardId
        && (!isTicketWaitKind || (Boolean(params.callId && existing.callId === params.callId) && liveTk?.status === "waiting" && preWaitReqId === existing.id && liveTk.waiting?.cardId === existing.cardId))) {
      return { confirmation: existing, card: await this.#uiCards.get(existing.cardId) };
    }
    if (existing?.status === "pending_orchestrator" && (!isTicketWaitKind || ((!existing.callId || existing.callId === params.callId) && (!preWaitReqId || preWaitReqId === existing.id)))) {
      return this.attachCardToRequest(existing.id, params, ctx);
    }
    const initialRevision = (isTicketWaitKind ? Math.max(existing?.cardRevisionHighWater ?? 0, existing?.cardRevision ?? 0) : 0) + 1;
    const id = makeId(params.conversationId, params.kind, params.fingerprint, params.callId, existing), cardInstanceId = mintCardInstanceId(id, 1);
    let reusedInTx: PendingActionConfirmation | undefined, staleInTx = false;
    const { card } = await this.#showMappedCard(params.cardInput, params.logicalIds, {
      conversationId: params.conversationId, callId: `confirm:${id}`, toolCallId: params.callId, topicId: params.topicId, ticketId: params.ticketId, initialRevision,
    }, async (tx, snapshot, map) => {
      const [doc, stateDoc] = await Promise.all([tx.doc(ActionConfirmationsDoc), tx.doc(KuloStateDoc)]);
      const sk = scopeKey(params.conversationId, params.kind, params.fingerprint);
      const cur = doc.byScopeFingerprint[sk] ? findRecord(doc, doc.byScopeFingerprint[sk]!) : undefined;
      if (cur?.status === "pending" && cur.cardId && (!isTicketWaitKind || Boolean(params.callId && cur.callId === params.callId))) {
        reusedInTx = clone(cur); snapshot.status = "cancelled"; snapshot.resultSummary = "已复用同一请求卡片"; return;
      }
      if (isTicketWaitKind && cur && cur.id !== id) snapshot.revision = Math.max(snapshot.revision, Math.max(cur.cardRevisionHighWater ?? 0, cur.cardRevision ?? 0) + 1);
      const tk = isTicketWaitKind && tId ? stateDoc.tickets?.[tId] : undefined;
      const expEpoch = "runEpoch" in params.payload && typeof params.payload.runEpoch === "number" ? params.payload.runEpoch : undefined;
      if (isTicketWaitKind && tk && ((expEpoch !== undefined && tk.runEpoch !== expEpoch) || (tk.waiting?.requestId !== preWaitReqId && tk.waiting?.requestId !== id))) {
        staleInTx = true; snapshot.status = "cancelled"; snapshot.resultSummary = "任务已进入新的等待确认请求"; return;
      }
      const record: PendingActionConfirmation = {
        id, callId: params.callId || undefined, cardId: snapshot.cardId, cardInstanceId, cardRevision: snapshot.revision, cardRevisionHighWater: snapshot.revision,
        cardMountSeq: 1, conversationId: params.conversationId, kind: params.kind, fingerprint: params.fingerprint, status: "pending", actionMap: map, createdAt: Date.now(), payload: clone(params.payload),
      };
      if (params.bindInTx) await params.bindInTx(tx, record);
      writeRecord(doc, record); doc.byScopeFingerprint[sk] = record.id;
      if (isTicketWaitKind && tId) {
        (doc.ticketCardRevisionHighWater ??= {})[tId] = Math.max(doc.ticketCardRevisionHighWater[tId] ?? 0, snapshot.revision);
        if ((record.kind === "ticket_decision" || record.kind === "computer_handoff") && tk?.status === "waiting" && tk.waiting && !tk.waiting.requestId && !tk.waiting.cardId) {
          tk.waiting.requestId = record.id; tk.waiting.cardId = snapshot.cardId;
        }
      }
    });
    if (reusedInTx?.cardId) return { confirmation: reusedInTx, card: await this.#uiCards.get(reusedInTx.cardId) };
    if (staleInTx) return { confirmation: { id, callId: params.callId || undefined, cardId: card.cardId, cardInstanceId, cardRevision: card.revision, cardRevisionHighWater: card.revision, cardMountSeq: 1, supersededByWait: true, conversationId: params.conversationId, kind: params.kind, fingerprint: params.fingerprint, status: "denied", actionMap: {}, createdAt: Date.now(), executed: false, effect: "failed_pre_dispatch", payload: clone(params.payload) }, card };
    const confirmation = await this.getById(id, ctx);
    if (!confirmation || confirmation.cardId !== card.cardId) throw new Error("无法核对卡片对应的确认请求。");
    return { confirmation, card };
  }

  async resolveFromUiSubmitInTx(
    tx: Tx, cardId: string, actionId: string, values?: UiValues, opts?: { markExecuted?: boolean; dispatchNow?: boolean },
  ): Promise<PendingActionConfirmation | undefined> {
    const [doc, uiDoc] = await Promise.all([tx.doc(ActionConfirmationsDoc), tx.doc(UiCardsDoc)]);
    const hit = pendingCardAction(doc, cardId, actionId);
    if (!hit) return undefined;
    const { record, logical } = hit;
    if (record.payload.kind === "external_permission") {
      const p = record.payload, t = (await tx.doc(KuloStateDoc)).tickets[p.ticketId], e = t?.externalExecution;
      const permission = e?.pendingPermissions?.find(i => i.id === p.permissionId);
      if (!permission || !e?.runId || !t || t.status !== "running" || t.runEpoch !== p.runEpoch || t.originConversationId !== record.conversationId
        || effectiveConfirmationEffect(record) !== "none" || (logical !== "manual" && !permission.choices.some(c => c.id === logical))
        || externalPermissionFingerprint(t.id, t.runEpoch, permission, e.runId) !== record.fingerprint) {
        throw new KuloHttpError(409, "external_permission_changed", "待授权操作已变更，请重新核对。");
      }
    }
    const liveById = doc.byId?.[record.id];
    if (liveById && (liveById.status !== "pending" || liveById.cardId !== cardId || liveById.cardInstanceId !== record.cardInstanceId)) {
      return undefined;
    }
    const uiRev = uiDoc.cards?.[cardId]?.revision ?? record.cardRevision ?? 1;
    const settledRev = Math.max(record.cardRevisionHighWater ?? 0, uiRev + 1);
    const now = Date.now();
    if (logical === "manual") {
      const manualInstruction = typeof values?.instruction === "string" ? values.instruction.trim() : "", base = clone(record);
      doc.byCardId[cardId] = { ...base, status: "approved", resolvedAt: now, selectedChoiceId: "manual", manualInstruction, executed: true, cardRevision: settledRev, cardRevisionHighWater: settledRev } as PendingActionConfirmation & JsonObject;
      const live: PendingActionConfirmation = { ...base, actionMap: {}, status: "pending_orchestrator", selectedChoiceId: "manual", manualInstruction, executed: false, cardRevisionHighWater: settledRev, cardMountSeq: Math.max(1, record.cardMountSeq ?? 1) };
      delete live.callId; delete live.cardId; delete live.cardInstanceId; delete live.cardRevision; delete live.resolvedAt;
      (doc.byId ??= {})[record.id] = live as PendingActionConfirmation & JsonObject;
      return clone(live);
    }
    const stopDecision = record.payload.kind === "ticket_decision" && record.payload.options.find((o) => o.id === logical)?.action === "stop";
    const status = record.kind === "external_permission" ? "approved"
      : record.kind === "ticket_decision" ? (stopDecision ? "denied" : "approved") : (logical === "confirm" ? "approved" : "denied");
    Object.assign(record, {
      resolvedAt: now, selectedChoiceId: logical, status, cardRevision: settledRev, cardRevisionHighWater: settledRev,
      ...(opts?.dispatchNow && { effect: "dispatched" as const, dispatchedAt: now }),
      ...(opts?.markExecuted ? { executed: true, effect: "confirmed" as const } : {}),
    });
    writeRecord(doc, record);
    return clone(record);
  }

  async resolveManualByIdInTx(tx: Tx, idOrCardId: string, manualInstruction: string): Promise<PendingActionConfirmation | undefined> {
    const [doc, uiDoc] = await Promise.all([tx.doc(ActionConfirmationsDoc), tx.doc(UiCardsDoc)]);
    const record = findRecord(doc, idOrCardId);
    if (!record || !isPending(record.status)) return undefined;
    if (record.cardId && record.status === "pending") {
      const manualAct = Object.entries(record.actionMap).find(([, v]) => v === "manual")?.[0];
      if (manualAct) return this.resolveFromUiSubmitInTx(tx, record.cardId, manualAct, { instruction: manualInstruction });
    }
    const uiRev = (record.cardId ? uiDoc.cards?.[record.cardId]?.revision : undefined) ?? record.cardRevision ?? 0;
    const settledRev = Math.max(record.cardRevisionHighWater ?? 0, uiRev > 0 ? uiRev + 1 : 0);
    const now = Date.now(), base = clone(record);
    if (record.cardId) {
      doc.byCardId[record.cardId] = {
        ...base, status: "approved", resolvedAt: now, selectedChoiceId: "manual", manualInstruction,
        executed: true, cardRevision: settledRev || undefined, cardRevisionHighWater: settledRev,
      } as PendingActionConfirmation & JsonObject;
    }
    const live: PendingActionConfirmation = {
      ...base, actionMap: {}, status: "pending_orchestrator", selectedChoiceId: "manual", manualInstruction,
      executed: false, cardRevisionHighWater: settledRev, cardMountSeq: record.cardMountSeq ?? (record.cardId ? 1 : 0),
    };
    delete live.callId; delete live.cardId; delete live.cardInstanceId; delete live.cardRevision; delete live.resolvedAt;
    if (!doc.byId) doc.byId = {};
    doc.byId[record.id] = live as PendingActionConfirmation & JsonObject;
    return clone(live);
  }

  resolveFromUiSubmit(cardId: string, actionId: string, values?: UiValues, ctx: Context = BACKGROUND_CONTEXT): Promise<PendingActionConfirmation | undefined> {
    return this.#harness.commit((tx) => this.resolveFromUiSubmitInTx(tx, cardId, actionId, values), ctx);
  }

  async resolveProgrammaticallyInTx(
    tx: Tx,
    idOrCardId: string,
    resolution: { status: "approved" | "denied"; selectedChoiceId?: string; markExecuted?: boolean },
  ): Promise<{ resolved: PendingActionConfirmation; openCardId?: string } | undefined> {
    const doc = await tx.doc(ActionConfirmationsDoc);
    const r = findRecord(doc, idOrCardId);
    if (!r || r.executed || !isPending(r.status)) return undefined;
    const openCardId = r.cardId;
    Object.assign(r, { status: resolution.status, resolvedAt: Date.now(), executed: resolution.markExecuted ?? true });
    if (resolution.selectedChoiceId !== undefined) r.selectedChoiceId = resolution.selectedChoiceId;
    writeRecord(doc, r);
    return { resolved: clone(r), openCardId };
  }

  async settleCardAfterTx(cardId: string | undefined, status: "approved" | "denied", resultSummary: string): Promise<void> {
    if (!cardId) return;
    await this.#uiCards.settle(cardId, { status: status === "approved" ? "submitted" : "cancelled", resultSummary });
  }

  async markPreDispatchRejected(
    idOrCardId: string, reason: string, ctx: Context = BACKGROUND_CONTEXT, cas?: ActionConfirmationCardCas,
  ): Promise<boolean> {
    const clean = reason.slice(0, 400);
    const settledCard = await this.#commit(async (doc, tx) => {
      const r = doc.byCardId?.[idOrCardId] ?? findRecord(doc, idOrCardId);
      if (!r || r.status !== "pending" || r.executed === true || (r.effect !== undefined && r.effect !== "none")) return undefined;
      const liveById = doc.byId?.[r.id];
      if (liveById && (liveById.status !== "pending" || liveById.cardId !== r.cardId || liveById.cardInstanceId !== r.cardInstanceId)) return undefined;
      if ((cas?.requestId !== undefined && r.id !== cas.requestId) || (cas?.cardId !== undefined && r.cardId !== cas.cardId)
          || (cas?.expectedCardInstanceId !== undefined && r.cardInstanceId !== cas.expectedCardInstanceId)) return undefined;
      if (r.cardId) {
        if (!cas || cas.requestId !== r.id || cas.cardId !== r.cardId || cas.expectedCardRevision === undefined
            || (r.cardRevision !== undefined && r.cardRevision !== cas.expectedCardRevision)
            || (r.cardInstanceId !== undefined && cas.expectedCardInstanceId !== r.cardInstanceId)) return undefined;
        const cur = (await tx.doc(UiCardsDoc)).cards?.[r.cardId];
        if (!cur || cur.status !== "ready" || cur.revision !== cas.expectedCardRevision) return undefined;
      }
      const tId = "ticketId" in r.payload ? r.payload.ticketId : undefined;
      if (tId && !tId.startsWith("chat:") && (r.kind === "ticket_decision" || r.kind === "computer_handoff" || r.kind === "host_action")) {
        if (!cas?.expectedWaitingRequestId || cas.expectedWaitingRequestId !== r.id) return undefined;
        const tk = (await tx.doc(KuloStateDoc)).tickets?.[tId];
        if (cas.rejectedWhileNotActiveWait) {
          if (tk?.status === "waiting" && tk.waiting?.requestId === r.id) return undefined;
        } else if (!tk || tk.status !== "waiting" || tk.waiting?.requestId !== r.id || (r.cardId && tk.waiting.cardId !== r.cardId)) {
          return undefined;
        }
      }
      const nextRev = (r.cardRevision ?? 1) + 1;
      Object.assign(r, {
        status: "denied", resolvedAt: Date.now(), executed: false, effect: "failed_pre_dispatch", lastError: clean,
        ...(r.cardId ? { cardRevision: nextRev, cardRevisionHighWater: Math.max(r.cardRevisionHighWater ?? 0, nextRev) } : {}),
      });
      writeRecord(doc, r);
      const settled = r.cardId ? await this.#uiCards.settleInTx(tx, r.cardId, { status: "cancelled", resultSummary: clean }) : null;
      if (tId && !tId.startsWith("chat:")) (doc.ticketCardRevisionHighWater ??= {})[tId] = Math.max(doc.ticketCardRevisionHighWater[tId] ?? 0, settled?.revision ?? nextRev);
      return settled;
    }, ctx);
    if (settledCard) await this.#uiCards.notifyCardChanged(settledCard);
    return settledCard !== undefined;
  }

  async resolveProgrammatically(
    idOrCardId: string, resolution: { status: "approved" | "denied"; selectedChoiceId?: string; resultSummary: string; markExecuted?: boolean },
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<PendingActionConfirmation | undefined> {
    const out = await this.#harness.commit(async (tx) => {
      const res = await this.resolveProgrammaticallyInTx(tx, idOrCardId, resolution);
      const settledCard = res?.openCardId ? await this.#uiCards.settleInTx(tx, res.openCardId, { status: resolution.status === "approved" ? "submitted" : "cancelled", resultSummary: resolution.resultSummary }) : undefined;
      return res ? { ...res, settledCard } : undefined;
    }, ctx);
    if (out?.settledCard) await this.#uiCards.notifyCardChanged(out.settledCard);
    return out?.resolved;
  }

  markDispatched(idOrCardId: string, ctx: Context = BACKGROUND_CONTEXT): Promise<boolean> {
    return this.#mutate(idOrCardId, (r) => {
      if (["dispatched", "confirmed", "unknown"].includes(effectiveConfirmationEffect(r))) return false;
      r.effect = "dispatched"; r.dispatchedAt = Date.now(); delete r.lastError; return true;
    }, false, ctx);
  }

  async markOutcome(idOrCardId: string, effect: Exclude<ActionEffectState, "none" | "dispatched">, lastError?: string, ctx: Context = BACKGROUND_CONTEXT): Promise<void> {
    await this.#mutate<void>(idOrCardId, (r) => {
      if (effect === "failed_pre_dispatch" && (r.executed === true || r.effect === "confirmed" || r.effect === "unknown")) return;
      r.effect = effect;
      if (effect === "confirmed" || effect === "unknown") r.executed = true;
      if (lastError) r.lastError = lastError.slice(0, 400);
      else delete r.lastError;
    }, undefined, ctx);
  }

  reconcileDispatchedOnStartup(ctx: Context = BACKGROUND_CONTEXT): Promise<PendingActionConfirmation[]> {
    return this.#commit((doc) => {
      const recovered: PendingActionConfirmation[] = [];
      for (const r of iterRecords(doc)) {
        if (r.effect !== "dispatched") continue;
        Object.assign(r, { effect: "unknown", executed: true, lastError: "服务重启或切换期间操作状态未决，未自动重放，请先只读核验实际结果。" });
        writeRecord(doc, r);
        recovered.push(clone(r));
      }
      return recovered;
    }, ctx);
  }

  async settlePendingForTicket(
    ticketId: string, resultSummary: string, options: { excludeKinds?: readonly ActionConfirmationKind[] } = {}, ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<number> {
    const excluded = new Set(options.excludeKinds ?? []);
    const settledCards: UiCardSnapshot[] = [];
    const settled = new Set<string>();
    await this.#commit(async (doc, tx) => {
      const uiDoc = await tx.doc(UiCardsDoc);
      const openCards = new Set<string>();
      const now = Date.now();
      for (const r of iterRecords(doc)) {
        if ((!("ticketId" in r.payload) || r.payload.ticketId !== ticketId) || excluded.has(r.kind)) continue;
        if (r.status === "denied" && r.executed && r.cardId) {
          const card = uiDoc.cards?.[r.cardId];
          if (card && (card.status === "ready" || card.status === "failed")) openCards.add(r.cardId);
          continue;
        }
        if (!isPending(r.status) || r.executed || effectiveConfirmationEffect(r) !== "none") continue;
        Object.assign(r, { status: "denied", resolvedAt: now, executed: true, effect: "confirmed" });
        if (r.cardId) openCards.add(r.cardId);
        settled.add(r.id);
        writeRecord(doc, r);
      }
      for (const cardId of openCards) {
        const sc = await this.#uiCards.settleInTx(tx, cardId, { status: "cancelled", resultSummary });
        if (sc) settledCards.push(sc);
      }
    }, ctx);
    for (const sc of settledCards) await this.#uiCards.notifyCardChanged(sc);
    return settled.size;
  }

  markExecuted(idOrCardId: string, ctx: Context = BACKGROUND_CONTEXT): Promise<void> {
    return this.markOutcome(idOrCardId, "confirmed", undefined, ctx);
  }
}

export { KuloActionConfirmations as ActionConfirmationService };
