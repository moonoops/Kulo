import type { ConversationId, Tx } from "@earendil-works/pi-durable";
import type { ProjectRecord, TopicCollaboration, TopicSummary } from "@kulo/protocol";
import { ActionConfirmationsDoc } from "./action-confirmations.js";
import { KuloMainCheckinsDoc } from "./recurring-calendar.js";
import { own, vals } from "./capability-helpers.js";
import { hasValidProjectGrant } from "./main-brain-scope.js";
import type { KuloProjectsState } from "./projects.js";
import { hasPendingWorkspaceApply, isOrchestratorConversation, isTicketUnfinished, type KuloDurableState } from "./state.js";
import { cloneDurable } from "./ticket-card-view.js";

// Only change navigation metadata. Never move transcript entries, reauthorize a
// path, or guess that a similarly named group is the owner of an old chat.
export async function migrateProjectTopics(
  tx: Tx, st: KuloDurableState, db: KuloProjectsState,
  busy: (cid: number) => Promise<boolean>,
  create: (title: string, scope: TopicCollaboration) => Promise<TopicSummary>,
) {
  if (!Object.keys(db.projects).length) return;
  const index = db.projectTopics ??= {};
  const linked = new Set<string>();
  const parents = new Set<string>();
  const classic = new Map<string, TopicSummary[]>();
  for (const t of vals(st.topics)) {
    for (const ref of t.collaboration?.directories ?? []) linked.add(ref.projectId);
    if (t.collaboration?.parentId) parents.add(t.collaboration.parentId);
    if (!t.projectId || t.collaboration || t.deletedAt != null) continue;
    const group = classic.get(t.projectId) ?? [];
    group.push(t);
    classic.set(t.projectId, group);
  }
  const pending = new Set<string | number>();
  if (classic.size) {
    const approvals = await tx.doc(ActionConfirmationsDoc);
    for (const request of [...vals(approvals.byId), ...vals(approvals.byCardId)]) {
      if (!request.executed && request.status !== "denied") pending.add(request.conversationId);
    }
    for (const plan of vals((await tx.doc(KuloMainCheckinsDoc)).checkins)) {
      if (plan.enabled || plan.activeTaskId || plan.pausedReason === "owner_paused" || (plan.work && !plan.work.completed && !plan.plan?.cancelledAt)) pending.add(plan.boundConversationId);
    }
  }
  for (const job of vals(st.tickets)) {
    if (!isTicketUnfinished(job) && !hasPendingWorkspaceApply(job) && !job.cleanupPending && !job.finalRelayPending
      && job.finalRelay?.state !== "pending" && !(job.schedule && !job.schedule.deletedAt && job.schedule.nextRunAt != null)) continue;
    if (job.originTopicId) pending.add(job.originTopicId);
    if (job.originConversationId) pending.add(job.originConversationId);
  }
  const plans: { project: ProjectRecord; parent?: TopicSummary; chats: TopicSummary[] }[] = [];
  for (const [id, p] of Object.entries(db.projects)) {
    if (!hasValidProjectGrant(p) || id !== p.id || db.bindings[p.id]
      || db.cleanup[p.deviceId + ":" + p.id] || db.checkpointRestores?.[p.id]) continue;
    const rows = classic.get(p.id) ?? [];
    if (!rows.length && db.needsAuthorization[p.id] && !p.requiresAuthorization) continue;
    const saved = own(index, p.id);
    // A null value denotes a standalone grant, including an interrupted editor
    // save. Remember pre-upgrade linked grants even if they are later unlinked.
    if (!rows.length && (saved !== undefined || linked.has(p.id))) {
      if (saved === undefined) index[p.id] = null;
      continue;
    }
    const parent = saved ? own(st.topics, saved.topicId) : undefined;
    if (saved && (saved.grantRevision !== p.grantRevision || !parent || parent.deletedAt != null || parent.archived
      || parent.collaboration?.kind !== "topic" || parent.collaboration.revision !== 1
      || !parent.collaboration.directories?.some(d => d.projectId === p.id && d.grantRevision === p.grantRevision))) continue;
    const chats: TopicSummary[] = [];
    for (const t of rows) {
      const cid = t.conversationId;
      if (t.id === "root" || t.master || t.archivedFromRoot || t.origin === "proactive" || parents.has(t.id)
        || !Number.isSafeInteger(cid) || cid <= 0 || !isOrchestratorConversation(cid, st) || st.conversationToTopic?.[cid] !== t.id
        || (t.targetDeviceId && t.targetDeviceId !== p.deviceId) || pending.has(t.id) || pending.has(cid)
        || !await tx.conversation(cid as ConversationId) || await busy(cid)) continue;
      chats.push(t);
    }
    if (chats.length || !rows.length) plans.push({ project: p, parent, chats });
  }
  for (const { project: p, parent, chats } of plans) {
    const ref = { projectId: p.id, grantRevision: p.grantRevision };
    const group = parent ?? await create(p.name, { kind: "topic", members: ["kulo"], revision: 1, directories: [ref] });
    index[p.id] = { topicId: group.id, grantRevision: p.grantRevision };
    for (const t of chats) {
      t.collaboration = {
        kind: "item", parentId: group.id, members: ["kulo"], revision: 1,
        directories: [{ ...ref }], legacyGrantRevision: p.grantRevision,
        ...(t.assistant ? { legacyAssistant: cloneDurable(t.assistant) } : {}),
      };
    }
  }
}
