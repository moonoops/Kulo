import path from "node:path";
import type { Context } from "@earendil-works/chord/context";
import {
  AssistantEntry, ROOT_CONVERSATION_ID,
  type ConversationHandle, type ConversationId, type EntryRecord, type Harness, type JsonObject, type Tx,
} from "@earendil-works/pi-durable";
import type { EnvManager } from "@kulo/env";
import * as P from "@kulo/protocol";
import * as AR from "./agent-routing.js";
import { submitAutomaticChatInputWithMeta, type AcpMainBrainRelayDispatch, type AutomaticChatEntryKind } from "./chat-control.js";
import { chatRoutingData } from "./chat-submissions.js";
import type { KuloConnections } from "./connections.js";
import type { HubServices } from "./core/hub-kernel.js";
import { compact, isRecord, readNonEmptyString as nonEmpty } from "./core/validation.js";
import { writeDeliveryReceipt, type DeliveryIntent } from "./delivery-receipts.js";
import * as ER from "./env-routing-policy.js";
import type { HubDeliveryCoordinator } from "./hub-delivery-coordinator.js";
import type { HubRuntimeGates, LiveSettingsStore } from "./hub-kernel-ports.js";
import { shouldSubmitAsContextOnlyWrite } from "./main-brain-wake-gate.js";
import { ProjectError, type KuloProjects, type KuloProjectsState } from "./projects.js";
import type { createWorkerTicketTask } from "./scheduler.js";
import { isActiveSettingsConversation, parseSettingsTopicConversationId, SettingsAssistantDoc, type SettingsAssistantState } from "./settings-doc.js";
import { KuloSettingsDoc } from "./settings.js";
import * as S from "./state.js";
import { evaluateExecuteWorkerPermission } from "./worker-permission-policy.js";
export { evaluateExecuteWorkerPermission, hasHardExecuteRedline } from "./worker-permission-policy.js";
import { canAccessTicketInScope, resolveBoardCallerScope } from "./task-boards.js";
import { sameRecoveryScope } from "./task-recovery.js";
import { bumpModelEscalationEpoch, discardStagedMetadataInTx, stagedInfoOf } from "./ticket-card-view.js";
import { injectEventToolsInTx } from "./tool-surface.js";
import type { DispatchTicketParams } from "./tools-router.js";
import { TurnAbortedEntry } from "./turn-aborted.js";
import { KuloUserEntry } from "./ui-cards.js";
import type { KuloUploadStore } from "./uploads.js";
import { matchesTicketProjectBinding } from "./worker-project-scope.js";
import { requireConfirmedWorkerModel } from "./worker-model.js";

export { discardStagedMetadataInTx, matchesTicketProjectBinding, stagedInfoOf };

export interface TicketCoreDeps {
  harness: Harness; envManager: EnvManager; projects: KuloProjects; uploads: KuloUploadStore;
  connectionManager: KuloConnections; liveSettings: LiveSettingsStore;
  delivery: HubDeliveryCoordinator; runtimeGates: HubRuntimeGates;
}

export const MAX_EVIDENCE_PATHS = 40;
export const MAX_ORIGIN_TURN_INPUT_ENTRY_IDS = 64;
const EVIDENCE_TOOLS = new Set(["read", "edit"]);
const REVIEWABLE = new Set(["ready", "failed", "waiting"]);
const PRIVATE_SEG = /(?:^|[\\/])(?:\.kulo-state|\.kulo-env|\.secure)(?:[\\/]|$)/i;
const PROTECTED_WS_SEG = /(?:^|[\\/])(?:\.kulo-state|\.kulo-env|\.secure|\.ssh|\.gnupg|\.aws|\.kube|\.hermes|\.openclaw|\.pi|\.claude|\.codex|\.gemini|\.opencode|\.dsh|Library[\\/]Keychains)(?:[\\/]|$)|^(?:\/(?:etc|System|private\/etc|proc|sys|dev|boot)(?:\/|$))/i;
const SENSITIVE_READ_SEG = /(?:^|[\\/])(?:\.env(?:\.|$)|credentials\.json$)/i;
const SENSITIVE_WRITE_SEG = /(?:^|[\\/])(?:\.git(?:[\\/]|$)|\.env(?:\.|$)|credentials\.json$|\.bashrc$|\.zshrc$|\.profile$|\.bash_profile$|\.zprofile$|\.github[\\/]workflows(?:[\\/]|$))/i;
const EPHEMERAL_TABLE_RE = /(?:^|\/)table\/[A-Za-z0-9_-]+(?:-[a-z0-9-]{1,28})?$/i;
const POSIX_SYS = new Set(["etc", "usr", "bin", "sbin", "lib", "lib64", "proc", "sys", "dev", "boot", "var", "root", "tmp", "private", "System", "Library"]);
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const BAD_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export const isWinPath = (p: string) => /^[A-Za-z]:[\\/]|^\\\\/.test(p);
export const pathApiFor = (root: string) => (isWinPath(root) ? path.win32 : path.posix);
export const pathApiForPlatform = (plat?: string) => (plat === "win32" ? path.win32 : path.posix);
export const originConvIdOf = (t: Readonly<Pick<P.TicketRecord, "originConversationId">>) =>
  (t.originConversationId ?? Number(ROOT_CONVERSATION_ID)) as ConversationId;
export const androidTargetsOf = (t: Readonly<P.TicketRecord>) =>
  t.androidDeviceIds ?? (t.executionDomain === "android" ? [t.envId] : []);

export function failProject(status: number, code: string, msg: string, extra?: Record<string, unknown>): never {
  throw new ProjectError(status, code, msg, extra);
}

export function unpackServices<T>(init: T | ({ services: Partial<HubServices> } & Record<string, unknown>)): T {
  if (!init || typeof init !== "object" || !("services" in init)) return init;
  const { services, ...rest } = init as { services: Partial<HubServices> } & Record<string, unknown>;
  return {
    ...services,
    ...(services.settings ? { liveSettings: services.settings } : {}),
    ...(services.rootConversation ? { getRootConversation: () => services.rootConversation! } : {}),
    ...rest,
  } as unknown as T;
}

export function setTicketExecModeInTx(st: S.KuloDurableState, id: string, runEpoch: number, mode: P.ExecutionTrustMode) {
  st.ticketExecutionModes ??= {};
  st.ticketExecutionModes[id] = { runEpoch, mode };
}

export async function writeCmdReceiptInTx(
  tx: Tx, st: S.KuloDurableState, cmdId: string | undefined, ticketId: string,
  action: Parameters<typeof S.recordProcessedCommand>[3], intent?: DeliveryIntent,
) {
  S.recordProcessedCommand(st, cmdId, ticketId, action);
  await writeDeliveryReceipt(tx, intent, { ticketId });
}

export function createTicketWorkerEnv(
  env: Pick<EnvManager, "createWorkerExecutionEnv">, t: Readonly<P.TicketRecord>,
  opts: { dir?: string; readOnly?: boolean; executionMode?: P.ExecutionTrustMode; stagedTaskId?: string; executionKey?: string } = {},
) {
  return env.createWorkerExecutionEnv(t.envId, opts.dir ?? t.workspaceDir, compact({
    scratchDir: t.scratchDir, projectId: t.projectId, grantRevision: t.grantRevision,
    readOnly: opts.readOnly ?? t.readOnly, executionKey: opts.executionKey,
    executionMode: opts.executionMode, stagedTaskId: opts.stagedTaskId,
  }));
}

