import * as D from "@earendil-works/pi-durable";
import type { ChatAttachment as Att, ChatReplyReference as Reply } from "@kulo/protocol";
import { asRecord, compact } from "./core/validation.js";
import { KuloUserEntry } from "./chat-submissions.js";
import * as DR from "./delivery-receipts.js";
import { parseUserEntryContent } from "./uploads.js";

export type UserContent = Parameters<typeof parseUserEntryContent>[0];
const ATT_KEYS = ["id", "name", "kind", "mimeType", "size", "url"] as const;
function conflict(): never { DR.legacyDeliveryConflict(); }
export function legacyPayload(kind: string, data: unknown, content?: UserContent) {
  if (kind !== KuloUserEntry.kind && kind !== D.UserEntry.kind) return;
  const r = asRecord(data);
  if (r?.kuloContentVersion === 1 && typeof r.text === "string" && Array.isArray(r.attachments)) {
    return compact({ text: r.text, attachments: r.attachments as Att[], replyTo: r.replyTo as Reply | undefined });
  }
  return content === undefined ? undefined : parseUserEntryContent(content);
}
export const canonicalReply = (r?: Reply) => r && compact({ messageId: r.messageId, role: r.role, text: r.text, excerpt: r.excerpt || undefined });
export function assertLegacyPayload(st: { text: string; attachments: Att[]; replyTo?: Reply } | undefined, text: string, atts: Att[], replyTo?: Reply) {
  if (!st || st.text !== text || st.attachments.length !== atts.length || !DR.sameDeliveryValue(canonicalReply(st.replyTo), canonicalReply(replyTo))) conflict();
  for (const [i, att] of atts.entries()) {
    const old = asRecord(st.attachments[i]);
    const next = asRecord(att);
    if (!old || !next) conflict();
    const ks = [...new Set<string>([...ATT_KEYS, ...Object.keys(next).filter((k) => next[k] !== undefined)])];
    if (ks.some((k) => !DR.sameDeliveryValue(next[k], old[k]))) conflict();
  }
}
export function deriveTitle(raw: string, names: readonly string[] = []) {
  const cand = raw.replace(/^@ticket:[A-Za-z0-9_-]+\s*/i, "").split(/\r?\n/).map((l) => l.trim()).find(Boolean) || names.find((n) => n.trim().length > 0)?.trim();
  const cs = cand ? Array.from(cand) : [];
  return !cand ? "新对话" : cs.length > 18 ? `${cs.slice(0, 18).join("")}…` : cand;
}
