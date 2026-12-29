import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ImageContent, Message } from "@earendil-works/pi-ai";
import type { EntryId, EntryRecord, Harness, JsonObject, Tx } from "@earendil-works/pi-durable";
import { getMessageParts, messagePartFallback, type ChatReplyReference, type MessagePart } from "@kulo/protocol";
import { historyAccess, historyView, type HistoryAccessDeps } from "./authorized-history-access.js";
import { referencedTurn, visibleTurn } from "./authorized-history-turns.js";
import { sha256 } from "./capability-helpers.js";
import { KuloUserEntry } from "./chat-submissions.js";
import { KuloHttpError } from "./core/errors.js";
import { selectMainBrainInlineImageIds, type MainBrainUploadReader } from "./main-brain-attachments.js";
import { ticketReviewScope } from "./ticket-review.js";
import { ContentPublicationEntry } from "./ui-cards.js";
import { canUseUploadSource, conversationUploadScope } from "./upload-access.js";
import { UploadError } from "./uploads.js";

// A client snapshot is useful as quoted text. Its id alone never grants access
// to bytes. Resolve the exact published item without searching the transcript.
function quotedImages(entry: EntryRecord, ref: ChatReplyReference) {
  let text: string, parts: MessagePart[];
  if (KuloUserEntry.is(entry) && ref.role === "user") {
    text = entry.data.text;
    parts = getMessageParts({ id: +entry.id, role: "user", text, attachments: entry.data.attachments });
  } else if (ContentPublicationEntry.is(entry) && ref.role === "assistant") {
    text = entry.data.fallbackText;
    parts = entry.data.parts;
  } else return [];
  const snapshot = ref.text.trim();
  if (!snapshot || ![text, parts.map(messagePartFallback).filter(Boolean).join("\n\n")].some(t =>
    ref.excerpt ? t.includes(snapshot) : t.trim().slice(0, 8000) === snapshot)) return [];
  return parts.flatMap(p => p.type === "image" && p.asset?.kind === "image" && p.assetId === p.asset.id ? [p.asset] : []);
}

async function originalTurn(tx: Tx, target: EntryRecord, input: EntryRecord) {
  const turn = await referencedTurn(tx, target, input.id);
  const first = turn?.[0];
  if (!turn || !first) return;
  // A picture-only bubble's published display text is its attachment name.
  // Keep it eligible for this explicit reference only, never for text indexing.
  if (KuloUserEntry.is(first) && !first.data.text && first.id === target.id && !first.data.workspaceReceivedId) {
    turn[0] = { ...first, data: { ...(first.data as JsonObject), text: first.data.attachments.map(a => a.name).join("\n") } };
  }
  return turn;
}

export async function replyImages(tx: Tx, cid: number, input: EntryRecord, deps: HistoryAccessDeps, uploads: MainBrainUploadReader) {
  if (!KuloUserEntry.is(input) || input.conversationId !== cid) return [];
  const ref = input.data.replyTo;
  if (!ref || !Number.isSafeInteger(ref.messageId) || ref.messageId <= 0 || ref.messageId >= input.id) return [];
  const target = await tx.entry(ref.messageId as EntryId);
  if (!target || target.conversationId !== input.conversationId) return [];
  const images = quotedImages(target, ref);
  if (!images.length) return [];
  const access = await historyAccess(tx, deps);
  let source;
  try { source = historyView(access, cid, "conversation", "preview").here; }
  catch (e) {
    if (e instanceof KuloHttpError && e.code === "history_access_changed") return [];
    throw e;
  }
  if (source.cid !== cid || input.data.projectScope !== source.scope) return [];
  if (ContentPublicationEntry.is(target) && (
    (target.data.projectScope !== undefined && target.data.projectScope !== source.scope)
    || (target.data.source && target.data.source.conversationId !== cid)
  )) return [];
  const turn = await originalTurn(tx, target, input);
  if (!turn || !(await visibleTurn(tx, access, source, turn)).some(t => t.id === target.id && t.role === ref.role)) return [];
  const scope = await ticketReviewScope(tx), bound = "conversation:" + cid;
  if (!conversationUploadScope(scope, { pinned: source.scope ? { [bound]: source.scope } : {} })(bound)) return [];
  const current = new Set(input.data.attachments.map(a => a.id));
  const ids: string[] = [];
  for (const img of images) {
    if (current.has(img.id)) continue;
    const r = uploads.getUpload(img.id)?.record;
    if (r?.kind !== "image" || r.internalOnly || !r.sha256 || !r.referenceScopes?.includes(bound)
      || r.name !== img.name || r.size !== img.size || r.mimeType !== img.mimeType || canUseUploadSource(scope, r) === false) continue;
    ids.push(img.id);
  }
  return selectMainBrainInlineImageIds(uploads, [...current, ...ids]).eligibleIds.filter(id => !current.has(id));
}

export async function externalReplyImages(h: Harness, cid: number, id: number | undefined, deps?: HistoryAccessDeps, uploads?: MainBrainUploadReader) {
  if (!id || !deps || !uploads) return [];
  return h.commit(async tx => {
    const input = await tx.entry(id as EntryId);
    return input ? replyImages(tx, cid, input, deps, uploads) : [];
  }, BACKGROUND_CONTEXT);
}

// Only the outgoing request may carry the retrieved bytes. A durable copy in
// the reply would bypass a later revocation and duplicate the original upload.
export function projectReplyImages(out: Message[], at: number, uploads: MainBrainUploadReader, ids: readonly string[]) {
  const input = out[at];
  if (input?.role !== "user") return false;
  const seen = new Set(out.flatMap(m => m.role === "user" && Array.isArray(m.content)
    ? m.content.flatMap(p => p.type === "image" ? [p.data] : []) : []));
  const images: ImageContent[] = [];
  for (const id of ids) {
    const loaded = uploads.getUpload(id);
    if (!loaded) continue;
    try {
      const bytes = uploads.readUploadBytes(loaded);
      if (sha256(bytes) !== loaded.record.sha256) continue;
      const data = bytes.toString("base64");
      if (!seen.has(data)) images.push({ type: "image", data, mimeType: loaded.record.mimeType });
      seen.add(data);
    } catch (e) {
      if (!(e instanceof UploadError)) throw e;
    }
  }
  if (!images.length) return false;
  const content = typeof input.content === "string" ? [{ type: "text" as const, text: input.content }] : input.content;
  out[at] = { ...input, content: [{ type: "text", text: "下列图片来自本条消息明确引用的原文，仅作背景。" }, ...images, ...content] };
  return true;
}
