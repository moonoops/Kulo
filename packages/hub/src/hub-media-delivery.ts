import { createHash } from "node:crypto";
import { BACKGROUND_CONTEXT, withCancel, type Context } from "@earendil-works/chord/context";
import {
  InboxDoc, LiveDoc, ROOT_CONVERSATION_ID, defineDoc,
  type ConversationId, type Harness, type JsonObject, type SubmissionId, type Tx,
} from "@earendil-works/pi-durable";
import { escapeUntrustedText, redactSensitiveText, type ChatAttachment, type MediaJob, type MediaJobSource, type TicketRecord } from "@kulo/protocol";
import type { KuloCapabilities } from "./capabilities.js";
import { submitAutomaticChatInput } from "./chat-control.js";
import { compact } from "./core/validation.js";
import type { HubRuntimeGates, LiveSettingsStore } from "./hub-kernel-ports.js";
import type { HubTopicManager } from "./hub-topic-manager.js";
import { imageSetupIdentifier } from "./image-configuration.js";
import { KuloMediaJobsDoc, type KuloMediaJobs } from "./media-jobs.js";
import type { KuloProjects } from "./projects.js";
import { formatMediaRelayMessage, type MediaRelayActiveSibling } from "./prompts/events-and-jobs.js";
import type { SettingsAssistant } from "./settings-assistant.js";
import { SettingsAssistantDoc, isActiveSettingsConversation, parseSettingsTopicConversationId, settingsTopicId, type SettingsAssistantState } from "./settings-doc.js";
import {
  KuloStateDoc, MediaRelayEntry, WorkerRelayEntry, applyTopicPreview, isOrchestratorConversation,
  isTicketUnfinished, resolveTicketExecutionScope, summarizeTopicPreview, type KuloDurableState, type MediaRelayJobSummary,
} from "./state.js";
import { injectEventToolsInTx } from "./tool-surface.js";
import { ContentPublicationEntry, UiCardError, type ContentPublicationData, type KuloUiCards } from "./ui-cards.js";
import type { KuloUploadStore } from "./uploads.js";

export type MediaRelayStatus = "completed" | "failed" | "needs_user" | "needs_reconciliation";
export interface PendingMediaRelayRef { eventKey: string; jobId: string; topicId: string; status: MediaRelayStatus; settledAt: number }
export interface MediaNoticesState { notices: Record<string, boolean>; pendingRelays?: Record<string, PendingMediaRelayRef[]> }
export interface MediaJobFlightRecord {
  id: string; operationId: string; capabilityId: string; modelId: string; kind: "image" | "video";
  status: MediaJob["status"]; source: MediaJob["source"]; assets: MediaJob["assets"];
  error?: string; createdAt: number; deliveredAt?: number; settledVersion?: number; notifiedSettledVersion?: number;
}

export const DEFAULT_BATCH_COALESCE_MAX_MS = 60_000;
export const BUSY_RECHECK_FALLBACK_MS = 1_000;
const ACTIVE_STATUSES = new Set<MediaJob["status"]>(["queued", "submitting", "running", "collecting"]);
const SETTLED_STATUSES = new Set<MediaJob["status"]>(["failed", "needs_user", "needs_reconciliation"]);
const isTicketStopped = (status?: string) => status === "stopped" || status === "closed";
const isWaitingOnJob = (ticket: Readonly<TicketRecord>, jobId: string) =>
  (ticket.waiting?.reason === "external" || ticket.waiting?.reason === "user") && Boolean(ticket.waiting.externalJobIds?.includes(jobId));
const markNotice = (notices: MediaNoticesState, key: string) => {
  notices.notices[key] = true;
  pruneMediaNotices(notices);
};
const detachWaitingJob = (ticket: TicketRecord, jobId: string, promptLine: string) => {
  ticket.waiting!.externalJobIds = ticket.waiting!.externalJobIds!.filter((id) => id !== jobId);
  ticket.wakePending = true;
  ticket.resumePrompt = [ticket.resumePrompt, promptLine].filter(Boolean).join("\n");
};

export const MediaNoticesDoc = defineDoc<MediaNoticesState & JsonObject>({
  kind: "kulo.media-notices", version: 1, scope: "session",
  initial: () => ({ notices: {} }) as MediaNoticesState & JsonObject,
  checkpointWhen: (_v, _o, info) => info.deltasSinceBase >= 32,
});

export function sanitizeMediaError(raw: string | undefined, redact: (text: string) => string): string | undefined {
  const cleaned = raw?.trim() ? redact(redactSensitiveText(raw)).replace(/\s+/g, " ").trim() : "";
  return cleaned ? cleaned.slice(0, 500) : undefined;
}

