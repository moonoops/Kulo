import { randomUUID } from "node:crypto";
import path from "node:path";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { canonicalExecutionPath } from "@kulo/env";
import type * as P from "@kulo/protocol";
import { AssistantDoc } from "./assistant-state.js";
import type { ChatMessageSource } from "./chat-submissions.js";
import { migrateLegacyLocalReferences } from "./cluster-migration.js";
import { openHubRuntime } from "./core/hub-bootstrap.js";
import { computeHubUsageStats } from "./core/hub-confirmations.js";
import type { HubEventListener, KuloHubInitOptions } from "./core/hub-extensions.js";
import type { ClusterDirtyKind } from "./core/hub-kernel.js";
import { buildImageTestOperationId, DEFAULT_IMAGE_TEST_PROMPT, HubRuntime, type HubRuntimeInit } from "./core/hub-runtime.js";
import { projectRightRailAssistantItems } from "./core/hub-superagent-wiring.js";
import { compact } from "./core/validation.js";
import * as DR from "./delivery-receipts.js";
import { extractDisplayMessages, extractLiveState } from "./hub-display-projection.js";
import type { TopicView } from "./hub-topic-manager.js";
import { KuloProjectsDoc, ProjectError } from "./projects.js";
import { bindPresentationAvatarUploads } from "./presentation-avatar.js";
import { buildRecentWorkSnapshot } from "./task-boards.js";
import * as S from "./settings.js";
import { KuloStateDoc } from "./state.js";
import { applySettingsWithPrimary } from "./topic-assistant.js";
import { cloneDurable } from "./ticket-card-view.js";
import type { HubDeviceController } from "./tools-devices.js";
import type { OrchestratorController } from "./tools-router.js";
import { topicActivity } from "./topic-activity.js";
import { readVoiceCallTranscriptTurns } from "./voice-call-summary.js";
import { VoiceError } from "./voice-service.js";

const BG = BACKGROUND_CONTEXT;
const ACTIVE_TICKET = new Set(["running", "queued", "pausing"]);
const ACTIVE_MEDIA = new Set(["queued", "submitting", "running", "collecting"]);

export { extractDisplayMessages, extractLiveState };
export type { HubEventListener, KuloHubInitOptions };

/** KuloHub: Durable SuperAgent Engine facade backed by `HubRuntime` & `openHubRuntime`. */
export class KuloHub extends HubRuntime implements OrchestratorController {
  private constructor(p: HubRuntimeInit) { super(p); }
  static open(init: KuloHubInitOptions = {}, c = BG): Promise<KuloHub> {
    return openHubRuntime(init, c, (p) => new KuloHub(p));
  }

  subscribe(l: HubEventListener): () => void {
    this._rt.listeners.add(l);
    return () => void this._rt.listeners.delete(l);
  }
  async refreshLiveSettings(c = BG) {
    const next = await this.harness.snapshot(S.KuloSettingsDoc, c);
    if (next) await this._applyLiveSettings(cloneDurable(next) as S.KuloDurableSettings, c);
  }
  get collaboration() { return this._rt.topics.collaboration; }
  async refreshWorkspaceSettings() {
    await this.refreshLiveSettings();
    this._emitSettings(this.getSettingsView());
  }
  async migrateLegacyLocalNode(legacyId: string, c = BG) {
    await migrateLegacyLocalReferences(this.harness, legacyId);
    await this.refreshLiveSettings(c);
    this.uploads.setLegacyLocalPrincipal(legacyId);
  }
  bindDeviceController(ctrl: HubDeviceController | undefined) {
    this._rt.deviceController = ctrl;
    if (!this._rt.closed && !this._rt.recovering) void this._reconfigureOrchestratorConversations(BG).catch(() => {});
  }

