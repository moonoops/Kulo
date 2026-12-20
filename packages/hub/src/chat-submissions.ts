import { defineEntry, type ConversationView, type EntryRecord, type InboxState, type JsonObject } from "@earendil-works/pi-durable";
import type { AgentDispatchIntent, ChatAttachment, ChatReplyReference, DeviceClientKind } from "@kulo/protocol";
import { kset } from "./capability-helpers.js";
import { asRecord, compact } from "./core/validation.js";

export const KuloUserEntry = defineEntry<{
  kuloContentVersion: 1; text: string; attachments: ChatAttachment[]; replyTo?: ChatReplyReference; agentDispatchIntent?: AgentDispatchIntent;
} & JsonObject>("kulo.user");

export interface ChatMessageSource { deviceId: string; name: string; kind: DeviceClientKind }
export interface ChatReceiptData { requestId?: string; createdAt?: number }
const KINDS = kset("computer android ios watchos");
const str = (v: unknown) => (typeof v === "string" ? v : undefined);

export function chatRoutingData(e: EntryRecord | undefined) {
  const k = e?.kind;
  const d = asRecord(k === "kulo.user" || k === "kulo.voice.delegation" ? e?.data : undefined);
  const s = asRecord(d?.source);
  const ok = s && str(s.deviceId) != null && str(s.name) != null && typeof s.kind === "string" && KINDS.has(s.kind);
  return {
    source: ok ? (s as unknown as ChatMessageSource) : undefined,
    targetDeviceId: str(d?.targetDeviceId),
    requestId: str(d?.requestId),
    text: str(d?.text),
  };
}
export function chatReceiptData(v: unknown): ChatReceiptData {
  const d = asRecord(v);
  if (!d) return {};
  const at = d.createdAt;
  return compact({ requestId: str(d.requestId) || undefined, createdAt: typeof at === "number" && Number.isFinite(at) ? at : undefined });
}
export function queuedChatEntries(v: ConversationView) {
  const inbox = v.docs["pi.inbox"] as unknown as InboxState | undefined;
  const delivery = (v.docs["pi.live"] as { run?: unknown } | undefined)?.run ? ("queued" as const) : ("paused" as const);
  const deliveries = new Map<number, { submissionId: number; delivery: "queued" | "paused" }>();
  const entries = (inbox?.items ?? []).flatMap((it) => {
    if (it.mode === "write" || it.entry?.kind !== "kulo.user") return [];
    const d = asRecord(it.entry.data);
    if (!d || d.kuloContentVersion !== 1 || typeof d.text !== "string" || !Array.isArray(d.attachments)) return [];
    const id = -Number(it.id);
    deliveries.set(id, { submissionId: Number(it.id), delivery });
    const model = [{ role: "user", content: d.text, timestamp: chatReceiptData(d).createdAt ?? 0 }];
    return [{ id, conversationId: v.conversation.id, kind: it.entry.kind, data: d, model } as unknown as EntryRecord];
  });
  return { entries, deliveries };
}
