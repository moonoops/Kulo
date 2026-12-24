import { createHash } from "node:crypto";
import * as P from "@kulo/protocol";
import { compact, readNonEmptyString as nonEmpty } from "./core/validation.js";
import { isStagedDraft, ticketHandoff } from "./ticket-handoff.js";
import { clampTicketCardReport } from "./report-overflow.js";

export const cloneDurable = <T>(val: T): T => JSON.parse(JSON.stringify(val)) as T;
export const sha256Hex = (val: string | Uint8Array): string => createHash("sha256").update(val).digest("hex");
export const isTicketClosed = (t: Readonly<{ status: string }>) => t.status === "stopped" || t.status === "closed";

export function bumpModelEscalationEpoch(t: P.TicketRecord, prev: number, next: number) {
  const esc = t.modelEscalation;
  if (!t.externalExecution && !t.providerOverride && !t.modelOverride && esc?.runEpoch === prev) {
    t.modelEscalation = { ...esc, runEpoch: next };
  }
}

export function applyQuotaPauseInTx(t: P.TicketRecord, pause: P.TicketQuotaPause, now: number) {
  t.quotaPause = pause;
  t.waiting = { reason: "quota", since: now, detail: pause.errorMessage };
  t.latestReport = { state: "progress", summary: `额度已暂停：${pause.errorMessage}`, at: now };
  t.recovery = undefined;
}

export function stagedInfoOf(t: Readonly<P.TicketRecord>): {
  kind?: "external" | "builtin"; diff?: P.StagedWorkspaceDiffSummary;
  appliedAt?: number; discardedAt?: number; stagedCwd?: string; active: boolean;
} {
  const e = t.externalExecution;
  if (e?.workspaceMode === "staged") {
    return { kind: "external", diff: e.stagedDiff, appliedAt: e.stagedAppliedAt, stagedCwd: e.stagedCwd, active: Boolean(e.stagedCwd && !e.stagedAppliedAt) };
  }
  const w = !e && t.workspaceStaging?.mode === "staged" ? t.workspaceStaging : undefined;
  return w
    ? { kind: "builtin", diff: w.stagedDiff, appliedAt: w.appliedAt, discardedAt: w.discardedAt, stagedCwd: w.stagedCwd, active: Boolean(w.stagedCwd && !w.appliedAt && !w.discardedAt) }
    : { active: false };
}

export function discardStagedMetadataInTx(
  t: P.TicketRecord, now: number, opts: { includeBuiltIn?: boolean; includeExternal?: boolean } = {},
) {
  const w = t.workspaceStaging, e = t.externalExecution;
  if (opts.includeBuiltIn !== false && w && !w.appliedAt && !w.discardedAt) {
    w.discardedAt = now;
    delete w.stagedCwd;
    delete w.stagedDiff;
  }
  if (opts.includeExternal !== false && e && !e.stagedAppliedAt) {
    delete e.stagedCwd;
    delete e.stagedDiff;
  }
}

export const resolveTicketExecMode = (
  env: {
    getExecutionTrustMode: () => P.ExecutionTrustMode;
    getEnvDescriptor: (id: string) => P.EnvNodeDescriptor | undefined;
    isLocalEnv: (id: string) => boolean;
  },
  t: Readonly<P.TicketRecord>,
): P.ExecutionTrustMode => P.resolveEffectiveExecutionMode({
  hubTrustMode: env.getExecutionTrustMode(), descriptor: env.getEnvDescriptor(t.envId),
  isLocal: env.isLocalEnv(t.envId), requireOsIsolation: Boolean((t.memberExecution && !t.externalExecution) || t.readOnly || t.workspaceStaging?.mode === "staged"),
});

export interface WorkerModelSelection { provider?: string; modelId: string; thinkingLevel: P.ThinkingEffort; }
export type WorkerModelSource = "user_override" | "escalation" | "role_preset" | "default";
export interface ResolvedWorkerModel extends WorkerModelSelection { explicitThinking: boolean; source: WorkerModelSource; }
export interface ResolveWorkerEffectiveModelInput {
  ticket: Pick<P.TicketRecord, "providerOverride" | "modelOverride" | "thinkingOverride" | "modelEscalation"> & { runEpoch?: number };
  rolePreset?: Pick<P.RolePreset, "provider" | "modelId" | "thinkingLevel">; defaultModel: WorkerModelSelection;
}

export function resolveWorkerEffectiveModel(i: ResolveWorkerEffectiveModelInput): ResolvedWorkerModel {
  const { ticket: t, rolePreset: rp, defaultModel: dm } = i;
  const uP = nonEmpty(t.providerOverride), uM = nonEmpty(t.modelOverride);
  const rP = nonEmpty(rp?.provider), rM = nonEmpty(rp?.modelId);
  const dP = nonEmpty(dm.provider), dM = dm.modelId.trim();
  const build = (source: WorkerModelSource, provider: string | undefined, modelId: string, escT?: P.RoleThinkingEffort) => {
    const tT = t.thinkingOverride, rT = rp?.thinkingLevel, d = dm.thinkingLevel;
    const chosen = tT !== undefined ? tT : escT !== undefined && escT !== "auto" ? escT : rT;
    return { provider, modelId, thinkingLevel: chosen === "auto" ? d : (chosen ?? d), explicitThinking: chosen !== "auto", source };
  };
  if (uP || uM) return build("user_override", uP ?? rP ?? dP, uM ?? rM ?? dM);
  const esc = t.modelEscalation, escM = nonEmpty(esc?.escalatedModel?.modelId);
  if (esc && escM && (t.runEpoch === undefined || esc.runEpoch === t.runEpoch)) {
    return build("escalation", nonEmpty(esc.escalatedModel.provider) ?? rP ?? dP, escM, esc.escalatedModel.thinkingLevel);
  }
  return rP || rM ? build("role_preset", rP ?? dP, rM ?? dM) : build("default", dP, dM);
}