export function pruneMediaNotices(doc: MediaNoticesState): void {
  const keep = new Set(Object.values(doc.pendingRelays ?? {}).flatMap((q) => q.map((i) => i.eventKey)));
  const prunable = Object.keys(doc.notices).filter((k) => !k.startsWith("speech:") && !keep.has(k));
  for (let i = 0; i < prunable.length - 512; i++) delete doc.notices[prunable[i]!];
}

export function enqueuePendingMediaRelay(doc: MediaNoticesState, convKey: string, ref: PendingMediaRelayRef): number {
  if (doc.notices[ref.eventKey]) return doc.pendingRelays?.[convKey]?.length ?? 0;
  const cur = (doc.pendingRelays ??= {})[convKey] ?? [];
  if (cur.some((i) => i.eventKey === ref.eventKey)) return cur.length;
  const kept = cur.filter((i) => (i.jobId === ref.jobId ? ((doc.notices[i.eventKey] = true), false) : true));
  kept.push(ref);
  doc.pendingRelays[convKey] = kept;
  pruneMediaNotices(doc);
  return kept.length;
}

export const isMediaJobInFlightForRelay = (j: Pick<MediaJobFlightRecord, "status" | "deliveredAt" | "settledVersion" | "notifiedSettledVersion">) =>
  ACTIVE_STATUSES.has(j.status) || (j.status === "completed" && !j.deliveredAt) ||
  (SETTLED_STATUSES.has(j.status) && (j.settledVersion ?? 0) > (j.notifiedSettledVersion ?? 0));

const isDirectConv = (j: MediaJobFlightRecord, convId: number) => !j.source.ticketId && !j.source.setupClientId && j.source.conversationId === convId;

export function hasDifferentCapabilitySibling(
  job: Pick<MediaJob, "id" | "capabilityId" | "kind" | "createdAt">,
  conversationId: number,
  allJobs: readonly MediaJobFlightRecord[],
  pendingRefs: readonly PendingMediaRelayRef[],
): boolean {
  const pendingIds = new Set(pendingRefs.map((i) => i.jobId));
  return allJobs.some((o) =>
    o.id !== job.id && isDirectConv(o, conversationId) && o.kind === job.kind && o.capabilityId !== job.capabilityId &&
    (isMediaJobInFlightForRelay(o) || pendingIds.has(o.id) || Math.abs(o.createdAt - job.createdAt) <= 30_000),
  );
}

export const collectActiveDirectSiblings = (allJobs: readonly MediaJobFlightRecord[], convId: number, queuedIds: ReadonlySet<string>) =>
  allJobs.filter((c) => isDirectConv(c, convId) && !queuedIds.has(c.id) && isMediaJobInFlightForRelay(c));

export function buildMediaRelayBatch(params: {
  convKey: string; queue: readonly PendingMediaRelayRef[]; jobsById: Readonly<Record<string, MediaJobFlightRecord | undefined>>;
  activeSiblings: readonly MediaJobFlightRecord[]; capabilityNames: ReadonlyMap<string, string>; redact: (text: string) => string;
}) {
  const sorted = [...params.queue].sort((a, b) => a.settledAt - b.settledAt || a.eventKey.localeCompare(b.eventKey));
  const summaries: MediaRelayJobSummary[] = sorted.map((ref) => {
    const s = params.jobsById[ref.jobId];
    const capId = s?.capabilityId ?? "";
    const rawCap = params.capabilityNames.get(capId);
    return compact({
      jobId: ref.jobId, operationId: s?.operationId ?? ref.jobId, capabilityId: capId,
      capabilityName: rawCap ? params.redact(redactSensitiveText(rawCap)).trim() || undefined : undefined,
      modelId: s?.modelId ?? "unknown", kind: s?.kind ?? "image", status: ref.status,
      assetIds: ref.status === "completed" ? (s?.assets ?? []).map((a) => a.id) : [],
      error: ref.status === "completed" ? undefined : sanitizeMediaError(s?.error, params.redact),
    });
  });
  const stillActive: MediaRelayActiveSibling[] = [...params.activeSiblings]
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
    .map((i) => compact({ jobId: i.id, capabilityName: params.capabilityNames.get(i.capabilityId) || undefined, modelId: i.modelId, kind: i.kind, status: i.status }));
  const batchKey = createHash("sha256").update(JSON.stringify(sorted.map((i) => i.eventKey))).digest("hex").slice(0, 24);
  return {
    sorted, batchKey, requestId: `kulo:media-relay:${params.convKey}:${batchKey}`,
    content: formatMediaRelayMessage({ jobs: summaries, stillActive }), summaries,
    failedSummaries: summaries.filter((i) => i.status !== "completed"),
  };
}

export const formatMediaFallbackNotice = (failed: readonly MediaRelayJobSummary[]) =>
  `媒体作业未完成：${failed.map((i) => `${i.capabilityName || i.modelId}${i.status === "needs_user" || i.status === "needs_reconciliation" ? "需要处理" : "失败"}${i.error ? `：${i.error}` : ""}`).join("；")}`;