export function assertExternalRunMatch(
  res: P.ExternalAgentResponse, runId: string, t: Readonly<P.TicketRecord>,
  runEpoch?: number, msg = "客户端返回了不匹配的执行回执。", allowStarting = false,
): P.ExternalAgentRun {
  const r = res.type === "run" ? res.run : undefined;
  if (!r || r.id !== runId || r.taskId !== t.id || r.kind !== t.externalExecution!.binding.kind || (runEpoch !== undefined && r.runEpoch !== runEpoch)
    || (t.externalExecution!.modelRequirement && r.runEpoch !== t.runEpoch)) {
    throw new Error(msg);
  }
  if (!(allowStarting && r.state === "starting" && !t.externalExecution!.confirmedModelId && r.confirmedModelId === undefined
    && !r.text && !r.streamingThinking && !r.permissions.length && !r.clarifications?.length && !r.pendingReports?.length && !r.stagedDiff
    && r.events.every((event) => event.type === "state"))) requireConfirmedWorkerModel(t, r);
  return r;
}

export function resolveExternalThinking(
  extKind: P.ExternalAgentKind, models: NonNullable<P.ExternalClientConnection["models"]>,
  modelId: string | undefined, roleLevel?: P.RoleThinkingEffort, override?: P.RoleThinkingEffort, allowUnknown = false,
): { apply: boolean; value?: string } {
  const expId = nonEmpty(modelId);
  const tModel = expId ? models.find((m) => m.id === expId) : models.find((m) => m.isDefault);
  const pol = P.resolveExternalModelEffortPolicy(tModel, extKind, models);
  if (roleLevel && roleLevel !== "auto") {
    const ok = pol.capability !== "unsupported" && (pol.capability !== "supported" || pol.efforts.includes(roleLevel));
    return ok ? { apply: true, value: roleLevel } : { apply: false };
  }
  if (override === undefined) return { apply: pol.capability === "unsupported" };
  if (pol.capability === "unsupported" || override === "auto") return { apply: true, value: undefined };
  const adv = allowUnknown ? pol : P.resolveExternalModelEffortPolicy(tModel ?? (!expId ? models[0] : undefined), extKind, models);
  if (adv.capability !== "supported") {
    return allowUnknown ? { apply: true, value: override } : { apply: false };
  }
  if (adv.efforts.includes(override)) return { apply: true, value: override };
  if (!allowUnknown && override === "off" && adv.efforts.includes("none")) {
    return { apply: true, value: "none" };
  }
  return { apply: false };
}

export async function spawnWorkerTaskInTx(
  tx: Tx, workerTask: ReturnType<typeof createWorkerTicketTask>,
  t: Readonly<Pick<P.TicketRecord, "id" | "originConversationId">>,
  opts: { runEpoch: number; promptOverride: string | null; attachmentIds?: string[] },
) {
  return Number(await tx.createTask(
    workerTask,
    compact({ ticketId: t.id, runEpoch: opts.runEpoch, promptOverride: opts.promptOverride, attachmentIds: opts.attachmentIds }),
    { ownership: { kind: "conversation" }, conversationId: originConvIdOf(t), background: true },
  ));
}

export async function assertTicketProjectAuthorized(
  projects: Pick<KuloProjects, "get" | "ensureAuthorized">, env: Pick<EnvManager, "getEnvDescriptor">,
  t: Readonly<P.TicketRecord>, ctx: Context, opts?: { checkRevision?: boolean; bindingMsg?: string },
) {
  if (!t.projectId) return undefined;
  const proj = await projects.get(t.projectId, ctx);
  if (!matchesTicketProjectBinding(proj, t)) failProject(409, "project_binding_changed", opts?.bindingMsg ?? "项目位置已改变，请创建新任务。");
  if (opts?.checkRevision && t.projectRevision !== undefined && proj.revision !== t.projectRevision) {
    failProject(409, "project_revision_changed", `项目基线版本已变更（原版本 ${t.projectRevision}，当前版本 ${proj.revision}），为避免盲目覆写请先核对差异或创建新任务。`, { projectId: proj.id });
  }
  if (env.getEnvDescriptor(t.envId)?.online) await projects.ensureAuthorized(proj.id, ctx);
  return proj;
}

export function isTicketOriginTopicAlive(
  st: Readonly<S.KuloDurableState>, sets: Readonly<SettingsAssistantState> | undefined,
  tid: string | undefined, requireUnarchived = false,
) {
  const sc = parseSettingsTopicConversationId(tid);
  if (sc !== null) return isActiveSettingsConversation(sc, sets);
  const origin = st.topics?.[tid ?? "root"];
  return Boolean(origin && origin.deletedAt === undefined && (!requireUnarchived || !origin.archived));
}

export function suppressTicketRecoveryLineage(
  st: S.KuloDurableState, origin: Readonly<P.TicketRecord>,
  prior: NonNullable<P.TicketRecord["recovery"]>, now: number,
) {
  const rootId = prior.rootTicketId ?? origin.id;
  for (const rel of Object.values(st.tickets)) {
    if (rel.id !== origin.id && sameRecoveryScope(origin, rel) && rel.recovery?.startedAt === prior.startedAt && (rel.recovery.rootTicketId ?? rel.id) === rootId) {
      rel.recovery = undefined;
      rel.autoRecoverySuppressed = true;
      rel.updatedAt = now;
    }
  }
}

export function collectSupersededAncestors(st: Readonly<S.KuloDurableState>, origin: Readonly<P.TicketRecord>) {
  const out: P.TicketRecord[] = [];
  const seen = new Set([origin.id]);
  const pending = [...(origin.supersedes ?? [])];
  while (pending.length) {
    const id = pending.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    const anc = st.tickets[id];
    if (!anc || !sameRecoveryScope(origin, anc)) continue;
    out.push(anc);
    if (anc.supersedes?.length) pending.push(...anc.supersedes);
  }
  return out;
}

export async function submitOriginEventInTx(
  tx: Tx, origin: ConversationHandle,
  opts: {
    content: string | ((ctx: { isAcp: boolean }) => string); requestId: string; entryKind: AutomaticChatEntryKind;
    entryData: Record<string, unknown>; eventTools?: readonly string[];
  },
): Promise<{ submissionId?: import("@earendil-works/pi-durable").SubmissionId; acpRelay?: AcpMainBrainRelayDispatch }> {
  const settings = await tx.doc(KuloSettingsDoc), st = await tx.doc(S.KuloStateDoc);
  const isAcp = shouldSubmitAsContextOnlyWrite(P.isMainBrainProviderId(settings.model?.mainBrain?.provider), Number(origin.id), st,
    typeof opts.entryData.ticketId === "string" ? st.tickets[opts.entryData.ticketId]?.relayAssistant : undefined);
  if (!isAcp && opts.eventTools?.length) await injectEventToolsInTx(tx, origin.id, opts.eventTools);
  const content = typeof opts.content === "function" ? opts.content({ isAcp }) : opts.content;
  return submitAutomaticChatInputWithMeta(tx, origin, {
    type: "input", content, whenBusy: "followUp", requestId: opts.requestId,
    entry: { kind: opts.entryKind, data: opts.entryData as JsonObject },
  });
}

