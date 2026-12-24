import type { Context } from "@earendil-works/chord/context";
import { LiveDoc, type EntryId, type EntryRecord, type HookApi } from "@earendil-works/pi-durable";
import { KuloUserEntry } from "./chat-submissions.js";
import { requestsChatAttachment } from "./attachment-request.js";
import { isMemberTextPreview } from "./member-preview.js";
import { CoordinatorEventEntry, WorkerRelayEntry, type KuloDurableState } from "./state.js";

// Only admitted user instructions and their own member returns can constrain
// this run. Never infer permissions from tool output or older chat history.
export async function memberReplyMode(api: HookApi, ctx: Context, state: KuloDurableState | undefined) {
  const run = (await api.snapshot(LiveDoc, api.conversationId, ctx))?.run;
  if (!run?.first) return;
  const preview = (e: EntryRecord | undefined) => {
    if (e?.conversationId !== api.conversationId) return false;
    if (KuloUserEntry.is(e)) return isMemberTextPreview(e.data.text);
    if (!WorkerRelayEntry.is(e) && !(CoordinatorEventEntry.is(e) && e.data.sourceEntryKind === WorkerRelayEntry.kind)) return false;
    const ticket = e.data.ticketId && state?.tickets[e.data.ticketId];
    return !!ticket && ticket.originConversationId === Number(api.conversationId) && !!ticket.memberExecution?.previewOnly;
  };
  if (run.inputs.length === 1) {
    const entry = await api.entry(run.first, ctx);
    if (preview(entry)) return "preview" as const;
    // A rejection can race an in-flight worker relay. Only finish the
    // corresponding standalone return, never a new user turn or a batch.
    if (!entry || entry.conversationId !== api.conversationId ||
        !(WorkerRelayEntry.is(entry) || (CoordinatorEventEntry.is(entry) && entry.data.sourceEntryKind === WorkerRelayEntry.kind))) return;
    const t = entry.data.ticketId && state?.tickets[entry.data.ticketId];
    if (!t || t.originConversationId !== Number(api.conversationId) || t.status !== "ready" || entry.data.state !== "ready" ||
        !t.stagedReview?.declinedAt || t.stagedReview.runEpoch !== t.runEpoch ||
        t.finalRelay?.runEpoch !== t.runEpoch || t.finalRelay.state !== "submitted" || t.finalRelay.combined?.length ||
        t.memberExecution?.steps?.length || !t.memberExecution?.sourceEntryId || t.parentTicketId || t.schedule ||
        !("requestId" in entry.data) || entry.data.requestId !== `kulo:relay:${t.id}:${t.runEpoch}`) return;
    const user = await api.entry(t.memberExecution.sourceEntryId as EntryId, ctx);
    if (user && user.conversationId === api.conversationId && KuloUserEntry.is(user) &&
        !requestsChatAttachment(user.data.text)) return "declined" as const;
    return;
  }
  let cursor: Parameters<HookApi["entries"]>[2];
  do {
    const page = await api.entries({ minEntryId: run.first }, 64, cursor, ctx);
    if (page.items.some(preview)) return "preview" as const;
    cursor = page.next;
  } while (cursor);
}

export async function isPreviewRun(api: HookApi, ctx: Context, state: KuloDurableState | undefined) {
  return await memberReplyMode(api, ctx, state) === "preview";
}
