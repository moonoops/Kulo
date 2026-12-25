import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import {
  AssistantEntry, type ConversationId, type Cursor, type EntryId, type EntryRecord,
  type Harness, type JsonObject, type SubmissionId, type Tx, type TypedEntry,
} from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { isNonToolCallAssistantEntry } from "./assistant-proactive-guard.js";
import { canonicalFingerprint } from "./capability-helpers.js";
import { KuloHttpError } from "./core/errors.js";
import { asRecord, compact, isRecord, readNonEmptyString } from "./core/validation.js";
import { CoordinatorEventEntry, isActiveRootConversation, type KuloDurableState } from "./state.js";
import { ContentPublicationEntry, KuloUserEntry, type ContentPublicationData } from "./ui-cards.js";

export const proactiveDeliveryKey = (wakeId: string, target: string, generation = 1) => `${wakeId}:${target}:${generation}`;
export const publicationRef = (conversationId: number, entryId: number) => `pub:${conversationId}:${entryId}`;
export const wakeConsumptionRef = (conversationId: number, entryId: number) => `wake:${conversationId}:${entryId}`;

export function resolveDeliveryObligationId(input: {
  obligationId?: string; target: string; wakeId: string; sourceEventIds?: readonly string[];
}): string {
  const explicit = input.obligationId?.trim();
  if (explicit) return explicit;
  const evs = input.sourceEventIds?.filter((id): id is string => typeof id === "string" && id.length > 0);
  if (evs?.length) return `obl:ev:${input.target}:${[...new Set(evs)].sort().join(",")}`;
  return `obl:wake:${input.target}:${input.wakeId}`;
}

export function assertAttachNextSessionMapping(
  stateDoc: Readonly<KuloDurableState> | undefined, topicId: string, conversationId: number,
): void {
  if (!stateDoc?.topics || !Object.keys(stateDoc.topics).length) return;
  const tp = stateDoc.topics[topicId];
  const mappedTid = stateDoc.conversationToTopic?.[String(conversationId)];
  if (!tp || tp.deletedAt !== undefined || tp.archived || tp.archivedFromRoot
      || Number(tp.conversationId) !== Number(conversationId)
      || (mappedTid !== undefined && mappedTid !== topicId)) {
    throw new KuloHttpError(403, "workspace_scope_denied", "attach_next 目标 topicId 与 conversationId 会话映射不匹配或会话不可用。");
  }
}

export function resolveValidAttachNextTopic(
  state: Readonly<KuloDurableState> | undefined, conversationId: number,
): { hasTopics: boolean; expectedTid?: string; valid: boolean } {
  const hasTopics = Boolean(state?.topics && Object.keys(state.topics).length > 0);
  if (!hasTopics) return { hasTopics: false, valid: true };
  const expectedTid = state!.conversationToTopic?.[String(conversationId)]
    ?? (isActiveRootConversation(conversationId, state) ? "root" : undefined);
  const tp = expectedTid ? state!.topics?.[expectedTid] : undefined;
  const valid = Boolean(
    expectedTid && tp && tp.deletedAt === undefined && !tp.archived && !tp.archivedFromRoot
    && Number(tp.conversationId) === Number(conversationId),
  );
  return { hasTopics: true, expectedTid, valid };
}

function assistantSlice(asst: P.TopicAssistant | undefined) {
  if (!asst) return null;
  return asst.mainBrain
    ? { kind: "mainBrain", provider: asst.mainBrain.provider, clientId: asst.mainBrain.clientId ?? null, modelId: asst.mainBrain.modelId ?? null }
    : { kind: "api", provider: asst.defaultProvider ?? null, modelId: asst.defaultModel || null };
}

export function computeAttachNextReceiverAuthEpoch(
  state: Readonly<KuloDurableState> | undefined,
  topicId: string,
  conversationId: number,
  fallbackModel?: P.TopicAssistant,
): string {
  const tp = state?.topics?.[topicId];
  const directMember = tp?.collaboration?.kind === "direct" && tp.collaboration.members.length === 1
    ? tp.collaboration.members[0]
    : undefined;
  const recipientId = topicId === "root" ? "kulo" : directMember ?? null;
  const ag = recipientId ? state?.workspaceAgents?.[recipientId] : undefined;
  const cleanedFallback = fallbackModel && (fallbackModel.mainBrain || fallbackModel.defaultModel?.trim())
    ? fallbackModel
    : undefined;
  const effAsst = tp?.assistant ?? ag?.assistant ?? (topicId === "root" ? cleanedFallback : undefined);
  return `an1:${canonicalFingerprint({
    topicId,
    conversationId: Number(conversationId),
    assistantRevision: tp?.assistantRevision ?? 0,
    effectiveAssistant: assistantSlice(effAsst),
    agent: ag ? {
      id: recipientId,
      enabled: ag.enabled !== false,
      revision: ag.revision ?? 0,
      bindingRevision: ag.bindingRevision ?? 0,
      assistant: assistantSlice(ag.assistant),
    } : null,
  })}`;
}

