import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import {
  AssistantEntry, CompactionEntry, defineDoc, defineExtension, GenerationTask, hook,
  type ConversationId, type EntryId, type EntryRecord, type Harness,
  type JsonObject, type SubmissionId, type TaskId, type Tx,
} from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { isNonToolCallAssistantEntry } from "./assistant-proactive-guard.js";
import { marksPrivateHealthTurn, privateEntryIds } from "./builtin-memory-entries.js";
import { projectScope } from "./chat-project-scope.js";
import { compact, isRecord, readNonEmptyString } from "./core/validation.js";
import { entryProjectScope } from "./main-brain-relay.js";
import { memoryScopedHistory, nativeMemoryScope } from "./native-memory-scope.js";
import { KuloProjectsDoc } from "./projects.js";
import { isActiveSettingsConversation, SettingsAssistantDoc } from "./settings-doc.js";
import { CoordinatorEventEntry, isOrchestratorConversation, KuloStateDoc } from "./state.js";
import { BuiltinMemoryDoc } from "./summary-source-doc.js";
import { ContentPublicationEntry, KuloUserEntry, type ContentPublicationData } from "./ui-cards.js";
import { withoutRevokedEntries } from "./workspace-memory-replay.js";

// --- Three Independent Dimensions (Stage 1 P0-C / §4.2) ---

export type BackstageReviewOutcome =
  | "pending" | "needs_evidence" | "silent_decided" | "prepared"
  | "publish_requested" | "blocked" | "failed" | "cancelled" | "uncertain";
export type HandoffDisposition = "record" | "attach_next" | "wake_owner" | "deliver";
export type ProactiveDeliveryStatus = "none" | "owed" | "deferred" | "published" | "failed" | "uncertain";
export type ProactiveDeliveryTrack = "requested" | "unrequested";

export interface ProactiveDeliveryRecord {
  key: string; wakeId: string; target: string; conversationId: number; generation: number;
  track: ProactiveDeliveryTrack; situationId: string; situationKey: string;
  sourceApp: string; sourceLabel: string; title: string; summary: string;
  isCritical?: boolean; privateContext?: boolean; skipAssistantCard?: boolean; preExistingOwed?: boolean;
  ruleIds: string[]; receiptKeys?: string[]; submissionId?: number; wakeEntryId?: number;
  requestId: string; contextOnly?: boolean;
  reviewOutcome: BackstageReviewOutcome; disposition: HandoffDisposition; deliveryStatus: ProactiveDeliveryStatus;
  outcomeReason?: string; whyEvidence?: string; publicationRef?: string; compensatedAt?: number;
  createdAt: number; updatedAt: number;
}

export interface PrivateAttachNextItem {
  id: string; conversationId: number; topicId: string; summary: string;
  why?: string; projectScope?: string | null; createdAt: number;
}

export interface ProactiveDeliveryDurableState {
  records: Record<string, ProactiveDeliveryRecord>;
  attachNext: Record<string, PrivateAttachNextItem[]>;
}

const MAX_RECORDS = 160, MAX_ATTACH_PER_CONV = 8, MAX_SINGLE_PUB_CHARS = 1_600, MAX_TOTAL_PUB_CHARS = 3_200, MAX_INJECTED_PUBS = 4;

export const ProactiveDeliveryDoc = defineDoc<ProactiveDeliveryDurableState & JsonObject>({
  kind: "kulo.proactive_delivery", version: 1, scope: "session",
  initial: () => ({ records: {}, attachNext: {} }) as unknown as ProactiveDeliveryDurableState & JsonObject,
  checkpointWhen: (_v, _o, info) => info.deltasSinceBase >= 16,
});

export const proactiveDeliveryKey = (wakeId: string, target: string, generation = 1) => `${wakeId}:${target}:${generation}`;
export const publicationRef = (conversationId: number, entryId: number) => `pub:${conversationId}:${entryId}`;
export const wakeConsumptionRef = (conversationId: number, entryId: number) => `wake:${conversationId}:${entryId}`;

export function ensureProactiveDeliveryState(doc: ProactiveDeliveryDurableState): void {
  if (!isRecord(doc.records)) doc.records = {};
  if (!isRecord(doc.attachNext)) doc.attachNext = {};
}

