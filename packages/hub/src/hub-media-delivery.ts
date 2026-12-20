import { BACKGROUND_CONTEXT, withCancel, type Context } from "@earendil-works/chord/context";
import {
  InboxDoc, LiveDoc, ROOT_CONVERSATION_ID, defineDoc,
  type ConversationId, type Harness, type JsonObject, type SessionDocToken, type SubmissionId, type Tx,
} from "@earendil-works/pi-durable";
import { escapeUntrustedText, isMainBrainProviderId, redactSensitiveText, type ChatAttachment, type MediaJob, type MediaJobSource, type TicketRecord } from "@kulo/protocol";
import { kset, sha256, vals } from "./capability-helpers.js";
import type { KuloCapabilities } from "./capabilities.js";
import { submitAutomaticChatInputWithMeta, type AcpMainBrainRelayDispatch } from "./chat-control.js";
import { compact } from "./core/validation.js";
import type { HubRuntimeGates, LiveSettingsStore } from "./hub-kernel-ports.js";
import type { HubTopicManager } from "./hub-topic-manager.js";
import { imageSetupIdentifier } from "./image-configuration.js";
import { KuloMediaJobsDoc, type KuloMediaJobs } from "./media-jobs.js";
import type { KuloProjects } from "./projects.js";
import { formatMediaRelayMessage, type MediaRelayActiveSibling } from "./prompts/events-and-jobs.js";
import type { SettingsAssistant } from "./settings-assistant.js";
import { SettingsAssistantDoc, isActiveSettingsConversation, parseSettingsTopicConversationId, settingsTopicId, type SettingsAssistantState } from "./settings-doc.js";
import { KuloSettingsDoc } from "./settings.js";
import {
  KuloStateDoc, MediaRelayEntry, WorkerRelayEntry, applyTopicPreview, isOrchestratorConversation,
  isTicketUnfinished, resolveTicketExecutionScope, summarizeTopicPreview, type KuloDurableState, type MediaRelayJobSummary,
} from "./state.js";
import { injectEventToolsInTx } from "./tool-surface.js";
import { ticketReviewScope } from "./ticket-review.js";
import { assertMediaSourcePolicy, canUseUploadSource, snapshotUploadScope } from "./upload-access.js";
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
export interface HubMediaDeliveryDeps {
  harness: Harness; getRootConversationId: () => number; uploads: KuloUploadStore; uiCards: KuloUiCards;
  mediaJobs: () => KuloMediaJobs; capabilities: Pick<KuloCapabilities, "snapshot">;
  liveSettings: Pick<LiveSettingsStore, "getModel">; redact: (text: string) => string;
  projects: Pick<KuloProjects, "get">; settingsAssistant: Pick<SettingsAssistant, "refreshIfConversation">;
  topics: Pick<HubTopicManager, "refreshTopic" | "ensureTopicWatchedByConversation">;
  runtimeGates: Pick<HubRuntimeGates, "isClosed" | "isRecovering" | "isHandoverBarrierActive" | "resumeIfNotRecovering" | "broadcastTickets">;
  ticketWaitPort: { queueWaitReconcile: () => Promise<void>; resumeWaitingTicket: (ticketId: string, context: Context) => Promise<void> };
  onAcpMainBrainRelay?: (relay: AcpMainBrainRelayDispatch, context: Context) => Promise<unknown> | void;
}

export const DEFAULT_BATCH_COALESCE_MAX_MS = 60_000;
export const BUSY_RECHECK_FALLBACK_MS = 1_000;
const ACTIVE_STATUSES = kset("queued submitting running collecting");
const SETTLED_STATUSES = kset("failed needs_user needs_reconciliation");
const isTicketStopped = (status?: string) => status === "stopped" || status === "closed";
const isWaitingOnJob = (t: Readonly<TicketRecord>, jobId: string) =>
  (t.waiting?.reason === "external" || t.waiting?.reason === "user") && Boolean(t.waiting.externalJobIds?.includes(jobId));
const liveTopic = (s: Readonly<KuloDurableState> | undefined, topicId: string, cid: number) => {
  const t = s?.topics?.[topicId];
  return t && !t.deletedAt && Number(t.conversationId) === cid ? t : undefined;
};
const markNotice = (doc: MediaNoticesState, key: string) => {
  doc.notices[key] = true;
  pruneMediaNotices(doc);
};
const detachWaitingJob = (t: TicketRecord, jobId: string, line: string) => {
  t.waiting!.externalJobIds = t.waiting!.externalJobIds!.filter((id) => id !== jobId);
  t.wakePending = true;
  t.resumePrompt = [t.resumePrompt, line].filter(Boolean).join("\n");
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
  const keep = new Set(vals(doc.pendingRelays).flatMap((q) => q.map((i) => i.eventKey)));
  const prunable = Object.keys(doc.notices).filter((k) => !k.startsWith("speech:") && !keep.has(k));
  for (let i = 0; i < prunable.length - 512; i++) delete doc.notices[prunable[i]!];
}

