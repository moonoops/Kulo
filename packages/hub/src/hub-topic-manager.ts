import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as BG, type Context as Ctx } from "@earendil-works/chord/context";
import * as D from "@earendil-works/pi-durable";
import type { EnvManager } from "@kulo/env";
import * as P from "@kulo/protocol";
import { isNonToolCallAssistantEntry } from "./assistant-proactive-guard.js";
import { NEUTRAL_HEALTH_NOTIFICATION_SUMMARY_ZH as HEALTH_SUMMARY } from "./assistant-state.js";
import { HEALTH_PRIVATE_TOOL_NAMES as HEALTH_TOOLS, marksPrivateHealthTurn, startsTranscriptTurn } from "./builtin-memory-entries.js";
import { own, safeInt, vals } from "./capability-helpers.js";
import { repairHistoricalChatAttachments } from "./chat-attachment-deliveries.js";
import { chatReceiptData, queuedChatEntries } from "./chat-submissions.js";
import type { KuloConnections } from "./connections.js";
import { abortConversationSafely } from "./conversation-abort.js";
import { ConversationQueries } from "./conversation-query.js";
import { compact } from "./core/validation.js";
import { redactCredentialData } from "./credential-redaction.js";
import { entryTimestamp } from "./hub-display-projection.js";
import type { HubRuntimeGates, LiveSettingsStore } from "./hub-kernel-ports.js";
import { KuloProjects, KuloProjectsDoc, ProjectError, assertProjectBinding } from "./projects.js";
import { ORCHESTRATOR_MAX_TURNS } from "./run-health-policy.js";
import { createTopicNotificationBaseline, detectMainSessionNotification, type TopicNotificationBaseline } from "./session-notifications.js";
import { KuloSettingsDoc } from "./settings.js";
import { abortSideQuestionConversations, offlineSideQuestionsInTx } from "./side-questions.js";
import * as S from "./state.js";
import { cloneDurable as clone } from "./ticket-card-view.js";
import { KuloTopicTitles } from "./topic-titles.js";
import type { KuloUploadStore } from "./uploads.js";
import type { KuloVoiceCalls } from "./voice-calls.js";

