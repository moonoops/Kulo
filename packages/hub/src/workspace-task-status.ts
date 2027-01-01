import type { EntryRecord, Tx } from "@earendil-works/pi-durable";
import type { TicketRecord, TopicAssistant, WorkspaceAgent } from "@kulo/protocol";
import { compact } from "./core/validation.js";
import { executionRouteCurrent, hasUserStop, isInternalAssignment } from "./execution-wait-guard.js";
import { bindingKey } from "./main-brain-state.js";
import { KuloProjectsDoc } from "./projects.js";
import {
  isAutomaticSystemInputEntry, isLegacyAutonomousUserEntry, KuloStateDoc, WorkerRecoveryEntry, WorkerWatchdogEntry,
} from "./state.js";
import { resolveConversationAssistant } from "./topic-assistant.js";
import { matchesWorkerProjectGrant, retainsStoppedProjectGrant } from "./worker-project-scope.js";
import { workspaceActor } from "./workspace-executor.js";
import { workspacePublicScope } from "./workspace-public-scope.js";
import { workspaceTicketSource, stoppedWorkspaceStatusSource } from "./workspace-ticket-source.js";
import { workspaceTopic } from "./workspace-topic.js";

export interface SupervisedGroupTicketMatch {
  ticket: TicketRecord;
  member: WorkspaceAgent;
  source: { groupCid: number; sourceEntryId: number; projectScope: string | null };
  groupCid: number;
  stopped: boolean;
  controllable: boolean;
}

export async function kuloGroupSupervisedTickets(
  tx: Pick<Tx, "doc" | "entry" | "scanEntries">,
  cid: number,
  taskId?: string,
  assistant?: TopicAssistant,
): Promise<SupervisedGroupTicketMatch[] | undefined> {
  const st = await tx.doc(KuloStateDoc), topic = workspaceTopic(st, cid);
  if (!topic?.collaboration || topic.id === "root" || topic.collaboration.kind === "direct"
    || topic.deletedAt != null || topic.archived || topic.archivedFromRoot || topic.collaboration.enabled === false
    || workspaceActor(st, cid) !== "kulo") return;
  if (assistant && bindingKey(cid, assistant) !== bindingKey(cid, await resolveConversationAssistant(tx, cid))) return;
  const groupCid = st.workspaceLanes?.[cid]?.groupCid ?? cid;
  const tickets = taskId === undefined
    ? Object.values(st.tickets).filter(t => t.originTopicId === topic.id).sort((a, b) => b.updatedAt - a.updatedAt)
    : Object.hasOwn(st.tickets, taskId) ? [st.tickets[taskId]!] : [];
  if (!tickets.length) return;
  const scope = await workspacePublicScope(tx as Tx, st, groupCid, "kulo");
  if (!scope) return;
  const projects = await tx.doc(KuloProjectsDoc);
  const matches: SupervisedGroupTicketMatch[] = [];
  for (const t of tickets) {
    const m = t.memberExecution;
    if (t.originTopicId !== topic.id || !m || m.scope !== topic.collaboration.kind || isInternalAssignment(t)
      || !t.originConversationId || (st.workspaceLanes?.[t.originConversationId]?.groupCid ?? t.originConversationId) !== groupCid) continue;
    const stopped = hasUserStop(t);
    const grantOk = matchesWorkerProjectGrant(projects, t);
    if (!grantOk && !(stopped && retainsStoppedProjectGrant(projects, t))) continue;
    const source = stopped ? await stoppedWorkspaceStatusSource(tx as Tx, st, t) : await workspaceTicketSource(tx as Tx, st, t);
    const member = scope.member(m.memberId);
    if (!member || source?.groupCid !== groupCid || source.projectScope !== scope.project
      || !await scope.request(source.sourceEntryId, m.authorId)) continue;
    const controllable = !stopped && t.status !== "closed" && t.schedule?.deletedAt === undefined
      && grantOk && executionRouteCurrent(st, t) && t.finalRelay?.state !== "withheld";
    matches.push({ ticket: t, member, source, groupCid, stopped, controllable });
    if (matches.length >= 50) break;
  }
  return matches;
}

export async function canKuloSuperviseGroupTicketInTx(
  tx: Pick<Tx, "doc"> & Partial<Pick<Tx, "entry" | "scanEntries">>,
  cid: number,
  taskId: string,
  assistant?: TopicAssistant,
  opts?: { requireControllable?: boolean },
): Promise<SupervisedGroupTicketMatch | undefined> {
  if (typeof tx.entry !== "function" || typeof tx.scanEntries !== "function") return undefined;
  const match = (await kuloGroupSupervisedTickets(tx as Pick<Tx, "doc" | "entry" | "scanEntries">, cid, taskId, assistant))?.[0];
  if (!match) return undefined;
  if (opts?.requireControllable && !match.controllable) return undefined;
  return match;
}

export function formatGroupTaskStatusRow(match: SupervisedGroupTicketMatch, now = Date.now()) {
  const { ticket: t, member, source, stopped, controllable } = match;
  const start = t.startedRunningAt;
  return compact({
    id: t.id, task_id: t.id, executor: member.name, memberId: t.memberExecution!.memberId,
    sourceMessageId: source.sourceEntryId, supervised: true as const, canControl: controllable,
    status: t.status, createdAt: t.createdAt, updatedAt: t.updatedAt,
    startedRunningAt: start,
    runningDurationSec: t.status === "running" && start ? Math.max(0, Math.floor((now - start) / 1000)) : undefined,
    waitingReason: t.waiting?.reason, stoppedBy: stopped ? ("user" as const) : undefined,
    resultDelivery: t.finalRelay?.runEpoch === t.runEpoch ? t.finalRelay.state : undefined,
  });
}

export async function groupTaskStatus(tx: Tx, cid: number, taskId?: string, assistant?: TopicAssistant) {
  const matches = await kuloGroupSupervisedTickets(tx, cid, taskId, assistant);
  if (!matches?.length) return;
  const rows = [];
  for (const match of matches) {
    const t = match.ticket;
    // Existing owner tools retain their full native view for Kulo's own active same-conversation tasks.
    if (t.memberExecution?.authorId === "kulo" && t.originConversationId === cid && !match.stopped
      && t.finalRelay?.state !== "withheld" && t.finalRelay?.state !== "pending") continue;
    rows.push(formatGroupTaskStatusRow(match));
  }
  return rows;
}

export function isDisallowedAutoCrossConvInput(
  entry: EntryRecord | undefined,
  ticketId: string,
  allowGroupWatchdogSteer: boolean,
): boolean {
  if (!entry) return false;
  if (allowGroupWatchdogSteer && WorkerWatchdogEntry.is(entry) && entry.data.ticketId === ticketId) return false;
  return WorkerRecoveryEntry.is(entry) || isAutomaticSystemInputEntry(entry) || isLegacyAutonomousUserEntry(entry);
}

export type GroupTaskStatus = NonNullable<Awaited<ReturnType<typeof groupTaskStatus>>>[number];

export function includeGroupTasks<T extends { id: string }>(tickets: T[], rows?: GroupTaskStatus[]) {
  if (!rows?.length) return tickets;
  const replaced = new Set(rows.map(row => row.id));
  return [...rows, ...tickets.filter(t => !replaced.has(t.id))];
}
