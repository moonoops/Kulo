import type { Tx } from "@earendil-works/pi-durable";
import type * as P from "@kulo/protocol";
import { AssistantDoc } from "./assistant-state.js";
import { canonicalFingerprint } from "./capability-helpers.js";
import { executionBindingValid, executionRouteCurrent, isInternalAssignment } from "./execution-wait-guard.js";
import { KuloProjectsDoc, ProjectError, type KuloProjectsState } from "./projects.js";
import { computeWorkTargetAuthEpoch } from "./schedule-authority.js";
import { matchesWorkerRelayRun, workerRelayKey } from "./scheduler-relay.js";
import { isActiveSettingsConversation, parseSettingsTopicConversationId, SettingsAssistantDoc, type SettingsAssistantState } from "./settings-doc.js";
import { isActiveRootConversation, KuloStateDoc, ownRecordValue, type KuloDurableState } from "./state.js";
import { cloneDurable, ticketResultDelivery } from "./ticket-card-view.js";
import { directMemberOfTopic, resolveTicketControlConversationInTx } from "./work-handoff-mailbox.js";
import { isVerificationAcceptedForCurrentTicket } from "./work-verification.js";
import { matchesWorkerProjectGrant } from "./worker-project-scope.js";
import { isActiveFallbackRelay, isArchivedFallbackRoot } from "./worker-relay-fallback.js";
import { workspaceActor, workspaceTopic } from "./workspace-topic.js";

type Ticket = Readonly<P.TicketRecord>;
export interface TicketReviewScope {
  state: Readonly<KuloDurableState>;
  projects?: Readonly<KuloProjectsState>;
  settings?: Readonly<SettingsAssistantState>;
}

export async function ticketReviewScope(tx: Pick<Tx, "doc">): Promise<TicketReviewScope> {
  const [state, projects, settings] = await Promise.all([tx.doc(KuloStateDoc), tx.doc(KuloProjectsDoc), tx.doc(SettingsAssistantDoc)]);
  return { state, projects, settings };
}

function originStatus({ state: st, settings }: TicketReviewScope, t: Ticket): "active" | "archived" | "missing" {
  const cid = t.originConversationId;
  const mapped = cid === undefined ? undefined : ownRecordValue(st.conversationToTopic, String(cid));
  const topicId = t.originTopicId ?? mapped;
  if (cid !== undefined && (!Number.isSafeInteger(cid) || cid < 1 || ownRecordValue(st.conversationToTicket, String(cid)) || ownRecordValue(st.conversationToSubagent, String(cid)))) return "missing";
  const sid = parseSettingsTopicConversationId(topicId);
  if (sid !== null) {
    if (mapped || (cid !== undefined && sid !== cid) || !isActiveSettingsConversation(sid, settings)) return "missing";
    return settings?.archivedConversationIds?.includes(sid) ? "archived" : "active";
  }
  // No receipt and no recorded source is possible on historical, manually-created tasks.
  if (!topicId && cid === undefined) return t.finalRelay ? "missing" : "active";
  const lane = cid !== undefined && st.workspaceLanes?.[cid];
  if (lane && t.memberExecution?.authorId !== lane.memberId) return "missing";
  const topic = lane ? workspaceTopic(st, cid!) : ownRecordValue(st.topics, topicId);
  if (!topic) return !mapped && (!topicId || topicId === "root") && !Object.keys(st.topics ?? {}).length
    && isActiveRootConversation(cid, st) ? "active" : "missing";
  if (topic.deletedAt !== undefined || topic.id !== topicId || (cid !== undefined && (mapped !== topic.id || topic.conversationId !== cid))
    || (topic.projectId && topic.projectId !== t.projectId)
    || (t.originProjectId !== undefined && t.originProjectId !== (topic.projectId ?? null))) return "missing";
  return topic.archived || topic.archivedFromRoot ? "archived" : "active";
}