export function hasPendingWorkspaceApply(t: Pick<P.TicketRecord, "status" | "workspaceStaging" | "externalExecution">) {
  if (isTicketClosed(t)) return false;
  const ws = t.workspaceStaging, ext = t.externalExecution;
  return Boolean(
    (ws?.mode === "staged" && !ws.appliedAt && !ws.discardedAt && ws.stagedDiff?.hasChanges)
    || (ext?.workspaceMode === "staged" && !ext.stagedAppliedAt && ext.stagedDiff?.hasChanges),
  );
}

// A receipt can change after settlement without changing the ticket's status or timestamp.
export const ticketResultDelivery = (t: Readonly<P.TicketRecord>): P.TicketCardView["resultDelivery"] =>
  t.finalRelay && t.finalRelay.runEpoch === t.runEpoch ? t.finalRelay.state : t.finalRelayPending ? "pending" : undefined;

const DIRECT = ["id", "title", "role", "status", "envId", "workspaceDir", "createdAt", "updatedAt", "startedRunningAt", "accumulatedRunningMs"] as const;
const OPT_STR = ["providerOverride", "modelOverride", "thinkingOverride", "boardId", "reviewTicketId", "userSummary", "executionDomain", "stoppedReason", "originTopicId", "projectId"] as const;
const OPT_OBJ = ["quotaPause", "runHealthStuck", "closure", "recovery", "waiting", "schedule"] as const;

export function toTicketCardView(
  t: Readonly<P.TicketRecord>, roles: Record<string, P.RolePreset>,
  clients?: Record<string, P.ExternalClientConnection>, subagentSummary?: P.TicketSubagentSummary,
): P.TicketCardView {
  const ext = t.externalExecution;
  const directId = t.memberExecution ? undefined : P.parseDirectExternalClientRoleId(t.role);
  const dc = directId ? clients?.[directId] : undefined;
  const directLabel = dc ? P.externalClientDisplayName(dc)
    : directId && ext ? P.externalClientDisplayName({ kind: ext.binding.kind, agentRef: ext.binding.agentRef }) : undefined;
  const roleLabel = t.memberExecution?.name ?? roles[t.role]?.label ?? directLabel ?? P.resolveRolePresetFromPool(roles, t.role).preset?.label ?? t.role;
  const externalClientId = ext
    ? (ext.clientId ?? t.quotaPause?.externalClientId ?? directId ?? nonEmpty(roles[t.role]?.externalClientId) ?? P.externalClientConnectionId(ext.binding))
    : undefined;
  const pendingPerms = t.status === "running" && ext?.pendingPermissions?.length ? ext.pendingPermissions : undefined;
  const promptedPerms = pendingPerms && ext?.userPromptedPermissions?.length ? new Set(ext.userPromptedPermissions) : undefined;
  const pendingExternalPermission = pendingPerms
    ? compact({
        count: pendingPerms.length,
        awaitingUser: promptedPerms && pendingPerms.some((p) => promptedPerms.has(p.id)) ? true : undefined,
        title: pendingPerms[0]?.title ? pendingPerms[0].title.slice(0, 120) : undefined,
      })
    : undefined;
  const out: Record<string, unknown> = compact({
    handoff: ticketHandoff(t), roleLabel, externalAgentKind: ext?.binding.kind, externalClientId,
    requestedModelId: ext?.modelRequirement?.modelId,
    externalModelId: ext?.modelRequirement
      ? (ext.confirmedModelId === ext.modelRequirement.modelId ? ext.confirmedModelId : undefined)
      : ext?.confirmedModelId || (t.delegation ? undefined : ext?.modelId || undefined),
    resultDelivery: ticketResultDelivery(t),
    modelEscalation: t.modelEscalation ? { ...t.modelEscalation, escalatedModel: { ...t.modelEscalation.escalatedModel } } : undefined,
    pendingWorkspaceApply: hasPendingWorkspaceApply(t) && !isStagedDraft(t) ? true : undefined,
    stagedDraft: isStagedDraft(t) || undefined,
    pendingExternalPermission,
    subagentSummary: subagentSummary && subagentSummary.total > 0 ? subagentSummary : undefined,
    androidDeviceIds: t.androidDeviceIds?.length ? [...t.androidDeviceIds] : undefined,
    supersedes: t.supersedes?.length ? [...t.supersedes] : undefined,
    queuedAt: t.queuedAt ?? (t.status === "queued" ? t.createdAt : undefined),
    completedAt: t.completedAt ?? (t.status === "ready" && t.latestReport?.state === "ready" ? t.latestReport.at : undefined),
    stoppedAt: t.stoppedAt ?? (t.status === "stopped" ? t.updatedAt : undefined),
    latestReport: t.latestReport ? clampTicketCardReport(t.latestReport) : undefined,
    cleanupPending: t.cleanupPending ? true : undefined,
  });
  for (const k of DIRECT) if (t[k] !== undefined) out[k] = t[k];
  for (const k of OPT_STR) if (t[k]) out[k] = t[k];
  for (const k of OPT_OBJ) if (t[k]) out[k] = { ...t[k] };
  return cloneDurable(out as unknown as P.TicketCardView);
}

export const listSortedTicketCards = (st: Readonly<{ tickets: Record<string, P.TicketRecord> }>, roles: Record<string, P.RolePreset>) =>
  Object.values(st.tickets).map((t) => toTicketCardView(t, roles)).sort(P.compareTicketCards);
