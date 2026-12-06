import * as P from "@kulo/protocol";
import { compact, readNonEmptyString as nonEmpty } from "./core/validation.js";
import { clampTicketCardReport } from "./report-overflow.js";

/** Proxy-safe deep JSON clone for objects read inside `@earendil-works/chord` `tx.doc(...)` callbacks. */
export const cloneDurable = <T>(val: T): T => JSON.parse(JSON.stringify(val)) as T;
export const isTicketClosed = (t: Readonly<{ status: string }>) => t.status === "stopped" || t.status === "closed";

export function bumpModelEscalationEpoch(t: P.TicketRecord, prev: number, next: number) {
  if (!t.externalExecution && !t.providerOverride && !t.modelOverride && t.modelEscalation?.runEpoch === prev) {
    t.modelEscalation = { ...t.modelEscalation, runEpoch: next };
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
  isLocal: env.isLocalEnv(t.envId), requireOsIsolation: Boolean(t.readOnly || t.workspaceStaging?.mode === "staged"),
});

export interface WorkerModelSelection { provider?: string; modelId: string; thinkingLevel: P.ThinkingEffort; }
export type WorkerModelSource = "user_override" | "escalation" | "role_preset" | "default";
export interface ResolvedWorkerModel {
  provider?: string; modelId: string; thinkingLevel: P.ThinkingEffort; explicitThinking: boolean; source: WorkerModelSource;
}
export interface ResolveWorkerEffectiveModelInput {
  ticket: Pick<P.TicketRecord, "providerOverride" | "modelOverride" | "thinkingOverride" | "modelEscalation"> & { runEpoch?: number };
  rolePreset?: Pick<P.RolePreset, "provider" | "modelId" | "thinkingLevel">; defaultModel: WorkerModelSelection;
}

function thinkingChoice(tT?: P.RoleThinkingEffort, escT?: P.RoleThinkingEffort, rT?: P.RoleThinkingEffort, defT?: P.ThinkingEffort) {
  const d = defT!;
  if (tT !== undefined) return tT === "auto" ? { thinkingLevel: d, explicitThinking: false } : { thinkingLevel: tT, explicitThinking: true };
  if (escT !== undefined && escT !== "auto") return { thinkingLevel: escT, explicitThinking: true };
  return rT === "auto" ? { thinkingLevel: d, explicitThinking: false } : { thinkingLevel: rT ?? d, explicitThinking: true };
}

/** Single authoritative Worker model arbiter (§2.4): user override > active escalation > role preset > default. */
export function resolveWorkerEffectiveModel(i: ResolveWorkerEffectiveModelInput): ResolvedWorkerModel {
  const { ticket: t, rolePreset: rp, defaultModel: dm } = i;
  const uP = nonEmpty(t.providerOverride);
  const uM = nonEmpty(t.modelOverride);
  const rP = nonEmpty(rp?.provider);
  const rM = nonEmpty(rp?.modelId);
  const dP = nonEmpty(dm.provider);
  const dM = dm.modelId.trim();
  const build = (source: WorkerModelSource, provider: string | undefined, modelId: string, escT?: P.RoleThinkingEffort): ResolvedWorkerModel => ({
    provider, modelId, ...thinkingChoice(t.thinkingOverride, escT, rp?.thinkingLevel, dm.thinkingLevel), source,
  });
  if (uP || uM) return build("user_override", uP ?? rP ?? dP, uM ?? rM ?? dM);
  const esc = t.modelEscalation;
  const escM = nonEmpty(esc?.escalatedModel?.modelId);
  if (esc && escM && (t.runEpoch === undefined || esc.runEpoch === t.runEpoch)) {
    return build("escalation", nonEmpty(esc.escalatedModel.provider) ?? rP ?? dP, escM, esc.escalatedModel.thinkingLevel);
  }
  return rP || rM ? build("role_preset", rP ?? dP, rM ?? dM) : build("default", dP, dM);
}