export function enqueuePendingMediaRelay(doc: MediaNoticesState, convKey: string, ref: PendingMediaRelayRef): number {
  if (doc.notices[ref.eventKey]) return doc.pendingRelays?.[convKey]?.length ?? 0;
  if (!doc.pendingRelays) doc.pendingRelays = {};
  const cur = doc.pendingRelays[convKey] ?? [];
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

const isDirectConv = (j: MediaJobFlightRecord, cid: number) => !j.source.ticketId && !j.source.setupClientId && j.source.conversationId === cid;

export function hasDifferentCapabilitySibling(
  job: Pick<MediaJob, "id" | "capabilityId" | "kind" | "createdAt">,
  cid: number, allJobs: readonly MediaJobFlightRecord[], pendingRefs: readonly PendingMediaRelayRef[],
): boolean {
  const pendingIds = new Set(pendingRefs.map((i) => i.jobId));
  return allJobs.some((o) =>
    o.id !== job.id && isDirectConv(o, cid) && o.kind === job.kind && o.capabilityId !== job.capabilityId &&
    (isMediaJobInFlightForRelay(o) || pendingIds.has(o.id) || Math.abs(o.createdAt - job.createdAt) <= 30_000),
  );
}

export const collectActiveDirectSiblings = (allJobs: readonly MediaJobFlightRecord[], cid: number, queuedIds: ReadonlySet<string>) =>
  allJobs.filter((c) => isDirectConv(c, cid) && !queuedIds.has(c.id) && isMediaJobInFlightForRelay(c));

export function buildMediaRelayBatch(p: {
  convKey: string; queue: readonly PendingMediaRelayRef[]; jobsById: Readonly<Record<string, MediaJobFlightRecord | undefined>>;
  activeSiblings: readonly MediaJobFlightRecord[]; capabilityNames: ReadonlyMap<string, string>; redact: (text: string) => string;
  acpMainBrain?: boolean;
}) {
  const sorted = [...p.queue].sort((a, b) => a.settledAt - b.settledAt || a.eventKey.localeCompare(b.eventKey));
  const summaries: MediaRelayJobSummary[] = sorted.map((ref) => {
    const s = p.jobsById[ref.jobId];
    const capId = s?.capabilityId ?? "";
    const rawCap = p.capabilityNames.get(capId);
    return compact({
      jobId: ref.jobId, operationId: s?.operationId ?? ref.jobId, capabilityId: capId,
      capabilityName: rawCap ? p.redact(redactSensitiveText(rawCap)).trim() || undefined : undefined,
      modelId: s?.modelId ?? "unknown", kind: s?.kind ?? "image", status: ref.status,
      assetIds: ref.status === "completed" ? (s?.assets ?? []).map((a) => a.id) : [],
      error: ref.status === "completed" ? undefined : sanitizeMediaError(s?.error, p.redact),
    });
  });
  const stillActive: MediaRelayActiveSibling[] = [...p.activeSiblings]
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
    .map((i) => compact({ jobId: i.id, capabilityName: p.capabilityNames.get(i.capabilityId) || undefined, modelId: i.modelId, kind: i.kind, status: i.status }));
  const batchKey = sha256(JSON.stringify(sorted.map((i) => i.eventKey))).slice(0, 24);
  return {
    sorted, batchKey, requestId: `kulo:media-relay:${p.convKey}:${batchKey}`,
    content: formatMediaRelayMessage({ jobs: summaries, stillActive, acpMainBrain: p.acpMainBrain }), summaries,
    failedSummaries: summaries.filter((i) => i.status !== "completed"),
  };
}

export const formatMediaFallbackNotice = (failed: readonly MediaRelayJobSummary[]) =>
  `媒体作业未完成：${failed.map((i) => `${i.capabilityName || i.modelId}${i.status === "needs_user" || i.status === "needs_reconciliation" ? "需要处理" : "失败"}${i.error ? `：${i.error}` : ""}`).join("；")}`;

type TopicEntry = NonNullable<KuloDurableState["topics"]>[string];

function activeOriginCid(state: Readonly<KuloDurableState> | undefined, settings: Readonly<SettingsAssistantState> | undefined, topicId: string, allowArchived = true) {
  const scid = parseSettingsTopicConversationId(topicId);
  if (scid !== null) return isActiveSettingsConversation(scid, settings) ? scid : undefined;
  const topic = state?.topics?.[topicId];
  return topic && !topic.deletedAt && (allowArchived || !topic.archived) ? Number(topic.conversationId) : undefined;
}

function resolveTarget(state: Readonly<KuloDurableState> | undefined, settings: Readonly<SettingsAssistantState> | undefined, src: MediaJobSource) {
  const settingsCid = parseSettingsTopicConversationId(src.topicId);
  const ticket = src.ticketId ? state?.tickets[src.ticketId] : undefined;
  const topicId = ticket ? (ticket.originTopicId ?? src.topicId) : ((settingsCid === null ? state?.conversationToTopic?.[String(src.conversationId)] : undefined) ?? src.topicId);
  const topic = state?.topics?.[topicId];
  const cid = activeOriginCid(state, settings, topicId, false);
  const targetCid = cid !== undefined && (settingsCid !== null || (ticket ? ticket.originConversationId === undefined || cid === ticket.originConversationId : cid === src.conversationId))
    ? cid : undefined;
  const active = targetCid !== undefined && (!src.ticketId || Boolean(ticket && !isTicketStopped(ticket.status)));
  return { settingsCid, ticket, topic, targetCid: active ? targetCid : undefined };
}

async function appendNotice(tx: Tx, cid: number, partId: string, text: string, topic?: TopicEntry) {
  const now = Date.now();
  await tx.appendEntry(ContentPublicationEntry, cid as ConversationId, {
    data: { parts: [{ partId, type: "markdown", text }], fallbackText: text, createdAt: now } as unknown as ContentPublicationData & JsonObject,
  });
  if (topic && !topic.deletedAt) applyTopicPreview(topic, summarizeTopicPreview([{ role: "assistant", text, createdAt: now }]), now);
}

export class HubMediaDelivery {
  readonly #d: HubMediaDeliveryDeps;
  readonly #lifetime = withCancel(BACKGROUND_CONTEXT);
  readonly #chains = new Map<string, Promise<void>>();
  readonly #timers = new Map<string, { timer: ReturnType<typeof setTimeout>; dueAt: number }>();
  readonly #pending = new Map<number, number>();
  readonly #fallbacks = new Set<Promise<void>>();
  #batchMs = DEFAULT_BATCH_COALESCE_MAX_MS;
  #busyMs = BUSY_RECHECK_FALLBACK_MS;
  #closed = false;

  constructor(deps: HubMediaDeliveryDeps) { this.#d = deps; }
  setRelayTimingForTest(o: { batchCoalesceMaxMs?: number; busyRecheckMs?: number }): void {
    if (o.batchCoalesceMaxMs !== undefined) this.#batchMs = o.batchCoalesceMaxMs;
    if (o.busyRecheckMs !== undefined) this.#busyMs = o.busyRecheckMs;
  }
  hasPendingRelay(cid: number): boolean { return (this.#pending.get(cid) ?? 0) > 0; }
  pendingRelayCount(): number { return [...this.#pending.values()].reduce((s, n) => s + n, 0); }
  onConversationIdle(cid: number): void { if (this.hasPendingRelay(cid)) void this.#reconcileRelay(cid).catch(() => {}); }

  #snap<T extends JsonObject>(doc: SessionDocToken<T>) { return this.#d.harness.snapshot(doc, BACKGROUND_CONTEXT); }
  #commit<T>(fn: (tx: Tx) => Promise<T>) { return this.#d.harness.commit(fn, BACKGROUND_CONTEXT); }
  #snapPair() { return Promise.all([this.#snap(KuloStateDoc), this.#snap(SettingsAssistantDoc)]); }
  #hasDefaultModel() { return Boolean(this.#d.liveSettings.getModel().defaultModel?.trim()); }
  #isStopped() {
    const g = this.#d.runtimeGates;
    return this.#closed || g.isClosed() || g.isRecovering() || g.isHandoverBarrierActive();
  }
  #clearTimer(key: string) {
    const e = this.#timers.get(key);
    if (!e) return;
    clearTimeout(e.timer);
    this.#timers.delete(key);
  }
  #setPending(cid: number, count: number) {
    if (count > 0) this.#pending.set(cid, count);
    else this.#pending.delete(cid);
  }
  #scheduleFlush(key: string, cid: number, delayMs: number) {
    if (this.#closed || this.#d.runtimeGates.isClosed()) return;
    const bounded = Math.max(20, Math.round(delayMs));
    const dueAt = Date.now() + bounded;
    const cur = this.#timers.get(key);
    if (cur && cur.dueAt <= dueAt) return;
    if (cur) clearTimeout(cur.timer);
    const timer = setTimeout(() => {
      this.#timers.delete(key);
      void this.#reconcileRelay(cid).catch(() => {});
    }, bounded);
    timer.unref?.();
    this.#timers.set(key, { timer, dueAt });
  }
  async #wakeTicket(ticketId: string) {
    if (this.#d.runtimeGates.isRecovering()) return;
    await this.#d.ticketWaitPort.queueWaitReconcile();
    await this.#d.ticketWaitPort.resumeWaitingTicket(ticketId, BACKGROUND_CONTEXT);
  }
  async #refreshOrigin(topicId: string, settingsCid: number | null, settingsSnap?: Readonly<SettingsAssistantState>) {
    this.#d.topics.refreshTopic(topicId);
    if (settingsCid !== null && (!settingsSnap || isActiveSettingsConversation(settingsCid, settingsSnap))) {
      await this.#d.settingsAssistant.refreshIfConversation(settingsCid);
    }
  }

  async onConversationDeleted(cid: number): Promise<void> {
    const key = String(cid);
    this.#clearTimer(key);
    this.#pending.delete(cid);
    if (this.#closed || this.#d.runtimeGates.isClosed()) return;
    await this.#commit(async (tx) => {
      const notices = await tx.doc(MediaNoticesDoc);
      if (notices.pendingRelays && Object.hasOwn(notices.pendingRelays, key)) delete notices.pendingRelays[key];
    }).catch(() => {});
  }

  async reconcilePendingRelays(): Promise<void> {
    if (this.#isStopped()) return;
    const doc = await this.#snap(MediaNoticesDoc);
    for (const [k, items] of Object.entries(doc?.pendingRelays ?? {})) {
      const cid = Number(k);
      if (!Number.isSafeInteger(cid) || cid <= 0 || !items.length) continue;
      this.#pending.set(cid, items.length);
      await this.#reconcileRelay(cid);
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#lifetime.cancel();
    for (const e of this.#timers.values()) clearTimeout(e.timer);
    this.#timers.clear();
    await Promise.allSettled([...this.#chains.values(), ...this.#fallbacks]);
  }

  async mediaSource(cid: number): Promise<MediaJobSource> {
    const access = await snapshotUploadScope(this.#d.harness, BACKGROUND_CONTEXT);
    assertMediaSourcePolicy(access, { conversationId: cid });
    const { state, settings } = access;
    if (isOrchestratorConversation(cid as ConversationId, state)) {
      const topicId = state?.conversationToTopic?.[String(cid)] ?? "root";
      const topic = state?.topics?.[topicId];
      if (!topic || topic.deletedAt) throw new Error("会话已删除。");
      return compact({ conversationId: cid, topicId, projectId: topic.projectId ?? undefined });
    }
    if (isActiveSettingsConversation(cid, settings)) return { conversationId: cid, topicId: settingsTopicId(cid) };
    const scope = resolveTicketExecutionScope(state, cid as ConversationId);
    if (!scope || scope.ticket.status !== "running") throw new Error("当前任务没有有效执行资格。");
    const t = scope.ticket;
    return compact({ conversationId: cid, topicId: t.originTopicId ?? "root", ticketId: t.id, projectId: t.projectId ?? undefined, envId: t.envId, runEpoch: t.runEpoch, readOnly: scope.readOnly });
  }

  async validateMediaInput(assetId: string, src: MediaJobSource): Promise<void> {
    const access = await snapshotUploadScope(this.#d.harness, BACKGROUND_CONTEXT);
    assertMediaSourcePolicy(access, src);
    const { state } = access;
    const scopes = new Set([`conversation:${src.conversationId}`]);
    if (src.ticketId) {
      const t = state?.tickets[src.ticketId];
      if (!t || isTicketStopped(t.status)) throw new Error("任务执行资格已失效。");
      scopes.add(`conversation:${t.workerConversationId}`);
      if (t.originConversationId !== undefined) scopes.add(`conversation:${t.originConversationId}`);
    }
    this.#d.uploads.getUpload(assetId, (r) => {
      if (r.internalOnly) throw new Error("内部溢出资产不可作为媒体参考素材。");
      if (canUseUploadSource(access, r) === false) throw new Error("无权使用此参考素材。");
    });
    if (!this.#d.uploads.canReadUpload(assetId, `agent:${src.conversationId}`, (s) => scopes.has(s))) throw new Error("无权使用此参考素材。");
  }

  async validateMediaSource(src: MediaJobSource, job?: MediaJob): Promise<void> {
    const access = await snapshotUploadScope(this.#d.harness, BACKGROUND_CONTEXT);
    assertMediaSourcePolicy(access, src);
    if (src.setupClientId) {
      imageSetupIdentifier(src.setupClientId, "窗口标识");
      if (src.topicId !== "root" || src.ticketId) throw new Error("图像测试来源无效。");
      return;
    }
    const { state, settings } = access;
    const originCid = activeOriginCid(state, settings, src.topicId);
    if (originCid === undefined) throw new Error("生成来源会话已删除。");
    if (!src.ticketId) {
      if (originCid !== src.conversationId) throw new Error("生成来源无效。");
      return;
    }
    const t = state?.tickets[src.ticketId];
    if (!t || !isTicketUnfinished(t) || (t.originTopicId ?? "root") !== src.topicId) throw new Error("生成所属任务已停止或关闭。");
    const live = t.status === "running" && t.runEpoch === src.runEpoch;
    const waiting = Boolean(job && ["running", "pausing", "waiting"].includes(t.status) && isWaitingOnJob(t, job.id));
    if (!live && !waiting) throw new Error("生成所属任务的执行资格已失效。");
    if (t.projectId && (await this.#d.projects.get(t.projectId)).grantRevision !== t.grantRevision) throw new Error("项目授权已变化，请重新确认任务。");
  }

  async onMediaSettled(job: MediaJob): Promise<void> {
    if (job.source.setupClientId) return;
    const { harness, redact, runtimeGates } = this.#d;
    const needsUser = job.status === "needs_user" || job.status === "needs_reconciliation";
    const msg = `媒体作业${needsUser ? "需要处理" : job.status === "stopped" ? "已停止跟踪" : "失败"}：${sanitizeMediaError(job.error, redact) ?? job.id}`;
    const noticeKey = `${job.id}:${job.status}:${job.updatedAt}`;
    let wakeTicket: string | undefined;
    let reconcileCid: number | undefined;
    let pendingCount: number | undefined;
    let acpRelay: AcpMainBrainRelayDispatch | undefined;
    const [snap, settingsSnap] = await this.#snapPair();
    const settingsCid = parseSettingsTopicConversationId(job.source.topicId);
    const recipientId = settingsCid ?? snap?.topics?.[job.source.topicId]?.conversationId;
    const recipient = job.source.ticketId && recipientId !== undefined ? await harness.conversation(recipientId as ConversationId, BACKGROUND_CONTEXT) : undefined;
    const hasModel = this.#hasDefaultModel();

    await this.#commit(async (tx) => {
      const [state, settingsDoc, notices] = await Promise.all([tx.doc(KuloStateDoc), tx.doc(SettingsAssistantDoc), tx.doc(MediaNoticesDoc)]);
      if (notices.notices[noticeKey]) return;
      const { ticket, topic, targetCid } = resolveTarget(state, settingsDoc, job.source);
      if (targetCid === undefined) return markNotice(notices, noticeKey);
      if (!ticket) {
        if (settingsCid === null && job.status === "stopped") {
          markNotice(notices, noticeKey);
          reconcileCid = targetCid;
          return;
        }
        if (settingsCid !== null || !hasModel) {
          markNotice(notices, noticeKey);
          return appendNotice(tx, targetCid, `media-notice:${noticeKey}`, msg, settingsCid === null ? topic : undefined);
        }
        pendingCount = enqueuePendingMediaRelay(notices, String(targetCid), {
          eventKey: noticeKey, jobId: job.id, topicId: job.source.topicId, status: job.status as MediaRelayStatus, settledAt: Date.now(),
        });
        reconcileCid = targetCid;
        return;
      }
      markNotice(notices, noticeKey);
      if (needsUser && recipient?.id === targetCid) {
        const submitted = await submitAutomaticChatInputWithMeta(tx, recipient, {
          type: "input", whenBusy: "followUp", requestId: `kulo:media-review:${noticeKey}`,
          content: `[KULO_WORKER_RELAY]\nBackground media job requires coordinator attention: ${escapeUntrustedText(msg)}\nVerify the actual issue first before deciding whether to inform the user; this notice grants no extra execution permissions.`,
          entry: { kind: WorkerRelayEntry.kind, data: { ticketId: ticket.id, title: ticket.title, role: ticket.role, state: "blocked", summary: msg, deliverable: null, question: msg } },
        });
        acpRelay = submitted.acpRelay;
      }
      if (!isWaitingOnJob(ticket, job.id)) return;
      if (needsUser) {
        ticket.waiting!.reason = "user";
        ticket.waiting!.detail = msg;
        ticket.latestReport = { state: "blocked", summary: msg, question: msg, at: Date.now() };
      } else {
        detachWaitingJob(ticket, job.id, `${msg}\nInspect the original job via kulo_media_job rather than resubmitting a paid generation.`);
        wakeTicket = ticket.id;
      }
    });

    if (reconcileCid !== undefined && pendingCount !== undefined) this.#setPending(reconcileCid, pendingCount);
    await this.#refreshOrigin(job.source.topicId, settingsCid, settingsSnap);
    if (reconcileCid !== undefined) void this.#reconcileRelay(reconcileCid).catch(() => {});
    if (wakeTicket) await this.#wakeTicket(wakeTicket);
    if (acpRelay && this.#d.onAcpMainBrainRelay) {
      await Promise.resolve(this.#d.onAcpMainBrainRelay(acpRelay, BACKGROUND_CONTEXT)).catch(() => {});
    }
    await runtimeGates.broadcastTickets(BACKGROUND_CONTEXT);
  }

  async onMediaCompleted(job: MediaJob): Promise<void> {
    const { uploads, uiCards, mediaJobs } = this.#d;
    if (job.source.setupClientId) return mediaJobs().markDelivered(job.id);
    const access = await snapshotUploadScope(this.#d.harness, BACKGROUND_CONTEXT);
    assertMediaSourcePolicy(access, job.source);
    const { state, settings: settingsDoc } = access;
    const { settingsCid, ticket, targetCid } = resolveTarget(state, settingsDoc, job.source);
    if (targetCid === undefined) return mediaJobs().markDelivered(job.id);
    const isMainDirect = !ticket && settingsCid === null;
    const caption = isMainDirect ? await this.#resolveMultiCapCaption(job, targetCid) : undefined;
    for (const [index, asset] of job.assets.entries()) {
      if (ticket) {
        await this.stageWorkerArtifact(asset, job.source, `media-result:${job.id}:${asset.id}`);
        continue;
      }
      await this.validateMediaInput(asset.id, job.source);
      uploads.bindAttachments([asset], `conversation:${targetCid}`, `agent:${job.source.conversationId}`, (s) => s === `conversation:${job.source.conversationId}`);
      const pubSrc = { conversationId: targetCid, callId: `media-result:${job.id}:${asset.id}`, topicId: job.source.topicId };
      if (!(await uiCards.hasPublishedOperation(pubSrc))) {
        await uiCards.publishAsset(compact({ path: `media-job:${job.id}:${asset.id}`, name: asset.name, caption: index === 0 ? caption : undefined }), pubSrc, async () => asset);
      }
    }
    let queuedCount: number | undefined;
    if (isMainDirect && this.#hasDefaultModel()) {
      queuedCount = await this.#commit(async (tx) => {
        if (!liveTopic(await tx.doc(KuloStateDoc), job.source.topicId, targetCid)) return undefined;
        return enqueuePendingMediaRelay(await tx.doc(MediaNoticesDoc), String(targetCid), {
          eventKey: `${job.id}:completed`, jobId: job.id, topicId: job.source.topicId, status: "completed", settledAt: Date.now(),
        });
      });
      if (queuedCount !== undefined) this.#setPending(targetCid, queuedCount);
    }
    await this.#refreshOrigin(job.source.topicId, settingsCid);
    if (ticket) {
      await this.#commit(async (tx) => {
        const cur = (await tx.doc(KuloStateDoc)).tickets[ticket.id];
        if (!cur || isTicketStopped(cur.status) || !isWaitingOnJob(cur, job.id)) return;
        const ids = job.assets.map((a) => a.id);
        cur.resumeAttachmentIds = [...new Set([...(cur.resumeAttachmentIds ?? []), ...ids])];
        detachWaitingJob(
          cur, job.id,
          `Media job ${job.id} completed with asset(s): ${ids.join(", ")}. Assets are staged privately (not yet published to the user)—reuse them and submit via kulo_report for coordinator review (use kulo_media_export to write into the project workspace; do not regenerate).`,
        );
        await injectEventToolsInTx(tx, cur.workerConversationId, cur.readOnly ? ["kulo_publish_asset"] : ["kulo_media_export", "kulo_publish_asset"]);
      });
      await this.#wakeTicket(ticket.id);
    }
    await mediaJobs().markDelivered(job.id);
    if (isMainDirect && queuedCount !== undefined) void this.#reconcileRelay(targetCid).catch(() => {});
  }

  async #resolveMultiCapCaption(job: MediaJob, cid: number) {
    const [jobsDoc, noticesDoc, caps] = await Promise.all([
      this.#snap(KuloMediaJobsDoc),
      this.#snap(MediaNoticesDoc),
      this.#d.capabilities.snapshot().catch(() => undefined),
    ]);
    return hasDifferentCapabilitySibling(job, cid, vals(jobsDoc?.jobs), noticesDoc?.pendingRelays?.[String(cid)] ?? [])
      ? caps?.capabilities.find((c) => c.id === job.capabilityId)?.name?.trim() || job.modelId
      : undefined;
  }

  #reconcileRelay(cid: number): Promise<void> {
    const key = String(cid);
    const cur = (this.#chains.get(key) ?? Promise.resolve()).catch(() => {}).then(() => this.#flushRelay(cid));
    this.#chains.set(key, cur);
    void cur.finally(() => (this.#chains.get(key) === cur ? this.#chains.delete(key) : false));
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
      | { action: "flushed"; topicId: string; batchKey: string; submissionId?: SubmissionId; acpRelay?: AcpMainBrainRelayDispatch; failed: MediaRelayJobSummary[] };

    const outcome = await this.#commit<Outcome>(async (tx) => {
      const notices = await tx.doc(MediaNoticesDoc);
      const rawQueue = notices.pendingRelays?.[key];
      if (!rawQueue?.length) {
        if (notices.pendingRelays) delete notices.pendingRelays[key];
        return { action: "idle" };
      }
      const state = await tx.doc(KuloStateDoc);
      const topicId = state.conversationToTopic?.[key] ?? rawQueue[0]!.topicId;
      if (!recipient || !liveTopic(state, topicId, cid)) {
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
        if (live.run !== undefined || inbox.items.length > 0) return { action: "defer", delayMs: this.#busyMs, count: queue.length };
      }
      const jobsDoc = await tx.doc(KuloMediaJobsDoc);
      const queuedKinds = new Set<"image" | "video">(queue.map((i) => jobsDoc.jobs[i.jobId]?.kind ?? "image"));
      const activeSiblings = collectActiveDirectSiblings(Object.values(jobsDoc.jobs), cid, new Set(queue.map((i) => i.jobId)));
      const now = Date.now();
      const elapsed = now - Math.min(...queue.map((i) => i.settledAt));
      if (activeSiblings.some((c) => queuedKinds.has(c.kind)) && elapsed < this.#batchMs) {
        return { action: "defer", delayMs: Math.max(50, this.#batchMs - elapsed), count: queue.length };
      }
      const acpMainBrain = isMainBrainProviderId((await tx.doc(KuloSettingsDoc)).model?.mainBrain?.provider);
      const batch = buildMediaRelayBatch({ convKey: key, queue, jobsById: jobsDoc.jobs, activeSiblings, capabilityNames, redact, acpMainBrain });
      await injectEventToolsInTx(tx, cid as ConversationId, ["kulo_inspect_asset", "kulo_media_job"]);
      const submitted = await submitAutomaticChatInputWithMeta(tx, recipient, {
        type: "input", whenBusy: "followUp", requestId: batch.requestId, content: batch.content,
        entry: { kind: MediaRelayEntry.kind, data: { batchKey: batch.batchKey, jobs: batch.summaries, createdAt: now } },
      }, now);
      for (const item of batch.sorted) notices.notices[item.eventKey] = true;
      delete notices.pendingRelays![key];
      pruneMediaNotices(notices);
      return { action: "flushed", topicId, batchKey: batch.batchKey, submissionId: submitted.submissionId, acpRelay: submitted.acpRelay, failed: batch.failedSummaries };
    });

    if (outcome.action === "defer") {
      this.#setPending(cid, outcome.count);
      return this.#scheduleFlush(key, cid, outcome.delayMs);
    }
    this.#clearTimer(key);
    this.#setPending(cid, 0);
    if (outcome.action !== "flushed") return;
    if (outcome.acpRelay && this.#d.onAcpMainBrainRelay) {
      await Promise.resolve(this.#d.onAcpMainBrainRelay(outcome.acpRelay, BACKGROUND_CONTEXT)).catch(() => {});
    } else {
      runtimeGates.resumeIfNotRecovering();
    }
    topics.refreshTopic(outcome.topicId);
    if (outcome.submissionId !== undefined && outcome.failed.length) {
      this.#watchFallback(cid, outcome.topicId, outcome.batchKey, outcome.submissionId, outcome.failed);
    }
  }

  #watchFallback(cid: number, topicId: string, batchKey: string, subId: SubmissionId, failed: readonly MediaRelayJobSummary[]) {
    const task = (async () => {
      try {
        const sub = await this.#d.harness.submission(subId, this.#lifetime.context);
        const settled = sub ? await sub.wait(this.#lifetime.context) : undefined;
        if (!settled || this.#closed || this.#d.runtimeGates.isClosed() || settled.status !== "unanswered" || settled.reason === "aborted") return;
        const fbKey = `fallback:${batchKey}`;
        await this.#commit(async (tx) => {
          const notices = await tx.doc(MediaNoticesDoc);
          const topic = liveTopic(await tx.doc(KuloStateDoc), topicId, cid);
          if (notices.notices[fbKey] || !topic) return;
          markNotice(notices, fbKey);
          await appendNotice(tx, cid, `media-fallback:${batchKey}`, formatMediaFallbackNotice(failed), topic);
        });
        this.#d.topics.refreshTopic(topicId);
      } catch { /* ignore shutdown cancellations */ }
    })();
    this.#fallbacks.add(task);
    void task.finally(() => this.#fallbacks.delete(task));
  }

  async stageWorkerArtifact(asset: ChatAttachment, src: MediaJobSource, callId: string): Promise<void> {
    if (!src.ticketId) throw new UiCardError("content_scope_denied", "产物缺少 Worker 任务归属。", 403);
    const settingsCid = parseSettingsTopicConversationId(src.topicId);
    const checkTicket = (t: TicketRecord | undefined, s: Readonly<KuloDurableState> | undefined, sd: Readonly<SettingsAssistantState> | undefined, expect?: TicketRecord) =>
      Boolean(
        t && !isTicketStopped(t.status) && (t.originTopicId ?? "root") === src.topicId &&
        activeOriginCid(s, sd, src.topicId) !== undefined &&
        (!expect || (t.workerConversationId === expect.workerConversationId && t.runEpoch === expect.runEpoch)),
      );
    const [snap, settingsSnap] = await this.#snapPair();
    const ticket = snap?.tickets[src.ticketId];
    if (!checkTicket(ticket, snap, settingsSnap)) throw new UiCardError("content_scope_denied", "产物所属任务或聊天已失效。", 403);
    await this.#d.uiCards.stageAsset(
      { path: `worker-asset:${asset.id}`, name: asset.name },
      { conversationId: ticket!.workerConversationId, callId, ticketId: ticket!.id, topicId: src.topicId },
      async () => asset,
      async (tx, staged) => {
        const access = await ticketReviewScope(tx);
        assertMediaSourcePolicy(access, src);
        this.#d.uploads.getUpload(staged.id, (r) => {
          if (canUseUploadSource(access, r) === false) throw new UiCardError("content_scope_denied", "无权使用这份附件。", 403);
        });
        const state = await tx.doc(KuloStateDoc), settingsDoc = access.settings;
        const cur = state.tickets[ticket!.id];
        if (!checkTicket(cur, state, settingsDoc, ticket)) throw new UiCardError("content_scope_denied", "产物所属任务已变更。", 403);
        const canRead = (s: string) => s === `conversation:${src.conversationId}`;
        this.#d.uploads.bindAttachments([staged], `conversation:${cur!.workerConversationId}`, `agent:${src.conversationId}`, canRead);
        this.#d.uploads.bindAttachments([staged], `ticket:${cur!.id}`, `agent:${src.conversationId}`, canRead);
        if (!state.workerArtifacts) state.workerArtifacts = {};
        const list = state.workerArtifacts[cur!.id] ?? [];
        if (!list.some((e) => e.id === staged.id)) state.workerArtifacts[cur!.id] = [...list, staged];
        await injectEventToolsInTx(
          tx, settingsCid ?? state.topics?.[src.topicId]?.conversationId ?? Number(ROOT_CONVERSATION_ID),
          ["kulo_inspect_asset", "kulo_publish_asset"],
        );
      },
    );
  }
}