export function verifyAttributedPublicationPayload(opts: {
  data: Readonly<ContentPublicationData>; conversationId: number; entryId: number; wakeEntryId?: number; baselineEntryId?: number;
  expKey?: string; expObl?: string; expWake?: string; expReq?: string; commitmentId?: string;
  linkedCommitmentIds?: readonly string[]; verifiedWakeToolCall?: boolean; floorAt: number;
}): boolean {
  const meta = asRecord(opts.data);
  const src = asRecord(meta?.source);
  const pRef = meta?.proactiveRef ?? src?.proactiveRef;
  const pRefRec = isRecord(pRef) ? pRef : undefined;
  const pRefStr = typeof pRef === "string" && pRef.trim() ? pRef.trim() : undefined;
  if (opts.data.source?.conversationId !== undefined && Number(opts.data.source.conversationId) !== opts.conversationId) return false;

  const strField = (a: unknown, b?: unknown, c?: unknown): string | undefined =>
    typeof a === "string" && a.trim() ? a.trim()
      : typeof b === "string" && b.trim() ? b.trim()
        : typeof c === "string" && c.trim() ? c.trim() : undefined;

  const pubKey = strField(meta?.deliveryKey, src?.deliveryKey, pRefRec?.deliveryKey);
  const pubObl = strField(meta?.obligationId, src?.obligationId, pRefRec?.obligationId);
  const pubWake = strField(meta?.wakeId, src?.wakeId, pRefRec?.wakeId);
  const pubWakeReq = strField(meta?.wakeRequestId, src?.wakeRequestId, pRefRec?.wakeRequestId);
  const pubReq = strField(meta?.requestId, src?.requestId, pRefRec?.requestId);
  const pubCommit = strField(meta?.commitmentId, src?.commitmentId, pRefRec?.commitmentId);

  const allowedCommits = new Set<string>([
    ...(opts.commitmentId ? [opts.commitmentId] : []),
    ...(opts.linkedCommitmentIds ?? []),
  ]);

  if (pubKey && (!opts.expKey || pubKey !== opts.expKey)) return false;
  if (pubObl && (!opts.expObl || pubObl !== opts.expObl)) return false;
  if (pubWake && (!opts.expWake || pubWake !== opts.expWake)) return false;
  if (pubWakeReq && (!opts.expReq || pubWakeReq !== opts.expReq)) return false;
  if (pubReq && (!opts.expReq || pubReq !== opts.expReq)) return false;
  if (pubCommit && (!allowedCommits.size || !allowedCommits.has(pubCommit))) return false;
  if (pRefStr) {
    const matchesPRef = Boolean(
      (opts.expKey && pRefStr === opts.expKey)
      || (opts.expObl && pRefStr === opts.expObl)
      || (opts.expWake && pRefStr === opts.expWake)
      || (opts.expReq && pRefStr === opts.expReq)
      || [...allowedCommits].some((cid) => pRefStr === cid || pRefStr === `commit:${cid}`),
    );
    if (!matchesPRef) return false;
  }

  const explicitMatch = Boolean(
    (pubKey && opts.expKey && pubKey === opts.expKey)
    || (pubObl && opts.expObl && pubObl === opts.expObl)
    || (pubWake && opts.expWake && pubWake === opts.expWake)
    || (pubWakeReq && opts.expReq && pubWakeReq === opts.expReq)
    || (pubReq && opts.expReq && pubReq === opts.expReq)
    || (pubCommit && allowedCommits.has(pubCommit))
    || Boolean(pRefStr)
    || opts.verifiedWakeToolCall === true,
  );
  if (!explicitMatch) return false;

  if (opts.wakeEntryId !== undefined && opts.entryId <= opts.wakeEntryId) return false;
  if (opts.baselineEntryId !== undefined && opts.entryId <= opts.baselineEntryId) return false;
  const pubAt = typeof opts.data.createdAt === "number" && Number.isFinite(opts.data.createdAt) ? opts.data.createdAt : undefined;
  if (opts.floorAt > 0 && (pubAt !== undefined ? pubAt < opts.floorAt : (opts.baselineEntryId === undefined && opts.wakeEntryId === undefined))) {
    return false;
  }
  return true;
}