export interface HubMediaDeliveryDeps {
  harness: Harness; getRootConversationId: () => number; uploads: KuloUploadStore; uiCards: KuloUiCards;
  mediaJobs: () => KuloMediaJobs; capabilities: Pick<KuloCapabilities, "snapshot">;
  liveSettings: Pick<LiveSettingsStore, "getModel">; redact: (text: string) => string;
  projects: Pick<KuloProjects, "get">; settingsAssistant: Pick<SettingsAssistant, "refreshIfConversation">;
  topics: Pick<HubTopicManager, "refreshTopic" | "ensureTopicWatchedByConversation">;
  runtimeGates: Pick<HubRuntimeGates, "isClosed" | "isRecovering" | "isHandoverBarrierActive" | "resumeIfNotRecovering" | "broadcastTickets">;
  ticketWaitPort: { queueWaitReconcile: () => Promise<void>; resumeWaitingTicket: (ticketId: string, context: Context) => Promise<void> };
}

type TopicEntry = NonNullable<KuloDurableState["topics"]>[string];

function resolveTarget(state: Readonly<KuloDurableState> | undefined, settings: Readonly<SettingsAssistantState> | undefined, src: MediaJobSource) {
  const settingsConvId = parseSettingsTopicConversationId(src.topicId);
  const ticket = src.ticketId ? state?.tickets[src.ticketId] : undefined;
  const directId = !ticket && settingsConvId === null ? state?.conversationToTopic?.[String(src.conversationId)] : undefined;
  const topic = ticket ? state?.topics?.[ticket.originTopicId ?? src.topicId] : state?.topics?.[directId ?? src.topicId];
  let targetConvId: number | undefined;
  if (settingsConvId !== null) {
    if (isActiveSettingsConversation(settingsConvId, settings)) targetConvId = settingsConvId;
  } else if (topic && !topic.deletedAt && !topic.archived) {
    const cid = Number(topic.conversationId);
    if (ticket ? ticket.originConversationId === undefined || cid === ticket.originConversationId : cid === src.conversationId) targetConvId = cid;
  }
  return { settingsConvId, ticket, topic, targetConvId };
}

async function appendNotice(tx: Tx, convId: number, partId: string, text: string, topic?: TopicEntry) {
  const now = Date.now();
  await tx.appendEntry(ContentPublicationEntry, convId as ConversationId, {
    data: { parts: [{ partId, type: "markdown", text }], fallbackText: text, createdAt: now } as unknown as ContentPublicationData & JsonObject,
  });
  if (topic && !topic.deletedAt) applyTopicPreview(topic, summarizeTopicPreview([{ role: "assistant", text, createdAt: now }]), now);
}

export class HubMediaDelivery {
  readonly #d: HubMediaDeliveryDeps;
  readonly #lifetime = withCancel(BACKGROUND_CONTEXT);
  readonly #flushChains = new Map<string, Promise<void>>();
  readonly #flushTimers = new Map<string, { timer: ReturnType<typeof setTimeout>; dueAt: number }>();
  readonly #pendingCounts = new Map<number, number>();
  readonly #fallbackWaiters = new Set<Promise<void>>();
  #batchCoalesceMaxMs = DEFAULT_BATCH_COALESCE_MAX_MS;
  #busyRecheckMs = BUSY_RECHECK_FALLBACK_MS;
  #closed = false;