export const classifyProactiveTrack = (opts: { matchedRuleCount: number; isCritical?: boolean; requested?: boolean }): ProactiveDeliveryTrack =>
  opts.matchedRuleCount > 0 || opts.isCritical === true || opts.requested === true ? "requested" : "unrequested";

function pruneDeliveryRecords(doc: ProactiveDeliveryDurableState): void {
  const all = Object.values(doc.records);
  if (all.length <= MAX_RECORDS) return;
  all.filter((r) => r.reviewOutcome !== "pending" && r.reviewOutcome !== "needs_evidence" && !(r.track === "requested" && r.deliveryStatus === "owed"))
    .sort((a, b) => a.updatedAt - b.updatedAt)
    .slice(0, all.length - MAX_RECORDS)
    .forEach((r) => delete doc.records[r.key]);
}

export async function admitProactiveDeliveryInTx(
  tx: Tx,
  input: Omit<ProactiveDeliveryRecord, "key" | "reviewOutcome" | "disposition" | "deliveryStatus"> & {
    reviewOutcome?: BackstageReviewOutcome; disposition?: HandoffDisposition; deliveryStatus?: ProactiveDeliveryStatus;
  },
): Promise<ProactiveDeliveryRecord> {
  const doc = await tx.doc(ProactiveDeliveryDoc);
  ensureProactiveDeliveryState(doc);
  const key = proactiveDeliveryKey(input.wakeId, input.target, input.generation);
  if (doc.records[key]) return doc.records[key]!;
  const record: ProactiveDeliveryRecord = compact({
    ...input, key,
    reviewOutcome: input.reviewOutcome ?? "pending",
    disposition: input.disposition ?? "deliver",
    deliveryStatus: input.deliveryStatus ?? (input.track === "requested" ? "owed" : "none"),
  });
  doc.records[key] = record;
  pruneDeliveryRecords(doc);
  return record;
}

export interface SettleProactiveDeliveryPatch {
  reviewOutcome: Exclude<BackstageReviewOutcome, "pending" | "needs_evidence">;
  disposition?: HandoffDisposition; deliveryStatus?: ProactiveDeliveryStatus;
  outcomeReason?: string; publicationRef?: string; compensatedAt?: number; wakeEntryId?: number; now: number;
}

export async function settleProactiveDeliveryInTx(
  tx: Tx, key: string, patch: SettleProactiveDeliveryPatch,
): Promise<ProactiveDeliveryRecord | undefined> {
  const doc = await tx.doc(ProactiveDeliveryDoc);
  ensureProactiveDeliveryState(doc);
  const rec = doc.records[key];
  if (!rec || rec.deliveryStatus === "published") return rec;

  const prevOwed = rec.deliveryStatus === "owed";
  rec.reviewOutcome = patch.reviewOutcome;
  if (patch.disposition) rec.disposition = patch.disposition;
  if (patch.outcomeReason) rec.outcomeReason = patch.outcomeReason;
  if (patch.publicationRef) rec.publicationRef = patch.publicationRef;
  if (patch.compensatedAt !== undefined) rec.compensatedAt = patch.compensatedAt;
  if (patch.wakeEntryId !== undefined) rec.wakeEntryId = patch.wakeEntryId;

  let nextDelivery = patch.deliveryStatus;
  if (rec.disposition === "wake_owner" && prevOwed && nextDelivery !== "published") {
    nextDelivery = "owed";
  } else if (patch.reviewOutcome === "silent_decided") {
    rec.disposition = patch.disposition ?? "record";
    nextDelivery = rec.preExistingOwed ? "owed" : (nextDelivery ?? "none");
  } else if (patch.reviewOutcome === "failed" || patch.reviewOutcome === "uncertain") {
    nextDelivery = rec.track === "requested" && nextDelivery !== "published"
      ? "owed"
      : (nextDelivery ?? (patch.reviewOutcome === "uncertain" ? "uncertain" : "failed"));
  } else if (patch.reviewOutcome === "publish_requested") {
    nextDelivery ??= "published";
  } else if (patch.reviewOutcome === "cancelled") {
    nextDelivery ??= "none";
  }
  if (nextDelivery) rec.deliveryStatus = nextDelivery;
  rec.updatedAt = patch.now;
  return rec;
}

