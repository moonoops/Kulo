import type { Context } from "@earendil-works/chord/context";
import { AssistantEntry, InboxDoc, LiveDoc, type ConversationId, type EntryId, type EntryRecord, type Harness, type InboxState, type Tx } from "@earendil-works/pi-durable";
import { isSilentCoordinatorReplyText, sanitizeMarkdownTrackingLinks, type TicketRecord } from "@kulo/protocol";
import { asRecord } from "./core/validation.js";
import { isRecoveryInputBoundary } from "./state.js";

export const VOICE_DELIVERIES = ["voice", "chat", "internal"] as const;
export type VoiceDelivery = typeof VOICE_DELIVERIES[number];
export type VoiceReplyRoute = { callId: string; delegationId: string; delivery: VoiceDelivery | "auto" };
export type VoiceReply = Omit<VoiceReplyRoute, "delivery"> & { id: number; delivery: VoiceDelivery; text: string };

export function isVoiceDelivery(value: unknown): value is VoiceDelivery {
  return VOICE_DELIVERIES.some(v => v === value);
}

const WRITE = "[KULO_CALL_TEXT]", PRIVATE = "[KULO_CALL_CONTEXT]";
export function voiceReplyInstructions(delivery: VoiceReplyRoute["delivery"]) {
  switch (delivery) {
    case "internal": return "Private context check for the live assistant. Return only verified facts, without reasoning. Do not take actions, dispatch work or publish anything.";
    case "voice": return "Return brief verified facts for the live assistant to say aloud. Do not publish to chat or use a chat delivery tool.";
    case "chat": return "Your final reply will be sent to chat. Write the complete, ready-to-use result for the caller. Omit internal analysis and progress.";
    case "auto": return "Choose delivery from the caller's spoken intent. Default to brief facts for voice only, without a header. "
      + "For requested written results or material the caller needs to keep or copy (links, code, itineraries, reports), put " + WRITE
      + " alone on the first line, then the complete ready-to-use text. An explicit voice-only request takes priority. "
      + "For the live assistant's own background checks, put " + PRIVATE + " alone on the first line, then only verified facts. "
      + "Never publish checks or reasoning. Do not use a chat delivery tool for spoken or internal answers.";
  }
}

export function voiceRouteForEntry(e: EntryRecord): VoiceReplyRoute | undefined {
  const r = asRecord(asRecord(e.data)?.voiceReply);
  if (r && typeof r.callId === "string" && typeof r.delegationId === "string" && (isVoiceDelivery(r.delivery) || r.delivery === "auto")) {
    return { callId: r.callId, delegationId: r.delegationId, delivery: r.delivery };
  }
  // Historical delegations have no delivery choice. Keep their backend text in the log.
  if (e.kind === "kulo.voice.delegation") return { callId: "", delegationId: "", delivery: "voice" };
}

export async function ticketVoiceRoute(tx: Pick<Tx, "entry">, ticket: Readonly<TicketRecord>) {
  const id = ticket.memberExecution?.sourceEntryId ?? ticket.agentAssignment?.sourceEntryId;
  if (!id || ticket.originConversationId == null) return;
  const entry = await tx.entry(id as EntryId);
  if (entry && Number(entry.conversationId) === ticket.originConversationId) return voiceRouteForEntry(entry);
}

function queuedVoice(item: InboxState["items"][number]) {
  return item.mode !== "write" && (item.entry?.kind === "kulo.voice.delegation" || !!asRecord(item.entry?.data)?.voiceReply);
}

/** Pi reads the queue mode synchronously at each run boundary. Only suspend
 * batching while a voice input would otherwise share its answer with another input.
 * Observe committed inboxes so hangup and restart don't lose that distinction. */
export class VoiceInboxPolicy {
  readonly #mixed = new Set<ConversationId>();
  get followUpMode() { return this.#mixed.size ? "one-at-a-time" as const : "all" as const; }

  #update(id: ConversationId, inbox?: Readonly<InboxState>) {
    const items = inbox?.items;
    if (items && items.length > 1 && items.some(queuedVoice) && items.filter(i => i.mode !== "write").length > 1) this.#mixed.add(id);
    else this.#mixed.delete(id);
  }

