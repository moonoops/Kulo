import type { EntryId, Tx } from "@earendil-works/pi-durable";
import type { TicketRecord } from "@kulo/protocol";
import { KuloUserEntry, WorkspaceReceived } from "./chat-submissions.js";
import { isTicketUnfinished, type KuloDurableState } from "./state.js";
import { hasUserStop } from "./execution-wait-guard.js";
import { memberTicketGrantInScope, memberTicketInScope } from "./workspace-binding.js";

// Dispatch and verification use the original execution conversation. Only
// publication follows the durable link back to the user-visible group entry.
export async function workspaceTicketSource(tx: Tx, st: Readonly<KuloDurableState>, t: Readonly<TicketRecord>) {
  if (!memberTicketInScope(st, t)) return;
  return publicSource(tx, st, t);
}

// A user stop retires the execution route. Only its status may still be
// linked to the original public request, never a result or follow-up.
export async function stoppedWorkspaceStatusSource(tx: Tx, st: Readonly<KuloDurableState>, t: Readonly<TicketRecord>) {
  if (!hasUserStop(t) || t.executionRoute?.kind !== "own" || st.conversationToTicket[t.workerConversationId] !== t.id
    || !memberTicketGrantInScope(st, t)) return;
  return publicSource(tx, st, t);
}

async function publicSource(tx: Tx, st: Readonly<KuloDurableState>, t: Readonly<TicketRecord>) {
  const m = t.memberExecution, cid = t.originConversationId;
  if (!cid || !m?.sourceEntryId || m.scope === "private") return;
  const lane = st.workspaceLanes?.[cid];
  const input = await tx.entry(m.sourceEntryId as EntryId);
  if (!input || +input.conversationId !== cid || !KuloUserEntry.is(input)) return;
  const source = lane ? input.data.workspaceSourceEntryId : input.data.workspaceReceivedId ?? +input.id;
  if (typeof source !== "number" || !Number.isSafeInteger(source) || source <= 0) return;
  const groupCid = lane?.groupCid ?? cid;
  const original = source === +input.id ? input : await tx.entry(source as EntryId);
  if (!original || +original.conversationId !== groupCid || (!KuloUserEntry.is(original) && !WorkspaceReceived.is(original))) return;
  const scope = original.data.projectScope;
  return { groupCid, sourceEntryId: source, projectScope: typeof scope === "string" ? scope : null };
}

// A worker can finish while its public review is still waiting for the speaker.
export function workspaceTicketOpen(t: Readonly<TicketRecord>) {
  return isTicketUnfinished(t) || !!(t.finalRelayPending && t.finalRelay?.state === "pending" && t.finalRelay.runEpoch === t.runEpoch);
}

export async function hasOpenWorkspaceWork(
  tx: Tx, st: Readonly<KuloDurableState>, groupCid: number, sourceEntryId: number, memberId: string,
) {
  for (const t of Object.values(st.tickets)) {
    const cid = t.originConversationId;
    if (!cid || (st.workspaceLanes?.[cid]?.groupCid ?? cid) !== groupCid || t.memberExecution?.authorId !== memberId ||
        !workspaceTicketOpen(t)) continue;
    const source = await workspaceTicketSource(tx, st, t);
    if (source?.groupCid === groupCid && source.sourceEntryId === sourceEntryId) return true;
  }
  return false;
}