// The key only pins the result that was selected. Access always comes from the live Hub
// principal and current scope, and never from possession of the key itself.
export function ticketResultReview(scope: TicketReviewScope, t: Ticket): P.TicketResultReview | undefined {
  // Removing an already completed one-time schedule only removes the trigger.
  const completedOnce = t.status === "ready" && !t.schedule?.repeatEverySeconds && t.finalRelay?.state !== "withheld";
  if (t.status === "stopped" || (t.schedule?.deletedAt !== undefined && !completedOnce)) return { state: "stopped" };
  const source = originStatus(scope, t);
  const deny = { state: "unavailable" } as const;
  if (source === "missing" || !matchesWorkerProjectGrant(scope.projects, t)) return deny;
  const receipt = t.finalRelay;
  if (!receipt) return;
  // A fresh run clears its prior receipt. Only the timer spawned after applying
  // a recurring result can own a different task id while retaining that result.
  const repeatTimer = t.schedule?.repeatEverySeconds && t.status === "waiting" && t.waiting?.reason === "time"
    && t.schedule.nextRunAt != null && t.schedule.nextRunAt === t.waiting.until;
  if (receipt.runEpoch !== t.runEpoch || !t.latestReport || !t.originConversationId
    || (t.activeTaskId !== undefined && t.activeTaskId !== receipt.taskId && !repeatTimer)) return deny;
  const worker = ownRecordValue(scope.state.conversationToTicket, String(t.workerConversationId));
  if (worker && worker !== t.id) return deny;
  const topic = ownRecordValue(scope.state.topics, t.originTopicId);
  // Archiving the root re-labels its tickets while retaining the original conversation id.
  // Only that explicit archive can prove the old receipt against the previous topic id.
  const fingerprint = receipt.viewKey ?? receipt.key;
  if (workerRelayKey(t) !== fingerprint && !(topic && topic.archivedFromRoot
    && workerRelayKey({ ...t, originTopicId: "root" }) === fingerprint)) return deny;
  if (receipt.state === "pending") return;
  if ((receipt.state === "inline") !== (t.deliveryClaim === "claimed_inline") || t.deliveryClaim === "inline_waiting") return deny;
  if (receipt.state === "submitted" && receipt.fallbackConversationId !== undefined) {
    if (isActiveFallbackRelay(scope, t, workerRelayKey)) return;
    if (!isArchivedFallbackRoot(scope.state, receipt.fallbackConversationId) && source !== "archived") return deny;
    const key = canonicalFingerprint({ ticket: t.id, receipt: receipt.key, task: receipt.taskId, state: receipt.state, source: t.originTopicId });
    return { state: "read", key };
  }
  if (receipt.state !== "withheld" && source !== "archived") return;
  if (t.status === "closed" && receipt.state === "withheld") return { state: "stopped" };
  const key = canonicalFingerprint({ ticket: t.id, receipt: receipt.key, task: receipt.taskId, state: receipt.state, source: t.originTopicId });
  return { state: receipt.state !== "withheld" || receipt.readKey === key ? "read" : "unread", key };
}

export const pendingTicketResult = (t: Ticket) => ticketResultDelivery(t) === "pending";

export interface TicketControlCasSnapshot {
  expectedOwnerId: string;
  expectedGrantGeneration: number;
  expectedGrantRevision: number;
  expectedAuthEpoch: string;
  expectedRunEpoch: number;
}

export async function captureTicketControlSnapshotInTx(
  tx: Pick<Tx, "doc">, ticket: Ticket,
): Promise<TicketControlCasSnapshot> {
  const [state, asstDoc] = await Promise.all([tx.doc(KuloStateDoc), tx.doc(AssistantDoc)]);
  const ctrl = await resolveTicketControlConversationInTx(tx, state, ticket);
  const grant = ctrl.grant;
  const origTid = ticket.originTopicId
    ?? (ticket.originConversationId !== undefined ? ownRecordValue(state.conversationToTopic, String(ticket.originConversationId)) : undefined)
    ?? "root";
  const nativeOwner = origTid === "root"
    ? "kulo"
    : directMemberOfTopic(state, origTid) ?? ticket.memberExecution?.authorId ?? "kulo";
  const expectedOwnerId = grant?.ownerId ?? nativeOwner;
  const expectedGrantGeneration = grant?.generation ?? 0;
  const expectedGrantRevision = grant?.revision ?? 0;
  const expectedAuthEpoch = grant?.authEpoch ?? computeWorkTargetAuthEpoch(state, asstDoc, {
    targetKey: `ticket:${ticket.id}`,
    topicId: origTid,
    projectId: ticket.projectId ?? null,
    ownerId: expectedOwnerId,
    generation: 0,
  });
  return {
    expectedOwnerId,
    expectedGrantGeneration,
    expectedGrantRevision,
    expectedAuthEpoch,
    expectedRunEpoch: ticket.runEpoch,
  };
}