// A scheduled worker can write unless it is explicitly read-only. Allow a
// minute of timer jitter. A known external action cannot be retried offline.
export function missedScheduledWrite(t: Readonly<P.TicketRecord>, now: number, offline = false) {
  const due = t.schedule?.nextRunAt;
  return t.status === "waiting" && due != null && due <= now && (offline && Boolean(t.outwardActions?.length) || now - due >= 60_000) &&
    (!t.readOnly || Boolean(t.outwardActions?.length));
}

export function pauseMissedWrite(t: P.TicketRecord, now: number) {
  const schedule = t.schedule!;
  const plan = { ...schedule.plan, revision: (schedule.plan?.revision ?? 0) + 1, pauseReason: "已错过可能对外操作的时间，请确认后重新安排。" };
  schedule.plan = plan;
  schedule.nextRunAt = null;
  t.activeTaskId = t.wakePending = undefined;
  t.waiting = { reason: "time", since: now, detail: plan.pauseReason };
  t.updatedAt = now;
}

export async function requeueTicketRunInTx(
  tx: Tx, st: S.KuloDurableState, t: P.TicketRecord,
  o: {
    workerTask: ReturnType<typeof createWorkerTicketTask>; prompt: string; attachmentIds?: string[];
    devicesOnline: boolean; cleanupPending: boolean; summary: string; now: number;
    execMode?: P.ExecutionTrustMode; preserveEscalation?: boolean;
  },
) {
  if (t.schedule?.plan?.pauseReason || t.schedule?.plan?.cancelledAt) return { created: false };
  if (missedScheduledWrite(t, o.now, !o.devicesOnline)) {
    pauseMissedWrite(t, o.now);
    return { created: false };
  }
  if (!o.devicesOnline || o.cleanupPending || S.hasActiveSubagents(st, t.id)) {
    t.resumePrompt = o.prompt;
    if (o.attachmentIds) t.resumeAttachmentIds = o.attachmentIds;
    t.wakePending = true;
    t.cleanupPending = o.cleanupPending;
    S.transitionTicketStatus(t, "waiting", o.now);
    t.waiting = { reason: "env", since: o.now, detail: o.cleanupPending ? "等待确认旧执行已清理" : "等待执行设备上线" };
    return { created: false };
  }
  const prev = t.runEpoch, next = prev + 1;
  if (t.delegation) { delete t.delegation.admission; delete t.delegation.review; }
  if (t.externalExecution) {
    delete t.externalExecution.runId;
    delete t.externalExecution.confirmedModelId;
    delete t.externalExecution.pendingPermissions;
    delete t.externalExecution.pendingClarifications;
    delete t.externalExecution.userPromptedPermissions;
    delete t.externalExecution.stagedAppliedAt;
  }
  const taskId = await spawnWorkerTaskInTx(tx, o.workerTask, t, { runEpoch: next, promptOverride: o.prompt, attachmentIds: o.attachmentIds });
  t.runEpoch = next;
  if (o.preserveEscalation !== false) bumpModelEscalationEpoch(t, prev, next);
  const mode = o.execMode ?? st.ticketExecutionModes?.[t.id]?.mode;
  if (mode) setTicketExecModeInTx(st, t.id, next, mode);
  S.transitionTicketStatus(t, "queued", o.now);
  t.activeTaskId = taskId;
  t.waiting = t.resumePrompt = t.resumeAttachmentIds = t.wakePending = undefined;
  if (t.schedule) t.schedule.nextRunAt = null;
  t.cleanupPending = false;
  delete t.finalRelay;
  delete t.finalRelayPending;
  t.latestReport = { state: "progress", summary: o.summary, at: o.now };
  return { created: true };
}

export function computeNextRepeatRunAt(s: NonNullable<P.TicketRecord["schedule"]>, now: number) {
  const ms = s.repeatEverySeconds! * 1000;
  return s.nextRunAt && s.nextRunAt > now ? s.nextRunAt : s.executeAt + (Math.floor((now - s.executeAt) / ms) + 1) * ms;
}

export async function scheduleNextRepeatInTx(
  tx: Tx, st: S.KuloDurableState, t: P.TicketRecord, now: number,
  opts: { requireUnarchived?: boolean; resetNextRun?: boolean; taskId?: number; workerTask?: ReturnType<typeof createWorkerTicketTask> },
): Promise<{ scheduled: boolean; waiting: boolean; nextRunAt?: number }> {
  if (t.status !== "ready" || !t.schedule?.repeatEverySeconds || t.schedule.deletedAt !== undefined || t.schedule.plan?.pauseReason) {
    return { scheduled: false, waiting: false };
  }
  if (!isTicketOriginTopicAlive(st, await tx.doc(SettingsAssistantDoc), t.originTopicId, Boolean(opts.requireUnarchived))) {
    return { scheduled: false, waiting: false };
  }
  const nextRunAt = computeNextRepeatRunAt(opts.resetNextRun ? { ...t.schedule, nextRunAt: null } : t.schedule, now);
  t.schedule.nextRunAt = nextRunAt;
  t.updatedAt = now;
  if (S.hasPendingWorkspaceApply(t)) return { scheduled: true, waiting: false, nextRunAt };
  t.waiting = { reason: "time", since: now, until: nextRunAt, detail: "等待下次定时执行" };
  S.transitionTicketStatus(t, "waiting", now);
  t.activeTaskId = opts.taskId ?? (opts.workerTask ? await spawnWorkerTaskInTx(tx, opts.workerTask, t, { runEpoch: t.runEpoch, promptOverride: null }) : undefined);
  return { scheduled: true, waiting: true, nextRunAt };
}

export function validateReviewTargetTicket(
  st: Readonly<S.KuloDurableState> | undefined, projs: Readonly<KuloProjectsState> | undefined,
  sets: Readonly<SettingsAssistantState> | undefined, callerConvId: number, targetId: string,
) {
  const target = st?.tickets?.[targetId.trim()];
  if (!target) failProject(404, "review_ticket_not_found", `待评审任务 '${targetId}' 不存在。`);
  if (!REVIEWABLE.has(target.status)) {
    failProject(409, "review_ticket_not_ready", `任务 '${target.id}' 当前状态为 ${target.status}；只能评审已落定的非运行任务（ready / failed / waiting）。`);
  }
  if (!canAccessTicketInScope(target, resolveBoardCallerScope(st, projs, sets, callerConvId), st, projs)) {
    failProject(403, "ticket_scope_denied", "当前会话无权评审该任务。");
  }
  return target;
}

