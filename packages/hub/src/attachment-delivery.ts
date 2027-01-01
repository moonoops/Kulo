import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import {
  AssistantEntry, GenerationTask, hook, InboxDoc, LiveDoc, ToolResultEntry,
  type ConversationId, type EntryId, type EntryRecord, type Harness, type Tx,
} from "@earendil-works/pi-durable";
import type { ChatAttachment, TicketRecord } from "@kulo/protocol";
import { assignmentDeliveries } from "./assignment-receipts.js";
import { chatAttachmentPolicy, requestsAttachmentPath, requestsChatAttachment } from "./attachment-request.js";
import { sha256 } from "./capability-helpers.js";
import { KuloUserEntry } from "./chat-submissions.js";
import { asRecord, compact } from "./core/validation.js";
import { isMemberTextPreview } from "./member-preview.js";
import { currentAmendment, isInternalAssignment } from "./execution-wait-guard.js";
import { CoordinatorEventEntry, KuloStateDoc, WorkerRelayEntry, bareUserEntryText, isOrchestratorConversation } from "./state.js";
import { ticketReviewScope, type TicketReviewScope } from "./ticket-review.js";
import { ContentPublicationEntry, UiCardError, type UiAssetPublicationInput } from "./ui-cards.js";
import { canUseUploadSource, conversationUploadScope } from "./upload-access.js";
import { resolvePublishedDisplayName, type KuloUploadStore } from "./uploads.js";

type Uploads = Pick<KuloUploadStore, "getUpload" | "readUploadBytes">;
type Ticket = Readonly<TicketRecord>;
export interface AttachmentReceipt {
  inputEntryId: number; sourceEntryId: number; digest: string; ticketId?: string; runEpoch?: number;
}
type Turn = {
  cid: number; inputEntryId: number; sourceEntryId: number; tickets: Ticket[];
  deferred: boolean; explicit: boolean; withheld: boolean; english: boolean; text: string;
};
const sourceOf = (t: Ticket) => t.memberExecution?.sourceEntryId ?? t.agentAssignment?.sourceEntryId;
const isRelay = (e: EntryRecord) => WorkerRelayEntry.is(e) ||
  (CoordinatorEventEntry.is(e) && e.data.sourceEntryKind === WorkerRelayEntry.kind);
const deny = (message: string): never => { throw new UiCardError("attachment_delivery_failed", message, 409); };
const publishDenied = "用户本次只要求本地保存或预览，不能发送附件。";

// Pi keeps the original submissions across an onYield continuation. ACP passes
// its authenticated input entry, which may be older than the last queued chat.
async function attachmentTurn(tx: Tx, cid: number, inputEntryId?: number): Promise<Turn | undefined> {
  if (!inputEntryId) {
    const live = (await tx.doc(LiveDoc, cid as ConversationId)).run;
    const last = live?.inputs.at(-1);
    if (!last) return;
    const input = await tx.submission(last);
    if (input?.conversationId !== cid) return;
    // A durable continuation has no entry of its own. Only the original
    // entry bound to this live run can carry its receipts across a retry.
    const bound = input.entry ?? (input.type === "continue" ? live?.first : undefined);
    if (!bound) return;
    inputEntryId = Number(bound);
  }
  const entry = await tx.entry(inputEntryId as EntryId);
  if (!entry || entry.conversationId !== cid || (!KuloUserEntry.is(entry) && !isRelay(entry))) return;
  const state = await tx.doc(KuloStateDoc);
  if (!isOrchestratorConversation(cid, state)) return;
  const topicId = state.conversationToTopic?.[String(cid)] ?? "root";
  const belongs = (t: Ticket) => t.originConversationId === cid && t.originTopicId === topicId && !t.schedule && !isInternalAssignment(t);
  let source = entry;
  let tickets: Ticket[];
  let deferred = false;
  if (WorkerRelayEntry.is(entry) || CoordinatorEventEntry.is(entry)) {
    const ticket = entry.data.ticketId && state.tickets[entry.data.ticketId];
    if (!ticket || !belongs(ticket) || entry.data.state !== "ready" || ticket.status !== "ready"
      || ticket.latestReport?.state !== "ready" || ticket.finalRelay?.runEpoch !== ticket.runEpoch
      || ticket.finalRelay.state !== "submitted") return;
    if (CoordinatorEventEntry.is(entry) && entry.data.requestId !== `kulo:relay:${ticket.id}:${ticket.runEpoch}`) return;
    const id = sourceOf(ticket);
    const original = id && await tx.entry(id as EntryId);
    if (!original || original.conversationId !== cid || !KuloUserEntry.is(original)) return;
    source = original;
    tickets = [ticket];
    for (const ref of ticket.finalRelay.combined ?? []) {
      const peer = state.tickets[ref.ticketId];
      if (peer && belongs(peer) && sourceOf(peer) === id && peer.finalRelay?.key === ref.key) tickets.push(peer);
    }
  } else {
    tickets = Object.values(state.tickets).filter(t => belongs(t) && sourceOf(t) === inputEntryId && !t.parentTicketId
      && t.status !== "closed" && t.status !== "stopped");
    // An acknowledgement can race a fast member's background report. The
    // report's own ready relay, or the inline result, owns the delivery check.
    deferred = tickets.some(t => t.finalRelay?.state !== "inline");
  }
  if (!KuloUserEntry.is(source)) return;
  const text = source.data.text;
  const policy = chatAttachmentPolicy(text);
  // A later instruction can narrow the original request, including after a
  // worker has already produced the file. Recheck at import and publication.
  const restricted = tickets.length ? tickets.some(t =>
    t.memberExecution?.previewOnly || chatAttachmentPolicy(currentAmendment(t) ?? "") === "withheld") : isMemberTextPreview(text);
  return {
    cid, inputEntryId, sourceEntryId: Number(source.id), tickets, deferred, text,
    explicit: policy === "requested", withheld: restricted || policy === "withheld",
    english: !/\p{Script=Han}/u.test(text),
  };
}

