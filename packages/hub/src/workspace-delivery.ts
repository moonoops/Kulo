import { AssistantEntry, type ConversationId, type JsonObject, type Tx } from "@earendil-works/pi-durable";
import type { TicketRecord } from "@kulo/protocol";
import { canonicalFingerprint } from "./capability-helpers.js";
import { compact } from "./core/validation.js";
import { buildMainBrainAssistantMessage } from "./main-brain-delta-sync.js";
import { nativeMemoryScopeInTx } from "./native-memory-scope.js";
import { KuloStateDoc } from "./state.js";
import { memberTicketInScope } from "./workspace-binding.js";
import { workspaceAuthor, workspaceMember } from "./workspace-context.js";

/** A visible group update is not an input. It cannot wake another participant. */
export async function publishMemberUpdate(tx: Tx, ticket: TicketRecord) {
  const m = ticket.memberExecution, report = ticket.latestReport, cid = ticket.originConversationId;
  if (!m || m.scope === "private" || m.mode !== "delegated" || !cid || !report ||
      (report.state !== "progress" && report.state !== "blocked")) return false;
  const st = await tx.doc(KuloStateDoc);
  const live = st.tickets[ticket.id];
  if (!live || live.runEpoch !== ticket.runEpoch || !memberTicketInScope(st, live) ||
      live.status === "closed" || live.status === "stopped" || live.status === "pausing") return false;
  const member = workspaceMember(st, m.memberId);
  const question = report.question?.trim();
  const content = [report.summary.trim(), question && !report.summary.includes(question) ? question : ""].filter(Boolean).join("\n");
  if (!member || !content) return false;
  const key = canonicalFingerprint([ticket.id, ticket.runEpoch, report.state, content]);
  if (live.memberUpdates?.includes(key)) return false;
  const a = m.assistant;
  await tx.appendEntry(cid as ConversationId, {
    kind: AssistantEntry.kind,
    data: compact({
      workspaceAuthor: workspaceAuthor(member, m.thinkingLevelOverride, m.thinkingLevelLabel), ticketId: ticket.id, runEpoch: ticket.runEpoch,
      waitingSince: ticket.waiting?.since, question, memberUpdate: report.state,
      speech: report.state === "progress" ? { groupId: "progress-" + key, index: 0, kind: "progress" } : undefined,
      projectScope: ticket.originProjectId ?? null, memoryScope: await nativeMemoryScopeInTx(tx),
    }) as unknown as JsonObject,
    model: [buildMainBrainAssistantMessage(content, a.mainBrain?.modelId ?? a.defaultModel, report.at,
      a.mainBrain?.provider ?? a.defaultProvider ?? "kulo")],
  });
  live.memberUpdates = [...(live.memberUpdates ?? []).slice(-31), key];
  return true;
}
