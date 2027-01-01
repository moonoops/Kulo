import { AssistantEntry, type ConversationId, type JsonObject, type Tx } from "@earendil-works/pi-durable";
import type { TicketRecord } from "@kulo/protocol";
import { canonicalFingerprint } from "./capability-helpers.js";
import { compact } from "./core/validation.js";
import { isInternalAssignment } from "./execution-wait-guard.js";
import { buildMainBrainAssistantMessage } from "./main-brain-delta-sync.js";
import { nativeMemoryScopeInTx } from "./native-memory-scope.js";
import { KuloStateDoc, type KuloDurableState } from "./state.js";
import { memberTicketInScope } from "./workspace-binding.js";
import { workspaceAuthor, workspaceMember } from "./workspace-context.js";
import { workspaceTicketSource } from "./workspace-ticket-source.js";
import { finishWorkspaceRequestIfIdle, recordWorkspaceChange } from "./workspace-watch.js";

/** A stopped worker has no final relay. Close its public request only if
 * there is no other work left to speak for the same request. */
export async function publishStoppedMemberTask(tx: Tx, st: KuloDurableState, ticket: TicketRecord) {
  const m = ticket.memberExecution;
  if (isInternalAssignment(ticket) || !m || m.scope === "private") return;
  const source = await workspaceTicketSource(tx, st, ticket);
  if (!source) return;
  const summary = ticket.ownerStoppedByMembers ? "用户已停止本轮全部成员工作，无需等待或重试"
    : ticket.userStop ? "用户已主动停止该任务，无需等待或重试" : "已停止";
  await finishWorkspaceRequestIfIdle(tx, st, source.groupCid, source.sourceEntryId, m.authorId, summary);
}

/** Publish progress once. Only explicit subscribers may be resumed. */
export async function publishMemberUpdate(tx: Tx, ticket: TicketRecord) {
  const m = ticket.memberExecution, report = ticket.latestReport, cid = ticket.originConversationId;
  if (isInternalAssignment(ticket) || !m || m.scope === "private" || m.mode !== "delegated" || !cid || !report ||
      (report.state !== "progress" && report.state !== "blocked")) return false;
  const st = await tx.doc(KuloStateDoc);
  const live = st.tickets[ticket.id];
  if (!live || isInternalAssignment(live) || live.runEpoch !== ticket.runEpoch || !memberTicketInScope(st, live) ||
      live.status === "closed" || live.status === "stopped" || live.status === "pausing") return false;
  const member = workspaceMember(st, m.memberId);
  const question = report.question?.trim();
  const content = [report.summary.trim(), question && !report.summary.includes(question) ? question : ""].filter(Boolean).join("\n");
  if (!member || !content) return false;
  const key = canonicalFingerprint([ticket.id, ticket.runEpoch, report.state, content]);
  if (live.memberUpdates?.includes(key)) return false;
  const a = m.assistant;
  const source = await workspaceTicketSource(tx, st, live);
  const parallel = !!st.workspaceLanes?.[cid];
  if (parallel && !source) return false;
  const entry = await tx.appendEntry((source?.groupCid ?? cid) as ConversationId, {
    kind: AssistantEntry.kind,
    data: compact({
      workspaceAuthor: workspaceAuthor(member, m.thinkingLevelOverride, m.thinkingLevelLabel), ticketId: ticket.id, runEpoch: ticket.runEpoch,
      workspaceSourceEntryId: source?.sourceEntryId,
      ...(parallel && { workspaceParallel: true, workspaceText: content, createdAt: report.at }),
      waitingSince: ticket.waiting?.since, question, memberUpdate: report.state,
      speech: report.state === "progress" ? { groupId: "progress-" + key, index: 0, kind: "progress" } : undefined,
      projectScope: source ? source.projectScope : ticket.originProjectId ?? null, memoryScope: await nativeMemoryScopeInTx(tx),
    }) as unknown as JsonObject,
    ...(!parallel && { model: [buildMainBrainAssistantMessage(content, a.mainBrain?.modelId ?? a.defaultModel, report.at,
      a.mainBrain?.provider ?? a.defaultProvider ?? "kulo")] }),
  });
  if (source) recordWorkspaceChange(st, source.groupCid, m.authorId, source.sourceEntryId, +entry.id, false);
  live.memberUpdates = [...(live.memberUpdates ?? []).slice(-31), key];
  return true;
}