function expected(turn: Turn) {
  return turn.tickets.flatMap(t => t.latestReport?.attachments ?? []);
}

const retryMarker = "[KULO_MEDIA_RELAY]\nAttachment delivery check:";
const retryTools = new Set(["tool_search", "read", "kulo_inspect_asset", "kulo_publish_asset", "kulo_inspect", "kulo_status"]);
const retryMemo = "kulo.attachment-check";
async function memberPublications(tx: Tx, turn: Turn) {
  const sent: { asset: ChatAttachment; receipt: AttachmentReceipt; groupCid?: number }[] = [];
  const state = await tx.doc(KuloStateDoc);
  for (const owner of turn.tickets) {
    for (const { ticket, publication, groupCid } of await assignmentDeliveries(tx, state, owner)) {
      if (!publication) continue;
      for (const f of ticket.latestReport?.publicSubmission?.files ?? []) {
        const asset = ticket.latestReport?.attachments?.find(a => a.id === f.id);
        if (asset) sent.push({ asset, groupCid, receipt: { sourceEntryId: turn.sourceEntryId, inputEntryId: turn.inputEntryId,
          digest: f.digest, ticketId: owner.id, runEpoch: owner.runEpoch } });
      }
    }
  }
  return sent;
}

async function evidence(tx: Tx, turn: Turn, published?: Awaited<ReturnType<typeof memberPublications>>) {
  const sent = published ?? await memberPublications(tx, turn);
  const writes = new Set<string>(), written = new Set<string>(), inspected = new Set<string>();
  // A foreground reply can publish a fast member's result before its queued
  // relay runs. Only the receipt is shared, never tool or recovery authority.
  const origin = turn.tickets.length === 1 ? turn.sourceEntryId : turn.inputEntryId;
  let retried = false;
  let cursor: Parameters<Tx["scanEntries"]>[2];
  do {
    const page = await tx.scanEntries({
      conversationId: turn.cid as ConversationId, minEntryId: origin as EntryId,
    }, 64, cursor);
    for (const entry of page.items) {
      if (entry.id < turn.inputEntryId && !ContentPublicationEntry.is(entry)) continue;
      if (bareUserEntryText(entry).startsWith(retryMarker)) retried = true;
      const msg = entry.model?.[0];
      if (ToolResultEntry.is(entry) && msg?.role === "toolResult" && !msg.isError) {
        if (msg.toolName === "write" || msg.toolName === "edit") writes.add(msg.toolCallId);
        if (msg.toolName === "kulo_inspect_asset") {
          const detail = asRecord(msg.details);
          const id = asRecord(detail?.asset)?.id;
          if (typeof id === "string" && detail?.contentProvided) inspected.add(id);
        }
      }
      // The scan is newest first, so a successful result precedes its call.
      if (AssistantEntry.is(entry) && msg?.role === "assistant") {
        for (const p of msg.content) {
          if (p.type === "toolCall" && writes.has(p.id) && typeof p.arguments.path === "string") written.add(p.arguments.path);
        }
      }
      if (!ContentPublicationEntry.is(entry) || entry.conversationId !== turn.cid) continue;
      const receipt = entry.data.delivery;
      if (!receipt || receipt.sourceEntryId !== turn.sourceEntryId
        || entry.data.source?.conversationId !== turn.cid) continue;
      if (receipt.inputEntryId !== turn.inputEntryId && !(turn.tickets.length === 1 && receipt.ticketId &&
        (receipt.inputEntryId === turn.sourceEntryId || turn.inputEntryId === turn.sourceEntryId))) continue;
      if (receipt.ticketId && !turn.tickets.some(t => t.id === receipt.ticketId && t.runEpoch === receipt.runEpoch)) continue;
      for (const p of entry.data.parts) {
        if ("assetId" in p && p.asset && p.asset.id === p.assetId && p.asset.kind === p.type) sent.push({ asset: p.asset, receipt });
      }
    }
    cursor = page.next;
  } while (cursor);
  return { sent, retried, written, inspected };
}