export function hasPendingWorkspaceApply(t: Pick<P.TicketRecord, "status" | "workspaceStaging" | "externalExecution">) {
  if (isTicketClosed(t)) return false;
  const ws = t.workspaceStaging;
  const ext = t.externalExecution;
  return Boolean(
    (ws?.mode === "staged" && !ws.appliedAt && !ws.discardedAt && ws.stagedDiff?.hasChanges)
    || (ext?.workspaceMode === "staged" && !ext.stagedAppliedAt && ext.stagedDiff?.hasChanges),
  );
}

export function toTicketCardView(
  t: Readonly<P.TicketRecord>, roles: Record<string, P.RolePreset>,
  clients?: Record<string, P.ExternalClientConnection>, subagentSummary?: P.TicketSubagentSummary,
): P.TicketCardView {
  const ext = t.externalExecution;
  const directId = P.parseDirectExternalClientRoleId(t.role);
  const dc = directId ? clients?.[directId] : undefined;
  const directLabel = dc ? P.externalClientDisplayName(dc)
    : directId && ext ? P.externalClientDisplayName({ kind: ext.binding.kind, agentRef: ext.binding.agentRef }) : undefined;
  const roleLabel = roles[t.role]?.label ?? directLabel ?? P.resolveRolePresetFromPool(roles, t.role).preset?.label ?? t.role;
  const externalClientId = ext
    ? (t.quotaPause?.externalClientId ?? directId ?? nonEmpty(roles[t.role]?.externalClientId) ?? P.externalClientConnectionId(ext.binding))
    : undefined;
  return compact({
    id: t.id, externalAgentKind: ext?.binding.kind, externalClientId, externalModelId: ext?.modelId || undefined,
    providerOverride: t.providerOverride || undefined, modelOverride: t.modelOverride || undefined, thinkingOverride: t.thinkingOverride || undefined,
    modelEscalation: t.modelEscalation ? { ...t.modelEscalation, escalatedModel: { ...t.modelEscalation.escalatedModel } } : undefined,
    quotaPause: t.quotaPause ? { ...t.quotaPause } : undefined, runHealthStuck: t.runHealthStuck ? { ...t.runHealthStuck } : undefined,
    pendingWorkspaceApply: hasPendingWorkspaceApply(t) ? true : undefined,
    subagentSummary: subagentSummary && subagentSummary.total > 0 ? subagentSummary : undefined,
    boardId: t.boardId || undefined, reviewTicketId: t.reviewTicketId || undefined, title: t.title, userSummary: t.userSummary || undefined,
    role: t.role, roleLabel, status: t.status, envId: t.envId, executionDomain: t.executionDomain || undefined,
    androidDeviceIds: t.androidDeviceIds?.length ? [...t.androidDeviceIds] : undefined, workspaceDir: t.workspaceDir,
    createdAt: t.createdAt, updatedAt: t.updatedAt, startedRunningAt: t.startedRunningAt, accumulatedRunningMs: t.accumulatedRunningMs,
    queuedAt: t.queuedAt ?? (t.status === "queued" ? t.createdAt : undefined),
    completedAt: t.completedAt ?? (t.status === "ready" && t.latestReport?.state === "ready" ? t.latestReport.at : undefined),
    latestReport: t.latestReport ? clampTicketCardReport(t.latestReport) : undefined, stoppedReason: t.stoppedReason || undefined,
    closure: t.closure ? { ...t.closure } : undefined, recovery: t.recovery ? { ...t.recovery } : undefined,
    supersedes: t.supersedes?.length ? [...t.supersedes] : undefined, originTopicId: t.originTopicId || undefined, projectId: t.projectId || undefined,
    waiting: t.waiting ? { ...t.waiting } : undefined, cleanupPending: t.cleanupPending ? true : undefined, schedule: t.schedule ? { ...t.schedule } : undefined,
  }) as P.TicketCardView;
}

export const listSortedTicketCards = (st: Readonly<{ tickets: Record<string, P.TicketRecord> }>, roles: Record<string, P.RolePreset>) =>
  Object.values(st.tickets).map((t) => toTicketCardView(t, roles)).sort(P.compareTicketCards);