export function formatShortUtcHm(ts?: number): string {
  if (typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0) return "已记录";
  const d = new Date(ts);
  return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
}

export function summarizeContentPublicationData(
  data: Readonly<ContentPublicationData> | undefined,
  opts: { conversationId?: number; entryId?: number; redact?: (t: string) => string; maxChars?: number } = {},
): string | undefined {
  if (!data || !isRecord(data)) return undefined;
  const redact = opts.redact ?? ((t: string) => t), parts = Array.isArray(data.parts) ? data.parts : [];
  const md = parts.filter((p): p is Extract<P.MessagePart, { type: "markdown" }> => isRecord(p) && p.type === "markdown" && typeof p.text === "string")
    .map((p) => p.text.trim()).filter(Boolean).join("\n");
  const fallback = typeof data.fallbackText === "string" ? data.fallbackText.trim() : "";
  const mediaNotes: string[] = [];
  for (const p of parts) {
    if (!isRecord(p)) continue;
    if (p.type === "file" || p.type === "image" || p.type === "video" || p.type === "audio") {
      const asset = isRecord(p.asset) ? p.asset : undefined, name = readNonEmptyString(asset?.name, 120) ?? p.type;
      const aid = readNonEmptyString(p.assetId, 120), caption = readNonEmptyString(p.caption, 160);
      if (p.type === "audio" && !md && !fallback && !caption && typeof p.partId === "string" && p.partId.startsWith("speech:")) continue;
      mediaNotes.push(`附件 ${name}${aid ? ` (id=${aid})` : ""}${caption ? `：${caption}` : ""}`);
    } else if (p.type === "ui") {
      const cid = readNonEmptyString(p.cardId, 120), fb = readNonEmptyString(p.fallbackText, 240);
      if (!md && !fallback && fb) mediaNotes.push(`交互卡片${cid ? ` (${cid})` : ""}：${fb}`);
    }
  }
  const coreText = md || fallback;
  if (!coreText && !mediaNotes.length) return undefined;
  const maxChars = opts.maxChars ?? 1_600;
  const safeCore = coreText ? P.redactSensitiveText(redact(coreText)).trim() : "";
  const clippedCore = safeCore.length <= maxChars ? safeCore : `${safeCore.slice(0, maxChars)}…`;
  const safeMedia = mediaNotes.length ? P.redactSensitiveText(redact(mediaNotes.join("；"))).trim() : "";
  const body = [clippedCore, safeMedia ? `[${safeMedia}]` : ""].filter(Boolean).join(" ");
  if (!body) return undefined;
  const ref = opts.conversationId !== undefined && opts.entryId !== undefined
    ? ` | ref=pub:${opts.conversationId}:${opts.entryId}`
    : opts.entryId !== undefined ? ` | ref=entry:${opts.entryId}` : "";
  return `[已交付 ${formatShortUtcHm(data.createdAt)}${ref}] ${body}`;
}

export function findSafeTurnUserInsertionIndex(messages: readonly { role: string; content?: unknown }[]): number | null {
  const lastUserIdx = messages.findLastIndex((m) => m.role === "user");
  if (lastUserIdx < 0) return null;
  let insertAt = lastUserIdx;
  while (insertAt > 0 && messages[insertAt - 1]?.role === "user") insertAt--;
  if (messages[insertAt]?.role === "toolResult") return null;
  const prev = insertAt > 0 ? messages[insertAt - 1] : undefined;
  if (prev?.role === "assistant" && Array.isArray(prev.content) && prev.content.some((b) => isRecord(b) && b.type === "toolCall")) return null;
  return insertAt;
}

export interface WakeTurnInspection {
  kind: "silent_decided" | "published" | "failed" | "uncertain" | "in_flight";
  reason: string;
  publicationRef?: string;
  wakeEntryId?: number;
}

export interface WakeTurnInspectableRecord {
  conversationId: number;
  submissionId?: number;
  wakeEntryId?: number;
  baselineEntryId?: number;
  generation?: number;
  key?: string;
  requestId: string;
  contextOnly?: boolean;
  wakeId?: string;
}

export function collectAssistantToolCallIds(entry: EntryRecord): string[] {
  if (!AssistantEntry.is(entry)) return [];
  const out: string[] = [];
  for (const m of entry.model ?? []) {
    if (m.role === "assistant" && Array.isArray(m.content)) {
      for (const part of m.content) {
        if (part.type === "toolCall" && typeof part.id === "string" && part.id) out.push(part.id);
      }
    }
  }
  return out;
}

