import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import { AgentDoc, defineExtension, section, type Conversation, type ConversationId, type ToolRegistration } from "@earendil-works/pi-durable";
import { arr, obj, opt, str } from "@earendil-works/pi-schema";
import * as P from "@kulo/protocol";
import { KuloHttpError } from "./core/errors.js";
import { SerialQueue } from "./core/json-store.js";
import { defineJsonTool, optEnum, optNum, optStr, toolObj } from "./core/tool-helpers.js";
import { compact } from "./core/validation.js";
import { localModelRegistration, type LocalModelRegisterRequest } from "./model-configuration.js";
import { buildSettingsAssistantPrompt } from "./prompts/surfaces.js";
import { clonePlain as cp } from "./provider-connections.js";
import { SETTINGS_ASSISTANT_MAX_TURNS } from "./run-health-policy.js";
import * as ACT from "./settings-assistant-actions.js";
import { settingsFingerprint, type SettingsDecision } from "./settings-owner.js";
import { checkReview, decideMainSettings, mainSettingsKey, reviewMainSettings, reviewSettingsChange, SETTINGS_APPROVAL_MS, settingsProposalId, showMainSettingsCard } from "./settings-assistant-approval.js";
import { PendingWorkspaceReviews, type WorkspaceProposal } from "./settings-assistant-workspace.js";
import { bindSkillReview, type SkillReviewInput } from "./settings-assistant-skills.js";
import * as CX from "./settings-client-context.js";
import {
  isActiveSettingsConversation, isMainOrchestratorConversation, isSettingsTopicDeleted, parseSettingsTopicConversationId,
  SettingsAssistantDoc, settingsTopicId, type DeviceAssistantOperation, type SettingsAssistantState,
  type SettingsSessionCommand as SessionCommand, type StoredSettingsAction as StoredAction,
  type WorkspaceOperation, type WorkspaceUndoBefore, type WorkspaceUndoOperation, type WorkspaceUndoSupport,
} from "./settings-doc.js";
import { applySettingsBlockUpdate, KuloSettingsDoc, type KuloDurableSettings } from "./settings.js";
import { isActiveRootConversation, isOrchestratorConversation, KuloStateDoc } from "./state.js";
import type { DeviceAssistantHost, HubDeviceController } from "./tools-devices.js";

export {
  isActiveSettingsConversation, isMainOrchestratorConversation, isSettingsTopicDeleted, parseSettingsTopicConversationId,
  SettingsAssistantDoc, settingsTopicId, type DeviceAssistantOperation, type SettingsAssistantState,
  type WorkspaceOperation, type WorkspaceUndoBefore, type WorkspaceUndoOperation, type WorkspaceUndoSupport,
};

const MODULE_TOOL_POOL = new Set([
  "kulo_settings_update", "kulo_settings_remove_connection", "kulo_soul_read", "kulo_soul_propose", "kulo_proactive_preferences_read",
  "kulo_settings_appearance", "kulo_connections", "kulo_connection_describe", "kulo_connection_prepare", "kulo_assistant_read",
  "kulo_assistant_configure", "kulo_spark_mail", "kulo_home_assistant", "kulo_lark_bridge", "kulo_status", "kulo_stop", "web_fetch",
]);
const topicId = (id: number | null | undefined) => (id == null ? null : settingsTopicId(id));
type ClientSlot = { ctx: P.SettingsAssistantContext; local?: boolean; principal?: string };

function assertExpectedTopic(state: Readonly<SettingsAssistantState> | undefined, expected: string | null) {
  ACT.parseTopicIdStrict(expected);
  if (topicId(state?.conversationId) !== expected) throw new Error("设置对话已更新，请重试当前操作。");
}

// Direct chat has no isolated settings tools. Only free-text turns require
// the settings model. Forms, confirmations and revocations remain independent.
function assertSettingsChat(model: Pick<P.ModelGatewayConfig, "defaultModel" | "mainBrain">) {
  if (model.defaultModel.trim()) return;
  if (P.isMainBrainProviderId(model.mainBrain?.provider)) {
    throw Object.assign(new Error("当前 AI 不支持设置对话，请直接在设置页操作。"), { code: "settings_form_required" });
  }
  throw Object.assign(new Error("请先连接并选择一个模型。"), { code: "model_not_selected" });
}

export class SettingsAssistant implements DeviceAssistantHost {
  readonly #h: CX.SettingsAssistantHost;
  readonly #clients = new Map<string, ClientSlot>();
  readonly #topicClients = new Map<string, string>();
  readonly #q = new SerialQueue();
  readonly #workspaceReviews = new PendingWorkspaceReviews();
  readonly #titles: CX.SettingsTitleRunner;
  #conv: Conversation | null = null;
  #obs: CX.SettingsConversationObservation | null = null;
  #emitSeq = 0;
  #lastEmit = 0;
  #restore: Promise<Conversation | null> | null = null;
  #closed = false;