function readableDigest(uploads: Uploads, scope: TicketReviewScope, cid: number, asset: ChatAttachment, published: boolean) {
  const loaded = uploads.getUpload(asset.id, r => {
    if (r.internalOnly || canUseUploadSource(scope, r) === false) deny("没有权限读取该附件。");
  });
  if (!loaded || loaded.record.size !== asset.size || loaded.record.name !== asset.name || loaded.record.kind !== asset.kind
    || asset.url !== `/api/uploads/${encodeURIComponent(asset.id)}` || !asset.size) return deny("附件记录已失效。");
  const conversation = `conversation:${cid}`;
  if (published && (!loaded.record.referenceScopes?.includes(conversation) || !conversationUploadScope(scope)(conversation))) {
    return deny("该附件无法在当前对话中打开。");
  }
  const bytes = uploads.readUploadBytes(loaded);
  const digest = sha256(bytes);
  if (bytes.length !== asset.size || (loaded.record.sha256 && digest !== loaded.record.sha256)) deny("附件内容已变化。");
  return digest;
}

function checkCorrectionPath(turn: Turn, written: Set<string>, path?: string) {
  if (!path || !(written.has(path) || requestsAttachmentPath(turn.text, path))) deny("只能补发本轮已生成或用户明确指定的文件。");
}

// Avoid even importing workspace bytes into storage for text-only previews
// and for unrelated paths proposed during the single recovery turn.
export async function assertAttachmentImport(tx: Tx, cid: number, path: string) {
  const turn = await attachmentTurn(tx, cid);
  if (!turn) return;
  if (turn.withheld) deny(publishDenied);
  if (!turn.explicit) return;
  const { retried, written } = await evidence(tx, turn);
  if (!retried) return;
  if (expected(turn).length) deny("请使用本轮任务提交的原件 ID 审阅和发送。");
  checkCorrectionPath(turn, written, path);
}

// Runs in the transaction that appends the visible chat part. The old tool
// call key still protects replay. A fresh call for the same result in this
// input gets the first receipt, even when a path import created a second ID.
export async function prepareAttachmentPublication(
  tx: Tx, uploads: Uploads, cid: number, asset: ChatAttachment, input?: UiAssetPublicationInput, inputEntryId?: number,
) {
  const turn = await attachmentTurn(tx, cid, inputEntryId);
  if (!turn) return;
  if (turn.withheld) deny(publishDenied);
  const published = await memberPublications(tx, turn);
  const previous = published.find(s => s.groupCid && s.asset.id === asset.id);
  if (previous && readableDigest(uploads, await ticketReviewScope(tx), previous.groupCid!, asset, true) === previous.receipt.digest)
    return { duplicate: previous.asset };
  if (!turn.explicit) return;
  const { sent, retried, written, inspected } = await evidence(tx, turn, published);
  const staged = expected(turn);
  const ticketId = input?.ticketId;
  // A named ticket and the file must have the same owner. Never credit the
  // first member of a batch merely because its sibling submitted this file.
  const owners = turn.tickets.filter(t => (!ticketId || t.id === ticketId) &&
    (staged.length ? t.latestReport?.attachments?.some(a => a.id === asset.id) : t.id === ticketId));
  if ((staged.length || (ticketId && turn.tickets.length)) && owners.length !== 1) {
    deny("这份附件与本轮任务提交的原件不匹配。请核对本次回报中的附件。");
  }
  const [ticket] = owners;
  if (retried) {
    if (staged.length && !inspected.has(asset.id)) deny("请先读取并核对本轮任务提交的原件。");
    if (!staged.length) checkCorrectionPath(turn, written, input?.path);
  }
  const scope = await ticketReviewScope(tx);
  const digest = readableDigest(uploads, scope, cid, asset, false);
  const targetName = resolvePublishedDisplayName(input?.name, asset);
  const prior = sent.find(p => p.receipt.digest === digest && p.receipt.ticketId === ticket?.id &&
    p.asset.name === targetName && p.asset.mimeType === asset.mimeType);
  if (prior && readableDigest(uploads, scope, cid, prior.asset, true) === digest) return { duplicate: prior.asset };
  return { receipt: compact({
    inputEntryId: turn.inputEntryId, sourceEntryId: turn.sourceEntryId, digest, ticketId: ticket?.id, runEpoch: ticket?.runEpoch,
  }) };
}