  async observe(harness: Harness, queued: Set<ConversationId>, ctx: Context) {
    for (const cid of queued) this.#update(cid, await harness.snapshot(InboxDoc, cid, ctx));
    harness.observeCommits({
      advance: pub => {
        for (const change of pub.changes) {
          if (change.type !== "document" || !change.conversationId || change.record.kind !== InboxDoc.definition.kind) continue;
          this.#update(change.conversationId, change.kind === "change" ? change.value as unknown as InboxState : undefined);
        }
      },
      end: () => this.#mixed.clear(),
    });
  }
}

/** Pi can place steers and a follow-up together. Keep both sides of a call
 * boundary in separate turns, even if the user has already hung up. */
export async function isolateVoiceInput(tx: Tx, cid: ConversationId, incomingVoice: boolean) {
  const { items } = await tx.doc(InboxDoc, cid);
  if (incomingVoice) {
    for (const item of items) if (item.mode === "steer") item.mode = "followUp";
    return true;
  }
  if (items.some(queuedVoice)) return true;
  const last = (await tx.doc(LiveDoc, cid)).run?.inputs.at(-1);
  const input = last && await tx.submission(last);
  const entry = input && input.entry ? await tx.entry(input.entry) : undefined;
  return Boolean(entry && voiceRouteForEntry(entry));
}

export function isReplyBoundary(e: EntryRecord) {
  return isRecoveryInputBoundary(e) || e.kind === "kulo.workspace.reply";
}

export function isPrivateVoicePublication(route?: VoiceReplyRoute) {
  return route?.delivery === "internal" || route?.delivery === "voice";
}

/** Pi associates a reply with its input boundary. ACP writes queued inputs immediately,
 * so its committed answer carries its own route (explicit null for ordinary chat). */
export class VoiceReplyTracker {
  #current?: VoiceReplyRoute;

  advance(e: EntryRecord) {
    if (isReplyBoundary(e)) this.#current = voiceRouteForEntry(e);
    if (AssistantEntry.is(e) && asRecord(e.data)?.voiceReply !== undefined) return voiceRouteForEntry(e);
    return this.#current;
  }
}

export function splitVoiceReply(raw: string): { text: string; hint: VoiceDelivery } {
  const header = raw.split(/\r?\n/, 1)[0]?.trim();
  if (header !== WRITE && header !== PRIVATE) return { text: raw, hint: "voice" };
  const end = raw.indexOf("\n");
  return { hint: header === WRITE ? "chat" : "internal", text: end < 0 ? "" : raw.slice(end + 1).trim() };
}

export function voiceSummaryAnswer(raw: string, route?: VoiceReplyRoute) {
  if (!route) return raw;
  const { hint, text } = splitVoiceReply(raw.trim());
  return route.delivery === "internal" || (route.delivery === "auto" && hint === "internal") ? "" : text;
}

export function finalVoiceReply(e: EntryRecord, route: VoiceReplyRoute): VoiceReply | undefined {
  const m = e.model?.[0];
  if (!AssistantEntry.is(e) || m?.role !== "assistant" || m.stopReason !== "stop" || m.content.some(b => b.type === "toolCall")) return;
  const raw = m.content.filter(b => b.type === "text").map(b => b.text).join("\n").trim();
  const { hint, text } = splitVoiceReply(raw);
  if (!text || isSilentCoordinatorReplyText(text)) return;
  const delivery = route.delivery === "auto" ? hint : route.delivery;
  return { ...route, delivery, id: Number(e.id), text: sanitizeMarkdownTrackingLinks(text) };
}

export function collectVoiceReplies(entries: readonly EntryRecord[], redact: (text: string) => string) {
  const tracker = new VoiceReplyTracker(), replies: VoiceReply[] = [];
  for (const e of entries) {
    const route = tracker.advance(e);
    if (!route?.callId || !AssistantEntry.is(e)) continue;
    const result = finalVoiceReply(e, route);
    if (result) replies.push({ ...result, text: redact(result.text) });
  }
  return replies;
}