  constructor(deps: HubMediaDeliveryDeps) { this.#d = deps; }
  setRelayTimingForTest(o: { batchCoalesceMaxMs?: number; busyRecheckMs?: number }): void {
    if (o.batchCoalesceMaxMs !== undefined) this.#batchCoalesceMaxMs = o.batchCoalesceMaxMs;
    if (o.busyRecheckMs !== undefined) this.#busyRecheckMs = o.busyRecheckMs;
  }
  hasPendingRelay(cid: number): boolean { return (this.#pendingCounts.get(cid) ?? 0) > 0; }
  pendingRelayCount(): number {
    let total = 0;
    for (const n of this.#pendingCounts.values()) total += n;
    return total;
  }
  onConversationIdle(cid: number): void { if (this.hasPendingRelay(cid)) void this.#reconcileRelay(cid).catch(() => {}); }

  #snapPair() {
    return Promise.all([
      this.#d.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT),
      this.#d.harness.snapshot(SettingsAssistantDoc, BACKGROUND_CONTEXT),
    ]);
  }
  #hasDefaultModel() { return Boolean(this.#d.liveSettings.getModel().defaultModel?.trim()); }
  #isStopped(): boolean {
    const g = this.#d.runtimeGates;
    return this.#closed || g.isClosed() || g.isRecovering() || g.isHandoverBarrierActive();
  }
  #clearTimer(key: string): void {
    const e = this.#flushTimers.get(key);
    if (!e) return;
    clearTimeout(e.timer);
    this.#flushTimers.delete(key);
  }
  #setPendingCount(cid: number, count: number): void {
    if (count > 0) this.#pendingCounts.set(cid, count);
    else this.#pendingCounts.delete(cid);
  }
  #scheduleFlush(key: string, cid: number, delayMs: number): void {
    if (this.#closed || this.#d.runtimeGates.isClosed()) return;
    const bounded = Math.max(20, Math.round(delayMs));
    const dueAt = Date.now() + bounded;
    const cur = this.#flushTimers.get(key);
    if (cur && cur.dueAt <= dueAt) return;
    if (cur) clearTimeout(cur.timer);
    const timer = setTimeout(() => {
      this.#flushTimers.delete(key);
      void this.#reconcileRelay(cid).catch(() => {});
    }, bounded);
    timer.unref?.();
    this.#flushTimers.set(key, { timer, dueAt });
  }
  async #wakeTicket(ticketId: string): Promise<void> {
    if (this.#d.runtimeGates.isRecovering()) return;
    await this.#d.ticketWaitPort.queueWaitReconcile();
    await this.#d.ticketWaitPort.resumeWaitingTicket(ticketId, BACKGROUND_CONTEXT);
  }
  async #refreshOrigin(topicId: string, settingsConvId: number | null, settingsSnap?: Readonly<SettingsAssistantState>): Promise<void> {
    this.#d.topics.refreshTopic(topicId);
    if (settingsConvId !== null && (!settingsSnap || isActiveSettingsConversation(settingsConvId, settingsSnap))) {
      await this.#d.settingsAssistant.refreshIfConversation(settingsConvId);
    }
  }