export async function assertTicketControlCasInTx(
  tx: Pick<Tx, "doc">,
  ticket: Ticket,
  expectedControl: Readonly<TicketControlCasSnapshot> | undefined,
  opts?: { ignoreRunEpoch?: boolean },
): Promise<void> {
  if (!expectedControl) return;
  const cur = await captureTicketControlSnapshotInTx(tx, ticket);
  if (
    cur.expectedOwnerId !== expectedControl.expectedOwnerId
    || cur.expectedGrantGeneration !== expectedControl.expectedGrantGeneration
    || cur.expectedGrantRevision !== expectedControl.expectedGrantRevision
    || cur.expectedAuthEpoch !== expectedControl.expectedAuthEpoch
    || (!opts?.ignoreRunEpoch && cur.expectedRunEpoch !== expectedControl.expectedRunEpoch)
  ) {
    throw new ProjectError(409, "ticket_authority_changed", "任务控制权代次、授权指纹或运行代次已变更，已拒绝旧代次操作。");
  }
}

type TicketAuthOpts = { ignoreRunEpoch?: boolean; allowGroupSuperagent?: boolean };

function hasTicketCallerAuthority(
  scope: TicketReviewScope,
  t: Ticket,
  callerConversationId: number,
  ctrl: Awaited<ReturnType<typeof resolveTicketControlConversationInTx>>,
  allowGroupSuperagent?: boolean,
): boolean {
  if (ctrl.transferredOwner) return ctrl.grantValid && ctrl.effectiveConversationId === callerConversationId;
  if (originStatus(scope, t) !== "active") return false;
  if (ctrl.effectiveConversationId === callerConversationId) {
    const actorId = workspaceActor(scope.state, callerConversationId);
    if (!t.memberExecution || !actorId || actorId === t.memberExecution.authorId) return true;
  }
  return Boolean(allowGroupSuperagent);
}

export async function assertTicketStopAuthorityInTx(
  tx: Pick<Tx, "doc">,
  expected: Ticket | string,
  callerConversationId?: number,
  expectedControl?: Readonly<TicketControlCasSnapshot>,
  opts?: TicketAuthOpts,
): Promise<void> {
  if (callerConversationId === undefined && !expectedControl) return;
  const scope = await ticketReviewScope(tx);
  const t = typeof expected === "string" ? ownRecordValue(scope.state.tickets, expected) : (ownRecordValue(scope.state.tickets, expected.id) ?? expected);
  if (!t) throw new ProjectError(404, "ticket_not_found", "任务不存在。");
  if (callerConversationId !== undefined) {
    const ctrl = await resolveTicketControlConversationInTx(tx, scope.state, t);
    if (!hasTicketCallerAuthority(scope, t, callerConversationId, ctrl, opts?.allowGroupSuperagent)) {
      throw new ProjectError(403, "ticket_scope_denied", "访问权限已变更，请重新查看任务。");
    }
  }
  await assertTicketControlCasInTx(tx, t, expectedControl, opts);
}

export async function assertTicketOperationInTx(
  tx: Pick<Tx, "doc">,
  expected: Ticket | string,
  originConversationId?: number,
  expectedControl?: Readonly<TicketControlCasSnapshot>,
  opts?: TicketAuthOpts,
) {
  const scope = await ticketReviewScope(tx);
  const t = ownRecordValue(scope.state.tickets, typeof expected === "string" ? expected : expected.id);
  if (!t) throw new ProjectError(404, "ticket_not_found", "任务不存在。");
  if (t.status === "stopped" || t.schedule?.deletedAt !== undefined) throw new ProjectError(409, "ticket_stopped", "任务已停止。");
  const ctrl = originConversationId !== undefined
    ? await resolveTicketControlConversationInTx(tx, scope.state, t)
    : undefined;
  if ((typeof expected !== "string" && (!matchesWorkerRelayRun(t, expected) || expected.finalRelay?.key !== t.finalRelay?.key))
    || (originConversationId !== undefined && !hasTicketCallerAuthority(scope, t, originConversationId, ctrl!, opts?.allowGroupSuperagent))
    || originStatus(scope, t) !== "active" || ticketResultReview(scope, t) || pendingTicketResult(t)) {
    throw new ProjectError(403, "ticket_scope_denied", "访问权限已变更，请重新查看任务。");
  }
  await assertTicketControlCasInTx(tx, t, expectedControl, opts);
}