type Topic = P.TopicSummary;
type Msg = P.ChatDisplayItem;
type Live = P.LiveStreamState;
type State = S.KuloDurableState;
type Preview = { preview: string; at?: number };
type Cache = WatchedTopicCache;
function fail(s: number, c: string, m: string, d?: { activeTickets?: string[] }): never { throw new ProjectError(s, c, m, d); }
function isHealthTurn(es: readonly D.EntryRecord[]) {
  let saw = false;
  for (let i = es.length - 1; i >= 0; i--) {
    const e = es[i]!;
    const end = isNonToolCallAssistantEntry(e);
    if (end && saw) break;
    if (marksPrivateHealthTurn(e)) return true;
    saw ||= end || startsTranscriptTurn(e);
  }
  return false;
}
const redactHealth = (ms: Msg[]) => ms.map((m) => !m.toolCalls?.some((c) => HEALTH_TOOLS.has(c.name)) ? m : {
  ...m, toolCalls: m.toolCalls.map((c) => HEALTH_TOOLS.has(c.name) ? { id: c.id, name: c.name, argsSummary: "", actionMeta: c.actionMeta } : c),
});
export function validateTargetDeviceInput(v: string | null | undefined) {
  if (v != null && (typeof v !== "string" || v.length > 256 || /[\u0000-\u001f]/.test(v))) fail(400, "invalid_target_device", "目标设备标识无效。");
}
export function assertTargetDeviceOnline(env: Pick<EnvManager, "getEnvDescriptor">, target: string) {
  if (!target) return;
  const d = env.getEnvDescriptor(target);
  if (!d?.online) fail(409, "target_device_unavailable", "目标设备尚未连接。");
  if (!P.canTargetEnvForExecution(d)) fail(409, "target_device_unsupported", "该移动设备不支持远程执行任务，无法设为目标执行设备。");
}
export interface WatchedTopicCache {
  topicId: string; conversation: D.Conversation; watch: D.ConversationWatch; messages: Msg[]; live: Live;
  notificationBaseline: TopicNotificationBaseline; lastEntriesRef?: readonly D.EntryRecord[]; lastInboxRef?: unknown;
  lastRedactionRevision?: number; lastUploadRevision?: number; lastPreview?: Preview;
}
export type TopicView = Pick<Cache, "topicId" | "messages" | "live"> & { conversationId: number; historyBefore?: number };
export function requireTopic(st: Readonly<State> | undefined, id: string) {
  const t = own(st?.topics, id);
  if (t?.deletedAt) fail(404, "topic_deleted", "会话已删除。");
  if (!t) fail(404, "topic_not_found", "会话不存在。");
  return t;
}
export interface TopicEventListener {
  onTopicView?: (id: string, m: Msg[], l: Live, cid?: number, o?: { messagesChanged?: boolean }) => void;
  onRootView?: (m: Msg[], l: Live) => void; onTopics?: (t: Topic[]) => void; onNotification?: (e: P.MainSessionNotificationEvent) => void;
}
export interface HubTopicManagerDeps {
  harness: D.Harness; settingsStore: LiveSettingsStore; envManager: Pick<EnvManager, "getEnvDescriptor">;
  runtimeGates: Pick<HubRuntimeGates, "isClosed" | "isRecovering" | "isHandoverBarrierActive" | "resumeIfNotRecovering" | "broadcastTickets">;
  uploads: KuloUploadStore; projects: KuloProjects; connectionManager: Pick<KuloConnections, "redact" | "redactionRevision">;
  listeners: ReadonlySet<TopicEventListener>; voiceCalls: Pick<KuloVoiceCalls, "topicUpdated">;
  contextCompaction: { align: (id: D.ConversationId, c: Ctx) => Promise<void>; pruneCommittedBaseline: (id: D.ConversationId, c: Ctx, f: boolean) => Promise<unknown> };
  onTopicIdle?: (id: string, cid: number, l: Live, v: D.ConversationView) => void;
  isMainBrainBusy?: (cid: number) => boolean; hasPendingMediaRelay?: (cid: number) => boolean;
  decorateNotification?: (e: P.MainSessionNotificationEvent, es: readonly D.EntryRecord[], maxId: number) => P.MainSessionNotificationEvent | null;
  orchestrator: {
    resolveAgent: () => { model: { provider: string; modelId: string }; thinkingLevel: P.BuiltinThinkingEffort };
    extensions: (r: boolean) => D.Extension[]; tools: (r: boolean) => D.ToolRegistration[]; redactionExt: D.Extension; mainWorkspaceDir: string;
  };
  completeBackgroundTitle?: (i: { systemPrompt: string; userContent: string; signal?: AbortSignal }) => Promise<string | undefined>;
  projection: {
    hydrateMessages: (es: readonly D.EntryRecord[], cid: number, c?: Ctx) => Promise<Msg[]>;
    projectTopicMessages: (v: D.ConversationView, cid: number) => Msg[]; projectTopicLiveState: (v: D.ConversationView, cid: number, c?: D.Conversation) => Live;
  };
  cleanup: {
    closeOrchestratorBrowserSession: (id: string) => Promise<void>; discardTicketStagedWorkspace: (t: P.TicketRecord) => Promise<unknown>;
    onTopicDeleted?: (id: string, cid: number, c: Ctx) => Promise<void>;
  };
}
const cancelTitle = (st: State, id: string) => {
  const j = st.topicTitles?.[id];
  if (j?.status === "pending" || j?.status === "failed") j.status = "cancelled";
};
const cutoff = (days?: number) => Date.now() - (days ?? 7) * 86_400_000;

export class HubTopicManager {
  readonly #d: HubTopicManagerDeps;
  readonly #c = new Map<string, Cache>();
  readonly #tc = new Map<string, string>();
  readonly #pc = new Map<string, Preview>();
  readonly #act = new Map<string, Promise<void>>();
  readonly #tt: KuloTopicTitles;
  #qs?: ConversationQueries;
  #tm: ReturnType<typeof setInterval> | null = null;
  #ar: Promise<Topic[]> | null = null;