export function classifyWakeAssistantEntry(
  entry: EntryRecord, conversationId: number, wakeEntryId?: number, attributedPubRef?: string,
): WakeTurnInspection {
  const msg = entry.model?.[0] as { stopReason?: string; content?: Array<{ type?: string; text?: string }> } | undefined;
  if (msg?.stopReason === "error" || msg?.stopReason === "aborted") {
    return { kind: "failed", reason: `stop_${msg.stopReason}`, wakeEntryId };
  }
  const text = (msg?.content ?? [])
    .filter((b) => b?.type === "text" && typeof b.text === "string")
    .map((b) => b.text!.trim())
    .filter(Boolean)
    .join("\n")
    .trim();
  if (!text) {
    return attributedPubRef
      ? { kind: "published", reason: "content_published", publicationRef: attributedPubRef, wakeEntryId }
      : { kind: "failed", reason: "empty_output", wakeEntryId };
  }
  if (P.isSilentCoordinatorReplyText(text)) return { kind: "silent_decided", reason: "coordinator_ok", wakeEntryId };
  return { kind: "published", reason: "assistant_replied", publicationRef: publicationRef(conversationId, Number(entry.id)), wakeEntryId };
}

export function isPublicationAttributedToWake(
  entry: EntryRecord,
  rec: { conversationId: number; requestId: string; wakeId?: string; key?: string; generation?: number },
  turnToolCallIds: ReadonlySet<string>,
  opts?: { allowSharedWakeId?: boolean },
): entry is TypedEntry<ContentPublicationData & JsonObject> {
  if (!ContentPublicationEntry.is(entry)) return false;
  const meta = asRecord(entry.data);
  const pubKey = typeof meta?.deliveryKey === "string" && meta.deliveryKey.trim() ? meta.deliveryKey.trim() : undefined;
  const pubWakeReq = typeof meta?.wakeRequestId === "string" && meta.wakeRequestId.trim() ? meta.wakeRequestId.trim() : undefined;
  const pubReq = typeof meta?.requestId === "string" && meta.requestId.trim() ? meta.requestId.trim() : undefined;
  if (pubKey && rec.key && pubKey !== rec.key) return false;
  if (pubWakeReq && pubWakeReq !== rec.requestId) return false;
  if (pubReq && pubReq !== rec.requestId) return false;
  if (pubKey && rec.key && pubKey === rec.key) return true;
  if (pubWakeReq === rec.requestId || pubReq === rec.requestId) return true;
  const allowWakeFallback = opts?.allowSharedWakeId ?? ((rec.generation ?? 1) <= 1);
  if (allowWakeFallback && rec.wakeId && meta?.wakeId === rec.wakeId) return true;
  const src = entry.data.source;
  return Boolean(src && src.conversationId === rec.conversationId && src.callId && turnToolCallIds.has(src.callId));
}

export async function verifyWakeTurnToolCallAttributionInTx(
  tx: Pick<Tx, "entry"> & Partial<Pick<Tx, "scanEntries">>,
  opts: {
    conversationId: number;
    publicationEntryId: number;
    wakeEntryId?: number;
    baselineEntryId?: number;
    expectedRequestId?: string;
    callId?: string;
  },
): Promise<boolean> {
  if (!opts.callId || opts.wakeEntryId === undefined || opts.publicationEntryId <= opts.wakeEntryId) return false;
  if (opts.baselineEntryId !== undefined && opts.publicationEntryId <= opts.baselineEntryId) return false;
  const minId = Math.max(opts.wakeEntryId + 1, opts.baselineEntryId !== undefined ? opts.baselineEntryId + 1 : 0);
  const maxId = opts.publicationEntryId - 1;
  if (minId > maxId) return false;
  let crossedUnboundBoundary = false;
  const inspectEntry = (e: EntryRecord | undefined): boolean => {
    if (!e || Number(e.conversationId) !== opts.conversationId) return false;
    if (KuloUserEntry.is(e) || e.kind === "pi.user" || CoordinatorEventEntry.is(e) || e.kind === "kulo.worker_relay") {
      crossedUnboundBoundary = true;
      return false;
    }
    if (!AssistantEntry.is(e)) return false;
    const d = asRecord(e.data);
    const entryWakeReq = typeof d?.wakeRequestId === "string" ? d.wakeRequestId : undefined;
    const relIds = Array.isArray(d?.relayRequestIds) ? d.relayRequestIds : undefined;
    const explicitReqMatch = Boolean(
      opts.expectedRequestId && (entryWakeReq === opts.expectedRequestId || relIds?.includes(opts.expectedRequestId)),
    );
    if (entryWakeReq && opts.expectedRequestId && !explicitReqMatch) return false;
    if (!explicitReqMatch && crossedUnboundBoundary) return false;
    return collectAssistantToolCallIds(e).includes(opts.callId!);
  };
  if (typeof tx.scanEntries === "function") {
    let cursor: Cursor | undefined;
    for (let pageIdx = 0; pageIdx < 64; pageIdx++) {
      const page = await tx.scanEntries(
        { conversationId: opts.conversationId as ConversationId, minEntryId: minId as EntryId, maxEntryId: maxId as EntryId, order: "ascending" },
        256,
        cursor,
      );
      for (const e of page.items) {
        if (inspectEntry(e)) return true;
      }
      if (!page.next || !page.items.length || page.next === cursor) break;
      cursor = page.next;
    }
    return false;
  }
  for (let eid = minId; eid <= maxId; eid++) {
    if (inspectEntry(await tx.entry(eid as EntryId))) return true;
  }
  return false;
}