  listComputerPreviews(tid: string, opts?: { isMobile?: boolean }) { return this._rt.computer.listComputerPreviews(tid, opts); }
  subscribeComputerPreview(
    id: string, tid: string, l: (u: P.ComputerPreviewUpdate) => void,
    opts?: { quality?: P.ComputerPreviewQuality; isMobile?: boolean },
  ) { return this._rt.computer.subscribeComputerPreview(id, tid, l, opts); }
  setComputerPreviewQuality(id: string, tid: string, q: P.ComputerPreviewQuality) { return this._rt.computer.setComputerPreviewQuality(id, tid, q); }
  sendComputerPreviewInput(
    id: string, tid: string, ev: P.ComputerPreviewInputEvent,
    opts?: { isMobile?: boolean; principalId?: string },
  ) { return this._rt.computer.sendComputerPreviewInput(id, tid, ev, opts); }
  completeComputerUserRequest(id: string, tid: string) { return this._rt.computer.completeUserRequest(id, tid); }
  closeComputerSurface(id: string, tid: string) { return this._rt.computer.closeSurface(id, tid); }
  syncComputerProtectedOrigins(sources: import("./computer/computer-wiring.js").ProtectedOriginsSources) {
    this._rt.computer.syncProtectedOrigins(sources);
  }
  configureComputerUse(inp: P.ComputerUseConfigurationInput) { return this._rt.computer.configureComputerUse(inp); }
  removeConnection(id: string, expectedRevision?: number) { return this._rt.connectionsBridge.removeConnection(id, expectedRevision); }
  setMediaRelayTimingForTest(o: { batchCoalesceMaxMs?: number; busyRecheckMs?: number }) { this._rt.mediaDelivery.setRelayTimingForTest(o); }

  async testImageCapability(id: string, inp: { clientId: string; commandId: string; prompt?: string }) {
    const src = await this.mediaSource(Number(this.rootConversation.id));
    return this.mediaJobs.create({
      operationId: buildImageTestOperationId(inp.clientId, inp.commandId), capabilityId: id, kind: "image",
      prompt: inp.prompt?.trim() || DEFAULT_IMAGE_TEST_PROMPT, count: 1, source: { ...src, setupClientId: inp.clientId.trim() },
    });
  }
  async getVoiceCallTranscript(tid: string, callId: string, c = BG) {
    const clean = callId.trim();
    if (!clean || clean.length > 240 || /[\x00-\x1f\x7f]/.test(clean)) throw new VoiceError(400, "invalid_voice_call", "通话标识无效。");
    const cache = await this._voiceTopic(tid || "root", true);
    return readVoiceCallTranscriptTurns(cache.conversation, clean, (t) => this.connectionManager.redact(t), c);
  }
  setAndroidHubIdentity(hubId: string) {
    if (!hubId || hubId.length > 256 || /[\u0000-\u001f]/.test(hubId) || (this._rt.androidHubId && this._rt.androidHubId !== hubId)) {
      throw new Error("手机执行入口的主脑身份无效或已变化。");
    }
    this._rt.androidHubId = hubId;
    this.envManager.setHubId(hubId);
  }
  getActiveExpression() {
    const expr = this._liveSettings.expression;
    return expr && expr.expiresAt > Date.now() ? expr : null;
  }

  listTopics(c = BG) { return this._rt.topics.listTopics(c); }
  archiveInactiveTopics(c = BG) { return this._rt.topics.archiveInactiveTopics(c); }
  createTopic(title?: string, c = BG, pid?: string | null, o?: { draft?: boolean }) { return this._rt.topics.createTopic(title, c, pid, o); }
  deleteTopic(tid: string, c = BG, o: { stopTasks?: boolean } = {}) { return this._rt.topics.deleteTopic(tid, c, o); }
  compactTopic(tid: string, c = BG) { return this._rt.contextGuard.compactTopic(tid, c); }
  getTopicView(tid = "root", c = BG) { return this._rt.topics.getTopicView(tid, c); }
  publishCurrentTopicView(tid: string, pub: (v: TopicView) => void, c = BG) { return this._rt.topics.publishCurrentTopicView(tid, pub, c); }
  getTopicHistoryBefore(tid: string) { return this._rt.topics.getTopicHistoryBefore(tid); }
  getTopicHistory(tid: string, before: number, c = BG) { return this._rt.topics.getTopicHistory(tid, before, c); }
  searchConversations(inp: P.ConversationSearchInput, c = BG) { return this._rt.topics.searchConversations(inp, c); }
  getTopicMessageWindow(tid: string, mid: number, c = BG) { return this._rt.topics.getTopicMessageWindow(tid, mid, c); }
  listTopicFiles(tid: string, inp: { cursor?: string; limit?: number } = {}, c = BG) { return this._rt.topics.listTopicFiles(tid, inp, c); }

