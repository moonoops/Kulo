import { closeWorkspaceGroup } from "./workspace-watch.js";
import { watchWithFailureRecovery } from "./run-failure-stage.js";
import { isUtf8 } from "node:buffer";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { BACKGROUND_CONTEXT as BG, withCancel, type Context as Ctx } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import * as D from "@earendil-works/pi-durable";
import type { EnvManager } from "@kulo/env";
import * as P from "@kulo/protocol";
import { findReplyWakeAttribution, isNonToolCallAssistantEntry } from "./assistant-proactive-guard.js";
import { NEUTRAL_HEALTH_NOTIFICATION_SUMMARY_ZH as HEALTH_SUMMARY } from "./assistant-state.js";
import { HEALTH_PRIVATE_TOOL_NAMES as HEALTH_TOOLS, marksPrivateHealthTurn, startsTranscriptTurn } from "./builtin-memory-entries.js";
import { isErrCode, own, safeInt, sha256, vals } from "./capability-helpers.js";
import { startApiContext } from "./topic-api-handover.js";
import { assistantConflict, primaryAssistant, retainedAssistant, assistantFingerprint, validateTopicAssistant, isAssistantAvailable, checkAssistantModel, type CheckAssistantModel } from "./topic-assistant.js";
import { mainBrainWorkspace, resolveMainBrainScope } from "./main-brain-scope.js";
import { clientToExternalBinding } from "./main-brain-delta-sync.js";
import { chatProjectScope } from "./chat-project-scope.js";
import { PendingChatAttachmentsDoc, repairHistoricalChatAttachments } from "./chat-attachment-deliveries.js";
import { chatReceiptData, queuedChatEntries } from "./chat-submissions.js";
import type { KuloConnections } from "./connections.js";
import { abortConversationSafely } from "./conversation-abort.js";
import { ConversationQueries } from "./conversation-history.js";
import { compact, isRecord } from "./core/validation.js";
import { redactCredentialData } from "./credential-redaction.js";
import { entryTimestamp, threadPrivacyRevision, ThreadProjectionClock, type ProjectedThread, type HubMessageProjection } from "./hub-display-projection.js";
import type { HubRuntimeGates, LiveSettingsStore } from "./hub-kernel-ports.js";
import { KuloProjects, KuloProjectsDoc, ProjectError, assertProjectBinding, assertProjectDataPolicy } from "./projects.js";
import { TITLE_INSTRUCTIONS } from "./prompts/events-and-jobs.js";
import { ORCHESTRATOR_MAX_TURNS } from "./run-health-policy.js";
import { createTopicNotificationBaseline, detectMainSessionNotification, isWorkReply, type TopicNotificationBaseline } from "./session-notifications.js";
import { KuloSettingsDoc } from "./settings.js";
import { markMemoryDeletion } from "./summary-source-doc.js";
import { abortSideQuestionConversations, offlineSideQuestionsInTx } from "./side-questions.js";
import * as S from "./state.js";
import { cloneDurable as clone } from "./ticket-card-view.js";
import type { KuloUploadStore } from "./uploads.js";
import type { KuloVoiceCalls } from "./voice-calls.js";
import { WorkspaceCollaboration } from "./workspace-collaboration.js";
import { workspaceToolConfig } from "./workspace-context.js";
import { assertWorkspaceAgentEnabled } from "./workspace-system-agents.js";
import { childItems } from "./workspace-rules.js";

type Topic = P.TopicSummary;
type Msg = P.ChatDisplayItem;
type Live = P.LiveStreamState;
type State = S.KuloDurableState;
type Preview = S.TopicPreview;
function fail(s: number, c: string, m: string, d?: { activeTickets?: string[] }): never {
  throw new ProjectError(s, c, m, d);
}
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
export interface WatchedTopicCache extends ProjectedThread {
  topicId: string; conversation: D.Conversation; watch: D.ConversationWatch;
  notificationBaseline: TopicNotificationBaseline; lastPreview?: Preview;
}
export type TopicView = Pick<WatchedTopicCache, "topicId" | "messages" | "live" | "historyBefore"> & { conversationId: number } & P.ThreadProjectionFields;
export function requireTopic(st: Readonly<State> | undefined, id: string) {
  const t = own(st?.topics, id);
  if (t?.deletedAt) fail(404, "topic_deleted", "会话已删除。");
  if (!t) fail(404, "topic_not_found", "会话不存在。");
  return t;
}
function liveTopic(st: Readonly<State> | undefined, id: string) {
  const t = st?.topics?.[id];
  if (!t || t.deletedAt) fail(404, "topic_not_found", "会话不存在或已删除。");
  return t;
}
export interface TopicEventListener {
  onTopicView?: (id: string, m: Msg[], l: Live, cid?: number, o?: { messagesChanged?: boolean; projection?: P.ThreadProjectionFields; historyBefore?: number }) => void;
  onRootView?: (m: Msg[], l: Live) => void; onTopics?: (t: Topic[]) => void; onNotification?: (e: P.MainSessionNotificationEvent) => void;
}
export interface HubTopicManagerDeps {
  checkAssistantModel?: CheckAssistantModel;
  harness: D.Harness; settingsStore: LiveSettingsStore; envManager: Pick<EnvManager, "getEnvDescriptor"> & Partial<Pick<EnvManager, "requestExternalAgent" | "localEnvId">>;
  runtimeGates: Pick<HubRuntimeGates, "isClosed" | "isRecovering" | "isHandoverBarrierActive" | "resumeIfNotRecovering" | "broadcastTickets">;
  uploads: KuloUploadStore; projects: KuloProjects; connectionManager: Pick<KuloConnections, "redact" | "redactionRevision">;
  listeners: ReadonlySet<TopicEventListener>; voiceCalls: Pick<KuloVoiceCalls, "topicUpdated" | "recheckTargets">;
  contextCompaction: { isCompacting?: (cid: number) => boolean; pruneCommittedBaseline: (id: D.ConversationId, c: Ctx, f: boolean) => Promise<unknown> };
  onTopicIdle?: (id: string, cid: number, l: Live, v: D.ConversationView) => void;
  isMainBrainBusy?: (cid: number) => boolean; hasPendingMediaRelay?: (cid: number) => boolean; abortMainBrain?: (cid: number) => Promise<boolean>;
  quietDelivery: import("./quiet-delivery.js").HubQuietDelivery;
  markWakeNotified: (id: string) => void;
  decorateNotification?: (e: P.MainSessionNotificationEvent, es: readonly D.EntryRecord[], maxId: number) => P.MainSessionNotificationEvent | null;
  orchestrator: {
    resolveAgent: (assistant?: P.TopicAssistant) => { model: { provider: string; modelId: string }; thinkingLevel: P.BuiltinThinkingEffort };
    extensions: (r: boolean) => D.Extension[]; tools: (r: boolean) => D.ToolRegistration[]; mainWorkspaceDir: string;
  };
  completeBackgroundTitle: CompleteBackgroundTitle;
  projection: Partial<Pick<HubMessageProjection, "voiceReplies">> & {
    externalRun?: (cid: number) => { turnId?: string; cancelled?: boolean } | undefined;
    hydrateMessages: (es: readonly D.EntryRecord[], cid: number, c?: Ctx) => Promise<Msg[]>;
    projectTopicMessages: (v: D.ConversationView, cid: number) => Msg[]; projectTopicLiveState: (v: D.ConversationView, cid: number, c?: D.Conversation) => Live;
  };
  cleanup: {
    closeOrchestratorBrowserSession: (id: string) => Promise<void>; discardTicketStagedWorkspace: (t: P.TicketRecord) => Promise<unknown>;
    onParticipantsChanged?: (ctx: Ctx) => Promise<void>;
    onTopicDeleted?: (id: string, cid: number, c: Ctx) => Promise<void>;
  };
}
const cancelTitle = (st: State, id: string) => {
  const j = st.topicTitles?.[id];
  if (j?.status === "pending" || j?.status === "failed") j.status = "cancelled";
};
const cutoff = (days?: number) => Date.now() - (days ?? 7) * 86_400_000;