  async onConversationDeleted(conversationId: number): Promise<void> {
    const key = String(conversationId);
    this.#clearTimer(key);
    this.#pendingCounts.delete(conversationId);
    if (this.#closed || this.#d.runtimeGates.isClosed()) return;
    await this.#d.harness.commit(async (tx) => {
      const notices = await tx.doc(MediaNoticesDoc);
      if (notices.pendingRelays && Object.hasOwn(notices.pendingRelays, key)) delete notices.pendingRelays[key];
    }, BACKGROUND_CONTEXT).catch(() => {});
  }

  async reconcilePendingRelays(): Promise<void> {
    if (this.#isStopped()) return;
    const doc = await this.#d.harness.snapshot(MediaNoticesDoc, BACKGROUND_CONTEXT);
    for (const [k, items] of Object.entries(doc?.pendingRelays ?? {})) {
      const cid = Number(k);
      if (!Number.isSafeInteger(cid) || cid <= 0 || !items.length) continue;
      this.#pendingCounts.set(cid, items.length);
      await this.#reconcileRelay(cid);
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#lifetime.cancel();
    for (const e of this.#flushTimers.values()) clearTimeout(e.timer);
    this.#flushTimers.clear();
    await Promise.allSettled([...this.#flushChains.values(), ...this.#fallbackWaiters]);
  }

  async mediaSource(conversationId: number): Promise<MediaJobSource> {
    const state = await this.#d.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT);
    if (isOrchestratorConversation(conversationId as ConversationId, state)) {
      const topicId = state?.conversationToTopic?.[String(conversationId)] ?? "root";
      const topic = state?.topics?.[topicId];
      if (!topic || topic.deletedAt) throw new Error("会话已删除。");
      return compact({ conversationId, topicId, projectId: topic.projectId ?? undefined });
    }
    const settings = await this.#d.harness.snapshot(SettingsAssistantDoc, BACKGROUND_CONTEXT);
    if (isActiveSettingsConversation(conversationId, settings)) return { conversationId, topicId: settingsTopicId(conversationId) };
    const scope = resolveTicketExecutionScope(state, conversationId as ConversationId);
    if (!scope || scope.ticket.status !== "running") throw new Error("当前任务没有有效执行资格。");
    return compact({
      conversationId, topicId: scope.ticket.originTopicId ?? "root", ticketId: scope.ticket.id,
      projectId: scope.ticket.projectId ?? undefined, envId: scope.ticket.envId, runEpoch: scope.ticket.runEpoch, readOnly: scope.readOnly,
    });
  }

  async validateMediaInput(assetId: string, source: MediaJobSource): Promise<void> {
    const state = await this.#d.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT);
    const scopes = new Set([`conversation:${source.conversationId}`]);
    if (source.ticketId) {
      const t = state?.tickets[source.ticketId];
      if (!t || isTicketStopped(t.status)) throw new Error("任务执行资格已失效。");
      scopes.add(`conversation:${t.workerConversationId}`);
      if (t.originConversationId !== undefined) scopes.add(`conversation:${t.originConversationId}`);
    }
    if (this.#d.uploads.getUpload(assetId)?.record.internalOnly) throw new Error("内部溢出资产不可作为媒体参考素材。");
    if (!this.#d.uploads.canReadUpload(assetId, `agent:${source.conversationId}`, (s) => scopes.has(s))) throw new Error("无权使用此参考素材。");
  }

  async validateMediaSource(source: MediaJobSource, job?: MediaJob): Promise<void> {
    if (source.setupClientId) {
      imageSetupIdentifier(source.setupClientId, "窗口标识");
      if (source.topicId !== "root" || source.ticketId) throw new Error("图像测试来源无效。");
      return;
    }
    const [state, settings] = await this.#snapPair();
    const settingsConvId = parseSettingsTopicConversationId(source.topicId);
    const originConvId = settingsConvId !== null
      ? (isActiveSettingsConversation(settingsConvId, settings) ? settingsConvId : undefined)
      : (state?.topics?.[source.topicId] && !state.topics[source.topicId]!.deletedAt ? Number(state.topics[source.topicId]!.conversationId) : undefined);
    if (originConvId === undefined) throw new Error("生成来源会话已删除。");
    if (!source.ticketId) {
      if (originConvId !== source.conversationId) throw new Error("生成来源无效。");
      return;
    }
    const ticket = state?.tickets[source.ticketId];
    if (!ticket || !isTicketUnfinished(ticket) || (ticket.originTopicId ?? "root") !== source.topicId) throw new Error("生成所属任务已停止或关闭。");
    const live = ticket.status === "running" && ticket.runEpoch === source.runEpoch;
    const waiting = Boolean(job && ["running", "pausing", "waiting"].includes(ticket.status) && isWaitingOnJob(ticket, job.id));
    if (!live && !waiting) throw new Error("生成所属任务的执行资格已失效。");
    if (ticket.projectId && (await this.#d.projects.get(ticket.projectId)).grantRevision !== ticket.grantRevision) {
      throw new Error("项目授权已变化，请重新确认任务。");
    }
  }

  async onMediaSettled(job: MediaJob): Promise<void> {
    if (job.source.setupClientId) return;
    const { harness, redact, runtimeGates } = this.#d;
    const needsUser = job.status === "needs_user" || job.status === "needs_reconciliation";
    const message = `媒体作业${needsUser ? "需要处理" : job.status === "stopped" ? "已停止跟踪" : "失败"}：${sanitizeMediaError(job.error, redact) ?? job.id}`;
    const noticeKey = `${job.id}:${job.status}:${job.updatedAt}`;
    let wakeTicket: string | undefined;
    let reconcileConvId: number | undefined;
    let pendingCount: number | undefined;
    const [snap, settingsSnap] = await this.#snapPair();
    const settingsConvId = parseSettingsTopicConversationId(job.source.topicId);
    const recipientId = settingsConvId ?? snap?.topics?.[job.source.topicId]?.conversationId;
    const recipient = job.source.ticketId && recipientId !== undefined ? await harness.conversation(recipientId as ConversationId, BACKGROUND_CONTEXT) : undefined;
    const hasDefaultModel = this.#hasDefaultModel();

    await harness.commit(async (tx) => {
      const [state, settingsDoc, notices] = await Promise.all([tx.doc(KuloStateDoc), tx.doc(SettingsAssistantDoc), tx.doc(MediaNoticesDoc)]);
      if (notices.notices[noticeKey]) return;
      const { ticket, topic, targetConvId } = resolveTarget(state, settingsDoc, job.source);
      if (targetConvId === undefined || (job.source.ticketId && (!ticket || isTicketStopped(ticket.status)))) {
        markNotice(notices, noticeKey);
        return;
      }
      if (!ticket) {
        if (settingsConvId === null && job.status === "stopped") {
          markNotice(notices, noticeKey);
          reconcileConvId = targetConvId;
          return;
        }
        if (settingsConvId !== null || !hasDefaultModel) {
          markNotice(notices, noticeKey);
          await appendNotice(tx, targetConvId, `media-notice:${noticeKey}`, message, settingsConvId === null ? topic : undefined);
          return;
        }
        pendingCount = enqueuePendingMediaRelay(notices, String(targetConvId), {
          eventKey: noticeKey, jobId: job.id, topicId: job.source.topicId, status: job.status as MediaRelayStatus, settledAt: Date.now(),
        });
        reconcileConvId = targetConvId;
        return;
      }
      markNotice(notices, noticeKey);
      if (needsUser && recipient?.id === targetConvId) {
        await submitAutomaticChatInput(tx, recipient, {
          type: "input", whenBusy: "followUp", requestId: `kulo:media-review:${noticeKey}`,
          content: `[KULO_WORKER_RELAY]\nBackground media job requires coordinator attention: ${escapeUntrustedText(message)}\nVerify the actual issue first before deciding whether to inform the user; this notice grants no extra execution permissions.`,
          entry: { kind: WorkerRelayEntry.kind, data: { ticketId: ticket.id, title: ticket.title, role: ticket.role, state: "blocked", summary: message, deliverable: null, question: message } },
        });
      }
      if (isWaitingOnJob(ticket, job.id)) {
        if (needsUser) {
          ticket.waiting!.reason = "user";
          ticket.waiting!.detail = message;
          ticket.latestReport = { state: "blocked", summary: message, question: message, at: Date.now() };
        } else {
          detachWaitingJob(ticket, job.id, `${message}\nInspect the original job via kulo_media_job rather than resubmitting a paid generation.`);
          wakeTicket = ticket.id;
        }
      }
    }, BACKGROUND_CONTEXT);

    if (reconcileConvId !== undefined && pendingCount !== undefined) this.#setPendingCount(reconcileConvId, pendingCount);
    await this.#refreshOrigin(job.source.topicId, settingsConvId, settingsSnap);
    if (reconcileConvId !== undefined) void this.#reconcileRelay(reconcileConvId).catch(() => {});
    if (wakeTicket) await this.#wakeTicket(wakeTicket);
    await runtimeGates.broadcastTickets(BACKGROUND_CONTEXT);
  }

  async onMediaCompleted(job: MediaJob): Promise<void> {
    const { harness, uploads, uiCards, mediaJobs } = this.#d;
    if (job.source.setupClientId) { await mediaJobs().markDelivered(job.id); return; }
    const [state, settingsDoc] = await this.#snapPair();
    const { settingsConvId, ticket, targetConvId } = resolveTarget(state, settingsDoc, job.source);
    if (targetConvId === undefined || (job.source.ticketId && (!ticket || isTicketStopped(ticket.status)))) {
      await mediaJobs().markDelivered(job.id);
      return;
    }
    const isMainDirect = !ticket && settingsConvId === null;
    const multiCapCaption = isMainDirect ? await this.#resolveMultiCapCaption(job, targetConvId) : undefined;
    for (const [index, asset] of job.assets.entries()) {
      if (ticket) {
        await this.stageWorkerArtifact(asset, job.source, `media-result:${job.id}:${asset.id}`);
        continue;
      }
      uploads.bindAttachments([asset], `conversation:${targetConvId}`, `agent:${job.source.conversationId}`, (s) => s === `conversation:${job.source.conversationId}`);
      const pubSrc = { conversationId: targetConvId, callId: `media-result:${job.id}:${asset.id}`, topicId: job.source.topicId };
      if (await uiCards.hasPublishedOperation(pubSrc)) continue;
      await uiCards.publishAsset(compact({ path: `media-job:${job.id}:${asset.id}`, name: asset.name, caption: index === 0 ? multiCapCaption : undefined }), pubSrc, async () => asset);
    }
    let queuedCount: number | undefined;
    if (isMainDirect && this.#hasDefaultModel()) {
      queuedCount = await harness.commit(async (tx) => {
        const curTopic = (await tx.doc(KuloStateDoc)).topics?.[job.source.topicId];
        if (!curTopic || curTopic.deletedAt || Number(curTopic.conversationId) !== targetConvId) return undefined;
        return enqueuePendingMediaRelay(await tx.doc(MediaNoticesDoc), String(targetConvId), {
          eventKey: `${job.id}:completed`, jobId: job.id, topicId: job.source.topicId, status: "completed", settledAt: Date.now(),
        });
      }, BACKGROUND_CONTEXT);
      if (queuedCount !== undefined) this.#setPendingCount(targetConvId, queuedCount);
    }
    await this.#refreshOrigin(job.source.topicId, settingsConvId);
    if (ticket) {
      await harness.commit(async (tx) => {
        const cur = (await tx.doc(KuloStateDoc)).tickets[ticket.id];
        if (!cur || isTicketStopped(cur.status) || !isWaitingOnJob(cur, job.id)) return;
        const ids = job.assets.map((a) => a.id);
        cur.resumeAttachmentIds = [...new Set([...(cur.resumeAttachmentIds ?? []), ...ids])];
        detachWaitingJob(cur, job.id, `Media job ${job.id} completed with asset(s): ${ids.join(", ")}. Assets are staged privately (not yet published to the user)—reuse them and submit via kulo_report for coordinator review (use kulo_media_export to write into the project workspace; do not regenerate).`);
        await injectEventToolsInTx(tx, cur.workerConversationId, cur.readOnly ? ["kulo_publish_asset"] : ["kulo_media_export", "kulo_publish_asset"]);
      }, BACKGROUND_CONTEXT);
      await this.#wakeTicket(ticket.id);
    }
    await mediaJobs().markDelivered(job.id);
    if (isMainDirect && queuedCount !== undefined) void this.#reconcileRelay(targetConvId).catch(() => {});
  }

  async #resolveMultiCapCaption(job: MediaJob, cid: number): Promise<string | undefined> {
    const [jobsDoc, noticesDoc, caps] = await Promise.all([
      this.#d.harness.snapshot(KuloMediaJobsDoc, BACKGROUND_CONTEXT),
      this.#d.harness.snapshot(MediaNoticesDoc, BACKGROUND_CONTEXT),
      this.#d.capabilities.snapshot().catch(() => undefined),
    ]);
    return hasDifferentCapabilitySibling(job, cid, Object.values(jobsDoc?.jobs ?? {}), noticesDoc?.pendingRelays?.[String(cid)] ?? [])
      ? caps?.capabilities.find((c) => c.id === job.capabilityId)?.name?.trim() || job.modelId
      : undefined;
  }

  #reconcileRelay(cid: number): Promise<void> {
    const key = String(cid);
    const cur = (this.#flushChains.get(key) ?? Promise.resolve()).catch(() => {}).then(() => this.#flushRelay(cid));
    this.#flushChains.set(key, cur);
    void cur.finally(() => { if (this.#flushChains.get(key) === cur) this.#flushChains.delete(key); });
    return cur;
  }

  async #flushRelay(cid: number): Promise<void> {
    if (this.#isStopped()) return;
    const { harness, capabilities, topics, runtimeGates, redact } = this.#d;
    const key = String(cid);
    const [capSnap, recipient] = await Promise.all([
      capabilities.snapshot().catch(() => undefined),
      harness.conversation(cid as ConversationId, BACKGROUND_CONTEXT),
    ]);
    if (this.#isStopped()) return;
    if (recipient) await topics.ensureTopicWatchedByConversation(cid, BACKGROUND_CONTEXT).catch(() => {});
    const capabilityNames = new Map((capSnap?.capabilities ?? []).map((i) => [i.id, i.name.trim()] as const));
    type Outcome =
      | { action: "idle" | "discarded" }
      | { action: "defer"; delayMs: number; count: number }
      | { action: "flushed"; topicId: string; batchKey: string; submissionId?: SubmissionId; failedSummaries: MediaRelayJobSummary[] };

    const outcome = await harness.commit<Outcome>(async (tx) => {
      const notices = await tx.doc(MediaNoticesDoc);
      const rawQueue = notices.pendingRelays?.[key];
      if (!rawQueue?.length) {
        if (notices.pendingRelays) delete notices.pendingRelays[key];
        return { action: "idle" };
      }
      const state = await tx.doc(KuloStateDoc);
      const topicId = state.conversationToTopic?.[key] ?? rawQueue[0]!.topicId;
      const topic = state.topics?.[topicId];
      if (!recipient || !topic || topic.deletedAt || Number(topic.conversationId) !== cid) {
        delete notices.pendingRelays![key];
        return { action: "discarded" };
      }
      const queue = rawQueue.filter((i) => !notices.notices[i.eventKey]);
      if (!queue.length) {
        delete notices.pendingRelays![key];
        return { action: "idle" };
      }
      if (!state.pausedChats?.[key]) {
        const [live, inbox] = await Promise.all([tx.doc(LiveDoc, cid as ConversationId), tx.doc(InboxDoc, cid as ConversationId)]);
        if (live.run !== undefined || inbox.items.length > 0) return { action: "defer", delayMs: this.#busyRecheckMs, count: queue.length };
      }
      const jobsDoc = await tx.doc(KuloMediaJobsDoc);
      const queuedIds = new Set(queue.map((i) => i.jobId));
      const queuedKinds = new Set<"image" | "video">(queue.map((i) => jobsDoc.jobs[i.jobId]?.kind ?? "image"));
      const activeSiblings = collectActiveDirectSiblings(Object.values(jobsDoc.jobs), cid, queuedIds);
      const now = Date.now();
      const oldest = Math.min(...queue.map((i) => i.settledAt));
      if (activeSiblings.some((c) => queuedKinds.has(c.kind)) && now - oldest < this.#batchCoalesceMaxMs) {
        return { action: "defer", delayMs: Math.max(50, this.#batchCoalesceMaxMs - (now - oldest)), count: queue.length };
      }
      const batch = buildMediaRelayBatch({ convKey: key, queue, jobsById: jobsDoc.jobs, activeSiblings, capabilityNames, redact });
      await injectEventToolsInTx(tx, cid as ConversationId, ["kulo_inspect_asset", "kulo_media_job"]);
      const submissionId = await submitAutomaticChatInput(tx, recipient, {
        type: "input", whenBusy: "followUp", requestId: batch.requestId, content: batch.content,
        entry: { kind: MediaRelayEntry.kind, data: { batchKey: batch.batchKey, jobs: batch.summaries, createdAt: now } },
      });
      for (const item of batch.sorted) notices.notices[item.eventKey] = true;
      delete notices.pendingRelays![key];
      pruneMediaNotices(notices);
      return { action: "flushed", topicId, batchKey: batch.batchKey, submissionId, failedSummaries: batch.failedSummaries };
    }, BACKGROUND_CONTEXT);

    if (outcome.action === "defer") {
      this.#setPendingCount(cid, outcome.count);
      this.#scheduleFlush(key, cid, outcome.delayMs);
      return;
    }
    this.#clearTimer(key);
    this.#setPendingCount(cid, 0);
    if (outcome.action === "flushed") {
      runtimeGates.resumeIfNotRecovering();
      topics.refreshTopic(outcome.topicId);
      if (outcome.submissionId !== undefined && outcome.failedSummaries.length > 0) {
        this.#watchFallback(cid, outcome.topicId, outcome.batchKey, outcome.submissionId, outcome.failedSummaries);
      }
    }
  }

  #watchFallback(cid: number, topicId: string, batchKey: string, subId: SubmissionId, failed: readonly MediaRelayJobSummary[]): void {
    const task = (async () => {
      try {
        const sub = await this.#d.harness.submission(subId, this.#lifetime.context);
        const settled = sub ? await sub.wait(this.#lifetime.context) : undefined;
        if (!settled || this.#closed || this.#d.runtimeGates.isClosed() || settled.status !== "unanswered" || settled.reason === "aborted") return;
        const fbKey = `fallback:${batchKey}`;
        const msg = formatMediaFallbackNotice(failed);
        await this.#d.harness.commit(async (tx) => {
          const notices = await tx.doc(MediaNoticesDoc);
          if (notices.notices[fbKey]) return;
          const topic = (await tx.doc(KuloStateDoc)).topics?.[topicId];
          if (!topic || topic.deletedAt || Number(topic.conversationId) !== cid) return;
          markNotice(notices, fbKey);
          await appendNotice(tx, cid, `media-fallback:${batchKey}`, msg, topic);
        }, BACKGROUND_CONTEXT);
        this.#d.topics.refreshTopic(topicId);
      } catch {}
    })();
    this.#fallbackWaiters.add(task);
    void task.finally(() => this.#fallbackWaiters.delete(task));
  }

  async stageWorkerArtifact(asset: ChatAttachment, source: MediaJobSource, callId: string): Promise<void> {
    if (!source.ticketId) throw new UiCardError("content_scope_denied", "产物缺少 Worker 任务归属。", 403);
    const settingsConvId = parseSettingsTopicConversationId(source.topicId);
    const checkTicket = (t: TicketRecord | undefined, s: Readonly<KuloDurableState> | undefined, sd: Readonly<SettingsAssistantState> | undefined, expect?: TicketRecord) =>
      Boolean(
        t && !isTicketStopped(t.status) && (t.originTopicId ?? "root") === source.topicId &&
        (settingsConvId !== null ? isActiveSettingsConversation(settingsConvId, sd) : Boolean(s?.topics?.[source.topicId] && !s.topics[source.topicId]!.deletedAt)) &&
        (!expect || (t.workerConversationId === expect.workerConversationId && t.runEpoch === expect.runEpoch)),
      );
    const [snap, settingsSnap] = await this.#snapPair();
    const ticket = snap?.tickets[source.ticketId];
    if (!checkTicket(ticket, snap, settingsSnap)) throw new UiCardError("content_scope_denied", "产物所属任务或聊天已失效。", 403);
    await this.#d.uiCards.stageAsset(
      { path: `worker-asset:${asset.id}`, name: asset.name },
      { conversationId: ticket!.workerConversationId, callId, ticketId: ticket!.id, topicId: source.topicId },
      async () => asset,
      async (tx, staged) => {
        const [state, settingsDoc] = await Promise.all([tx.doc(KuloStateDoc), tx.doc(SettingsAssistantDoc)]);
        const cur = state.tickets[ticket!.id];
        if (!checkTicket(cur, state, settingsDoc, ticket)) throw new UiCardError("content_scope_denied", "产物所属任务已变更。", 403);
        const canRead = (s: string) => s === `conversation:${source.conversationId}`;
        this.#d.uploads.bindAttachments([staged], `conversation:${cur!.workerConversationId}`, `agent:${source.conversationId}`, canRead);
        this.#d.uploads.bindAttachments([staged], `ticket:${cur!.id}`, `agent:${source.conversationId}`, canRead);
        const list = (state.workerArtifacts ??= {})[cur!.id] ?? [];
        if (!list.some((e) => e.id === staged.id)) state.workerArtifacts[cur!.id] = [...list, staged];
        await injectEventToolsInTx(tx, settingsConvId ?? state.topics?.[source.topicId]?.conversationId ?? Number(ROOT_CONVERSATION_ID), ["kulo_inspect_asset", "kulo_publish_asset"]);
      },
    );
  }
}