  async #commitSettings(
    c: Context, archive: boolean,
    mutate: (doc: S.KuloDurableSettings, tx: Parameters<Parameters<typeof this.harness.commit>[0]>[0]) => Promise<string>,
  ) {
    const { nextDoc, summary } = await this.harness.commit(async (tx) => {
      const doc = await tx.doc(S.KuloSettingsDoc);
      const msg = await mutate(doc, tx);
      return { nextDoc: cloneDurable(doc) as S.KuloDurableSettings, summary: msg };
    }, c);
    await this._applyLiveSettings(nextDoc, c);
    if (archive) await this.archiveInactiveTopics(c);
    const settings = this.getSettingsView();
    this._emitSettings(settings);
    await this._broadcastTickets(c);
    return { settings, summary };
  }

  updateSettingsBlock(block: P.SettingsBlockName, expectedRev: number, value: unknown, c = BG, opts?: { ownerId?: string }) {
    return this.#commitSettings(c, block === "executor", async (doc, tx) => {
      const draft = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
      const privatePath = String(block === "identity" ? draft.directory ?? "" : "").trim();
      const changed = block === "identity" && privatePath !== doc.identity.directory;
      if (changed) {
        const tickets = Object.values((await tx.doc(KuloStateDoc)).tickets);
        if (tickets.some((t) => t.status === "running")) throw new S.SettingsUpdateError(400, "请先停止正在运行的后台任务，再切换私有文件路径。");
        if (privatePath) {
          const target = canonicalExecutionPath(privatePath);
          for (const tk of tickets) {
            for (const ws of [tk.workspaceDir, tk.scratchDir]) {
              if (!ws) continue;
              const rel = path.relative(canonicalExecutionPath(ws), target);
              if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) {
                throw new S.SettingsUpdateError(400, "私有文件不能存放在后台任务的工作目录或暂存目录中。");
              }
            }
          }
        }
      }
      const summary = await applySettingsWithPrimary(tx, doc, block, expectedRev, value);
      if (block === "presentation") bindPresentationAvatarUploads(this.uploads, doc.presentation, opts?.ownerId);
      return summary;
    });
  }

  refreshExternalClientModels(cid: string, c = BG) { return this._rt.externalClientAdmin.refreshModels(cid, c); }
  verifyExternalClient(cid: string, o: { commandId?: string; expectedRevision?: number } = {}, c = BG) { return this._rt.externalClientAdmin.verifyClient(cid, o, c); }
  renameExternalClient(cid: string, label: string, rev?: number, c = BG) { return this._rt.externalClientAdmin.renameClient(cid, label, rev, c); }
  removeExternalClient(cid: string, rev?: number, c = BG) { return this._rt.externalClientAdmin.removeClient(cid, rev, c); }

  rollbackSettings(toRev: number, expectedRev: number, c = BG, opts?: { allowTrustModeChange?: boolean }) {
    return this.#commitSettings(c, true, async (doc, tx) => {
      if (Object.values((await tx.doc(KuloStateDoc)).tickets).some((t) => t.status === "running")) {
        throw new S.SettingsUpdateError(400, "请先停止正在运行的后台任务，再恢复历史设置。");
      }
      return S.rollbackSettingsToSnapshot(doc, toRev, expectedRev, opts);
    });
  }

  computeUsageStats(range: "today" | "7" | "30" = "today", c = BG) { return computeHubUsageStats(this, range, c); }

  async getRecentWork(tid = "root", c = BG): Promise<P.RecentWorkSnapshot> {
    const [state, projects, pers] = await Promise.all([
      this.harness.snapshot(KuloStateDoc, c), this.harness.snapshot(KuloProjectsDoc, c), this.personality.snapshot(),
    ]);
    const topic = state?.topics?.[tid];
    if (!topic || topic.deletedAt) throw new ProjectError(404, "topic_not_found", "会话不存在。");
    return buildRecentWorkSnapshot({ state, projects, conversationId: topic.conversationId, enabled: pers.settings.recentWorkEnabled });
  }
  hasSubmittedRequest(tid = "root", reqId?: string, c = BG) { return this._rt.chat.hasSubmittedRequest(tid, reqId, c); }

  async deliverClientMessage(
    m: DR.ReliableClientMessage, pid = this.envManager.localEnvId, c = BG, source?: ChatMessageSource,
  ): Promise<DR.DeliveryAck & { deduplicated?: boolean }> {
    if (!this._rt.acceptingNewWork || this._rt.closed) throw new ProjectError(503, "hub_closing", "中枢正在退出，请稍后重试。");
    if (this._rt.handoverBarrierActive && m.type !== "chat.abort") throw new ProjectError(503, "cluster_handover_in_progress", "主机正在切换，请稍候。");
    DR.validateReliableClientMessage(m);
    const intent = DR.clientDeliveryIntent(m, pid, source);
    if (m.type === "assistant.item_action") {
      const res = await this.assistantCoordinator.performItemAction({ itemId: m.itemId, expectedRevision: m.expectedRevision, expected: m.expected, action: m.action, intent, context: c });
      return { ...res.ack, ...(res.deduplicated ? { deduplicated: true } : {}) };
    }
    let fb: DR.DeliveryAck;
    if (m.type === "chat.send") {
      const tid = m.topicId || "root";
      const sub = await this.sendUserMessage(m.content, compact({
        topicId: tid, requestId: m.requestId, seenSpeechIds: m.seenSpeechIds, attachments: m.attachments, replyTo: m.replyTo, whenBusy: m.whenBusy,
        targetDeviceId: m.targetDeviceId, expectedConversationId: m.expectedConversationId, expectedAssistantRevision: m.expectedAssistantRevision, workspaceMentions: m.workspaceMentions, expectedWorkspaceRevision: m.expectedWorkspaceRevision, principalId: pid, source, deliveryIntent: intent,
      }), c);
      const st = await sub.status(c);
      fb = { topicId: tid, conversationId: Number(st.conversationId), submissionId: Number(st.id), delivery: st.status === "queued" ? "queued" : "accepted" };
    } else if (m.type === "chat.abort" || m.type === "chat.retry") {
      const tid = m.topicId || "root";
      if (m.type === "chat.abort") await this.abortForegroundTurn(tid, c, intent, m.expectedConversationId, source);
      else await this.retryTurn(tid, m.requestId, c, intent, m.expectedConversationId);
      fb = { topicId: tid };
    } else {
      const id = m.ticketId;
      if (m.type === "ticket.steer") {
        await this.steerTicket({
          ticketId: id, text: m.text, attachments: m.attachments, replyTo: m.replyTo,
          decisionOptionId: m.decisionOptionId, commandId: m.commandId ?? `steer-${randomUUID()}`, principalId: pid,
        }, c, intent);
      } else if (m.type === "ticket.retry") await this.retryTicket(id, c, m.commandId, intent);
      else if (m.type === "ticket.stop") await this.stopTicket(id, m.reason, c, m.commandId, { client: { chatWork: m.chatWork } }, intent);
      else if (m.type === "ticket.close") {
        await this.closeTicket({
          ticketId: id, commandId: m.commandId ?? `close-${randomUUID()}`, reason: m.reason, kind: m.kind, replacementTicketId: m.replacementTicketId,
        }, c, intent);
      } else if (m.type === "schedule.stop") await this.stopScheduledTask(id, c, intent);
      else await this.deleteScheduledTask(id, c, intent);
      fb = { ticketId: id };
    }
    const rec = intent ? await this._rt.delivery.deliveryReceipt(intent, c) : undefined;
    return { ...(rec?.phase === "complete" ? (rec.ack as DR.DeliveryAck) : fb), ...(intent?.replayed ? { deduplicated: true } : {}) };
  }

  async hasProcessedCommand(cmdId?: string, c = BG): Promise<boolean> {
    const clean = cmdId?.trim();
    if (!clean) return false;
    const rec = await this.harness.snapshot(DR.DeliveryReceiptDoc, DR.deliveryReceiptKey(clean), c);
    if (rec && rec.phase !== "empty") return true;
    const snap = await this.harness.snapshot(KuloStateDoc, c);
    return Boolean((snap?.processedCommands && Object.hasOwn(snap.processedCommands, clean)) || (snap && Object.hasOwn(snap.commandIndex, clean)));
  }

  abortForegroundTurn(tid = "root", c = BG, intent?: DR.DeliveryIntent, expCid?: number, src?: ChatMessageSource) { return this._rt.chat.abortForegroundTurn(tid, c, intent, expCid, src); }
  retryTurn(tid = "root", reqId?: string, c = BG, intent?: DR.DeliveryIntent, expCid?: number) { return this._rt.chat.retryTurn(tid, reqId, c, intent, expCid); }
  async archiveMainConversation(inp: P.ArchiveMainConversationInput, c = BG) {
    if (!this._rt.acceptingNewWork || this._rt.closed) throw new ProjectError(503, "hub_unavailable", "中枢当前不可执行主对话归档，请稍后重试。");
    return this._rt.mainArchive.archiveMainConversation(inp, c);
  }
  async retryTicket(id: string, c = BG, cmdId?: string, intent?: DR.DeliveryIntent) { return this._rt.ticketControl.retryTicket(id, c, cmdId, intent); }
  async resumeTicketWithOverride(id: string, inp: P.TicketResumeOverrideRequest, c = BG, pid = "local") { return this._rt.ticketQuotaResume.resumeWithOverride(id, inp, c, pid); }
  async listScheduledTasks(c = BG) { return (await this.getBoardSnapshot(c)).tickets.filter((t) => t.schedule && t.schedule.deletedAt === undefined); }
  async stopScheduledTask(id: string, c = BG, intent?: DR.DeliveryIntent) { return this._rt.ticketControl.stopScheduledTask(id, c, intent); }
  async deleteScheduledTask(id: string, c = BG, intent?: DR.DeliveryIntent) { return this._rt.ticketControl.deleteScheduledTask(id, c, intent); }
  getCurrentTicketBoard() {
    if (this._rt.closed) throw new Error("Hub is closed");
    this._refreshTicketState();
    return this._rt.ticketBoard.snapshot();
  }

  async getFullClientSnapshot(tid = "root", c = BG) {
    const [board, topics, view, projects, asst] = await Promise.all([
      this.getBoardSnapshot(c), this.listTopics(c), this.getTopicView(tid, c), this.projects.list(c), this.harness.snapshot(AssistantDoc, c),
    ]);
    const topicIds = new Set(topics.map((t) => t.id));
    const acts = Object.fromEntries(this._rt.topics.listWatchedCaches()
      .filter((ch) => topicIds.has(ch.topicId)).map((ch) => [ch.topicId, topicActivity(ch.messages, ch.live)]));
    return {
      activeTopicId: view.topicId, activeConversationId: view.conversationId, topics, messages: view.messages,
      topicActivities: acts, historyBefore: view.historyBefore, live: view.live, ...board,
      assistantItems: projectRightRailAssistantItems(asst?.items, Date.now(), asst?.situations), assistantRevision: asst?.assistantRevision ?? 1,
      projects, expression: this.getActiveExpression(), settings: this.getSettingsView(),
    };
  }
  async getAssistantItemsSnapshot(c = BG): Promise<{ assistantRevision: number; items: P.AssistantItemView[] }> {
    const snap = await this.harness.snapshot(AssistantDoc, c);
    return { assistantRevision: snap?.assistantRevision ?? 1, items: projectRightRailAssistantItems(snap?.items, Date.now(), snap?.situations) };
  }

  setLanHttpEndpoint(p: (() => { lanReachable: boolean; port: number } | undefined) | undefined) { this._rt.lanHttpEndpointProvider = p; }
  listTicketDeliverables(id: string, c = BG, personal = true) { return this._rt.ticketInspection.listTicketDeliverables(id, c, personal); }
  readTicketDeliverable(id: string, fid: string, c = BG, personal = true) { return this._rt.ticketInspection.readTicketDeliverable(id, fid, c, personal); }
  inspectTicketDetail(id: string, c = BG, reviewKey?: string) { return this._rt.ticketInspection.inspectTicketDetail(id, c, reviewKey); }

  async #mutateProviderCred<T>(work: (pm: NonNullable<HubRuntime["_rt"]["providerManager"]>) => Promise<T>): Promise<T> {
    const item = await work(this._requireProviderManager("Current Models instance does not manage provider credentials"));
    await this._syncProviderVoiceModels();
    void this._broadcastCapabilities().catch(() => {});
    void this._broadcastVoice().catch(() => {});
    return item;
  }
  setProviderApiKey(pid: string, key: string) { return this.#mutateProviderCred((pm) => pm.setApiKey(pid, key)); }
  logoutProvider(pid: string) { return this.#mutateProviderCred((pm) => pm.logout(pid)); }
  refreshProviderModels(pid: string) { return this._requireProviderManager("Current Models instance does not manage provider credentials").refreshProvider(pid); }
  renameSubscription(pid: string, name: string) { return this.#mutateProviderCred((pm) => pm.renameSubscription(pid, name)); }
  startProviderOAuth(pid: string, options?: P.ProviderOAuthOptions) { return this._requireProviderManager("Current Models instance does not support OAuth login").startOAuthLogin(pid, "Kulo", options); }
  getProviderOAuth(sid: string) { return this._rt.providerManager?.getOAuthSession(sid) ?? null; }
  respondProviderOAuth(sid: string, pid: string | undefined, val: string) {
    return this._requireProviderManager("Current Models instance does not support OAuth login").respondOAuthPrompt(sid, pid, val);
  }
  cancelProviderOAuth(sid: string) { return this._rt.providerManager?.cancelOAuthSession(sid) ?? null; }

  setOnClusterDirty(hook: ((kind: ClusterDirtyKind, o?: { immediate?: boolean }) => void) | undefined, hasStandbys?: () => boolean) {
    this._rt.onClusterDirty = hook;
    this._rt.hasRemoteStandbys = hasStandbys;
  }
  backupSyncSqlite(name: "assistant.sqlite" | "memory.sqlite" | "health.sqlite", dest: string) {
    if (name === "assistant.sqlite") return this.assistantLedger.backupTo(dest);
    if (name === "memory.sqlite") return this.memoryRuntime.builtinMemory.store.backupTo(dest);
    return this.appleHealth.backupTo(dest);
  }
  healthSourceClientKind(devId: string) {
    const v = this._rt.deviceController?.view();
    if (v?.enabled) return v.devices.find((d) => d.id === devId && d.status !== "pending")?.deviceKind;
  }
  setClusterCloseHook(hook: (() => Promise<void>) | undefined) { this._rt.clusterCloseHook = hook; }
  setClusterHostContext(ctx: { localNodeId: string; legacyLocalNodeId?: string } | undefined) {
    this._rt.clusterHostContext = ctx;
    this.connectionManager.setClusterHostContext(ctx);
  }

  async inspectActiveWorkForHandover() {
    const activeTurns = this._rt.topics.inspectBusyTopics().length;
    const activeTickets = (await this.getBoardSnapshot()).tickets.filter((t) => ACTIVE_TICKET.has(t.status)).length;
    const activeVoiceCalls = this.voiceCalls.hasActiveCalls() ? 1 : 0;
    const activeSettingsTurns = (await this.settingsAssistant.getSnapshot().catch(() => null))?.live?.busy ? 1 : 0;
    const media = await this.mediaJobs.list().catch(() => []);
    const activeMediaJobs = media.filter((j) => ACTIVE_MEDIA.has(j.status)).length + this._rt.mediaDelivery.pendingRelayCount();
    return {
      busy: activeTurns + activeTickets + activeVoiceCalls + activeSettingsTurns + activeMediaJobs > 0,
      activeTurns, activeTickets, activeVoiceCalls, activeSettingsTurns, activeMediaJobs,
    };
  }
  async abortActiveWorkForHandover(timeoutMs = 10_000) {
    const localId = this.envManager.localEnvId;
    for (const tid of this._rt.topics.inspectBusyTopics()) {
      await this.deliverClientMessage({ type: "chat.abort", topicId: tid }, localId).catch(() => undefined);
    }
    for (const tk of (await this.getBoardSnapshot()).tickets) {
      if (ACTIVE_TICKET.has(tk.status)) await this.stopTicket(tk.id, "正在切换主机").catch(() => undefined);
    }
    await this.settingsAssistant.abort().catch(() => undefined);
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (!(await this.inspectActiveWorkForHandover()).busy) return;
      await new Promise((r) => setTimeout(r, 150));
    }
  }
  beginHandoverBarrier(maxDurationMs: number | null = 15_000) {
    this.releaseHandoverBarrier();
    this._rt.handoverBarrierActive = true;
    if (maxDurationMs === null) return;
    this._rt.handoverBarrierTimer = setTimeout(() => {
      this._rt.handoverBarrierActive = false;
      this._rt.handoverBarrierTimer = null;
    }, maxDurationMs);
    this._rt.handoverBarrierTimer.unref?.();
  }
  getEffectiveIdentityDir() { return S.resolveEffectiveIdentityDir(this._liveSettings, this._rt.defaultIdentityDir); }
}
