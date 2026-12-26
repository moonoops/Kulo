import { createHash } from "node:crypto";
import type { Tx } from "@earendil-works/pi-durable";
import type { ProjectRecord, TicketRecord } from "@kulo/protocol";
import { KuloStateDoc } from "./state.js";
import { memberTicketInScope } from "./workspace-binding.js";
import { hasValidProjectGrant } from "./main-brain-scope.js";
import { KuloProjectsDoc, type KuloProjectsState } from "./projects.js";

type Ticket = Readonly<TicketRecord>;

export const matchesTicketProjectBinding = (
  p: Pick<ProjectRecord, "grantRevision" | "directoryId" | "deviceId" | "workspaceDir">,
  t: Ticket, checkWs = true,
) => p.grantRevision === t.grantRevision && p.directoryId === t.directoryId && p.deviceId === t.envId && (!checkWs || p.workspaceDir === t.workspaceDir);

export function matchesWorkerProjectGrant(projects: Readonly<KuloProjectsState> | undefined, t: Ticket) {
  const id = t.projectId;
  if (id === undefined) return true;
  const p = projects?.projects[id];
  // Renames and note edits bump project.revision without changing the directory grant.
  return Boolean(id && projects && p && p.id === id && !p.requiresAuthorization && hasValidProjectGrant(p)
    && (p.workspaceEpoch ?? 0) === (t.workspaceEpoch ?? 0)
    && !projects.cleanup[`${p.deviceId}:${id}`]
    && !projects.cancellations?.[t.id] && !projects.bindings[id] && !projects.needsAuthorization[id] && !projects.errors[id]
    && (!t.externalExecution || t.externalExecution.binding.envId === t.envId)
    && matchesTicketProjectBinding(p, t));
}

/** An old Env can only echo runId/runEpoch. Once negotiated, a missing
 * workspace epoch cannot authorize a post-restore receipt. */
export function matchesWorkerReceiptEpoch(t: Ticket, receipt: { workspaceEpoch?: number }) {
  const expected = t.workspaceEpoch ?? 0;
  const admitted = t.externalExecution?.workspaceEpoch;
  if (admitted !== undefined && admitted !== expected) return false;
  return (admitted === undefined && receipt.workspaceEpoch === undefined) || (receipt.workspaceEpoch ?? 0) === expected;
}

export async function isWorkerProjectGrantCurrent(tx: Pick<Tx, "doc">, t: Ticket): Promise<boolean> {
  if ((t.executionVersion !== undefined || t.memberExecution) && !memberTicketInScope(await tx.doc(KuloStateDoc), t)) return false;
  return t.projectId === undefined || matchesWorkerProjectGrant(await tx.doc(KuloProjectsDoc), t);
}

// Pre-isolation sessions have no marker. Never infer one from a later inspect response.
export function workerSessionScope(t: Ticket) {
  const ext = t.externalExecution;
  return createHash("sha256").update(JSON.stringify([
    "scoped-summary-v2", t.id, t.role, t.envId, t.projectId, t.directoryId, t.grantRevision, t.workspaceDir,
    ext?.binding.kind, ext?.binding.envId, ext?.binding.agentRef, ext?.workspaceMode, ext?.effectiveReadOnly,
    ...(t.workspaceEpoch ? [t.workspaceEpoch] : []),
    ...(t.connectionIds?.length ? [t.connectionIds, t.connectionRevisions] : []),
  ])).digest("hex");
}