export function canReadTicketFiles(scope: TicketReviewScope, t: Ticket, personal: boolean): boolean {
  // Raw assignment workspaces are never the selected deliverable.
  if (isInternalAssignment(t)) return false;
  const review = ticketResultReview(scope, t);
  return !pendingTicketResult(t) && (!review || (personal && review.state === "read"));
}

// A child's chat and ticket scopes only record where the file was created.
// Authority to show it comes from the accepted version and the root's relay.
function selectedAssignmentAsset(scope: TicketReviewScope, t: Ticket, id: string): boolean {
  const r = t.executionRoute;
  if (r?.kind !== "assignment" || !executionRouteCurrent(scope.state, t) ||
      scope.state.conversationToTicket[t.workerConversationId] !== t.id ||
      r.receipt?.runEpoch !== t.runEpoch || r.receipt.key !== workerRelayKey(t) ||
      r.accepted?.runEpoch !== t.runEpoch || r.accepted.key !== r.receipt.key ||
      !isVerificationAcceptedForCurrentTicket(t)) return false;
  const parent = ownRecordValue(scope.state.tickets, r.parentId);
  if (!parent || scope.state.conversationToTicket[parent.workerConversationId] !== parent.id ||
      parent.status !== "ready" || parent.latestReport?.state !== "ready" ||
      !["inline", "submitted"].includes(parent.finalRelay?.state ?? "") || ticketResultReview(scope, parent)) return false;
  const selected = parent.latestReport.attachments?.find(a => a.id === id);
  return !!selected && !!t.latestReport?.attachments?.some(a => a.id === id && a.size === selected.size &&
    a.mimeType === selected.mimeType && a.kind === selected.kind);
}

/** Returns undefined for ordinary uploads. A conversation scope on a worker result cannot
 * independently override a revoked ticket, including on old /api/uploads/... links. */
export type UploadMaterialization = string | {
  ticketId: string; androidDeviceId: string; runEpoch: number; conversationId: number;
};
export function canReadTicketUpload(
  scope: TicketReviewScope, record: { id: string; sha256?: string; referenceScopes?: readonly string[]; ownerId?: string; internalOnly?: boolean },
  personal = true, materializing?: UploadMaterialization,
): boolean | undefined {
  const phone = typeof materializing === "object" ? materializing : undefined;
  const materializingTicketId = typeof materializing === "string" ? materializing : phone?.ticketId;
  let allowed: boolean | undefined;
  for (const ref of record.referenceScopes ?? []) {
    // A media job first saves to the producing conversation. Until staging
    // adds its ticket grant, only that producer may finish the handoff.
    if (ref.startsWith("conversation:")) {
      const workerId = ownRecordValue(scope.state.conversationToTicket, ref.slice(13));
      const producer = ownRecordValue(scope.state.tickets, workerId);
      if (producer?.executionVersion === "member-v2" && !record.referenceScopes?.includes(`ticket:${producer.id}`)) {
        if (producer.id !== materializingTicketId || personal || record.internalOnly || record.referenceScopes?.length !== 1
          || record.ownerId !== `agent:${producer.workerConversationId}` || ref !== `conversation:${producer.workerConversationId}`
          || (producer.status !== "running" && producer.status !== "waiting") || producer.finalRelay
          || !executionRouteCurrent(scope.state, producer) || originStatus(scope, producer) !== "active" || ticketResultReview(scope, producer)) return false;
      }
      continue;
    }
    if (!ref.startsWith("ticket:")) continue;
    const t = ownRecordValue(scope.state.tickets, ref.slice(7));
    if (t?.inputAttachmentIds?.includes(record.id)) continue;
    if (t && !executionBindingValid(t)) return false;
    const result = t?.latestReport;
    const attached = result?.overflowAsset?.id === record.id || result?.attachments?.some((a) => a.id === record.id);
    if (!attached && !t?.executionRoute && !record.ownerId?.startsWith("agent:")) continue;
    // Only the live Android result callback can finish binding a phone-owned
    // screenshot. This grant never applies to a normal attachment read.
    if (!attached && t && phone && t.id === phone.ticketId && !personal && !record.internalOnly
      && t.status === "running" && !t.finalRelay && t.runEpoch === phone.runEpoch
      && t.workerConversationId === phone.conversationId && record.ownerId === phone.androidDeviceId
      && (t.androidDeviceIds ?? (t.executionDomain === "android" ? [t.envId] : [])).includes(phone.androidDeviceId)
      && record.referenceScopes?.includes(`conversation:${t.workerConversationId}`)
      && record.referenceScopes.every(s => s === `conversation:${t.workerConversationId}` || s === `ticket:${t.id}`)
      && executionRouteCurrent(scope.state, t) && originStatus(scope, t) === "active"
      && !ticketResultReview(scope, t) && !pendingTicketResult(t)) continue;
    // Media jobs stage their result for the requesting worker before it can report it.
    // This narrow exception is only for restoring that worker's live input queue.
    if (!attached && t && t.id === materializingTicketId && !record.internalOnly && !personal
      && t.status === "running" && !t.finalRelay && record.ownerId === `agent:${t.workerConversationId}`
      && ownRecordValue(scope.state.workerArtifacts, t.id)?.some((a) => a.id === record.id)
      && originStatus(scope, t) === "active" && !ticketResultReview(scope, t) && !pendingTicketResult(t)) continue;
    // Public originals, including an older version after a revision, are
    // readable through the committed group grant. Never unlock sibling files.
    const r = t?.executionRoute;
    if (t && r?.kind === "assignment" && r.delivery && r.destination && !record.internalOnly && record.sha256 &&
        r.postedFiles?.some(f => f.id === record.id && f.digest === record.sha256 && f.entryId > 0) &&
        record.referenceScopes?.includes(`conversation:${r.destination.groupCid}`)) {
      const topic = scope.state.topics?.[t.originTopicId!];
      if (!topic || topic.conversationId !== r.destination.groupCid || topic.deletedAt != null ||
          !matchesWorkerProjectGrant(scope.projects, t)) return false;
      continue;
    }
    if (!t || !attached || pendingTicketResult(t)) return false;
    if (t.executionRoute?.kind === "assignment" &&
      (record.internalOnly || !selectedAssignmentAsset(scope, t, record.id))) return false;
    if (t.executionRoute?.kind === "own" && (!executionRouteCurrent(scope.state, t) ||
      !t.finalRelay || (t.finalRelay.state === "withheld" && !personal))) return false;
    const review = ticketResultReview(scope, t);
    // Ordinary worker drafts still require publication to an authorized conversation.
    // A reviewed, withheld result has no conversation to publish into.
    if (review && (!personal || review.state !== "read")) return false;
    if (t.finalRelay?.state === "withheld" && review?.state === "read" && personal) allowed = true;
  }
  return allowed;
}