export function isInsideDir(api: typeof path.posix | typeof path.win32, root: string, c: string) {
  const rel = api.relative(root, c);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${api.sep}`) && !api.isAbsolute(rel));
}

export function validateWorkspaceDirSyntax(rawDir: string): { api: typeof path.posix | typeof path.win32; resolved: string } {
  const raw = rawDir.trim();
  if (!raw || raw.length > 4096 || /[\u0000-\u001f]/.test(raw) || raw.startsWith("~") || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(raw)) {
    failProject(400, "invalid_workspace_dir", "工作目录路径无效。");
  }
  const api = pathApiFor(raw);
  if (!api.isAbsolute(raw)) failProject(400, "invalid_workspace_dir", "工作目录必须是绝对路径。");
  const resolved = api.resolve(raw);
  if (resolved === api.parse(resolved).root || PROTECTED_WS_SEG.test(resolved)) {
    failProject(403, "workspace_dir_protected", "工作目录指向系统根目录或受保护敏感目录，已拒绝。");
  }
  return { api, resolved };
}

export function bindWorkspaceDirToProject(
  p: DispatchTicketInput,
  projects: readonly P.ProjectRecord[],
  opts: { canonicalizeLocal?: (dir: string) => string; isLocalEnv?: (envId: string) => boolean } = {},
): DispatchTicketInput {
  const raw = nonEmpty(p.workspaceDir);
  if (!raw || nonEmpty(p.projectId)) return p;
  const { resolved } = validateWorkspaceDirSyntax(raw);
  const reqEnv = nonEmpty(p.envId);
  let best: { proj: P.ProjectRecord; projRoot: string; rel: string } | undefined;
  for (const proj of projects) {
    if (proj.deletedAt || (reqEnv && proj.deviceId !== reqEnv)) continue;
    const pApi = pathApiFor(proj.workspaceDir);
    const projRoot = pApi.resolve(proj.workspaceDir);
    const cands = [resolved];
    if (opts.canonicalizeLocal && opts.isLocalEnv?.(proj.deviceId)) {
      try {
        const canon = pApi.resolve(opts.canonicalizeLocal(resolved));
        if (canon !== resolved) cands.push(canon);
      } catch { /* ignore */ }
    }
    const hit = cands.find((c) => isInsideDir(pApi, projRoot, c));
    if (!hit) continue;
    if (!best || projRoot.length > best.projRoot.length) {
      best = { proj, projRoot, rel: pApi.relative(projRoot, hit) };
    }
  }
  if (!best) return p;
  const nextScope = best.rel && !p.scope.includes(best.rel) ? `${p.scope.trim()} (subdir: ${best.rel})` : p.scope;
  return {
    ...p,
    projectId: best.proj.id,
    envId: reqEnv ?? best.proj.deviceId,
    workspaceDir: best.proj.workspaceDir,
    scope: nextScope,
  };
}

export function assertModelWorkspaceDirAllowed(
  rawDir: string,
  envRootDir: string,
  opts: { isReadOnly?: boolean; canonicalize?: (dir: string) => string } = {},
): void {
  const { api, resolved } = validateWorkspaceDirSyntax(rawDir);
  if (!envRootDir?.trim()) {
    failProject(403, "workspace_dir_unauthorized", "工作目录不在已授权项目或目标设备工作区根目录内，请先授权为项目或使用已授权项目目录。");
  }
  const norm = (d: string) => {
    const r = api.resolve(d);
    if (!opts.canonicalize) return r;
    try { return api.resolve(opts.canonicalize(r)); } catch { return r; }
  };
  const cand = norm(resolved), root = norm(envRootDir);
  if (!isInsideDir(api, root, cand) || (!opts.isReadOnly && cand === root)) {
    failProject(403, "workspace_dir_unauthorized", "工作目录不在已授权项目或目标设备工作区根目录内，请先授权为项目或使用已授权项目目录。");
  }
}

const ALLOW_ONCE_FALLBACK_RE = /^(?:allow[_-]?once|approve[_-]?once|once|allow)$/i;
const UNSAFE_CHOICE_RE = /always|forever|session|global|reject|deny|cancel/i;

function pickSingleUseAllowChoice(choices: Readonly<P.ExternalAgentPermission["choices"]>): string | undefined {
  const exact = choices.find((c) => c.kind === "allow_once");
  if (exact) return exact.id;
  if (choices.some((c) => Boolean(c.kind))) return undefined;
  const safe = choices.find((c) =>
    (ALLOW_ONCE_FALLBACK_RE.test(c.id.trim()) || ALLOW_ONCE_FALLBACK_RE.test(c.label.trim()))
    && !UNSAFE_CHOICE_RE.test(`${c.id} ${c.label}`),
  );
  return safe?.id;
}

/** Before structured questions, Codex input masqueraded as a permission.
 * A real command decision or a scoped privilege request is still actionable. */
export function isLegacyCodexQuestion(
  kind: P.ExternalAgentKind, capabilities: readonly string[] | undefined, perm: Readonly<P.ExternalAgentPermission>,
) {
  if (kind !== "codex" || capabilities?.includes(P.EXTERNAL_AGENT_CLARIFICATION_CAPABILITY)
      || !/^codex:[a-f0-9]{64}$/.test(perm.id)) return false;
  if (perm.choices.some((c) => c.id === "continue" && c.label === "Proceed with best judgment")) return true;
  return !!perm.choices.length && perm.choices.every((c, i) => c.id === String(i))
    && !perm.choices.some((c) => /^(accept|acceptForSession|decline|cancel)$|^\{"(acceptWithExecpolicyAmendment|applyNetworkPolicyAmendment)":/.test(c.label));
}

/**
 * Pure hub-side worker permission auto-resolve policy.
 * Returns a single-use allow choice id ONLY when the request is provably safe and strictly inside
 * the ticket's authorized workspace scope; otherwise returns undefined to escalate normally.
 */
export function evaluateInScopeWorkerPermission(
  ticket: Readonly<P.TicketRecord>,
  perm: Readonly<P.ExternalAgentPermission>,
  trustMode: P.ExecutionTrustMode = "sandboxed",
): string | undefined {
  const allowId = pickSingleUseAllowChoice(perm.choices);
  if (!allowId) return undefined;
  const kind = perm.toolKind?.trim().toLowerCase();
  if (!kind) return undefined;
  if (kind === "think") return allowId;

  const isExecuteKind = kind === "execute";
  const isReadKind = kind === "read" || kind === "search";
  const isEditKind = kind === "edit";
  const isDeleteOrMove = kind === "delete" || kind === "move";
  if (!isExecuteKind && !isReadKind && !isEditKind && !isDeleteOrMove) return undefined;
  const readOnly = P.isEffectiveExternalReadOnly(ticket);
  if (!isExecuteKind && !isReadKind && readOnly) return undefined;

  const locs = perm.locations?.filter((l): l is string => typeof l === "string" && l.trim().length > 0);
  if (!isExecuteKind && !locs?.length) return undefined;

  const ext = ticket.externalExecution;
  const stagedCwd = ext?.stagedCwd?.trim() || undefined;
  const isStaged = ext?.workspaceMode === "staged" && Boolean(stagedCwd);
  const wsDir = ticket.workspaceDir?.trim() || undefined;
  const scratchDir = ticket.scratchDir?.trim() || undefined;
  const baseCwd = stagedCwd || wsDir;
  if (!baseCwd) return undefined;
  const api = pathApiFor(baseCwd);
  const cleanRoots = (dirs: Array<string | undefined>) =>
    dirs.filter((d): d is string => Boolean(d?.trim())).map((d) => api.resolve(d));

  const isEphemeral = Boolean(!ticket.projectId && wsDir && EPHEMERAL_TABLE_RE.test(wsDir.replace(/\\/g, "/").replace(/\/+$/, "")));
  const allowedRoots = (isReadKind || isExecuteKind)
    ? cleanRoots([stagedCwd, wsDir, scratchDir])
    : isEditKind
      ? cleanRoots(isStaged ? [stagedCwd, scratchDir] : [wsDir, scratchDir])
      : cleanRoots([stagedCwd, scratchDir, isEphemeral ? wsDir : undefined]);
  if (!allowedRoots.length) return undefined;

  for (const rawLoc of locs ?? []) {
    const loc = rawLoc.trim();
    if (!loc || loc.length > 4096 || /[\u0000-\u001f]/.test(loc) || loc.startsWith("~")) return undefined;
    const resolved = api.isAbsolute(loc) ? api.resolve(loc) : api.resolve(baseCwd, loc);
    if (resolved === api.parse(resolved).root || PROTECTED_WS_SEG.test(resolved)) return undefined;
    if ((isReadKind || isExecuteKind) ? SENSITIVE_READ_SEG.test(resolved) : SENSITIVE_WRITE_SEG.test(resolved)) return undefined;
    if (!allowedRoots.some((root) => isInsideDir(api, root, resolved))) return undefined;
  }
  if (isExecuteKind) {
    const cmd = (perm.command ?? perm.title ?? "").trim();
    const ok = evaluateExecuteWorkerPermission({
      command: cmd, commandTruncated: perm.commandTruncated, trustMode, readOnly, allowedRoots, baseCwd, pathApi: api, isInsideDir, sensitiveReadRe: SENSITIVE_READ_SEG,
    });
    return ok ? allowId : undefined;
  }
  return allowId;
}

export function collectCoordinatorEvidencePaths(
  entries: readonly EntryRecord[], opts: { redact?: (t: string) => string; limit?: number } = {},
) {
  const limit = Math.max(0, Math.min(opts.limit ?? MAX_EVIDENCE_PATHS, MAX_EVIDENCE_PATHS));
  const seen = new Set<string>(), paths: string[] = [];
  for (const entry of entries) {
    if (paths.length >= limit || !AssistantEntry.is(entry)) continue;
    const msg = entry.model?.[0];
    if (msg?.role !== "assistant") continue;
    for (const b of msg.content) {
      if (b.type !== "toolCall" || !EVIDENCE_TOOLS.has(b.name)) continue;
      const raw = (b.arguments as { path?: unknown } | undefined)?.path;
      const c = typeof raw === "string" ? raw.trim().replace(/^@/, "") : "";
      if (!c || c.length > 1_024 || !(c.startsWith("/") || isWinPath(c)) || /[\u0000-\u001f]/.test(c) || PRIVATE_SEG.test(c)) {
        continue;
      }
      const safe = opts.redact ? opts.redact(c) : c;
      if (safe !== c || seen.has(safe)) continue;
      seen.add(safe);
      paths.push(safe);
      if (paths.length >= limit) break;
    }
  }
  return paths;
}

export function formatEvidenceManifest(paths: readonly string[]) {
  if (!paths.length) return "";
  let line = "Coordinator already inspected these paths on this Env (paths only; re-read only what you need): ";
  for (const [i, entry] of paths.entries()) {
    const next = `${i ? ", " : ""}${entry}`;
    if (line.length + next.length > 2_000) return `${line}, …`;
    line += next;
  }
  return line;
}

export function extractAbsolutePaths(text: string, api: typeof path.posix | typeof path.win32 = path.posix) {
  const found: string[] = [];
  const re = api === path.win32
    ? /(?:^|[\s"'`(（「:：,，])([A-Za-z]:\\(?:[^\s"'`<>|*?\r\n\\]+\\?)*)/g
    : /(?:^|[\s"'`(（「:：,，=])(\/(?:[\w.@%+~-]+\/?)+)/g;
  for (const m of text.matchAll(re)) {
    const raw = m[1]!.replace(/[.,;:。，；：)）」]+$/u, "");
    if (raw.length > 1) found.push(raw);
    if (found.length >= 64) break;
  }
  return found;
}

export function isDedicatedRemoteRoot(i: { isLocal: boolean; rootDir: string | undefined }) {
  if (i.isLocal || !i.rootDir?.trim()) return false;
  const api = pathApiFor(i.rootDir);
  const parts = api.resolve(i.rootDir).split(/[\\/]+/).filter(Boolean);
  if (api === path.win32) {
    const rest = parts.slice(1).map((p) => p.toLowerCase());
    return rest.length > 0 && rest[0] !== "windows" && !(rest[0] === "users" && rest.length <= 2);
  }
  return parts.length > 0 && !POSIX_SYS.has(parts[0]!) && !((parts[0] === "home" || parts[0] === "Users") && parts.length <= 2);
}

export function inferDispatchWorkspace(i: {
  envRootDir: string; isReadOnly: boolean; texts: readonly (string | undefined)[];
  coordinatorReadPaths?: readonly string[]; isRemoteDedicatedRoot?: boolean;
}): { kind: "inferred" | "env_root_readonly"; dir: string } | { kind: "default" } {
  if (!i.isReadOnly || !i.envRootDir?.trim()) return { kind: "default" };
  const api = pathApiFor(i.envRootDir), root = api.resolve(i.envRootDir);
  const refs = [
    ...i.texts.flatMap((t) => (t ? extractAbsolutePaths(t, api) : [])),
    ...(i.coordinatorReadPaths ?? []).filter((c) => api.isAbsolute(c) && !/[\\/]$/.test(c)),
  ].slice(0, 64);
  const dirs = refs.map((c) => (/[\\/]$/.test(c) ? api.resolve(c) : api.dirname(api.resolve(c)))).filter((c) => isInsideDir(api, root, c));
  if (dirs.length) {
    const eq = (a: string, b: string) => (api === path.win32 ? a.toLowerCase() === b.toLowerCase() : a === b);
    const prefix = dirs.map((d) => api.resolve(d).split(api.sep)).reduce((acc, parts) => {
      let k = 0;
      while (k < acc.length && k < parts.length && eq(parts[k]!, acc[k]!)) k++;
      return acc.slice(0, k);
    });
    const common = prefix.join(api.sep) || api.sep;
    if (isInsideDir(api, root, common)) return { kind: "inferred", dir: common };
  }
  return i.isRemoteDedicatedRoot ? { kind: "env_root_readonly", dir: root } : { kind: "default" };
}

export interface ModelOriginTurn { conversationId: number; inputEntryIds: readonly number[]; }
export type DispatchTicketInput = DispatchTicketParams & { ownerAssistant?: P.TopicAssistant; originTurn?: ModelOriginTurn; collabMode?: "sync_wait" | "async_report" };
export const hasModelDispatchOrigin = (p: Pick<DispatchTicketInput, "originToolTaskId" | "originTurn">) =>
  p.originToolTaskId !== undefined || p.originTurn !== undefined;
export const isModelDispatch = (p: Pick<DispatchTicketInput, "parentTicketId" | "originToolTaskId" | "originTurn">) =>
  !p.parentTicketId && hasModelDispatchOrigin(p);
export const isTrustedManualDispatch = (p: Pick<DispatchTicketInput, "originToolTaskId" | "originTurn">) =>
  p.originToolTaskId === undefined && p.originTurn === undefined;

export function normalizeModelOriginTurn(turn: ModelOriginTurn | undefined, expectedConvId?: number, toolTaskId?: number) {
  if (turn === undefined) return undefined;
  const bad = (msg: string): never => failProject(400, "invalid_origin_turn", msg);
  if (toolTaskId !== undefined) bad("不能同时指定工具任务来源与回合来源。");
  if (!isRecord(turn)) bad("任务来源回合无效。");
  const posInt = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 1;
  if (!posInt(turn.conversationId)) bad("任务来源会话无效。");
  if (expectedConvId !== undefined && expectedConvId !== turn.conversationId) {
    failProject(409, "origin_turn_conversation_mismatch", "任务来源回合与当前会话不一致。");
  }
  const ids = turn.inputEntryIds;
  if (!Array.isArray(ids) || !ids.length || ids.length > MAX_ORIGIN_TURN_INPUT_ENTRY_IDS) bad("任务来源回合缺少有效输入消息记录。");
  if (ids.some((id) => !posInt(id))) bad("任务来源回合包含无效消息编号。");
  return { conversationId: turn.conversationId, inputEntryIds: [...new Set(ids)].sort((a, b) => a - b) };
}

export function selectOriginTurnControlInputs(entries: readonly EntryRecord[]) {
  const inputs: EntryRecord[] = [];
  for (const entry of [...entries].sort((a, b) => Number(b.id) - Number(a.id))) {
    if (inputs.length && (AssistantEntry.is(entry) || TurnAbortedEntry.is(entry))) break;
    if (!S.isRecoveryInputBoundary(entry)) continue;
    if (S.isInternalCoordinatorInputEntry(entry) || S.isLegacyInternalUserEntry(entry)) return inputs.length ? inputs : [entry];
    inputs.push(entry);
  }
  return inputs;
}

export function collectPriorUserTurns(
  entries: readonly EntryRecord[], excludeIds: ReadonlySet<EntryRecord["id"]>, limit = 12,
): ER.PriorUserDeviceTurn[] {
  const turns: ER.PriorUserDeviceTurn[] = [];
  for (const entry of [...entries].reverse()) {
    if (excludeIds.has(entry.id) || !KuloUserEntry.is(entry)) continue;
    const r = chatRoutingData(entry);
    turns.push({ text: r.text, targetDeviceId: r.targetDeviceId || undefined, sourceDeviceId: r.source?.deviceId });
    if (turns.length >= limit) break;
  }
  return turns;
}

type DurableTopic = NonNullable<S.KuloDurableState["topics"]>[string];
export interface DispatchSourceContext {
  intent?: P.AgentDispatchIntent; entryId?: number; inheritedAssignment?: P.AgentAssignment;
  relaySettledReady?: boolean; relayTicketId?: string; relayRequestId?: string; input?: EntryRecord; continuing?: boolean;
}

export const areTicketDevicesOnline = (t: Readonly<P.TicketRecord>, getEnv: (id: string) => P.EnvNodeDescriptor | undefined) =>
  (t.envId === P.HUB_REMOTE_ENV_ID || P.isHubRemoteAgentBinding(t.externalExecution?.binding) || Boolean(getEnv(t.envId)?.online)) && androidTargetsOf(t).every((id) => {
    const d = getEnv(id);
    return Boolean(d?.online && P.hasAndroidNativeCapability(d) && d.android?.enabled && !d.android.paused);
  });

export const isOnlineTicket = (env: Pick<EnvManager, "getEnvDescriptor">, t: Readonly<P.TicketRecord>) =>
  areTicketDevicesOnline(t, (id) => env.getEnvDescriptor(id));

export function findPendingMergeBlocker(st: Readonly<S.KuloDurableState> | undefined, cur: Readonly<P.TicketRecord> | undefined) {
  if (!st || !cur || cur.readOnly || cur.executionDomain === "android" || cur.status !== "queued") return undefined;
  const b = Object.values(st.tickets).find((o) => o.id !== cur.id && S.hasPendingWorkspaceApply(o) && S.ticketsShareWriteScope(cur, o));
  return b ? { ticketId: b.id, title: b.title } : undefined;
}

export function bindDispatchedAttachments(uploads: KuloUploadStore, t: Readonly<P.TicketRecord>) {
  if (!t.inputAttachmentIds?.length) return;
  uploads.bindAttachments(t.inputAttachmentIds, `conversation:${t.workerConversationId}`);
  uploads.bindAttachments(t.inputAttachmentIds, `ticket:${t.id}`);
}

export function bindTicketUpload(uploads: KuloUploadStore, saved: P.ChatAttachment, t: Readonly<P.TicketRecord>, ownerId: string) {
  for (const s of [`ticket:${t.id}`, `conversation:${t.workerConversationId}`, ...(t.originConversationId !== undefined ? [`conversation:${t.originConversationId}`] : [])]) {
    uploads.bindAttachments([saved], s, ownerId);
  }
}

export const stripExternalDispatchPolicy = (roles: Readonly<Record<string, P.RolePreset>>, _android: boolean) => roles;

export function checkDispatchAdmission(i: {
  state: Readonly<S.KuloDurableState> | undefined; paused: boolean; params: Readonly<DispatchTicketInput>;
  originConversationId: number; dispatchSource: DispatchSourceContext; activeRoles: Readonly<Record<string, P.RolePreset>>;
  externalClients?: Readonly<Record<string, P.ExternalClientConnection>>; language?: P.KuloLanguage;
  mainBrain?: AR.SelfDispatchMainBrainInput; onlineEnvIds?: ReadonlySet<string>;
}) {
  const p = i.params;
  const exId = i.state && Object.hasOwn(i.state.commandIndex, p.commandId) ? i.state.commandIndex[p.commandId] : undefined;
  const prior = exId ? i.state?.tickets[exId] : undefined;
  if (!prior) {
    if (i.paused) throw new Error("新任务派发当前已暂停，请先在「角色与运行 -> 运行设置」中恢复处理。");
    if (!nonEmpty(p.commandId) || BAD_KEYS.has(p.commandId)) failProject(400, "invalid_command_id", "派单标识无效。");
    return undefined;
  }
  if (originConvIdOf(prior) !== i.originConversationId || prior.parentTicketId !== p.parentTicketId) {
    failProject(409, "dispatch_command_conflict", "该派单标识已用于其他任务，请使用新的标识。");
  }
  if (i.dispatchSource.intent || i.dispatchSource.inheritedAssignment) {
    const choice = AR.resolveAgentDispatch({
      roles: i.activeRoles, externalClients: i.externalClients, language: i.language, ...i.dispatchSource,
      requestedRole: prior.role, taskKind: prior.agentAssignment?.taskKind ?? p.taskKind,
      projectId: prior.projectId, envId: prior.envId, trustedManual: true,
      mainBrain: i.mainBrain, onlineEnvIds: i.onlineEnvIds,
    });
    if (choice.role !== prior.role) failProject(409, "agent_binding_conflict", "该派单标识已经绑定其他 Agent，请为新的用户指派创建新任务。");
  }
  return prior;
}

export function parseDispatchSchedule(raw: string | undefined, repeatSec: number | undefined, hasRec: boolean) {
  const executeAt = raw === undefined ? undefined : Date.parse(raw);
  if (raw !== undefined && (typeof raw !== "string" || !ISO_RE.test(raw) || !Number.isSafeInteger(executeAt) || executeAt! < 0)) {
    failProject(400, "invalid_schedule", "执行时间必须是带时区的有效 ISO 8601 时间。");
  }
  if (repeatSec !== undefined && (executeAt === undefined || !Number.isSafeInteger(repeatSec) || repeatSec <= 0 || repeatSec * 1000 > 8_640_000_000_000_000 - executeAt)) {
    failProject(400, "invalid_schedule", "重复间隔必须是正整数秒，并指定首次执行时间。");
  }
  if (hasRec && executeAt !== undefined) failProject(403, "recovery_schedule_denied", "自动恢复不能新建定时计划。");
  return executeAt;
}

export function resolveDispatchDomain(i: {
  params: Readonly<DispatchTicketInput>; sender: ReturnType<typeof chatRoutingData>; dispatchSource: DispatchSourceContext;
  recoveryTicket?: Readonly<P.TicketRecord>; originTopic?: Readonly<DurableTopic>; reviewTarget?: Readonly<P.TicketRecord>;
  inputAttachmentIds: readonly string[]; priorUserTurns: readonly ER.PriorUserDeviceTurn[]; envs: readonly P.EnvNodeDescriptor[];
  activeRoles: Readonly<Record<string, P.RolePreset>>; activeBrowserEnvId?: string;
  getEnvDescriptor: (id: string) => P.EnvNodeDescriptor | undefined;
}) {
  const { params: p, recoveryTicket: rec, dispatchSource: src, getEnvDescriptor: getEnv } = i;
  if (p.executionDomain !== undefined && p.executionDomain !== "android" && p.executionDomain !== "computer") {
    failProject(400, "invalid_execution_domain", "任务执行类型无效。");
  }
  const fixedTargetId = (rec ? i.originTopic?.targetDeviceId : i.sender.targetDeviceId ?? i.originTopic?.targetDeviceId) || undefined;
  const fixedTarget = fixedTargetId ? getEnv(fixedTargetId) : undefined;
  const proposedEnv = nonEmpty(p.envId);
  const namedEnvResolution = ER.resolveNamedOrContextualEnv({
    currentText: i.sender.text, priorUserTurns: i.priorUserTurns, envs: i.envs,
    proposedEnvId: proposedEnv, targetScope: p.targetScope, isRecovery: Boolean(rec),
  });
  const namedEnv = namedEnvResolution?.envId;
  if (namedEnvResolution?.source === "current" && fixedTargetId && fixedTargetId !== namedEnv) {
    failProject(409, "target_device_conflict", "消息中指定的设备与所选执行设备不同，请核对实际目标。");
  }
  const domainEnv = fixedTargetId ?? rec?.envId ?? namedEnv ?? (!i.sender.source || i.sender.source.deviceId === proposedEnv ? proposedEnv : undefined);
  const reqProj = nonEmpty(p.projectId) || i.reviewTarget?.projectId || (rec ? rec.projectId : i.originTopic?.projectId) || undefined;
  const namedAgent = Boolean(src.intent || src.inheritedAssignment?.source === "explicit" || src.inheritedAssignment?.source === "manual");
  const namedCompAgent = src.intent?.targets.some(({ kind, agentId }) => kind || (agentId && i.activeRoles[agentId]?.external))
    || (src.inheritedAssignment && i.activeRoles[src.inheritedAssignment.agentId]?.external);
  const inferPhone = !domainEnv && !reqProj && !namedCompAgent && p.targetScope !== "hub_local"
    && !(p.inheritBrowserSession && i.activeBrowserEnvId) && !i.inputAttachmentIds.length
    && i.sender.source?.kind === "android" && P.hasAndroidNativeCapability(i.sender.source.deviceId ? getEnv(i.sender.source.deviceId) : undefined);
  const executionDomain: "android" | "computer" = p.executionDomain ?? rec?.executionDomain
    ?? (inferPhone || P.hasAndroidNativeCapability(domainEnv ? getEnv(domainEnv) : undefined) ? "android" : "computer");
  const androidDeviceIds = [...new Set(p.androidDeviceIds ?? rec?.androidDeviceIds ?? [])];
  if (androidDeviceIds.length > 8 || androidDeviceIds.some((id) => !nonEmpty(id, 256))) {
    failProject(400, "invalid_android_targets", "任务手机范围无效。");
  }
  if (executionDomain === "android" && (nonEmpty(p.projectId) || nonEmpty(p.workspaceDir))) {
    failProject(400, "android_workspace_denied", "纯手机任务不使用电脑项目或工作目录。");
  }
  return {
    fixedTargetId, fixedTarget, proposedEnv, namedEnvResolution, namedEnv, namedAgent,
    executionDomain, androidDeviceIds, projectId: executionDomain === "android" ? undefined : reqProj,
  };
}

export function resolveDispatchAgentAndEnv(i: {
  params: Readonly<DispatchTicketInput>; domain: ReturnType<typeof resolveDispatchDomain>; project?: Readonly<P.ProjectRecord>;
  modelDispatch: boolean; recoveryTicket?: Readonly<P.TicketRecord>; originTopic?: Readonly<DurableTopic>;
  inputs: readonly EntryRecord[]; sender: ReturnType<typeof chatRoutingData>; dispatchSource: DispatchSourceContext;
  envs: readonly P.EnvNodeDescriptor[]; localEnvId: string; localEnv?: P.EnvNodeDescriptor;
  activeRoles: Readonly<Record<string, P.RolePreset>>; activeExternalClients?: Readonly<Record<string, P.ExternalClientConnection>>;
  activeLanguage?: P.KuloLanguage; getEnvDescriptor: (id: string) => P.EnvNodeDescriptor | undefined;
  isLocalEnv: (id: string) => boolean; executionTrustMode?: P.ExecutionTrustMode; inheritedBrowserEnvId?: string;
  pickDefaultWorkerEnvId: () => string;
  mainBrain?: AR.SelfDispatchMainBrainInput; onlineEnvIds?: ReadonlySet<string>;
}) {
  const { params: p, domain: d, project: proj, recoveryTicket: rec, getEnvDescriptor: getEnv } = i;
  const trustMode = i.executionTrustMode ?? P.LEGACY_MIGRATION_EXECUTION_TRUST_MODE;
  const localReady = Boolean(i.localEnv?.online && P.isWorkerEnvReady(i.localEnv, trustMode, { isLocal: true }));
  const findRole = (id?: string) => AR.resolveRoleOrDirectClient(id, i.activeRoles, i.activeExternalClients, i.activeLanguage);
  const isPhoneEnv = (id: string | undefined) => Boolean(id && getEnv(id)?.executionKind === "native-device");

  if (proj && d.namedEnvResolution?.source === "current" && d.namedEnv !== proj.deviceId) {
    failProject(409, "project_binding_conflict", "消息中指定的设备与项目所属设备不同，请核对实际目标。");
  }
  if (!proj && i.modelDispatch && !rec && d.fixedTargetId && d.fixedTarget?.executionKind !== "native-device") {
    const locked = `当前会话已锁定执行设备「${d.fixedTarget?.name ?? d.fixedTargetId}」(${d.fixedTargetId})`;
    if (d.proposedEnv && d.proposedEnv !== d.fixedTargetId && !(d.executionDomain === "android" && isPhoneEnv(d.proposedEnv))) {
      failProject(409, "target_device_conflict", `${locked}，不能改派到 ${d.proposedEnv}；请先切换或解除会话目标设备。`);
    }
    if (!d.proposedEnv && p.targetScope === "sender_device" && i.sender.source?.kind === "computer" && i.sender.source.deviceId !== d.fixedTargetId) {
      failProject(409, "target_device_conflict", `${locked}，不能按发信设备改派到「${i.sender.source.name}」；请先切换或解除会话目标设备。`);
    }
  }
  const boundEnv = proj?.deviceId ?? d.fixedTargetId ?? rec?.envId ?? d.namedEnv;
  const srcId = i.sender.source?.deviceId;
  const sourceEnv = !boundEnv && i.sender.source?.kind === d.executionDomain
    && (d.executionDomain !== "android" || P.hasAndroidNativeCapability(getEnv(srcId!)))
    && (!i.isLocalEnv(srcId!) || getEnv(i.localEnvId)) ? srcId : undefined;
  const sourceRootDir = sourceEnv ? getEnv(sourceEnv)?.rootDir : undefined;
  const senderLocal = Boolean(sourceEnv && d.executionDomain === "computer" && ER.detectSenderLocalSignals({ userMessage: i.sender.text, goal: p.goal, scope: p.scope, senderRootDir: sourceRootDir }));
  const rawRole = p.role?.trim();
  const reqRoleId = rawRole
    ? (findRole(rawRole) || d.namedAgent
      ? rawRole
      : (AR.resolveRequestedAgentId(rawRole, i.activeRoles, i.activeExternalClients, { envId: boundEnv ?? d.proposedEnv, lang: i.activeLanguage }) ?? rawRole))
    : undefined;
  const proposedRole = findRole(reqRoleId);
  const proposedIsHubRemote = P.isHubRemoteAgentBinding(proposedRole?.external);
  if (!d.namedAgent && proposedRole?.external && !proposedIsHubRemote) {
    if (boundEnv && !proj && !isPhoneEnv(boundEnv) && proposedRole.external.envId !== boundEnv) {
      failProject(409, "agent_device_conflict", `指定的外部 Agent「${proposedRole.label}」绑定在设备 ${proposedRole.external.envId}，与当前目标设备 ${boundEnv} 不一致。`);
    }
    if (sourceEnv && !isPhoneEnv(sourceEnv) && (p.targetScope === "sender_device" || senderLocal) && proposedRole.external.envId !== sourceEnv) {
      failProject(409, "agent_device_conflict", `该任务涉及发信设备「${i.sender.source?.name}」本地环境，不能改派到绑定其他设备的外部 Agent「${proposedRole.label}」。`);
    }
  }
  const trustedManual = isTrustedManualDispatch(p);
  const routingEnv = d.executionDomain === "android"
    ? (!isPhoneEnv(d.proposedEnv) ? d.proposedEnv : !isPhoneEnv(boundEnv) ? boundEnv : proposedRole?.external?.envId)
    : (boundEnv ?? (
        trustedManual ? d.proposedEnv : d.namedAgent ? undefined : proposedRole?.external ? proposedRole.external.envId
          : d.executionDomain === "computer" && p.targetScope === "hub_local" && !senderLocal && localReady ? i.localEnvId : sourceEnv
      ));
  const routing = AR.resolveAgentDispatch({
    roles: stripExternalDispatchPolicy(i.activeRoles, Boolean(d.androidDeviceIds.length || d.executionDomain === "android")),
    externalClients: i.activeExternalClients, language: i.activeLanguage, ...i.dispatchSource,
    requestedRole: reqRoleId, taskKind: p.taskKind, workspaceMode: p.workspaceMode, projectId: proj?.id, envId: routingEnv, trustedManual,
    mainBrain: i.mainBrain, onlineEnvIds: i.onlineEnvIds,
  });
  const roleId = routing.role;
  const rolePreset = findRole(roleId);
  const externalBinding = rolePreset?.external;
  const explicitAgentDev = externalBinding && (routing.source === "explicit" || routing.source === "manual") ? externalBinding.envId : undefined;
  if (i.modelDispatch && !p.sourceRequestId && !boundEnv && !explicitAgentDev && i.inputs.some((inp) => chatRoutingData(inp).source?.deviceId !== srcId)) {
    failProject(409, "source_device_ambiguous", "本轮有来自不同设备的消息，请为本次任务填写对应的 source_request_id。");
  }
  if (!externalBinding || !rolePreset) {
    failProject(409, "no_external_worker_available", "内置 Coding Worker 已在 Kulo 0.2.0 移除，请连接并选择可用的外部智能体（或启用隔离主脑）。");
  }
  if (!externalBinding.verifiedAt || !P.isStableExternalAgentBinding(externalBinding)) {
    failProject(409, "external_agent_unverified", `指定的外部 Agent「${rolePreset.label}」尚未完成稳定任务通信验证，请在智能体设置页继续配置。`);
  }
  const isHubRemote = P.isHubRemoteAgentBinding(externalBinding);
  if (d.proposedEnv && !(d.executionDomain === "android" && isPhoneEnv(d.proposedEnv)) && d.proposedEnv !== externalBinding.envId) {
    failProject(400, "agent_device_conflict", `指定的 Agent「${rolePreset.label}」已绑定其他执行设备，请明确选择同设备的 Agent。`);
  }
  if (proj && !isHubRemote && proj.deviceId !== externalBinding.envId) {
    failProject(400, "agent_project_conflict", "外部智能体必须使用其绑定电脑上的授权项目。");
  }

  let targetEnvId: string, envBinding: P.TicketEnvBinding, waitForSource: boolean;
  const srcConflictMsg = `该消息默认在「${i.sender.source?.name}」上处理。请省略 env_id，或根据用户明确指定的设备重新派单。`;
  if (isHubRemote) {
    targetEnvId = externalBinding.envId;
    envBinding = "agent_bound";
    waitForSource = false;
  } else if (d.executionDomain === "computer") {
    const resolved = ER.resolveComputerEnvBinding({
      projectDeviceId: proj?.deviceId, explicitWorkspaceDir: nonEmpty(p.workspaceDir),
      messageTargetDeviceId: !rec ? i.sender.targetDeviceId : undefined, topicTargetDeviceId: i.originTopic?.targetDeviceId,
      namedEnvId: d.namedEnv, explicitAgentDeviceId: explicitAgentDev, externalBindingDeviceId: externalBinding.envId,
      recoveryTicket: rec, sourceEnvId: sourceEnv, sourceRootDir, proposedEnvId: d.proposedEnv,
      inheritedBrowserEnvId: i.inheritedBrowserEnvId, targetScope: p.targetScope, userMessage: i.sender.text,
      goal: p.goal, scope: p.scope, localEnv: i.localEnv, executionTrustMode: trustMode, pickFallbackEnvId: i.pickDefaultWorkerEnvId,
    });
    if (resolved.conflictWithSource) failProject(409, "source_device_conflict", srcConflictMsg);
    if (!boundEnv && (!d.proposedEnv || d.proposedEnv === sourceEnv) && sourceEnv && resolved.envId === sourceEnv && !ER.hasExplicitSenderReference(i.sender.text)) {
      const brief = [...new Set(AR.namedDispatchDevices(`${p.goal}\n${p.scope}`, i.envs).filter((ids) => ids.length === 1).map((ids) => ids[0]!))];
      if (brief.length === 1 && brief[0] !== sourceEnv) {
        const intended = getEnv(brief[0]!)?.name ?? brief[0]!;
        failProject(409, "target_device_mismatch", `工单内容指向设备「${intended}」，但未传入目标 env_id 而默认落到了发信设备「${i.sender.source?.name}」。请确认用户意图后显式传入目标设备的 env_id，避免误派到发信设备。`);
      }
    }
    ({ envId: targetEnvId, envBinding, waitForSource } = resolved);
  } else {
    targetEnvId = externalBinding.envId;
    envBinding = !rec && i.sender.targetDeviceId ? "message_target" : i.originTopic?.targetDeviceId ? "topic_target" : d.namedEnv ? "message_named" : sourceEnv ? "sender_local" : "pool_fallback";
    waitForSource = false;
  }
  const agentEnv = isHubRemote ? externalBinding.envId : (proj?.deviceId ?? targetEnvId ?? d.fixedTargetId);
  AR.assertAgentDispatchAvailable(rolePreset, { envs: i.envs, envId: agentEnv, allowOffline: waitForSource });
  return { routingEnv, routing, roleId, rolePreset, externalBinding, targetEnvId, envBinding, waitForSource, agentEnv, sourceEnv, resolvedRequestedRole: reqRoleId };
}