  constructor(deps: HubTopicManagerDeps) {
    const p = deps.projection;
    const redactTools = (l: Live) => ({ ...l, activeTools: l.activeTools.map((t) => HEALTH_TOOLS.has(t.name) ? { callId: t.callId, name: t.name, actionMeta: t.actionMeta } : t) });
    this.#d = {
      ...deps,
      projection: {
        hydrateMessages: async (...a) => redactHealth(await p.hydrateMessages(...a)),
        projectTopicMessages: (...a) => redactHealth(p.projectTopicMessages(...a)),
        projectTopicLiveState: (...a) => redactTools(p.projectTopicLiveState(...a)),
      },
    };
    this.#tt = new KuloTopicTitles({
      harness: deps.harness, agent: () => deps.orchestrator.resolveAgent(), publish: (t) => this.emitTopics(t),
      extensions: () => [deps.orchestrator.redactionExt], redact: this.#red,
      ...(deps.completeBackgroundTitle ? { completeBackgroundTitle: deps.completeBackgroundTitle } : {}),
    });
  }
  #red = (t: string) => this.#d.connectionManager.redact(t);
  #closed = () => this.#d.runtimeGates.isClosed();
  #tx = <T>(fn: (tx: D.Tx) => Promise<T>, ctx: Ctx) => this.#d.harness.commit(fn, ctx);
  #snap = (ctx: Ctx) => this.#d.harness.snapshot(S.KuloStateDoc, ctx);
  #conv = (cid: number, ctx: Ctx) => this.#d.harness.conversation(cid as D.ConversationId, ctx);
  #live = (v: D.ConversationView, cid: number, c: D.Conversation) => redactCredentialData(this.#d.projection.projectTopicLiveState(v, cid, c), this.#red);
  #offSq = (tx: D.Tx, id: string, cid: number, r: string, now = Date.now()) => offlineSideQuestionsInTx(tx, { topicId: id, conversationId: cid, reason: r, now, redact: this.#red });
  #abortSq = (ids: number[], ctx: Ctx) => ids.length ? abortSideQuestionConversations(this.#d.harness, ids, ctx) : Promise.resolve();
  #discard = (tks: P.TicketRecord[]) => Promise.allSettled(tks.map((t) => this.#d.cleanup.discardTicketStagedWorkspace(t)));
  #closeBrowser = (id: string) => this.#d.cleanup.closeOrchestratorBrowserSession(id);
  #spec = (r: boolean, cwd: string) => {
    const o = this.#d.orchestrator;
    return { ...o.resolveAgent(), extensions: o.extensions(r), tools: o.tools(r), cwd, maxTurns: ORCHESTRATOR_MAX_TURNS };
  };
  async #drop(id: string, c: Cache, abortCtx?: Ctx) {
    if (abortCtx) {
      await abortConversationSafely(this.#d.harness, c.conversation, abortCtx);
      await c.watch.stop();
      return void this.#c.delete(id);
    }
    this.#c.delete(id);
    await c.watch.stop().catch(() => {});
  }
  async #busy(tx: D.Tx, cid: number, st?: State) {
    const [live, inbox] = await Promise.all([tx.doc(D.LiveDoc, cid as D.ConversationId), tx.doc(D.InboxDoc, cid as D.ConversationId)]);
    return Boolean(live.run || inbox.items.length || st?.pausedChats?.[String(cid)]?.length || this.#d.isMainBrainBusy?.(cid));
  }
  #canArch = (t: Topic, cut: number) => t.id !== "root" && !t.master && !t.deletedAt && !t.archived && t.updatedAt < cut && !this.#act.has(t.id) && !this.#c.get(t.id)?.live.busy;
  #withC(id: string, fn: (c: Cache) => void) {
    const c = this.#c.get(id);
    if (c) fn(c);
  }
  getCache(id: string) { return this.#c.get(id); }
  hasCache(id: string) { return this.#c.has(id); }
  listWatchedCaches() { return [...this.#c.values()]; }
  setCachedTitle(id: string, title: string) { this.#tc.set(id, title); }
  trackTitle(id: string) { this.#tt.track(id); }
  closeTitles() { return this.#tt.close(); }
  async drainTopicActivity(id: string) { await this.#act.get(id); }
  drainPendingActivity() { return Promise.resolve(this.#ar).then(() => Promise.all(this.#act.values())).then(() => {}); }
  async startTitles(ctx: Ctx) {
    for (const id of await this.#tt.start()) {
      try {
        const c = await this.resolveWatchedTopic(id, ctx);
        this.#tt.observe(id, c.messages, c.live.busy || Boolean(c.live.runFailure));
      } catch (e) {
        console.warn("[KuloTopicTitle] Source unavailable during recovery", id, e instanceof ProjectError ? e.code : e instanceof Error ? e.name : "error");
      }
    }
  }
  startAutoArchive() {
    if (this.#tm || this.#closed()) return;
    this.#tm = setInterval(() => {
      if (!this.#d.runtimeGates.isHandoverBarrierActive()) void this.archiveInactiveTopics().catch((e) => console.warn("[KuloTopicArchive] Automatic archive check failed", e));
    }, 60_000);
    this.#tm.unref?.();
  }
  stopAutoArchiveTimer() {
    if (this.#tm) clearInterval(this.#tm);
    this.#tm = null;
  }
  async stopAllWatches(finish: (work: () => unknown) => Promise<void>) {
    for (const c of this.listWatchedCaches()) await finish(() => c.watch.stop());
    this.#c.clear();
  }
  inspectBusyTopics() { return [...this.#c.entries()].filter(([, c]) => c.live.busy).map(([id]) => id); }
  refreshTopic(id: string) { this.#withC(id, (c) => this.refreshContent(c)); }
  refreshTopicLive(id: string) { this.#withC(id, (c) => this.refreshContent(c, c.watch.value, { allowMemoize: true })); }
  refreshByConversation(cid: number) { for (const c of this.#c.values()) if (Number(c.conversation.id) === cid) this.refreshContent(c); }
  refreshAll() { for (const c of this.#c.values()) this.refreshContent(c); }
  async unwatchTopic(id: string, ctx: Ctx = BG) { if (this.#c.has(id)) await this.#drop(id, this.#c.get(id)!, ctx); }
  async unwatchDeletedTopics(st: Readonly<State> | undefined, ctx: Ctx = BG) {
    for (const [id, c] of this.#c) if (st?.topics?.[id]?.deletedAt) {
      await this.#closeBrowser(id);
      await this.#drop(id, c, ctx);
    }
  }
  async replaceWatchedTopic(id: string, conv: D.Conversation, ctx: Ctx = BG): Promise<Cache> {
    const prev = this.#c.get(id);
    if (prev && Number(prev.conversation.id) !== Number(conv.id)) await this.#drop(id, prev);
    this.#pc.delete(id);
    const cache = await this.ensureTopicWatched(id, conv, ctx);
    this.emitTopics(await this.listTopics(ctx));
    this.refreshContent(cache);
    return cache;
  }
  listTopics(ctx: Ctx = BG): Promise<Topic[]> { return this.#snap(ctx).then((st) => (st ? this.#enrich(S.listSortedTopics(st)) : [])); }
  async archiveInactiveTopics(ctx: Ctx = BG): Promise<Topic[]> {
    if (this.#closed()) return [];
    if (this.#ar) return this.#ar;
    const run = this.#archiveRun(ctx);
    this.#ar = run;
    try { return await run; } finally { if (this.#ar === run) this.#ar = null; }
  }
  async #archiveRun(ctx: Ctx): Promise<Topic[]> {
    const [cfgSnap, stSnap] = await Promise.all([this.#d.harness.snapshot(KuloSettingsDoc, ctx), this.#snap(ctx)]);
    if (this.#closed() || cfgSnap?.executor.autoArchiveEnabled === false || !stSnap) return [];
    const pre = cutoff(cfgSnap?.executor.autoArchiveDays);
    if (!vals(stSnap.topics).some((t) => this.#canArch(t, pre) && !this.#d.isMainBrainBusy?.(t.conversationId))) return [];
    const { archived, allTopics, sqIds } = await this.#tx(async (tx) => {
      const cfg = await tx.doc(KuloSettingsDoc);
      if (this.#closed() || cfg.executor.autoArchiveEnabled === false) return { archived: [], allTopics: [], sqIds: [] as number[] };
      const st = await tx.doc(S.KuloStateDoc);
      const cut = cutoff(cfg.executor.autoArchiveDays);
      const archived: Topic[] = [];
      const sqIds: number[] = [];
      const prot = new Set<string>();
      for (const tk of vals(st.tickets)) {
        if (!S.isTicketUnfinished(tk) && !tk.cleanupPending && !S.hasPendingWorkspaceApply(tk) && tk.updatedAt < cut) continue;
        if (tk.originTopicId) prot.add(`t:${tk.originTopicId}`);
        if (tk.originConversationId != null) prot.add(`c:${tk.originConversationId}`);
      }
      for (const t of vals(st.topics)) {
        if (!this.#canArch(t, cut) || prot.has(`t:${t.id}`) || prot.has(`c:${t.conversationId}`) || (await this.#busy(tx, t.conversationId, st))) continue;
        const recent = await tx.scanEntries({ conversationId: t.conversationId as D.ConversationId }, 32);
        const ats = recent.items.map((e) => entryTimestamp(e) ?? chatReceiptData(e.data).createdAt).filter((a): a is number => a != null);
        if (ats.some((at) => at >= cut) || (recent.next && !ats.length)) continue;
        t.archived = true;
        archived.push(clone(t));
        sqIds.push(...(await this.#offSq(tx, t.id, t.conversationId, "话题已自动归档")));
      }
      return { archived, allTopics: archived.length ? S.listSortedTopics(st) : [], sqIds };
    }, ctx);
    await this.#abortSq(sqIds, ctx);
    if (archived.length) {
      for (const t of archived) await this.#closeBrowser(t.id);
      this.emitTopics(allTopics);
    }
    return archived;
  }
  async createTopic(title?: string, ctx: Ctx = BG, projectId?: string | null, opts?: { draft?: boolean }): Promise<Topic> {
    const proj = projectId ? await this.#d.projects.get(projectId, ctx) : undefined;
    const conv = await this.#d.harness.createConversation({
      ownership: { kind: "ownerless" }, agent: this.#spec(false, proj?.workspaceDir ?? this.#d.orchestrator.mainWorkspaceDir),
    }, ctx);
    const id = `topic-${conv.id as number}`;
    const now = Date.now();
    const { topic, allTopics } = await this.#tx(async (tx) => {
      const st = await tx.doc(S.KuloStateDoc);
      S.ensureDefaultRootTopic(st, this.#d.settingsStore.getAgentName());
      if (proj) assertProjectBinding(await tx.doc(KuloProjectsDoc), proj.id, proj.revision);
      const clean = title?.trim();
      const rec: Topic = compact({
        id, conversationId: conv.id as number, title: clean || "新对话",
        draft: !clean || opts?.draft ? (true as const) : undefined, createdAt: now, updatedAt: now, projectId: proj?.id,
      });
      st.topics![id] = rec;
      st.conversationToTopic![String(conv.id)] = id;
      return { topic: clone(rec), allTopics: S.listSortedTopics(st) };
    }, ctx);
    await this.#d.contextCompaction.align(conv.id, ctx);
    await this.ensureTopicWatched(id, conv, ctx);
    this.emitTopics(allTopics);
    return topic;
  }
  async patchTopic(id: string, patch: { title?: string; pinned?: boolean; archived?: boolean; targetDeviceId?: string | null }, ctx: Ctx = BG): Promise<Topic> {
    validateTargetDeviceInput(patch.targetDeviceId);
    const { updated, allTopics, staged, sqIds } = await this.#tx(async (tx) => {
      const st = await tx.doc(S.KuloStateDoc);
      S.ensureDefaultRootTopic(st, this.#d.settingsStore.getAgentName());
      const t = st.topics?.[id];
      if (!t || t.deletedAt) fail(404, "topic_not_found", "会话不存在或已删除。");
      if (patch.title?.trim()) {
        t.title = patch.title.trim().slice(0, 120);
        delete t.draft;
        cancelTitle(st, id);
      }
      if (patch.pinned !== undefined) t.pinned = Boolean(patch.pinned);
      let staged: P.TicketRecord[] = [];
      let sqIds: number[] = [];
      if (patch.archived !== undefined) {
        if ((t.master || t.id === "root") && patch.archived) throw new Error("默认主对话不可归档");
        t.archived = Boolean(patch.archived);
        if (t.archived) {
          staged = S.discardPendingTopicStagedTickets(st, id, Date.now());
          sqIds = await this.#offSq(tx, id, t.conversationId, "话题已归档");
        }
      }
      if (patch.targetDeviceId !== undefined) {
        const target = (patch.targetDeviceId ?? "").trim();
        const changed = target !== (t.targetDeviceId ?? "");
        if (t.projectId && (target || changed)) fail(409, "project_topic_device_locked", "项目会话已绑定项目所在设备，不能单独修改目标设备。");
        if (!t.projectId && changed) {
          assertTargetDeviceOnline(this.#d.envManager, target);
          if (await this.#busy(tx, t.conversationId)) fail(409, "target_device_busy", "请等待当前回复结束，再切换目标设备。");
          if (target) t.targetDeviceId = target;
          else delete t.targetDeviceId;
        }
      }
      t.updatedAt = Date.now();
      return { updated: clone(t), allTopics: S.listSortedTopics(st), staged, sqIds };
    }, ctx);
    await this.#abortSq(sqIds, ctx);
    if (staged.length) {
      await this.#discard(staged);
      this.#d.runtimeGates.resumeIfNotRecovering();
      await this.#d.runtimeGates.broadcastTickets(ctx);
    }
    this.emitTopics(allTopics);
    return updated;
  }
  async deleteTopic(id: string, ctx: Ctx = BG, opts: { stopTasks?: boolean } = {}): Promise<{ deleted: string; topics: Topic[] }> {
    if (id === "root") fail(400, "default_topic", "默认主对话不可删除。");
    const reason = "会话已删除";
    const { cid, sqIds, staged, hadUnf, changed: initChanged } = await this.#tx(async (tx) => {
      const st = await tx.doc(S.KuloStateDoc);
      const t = st.topics?.[id];
      if (!t || t.deletedAt) fail(404, "topic_not_found", "会话不存在或已删除。");
      if (t.master) fail(400, "default_topic", "默认主对话不可删除。");
      const unf = S.findBlockingTopicTickets(st, id, t.conversationId);
      if (unf.length && !opts.stopTasks) fail(409, "topic_tasks_running", "会话仍有进行中或待合入的任务，请停止或合并相关任务后删除。", { activeTickets: unf.map((x) => x.id) });
      const at = Date.now();
      Object.assign(t, { deletedAt: at, deletionId: randomUUID(), updatedAt: at });
      const sqIds = await this.#offSq(tx, id, t.conversationId, reason, at);
      cancelTitle(st, id);
      const projects = await tx.doc(KuloProjectsDoc);
      projects.cancellations ??= {};
      for (const tk of unf) {
        S.transitionTicketStatus(tk, "stopped", at);
        Object.assign(tk, { stoppedReason: reason, updatedAt: at, cleanupPending: true });
        projects.cancellations[tk.id] = compact({ projectId: tk.projectId, reason, requestedAt: at });
      }
      const s = S.closeSettledTicketsForDeletedTopic(st, id, at, t.conversationId);
      return { cid: t.conversationId, sqIds, staged: s.stagedToDiscard, hadUnf: unf.length > 0, changed: unf.length > 0 || s.closedCount > 0 };
    }, ctx);
    let changed = initChanged;
    await this.#abortSq(sqIds, ctx);
    await this.#d.projects.reconcileCancellations(ctx);
    if (hadUnf) {
      const s = await this.#tx(async (tx) => S.closeSettledTicketsForDeletedTopic(await tx.doc(S.KuloStateDoc), id, Date.now(), cid), ctx);
      staged.push(...s.stagedToDiscard);
      changed ||= s.closedCount > 0;
    }
    if (staged.length) await this.#discard(staged);
    await this.#closeBrowser(id);
    const wasWatched = this.#c.has(id);
    await this.unwatchTopic(id, ctx);
    const conv = !wasWatched ? await this.#conv(cid, ctx).catch(() => undefined) : undefined;
    if (conv) await abortConversationSafely(this.#d.harness, conv, ctx).catch(() => {});
    await this.#d.cleanup.onTopicDeleted?.(id, cid, ctx).catch(() => {});
    if (changed) await this.#d.runtimeGates.broadcastTickets(ctx);
    const topics = await this.listTopics(ctx);
    this.emitTopics(topics);
    return { deleted: id, topics };
  }
  async getTopicView(id = "root", ctx: Ctx = BG): Promise<TopicView> { return this.#view(await this.resolveWatchedTopic(id, ctx)); }
  async publishCurrentTopicView(id: string, publish: (v: TopicView) => void, ctx: Ctx = BG) {
    const [st, pr] = await Promise.all([this.#snap(ctx), this.#d.harness.snapshot(KuloProjectsDoc, ctx)]);
    if (this.#closed()) throw new Error("Hub is closed");
    const t = requireTopic(st, id);
    if (t.projectId) assertProjectBinding(pr, t.projectId);
    const c = this.#c.get(id);
    if (!c || Number(c.conversation.id) !== t.conversationId) fail(404, "topic_not_found", "会话不存在。");
    publish(this.#view(c));
  }
  #view(c: Cache): TopicView {
    return { topicId: c.topicId, conversationId: Number(c.conversation.id), messages: c.messages, historyBefore: this.getTopicHistoryBefore(c.topicId), live: c.live };
  }
  getTopicHistoryBefore(id: string) {
    const v = this.#c.get(id)?.watch.value;
    return v?.before != null && v.entries[0] ? Number(v.entries[0].id) : undefined;
  }
  async getTopicHistory(id: string, before: number, ctx: Ctx = BG) {
    if (!safeInt(before, 1)) throw Object.assign(new Error("历史位置无效。"), { status: 400 });
    const c = await this.resolveWatchedTopic(id, ctx);
    const page = await c.conversation.entries({ maxEntryId: (before - 1) as D.EntryId }, 120, undefined, ctx);
    const es = [...page.items].reverse();
    const cid = Number(c.conversation.id);
    return compact({ conversationId: cid, messages: await this.#d.projection.hydrateMessages(es, cid), beforeEntryId: page.next && es[0] ? Number(es[0].id) : undefined, hasMore: Boolean(page.next) });
  }
  #qsvc() {
    return (this.#qs ??= new ConversationQueries({
      redactionRevision: () => this.#d.connectionManager.redactionRevision,
      topics: async (ctx) => {
        const [st, pr] = await Promise.all([this.#snap(ctx), this.#d.harness.snapshot(KuloProjectsDoc, ctx)]);
        if (!st) return [];
        return S.listSortedTopics(st).filter((t) => {
          const p = t.projectId ? own(pr?.projects, t.projectId) : undefined;
          return S.isOrchestratorConversation(t.conversationId, st) && st.conversationToTopic?.[String(t.conversationId)] === t.id && (!t.projectId || (p != null && p.deletedAt == null));
        }).map((t) => ({ ...t, title: this.#red(t.title) }));
      },
      conversation: (id, ctx) => this.#conv(id, ctx),
      project: (es, id, ctx) => this.#d.projection.hydrateMessages(es, id, ctx),
      attachment: (assetId, cid) => {
        const r = this.#d.uploads.getUpload(assetId)?.record;
        if (!r || (r.ownerId != null && !r.referenceScopes?.includes(`conversation:${cid}`))) return;
        return redactCredentialData(this.#d.uploads.toChatAttachment(r), this.#red);
      },
    }));
  }
  searchConversations(i: P.ConversationSearchInput, ctx: Ctx = BG) { return this.#qsvc().search(i, ctx); }
  getTopicMessageWindow(id: string, msgId: number, ctx: Ctx = BG) { return this.#qsvc().messageWindow(id, msgId, ctx); }
  listTopicFiles(id: string, i: { cursor?: string; limit?: number } = {}, ctx: Ctx = BG) { return this.#qsvc().files(id, i, ctx); }
  async resolveWatchedTopic(id: string, ctx: Ctx): Promise<Cache> {
    const t = requireTopic(await this.#snap(ctx), id);
    const cur = this.#c.get(id);
    if (cur && Number(cur.conversation.id) === t.conversationId) {
      await this.#d.contextCompaction.align(cur.conversation.id, ctx);
      return cur;
    }
    if (cur) await this.#drop(id, cur);
    const conv = await this.#conv(t.conversationId, ctx);
    if (!conv) fail(500, "conversation_missing", "会话引用的对话记录不存在。");
    const cwd = t.projectId ? (await this.#d.projects.get(t.projectId, ctx)).workspaceDir : this.#d.orchestrator.mainWorkspaceDir;
    await conv.configure(this.#spec(id === "root", cwd), ctx);
    await this.#d.contextCompaction.align(conv.id, ctx);
    return this.ensureTopicWatched(id, conv, ctx);
  }
  async ensureTopicWatched(id: string, conv: D.Conversation, ctx: Ctx): Promise<Cache> {
    const cid = Number(conv.id);
    const cur = this.#c.get(id);
    if (cur && Number(cur.conversation.id) === cid) return cur;
    if (cur) await this.#drop(id, cur);
    const watch = await conv.watch(ctx, { min: 80, max: 160 });
    try {
      await repairHistoricalChatAttachments(this.#d.harness, this.#d.uploads, queuedChatEntries(watch.value).entries, cid, ctx);
      await this.#d.projection.hydrateMessages(watch.value.entries, cid);
      if (this.#closed()) throw new Error("Hub is closed");
    } catch (e) {
      await watch.stop();
      throw e;
    }
    const att = this.#c.get(id);
    if (att && Number(att.conversation.id) === cid) {
      await watch.stop();
      return att;
    }
    if (att) await this.#drop(id, att);
    const messages = this.#d.projection.projectTopicMessages(watch.value, cid);
    const live = this.#live(watch.value, cid, conv);
    const cache: Cache = {
      topicId: id, conversation: conv, watch, messages, live, notificationBaseline: createTopicNotificationBaseline(messages, live),
      lastEntriesRef: watch.value.entries, lastInboxRef: watch.value.docs["pi.inbox"],
      lastRedactionRevision: this.#d.connectionManager.redactionRevision, lastUploadRevision: this.#d.uploads.revision,
    };
    this.#c.set(id, cache);
    watch.start(async (call) => { if (call.kind === "value") this.refreshContent(cache, call.value, { allowMemoize: true }); });
    return cache;
  }
  async ensureTopicWatchedByConversation(cid: number, ctx: Ctx) {
    if (this.#closed()) return;
    const st = await this.#snap(ctx);
    const id = st?.conversationToTopic?.[String(cid)];
    const t = id ? st?.topics?.[id] : undefined;
    if (!id || !t || t.deletedAt) return;
    if (t.title) this.#tc.set(id, t.title);
    if (Number(this.#c.get(id)?.conversation.id) === cid) return;
    const conv = await this.#conv(cid, ctx);
    if (conv) await this.ensureTopicWatched(id, conv, ctx);
  }
  refreshContent(c: Cache, v = c.watch.value, opts?: { allowMemoize?: boolean }) {
    if (this.#closed() || this.#c.get(c.topicId) !== c) return;
    const { connectionManager: cm, uploads: up, projection: proj, runtimeGates: g } = this.#d;
    const cid = Number(c.conversation.id);
    const preRev = cm.redactionRevision;
    const inbox = v.docs["pi.inbox"];
    const wasBusy = c.live.busy;
    c.live = this.#live(v, cid, c.conversation);
    const reuse = Boolean(opts?.allowMemoize) && c.lastEntriesRef === v.entries && c.lastInboxRef === inbox
      && c.lastRedactionRevision === preRev && cm.redactionRevision === preRev && c.lastUploadRevision === up.revision;
    const messagesChanged = !reuse;
    const messages = reuse ? c.messages : proj.projectTopicMessages(v, cid);
    if (messagesChanged) Object.assign(c, { messages, lastEntriesRef: v.entries, lastInboxRef: inbox, lastRedactionRevision: cm.redactionRevision, lastUploadRevision: up.revision });
    if ((messagesChanged || wasBusy) && !c.live.busy && v.entries.some(D.CompactionEntry.is)) {
      void this.#d.contextCompaction.pruneCommittedBaseline(c.conversation.id, BG, false).catch(() => {});
    }
    const notif = detectMainSessionNotification({
      topicId: c.topicId, topicTitle: c.topicId === "root" ? undefined : this.#tc.get(c.topicId),
      previous: c.notificationBaseline, messages, live: c.live, deferReplyNotification: this.#d.hasPendingMediaRelay?.(cid) ?? false, redact: this.#red,
    });
    c.notificationBaseline = notif.next;
    const dec = notif.event && !g.isRecovering()
      ? (this.#d.decorateNotification ? this.#d.decorateNotification(notif.event, v.entries, c.notificationBaseline.lastVisibleAssistantId) : notif.event)
      : null;
    const needsMeta = messagesChanged || wasBusy !== c.live.busy || Boolean(dec);
    let preview = c.lastPreview;
    if (needsMeta) {
      const p = S.summarizeTopicPreview(messages);
      preview = isHealthTurn(v.entries) || dec?.privateContext ? { ...p, preview: HEALTH_SUMMARY } : p;
      c.lastPreview = preview;
      if (preview) this.#pc.set(c.topicId, preview);
    }
    if (wasBusy && !c.live.busy) {
      this.recordTopicActivity(c.topicId, preview, cid);
      this.#d.onTopicIdle?.(c.topicId, cid, c.live, v);
    }
    this.#d.voiceCalls.topicUpdated(c.topicId, messages, c.live);
    if (needsMeta || Boolean(c.live.runFailure)) this.#tt.observe(c.topicId, messages, c.live.busy || Boolean(c.live.runFailure));
    for (const l of this.#d.listeners) {
      l.onTopicView?.(c.topicId, messages, c.live, cid, { messagesChanged });
      if (c.topicId === "root") l.onRootView?.(messages, c.live);
      if (dec) l.onNotification?.(dec);
    }
  }
  recordTopicActivity(id: string, latestPreview?: Preview, expectedCid?: number) {
    const at = Date.now();
    const prev = this.#act.get(id);
    const run = (async () => {
      await prev;
      const topics = await this.#tx(async (tx) => {
        const st = await tx.doc(S.KuloStateDoc);
        const t = st.topics?.[id];
        if (!t || t.deletedAt || (expectedCid != null && t.conversationId !== expectedCid)) return;
        const touched = !t.master && t.id !== "root" && at > t.updatedAt;
        if (touched) t.updatedAt = at;
        return S.applyTopicPreview(t, latestPreview, at) || touched ? S.listSortedTopics(st) : undefined;
      }, BG);
      if (topics) this.emitTopics(topics);
    })().catch((e) => console.warn("[KuloTopicArchive] Could not record completed conversation activity", id, e))
      .finally(() => { if (this.#act.get(id) === run) this.#act.delete(id); });
    this.#act.set(id, run);
  }
  #enrich(topics: Topic[]) {
    return topics.map((t) => {
      const c = this.#pc.get(t.id);
      if (!c) return t;
      const diff = (t.lastMessageAt ?? 0) - (c.at ?? 0);
      if (t.lastMessagePreview && (diff > 0 || (diff === 0 && c.preview !== HEALTH_SUMMARY))) return t;
      return { ...t, lastMessagePreview: c.preview, ...(c.at ? { lastMessageAt: c.at } : {}) };
    });
  }
  emitTopics(topics: Topic[]) {
    const enriched = this.#enrich(topics);
    this.#tc.clear();
    for (const t of enriched) if (!t.deletedAt && t.title) this.#tc.set(t.id, t.title);
    for (const l of this.#d.listeners) l.onTopics?.(enriched);
  }
}