export function safeTicketCard(t: Ticket, resultReview?: P.TicketResultReview): P.TicketCardView {
  return {
    id: t.id, title: resultReview?.state === "stopped" ? "该任务已停止" : resultReview?.state === "unavailable" ? "访问权限已变更" : "任务结果",
    role: "", roleLabel: "", status: t.status, envId: "", workspaceDir: "", createdAt: t.createdAt, updatedAt: t.updatedAt,
    ...(resultReview?.state === "stopped" && { cleanupPending: Boolean(t.cleanupPending), stoppedAt: t.stoppedAt ?? t.updatedAt }),
    ...(resultReview?.state === "stopped" && t.delegation && { handoff: {
      stage: t.cleanupPending ? "stopping" as const : "stopped" as const, actions: [], runEpoch: t.runEpoch,
      reworkCount: 0, evidence: "unverified" as const,
    } }),
    ...(resultReview?.state === "stopped" && t.schedule && { schedule: { ...t.schedule, nextRunAt: null } }),
    ...(resultReview && { resultReview }), ...(ticketResultDelivery(t) && { resultDelivery: ticketResultDelivery(t) }),
  };
}

export type TicketDetail = Omit<Extract<P.HubToClientMessage, { type: "hub.ticket_detail" }>, "type">;
export function safeTicketDetail(t: Ticket, resultReview?: P.TicketResultReview, reveal = false): TicketDetail {
  const { id, title, role, status, envId, workspaceDir, createdAt, updatedAt, schedule, handoff, cleanupPending } = safeTicketCard(t, resultReview);
  return {
    ticket: {
      id, title, role, status, envId, workspaceDir, createdAt, updatedAt, commandId: "", goal: "", scope: "",
      runEpoch: t.runEpoch, workerConversationId: 0,
      ...(schedule && { schedule }), ...(handoff && { handoff, cleanupPending }),
      ...(reveal && t.latestReport && { latestReport: cloneDurable(t.latestReport) }),
    },
    ...(resultReview && { resultReview }),
    transcript: [], live: { busy: false, activeTools: [], queuedCount: 0 },
  };
}