export class HubTopicManager {
  readonly collaboration: WorkspaceCollaboration;
  readonly #d: HubTopicManagerDeps;
  readonly #c = new Map<string, WatchedTopicCache>();
  readonly #clock = new ThreadProjectionClock();
  readonly #tc = new Map<string, string>();
  readonly #pc = new Map<string, Preview>();
  readonly #act = new Map<string, Promise<void>>();
  readonly #tt: KuloTopicTitles;
  #qs?: ConversationQueries;
  #tm: ReturnType<typeof setInterval> | null = null;
  #ar: Promise<Topic[]> | null = null;

  constructor(deps: HubTopicManagerDeps) {
    this.#d = deps;
    this.#tt = new KuloTopicTitles({
      harness: deps.harness, publish: (t) => this.emitTopics(t), redact: this.#red,
      completeBackgroundTitle: deps.completeBackgroundTitle,
    });
    this.collaboration = new WorkspaceCollaboration({
      harness: deps.harness, uploads: deps.uploads, redact: this.#red, checkAssistantModel: deps.checkAssistantModel,
      resolveAgent: deps.orchestrator.resolveAgent,
      busy: (tx, cid, st) => this.#workspaceBusy(tx, cid, st),
      configure: async (tx, cid, topic, cwd) => {
        await D.configure(tx, cid, this.#spec(topic.id === "root", cwd ?? deps.orchestrator.mainWorkspaceDir, topic.assistant, topic));
      },
      publish: async ctx => { await deps.cleanup.onParticipantsChanged?.(ctx); this.emitTopics(await this.listTopics(ctx)); },
      closeSideQuestions: (tx, id, cid, reason) => this.#offSq(tx, id, cid, reason),
      abortSideQuestions: (ids, ctx) => this.#abortSq(ids, ctx),
      abortNative: deps.abortMainBrain,
      recheckVoiceTargets: () => deps.voiceCalls.recheckTargets(),
    });
  }
  #red = (t: string) => this.#d.connectionManager.redact(t);
  #closed = () => this.#d.runtimeGates.isClosed();
  #tx = <T>(fn: (tx: D.Tx) => Promise<T>, ctx: Ctx) => this.#d.harness.commit(fn, ctx);
  #snap = (ctx: Ctx) => this.#d.harness.snapshot(S.KuloStateDoc, ctx);
  #conv = (cid: number, ctx: Ctx) => this.#d.harness.conversation(cid as D.ConversationId, ctx);
  #hyd = async (es: readonly D.EntryRecord[], cid: number, ctx?: Ctx) => redactHealth(await this.#d.projection.hydrateMessages(es, cid, ctx));
  #pMsg = (v: D.ConversationView, cid: number) => redactHealth(this.#d.projection.projectTopicMessages(v, cid));
  #live(v: D.ConversationView, cid: number, c: D.Conversation) {
    const l = this.#d.projection.projectTopicLiveState(v, cid, c);
    return redactCredentialData({ ...l, activeTools: l.activeTools.map((t) => HEALTH_TOOLS.has(t.name) ? { callId: t.callId, name: t.name, actionMeta: t.actionMeta } : t) }, this.#red);
  }
  #project(v: D.ConversationView, c: D.Conversation, prev?: WatchedTopicCache, memoize?: boolean) {
    const cid = Number(c.id);
    return this.#clock.project(v, {
      connectionManager: this.#d.connectionManager, uploads: this.#d.uploads, external: this.#d.projection.externalRun?.(cid),
      messages: () => this.#pMsg(v, cid), live: () => this.#live(v, cid, c),
    }, prev, memoize);
  }
  #offSq = (tx: D.Tx, id: string, cid: number, r: string, now = Date.now()) => offlineSideQuestionsInTx(tx, { topicId: id, conversationId: cid, reason: r, now, redact: this.#red });
  #abortSq = (ids: number[], ctx: Ctx) => (ids.length ? abortSideQuestionConversations(this.#d.harness, ids, ctx) : Promise.resolve());
  #spec = (r: boolean, cwd: string, assistant?: P.TopicAssistant, topic?: Topic) => ({
    ...this.#d.orchestrator.resolveAgent(assistant), extensions: this.#d.orchestrator.extensions(r),
    ...workspaceToolConfig(topic, this.#d.orchestrator.tools(r)), cwd, maxTurns: ORCHESTRATOR_MAX_TURNS,
  });
  async createMemberConversation(t: Topic, assistant: P.TopicAssistant, ctx: Ctx) {
    const cwd = t.projectId ? (await this.#d.projects.get(t.projectId, ctx)).workspaceDir : this.#d.orchestrator.mainWorkspaceDir;
    return this.#d.harness.createConversation({ ownership: { kind: "ownerless" }, agent: this.#spec(false, cwd, assistant, t) }, ctx);
  }
  async #drop(id: string, c: WatchedTopicCache, abortCtx?: Ctx) {
    if (abortCtx) {
      await abortConversationSafely(this.#d.harness, c.conversation, abortCtx);
      await c.watch.stop();
      return void this.#c.delete(id);
    }
    this.#c.delete(id);
    await c.watch.stop().catch(() => {});
  }
  async #matchOrDrop(id: string, cid: number) {
    const cur = this.#c.get(id);
    if (cur && Number(cur.conversation.id) === cid) return cur;
    if (cur) await this.#drop(id, cur);
  }
  async #busy(tx: D.Tx, cid: number, st?: State) {
    const [live, inbox] = await Promise.all([tx.doc(D.LiveDoc, cid as D.ConversationId), tx.doc(D.InboxDoc, cid as D.ConversationId)]);
    const queuedMembers = st?.workspaceReplies?.[String(cid)]?.remaining.length;
    return Boolean(Object.values(st?.workspaceRuns ?? {}).some(r => r.groupCid === cid && !r.failed)
      || live.run || inbox.items.length || st?.pausedChats?.[String(cid)]?.length
      || st?.workspaceInbox?.[String(cid)]?.length || (queuedMembers && !live.runFailure) || this.#d.isMainBrainBusy?.(cid));
  }
  async #workspaceBusy(tx: D.Tx, cid: number, st: State) {
    return Boolean(this.#d.contextCompaction.isCompacting?.(cid) || await this.#busy(tx, cid, st)
      || (await tx.doc(D.LiveDoc, cid as D.ConversationId)).compactions?.length
      || Object.values((await tx.doc(PendingChatAttachmentsDoc)).messages).some(d => d.conversationId === cid));
  }
  #canArch = (t: Topic, cut: number) => t.id !== "root" && t.collaboration?.kind !== "direct"
    && (t.collaboration?.kind !== "item" || t.collaboration.done)
    && !t.master && !t.deletedAt && !t.archived && t.updatedAt < cut && !this.#act.has(t.id) && !this.#c.get(t.id)?.live.busy;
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
  refreshTopic(id: string) { if (this.#c.has(id)) this.refreshContent(this.#c.get(id)!); }
  refreshTopicLive(id: string) { if (this.#c.has(id)) this.refreshContent(this.#c.get(id)!, this.#c.get(id)!.watch.value, { allowMemoize: true }); }
  refreshByConversation(cid: number) { for (const c of this.#c.values()) if (Number(c.conversation.id) === cid) this.refreshContent(c); }
  refreshAll() { for (const c of this.#c.values()) this.refreshContent(c); }
  async unwatchTopic(id: string, ctx: Ctx = BG) { if (this.#c.has(id)) await this.#drop(id, this.#c.get(id)!, ctx); }
  async unwatchDeletedTopics(st: Readonly<State> | undefined, ctx: Ctx = BG) {
    for (const [id, c] of this.#c) if (st?.topics?.[id]?.deletedAt) {
      await this.#d.cleanup.closeOrchestratorBrowserSession(id);
      await this.#drop(id, c, ctx);
    }
  }
  async replaceWatchedTopic(id: string, conv: D.Conversation, ctx: Ctx = BG): Promise<WatchedTopicCache> {
    await this.#matchOrDrop(id, Number(conv.id));
    this.#pc.delete(id);
    const cache = await this.ensureTopicWatched(id, conv, ctx);
    this.emitTopics(await this.listTopics(ctx));
    this.refreshContent(cache);
    return cache;
  }
  async listTopics(ctx: Ctx = BG): Promise<Topic[]> {
    const st = await this.#snap(ctx);
    if (!st) return [];
    const topics = S.listSortedTopics(st);
    const pr = topics.some((t) => t.projectId) ? await this.#d.harness.snapshot(KuloProjectsDoc, ctx) : undefined;
    return this.#enrich(topics.filter((t) => !t.projectId || own(pr?.projects, t.projectId)?.dataPolicy === undefined));
  }
  async archiveInactiveTopics(ctx: Ctx = BG): Promise<Topic[]> {
    if (this.#closed()) return [];
    if (this.#ar) return this.#ar;
    const run = this.#archiveRun(ctx);
    this.#ar = run;
    try { return await run; }
    finally { if (this.#ar === run) this.#ar = null; }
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
      for (const t of vals(st.topics)) {
        if (t.collaboration?.parentId && !t.archived && !t.deletedAt) prot.add(`t:${t.collaboration.parentId}`);
      }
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
        if (t.collaboration) t.collaboration.revision++;
        closeWorkspaceGroup(st, t.conversationId);
        archived.push(clone(t));
        sqIds.push(...(await this.#offSq(tx, t.id, t.conversationId, "话题已自动归档")));
      }
      return { archived, allTopics: archived.length ? S.listSortedTopics(st) : [], sqIds };
    }, ctx);
    await this.#abortSq(sqIds, ctx);
    if (archived.length) {
      for (const t of archived) await this.#d.cleanup.closeOrchestratorBrowserSession(t.id);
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
      const cfg = await tx.doc(KuloSettingsDoc);
      const assistant = primaryAssistant(st, cfg);
      if (assistant && !assistant.mainBrain) await D.configure(tx, conv.id, this.#d.orchestrator.resolveAgent(assistant));
      const clean = title?.trim();
      const rec: Topic = compact({
        id, conversationId: conv.id as number, title: clean || "新对话", assistant,
        draft: !clean || opts?.draft ? (true as const) : undefined, createdAt: now, updatedAt: now, projectId: proj?.id,
      });
      st.topics![id] = rec;
      st.conversationToTopic![String(conv.id)] = id;
      return { topic: clone(rec), allTopics: S.listSortedTopics(st) };
    }, ctx);
    await this.ensureTopicWatched(id, conv, ctx);
    this.emitTopics(allTopics);
    return topic;
  }
  async changeAssistant(id: string, patch: P.TopicAssistantChange, ctx: Ctx = BG) {
    const env = this.#d.envManager;
    const check = async (tx: D.Tx) => {
      const st = await tx.doc(S.KuloStateDoc);
      const topic = liveTopic(st, id);
      const legacy = retainedAssistant(topic.collaboration, "kulo")?.mainBrain;
      const root = topic.id === "root" && topic.collaboration?.kind === "direct" && topic.collaboration.members[0] === "kulo";
      if (topic.collaboration && !root && (!legacy || P.isKuloMainBrainProvider(legacy.provider))) {
        fail(409, "workspace_agent_managed", "请在 Agent 设置中更换模型。");
      }
      const cid = topic.conversationId;
      if (cid !== patch.expectedConversationId || (topic.assistantRevision ?? 0) !== patch.expectedAssistantRevision) throw assistantConflict();
      if (topic.archived) fail(409, "topic_archived", "请先还原话题，再切换 AI。");
      const projectScope = await chatProjectScope(tx, topic);
      if (await this.#workspaceBusy(tx, cid, st)) {
        fail(409, "topic_assistant_busy", "请等待当前回复结束，或停止后再切换 AI。");
      }
      const cfg = await tx.doc(KuloSettingsDoc);
      const available = await checkAssistantModel(patch.assistant, this.#d.checkAssistantModel);
      const assistant = validateTopicAssistant(patch.assistant, cfg, available);
      const mb = assistant.mainBrain, client = mb?.clientId ? cfg.externalClients?.[mb.clientId] : undefined;
      const device = client && env.getEnvDescriptor(client.envId);
      if (!isAssistantAvailable(assistant, cfg, device ? [device] : [], available)) fail(409, "topic_assistant_unavailable", "所选 AI 暂不可用，请检查设备和连接。");
      const token = JSON.stringify([projectScope, topic.targetDeviceId, cfg.revisions.model,
        client && mb && assistantFingerprint(client, mb), client?.verifiedAt]);
      return { st, topic, assistant, client, token, projectScope };
    };
    const first = await this.#tx(async tx => {
      const { topic, assistant, client, token } = await check(tx);
      return clone(compact({ topic, assistant, client, token }));
    }, ctx);
    const { client, assistant: { mainBrain: mb } } = first;
    if (mb && client) {
      if (first.topic.projectId) {
        const scope = resolveMainBrainScope(first.topic, first.topic.conversationId, await this.#d.projects.list(ctx));
        mainBrainWorkspace(scope, mb.posture === "federated_os", env.getEnvDescriptor(client.envId), env.localEnvId ?? "");
      }
      const unavailable = () => fail(409, "topic_assistant_probe_failed", "无法确认所选 AI 可用，已保留原选择。请检查连接后重试。");
      const result = await env.requestExternalAgent?.(client.envId, {
        operation: "probe", binding: clientToExternalBinding(client), modelId: mb.modelId,
      }).catch(unavailable);
      const info = result?.type === "detection" ? result.detection : undefined;
      if (!info || !info.installed || info.authenticated === false || info.error || info.kind !== client.kind
        || (client.version && info.version !== client.version) || (client.accountRef && info.accountRef !== client.accountRef)
        || (client.executable && info.executable !== client.executable) || !info.models?.some(m => m.id === mb.modelId)
        || (client.kind === "codex" && !info.capabilities?.mainBrain)) unavailable();
    }
    const result = await this.#tx(async tx => {
      const { st, topic, assistant, token, projectScope } = await check(tx);
      if (first.token !== token) throw assistantConflict();
      const prior = topic.assistant;
      topic.assistant = assistant;
      if (topic.id !== "root" && topic.collaboration) topic.collaboration.legacyAssistant = clone(assistant);
      topic.assistantRevision = (topic.assistantRevision ?? 0) + 1;
      topic.updatedAt = Date.now();
      const rootAgent = topic.id === "root" && st.workspaceAgents?.kulo;
      if (rootAgent) {
        rootAgent.assistant = clone(assistant);
        rootAgent.revision++;
        if (!isDeepStrictEqual(prior && clone(prior), assistant)) rootAgent.bindingRevision = (rootAgent.bindingRevision ?? 1) + 1;
      }
      const updates = rootAgent ? await this.collaboration.syncFollowingAgents(tx) : [];
      if (!assistant.mainBrain) {
        if (prior?.mainBrain || prior?.defaultProvider !== assistant.defaultProvider || prior?.defaultModel !== assistant.defaultModel) {
          await startApiContext(tx, topic.conversationId, projectScope);
        }
        await D.configure(tx, topic.conversationId as D.ConversationId, this.#d.orchestrator.resolveAgent(assistant));
      }
      return { topic: clone(topic), all: S.listSortedTopics(st), updates };
    }, ctx);
    await this.collaboration.publishSystemAgentChanges(result.updates);
    this.emitTopics(result.all);
    return result.topic;
  }
  async patchTopic(id: string, patch: { title?: string; pinned?: boolean; archived?: boolean; targetDeviceId?: string | null }, ctx: Ctx = BG): Promise<Topic> {
    validateTargetDeviceInput(patch.targetDeviceId);
    const { updated, allTopics, staged, sqIds } = await this.#tx(async (tx) => {
      const st = await tx.doc(S.KuloStateDoc);
      S.ensureDefaultRootTopic(st, this.#d.settingsStore.getAgentName());
      const t = liveTopic(st, id);
      if (t.collaboration?.kind === "direct") assertWorkspaceAgentEnabled(st, t.collaboration.members[0]);
      if (t.collaboration?.kind === "direct" && (patch.title !== undefined || patch.archived)) {
        fail(409, "workspace_direct_managed", "请在 Agent 设置中管理该会话。");
      }
      if (patch.title?.trim()) {
        t.title = patch.title.trim().slice(0, 120);
        if (t.collaboration) t.collaboration.revision++;
        delete t.draft;
        cancelTitle(st, id);
      }
      if (patch.pinned !== undefined) t.pinned = Boolean(patch.pinned);
      let staged: P.TicketRecord[] = [];
      let sqIds: number[] = [];
      if (patch.archived !== undefined) {
        if ((t.master || t.id === "root") && patch.archived) throw new Error("默认主对话不可归档");
        const parentId = t.collaboration?.parentId;
        if (parentId && !patch.archived && liveTopic(st, parentId).archived) {
          fail(409, "parent_archived", "请先还原所属话题。");
        }
        const children = childItems(st, id).filter(c => patch.archived ? !c.archived : c.collaboration?.archivedWithParent);
        for (const row of [t, ...children]) {
          if (row.collaboration && patch.archived && (await this.#workspaceBusy(tx, row.conversationId, st)
              || S.findBlockingTopicTickets(st, row.id, row.conversationId).length)) {
            fail(409, "collaboration_busy", "请等待相关对话和任务结束后再归档。");
          }
          row.archived = Boolean(patch.archived);
          if (row.collaboration) {
            if (row.id !== id && row.archived) row.collaboration.archivedWithParent = true;
            else delete row.collaboration.archivedWithParent;
            row.collaboration.revision++;
            row.updatedAt = Date.now();
          }
          if (row.archived) {
            closeWorkspaceGroup(st, row.conversationId);
            staged.push(...S.discardPendingTopicStagedTickets(st, row.id, Date.now()));
            sqIds.push(...await this.#offSq(tx, row.id, row.conversationId, "话题已归档"));
          }
        }
      }
      if (patch.targetDeviceId !== undefined) {
        const target = (patch.targetDeviceId ?? "").trim();
        const changed = target !== (t.targetDeviceId ?? "");
        if (t.projectId && (target || changed)) fail(409, "project_topic_device_locked", "会话已绑定目录所在设备，不能单独修改目标设备。");
        if (!t.projectId && changed) {
          assertTargetDeviceOnline(this.#d.envManager, target);
          if (await this.#busy(tx, t.conversationId, st)) fail(409, "target_device_busy", "请等待当前回复结束，再切换目标设备。");
          if (target) t.targetDeviceId = target;
          else delete t.targetDeviceId;
        }
      }
      t.updatedAt = Date.now();
      return { updated: clone(t), allTopics: S.listSortedTopics(st), staged, sqIds };
    }, ctx);
    await this.#abortSq(sqIds, ctx);
    if (staged.length) {
      await Promise.allSettled(staged.map((t) => this.#d.cleanup.discardTicketStagedWorkspace(t)));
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
      const t = liveTopic(st, id);
      if (t.master) fail(400, "default_topic", "默认主对话不可删除。");
      if (t.collaboration?.kind === "direct") fail(409, "workspace_direct_managed", "请在 Agent 设置中管理该会话。");
      if (childItems(st, id).length) fail(409, "topic_has_items", "请先删除该话题下的事项。");
      closeWorkspaceGroup(st, t.conversationId);
      const unf = S.findBlockingTopicTickets(st, id, t.conversationId);
      if (unf.length && !opts.stopTasks) fail(409, "topic_tasks_running", "会话仍有进行中或待合入的任务，请停止或合并相关任务后删除。", { activeTickets: unf.map((x) => x.id) });
      const at = Date.now();
      Object.assign(t, { deletedAt: at, deletionId: randomUUID(), updatedAt: at });
      await markMemoryDeletion(tx, { id: t.deletionId!, kind: "topic", targetId: id, conversationIds: [t.conversationId], createdAt: at });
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
    if (staged.length) await Promise.allSettled(staged.map((t) => this.#d.cleanup.discardTicketStagedWorkspace(t)));
    await this.#d.cleanup.closeOrchestratorBrowserSession(id);
    const wasWatched = this.#c.has(id);
    await this.unwatchTopic(id, ctx);
    const conv = !wasWatched ? await this.#conv(cid, ctx).catch(() => undefined) : undefined;
    if (conv) await abortConversationSafely(this.#d.harness, conv, ctx).catch(() => {});
    await this.#d.cleanup.onTopicDeleted?.(id, cid, ctx);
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
  #view(c: WatchedTopicCache): TopicView {
    if (c.lastPrivacyRevision !== threadPrivacyRevision(this.#d) || c.lastUploadRevision !== this.#d.uploads.revision) this.refreshContent(c);
    return { ...c.projection, topicId: c.topicId, conversationId: Number(c.conversation.id), messages: c.messages, historyBefore: c.historyBefore, live: c.live };
  }
  getTopicHistoryBefore(id: string) { return this.#c.get(id)?.historyBefore; }
  async #page<T extends { conversationId?: number; messages: Msg[] }>(id: string, read: () => Promise<T>) {
    const c = this.#c.get(id);
    if (c) this.#view(c);
    const projection = c?.projection;
    const redaction = threadPrivacyRevision(this.#d);
    const page = await read();
    if (redaction !== threadPrivacyRevision(this.#d) || (c && (this.#c.get(id) !== c ||
      c.projection.privacyRevision !== projection?.privacyRevision || page.conversationId !== Number(c.conversation.id)))) {
      fail(409, "conversation_query_changed", "会话已更新，请重新获取。");
    }
    return this.#clock.page(page, redaction, projection);
  }
  async getTopicHistory(id: string, before: number, ctx: Ctx = BG) {
    if (!safeInt(before, 1)) throw Object.assign(new Error("历史位置无效。"), { status: 400 });
    const c = await this.resolveWatchedTopic(id, ctx);
    return this.#page(id, async () => {
      const page = await c.conversation.entries({ maxEntryId: (before - 1) as D.EntryId }, 120, undefined, ctx);
      const es = [...page.items].reverse(), cid = Number(c.conversation.id);
      return compact({ conversationId: cid, messages: await this.#hyd(es, cid), beforeEntryId: page.next && es[0] ? Number(es[0].id) : undefined, hasMore: Boolean(page.next) });
    });
  }
  #qsvc() {
    return (this.#qs ??= new ConversationQueries({
      redactionRevision: () => threadPrivacyRevision(this.#d),
      topics: async (ctx) => {
        const [st, pr] = await Promise.all([this.#snap(ctx), this.#d.harness.snapshot(KuloProjectsDoc, ctx)]);
        if (!st) return [];
        return S.listSortedTopics(st).filter((t) => {
          const p = t.projectId ? own(pr?.projects, t.projectId) : undefined;
          return S.isOrchestratorConversation(t.conversationId, st) && st.conversationToTopic?.[String(t.conversationId)] === t.id
            && (!t.projectId || (p != null && p.deletedAt == null && p.dataPolicy === undefined));
        }).map((t) => ({ ...t, title: this.#red(t.title) }));
      },
      conversation: (id, ctx) => this.#conv(id, ctx),
      project: (es, id, ctx) => this.#hyd(es, id, ctx),
      attachment: (assetId, cid) => {
        const r = this.#d.uploads.getUpload(assetId)?.record;
        return !r || (r.ownerId != null && !r.referenceScopes?.includes(`conversation:${cid}`)) ? undefined : redactCredentialData(this.#d.uploads.toChatAttachment(r), this.#red);
      },
      attachmentText: (asset, cid) => {
        const loaded = this.#d.uploads.getUpload(asset.id);
        const r = loaded?.record;
        if (!loaded || !r?.referenceScopes?.includes(`conversation:${cid}`) || r.kind !== "file"
          || r.mimeType !== asset.mimeType || r.size !== asset.size || r.presentation != null) return;
        try {
          const bytes = this.#d.uploads.readUploadBytes(loaded);
          if (!isUtf8(bytes) || bytes.includes(0) || (r.sha256 && sha256(bytes) !== r.sha256)) return;
          return this.#red(bytes.toString("utf8"));
        } catch (e) {
          if (!isErrCode(e, "ENOENT", "EACCES", "EPERM", "ELOOP", "ESTALE")) throw e;
          return undefined;
        }
      },
    }));
  }
  searchConversations(i: P.ConversationSearchInput, ctx: Ctx = BG) { return this.#qsvc().search(i, ctx); }
  getTopicMessageWindow(id: string, msgId: number, ctx: Ctx = BG) { return this.#page(id, () => this.#qsvc().messageWindow(id, msgId, ctx)); }
  listTopicFiles(id: string, i: { cursor?: string; limit?: number } = {}, ctx: Ctx = BG) { return this.#qsvc().files(id, i, ctx); }
  async resolveWatchedTopic(id: string, ctx: Ctx): Promise<WatchedTopicCache> {
    const t = requireTopic(await this.#snap(ctx), id);
    if (t.projectId) assertProjectDataPolicy((await this.#d.harness.snapshot(KuloProjectsDoc, ctx))?.projects[t.projectId]?.dataPolicy);
    const cur = await this.#matchOrDrop(id, t.conversationId);
    if (cur) return cur;
    const conv = await this.#conv(t.conversationId, ctx);
    if (!conv) fail(500, "conversation_missing", "会话引用的对话记录不存在。");
    const cwd = t.projectId ? (await this.#d.projects.get(t.projectId, ctx)).workspaceDir : this.#d.orchestrator.mainWorkspaceDir;
    await conv.configure(this.#spec(id === "root", cwd, t.assistant, t), ctx);
    return this.ensureTopicWatched(id, conv, ctx);
  }
  async ensureTopicWatched(id: string, conv: D.Conversation, ctx: Ctx): Promise<WatchedTopicCache> {
    const cid = Number(conv.id);
    const cur = await this.#matchOrDrop(id, cid);
    if (cur) return cur;
    const watch = await watchWithFailureRecovery(this.#d.harness, conv, ctx);
    try {
      await repairHistoricalChatAttachments(this.#d.harness, this.#d.uploads, queuedChatEntries(watch.value).entries, cid, ctx);
      await this.#hyd(watch.value.entries, cid);
      if (this.#closed()) throw new Error("Hub is closed");
    } catch (e) {
      await watch.stop();
      throw e;
    }
    const att = await this.#matchOrDrop(id, cid);
    if (att) {
      await watch.stop();
      return att;
    }
    const initial = this.#project(watch.value, conv);
    const cache: WatchedTopicCache = {
      topicId: id, conversation: conv, watch, ...initial, notificationBaseline: createTopicNotificationBaseline(initial.messages, initial.live),
    };
    this.#c.set(id, cache);
    watch.start(async (call) => void (call.kind === "value" && this.refreshContent(cache, call.value, { allowMemoize: true })));
    return cache;
  }
  async ensureTopicWatchedByConversation(cid: number, ctx: Ctx) {
    if (this.#closed()) return;
    const st = await this.#snap(ctx);
    const id = st?.conversationToTopic?.[String(cid)];
    const t = id ? st?.topics?.[id] : undefined;
    if (!id || !t || t.deletedAt || st?.workspaceLanes?.[String(cid)]) return;
    if (t.title) this.#tc.set(id, t.title);
    if (Number(this.#c.get(id)?.conversation.id) === cid) return;
    const conv = await this.#conv(cid, ctx);
    if (conv) await this.ensureTopicWatched(id, conv, ctx);
  }
  refreshContent(c: WatchedTopicCache, v = c.watch.value, opts?: { allowMemoize?: boolean }) {
    if (this.#closed() || this.#c.get(c.topicId) !== c) return;
    const { runtimeGates: g } = this.#d;
    const cid = Number(c.conversation.id);
    const wasBusy = c.live.busy;
    const next = this.#project(v, c.conversation, c, opts?.allowMemoize);
    const messagesChanged = c.messages !== next.messages || c.projection.messagesRevision !== next.projection.messagesRevision;
    const { messages, live, projection, historyBefore } = next;
    Object.assign(c, next);
    if ((messagesChanged || wasBusy) && !c.live.busy && v.entries.some(D.CompactionEntry.is)) {
      void this.#d.contextCompaction.pruneCommittedBaseline(c.conversation.id, BG, false).catch(() => {});
    }
    const notif = detectMainSessionNotification({
      topicId: c.topicId, topicTitle: c.topicId === "root" ? undefined : this.#tc.get(c.topicId),
      previous: c.notificationBaseline, messages, live: c.live, deferReplyNotification: this.#d.hasPendingMediaRelay?.(cid) ?? false, redact: this.#red,
      isToolStep: id => { const e = v.entries.findLast(row => +row.id === id); return !!e && D.AssistantEntry.is(e) && !isNonToolCallAssistantEntry(e); },
    });
    c.notificationBaseline = notif.next;
    const dec = notif.event && !g.isRecovering()
      ? (this.#d.decorateNotification ? this.#d.decorateNotification(notif.event, v.entries, notif.replyEntryId ?? c.notificationBaseline.lastVisibleAssistantId) : notif.event)
      : null;
    const needsMeta = messagesChanged || wasBusy !== c.live.busy || Boolean(dec);
    let preview = c.lastPreview;
    if (needsMeta) {
      const p = S.summarizeTopicPreview(messages);
      preview = isHealthTurn(v.entries) || dec?.privateContext ? { ...p, preview: HEALTH_SUMMARY } : p;
      c.lastPreview = preview;
      if (preview) this.#pc.set(c.topicId, preview);
    }
    if (!c.live.busy && (wasBusy || (messagesChanged && messages.at(-1)?.voiceSummary))) {
      this.recordTopicActivity(c.topicId, preview, cid);
      if (wasBusy) this.#d.onTopicIdle?.(c.topicId, cid, c.live, v);
    }
    this.#d.voiceCalls.topicUpdated(c.topicId, messages, c.live, cid, () => this.#d.projection.voiceReplies?.(v, cid) ?? []);
    if (needsMeta || Boolean(c.live.runFailure)) this.#tt.observe(c.topicId, messages, c.live.busy || Boolean(c.live.runFailure));
    for (const l of this.#d.listeners) {
      l.onTopicView?.(c.topicId, messages, live, cid, { messagesChanged, projection, historyBefore });
      if (c.topicId === "root") l.onRootView?.(messages, live);
    }
    if (!dec) return;
    const targetId = notif.event?.kind === "reply_completed" ? notif.replyEntryId ?? c.notificationBaseline.lastVisibleAssistantId : Number(v.entries.at(-1)?.id ?? 0);
    const attr = (notif.event?.kind === "reply_completed" || notif.event?.kind === "run_failed") ? findReplyWakeAttribution(v.entries, targetId) : null;
    const auto = !!attr && !attr.hasNewerUserInput;
    const reference = notif.decisionCardId ?? targetId;
    const formal = auto || dec.kind !== "reply_completed" || isWorkReply(messages, targetId);
    const wakeId = auto && attr?.wake.data.wakeId;
    void this.#d.quietDelivery.session(dec, reference, formal, auto, wakeId ? () => this.#d.markWakeNotified(wakeId) : undefined);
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
      if (c.lastAssistantMessageAt !== undefined && c.lastAssistantMessageAt > (t.lastAssistantMessageAt ?? -1))
        t = { ...t, lastAssistantMessageAt: c.lastAssistantMessageAt };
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

export { TITLE_INSTRUCTIONS };
const GREET = /^(?:你好|您好|嗨|哈{1,4}|在吗|测试|hello|hi|hey)[\s\p{P}\p{S}]*$/iu;
const BAD_TITLE = "Invalid title response";
type TitleFail = NonNullable<S.TopicTitleJob["failure"]>;
class TitleError extends Error {
  constructor(readonly failure: TitleFail) { super(failure.message); }
}
export function createTopicTitleJob(raw: string, atts: string[], fb: string, o?: { localOnly?: boolean }): S.TopicTitleJob | undefined {
  const t = raw.trim();
  if (!(/\p{L}/u.test(t) && Array.from(t).length >= 3 && !GREET.test(t)) && !atts.length) return;
  return compact({ status: "pending" as const, fallbackTitle: fb, userText: t.slice(0, 4000), attachmentNames: atts.slice(0, 20).map((n) => n.slice(0, 240)), localOnly: o?.localOnly ? (true as const) : undefined });
}
export function parseTopicTitle(raw: string): string | null {
  const r: unknown = JSON.parse(raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, ""));
  if (!isRecord(r) || !("title" in r) || (r.title !== null && typeof r.title !== "string")) throw new Error(BAD_TITLE);
  if (r.title === null) return null;
  const t = r.title.trim();
  if (!t || Array.from(t).length > 48 || /[\r\n\u0000-\u001f\u007f]/.test(t)) throw new Error(BAD_TITLE);
  return t;
}
export function titleGenerationFailure(e: unknown): TitleFail {
  if (e instanceof TitleError) return e.failure;
  if (isErrCode(e, "assistant_model_thinking_configuration")) return { code: "thinking_configuration", message: "Provider rejected the model thinking configuration." };
  if (isErrCode(e, "assistant_model_request_failed")) return { code: "provider_error", message: "Provider rejected the title request." };
  return e instanceof SyntaxError || (e instanceof Error && e.message === BAD_TITLE)
    ? { code: "invalid_response", message: "Title response was not valid bounded JSON." }
    : { code: "generation_error", message: "Title generation did not complete." };
}
export function completedTopicTitle(status: string, m: AssistantMessage | undefined): string | null {
  if (m?.stopReason === "error") {
    throw new TitleError(/thinking (?:budget|level)|thinkingBudget|thinkingLevel/i.test(m.errorMessage ?? "")
      ? { code: "thinking_configuration", message: "Provider rejected the model thinking configuration." }
      : { code: "provider_error", message: "Provider rejected the title request." });
  }
  if (status !== "done" || m?.stopReason !== "stop") throw new Error("Title generation did not complete");
  return parseTopicTitle(m.content.filter((b) => b.type === "text").map((b) => b.text).join(""));
}
export type CompleteBackgroundTitle = (input: {
  systemPrompt: string; userContent: string; maxTokens: number; signal?: AbortSignal; localOnly?: boolean;
}) => Promise<string>;
export async function generateBackgroundTitle(
  host: { harness: D.Harness; completeBackgroundTitle: CompleteBackgroundTitle },
  job: Pick<S.TopicTitleJob, "conversationId" | "localOnly">, systemPrompt: string, userContent: string, ctx: Ctx,
) {
  // A legacy job can already have a finished answer. Never resubmit it to its old conversation's model.
  if (job.conversationId != null) {
    const conv = await host.harness.conversation(job.conversationId as D.ConversationId, ctx);
    const message = (await conv?.entries({}, 8, undefined, ctx))?.items.find(D.AssistantEntry.is)?.model?.[0];
    if (message?.role === "assistant") return completedTopicTitle("done", message);
  }
  try {
    const raw = await host.completeBackgroundTitle({ systemPrompt, userContent, maxTokens: 160, signal: ctx.abortSignal, localOnly: job.localOnly });
    return parseTopicTitle(raw);
  } catch (error) {
    if (isErrCode(error, "assistant_model_disabled")) return undefined;
    throw error;
  }
}
export function retryFailedTopicTitle(j: Pick<S.TopicTitleJob, "retryCount" | "failure" | "conversationId"> & { status: string }) {
  if (j.status !== "failed" || (j.retryCount ?? 0) >= 1 || j.failure?.code === "invalid_response") return;
  Object.assign(j, { status: "pending", retryCount: (j.retryCount ?? 0) + 1 });
  delete j.conversationId;
  delete j.failure;
}
const titleEligible = (st: Readonly<State> | undefined, id: string, reqP = true) => {
  const t = st?.topics?.[id];
  const j = st?.topicTitles?.[id];
  return Boolean(t && !t.deletedAt && !t.master && j && t.title === j.fallbackTitle && (!reqP || j.status === "pending"));
};
interface TopicTitleHost extends Pick<HubTopicManagerDeps, "harness" | "completeBackgroundTitle"> {
  publish: (ts: Topic[]) => void; redact?: (t: string) => string;
}
export class KuloTopicTitles {
  readonly #h: TopicTitleHost;
  readonly #pend = new Set<string>();
  readonly #act = new Map<string, Promise<void>>();
  readonly #life = withCancel(BG);
  #closed = false;
  constructor(h: TopicTitleHost) { this.#h = h; }
  track(id: string) { this.#pend.add(id); }
  #tx = <T>(fn: (st: State) => T) => this.#h.harness.commit(async (tx) => fn(await tx.doc(S.KuloStateDoc)), this.#life.context);
  async start(): Promise<string[]> {
    await this.#tx((st) => {
      for (const [id, j] of Object.entries(st.topicTitles ?? {})) if (titleEligible(st, id, false)) retryFailedTopicTitle(j);
    });
    const st = await this.#h.harness.snapshot(S.KuloStateDoc, this.#life.context);
    const ids = Object.keys(st?.topicTitles ?? {}).filter((id) => titleEligible(st, id));
    for (const id of ids) {
      this.track(id);
      if (st?.topicTitles?.[id]?.assistantText != null) this.#queue(id);
    }
    return ids.filter((id) => st?.topicTitles?.[id]?.assistantText == null);
  }
  observe(id: string, msgs: readonly Msg[], busy: boolean) {
    if (this.#closed || busy || !this.#pend.has(id)) return;
    const reply = msgs.find((m) => m.role === "assistant" && m.text.trim());
    if (reply) this.#queue(id, reply.text);
  }
  #queue(id: string, reply?: string) {
    if (this.#closed || this.#act.has(id)) return;
    const run = this.#gen(id, reply).catch(async (e: unknown) => {
      if (this.#closed) return;
      const f = titleGenerationFailure(e);
      await this.#finish(id, "failed", undefined, f);
      console.warn("[KuloTopicTitle]", id, f.code, f.message);
    }).catch((e: unknown) => {
      if (!this.#closed) console.error("[KuloTopicTitle] Could not persist generation outcome", id, e instanceof Error ? e.name : "error");
    }).finally(() => this.#act.delete(id));
    this.#act.set(id, run);
  }
  async #gen(id: string, reply?: string) {
    const ctx = this.#life.context;
    const job = await this.#tx((st) => {
      if (!titleEligible(st, id)) return;
      const cur = st.topicTitles![id]!;
      if (cur.assistantText == null && reply == null) return;
      cur.assistantText ??= reply!.slice(0, 4000);
      return clone(cur);
    });
    if (!job) return void this.#pend.delete(id);
    const uc = JSON.stringify({ user: job.userText, attachments: job.attachmentNames, assistant: job.assistantText });
    const title = await generateBackgroundTitle(this.#h, job, TITLE_INSTRUCTIONS, uc, ctx);
    if (!this.#closed) await this.#finish(id, title === undefined ? "cancelled" : "done", title);
  }
  async #finish(id: string, status: "done" | "failed" | "cancelled", title?: string | null, failure?: TitleFail) {
    const ts = await this.#tx((st) => {
      const j = st.topicTitles?.[id];
      if (!j || j.status !== "pending") return;
      if (!titleEligible(st, id)) {
        j.status = "cancelled";
        return;
      }
      j.status = status;
      if (failure) j.failure = failure;
      const safe = title ? (this.#h.redact ? this.#h.redact(title).trim() : title) : undefined;
      if (!safe) return;
      st.topics![id]!.title = safe;
      return S.listSortedTopics(st);
    });
    this.#pend.delete(id);
    if (ts) this.#h.publish(ts);
  }
  async close() {
    this.#closed = true;
    this.#life.cancel();
    await Promise.allSettled(this.#act.values());
    this.#pend.clear();
  }
}