export function listRecoverableProactiveDeliveries(doc: Readonly<ProactiveDeliveryDurableState> | undefined): ProactiveDeliveryRecord[] {
  if (!doc || !isRecord(doc.records)) return [];
  return Object.values(doc.records)
    .filter((r) => r.reviewOutcome === "pending" || r.reviewOutcome === "needs_evidence"
      || (r.track === "requested" && r.deliveryStatus === "owed" && !r.compensatedAt))
    .sort((a, b) => a.createdAt - b.createdAt);
}

export interface WakeTurnInspection {
  kind: "silent_decided" | "published" | "failed" | "uncertain" | "in_flight";
  reason: string; publicationRef?: string; wakeEntryId?: number;
}

export async function inspectWakeTurnOutcome(
  harness: Harness,
  rec: Pick<ProactiveDeliveryRecord, "conversationId" | "submissionId" | "wakeEntryId" | "requestId" | "contextOnly">,
  opts: { timedOut?: boolean; allowInFlight?: boolean } = {}, ctx: Context = BG,
): Promise<WakeTurnInspection> {
  const conv = await harness.conversation(rec.conversationId as ConversationId, ctx).catch(() => undefined);
  let wakeEntryId = rec.wakeEntryId, subStatus: string | undefined;
  if (rec.submissionId !== undefined) {
    const sub = await harness.submission(rec.submissionId as SubmissionId, ctx).catch(() => undefined);
    const st = sub ? await sub.status(ctx).catch(() => undefined) : undefined;
    subStatus = st?.status;
    if (st?.entry != null) wakeEntryId = Number(st.entry);
  }
  if (!rec.contextOnly && opts.allowInFlight && (subStatus === "queued" || subStatus === "running")) {
    return compact({ kind: "in_flight" as const, reason: subStatus, wakeEntryId });
  }
  if (conv && wakeEntryId !== undefined) {
    const page = await conv.entries({ minEntryId: (wakeEntryId + 1) as EntryId, order: "ascending" }, 32, undefined, ctx).catch(() => undefined);
    for (const entry of page?.items ?? []) {
      if (KuloUserEntry.is(entry) || entry.kind === "pi.user") break;
      if (ContentPublicationEntry.is(entry)) {
        if (summarizeContentPublicationData(entry.data, { conversationId: rec.conversationId, entryId: Number(entry.id) })) {
          return { kind: "published", reason: "content_published", publicationRef: publicationRef(rec.conversationId, Number(entry.id)), wakeEntryId };
        }
      }
      if (AssistantEntry.is(entry) && isNonToolCallAssistantEntry(entry)) {
        const msg = entry.model?.[0] as { stopReason?: string; content?: Array<{ type?: string; text?: string }> } | undefined;
        if (msg?.stopReason === "error" || msg?.stopReason === "aborted") return { kind: "failed", reason: `stop_${msg.stopReason}`, wakeEntryId };
        const text = (msg?.content ?? []).filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text!.trim()).filter(Boolean).join("\n").trim();
        if (!text) return { kind: "failed", reason: "empty_output", wakeEntryId };
        if (P.isSilentCoordinatorReplyText(text)) return { kind: "silent_decided", reason: "coordinator_ok", wakeEntryId };
        return { kind: "published", reason: "assistant_replied", publicationRef: publicationRef(rec.conversationId, Number(entry.id)), wakeEntryId };
      }
    }
  }
  if (opts.timedOut) return compact({ kind: "uncertain" as const, reason: "timeout", wakeEntryId });
  if (subStatus === "unanswered") return compact({ kind: "failed" as const, reason: "unanswered", wakeEntryId });
  return compact({ kind: (rec.contextOnly ? "uncertain" : "failed") as "uncertain" | "failed", reason: rec.contextOnly ? "missing_external_reply" : "empty_output", wakeEntryId });
}

// --- Publication Bounded Summaries & Private `attach_next` (§2.3 / B5) ---