async function checkAnswer(tx: Tx, uploads: Uploads, cid: number, text: string, inputEntryId?: number) {
  const turn = await attachmentTurn(tx, cid, inputEntryId);
  if (!turn?.explicit || turn.withheld) return;
  const { sent, retried, written } = await evidence(tx, turn);
  const ids = expected(turn).map(a => a.id);
  const confirmed = new Set<string>();
  if (sent.length) {
    const scope = await ticketReviewScope(tx);
    for (const { asset, receipt, groupCid } of sent) {
      try {
        if (readableDigest(uploads, scope, groupCid ?? cid, asset, true) === receipt.digest) confirmed.add(asset.id);
      } catch (err) {
        console.warn("[KuloAttachment] Could not confirm delivery", cid, err instanceof Error ? err.name : "unreadable");
      }
    }
    if (ids.length ? ids.every(id => confirmed.has(id)) : sent.every(s => confirmed.has(s.asset.id))) return;
  }
  const claimsDelivery = /已(?:经)?.{0,12}(?:发送|发出|发给|发到|送达|交付|附上|发附件)|(?:请)?(?:查收|见附件)|附件.{0,10}(?:已|可下载|可打开)|\b(?:sent|attached|delivered|published|see (?:the )?attachment)\b/iu.test(text);
  // A report can contain more than the user chose to receive. Count only
  // readable receipts. A partial set never authorizes sending the remainder.
  if (confirmed.size) {
    const qualifies = /(?:未|没|无法|不能|尚待|待)(?:能|确认|全部|完成|成功|已|被|再|直接)*(?:发|传|附|交付|送达)|\b(?:not|never|couldn['’]t|unable to) (?:yet |been |be )*(?:sen[dt]|deliver(?:ed)?|attach(?:ed)?|publish(?:ed)?)\b/iu.test(text);
    if (!claimsDelivery || qualifies) return;
    return { replacement: turn.english
      ? `I can confirm ${confirmed.size} ${confirmed.size === 1 ? "attachment" : "attachments"} in this chat. Delivery of the rest is unconfirmed.`
      : `当前对话中可确认收到 ${confirmed.size} 份附件，其余附件的送达情况尚未确认。` };
  }
  if (turn.deferred) {
    if (!claimsDelivery) return;
    return { replacement: turn.english ? "The task was assigned. The attachment has not been delivered yet." : "任务已委派，附件尚未送达。" };
  }
  // An explicit quote can be a question about the previous file. Leave that
  // distinction to the model. The old receipt never counts as a new delivery.
  if (!claimsDelivery && !sent.length && !written.size && !turn.tickets.length && !retried) {
    const input = await tx.entry(turn.inputEntryId as EntryId);
    const ref = input && KuloUserEntry.is(input) && input.data.replyTo;
    if (ref && ref.role === "assistant" && ref.messageId > 0 && ref.messageId < turn.inputEntryId) {
      const quoted = await tx.entry(ref.messageId as EntryId);
      if (quoted?.conversationId === cid && ContentPublicationEntry.is(quoted) && quoted.data.delivery &&
          quoted.data.parts.some(p => "assetId" in p && p.assetId)) return;
    }
  }
  const missing = turn.english ? "I couldn't confirm a readable attachment in this chat." : "附件未送达或无法在此对话中打开。";
  // A worker relay without an actual file cannot start a delivery recovery.
  // Leave the model's explanation intact. An internal handoff is not a file
  // the user can obtain by asking for a resend.
  if (turn.inputEntryId !== turn.sourceEntryId && !ids.length && !written.size && !sent.length) {
    return claimsDelivery ? { replacement: missing } : undefined;
  }
  const blocked = /(?:无法|未能|失败|未送达|未交付|还没|缺少|缺失|未找到|没找到|不一致|有误|无权|请确认|请提供|[?？]\s*$|\b(?:unable|cannot|failed|missing|not yet|not delivered|not sent|couldn't|can't)\b)/iu.test(text);
  const lookupFailed = ids.length && /(?:查询|查找|检索|回传|读取).{0,8}(?:失败|超时)|(?:未|没)找到|\b(?:lookup|query|inspection|retrieval) (?:failed|timed out)\b/iu.test(text);
  // Having a result available doesn't obligate the foreground to send it.
  // A response that makes no delivery claim is not a failed publication.
  // Keep the actual explanation, irrespective of how it phrases a decision
  // to hold the result. Still recover empty replies and failed lookups.
  const stagedReply = ids.length > 0 && !sent.length && !retried && text.trim().length > 0;
  if (!claimsDelivery && !lookupFailed && (blocked || stagedReply)) return;
  const replacement = missing + (turn.english
    ? " An existing file can be resent without redoing the work." : "已有的文件可以直接补发，无需重做。");
  if (retried || inputEntryId || sent.length || (await tx.doc(InboxDoc, cid as ConversationId)).items.length) return { replacement };
  const guidance = ids.length
    ? "Review this task's staged originals with kulo_inspect_asset, then use kulo_publish_asset(asset_id) only for verified requested results. Current IDs: " + JSON.stringify(ids)
    : "Use kulo_publish_asset for the verified requested output only, if available and authorized.";
  return { replacement, retry: retryMarker + " No readable attachment in this conversation. " + guidance +
    " Do not redo the work, dispatch, apply changes, or send private or unverified files. If blocked, explain what is missing and that the file was not delivered." };
}

export function attachmentDeliveryGuard(getHarness: () => Harness, uploads: Uploads) {
  return hook(GenerationTask, {
    beforeRequest: async ({ messages }, api, context) => {
      const latest = messages.findLast(m => m.role === "user");
      if (typeof latest?.content === "string" && latest.content.startsWith(retryMarker)) {
        const live = (await api.snapshot(LiveDoc, api.conversationId, context))?.run;
        if (live?.first) {
          const page = await api.entries({ minEntryId: live.first }, 64, undefined, context);
          if (page.items.some(e => bareUserEntryText(e).startsWith(retryMarker))) await api.memo(retryMemo, true, context);
        }
      }
      return undefined;
    },
    afterResponse: async (answer, api, context) => {
      if (!answer.content.some(p => p.type === "toolCall" && !retryTools.has(p.name)) || !await api.memo(retryMemo, context)) return;
      // A receipt check cannot authorize a new task, mutation or approval.
      answer.content = [];
      answer.stopReason = "stop";
      delete answer.responseId;
    },
    onYield: async (answer, api, context) => {
      const live = (await api.snapshot(LiveDoc, api.conversationId, context))?.run;
      if (!live?.first || !live.inputs.length) return;
      if (live.inputs.length === 1) {
        const e = await api.entry(live.first, context);
        if (!e || !(isRelay(e) || (KuloUserEntry.is(e) && requestsChatAttachment(e.data.text)))) return;
      }
      const text = answer.content.flatMap(p => p.type === "text" ? [p.text] : []).join("\n");
      const check = await getHarness().commit(tx => checkAnswer(tx, uploads, Number(api.conversationId), text), context);
      if (!check) return;
      answer.content = [{ type: "text", text: check.retry ? "" : check.replacement }];
      delete answer.responseId;
      delete answer.diagnostics;
      if (check.retry) return { kind: "continue" as const, continue: check.retry };
    },
  });
}

export async function checkedNativeAnswer(
  d: { harness: Harness; uploads?: Uploads }, turn: { conversationId: number; inputEntryIds: number[] }, text: string,
) {
  const id = turn.inputEntryIds.at(-1);
  const uploads = d.uploads;
  if (!id || !uploads) return text;
  const checked = await d.harness.commit(tx => checkAnswer(tx, uploads, turn.conversationId, text, id), BG);
  return checked?.replacement ?? text;
}