export async function inspectWakeTurnOutcome(
  harness: Harness,
  rec: WakeTurnInspectableRecord,
  opts: { timedOut?: boolean; allowInFlight?: boolean; isContextOnlyInFlight?: () => boolean } = {},
  ctx: Context = BG,
): Promise<WakeTurnInspection> {
  let readFailed = false;
  const tryRead = async <T>(fn: () => Promise<T>): Promise<T | undefined> => {
    try { return await fn(); } catch { readFailed = true; return undefined; }
  };
  const conv = await tryRead(() => harness.conversation(rec.conversationId as ConversationId, ctx));
  let wakeEntryId = rec.wakeEntryId, subStatus: string | undefined, subType: string | undefined, subAnswerId: number | undefined, subReason: string | undefined;
  let hasPositiveGenWake = Boolean(rec.wakeEntryId !== undefined && (rec.baselineEntryId === undefined || rec.wakeEntryId > rec.baselineEntryId || (rec.generation ?? 1) <= 1));
  let acpAnswerEntryId: number | undefined;
  let st = rec.submissionId !== undefined
    ? await tryRead(async () => (await harness.submission(rec.submissionId as SubmissionId, ctx))?.status(ctx))
    : undefined;
  const fromOwnSubmissionId = Boolean(st);
  if (rec.requestId) {
    const looked = await tryRead(() => harness.commit(async (tx) => {
      const cid = rec.conversationId as ConversationId;
      const wakeSub = !st ? await tx.submissionByRequest(cid, rec.requestId) : undefined;
      const acpSub = await tx.submissionByRequest(cid, `acp:${rec.conversationId}:${rec.requestId}`);
      return { wakeSub, acpEntry: acpSub?.entry != null ? Number(acpSub.entry) : undefined };
    }, ctx));
    if (!st && looked?.wakeSub) {
      const candEid = looked.wakeSub.entry != null ? Number(looked.wakeSub.entry) : undefined;
      if (rec.baselineEntryId === undefined || candEid === undefined || candEid > rec.baselineEntryId || (rec.generation ?? 1) <= 1) {
        st = looked.wakeSub;
      }
    }
    acpAnswerEntryId = looked?.acpEntry;
  }
  if (st) {
    subType = st.type; subStatus = st.status;
    if (st.entry != null) {
      wakeEntryId = Number(st.entry);
      if (fromOwnSubmissionId || rec.baselineEntryId === undefined || wakeEntryId > rec.baselineEntryId || (rec.generation ?? 1) <= 1) {
        hasPositiveGenWake = true;
      }
    }
    if ("answer" in st && st.answer != null) subAnswerId = Number(st.answer);
    if ("reason" in st && typeof st.reason === "string") subReason = st.reason;
  }
  if (rec.baselineEntryId !== undefined) {
    if (wakeEntryId !== undefined && (wakeEntryId < rec.baselineEntryId || (wakeEntryId === rec.baselineEntryId && !hasPositiveGenWake))) {
      wakeEntryId = undefined;
    }
    if (subAnswerId !== undefined && subAnswerId <= rec.baselineEntryId) subAnswerId = undefined;
    if (acpAnswerEntryId !== undefined && acpAnswerEntryId <= rec.baselineEntryId) acpAnswerEntryId = undefined;
  }
  let wakeLookupExhausted = true;
  if (wakeEntryId === undefined && conv) {
    let tCur: Cursor | undefined;
    wakeLookupExhausted = false;
    for (let i = 0; i < 8; i++) {
      const tail = await tryRead(() => conv.entries({ order: "descending" }, 128, tCur, ctx));
      if (!tail) break;
      const match = tail.items.find((e) => {
        if (!CoordinatorEventEntry.is(e)) return false;
        const eid = Number(e.id);
        const eReq = asRecord(e.data)?.requestId;
        const exactReq = Boolean(typeof eReq === "string" && eReq && rec.requestId && eReq === rec.requestId);
        if (rec.baselineEntryId !== undefined && (exactReq ? eid < rec.baselineEntryId : eid <= rec.baselineEntryId)) return false;
        if ((rec.generation ?? 1) > 1 && rec.baselineEntryId === undefined && !exactReq) return false;
        if (typeof eReq === "string" && eReq && rec.requestId) return eReq === rec.requestId;
        return Boolean(rec.wakeId && e.data.wakeId === rec.wakeId);
      });
      if (match) {
        wakeEntryId = Number(match.id);
        const mReq = asRecord(match.data)?.requestId;
        if ((typeof mReq === "string" && mReq && mReq === rec.requestId) || rec.baselineEntryId === undefined || wakeEntryId > rec.baselineEntryId) {
          hasPositiveGenWake = true;
        }
        wakeLookupExhausted = true;
        break;
      }
      if (!tail.next) { wakeLookupExhausted = true; break; }
      tCur = tail.next;
    }
  }
  if (!rec.contextOnly && opts.allowInFlight && (subStatus === "queued" || subStatus === "placed")) return compact({ kind: "in_flight" as const, reason: subStatus, wakeEntryId });
  if (rec.contextOnly && opts.allowInFlight && opts.isContextOnlyInFlight?.()) return compact({ kind: "in_flight" as const, reason: "running", wakeEntryId });

  const minFloorId = Math.max(
    wakeEntryId !== undefined ? wakeEntryId + 1 : 0,
    rec.baselineEntryId !== undefined ? rec.baselineEntryId + 1 : 0,
  ) || undefined;

  const allowSharedWakeId = Boolean(
    (rec.generation ?? 1) <= 1 || (wakeEntryId !== undefined && (rec.baselineEntryId === undefined || wakeEntryId > rec.baselineEntryId || hasPositiveGenWake)),
  );

  const findAttributedPubBetween = async (minId: number | undefined, maxId: number): Promise<{ pubRef?: string; exhausted: boolean }> => {
    if (!conv) return { exhausted: false };
    const effMin = Math.max(minId ?? 0, minFloorId ?? 0) || undefined;
    if (effMin !== undefined && effMin > maxId) return { exhausted: true };
    try {
      const near = await conv.entries(
        effMin !== undefined ? { minEntryId: effMin as EntryId, maxEntryId: maxId as EntryId, order: "descending" } : { maxEntryId: maxId as EntryId, order: "descending" },
        256, undefined, ctx,
      );
      const nearAsc = [...near.items].reverse();
      const nearToolIds = new Set<string>();
      for (const entry of nearAsc) {
        if (rec.baselineEntryId !== undefined && Number(entry.id) <= rec.baselineEntryId) continue;
        if (Number(entry.id) === maxId) break;
        const entryWakeReq = asRecord(entry.data)?.wakeRequestId;
        if (AssistantEntry.is(entry) && (typeof entryWakeReq !== "string" || entryWakeReq === rec.requestId)) {
          for (const tcId of collectAssistantToolCallIds(entry)) nearToolIds.add(tcId);
        }
        if (isPublicationAttributedToWake(entry, rec, nearToolIds, { allowSharedWakeId })
            && summarizeContentPublicationData(entry.data, { conversationId: rec.conversationId, entryId: Number(entry.id) })) {
          return { pubRef: publicationRef(rec.conversationId, Number(entry.id)), exhausted: true };
        }
      }
      if (!near.next && effMin !== undefined) return { exhausted: true };
    } catch {
      return { exhausted: false };
    }
    if (effMin === undefined) return { exhausted: false };
    const toolCallIds = new Set<string>();
    let pCur: Cursor | undefined;
    for (let pageIdx = 0; pageIdx < 64; pageIdx++) {
      let span: Awaited<ReturnType<typeof conv.entries>>;
      try {
        span = await conv.entries({ minEntryId: effMin as EntryId, maxEntryId: maxId as EntryId, order: "ascending" }, 256, pCur, ctx);
      } catch {
        return { exhausted: false };
      }
      if (!span.items.length) return { exhausted: true };
      for (const entry of span.items) {
        if (rec.baselineEntryId !== undefined && Number(entry.id) <= rec.baselineEntryId) continue;
        if (Number(entry.id) === maxId) return { exhausted: true };
        for (const tcId of collectAssistantToolCallIds(entry)) toolCallIds.add(tcId);
        if (isPublicationAttributedToWake(entry, rec, toolCallIds, { allowSharedWakeId })
            && summarizeContentPublicationData(entry.data, { conversationId: rec.conversationId, entryId: Number(entry.id) })) {
          return { pubRef: publicationRef(rec.conversationId, Number(entry.id)), exhausted: true };
        }
      }
      if (!span.next) return { exhausted: true };
      if (span.next === pCur) return { exhausted: false };
      pCur = span.next;
    }
    return { exhausted: false };
  };

  if (conv && acpAnswerEntryId !== undefined) {
    const direct = await tryRead(() => conv.entries({ minEntryId: acpAnswerEntryId as EntryId, maxEntryId: acpAnswerEntryId as EntryId }, 1, undefined, ctx));
    const acpEntry = direct?.items[0];
    if (acpEntry && AssistantEntry.is(acpEntry)) {
      const quick = classifyWakeAssistantEntry(acpEntry, rec.conversationId, wakeEntryId);
      if (quick.reason !== "empty_output") return quick;
      const pubScan = await findAttributedPubBetween(minFloorId, acpAnswerEntryId);
      if (pubScan.pubRef) return classifyWakeAssistantEntry(acpEntry, rec.conversationId, wakeEntryId, pubScan.pubRef);
      return !pubScan.exhausted || !wakeLookupExhausted
        ? compact({ kind: "in_flight" as const, reason: "scan_unexhausted", wakeEntryId })
        : quick;
    }
  }

  if (!rec.contextOnly && subType === "input" && conv) {
    if (subStatus === "done" && subAnswerId !== undefined) {
      const direct = await tryRead(() => conv.entries({ minEntryId: subAnswerId as EntryId, maxEntryId: subAnswerId as EntryId }, 1, undefined, ctx));
      const answerEntry = direct?.items[0];
      if (answerEntry && AssistantEntry.is(answerEntry)) {
        const quick = classifyWakeAssistantEntry(answerEntry, rec.conversationId, wakeEntryId);
        if (quick.reason !== "empty_output") return quick;
        const pubScan = await findAttributedPubBetween(minFloorId, subAnswerId);
        if (pubScan.pubRef) return classifyWakeAssistantEntry(answerEntry, rec.conversationId, wakeEntryId, pubScan.pubRef);
        return !pubScan.exhausted || !wakeLookupExhausted
          ? compact({ kind: "in_flight" as const, reason: "scan_unexhausted", wakeEntryId })
          : quick;
      }
    }
    if (subStatus === "unanswered") return compact({ kind: "failed" as const, reason: subReason || "unanswered", wakeEntryId });
  }

  let scanExhausted = false;
  if (conv && (rec.contextOnly || wakeEntryId !== undefined)) {
    const startId = minFloorId !== undefined ? (minFloorId as EntryId) : undefined;
    const boundToolCallIds = new Set<string>();
    let boundPubRef: string | undefined;
    let cursor: Cursor | undefined;
    for (let pageIdx = 0; pageIdx < 128; pageIdx++) {
      let page: Awaited<ReturnType<typeof conv.entries>>;
      try {
        page = await conv.entries(
          startId !== undefined ? { minEntryId: startId, order: "ascending" } : { order: "ascending" },
          256, cursor, ctx,
        );
      } catch {
        readFailed = true;
        scanExhausted = false;
        break;
      }
      for (const entry of page.items) {
        if (rec.baselineEntryId !== undefined && Number(entry.id) <= rec.baselineEntryId) continue;
        const d = asRecord(entry.data);
        const entryWakeReq = typeof d?.wakeRequestId === "string" ? d.wakeRequestId : undefined;
        const relIds = Array.isArray(d?.relayRequestIds) ? d.relayRequestIds : undefined;
        const matchesReq = entryWakeReq === rec.requestId || Boolean(relIds?.includes(rec.requestId));
        if (AssistantEntry.is(entry) && !isNonToolCallAssistantEntry(entry)) {
          if (matchesReq) for (const tcId of collectAssistantToolCallIds(entry)) boundToolCallIds.add(tcId);
          continue;
        }
        if (ContentPublicationEntry.is(entry)) {
          if (isPublicationAttributedToWake(entry, rec, boundToolCallIds, { allowSharedWakeId })
              && summarizeContentPublicationData(entry.data, { conversationId: rec.conversationId, entryId: Number(entry.id) })) {
            boundPubRef ??= publicationRef(rec.conversationId, Number(entry.id));
          }
          continue;
        }
        if (AssistantEntry.is(entry) && isNonToolCallAssistantEntry(entry) && matchesReq) {
          return classifyWakeAssistantEntry(entry, rec.conversationId, wakeEntryId, boundPubRef);
        }
      }
      if (!page.next) { scanExhausted = true; break; }
      cursor = page.next;
    }
    if (boundPubRef) {
      return { kind: "published", reason: "content_published", publicationRef: boundPubRef, wakeEntryId };
    }

    if (!readFailed && !rec.contextOnly && wakeEntryId !== undefined && startId !== undefined
        && (rec.baselineEntryId === undefined || wakeEntryId > rec.baselineEntryId || hasPositiveGenWake)) {
      try {
        const turnToolCallIds = new Set<string>();
        let turnCursor: Cursor | undefined;
        let hitBoundary = false;
        for (let pageIdx = 0; pageIdx < 64 && !hitBoundary; pageIdx++) {
          const page = await conv.entries({ minEntryId: startId, order: "ascending" }, 128, turnCursor, ctx);
          for (const entry of page.items) {
            if (rec.baselineEntryId !== undefined && Number(entry.id) <= rec.baselineEntryId) continue;
            if (KuloUserEntry.is(entry) || entry.kind === "pi.user" || CoordinatorEventEntry.is(entry) || entry.kind === "kulo.worker_relay") {
              hitBoundary = true;
              break;
            }
            if (AssistantEntry.is(entry) && !isNonToolCallAssistantEntry(entry)) {
              const entryWakeReq = asRecord(entry.data)?.wakeRequestId;
              if (typeof entryWakeReq === "string" && entryWakeReq !== rec.requestId) continue;
              for (const tcId of collectAssistantToolCallIds(entry)) turnToolCallIds.add(tcId);
              continue;
            }
            if (ContentPublicationEntry.is(entry)) {
              if (isPublicationAttributedToWake(entry, rec, turnToolCallIds, { allowSharedWakeId })
                  && summarizeContentPublicationData(entry.data, { conversationId: rec.conversationId, entryId: Number(entry.id) })) {
                return { kind: "published", reason: "content_published", publicationRef: publicationRef(rec.conversationId, Number(entry.id)), wakeEntryId };
              }
              continue;
            }
            if (AssistantEntry.is(entry) && isNonToolCallAssistantEntry(entry)) {
              const entryWakeReq = asRecord(entry.data)?.wakeRequestId;
              if (typeof entryWakeReq === "string" && entryWakeReq !== rec.requestId) continue;
              return classifyWakeAssistantEntry(entry, rec.conversationId, wakeEntryId);
            }
          }
          if (!page.next || !page.items.length || page.next === turnCursor) break;
          turnCursor = page.next;
        }
      } catch {
        readFailed = true;
        scanExhausted = false;
      }
    }
  } else if (!readFailed && (!conv || (wakeLookupExhausted && wakeEntryId === undefined))) {
    scanExhausted = true;
  }
  if (subStatus === "unanswered") return compact({ kind: "failed" as const, reason: subReason || "unanswered", wakeEntryId });
  if (readFailed || !scanExhausted || !wakeLookupExhausted) {
    return compact({ kind: "in_flight" as const, reason: readFailed ? "read_error" : "scan_unexhausted", wakeEntryId });
  }
  if (opts.timedOut) return compact({ kind: "uncertain" as const, reason: "timeout", wakeEntryId });
  return compact({
    kind: (rec.contextOnly ? "uncertain" : "failed") as "uncertain" | "failed",
    reason: rec.contextOnly ? "missing_external_reply" : "empty_output",
    wakeEntryId,
  });
}

export function extractPublicationPlainText(
  entry: EntryRecord, opts: { conversationId?: number; redact?: (t: string) => string } = {},
): { role: string; text: string; publicationRef: string; createdAt?: number } | undefined {
  if (!ContentPublicationEntry.is(entry)) return undefined;
  const cid = opts.conversationId ?? Number((entry as { conversationId?: unknown }).conversationId ?? 0), eid = Number(entry.id);
  const text = summarizeContentPublicationData(entry.data, { conversationId: cid, entryId: eid, redact: opts.redact });
  if (!text) return undefined;
  const createdAt = typeof entry.data.createdAt === "number" && Number.isFinite(entry.data.createdAt) ? entry.data.createdAt : undefined;
  return compact({ role: "Kulo（已交付）", text, publicationRef: publicationRef(cid, eid), createdAt });
}