function formatTimeShort(ts?: number): string {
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
  const maxChars = opts.maxChars ?? MAX_SINGLE_PUB_CHARS;
  const safeCore = coreText ? P.redactSensitiveText(redact(coreText)).trim() : "";
  const clippedCore = safeCore.length <= maxChars ? safeCore : `${safeCore.slice(0, maxChars)}…`;
  const safeMedia = mediaNotes.length ? P.redactSensitiveText(redact(mediaNotes.join("；"))).trim() : "";
  const body = [clippedCore, safeMedia ? `[${safeMedia}]` : ""].filter(Boolean).join(" ");
  if (!body) return undefined;
  const ref = opts.conversationId !== undefined && opts.entryId !== undefined
    ? ` | ref=${publicationRef(opts.conversationId, opts.entryId)}`
    : opts.entryId !== undefined ? ` | ref=entry:${opts.entryId}` : "";
  return `[已交付 ${formatTimeShort(data.createdAt)}${ref}] ${body}`;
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

export async function enqueuePrivateAttachNextInTx(
  tx: Tx, input: Omit<PrivateAttachNextItem, "id" | "createdAt"> & { id?: string; createdAt?: number },
): Promise<PrivateAttachNextItem> {
  const doc = await tx.doc(ProactiveDeliveryDoc);
  ensureProactiveDeliveryState(doc);
  const ck = String(input.conversationId);
  const item: PrivateAttachNextItem = compact({
    id: input.id?.trim() || `attach-${input.conversationId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    conversationId: input.conversationId, topicId: input.topicId,
    summary: input.summary.trim().slice(0, 800), why: input.why?.trim().slice(0, 300),
    projectScope: input.projectScope, createdAt: input.createdAt ?? Date.now(),
  });
  doc.attachNext[ck] = [...(doc.attachNext[ck] ?? []).filter((x) => x.id !== item.id), item].slice(-MAX_ATTACH_PER_CONV);
  return item;
}

export const enqueuePrivateAttachNext = (
  harness: Harness, input: Omit<PrivateAttachNextItem, "id" | "createdAt"> & { id?: string; createdAt?: number }, ctx: Context = BG,
) => harness.commit((tx) => enqueuePrivateAttachNextInTx(tx, input), ctx);

export function selectPendingAttachNext(
  doc: Readonly<ProactiveDeliveryDurableState> | undefined, conversationId: number,
  currentProjectScope: string | null | undefined, redact: (t: string) => string,
): { ids: string[]; block: string } {
  const list = doc?.attachNext?.[String(conversationId)];
  if (!Array.isArray(list) || !list.length) return { ids: [], block: "" };
  const matching = list.filter((item) => item.projectScope === undefined || item.projectScope === (currentProjectScope ?? null));
  if (!matching.length) return { ids: [], block: "" };
  const lines = matching.map((item) => `- [${formatTimeShort(item.createdAt)}] ${P.redactSensitiveText(redact(item.summary)).trim()}`);
  return {
    ids: matching.map((m) => m.id),
    block: `<kulo_attached_notes>\n以下为幕后暂存的待顺带提示事项（仅在与当前话题自然相关时顺带提及，勿生硬播报内部标记）：\n${lines.join("\n")}\n</kulo_attached_notes>`,
  };
}

export async function consumePrivateAttachNext(
  harness: Harness, conversationId: number, ids: readonly string[], ctx: Context = BG,
): Promise<number> {
  if (!ids.length) return 0;
  const idSet = new Set(ids);
  return harness.commit(async (tx) => {
    const doc = await tx.doc(ProactiveDeliveryDoc);
    ensureProactiveDeliveryState(doc);
    const ck = String(conversationId), prev = doc.attachNext[ck];
    if (!prev?.length) return 0;
    const next = prev.filter((item) => !idSet.has(item.id));
    if (next.length) doc.attachNext[ck] = next;
    else delete doc.attachNext[ck];
    return prev.length - next.length;
  }, ctx);
}

// --- Built-in `pi-durable` Request Context Extension (`core/hub-extensions.ts`) ---

export function createProactiveDeliveryExtension(deps: { getHarness: () => Harness | undefined; redact: (t: string) => string }) {
  const pendingAttachByTask = new Map<TaskId, { cid: number; ids: string[] }>();
  return defineExtension({
    name: "kulo-proactive-delivery-continuity",
    hooks: [hook(GenerationTask, {
      beforeRequest: async ({ messages }, api, ctx) => {
        const harness = messages.length ? deps.getHarness() : undefined;
        if (!harness) return undefined;
        const cid = Number(api.conversationId);
        const [state, settingsDoc, deliveryDoc] = await Promise.all([
          api.snapshot(KuloStateDoc, ctx), api.snapshot(SettingsAssistantDoc, ctx), api.snapshot(ProactiveDeliveryDoc, ctx),
        ]);
        if (!isOrchestratorConversation(api.conversationId, state) || isActiveSettingsConversation(api.conversationId, settingsDoc)) return undefined;
        const tid = state?.conversationToTopic?.[String(cid)] ?? "root", topic = state?.topics?.[tid];
        if (!topic || topic.deletedAt || topic.archived || topic.assistant?.mainBrain) return undefined;

        const currentScope = topic.projectId ? projectScope(topic, await api.snapshot(KuloProjectsDoc, ctx)) : null;
        const memScope = await nativeMemoryScope(api, ctx);
        const page = await api.entries({ order: "descending" }, 48, undefined, ctx);
        const windowDesc: EntryRecord[] = [];
        for (const e of page.items) {
          if (e.kind === "kulo.topic.handover" || CompactionEntry.is(e)) break;
          windowDesc.push(e);
        }
        const windowAsc = windowDesc.reverse();
        const projBoundary = windowAsc.findLastIndex((e) => {
          const p = entryProjectScope(e);
          return p !== undefined && p !== currentScope;
        });
        const scopedSlice = windowAsc.slice(projBoundary + 1), priv = privateEntryIds(scopedSlice);
        const prefs = (await api.snapshot(BuiltinMemoryDoc, ctx))?.preferences;
        const eligible = withoutRevokedEntries(memoryScopedHistory(scopedSlice, [], memScope, currentScope), prefs)
          .filter((e) => !priv.has(Number(e.id)) && !marksPrivateHealthTurn(e));

        const pubSummariesRev: string[] = [];
        let assistantTurnsAfter = 0, usedChars = 0;
        for (let i = eligible.length - 1; i >= 0; i--) {
          const e = eligible[i]!;
          if (AssistantEntry.is(e) && isNonToolCallAssistantEntry(e)) {
            if (++assistantTurnsAfter > 12) break;
            continue;
          }
          if (!ContentPublicationEntry.is(e) || (e.data.source?.conversationId === cid && e.data.source.callId)) continue;
          const summary = summarizeContentPublicationData(e.data, { conversationId: cid, entryId: Number(e.id), redact: deps.redact });
          if (!summary) continue;
          if (pubSummariesRev.length >= MAX_INJECTED_PUBS || usedChars + summary.length > MAX_TOTAL_PUB_CHARS) break;
          pubSummariesRev.push(summary);
          usedChars += summary.length;
        }

        const lastFinalAsstIdx = windowAsc.findLastIndex((e) => AssistantEntry.is(e) && isNonToolCallAssistantEntry(e));
        const currentTurnEntries = windowAsc.slice(lastFinalAsstIdx + 1);
        const isForegroundUserTurn = currentTurnEntries.some((e) => KuloUserEntry.is(e) || e.kind === "pi.user")
          && !currentTurnEntries.some((e) => CoordinatorEventEntry.is(e) || e.kind === "kulo.worker_relay");
        const attach = isForegroundUserTurn ? selectPendingAttachNext(deliveryDoc, cid, currentScope, deps.redact) : { ids: [], block: "" };
        if (attach.ids.length) pendingAttachByTask.set(api.taskId, { cid, ids: attach.ids });

        const sections: string[] = [];
        if (pubSummariesRev.length) {
          sections.push(`<kulo_delivered_publications>\n以下为本会话近期正式交付给用户的内容摘要（请自然衔接，用户追问其中条目时直接据此作答，勿复述内部标记）：\n${pubSummariesRev.reverse().join("\n")}\n</kulo_delivered_publications>`);
        }
        if (attach.block) sections.push(attach.block);
        if (!sections.length) return undefined;

        const injected = { role: "user" as const, content: sections.join("\n\n"), timestamp: api.now() };
        let insertAt = messages.length;
        while (insertAt > 0 && messages[insertAt - 1]?.role === "user") insertAt--;
        if (insertAt === messages.length) insertAt = Math.max(0, messages.length - 1);
        return { messages: [...messages.slice(0, insertAt), injected, ...messages.slice(insertAt)] };
      },
      afterResponse: async (answer, api, ctx) => {
        const pending = pendingAttachByTask.get(api.taskId);
        if (pending && answer.stopReason === "stop") {
          pendingAttachByTask.delete(api.taskId);
          const harness = deps.getHarness();
          if (harness) await consumePrivateAttachNext(harness, pending.cid, pending.ids, ctx).catch(() => {});
        }
        return undefined;
      },
      afterRun: (_res, api) => {
        pendingAttachByTask.delete(api.taskId);
        return undefined;
      },
    })],
  });
}