  constructor(host: CX.SettingsAssistantHost) {
    this.#h = host;
    this.#titles = new CX.SettingsTitleRunner(host, (t) => this.#redact(t), () => this.#emit());
  }
  #redact = (text: string) => this.#h.connections?.redact(text) ?? P.redactSensitiveText(text);
  #snap = (ctx: Context = BG) => CX.snapSettingsDoc(this.#h.harness, ctx);
  #commitDoc = <T>(fn: (s: SettingsAssistantState, tx: CX.SettingsTx) => T | Promise<T>) => CX.commitSettingsDoc(this.#h.harness, fn);
  #rt = (): ACT.ActionRuntime => ({
    host: this.#h, closed: () => this.#closed, emit: () => this.#emit(),
    client: (cid) => this.#clients.get(cid)?.ctx, resolveMainClient: (id) => this.#resolveMainChatClient(id),
    principal: cid => this.#clients.get(cid)?.principal,
    capabilityContext: () => this.capabilityContext(), assertWritable: (b, cid) => this.#assertWritable(b, cid),
    recordRevs: (s, m, id, e) => this.#recordRevs(s, m, id, e),
  });
  async start() {
    if (!(await this.#titles.start())) return;
    await CX.restoreSettingsHistory(this.#h.harness, this.#redact);
    await this.#ensureConv(false);
    this.#titles.observe(await this.#snapshot());
  }
  updateContext(context: P.SettingsAssistantContext, auth?: { isLocalDisplay?: boolean; principalId?: string }) {
    const next = CX.validateSettingsContextInput(context);
    const prev = this.#clients.get(next.clientId);
    if (prev?.principal && auth?.principalId && prev.principal !== auth.principalId) this.#workspaceReviews.revoke(next.clientId);
    this.#clients.set(next.clientId, {
      ctx: next, local: auth?.isLocalDisplay !== undefined ? auth.isLocalDisplay : prev?.local, principal: auth?.principalId ?? prev?.principal,
    });
  }
  noteTopicClient = (tid: string, cid: string) => void (tid && cid && this.#clients.has(cid) && this.#topicClients.set(tid, cid));
  forgetContext(cid: string) {
    this.#clients.delete(cid);
    this.#workspaceReviews.revoke(cid);
    for (const [t, c] of this.#topicClients) if (c === cid) this.#topicClients.delete(t);
  }
  refreshIfConversation = async (convId: number) => void (!this.#closed && Number(this.#conv?.id) === convId && await this.#emit());
  async close() {
    this.#closed = true;
    this.#h.owner?.close();
    this.#workspaceReviews.clear();
    this.#obs?.detach();
    this.#obs = null;
    await this.#titles.close();
    this.#clients.clear();
  }
  async #resolveMainChatClient(callerConvId?: number) {
    if (callerConvId !== undefined) {
      const s = await this.#h.harness.snapshot(KuloStateDoc, BG);
      const topic = s?.conversationToTopic?.[String(callerConvId)] ?? (isActiveRootConversation(callerConvId, s) ? "root" : undefined);
      const cid = topic ? this.#topicClients.get(topic) : undefined;
      if (cid && this.#clients.has(cid)) return this.#clients.get(cid)!.ctx;
    }
    return this.#clients.size === 1 ? [...this.#clients.values()][0]!.ctx : undefined;
  }
  async getSnapshot(): Promise<P.SettingsAssistantSnapshot> {
    const snap = this.#conv && this.#obs ? await this.#snapshot() : await this.#q.run(async () => {
      await CX.restoreSettingsHistory(this.#h.harness, this.#redact);
      await this.#ensureConv(false);
      return this.#snapshot();
    });
    this.#titles.observe(snap);
    return snap;
  }
  async conversationIds(): Promise<number[]> {
    const doc = await this.#snap();
    return [...new Set([
      ...(doc?.archivedConversationIds ?? []), ...(doc?.deletedConversationIds ?? []),
      ...Object.keys(doc?.conversations ?? {}).map(Number), ...(doc?.conversationId == null ? [] : [doc.conversationId]),
      ...Object.values(doc?.titleJobs ?? {}).flatMap((j) => (j.conversationId === undefined ? [] : [j.conversationId])),
    ])];
  }
  async #snapshot(): Promise<P.SettingsAssistantSnapshot> {
    const doc = await this.#snap();
    const convId = doc?.conversationId ?? undefined;
    const view = Number(this.#conv?.id) === convId ? this.#obs?.view ?? null : null;
    if (view && convId !== undefined) await this.#h.hydrateConversation?.(convId);
    const ctrl = this.#h.deviceController?.();
    return {
      topicId: topicId(doc?.conversationId),
      ...(view ? this.#h.display(view, convId) : { messages: [], live: { busy: false, activeTools: [], queuedCount: 0 } }),
      actions: cp(doc?.actions.map((a) => ACT.resolveDeviceActionView(a, ctrl)) ?? []),
      conversations: cp(Object.values(doc?.conversations ?? {})
        .filter((i) => !doc?.deletedConversationIds?.includes(Number(i.view.topicId.slice(9)))).map((i) => i.view)
        .sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || Number(b.topicId.slice(9)) - Number(a.topicId.slice(9)))),
    };
  }
  async renameConversation(targetTopicId: string, rawTitle: string): Promise<P.TopicSummary> {
    const id = ACT.parseTopicIdStrict(targetTopicId, false)!;
    const title = this.#redact(rawTitle.trim()).slice(0, 80);
    if (!title) throw new Error("会话名称无效。");
    const u = await this.#commitDoc((s) => {
      const sess = s.conversations?.[String(id)];
      if (!sess || s.deletedConversationIds?.includes(id)) throw new Error("设置对话不存在。");
      sess.view.title = title;
      sess.view.updatedAt = Date.now();
      const job = s.titleJobs?.[String(id)];
      if (job?.status === "pending") job.status = "cancelled";
      return cp(sess.view);
    });
    this.#titles.cancel(id);
    await this.#emit();
    return { id: u.topicId, conversationId: id, title: u.title, createdAt: u.createdAt, updatedAt: u.updatedAt };
  }
  async #emit(src?: CX.SettingsConversationObservation, observeTitle = false) {
    const seq = ++this.#emitSeq;
    const snap = await this.#snapshot();
    if (this.#closed || (src && this.#obs !== src) || seq < this.#lastEmit) return;
    this.#lastEmit = seq;
    this.#h.emit(snap);
    if (observeTitle) this.#titles.observe(snap);
  }
  async #ensureConv(create: boolean): Promise<Conversation | null> {
    if (this.#conv) return this.#conv;
    if (this.#restore) return (await this.#restore, this.#conv || (create ? this.#ensureConv(true) : null));
    this.#restore = this.#restoreConv(create);
    return await this.#restore.finally(() => void (this.#restore = null));
  }
  async #restoreConv(create: boolean): Promise<Conversation | null> {
    const doc = await this.#snap();
    let conv: Conversation | null = null;
    if (doc?.conversationId != null) {
      conv = (await this.#h.harness.conversation(doc.conversationId as ConversationId, BG)) ?? null;
      if (!conv) throw new Error("设置助手对话不存在。");
    } else if (create) {
      conv = await this.#h.harness.createConversation({ ownership: { kind: "ownerless" }, agent: this.#agent(doc?.turnContext ?? undefined) }, BG);
      const cid = Number(conv.id);
      await this.#commitDoc((s) => {
        s.conversationId = cid;
        s.conversations ??= {};
        const now = Date.now();
        s.conversations[String(cid)] = CX.saveSettingsConversation(s, { topicId: topicId(cid)!, title: "", createdAt: now, updatedAt: now });
      });
    }
    if (!conv) return null;
    const convNum = Number(conv.id);
    await this.#h.hydrateConversation?.(convNum);
    const attached = await CX.attachSettingsConversationObservation(this.#h.harness, conv.id, { min: 80, max: 160 }, (_v, src) =>
      void (this.#obs === src && !this.#closed && this.#emit(src, true).catch(() => {})),
    );
    if (!this.#h.display(attached.view, convNum).live.busy) {
      await this.#configureConv(conv, doc?.turnContext ?? undefined, false, BG).catch((err) => (attached.detach(), Promise.reject(err)));
    }
    if (this.#closed) return (attached.detach(), null);
    this.#conv = conv;
    this.#obs = attached;
    attached.activate();
    return conv;
  }
  async send(
    content: string, context: P.SettingsAssistantContext, requestId?: string, attachments: P.ChatAttachment[] = [],
    principalId = "local", expectedTopicId?: string | null, auth?: { isLocalDisplay?: boolean },
  ) {
    context = CX.validateSettingsContextInput(context);
    const ex = this.#clients.get(context.clientId);
    if (!ex) this.updateContext(context, { ...auth, principalId });
    else Object.assign(ex, { ...(auth?.isLocalDisplay !== undefined ? { local: auth.isLocalDisplay } : {}), principal: principalId });
    if (!Array.isArray(attachments)) throw new Error("无效的设置附件列表。");
    if (typeof content !== "string" || (!content.trim() && !attachments.length) || content.length > 32_000)
      throw new Error("请输入设置需求或添加附件（文字最多 32000 字）。");
    await this.#q.run(async () => {
      const doc = await this.#snap();
      if (requestId && doc?.submitted.includes(requestId)) return;
      if (expectedTopicId !== undefined) assertExpectedTopic(doc, expectedTopicId);
      assertSettingsChat(this.#h.settings().blocks.model.value);
      await CX.restoreSettingsHistory(this.#h.harness, this.#redact);
      const conv = (await this.#ensureConv(true))!;
      if (await this.#isBusy(conv)) throw new Error("设置助手正在处理上一条请求。");
      const text = this.#h.processText ? (await this.#h.processText(content, requestId ? `settings:${context.clientId}:${requestId}` : undefined)).text : content;
      const trimmed = text.trim();
      await this.#configureConv(conv, context, false, BG);
      const bound = await this.#commitDoc(async (s, tx) => {
        const settings = await tx.doc(KuloSettingsDoc);
        assertSettingsChat(settings.model);
        const prepared = await this.#h.prepareInput(trimmed, attachments, principalId, tx);
        const { sourceDevice: source } = CX.resolveSettingsDeviceContext({ principalId, deviceView: this.#h.deviceController?.()?.view(context.clientId), envs: this.#h.envs() });
        const entry = CX.buildSettingsUserEntry({ text: trimmed, attachments: prepared.attachments, source, requestId });
        await conv.admit(tx, { type: "input", content: prepared.content, entry, whenBusy: "reject", ...(requestId ? { requestId } : {}) });
        Object.assign(s, { turnContext: cp(context), observedRevisions: cp(settings.revisions) });
        delete s.observedWorkspace;
        const hist = s.conversations![String(conv.id)]!;
        const attNames = prepared.attachments.map((a) => a.name);
        hist.view.title ||= CX.settingsTitleFallback(trimmed || attNames.join("、"), this.#redact);
        s.titleJobs ??= {};
        s.titleJobs[String(conv.id)] ??= CX.createSettingsTitleJob(text, attNames, hist.view.title, this.#redact);
        hist.view.module ??= context.module;
        hist.view.updatedAt = Date.now();
        if (requestId) s.submitted = [...s.submitted, requestId].slice(-256);
        return prepared.attachments;
      });
      this.#h.bindAttachments(bound, Number(conv.id), principalId);
      await this.#emit();
    });
  }
  async abort(expectedTopicId?: string | null) {
    const s = await this.#snap();
    if (expectedTopicId !== undefined) assertExpectedTopic(s, expectedTopicId);
    if (s?.conversationId == null) return;
    const conv = await this.#h.harness.conversation(s.conversationId as ConversationId, BG);
    if (!conv) throw new Error("设置助手对话不存在。");
    await conv.abort(BG);
  }
  async #isBusy(conv: Conversation, ctx: Context = BG) {
    if (Number(this.#conv?.id) === Number(conv.id) && this.#obs) return this.#h.display(this.#obs.view, Number(conv.id)).live.busy;
    const p = await conv.watch(ctx, { min: 1, max: 1 });
    try {
      return this.#h.display(p.value, Number(conv.id)).live.busy;
    } finally {
      await p.stop();
    }
  }
  async #watchSelected() {
    this.#obs?.detach();
    this.#obs = null;
    this.#conv = null;
    await this.#ensureConv(false);
    await this.#emit();
    this.#titles.observe(await this.#snapshot());
  }
  async #runSessionCmd(kind: SessionCommand["kind"], exp: string | null, reqId: string | undefined, sel: string | undefined) {
    ACT.parseTopicIdStrict(exp);
    const targetId = sel === undefined ? undefined : ACT.parseTopicIdStrict(sel, false)!;
    const assertIdle = async (c: Conversation | null) => {
      if (c && await this.#isBusy(c)) throw new Error("请先停止当前请求，再切换设置对话。");
    };
    await this.#q.run(async () => {
      const before = await this.#snap();
      const prev = reqId ? before?.sessionCommands?.find((c) => c.requestId === reqId) : undefined;
      if (prev) {
        if (prev.kind !== kind || prev.expectedTopicId !== exp || (sel !== undefined && prev.topicId !== sel)) throw new Error("设置对话请求标识已被使用。");
        return this.#emit();
      }
      if (kind === "delete" && targetId !== undefined && before?.deletedConversationIds?.includes(targetId)) return this.#emit();
      assertExpectedTopic(before, exp);
      await CX.restoreSettingsHistory(this.#h.harness, this.#redact);
      const cur = await this.#snap();
      let id = targetId;
      let topic = sel;
      const active = kind !== "delete" || cur?.conversationId === id;
      if (id !== undefined && (!cur?.conversations?.[String(id)] || (kind === "select" && cur.deletedConversationIds?.includes(id))))
        throw new Error("设置历史对话不存在。");
      if (active) await assertIdle(await this.#ensureConv(false));
      if (kind === "new") {
        id = Number((await this.#h.harness.createConversation({ ownership: { kind: "ownerless" }, agent: this.#agent() }, BG)).id);
        topic = settingsTopicId(id);
      } else if (kind === "select" && cur!.conversationId !== id) {
        const t = await this.#h.harness.conversation(id as ConversationId, BG);
        if (!t) throw new Error("设置历史对话不存在。");
        await assertIdle(t);
      }
      const titleConvId = await this.#commitDoc((s) => ACT.applySessionTransition(s, kind, id!, topic!, exp, reqId));
      if (active && (kind !== "select" || cur?.conversationId !== id)) this.#workspaceReviews.clear();
      if (kind === "delete") this.#titles.cancel(id!, titleConvId);
      await (active ? this.#watchSelected() : this.#emit());
    });
  }
  newConversation = (exp: string | null, reqId?: string) => this.#runSessionCmd("new", exp, reqId, undefined);
  selectConversation = (sel: string, exp: string | null, reqId?: string) => this.#runSessionCmd("select", exp, reqId, sel);
  deleteConversation = (sel: string, exp: string | null, reqId?: string) => this.#runSessionCmd("delete", exp, reqId, sel);
  async reconfigureActiveConversation(ctx: Context = BG) {
    if (this.#closed) return;
    const doc = await this.#snap(ctx);
    if (doc?.conversationId == null || doc.deletedConversationIds?.includes(doc.conversationId)) return;
    const conv = this.#conv && Number(this.#conv.id) === doc.conversationId
      ? this.#conv : await this.#h.harness.conversation(doc.conversationId as ConversationId, ctx);
    if (conv) await this.#configureConv(conv, doc.turnContext ?? undefined, await this.#isBusy(conv, ctx), ctx);
  }
  async #configureConv(conv: Conversation, settingsCtx: P.SettingsAssistantContext | undefined, preserveBusy: boolean, ctx: Context) {
    const nextAgent = this.#agent(settingsCtx);
    const byName = new Map((nextAgent.tools ?? []).map((t) => [t.name, t]));
    const snap = await this.#h.harness.snapshot(AgentDoc, conv.id, ctx);
    const prior = snap?.modelTools && !Array.isArray(snap.modelTools) ? snap.modelTools.add ?? [] : [];
    const add = [...new Set([...prior.filter((n) => !MODULE_TOOL_POOL.has(n)), ...(this.#h.preloadedToolNames?.(settingsCtx) ?? [])])]
      .map((n) => byName.get(n)).filter((t): t is ToolRegistration => Boolean(t));
    const modelTools = add.length ? { add } : null;
    const cur = preserveBusy ? await conv.agent(ctx) : undefined;
    await conv.configure(cur ? { ...nextAgent, modelTools, model: cur.model, thinkingLevel: cur.thinkingLevel } : { ...nextAgent, modelTools }, ctx);
  }
  async #turn(): Promise<P.SettingsAssistantContext> {
    const doc = await this.#snap();
    if (!doc?.turnContext) throw new Error("没有正在进行的设置请求。");
    return cp(doc.turnContext);
  }
  async #requireCtx(mod?: P.SettingsAssistantModule, msg?: string, requireClean = true) {
    const turn = await this.#turn();
    const current = this.#clients.get(turn.clientId)?.ctx;
    if (mod ? (turn.module !== mod || !current || current.module !== mod) : !current) throw new Error(msg ?? "设置窗口已断开。");
    if (requireClean && current!.hasUnsavedChanges) throw new Error("请先保存或放弃页面中的未保存修改。");
    return { turn, current: current! };
  }
  #ensurePage = async (cur: P.SettingsAssistantContext, module: P.SettingsAssistantModule, cmdId: string) =>
    void (cur.module !== module && await this.clientAction("navigate", { module }, cmdId));
  #agent(context?: P.SettingsAssistantContext) {
    const mod = context?.module;
    const modExts: Partial<Record<P.SettingsAssistantModule, CX.SettingsAssistantHost["modelExtensions"]>> = {
      capabilities: this.#h.capabilityExtensions, appearance: this.#h.appearanceExtensions,
      models: this.#h.modelExtensions, workers: context?.active === true ? this.#h.agentConfigurationExtensions : undefined,
    };
    const extensions = [...new Set([
      ...(this.#h.securityExtensions ?? []), ...(this.#h.orchestratorExtensions ?? []),
      ...(this.#h.globalExtension ? [this.#h.globalExtension] : []), this.#h.extension,
      ...(this.#h.customizationExtensions ?? []), ...(mod ? modExts[mod] ?? [] : []),
      ...(mod === "machines" || this.#h.joinStaging?.hasActive ? this.#h.deviceExtensions ?? [] : []),
      ...(this.#h.settingsTierExtension ? [this.#h.settingsTierExtension] : []),
    ])];
    const tools = this.#h.tools ? this.#h.tools(context, extensions) : undefined;
    return compact({ ...this.#h.agent(), extensions, tools: tools ? [...tools] : undefined, cwd: this.#h.cwd || undefined, maxTurns: SETTINGS_ASSISTANT_MAX_TURNS });
  }
  #commitAction = (cmdId: string, build: (s: SettingsAssistantState, tx: CX.SettingsTx) => Promise<StoredAction> | StoredAction) =>
    this.#q.run(async () => {
      const view = await this.#commitDoc(async (s, tx) => {
        const dup = s.actions.find((a) => a.view.id === cmdId);
        if (dup) return cp(dup.view);
        const entry = await build(s, tx);
        s.actions.push(entry);
        return cp(entry.view);
      });
      await this.#emit();
      return view;
    });
  readDevices = async () => this.#h.deviceController?.()?.view((await this.#turn()).clientId) ?? { unavailable: true as const };
  resolveStagedJoin(joinRef: string) {
    if (!this.#h.joinStaging) throw new Error("当前环境不支持设备接入配对。");
    return { hubUrl: this.#h.joinStaging.resolve(joinRef).hubUrl };
  }
  hasRunningLocalTasks = async () => (await this.#h.hasRunningLocalTasks?.()) ?? false;
  async openDeviceDialog(intent: "add-device" | "join-device", cmdId: string) {
    const res = await this.clientAction("navigate", { module: "machines", intent }, cmdId);
    if (!("id" in res)) throw new Error(res.reason);
    return res;
  }
  async #once(cmdId: string, fn: () => Promise<P.SettingsAssistantAction>, fromMain = false) {
    return (await this.#existingAction(cmdId, fromMain)) ?? fn();
  }
  async proposeDeviceOperation(input: {
    commandId: string; title: string; description?: string; changes: string[]; operation: DeviceAssistantOperation;
    clientOperation?: P.SettingsAssistantAction["clientOperation"]; autoNavigateMachines?: boolean;
  }) {
    return this.#once(input.commandId, async () => {
      const { turn, current } = await this.#requireCtx();
      if (input.operation.kind === "device-join") {
        const ctrl = this.#h.deviceController?.();
        if (!ctrl?.canSwitchRole() || !ctrl.joinPeer || !ctrl.view(turn.clientId).canSwitchRole) throw new Error("当前运行模式不支持直接切换接入其他主机。");
      }
      if (input.autoNavigateMachines) await this.#ensurePage(current, "machines", `device-page:${input.commandId}`);
      return this.#commitAction(input.commandId, () => ({
        view: CX.makeSettingsActionView(input.commandId, input.title, input.changes, {
          description: input.description, requiresConfirmation: true, clientId: turn.clientId, clientOperation: input.clientOperation,
        }),
        deviceOperation: cp(input.operation),
      }));
    });
  }
  async applyImmediateDeviceChange(
    cmdId: string,
    run: (c: HubDeviceController, cid: string) => Promise<{
      title: string; changes: string[]; result: unknown; pendingOperation?: { description?: string; operation: DeviceAssistantOperation };
    }>,
  ) {
    const { turn, current } = await this.#requireCtx();
    const ctrl = this.#h.deviceController?.();
    if (!ctrl) throw new Error("当前环境不支持设备互联管理。");
    await this.#ensurePage(current, "machines", `device-page:${cmdId}`);
    return this.#q.run(() => ACT.runImmediateDeviceChange(this.#rt(), cmdId, ctrl, turn.clientId, run));
  }
  async configurationContext(mod: "appearance" | "models" | "workers", expectedConvId?: number) {
    const { turn, current } = await this.#requireCtx(mod, "请回到发起配置的设置页面继续。", false);
    if (mod === "workers") {
      const s = await this.#snap();
      if (turn.active !== true || current.active !== true || !Number.isSafeInteger(turn.pageGeneration) || turn.pageGeneration! < 1
        || turn.pageGeneration !== current.pageGeneration || turn.target?.kind !== current.target?.kind || turn.target?.id !== current.target?.id
        || (expectedConvId !== undefined && s?.conversationId !== expectedConvId)) throw new Error("智能体设置页面或对话已切换，请重新发起配置。");
    }
    if (current.hasUnsavedChanges) throw new Error("请先保存或放弃页面中的未保存修改。");
    return cp(current);
  }
  readAppearanceCustomization = async () => (await this.configurationContext("appearance")).appearanceCustomization ?? null;
  memoryContext = async () => (await this.#requireCtx("identity", "请在个性与记忆页面继续配置。", true)).turn;
  capabilityContext = async () => (await this.#requireCtx("capabilities", "请在能力与技能页面继续配置。", false)).turn;
  async describeConnection(_input: P.ConnectionDescribeRequest) {
    await this.#requireCtx();
    if (!this.#h.connections) throw new Error("连接授权不可用。");
    throw new Error("请在连接设置中编辑该连接。");
  }
  async workspaceAction(cmdId: string, title: string, changes: string[], run: () => Promise<unknown>, op?: WorkspaceOperation, undo?: WorkspaceUndoSupport) {
    const ctx = await this.capabilityContext();
    return this.#q.run(() => ACT.runWorkspaceAction(this.#rt(), ctx.clientId, cmdId, title, changes, run, op, undo));
  }
  proposeWorkspace(input: WorkspaceProposal) {
    return this.#q.run(async () => this.#workspaceReviews.propose(this.#rt(), await this.capabilityContext(), input, this.#redact));
  }
  async proposeMainSkillChange(conversationId: number, input: SkillReviewInput) {
    if (!this.#h.skills || !await this.#isMainChat(conversationId)) throw new Error("请在主对话中申请管理 Skill。");
    const prior = await this.#existingAction(mainSettingsKey(conversationId, input.commandId), true);
    if (prior) return { status: prior.status === "pending" ? "awaiting_user_confirmation" : prior.status };
    const { title, changes, change } = await bindSkillReview(this.#h.harness, this.#h.skills, input);
    const view = CX.makeSettingsActionView(input.commandId, title, changes.map(this.#redact), {
      fromMainChat: true, requiresConfirmation: true,
      description: `当前 Hub · Skill 目录 v${change.expectedRevision} · 15 分钟内确认有效`,
    });
    const { card } = await showMainSettingsCard(this.#h, {
      view, revision: change.expectedRevision, review: { conversationId, expiresAt: Date.now() + SETTINGS_APPROVAL_MS, skill: change },
    });
    if (!card) throw new Error("未能展示 Skill 确认卡，请在设置页操作。");
    return { status: "awaiting_user_confirmation", cardId: card.cardId };
  }
  proposeAgentConnection(
    id: string, changes: string[], run: (revision: number, checkAuthority: () => void) => Promise<unknown>, conversationId: number,
    target: object,
  ) {
    return this.#q.run(async () => {
      const context = await this.configurationContext("workers", conversationId);
      const revision = this.#h.settings().blocks.roles.revision;
      return this.#workspaceReviews.propose(this.#rt(), context, {
        commandId: id, operation: { connection: target }, title: "连接外部 Agent", changes, revision,
        run: async checkAuthority => {
          await this.configurationContext("workers", conversationId);
          if (this.#h.settings().blocks.roles.revision !== revision) throw new Error("连接设置已更新，请重新发起操作。");
          return run(revision, checkAuthority);
        },
      }, this.#redact);
    });
  }
  proposeAppearanceCustomization(input: P.AppearanceCustomization, cmdId: string) {
    return this.#once(cmdId, async () => {
      const cust = P.validateAppearanceCustomization(input);
      const ctx = await this.configurationContext("appearance");
      return this.#commitAction(cmdId, () => ({
        view: CX.makeSettingsActionView(cmdId, cust.name, ["个人配色与字体"], {
          kind: "appearance-customization", requiresConfirmation: true, clientId: ctx.clientId,
          customization: cust, previousCustomization: ctx.appearanceCustomization ?? null,
        }),
      }));
    });
  }
  async prepareConnection(input: Omit<P.ConnectionPrepareRequest, "clientId">, cmdId: string) {
    const { turn, current } = await this.#requireCtx();
    if (!this.#h.connections) throw new Error("连接授权不可用。");
    if (input.connectionId) throw new Error("请在连接设置中编辑该连接。");
    ACT.assertSafeMcpPrepare(input);
    const pageId = `connection-page:${cmdId}`;
    await this.#ensurePage(current, "connections", pageId);
    return this.#h.connections.prepare({ ...input, clientId: turn.clientId });
  }
  async #existingAction(cmdId: string, fromMain = false) {
    const doc = await this.#snap();
    const f = fromMain ? doc?.mainActions?.[cmdId] : doc?.actions.find((a) => a.view.id === cmdId)?.view;
    return f ? cp(f) : undefined;
  }
  #assertWritable(block: P.SettingsBlockName, cid?: string) {
    const mod = ACT.BLOCK_MODULE[block];
    if (cid) {
      const cur = this.#clients.get(cid)?.ctx;
      if (!cur) throw new Error("请重新打开设置页面后重试。");
      if (cur.hasUnsavedChanges && cur.module === mod) throw new Error("当前页面有尚未保存的修改，请先保存或放弃修改。");
      return;
    }
    for (const { ctx: c } of this.#clients.values())
      if (c.hasUnsavedChanges && c.module === mod) throw new Error("当前设置页面有尚未保存的修改，请先保存或放弃修改。");
  }
  #recordRevs(doc: SettingsAssistantState, fromMain: boolean, convId: number | undefined, entries: Partial<Record<P.SettingsBlockName, number>>) {
    if (fromMain && convId !== undefined) {
      doc.mainObservedRevisions ??= {};
      doc.mainObservedRevisions[String(convId)] = { ...doc.mainObservedRevisions[String(convId)], ...entries };
    } else Object.assign(doc.observedRevisions, entries);
  }
  async #isMainChat(callerConvId?: number) {
    if (callerConvId === undefined) return false;
    const doc = await this.#snap();
    if (isActiveSettingsConversation(callerConvId, doc)) {
      if (doc?.conversationId !== callerConvId) throw new Error("设置对话已切换，请重新发起操作。");
      return false;
    }
    const s = await this.#h.harness.snapshot(KuloStateDoc, BG);
    if (!isOrchestratorConversation(callerConvId as ConversationId, s)) throw new Error("只有主模型或设置会话可以访问全局设置。");
    if (s?.topics?.[s.conversationToTopic?.[String(callerConvId)] ?? "root"]?.deletedAt) throw new Error("会话已删除。");
    return true;
  }
  async read(sectionName = "current", callerConvId?: number) {
    const fromMain = await this.#isMainChat(callerConvId);
    return ACT.readSettingsSection(this.#rt(), sectionName, fromMain, fromMain ? undefined : await this.#turn(), callerConvId);
  }
  async readAction(id: string, cid: number) {
    const main = await this.#isMainChat(cid), snap = await this.#snap();
    const record = main ? snap?.mainActions?.[mainSettingsKey(cid, id)]
      : snap?.conversationId === cid ? snap.actions.find(a => a.view.id === id) : undefined;
    if (!record) return { status: "unavailable" };
    const view = "view" in record ? ACT.resolveDeviceActionView(record, this.#h.deviceController?.()) : record;
    if (view.kind !== "settings") return { status: "unavailable" };
    const error = view.status === "pending" ? record.reviewError : view.status === "failed" ? view.error : undefined;
    return compact({ status: view.status, error: error && this.#redact(error) });
  }
  async promptContext(context?: P.SettingsAssistantContext) {
    const active = context ?? (await this.#turn());
    return CX.formatSettingsPromptContext({
      context: active, appearance: this.#clients.get(active.clientId)?.ctx.appearance ?? active.appearance,
      deviceView: this.#h.deviceController?.()?.view(active.clientId), envs: this.#h.envs(),
    });
  }
  promptTurn = async () => {
    const ctx = await this.#turn();
    return { promptContext: await this.promptContext(ctx), module: ctx.module };
  };
  reviewMainSettings(cid: number, request: Parameters<typeof reviewMainSettings>[2]) {
    return reviewMainSettings(this.#h, cid, request);
  }
  decideMainSettings(tx: CX.SettingsTx, cid: number, request: Parameters<typeof decideMainSettings>[3], owner?: SettingsDecision) {
    return decideMainSettings(this.#h, tx, cid, request, block => this.#assertWritable(block), owner);
  }
  async #proposeBlock(
    block: P.SettingsBlockName, cmdId: string, fromMain: boolean, callerConvId: number | undefined, cid: string | undefined,
    mutate: (s: SettingsAssistantState, doc: KuloDurableSettings) => { expectedRev: number; next?: unknown; keys: string[]; title?: string; changes?: string[]; noop?: P.SettingsAssistantAction; registration?: LocalModelRegisterRequest },
  ): Promise<P.SettingsAssistantAction> {
    let proposal: StoredAction | undefined;
    const view = await this.#commitDoc(async (s, tx) => {
      const source = fromMain ? callerConvId : s.conversationId;
      if (!source || (callerConvId !== undefined && source !== callerConvId)
          || (!fromMain && (!cid || s.turnContext?.clientId !== cid))) throw new Error("设置对话已切换，请重新发起操作。");
      this.#assertWritable(block, cid);
      const doc = await tx.doc(KuloSettingsDoc);
      const res = mutate(s, doc);
      if (res.noop) return res.noop;
      const before = Object.fromEntries(res.keys.map((k) => [k, CX.readNestedField(doc[block], k) ?? null]));
      const preview = cp(doc);
      if (!res.registration) applySettingsBlockUpdate(preview, block, res.expectedRev, res.next);
      const after = Object.fromEntries(res.keys.map((k) => [k, CX.readNestedField(preview[block], k) ?? null]));
      const id = await settingsProposalId(tx, source, cmdId, { block, after,
        registration: res.registration && { ...res.registration, commandId: undefined } });
      const dup = fromMain ? s.mainActions?.[mainSettingsKey(source, id)] : s.actions.find(a => a.view.id === id)?.view;
      if (dup) return cp(dup);
      const changes = (res.changes ?? res.keys.map((k) => ACT.formatSettingsChangeLine(block, doc.roles, k, before[k], after[k])));
      if (res.changes && after.thinkingLevel !== before.thinkingLevel) {
        changes.push(ACT.formatSettingsChangeLine(block, doc.roles, "thinkingLevel", before.thinkingLevel, after.thinkingLevel));
      }
      if (changes.some(c => c.length > 300)) throw new Error("修改明细过长，请在设置页逐项检查后保存。");
      const target = block === "model" ? "模型设置" : block === "executor" ? "执行设置" : "显示设置";
      const actionView = CX.makeSettingsActionView(
        cmdId, res.title ?? `修改${target}`, changes.map(c => this.#redact(c)),
        { requiresConfirmation: true, clientId: cid, fromMainChat: fromMain || undefined,
          description: `当前 Hub · ${target} v${res.expectedRev} · 15 分钟内确认有效` },
      );
      proposal = cp({ view: actionView, block, before, after, revision: res.expectedRev,
        review: compact({ conversationId: source, expiresAt: Date.now() + SETTINGS_APPROVAL_MS,
          principal: cid ? this.#clients.get(cid)?.principal : undefined, registration: res.registration }) });
      if (!fromMain) s.actions.push(proposal);
      return cp(actionView);
    });
    if (fromMain && proposal) await showMainSettingsCard(this.#h, proposal);
    if (!fromMain) await this.#emit();
    return view;
  }
  async update(block: P.SettingsBlockName, rawChanges: string, _title: string, cmdId: string, callerConvId?: number) {
    const fromMain = await this.#isMainChat(callerConvId);
    return this.#once(fromMain ? mainSettingsKey(callerConvId!, cmdId) : cmdId, async () => {
      const changes = ACT.parseSettingsUpdateChanges(block, rawChanges);
      const ctx = fromMain ? undefined : await this.#turn();
      this.#assertWritable(block, ctx?.clientId);
      return this.#q.run(async () => {
        const ms = this.#h.settings().blocks.model;
        if (block === "model") ACT.validateSettingsModelChange(changes, ms.value, await this.#h.providers());
        return this.#proposeBlock(block, cmdId, fromMain, callerConvId, ctx?.clientId, (s, doc) => {
          const expectedRev = fromMain ? s.mainObservedRevisions?.[String(callerConvId)]?.[block] : s.observedRevisions[block];
          if (expectedRev === undefined) throw new Error("请先读取相关设置再修改。");
          const next = cp(doc[block]) as unknown as Record<string, unknown>;
          for (const [k, v] of Object.entries(changes)) CX.assignNestedField(next, k, v);
          return { expectedRev, next, keys: Object.keys(changes) };
        });
      });
    }, fromMain);
  }
  removeConnection(providerId: string, cmdId: string) {
    return this.#once(cmdId, async () => {
      const ctx = await this.#turn();
      this.#assertWritable("model", ctx.clientId);
      return this.#commitAction(cmdId, async (s, tx) => {
        this.#assertWritable("model", ctx.clientId);
        const principal = this.#clients.get(ctx.clientId)?.principal;
        if (!principal || !s.conversationId || s.turnContext?.clientId !== ctx.clientId) throw new Error("请重新发起移除连接。");
        const proposal = ACT.buildRemoveConnectionAction(await tx.doc(KuloSettingsDoc), providerId, cmdId);
        proposal.review = { principal, conversationId: s.conversationId, expiresAt: Date.now() + SETTINGS_APPROVAL_MS };
        return proposal;
      });
    });
  }
  async lookupModelMetadata(input: { providerId?: string; preset?: string; api?: P.CustomProviderApi; modelIds?: string[]; forceRefresh?: boolean }) {
    await this.#turn();
    if (!this.#h.resolveModelMetadata) throw new Error("模型元数据目录当前不可用。");
    const ms = this.#h.settings().blocks.model;
    await this.#commitDoc((s) => void (s.observedRevisions.model = ms.revision));
    return ACT.lookupModelMetadataView(input, ms.value, await this.#h.providers(), {
      resolve: this.#h.resolveModelMetadata, refresh: this.#h.refreshModelMetadata, redact: this.#redact,
    });
  }
  calibrateModels(rawUpdates: string, _title: string | undefined, cmdId: string) {
    return this.#once(cmdId, async () => {
      const ctx = await this.#turn();
      this.#assertWritable("model", ctx.clientId);
      const updates = ACT.parseModelCalibrationUpdates(rawUpdates, this.#redact);
      const catalog = await this.#h.providers();
      return this.#q.run(() => this.#proposeBlock("model", cmdId, false, undefined, ctx.clientId, (s, doc) => {
        const expectedRev = s.observedRevisions.model;
        if (expectedRev === undefined) throw new Error("请先读取模型配置或查询模型目录后再执行校准。");
        if (doc.revisions.model !== expectedRev) throw new Error("模型设置已被其他操作修改，请重新读取后再校准。");
        const next = cp(doc.model);
        const { touchedKeys, changes, changedProviders, changedModels } = ACT.applyCalibrationUpdatesToModelConfig(next, updates, catalog, this.#h.isOfficialNativeSearchAllowed);
        if (!changes.length) {
          return {
            expectedRev, next, keys: [],
            noop: CX.makeSettingsActionView(cmdId, "模型配置无需调整", ["所选模型的当前参数已与目标配置一致，无需修改。"], { status: "applied" }),
          };
        }
        return {
          expectedRev, next, keys: [...touchedKeys],
          title: `校准模型配置（${changedProviders.size} 个连接 · ${changedModels} 个模型）`,
          changes,
        };
      }));
    });
  }
  async registerLocalModel(input: LocalModelRegisterRequest, callerConvId?: number, signal?: AbortSignal) {
    if (!this.#h.registerLocalModel) throw new Error("当前环境不支持本地模型直连注册。");
    for (const { ctx: c } of this.#clients.values())
      if (c.active && c.module === "models" && c.hasUnsavedChanges) throw new Error("模型设置页有尚未保存的修改，请先保存或放弃修改后再注册本地模型。");
    signal?.throwIfAborted();
    const fromMain = await this.#isMainChat(callerConvId);
    const cid = fromMain ? undefined : (await this.#turn()).clientId;
    const reg = localModelRegistration(input);
    return this.#q.run(() => this.#proposeBlock("model", input.commandId, fromMain, callerConvId, cid, (_s, doc) => ({
      expectedRev: doc.revisions.model, registration: reg, title: "注册本地模型连接", keys: [],
      changes: [
        `${reg.name} · ${reg.api} · ${reg.baseUrl}`,
        reg.providerId ? `更新连接 ${reg.providerId}` : "按地址更新或新增本地连接",
        ...(reg.modelIds?.length ? reg.modelIds.map(id => `模型 ${id}`) : ["添加该地址发现的对话模型"]),
        reg.verifyModelId ? `连接测试 ${reg.verifyModelId}` : "检查模型列表，无法发现时测试首个指定模型",
        ...(reg.setDefaultModelId ? [`设为默认模型 ${reg.setDefaultModelId}`] :
          !doc.model.defaultModel && !doc.model.mainBrain ? ["首个对话模型将设为默认模型"] : []),
      ],
    })));
  }
  async clientAction(
    kind: "appearance" | "navigate", values: Pick<P.SettingsAssistantAction, "appearance" | "module" | "intent">, cmdId: string, callerConvId?: number,
  ): Promise<P.SettingsAssistantAction | { status: "unavailable"; reason: string }> {
    const fromMain = await this.#isMainChat(callerConvId);
    const ex = await this.#existingAction(cmdId);
    if (ex) return ex;
    if (kind === "navigate") ACT.assertNavigateIntentMatches(values.module, values.intent);
    const target = fromMain ? await this.#resolveMainChatClient(callerConvId) : await this.#turn();
    if (!target) {
      return {
        status: "unavailable",
        reason: this.#clients.size > 1 ? "当前有多个客户端窗口在线，无法唯一确认目标窗口；请在要操作的窗口里直接打开对应设置页。"
          : "当前未检测到在线界面窗口，无法自动执行界面操作；请直接在客户端界面中打开对应设置页。",
      };
    }
    return this.#commitAction(cmdId, (s) => {
      if (!fromMain && kind === "navigate" && values.module && values.module !== "workers") {
        const slot = this.#clients.get(target.clientId);
        if (slot && !slot.ctx.hasUnsavedChanges) slot.ctx = { ...slot.ctx, module: values.module };
        if (s.turnContext && !s.turnContext.hasUnsavedChanges) s.turnContext.module = values.module;
      }
      const prevApp = fromMain ? target.appearance : (this.#clients.get(target.clientId)?.ctx.appearance ?? target.appearance);
      return { view: ACT.buildClientActionView(kind, values, cmdId, target.clientId, fromMain, prevApp) };
    });
  }
  async decide(actionId: string, decision: P.SettingsAssistantDecision, clientId: string, error?: string, expectedTopicId?: string | null, principal?: string) {
    if (!["confirm", "reject", "undo", "client-applied", "client-failed"].includes(decision)) throw new Error("无效的操作决定。");
    const read = async () => {
      const snap = await this.#snap();
      const client = this.#clients.get(clientId);
      if (principal !== undefined && client?.principal !== principal)
        throw new Error("设置窗口的登录身份已变化，请回到原窗口操作。");
      if (expectedTopicId !== undefined && decision !== "client-applied" && decision !== "client-failed") assertExpectedTopic(snap, expectedTopicId);
      const action = snap?.actions.find(i => i.view.id === actionId);
      const view = action?.view;
      if (this.#h.owner && action && view?.kind === "settings" &&
          ((decision === "confirm" && (view.status === "pending" || (view.clientOperation && view.status === "submitted")))
            || (decision === "undo" && view.status === "applied" && view.canUndo))) {
        if (this.#closed || !client || view.historical || (view.clientId && view.clientId !== clientId)
          || (action.review?.principal && action.review.principal !== client.principal))
          throw new Error("请回到原设置窗口核对这次操作。");
        if (action.review && decision === "confirm" && !action.cleanupPending)
          checkReview(action, snap!.conversationId, client.principal);
        return { action, review: true, conversationId: snap!.conversationId };
      }
      return { action, review: false };
    };
    const initial = this.#h.owner ? await read() : undefined;
    const owner = initial?.review && initial.action && initial.conversationId != null
      ? await reviewSettingsChange(this.#h, initial.action, initial.conversationId, decision === "undo") : undefined;
    await this.#q.run(async () => {
      const { action, review, conversationId } = await read();
      const clientWillContinue = decision === "confirm" && action?.view.clientOperation;
      if (review) {
        if (!action || !owner || owner.fingerprint !== settingsFingerprint(action) || conversationId !== initial?.conversationId)
          throw new Error("操作已变化，请在原设置窗口重新核对。");
        if (!owner.approved) {
          if (decision === "undo" || action.cleanupPending) return;
          decision = "reject";
        }
      }
      if (action?.review?.workspaceRef && action.view.status === "pending")
        return this.#workspaceReviews.decide(this.#rt(), action, decision, clientId);
      await ACT.executeSettingsDecision(this.#rt(), action, actionId, decision, clientId, error);
      // A successful acknowledgement lets the client proceed with its own
      // device transition. Dismissed and stale requests must not grant it.
      if (clientWillContinue) {
        const status = (await this.#snap())?.actions.find(a => a.view.id === actionId)?.view.status;
        if (decision === "reject" || status === "rejected")
          throw new KuloHttpError(409, "settings_owner_cancelled", "已取消切换设备。");
        if (status !== "submitted") throw new Error("操作已失效，未授权切换设备。");
      }
    });
  }
}

export function createSettingsAssistantExtension(get: () => SettingsAssistant) {
  const rethrowErr = (e: unknown): never => {
    throw e;
  };
  return defineExtension({
    name: "kulo-settings-assistant",
    sections: [section("kulo_settings", async () => buildSettingsAssistantPrompt(await get().promptTurn()), { tag: false })],
    tools: [
      defineJsonTool({
        name: "kulo_connection_prepare",
        description:
          "Open a secret/authorization form in the right-hand Settings chat for preset apps (`category='app'`, `app_id`), "
          + "remote official/custom MCP apps (`kind='mcp'`, `mcp_preset_id` or public HTTPS `url`), or website/server logins "
          + "(`category='credential'`). Accepts public metadata and field labels only—"
          + "never secret values, local stdio commands, or loopback/private URLs. 关键词：准备连接表单 录入密码密钥 新增SSH服务器账号 连接MCP应用",
        parameters: toolObj({
          kind: optEnum(["ssh", "account", "api-key", "custom", "app", "mcp"]),
          category: optEnum(["app", "credential"]), app_id: optEnum(["messages", "mail", "github", "figma"]),
          mcp_preset_id: optStr(), mcp_auth_mode: optEnum(["oauth", "bearer", "header", "none"]),
          connection_id: optStr(), name: optStr(), host: optStr(), port: optNum(), username: optStr(), url: optStr(),
          auth_type: optEnum(["bearer", "basic", "header"]), header_name: optStr(),
          type_label: optStr(), instructions: optStr(), credential_fields: opt(arr(obj({ key: str(), label: str() }))),
        }),
        deferred: true, replay: "safe", catchError: rethrowErr,
        execute: async (a, api) => get().prepareConnection(ACT.mapConnectionPrepareArgs(a), api.callId),
      }),
      defineJsonTool({
        name: "kulo_settings_remove_connection",
        description: "Propose removing a custom model connection via a user confirmation card (not applied until confirmed). 关键词：移除模型连接 删除自定义供应商连接",
        parameters: toolObj({ provider_id: str() }), deferred: true, catchError: rethrowErr,
        execute: async (a, api) => get().removeConnection(a.provider_id, api.callId),
      }),
    ],
  });
}
