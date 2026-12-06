import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
  AgentDoc, defineExtension, defineTool, section,
  type Conversation, type ConversationId, type Harness, type ToolRegistration,
} from "@earendil-works/pi-durable";
import { arr, obj, opt, str } from "@earendil-works/pi-schema";
import * as P from "@kulo/protocol";
import { SerialQueue } from "./core/json-store.js";
import { jsonToolResult, optEnum, optNum, optStr, toolObj } from "./core/tool-helpers.js";
import { compact } from "./core/validation.js";
import type { LocalModelRegisterRequest } from "./model-configuration.js";
import { buildSettingsAssistantPrompt } from "./prompts.js";
import { clonePlain as cp } from "./provider-connections.js";
import { SETTINGS_ASSISTANT_MAX_TURNS } from "./run-health-policy.js";
import * as SA from "./settings-assistant-actions.js";
import * as SC from "./settings-assistant-calibration.js";
import * as CX from "./settings-client-context.js";
import {
  isActiveSettingsConversation, isMainOrchestratorConversation, isSettingsTopicDeleted,
  parseSettingsTopicConversationId, SettingsAssistantDoc, settingsTopicId,
  type DeviceAssistantOperation, type SettingsAssistantState, type SettingsSessionCommand as SessionCommand,
  type StoredSettingsAction as StoredAction, type WorkspaceOperation, type WorkspaceUndoBefore,
  type WorkspaceUndoOperation, type WorkspaceUndoSupport,
} from "./settings-doc.js";
import { applySettingsBlockUpdate, KuloSettingsDoc, type KuloDurableSettings } from "./settings.js";
import { isActiveRootConversation, isOrchestratorConversation, KuloStateDoc } from "./state.js";
import type { DeviceAssistantHost, HubDeviceController } from "./tools-devices.js";

export {
  isActiveSettingsConversation, isMainOrchestratorConversation, isSettingsTopicDeleted,
  parseSettingsTopicConversationId, SettingsAssistantDoc, settingsTopicId,
  type DeviceAssistantOperation, type SettingsAssistantState, type WorkspaceOperation,
  type WorkspaceUndoBefore, type WorkspaceUndoOperation, type WorkspaceUndoSupport,
};
export const validateSettingsAssistantContext = CX.validateSettingsContextInput;

const MODULE_TOOL_POOL = new Set([
  "kulo_settings_update", "kulo_settings_remove_connection", "kulo_identity_read", "kulo_identity_propose",
  "kulo_relationship_update", "kulo_settings_appearance", "kulo_connections", "kulo_connection_describe",
  "kulo_connection_prepare", "kulo_assistant_read", "kulo_assistant_configure", "kulo_spark_mail",
  "kulo_home_assistant", "kulo_lark_bridge", "kulo_status", "kulo_stop", "web_fetch",
]);
const topicId = (id: number | null | undefined) => (id == null ? null : settingsTopicId(id));
type Tx = Parameters<Parameters<Harness["commit"]>[0]>[0];

export class SettingsAssistant implements DeviceAssistantHost {
  readonly #h: CX.SettingsAssistantHost;
  readonly #ctx = new Map<string, P.SettingsAssistantContext>();
  readonly #localDisp = new Map<string, boolean>();
  readonly #principals = new Map<string, string>();
  readonly #topicClients = new Map<string, string>();
  readonly #q = new SerialQueue();
  readonly #titles: CX.SettingsTitleRunner;
  #conv: Conversation | null = null;
  #obs: CX.SettingsConversationObservation | null = null;
  #emitSeq = 0; #lastEmit = 0;
  #restore: Promise<Conversation | null> | null = null;
  #closed = false;

  constructor(host: CX.SettingsAssistantHost) {
    this.#h = host;
    this.#titles = new CX.SettingsTitleRunner(host, (t) => this.#redact(t), () => this.#emit());
  }

  #redact(text: string) { return this.#h.connections?.redact(text) ?? P.redactSensitiveText(text); }
  #snap(ctx: Context = BACKGROUND_CONTEXT) { return this.#h.harness.snapshot(SettingsAssistantDoc, ctx); }
  #commitDoc<T>(fn: (s: SettingsAssistantState, tx: Tx) => T | Promise<T>) {
    return this.#h.harness.commit(async (tx) => fn(await tx.doc(SettingsAssistantDoc), tx), BACKGROUND_CONTEXT);
  }
  #actionCtrl(): SA.SettingsActionCtrl {
    return {
      host: this.#h, emit: () => this.#emit(), isClosed: () => this.#closed,
      mutateAction: (id, fn) => this.#mutateAction(id, fn), hasClient: (c) => this.#ctx.has(c),
      hasUnsavedChanges: (c) => Boolean(this.#ctx.get(c)?.hasUnsavedChanges),
      assertWritable: (b, c) => this.#assertWritable(b, c),
    };
  }

  async start() {
    if (await this.#titles.start()) {
      await CX.restoreSettingsHistory(this.#h.harness, (t) => this.#redact(t));
      await this.#ensureConv(false);
      this.#titles.observe(await this.#snapshot());
    }
  }

  updateContext(context: P.SettingsAssistantContext, auth?: { isLocalDisplay?: boolean; principalId?: string }) {
    const next = validateSettingsAssistantContext(context);
    this.#ctx.set(next.clientId, next);
    if (auth?.isLocalDisplay !== undefined) this.#localDisp.set(next.clientId, auth.isLocalDisplay);
    if (auth?.principalId) this.#principals.set(next.clientId, auth.principalId);
  }
  noteTopicClient(tid: string, cid: string) { if (tid && cid && this.#ctx.has(cid)) this.#topicClients.set(tid, cid); }
  forgetContext(cid: string) {
    this.#ctx.delete(cid); this.#localDisp.delete(cid); this.#principals.delete(cid);
    for (const [t, c] of this.#topicClients) if (c === cid) this.#topicClients.delete(t);
  }
  async refreshIfConversation(convId: number) { if (!this.#closed && Number(this.#conv?.id) === convId) await this.#emit(); }
  async close() { this.#closed = true; this.#obs?.detach(); this.#obs = null; await this.#titles.close(); this.#ctx.clear(); }

  async #resolveMainChatClient(callerConvId?: number) {
    if (callerConvId !== undefined) {
      const s = await this.#h.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT);
      const topic = s?.conversationToTopic?.[String(callerConvId)] ?? (isActiveRootConversation(callerConvId, s) ? "root" : undefined);
      const cid = topic ? this.#topicClients.get(topic) : undefined;
      if (cid && this.#ctx.has(cid)) return this.#ctx.get(cid);
    }
    return this.#ctx.size === 1 ? [...this.#ctx.values()][0] : undefined;
  }

  async getSnapshot(): Promise<P.SettingsAssistantSnapshot> {
    const snap = this.#conv && this.#obs ? await this.#snapshot() : await this.#q.run(async () => {
      await CX.restoreSettingsHistory(this.#h.harness, (t) => this.#redact(t));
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
      actions: cp(doc?.actions.map((a) => SA.resolveDeviceActionView(a, ctrl)) ?? []),
      conversations: cp(Object.values(doc?.conversations ?? {})
        .filter((i) => !doc?.deletedConversationIds?.includes(Number(i.view.topicId.slice(9))))
        .map((i) => i.view)
        .sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || Number(b.topicId.slice(9)) - Number(a.topicId.slice(9)))),
    };
  }

  async renameConversation(targetTopicId: string, rawTitle: string): Promise<P.TopicSummary> {
    const id = SA.parseSettingsTopicIdStrict(targetTopicId, false)!;
    const title = this.#redact(rawTitle.trim()).slice(0, 80);
    if (!title) throw new Error("会话名称无效。");
    const updated = await this.#commitDoc((s) => {
      const sess = s.conversations?.[String(id)];
      if (!sess || s.deletedConversationIds?.includes(id)) throw new Error("设置对话不存在。");
      sess.view.title = title; sess.view.updatedAt = Date.now();
      const job = s.titleJobs?.[String(id)];
      if (job?.status === "pending") job.status = "cancelled";
      return cp(sess.view);
    });
    this.#titles.cancel(id);
    await this.#emit();
    return { id: updated.topicId, conversationId: id, title: updated.title, createdAt: updated.createdAt, updatedAt: updated.updatedAt };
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
    if (this.#restore) { await this.#restore; return this.#conv || (create ? this.#ensureConv(true) : null); }
    this.#restore = this.#restoreConv(create);
    try { return await this.#restore; } finally { this.#restore = null; }
  }

  async #restoreConv(create: boolean): Promise<Conversation | null> {
    const doc = await this.#snap();
    let conv: Conversation | null = null;
    if (doc?.conversationId != null) {
      conv = (await this.#h.harness.conversation(doc.conversationId as ConversationId, BACKGROUND_CONTEXT)) ?? null;
      if (!conv) throw new Error("设置助手对话不存在。");
    } else if (create) {
      conv = await this.#h.harness.createConversation({ ownership: { kind: "ownerless" }, agent: this.#agent(doc?.turnContext ?? undefined) }, BACKGROUND_CONTEXT);
      await this.#commitDoc((s) => {
        s.conversationId = Number(conv!.id); s.conversations ??= {};
        const now = Date.now();
        s.conversations[String(conv!.id)] = CX.saveSettingsConversation(s, { topicId: topicId(Number(conv!.id))!, title: "", createdAt: now, updatedAt: now });
      });
    }
    if (!conv) return null;
    const convNum = Number(conv.id);
    await this.#h.hydrateConversation?.(convNum);
    const attached = await CX.attachSettingsConversationObservation(this.#h.harness, conv.id, { min: 80, max: 160 }, (_v, src) => {
      if (this.#obs === src && !this.#closed) void this.#emit(src, true).catch(() => {});
    });
    if (!this.#h.display(attached.view, convNum).live.busy) {
      try { await this.#configureConv(conv, doc?.turnContext ?? undefined, false, BACKGROUND_CONTEXT); }
      catch (err) { attached.detach(); throw err; }
    }
    if (this.#closed) { attached.detach(); return null; }
    this.#conv = conv; this.#obs = attached; attached.activate();
    return conv;
  }

  async send(
    content: string, context: P.SettingsAssistantContext, requestId?: string, attachments: P.ChatAttachment[] = [],
    principalId = "local", expectedTopicId?: string | null, auth?: { isLocalDisplay?: boolean },
  ) {
    context = validateSettingsAssistantContext(context);
    if (!this.#ctx.has(context.clientId)) {
      this.updateContext(context, { ...auth, principalId });
    } else {
      if (auth?.isLocalDisplay !== undefined) this.#localDisp.set(context.clientId, auth.isLocalDisplay);
      this.#principals.set(context.clientId, principalId);
    }
    if (!Array.isArray(attachments)) throw new Error("无效的设置附件列表。");
    if (typeof content !== "string" || (!content.trim() && !attachments.length) || content.length > 32_000) {
      throw new Error("请输入设置需求或添加附件（文字最多 32000 字）。");
    }
    await this.#q.run(async () => {
      const doc = await this.#snap();
      if (requestId && doc?.submitted.includes(requestId)) return;
      if (expectedTopicId !== undefined) SA.assertExpectedSettingsTopic(doc, expectedTopicId);
      if (!this.#h.settings().blocks.model.value.defaultModel.trim()) {
        throw Object.assign(new Error("请先连接并选择一个模型。"), { code: "model_not_selected" });
      }
      await CX.restoreSettingsHistory(this.#h.harness, (t) => this.#redact(t));
      const conv = (await this.#ensureConv(true))!;
      if (await this.#isBusy(conv)) throw new Error("设置助手正在处理上一条请求。");
      const text = this.#h.processText ? (await this.#h.processText(content, requestId ? `settings:${context.clientId}:${requestId}` : undefined)).text : content;
      const prepared = this.#h.prepareInput(text.trim(), attachments, principalId);
      const { sourceDevice } = CX.resolveSettingsDeviceContext({ principalId, deviceView: this.#h.deviceController?.()?.view(context.clientId), envs: this.#h.envs() });
      const entry = CX.buildSettingsUserEntry({ text: text.trim(), attachments: prepared.attachments, source: sourceDevice, requestId });
      await this.#configureConv(conv, context, false, BACKGROUND_CONTEXT);
      await this.#commitDoc(async (s, tx) => {
        const settings = await tx.doc(KuloSettingsDoc);
        await conv.submit(tx, { type: "input", content: prepared.content, entry, whenBusy: "reject", ...(requestId ? { requestId } : {}) });
        s.turnContext = cp(context);
        s.observedRevisions = cp(settings.revisions);
        delete s.observedWorkspace;
        const hist = s.conversations![String(conv.id)]!;
        const attNames = prepared.attachments.map((a) => a.name);
        if (!hist.view.title) hist.view.title = CX.settingsTitleFallback(text.trim() || attNames.join("、"), (t) => this.#redact(t));
        s.titleJobs ??= {};
        s.titleJobs[String(conv.id)] ??= CX.createSettingsTitleJob(text, attNames, hist.view.title, (t) => this.#redact(t));
        hist.view.module ??= context.module;
        hist.view.updatedAt = Date.now();
        if (requestId) s.submitted = [...s.submitted, requestId].slice(-256);
      });
      this.#h.bindAttachments(prepared.attachments, Number(conv.id), principalId);
      await this.#emit();
    });
  }

  async abort(expectedTopicId?: string | null) {
    const s = await this.#snap();
    if (expectedTopicId !== undefined) SA.assertExpectedSettingsTopic(s, expectedTopicId);
    if (s?.conversationId == null) return;
    const conv = await this.#h.harness.conversation(s.conversationId as ConversationId, BACKGROUND_CONTEXT);
    if (!conv) throw new Error("设置助手对话不存在。");
    await conv.abort(BACKGROUND_CONTEXT);
  }

  async #isBusy(conv: Conversation, ctx: Context = BACKGROUND_CONTEXT) {
    if (Number(this.#conv?.id) === Number(conv.id) && this.#obs) return this.#h.display(this.#obs.view, Number(conv.id)).live.busy;
    const p = await conv.watch(ctx, { min: 1, max: 1 });
    try { return this.#h.display(p.value, Number(conv.id)).live.busy; } finally { await p.stop(); }
  }
  async #assertIdle(conv: Conversation | null) { if (conv && await this.#isBusy(conv)) throw new Error("请先停止当前请求，再切换设置对话。"); }
  async #watchSelected() {
    this.#obs?.detach(); this.#obs = null; this.#conv = null;
    await this.#ensureConv(false); await this.#emit(); this.#titles.observe(await this.#snapshot());
  }

  async #runSessionCmd(kind: SessionCommand["kind"], exp: string | null, reqId: string | undefined, target: string | undefined, run: (cur: Readonly<SettingsAssistantState> | undefined) => Promise<void>) {
    SA.parseSettingsTopicIdStrict(exp);
    await this.#q.run(async () => {
      const before = await this.#snap();
      const prev = reqId ? before?.sessionCommands?.find((c) => c.requestId === reqId) : undefined;
      if (prev) {
        if (prev.kind !== kind || prev.expectedTopicId !== exp || (target !== undefined && prev.topicId !== target)) throw new Error("设置对话请求标识已被使用。");
        return this.#emit();
      }
      if (kind === "delete" && target && before?.deletedConversationIds?.includes(Number(target.slice(9)))) return this.#emit();
      SA.assertExpectedSettingsTopic(before, exp);
      await CX.restoreSettingsHistory(this.#h.harness, (t) => this.#redact(t));
      await run(await this.#snap());
    });
  }

  async newConversation(exp: string | null, reqId?: string) {
    return this.#runSessionCmd("new", exp, reqId, undefined, async () => {
      await this.#assertIdle(await this.#ensureConv(false));
      const conv = await this.#h.harness.createConversation({ ownership: { kind: "ownerless" }, agent: this.#agent() }, BACKGROUND_CONTEXT);
      await this.#commitDoc((s) => SA.applySessionTransition(s, "new", Number(conv.id), settingsTopicId(Number(conv.id)), exp, reqId));
      await this.#watchSelected();
    });
  }

  async selectConversation(sel: string, exp: string | null, reqId?: string) {
    const id = SA.parseSettingsTopicIdStrict(sel, false)!;
    return this.#runSessionCmd("select", exp, reqId, sel, async (cur) => {
      if (!cur?.conversations?.[String(id)] || cur.deletedConversationIds?.includes(id)) throw new Error("设置历史对话不存在。");
      await this.#assertIdle(await this.#ensureConv(false));
      if (cur.conversationId !== id) {
        const t = await this.#h.harness.conversation(id as ConversationId, BACKGROUND_CONTEXT);
        if (!t) throw new Error("设置历史对话不存在。");
        await this.#assertIdle(t);
      }
      await this.#commitDoc((s) => SA.applySessionTransition(s, "select", id, sel, exp, reqId));
      await this.#watchSelected();
    });
  }

  async deleteConversation(sel: string, exp: string | null, reqId?: string) {
    const id = SA.parseSettingsTopicIdStrict(sel, false)!;
    return this.#runSessionCmd("delete", exp, reqId, sel, async (cur) => {
      if (!cur?.conversations?.[String(id)]) throw new Error("设置历史对话不存在。");
      const active = cur.conversationId === id;
      if (active) await this.#assertIdle(await this.#ensureConv(false));
      const titleConvId = await this.#commitDoc((s) => SA.applySessionTransition(s, "delete", id, sel, exp, reqId));
      this.#titles.cancel(id, titleConvId);
      if (active) await this.#watchSelected(); else await this.#emit();
    });
  }

  async reconfigureActiveConversation(ctx: Context = BACKGROUND_CONTEXT) {
    if (this.#closed) return;
    const doc = await this.#snap(ctx);
    if (doc?.conversationId == null || doc.deletedConversationIds?.includes(doc.conversationId)) return;
    const conv = this.#conv && Number(this.#conv.id) === doc.conversationId ? this.#conv : await this.#h.harness.conversation(doc.conversationId as ConversationId, ctx);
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
    if (preserveBusy) {
      const cur = await conv.agent(ctx);
      await conv.configure({ ...nextAgent, modelTools, model: cur.model, thinkingLevel: cur.thinkingLevel }, ctx);
    } else await conv.configure({ ...nextAgent, modelTools }, ctx);
  }

  async #turn(): Promise<P.SettingsAssistantContext> {
    const doc = await this.#snap();
    if (!doc?.turnContext) throw new Error("没有正在进行的设置请求。");
    return cp(doc.turnContext);
  }

  async #requireCtx(mod?: P.SettingsAssistantModule, msg?: string, requireClean = true) {
    const turn = await this.#turn();
    const current = this.#ctx.get(turn.clientId);
    if (mod ? (turn.module !== mod || !current || current.module !== mod) : !current) throw new Error(msg ?? "设置窗口已断开。");
    if (requireClean && current!.hasUnsavedChanges) throw new Error("请先保存或放弃页面中的未保存修改。");
    return { turn, current: current! };
  }

  #agent(context?: P.SettingsAssistantContext) {
    const mod = context?.module;
    const modExts: Partial<Record<P.SettingsAssistantModule, CX.SettingsAssistantHost["modelExtensions"]>> = {
      capabilities: this.#h.capabilityExtensions, identity: this.#h.memoryExtensions,
      appearance: this.#h.appearanceExtensions, models: this.#h.modelExtensions,
      workers: context?.active === true ? this.#h.agentConfigurationExtensions : undefined,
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

  async #commitAction(cmdId: string, build: (s: SettingsAssistantState, tx: Tx) => Promise<StoredAction> | StoredAction) {
    return this.#q.run(async () => {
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
  }

  async readDevices() { const ctrl = this.#h.deviceController?.(); return ctrl ? ctrl.view((await this.#turn()).clientId) : { unavailable: true as const }; }
  resolveStagedJoin(joinRef: string) { if (!this.#h.joinStaging) throw new Error("当前环境不支持设备接入配对。"); return { hubUrl: this.#h.joinStaging.resolve(joinRef).hubUrl }; }
  async hasRunningLocalTasks() { return (await this.#h.hasRunningLocalTasks?.()) ?? false; }
  async openDeviceDialog(intent: "add-device" | "join-device", cmdId: string) {
    const res = await this.clientAction("navigate", { module: "machines", intent }, cmdId);
    if (!("id" in res)) throw new Error(res.reason);
    return res;
  }

  async proposeDeviceOperation(input: { commandId: string; title: string; description?: string; changes: string[]; operation: DeviceAssistantOperation; clientOperation?: P.SettingsAssistantAction["clientOperation"]; autoNavigateMachines?: boolean }) {
    const ex = await this.#existingAction(input.commandId);
    if (ex) return ex;
    const { turn, current } = await this.#requireCtx();
    if (input.operation.kind === "device-join") {
      const ctrl = this.#h.deviceController?.();
      if (!ctrl?.canSwitchRole() || !ctrl.joinPeer || !ctrl.view(turn.clientId).canSwitchRole) throw new Error("当前运行模式不支持直接切换接入其他主机。");
    }
    if (input.autoNavigateMachines && current.module !== "machines") await this.clientAction("navigate", { module: "machines" }, `device-page:${input.commandId}`);
    return this.#commitAction(input.commandId, () => ({
      view: compact({
        id: input.commandId, kind: "settings" as const, title: input.title.slice(0, 100), description: input.description?.slice(0, 300),
        changes: input.changes.map((e) => e.slice(0, 300)), status: "pending" as const, requiresConfirmation: true,
        canUndo: false, clientId: turn.clientId, clientOperation: input.clientOperation,
      }),
      deviceOperation: cp(input.operation),
    }));
  }

  async applyImmediateDeviceChange(cmdId: string, run: (c: HubDeviceController, cid: string) => Promise<{ title: string; changes: string[]; result: unknown; pendingOperation?: { description?: string; operation: DeviceAssistantOperation } }>) {
    const { turn, current } = await this.#requireCtx();
    const ctrl = this.#h.deviceController?.();
    if (!ctrl) throw new Error("当前环境不支持设备互联管理。");
    if (current.module !== "machines") await this.clientAction("navigate", { module: "machines" }, `device-page:${cmdId}`);
    return this.#q.run(() => SA.runImmediateDeviceChange(cmdId, turn, ctrl, run, this.#actionCtrl()));
  }

  async configurationContext(mod: "appearance" | "models" | "workers", expectedConvId?: number): Promise<P.SettingsAssistantContext> {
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

  async readAppearanceCustomization() { return (await this.configurationContext("appearance")).appearanceCustomization ?? null; }
  async memoryContext() { return (await this.#requireCtx("identity", "请在个性与记忆页面继续配置。", true)).turn; }
  async capabilityContext() { return (await this.#requireCtx("capabilities", "请在能力与技能页面继续配置。", false)).turn; }
  async describeConnection(input: P.ConnectionDescribeRequest) { await this.#requireCtx(); if (!this.#h.connections) throw new Error("连接授权不可用。"); return this.#h.connections.describe(input); }
  async workspaceAction(cmdId: string, title: string, changes: string[], run: () => Promise<unknown>, op?: WorkspaceOperation, undo?: WorkspaceUndoSupport) {
    const ctx = await this.capabilityContext();
    return this.#q.run(() => SA.runWorkspaceAction(cmdId, title, changes, run, op, undo, ctx, this.#actionCtrl()));
  }
  async proposeAppearanceCustomization(input: P.AppearanceCustomization, cmdId: string) {
    const ex = await this.#existingAction(cmdId);
    if (ex) return ex;
    const cust = P.validateAppearanceCustomization(input);
    const ctx = await this.configurationContext("appearance");
    return this.#commitAction(cmdId, () => ({
      view: {
        id: cmdId, kind: "appearance-customization", title: cust.name, changes: ["个人配色与字体"], status: "pending",
        requiresConfirmation: true, canUndo: false, clientId: ctx.clientId, customization: cust, previousCustomization: ctx.appearanceCustomization ?? null,
      },
    }));
  }
  async prepareConnection(input: Omit<P.ConnectionPrepareRequest, "clientId">, cmdId: string) {
    const { turn, current } = await this.#requireCtx();
    if (!this.#h.connections) throw new Error("连接授权不可用。");
    SA.assertSafeMcpPrepare(input, input.connectionId ? this.#h.connections.getConnectionRecord(input.connectionId) : undefined);
    if (current.module !== "connections") await this.clientAction("navigate", { module: "connections" }, `connection-page:${cmdId}`);
    return this.#h.connections.prepare({ ...input, clientId: turn.clientId });
  }

  async #existingAction(cmdId: string, fromMain = false) {
    const doc = await this.#snap();
    const f = fromMain ? doc?.mainActions?.[cmdId] : doc?.actions.find((a) => a.view.id === cmdId)?.view;
    return f ? cp(f) : undefined;
  }
  async #mutateAction(actionId: string, fn: (item: StoredAction) => void) {
    await this.#commitDoc((s) => { const item = s.actions.find((e) => e.view.id === actionId); if (item) fn(item); });
    await this.#emit();
  }
  #assertWritable(block: P.SettingsBlockName, cid?: string) {
    const mod = SC.BLOCK_MODULE[block];
    if (cid) {
      const cur = this.#ctx.get(cid);
      if (!cur) throw new Error("请重新打开设置页面后重试。");
      if (cur.hasUnsavedChanges && cur.module === mod) throw new Error("当前页面有尚未保存的修改，请先保存或放弃修改。");
      return;
    }
    for (const c of this.#ctx.values()) if (c.hasUnsavedChanges && c.module === mod) throw new Error("当前设置页面有尚未保存的修改，请先保存或放弃修改。");
  }
  #recordRevs(doc: SettingsAssistantState, fromMain: boolean, convId: number | undefined, entries: Partial<Record<P.SettingsBlockName, number>>) {
    if (fromMain && convId !== undefined) { doc.mainObservedRevisions ??= {}; doc.mainObservedRevisions[String(convId)] = { ...doc.mainObservedRevisions[String(convId)], ...entries }; }
    else Object.assign(doc.observedRevisions, entries);
  }
  async #isMainChat(callerConvId?: number) {
    if (callerConvId === undefined || isActiveSettingsConversation(callerConvId, await this.#snap())) return false;
    const s = await this.#h.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT);
    if (!isOrchestratorConversation(callerConvId as ConversationId, s)) throw new Error("只有主模型或设置会话可以访问全局设置。");
    if (s?.topics?.[s.conversationToTopic?.[String(callerConvId)] ?? "root"]?.deletedAt) throw new Error("会话已删除。");
    return true;
  }

  async read(sectionName = "current", callerConvId?: number) {
    const fromMainChat = await this.#isMainChat(callerConvId);
    const ctx = fromMainChat ? undefined : await this.#turn();
    const sel = sectionName === "current" ? (ctx ? ctx.module : "current") : sectionName;
    const blocks = SC.SECTION_BLOCKS[sel] ?? [];
    if (blocks.length) {
      const s = this.#h.settings();
      const revs = Object.fromEntries(blocks.map((b) => [b, s.blocks[b].revision])) as Partial<Record<P.SettingsBlockName, number>>;
      await this.#commitDoc((state) => this.#recordRevs(state, fromMainChat, callerConvId, revs));
    }
    return SA.readSettingsSection(sel, this.#h, {
      fromMainChat, clientId: ctx?.clientId, requireCapability: () => this.capabilityContext(),
      appearanceTarget: async () => (ctx ? (this.#ctx.get(ctx.clientId) ?? ctx) : this.#resolveMainChatClient(callerConvId)),
    });
  }

  async promptContext(context?: P.SettingsAssistantContext) {
    const active = context ?? (await this.#turn());
    return CX.formatSettingsPromptContext({
      context: active, appearance: this.#ctx.get(active.clientId)?.appearance ?? active.appearance,
      deviceView: this.#h.deviceController?.()?.view(active.clientId), envs: this.#h.envs(),
    });
  }
  async promptTurn() { const ctx = await this.#turn(); return { promptContext: await this.promptContext(ctx), module: ctx.module }; }

  async #commitBlock(
    block: P.SettingsBlockName, cmdId: string, fromMain: boolean, callerConvId: number | undefined, cid: string | undefined,
    mutate: (s: SettingsAssistantState, doc: KuloDurableSettings) => { expectedRev: number; next: unknown; keys: string[]; title: string; changes?: string[]; noop?: P.SettingsAssistantAction },
  ): Promise<P.SettingsAssistantAction> {
    let applied: KuloDurableSettings | undefined;
    const view = await this.#commitDoc(async (s, tx) => {
      const dup = fromMain ? s.mainActions?.[cmdId] : s.actions.find((a) => a.view.id === cmdId)?.view;
      if (dup) return cp(dup);
      if (!fromMain) this.#assertWritable(block, cid);
      const doc = await tx.doc(KuloSettingsDoc);
      const res = mutate(s, doc);
      if (res.noop) return res.noop;
      const before = Object.fromEntries(res.keys.map((k) => [k, CX.readNestedField(doc[block], k) ?? null]));
      applySettingsBlockUpdate(doc, block, res.expectedRev, res.next);
      this.#recordRevs(s, fromMain, callerConvId, { [block]: doc.revisions[block] });
      const after = Object.fromEntries(res.keys.map((k) => [k, CX.readNestedField(doc[block], k) ?? null]));
      const actionView: P.SettingsAssistantAction = {
        id: cmdId, kind: "settings", title: res.title.slice(0, 100), status: "applied", requiresConfirmation: false, canUndo: !fromMain,
        changes: res.changes ?? res.keys.map((k) => SC.formatSettingsChangeLine(block, doc.roles, k, before[k], after[k])),
      };
      if (fromMain) { s.mainActions ??= {}; s.mainActions[cmdId] = actionView; }
      else s.actions.push({ view: actionView, block, before, after, revision: doc.revisions[block] });
      applied = cp(doc) as KuloDurableSettings;
      return cp(actionView);
    });
    if (applied) await this.#h.applied(applied);
    if (!fromMain) await this.#emit();
    return view;
  }

  async update(block: P.SettingsBlockName, rawChanges: string, title: string, cmdId: string, callerConvId?: number) {
    const fromMain = await this.#isMainChat(callerConvId);
    const ex = await this.#existingAction(cmdId, fromMain);
    if (ex) return ex;
    const changes = SC.parseSettingsUpdateChanges(block, rawChanges, this.#h.settings().blocks.roles.value);
    const ctx = fromMain ? undefined : await this.#turn();
    this.#assertWritable(block, ctx?.clientId);
    return this.#q.run(async () => {
      const ms = this.#h.settings().blocks.model;
      if (block === "model" || block === "roles") SC.validateSettingsModelChange(block, changes, ms.value, this.#h.settings().blocks.roles.value, await this.#h.providers());
      return this.#commitBlock(block, cmdId, fromMain, callerConvId, ctx?.clientId, (s, doc) => {
        if (block === "roles" && doc.revisions.model !== ms.revision) throw new Error("模型配置已发生变化，请重新读取设置后重试。");
        const expectedRev = fromMain ? s.mainObservedRevisions?.[String(callerConvId)]?.[block] : s.observedRevisions[block];
        if (expectedRev === undefined) throw new Error("请先读取相关设置再修改。");
        const next = cp(doc[block]) as unknown as Record<string, unknown>;
        for (const [k, v] of Object.entries(changes)) CX.assignNestedField(next, k, v);
        return { expectedRev, next, keys: Object.keys(changes), title };
      });
    });
  }

  async removeConnection(providerId: string, cmdId: string) {
    const ex = await this.#existingAction(cmdId);
    if (ex) return ex;
    const ctx = await this.#turn();
    this.#assertWritable("model", ctx.clientId);
    return this.#commitAction(cmdId, async (_s, tx) => {
      this.#assertWritable("model", ctx.clientId);
      return SA.buildRemoveConnectionAction(await tx.doc(KuloSettingsDoc), providerId, cmdId);
    });
  }

  async lookupModelMetadata(input: { providerId?: string; preset?: string; api?: P.CustomProviderApi; modelIds?: string[]; forceRefresh?: boolean }) {
    await this.#turn();
    if (!this.#h.resolveModelMetadata) throw new Error("模型元数据目录当前不可用。");
    const ms = this.#h.settings().blocks.model;
    await this.#commitDoc((s) => { s.observedRevisions.model = ms.revision; });
    return SC.lookupModelMetadataView(input, ms.value, await this.#h.providers(), {
      resolve: this.#h.resolveModelMetadata, refresh: this.#h.refreshModelMetadata, redact: (t) => this.#redact(t),
    });
  }

  async calibrateModels(rawUpdates: string, title: string | undefined, cmdId: string) {
    const ex = await this.#existingAction(cmdId);
    if (ex) return ex;
    const ctx = await this.#turn();
    this.#assertWritable("model", ctx.clientId);
    const updates = SC.parseModelCalibrationUpdates(rawUpdates, (v) => this.#redact(v));
    const catalog = await this.#h.providers();
    return this.#q.run(() => this.#commitBlock("model", cmdId, false, undefined, ctx.clientId, (s, doc) => {
      const expectedRev = s.observedRevisions.model;
      if (expectedRev === undefined) throw new Error("请先读取模型配置或查询模型目录后再执行校准。");
      if (doc.revisions.model !== expectedRev) throw new Error("模型设置已被其他操作修改，请重新读取后再校准。");
      const next = cp(doc.model);
      const { touchedKeys, changes, changedProviders, changedModels } = SC.applyCalibrationUpdatesToModelConfig(next, updates, catalog, this.#h.isOfficialNativeSearchAllowed);
      if (!changes.length) {
        return {
          expectedRev, next, keys: [], title: "",
          noop: {
            id: cmdId, kind: "settings", title: (title?.trim() || "模型配置无需调整").slice(0, 100),
            changes: ["所选模型的当前参数已与目标配置一致，无需修改。"], status: "applied", requiresConfirmation: false, canUndo: false,
          },
        };
      }
      return {
        expectedRev, next, keys: [...touchedKeys],
        title: title?.trim() || `已校准模型配置（${changedProviders.size} 个连接 · ${changedModels} 个模型）`,
        changes: changes.map((l) => this.#redact(l).slice(0, 300)),
      };
    }));
  }

  async registerLocalModel(input: LocalModelRegisterRequest, callerConvId?: number, signal?: AbortSignal) {
    if (!this.#h.registerLocalModel) throw new Error("当前环境不支持本地模型直连注册。");
    for (const c of this.#ctx.values()) {
      if (c.active && c.module === "models" && c.hasUnsavedChanges) throw new Error("模型设置页有尚未保存的修改，请先保存或放弃修改后再注册本地模型。");
    }
    const reg = await this.#h.registerLocalModel(input, signal);
    const fromMain = await this.#isMainChat(callerConvId);
    await this.#commitDoc((s) => { s.observedRevisions.model = reg.settingsRevision; if (fromMain) this.#recordRevs(s, true, callerConvId, { model: reg.settingsRevision }); });
    return reg;
  }

  async clientAction(kind: "appearance" | "navigate", values: Pick<P.SettingsAssistantAction, "appearance" | "module" | "intent">, cmdId: string, callerConvId?: number): Promise<P.SettingsAssistantAction | { status: "unavailable"; reason: string }> {
    const fromMain = await this.#isMainChat(callerConvId);
    const ex = await this.#existingAction(cmdId);
    if (ex) return ex;
    if (kind === "navigate") SA.assertNavigateIntentMatches(values.module, values.intent);
    const target = fromMain ? await this.#resolveMainChatClient(callerConvId) : await this.#turn();
    if (!target) {
      return {
        status: "unavailable",
        reason: this.#ctx.size > 1 ? "当前有多个客户端窗口在线，无法唯一确认目标窗口；请在要操作的窗口里直接打开对应设置页。"
          : "当前未检测到在线界面窗口，无法自动执行界面操作；请直接在客户端界面中打开对应设置页。",
      };
    }
    return this.#commitAction(cmdId, (s) => {
      if (!fromMain && kind === "navigate" && values.module && values.module !== "workers") {
        const live = this.#ctx.get(target.clientId);
        if (live && !live.hasUnsavedChanges) this.#ctx.set(target.clientId, { ...live, module: values.module });
        if (s.turnContext && !s.turnContext.hasUnsavedChanges) s.turnContext.module = values.module;
      }
      const prevApp = fromMain ? target.appearance : (this.#ctx.get(target.clientId)?.appearance ?? target.appearance);
      return { view: SA.buildClientActionView(kind, values, cmdId, target.clientId, fromMain, prevApp) };
    });
  }

  async decide(actionId: string, decision: P.SettingsAssistantDecision, clientId: string, error?: string, expectedTopicId?: string | null) {
    if (!["confirm", "reject", "undo", "client-applied", "client-failed"].includes(decision)) throw new Error("无效的操作决定。");
    await this.#q.run(async () => {
      const snap = await this.#snap();
      if (expectedTopicId !== undefined && decision !== "client-applied" && decision !== "client-failed") SA.assertExpectedSettingsTopic(snap, expectedTopicId);
      await SA.executeSettingsDecision(actionId, decision, clientId, error, snap?.actions.find((i) => i.view.id === actionId), this.#actionCtrl());
    });
  }
}

export function createSettingsAssistantExtension(get: () => SettingsAssistant) {
  return defineExtension({
    name: "kulo-settings-assistant",
    sections: [section("kulo_settings", async () => buildSettingsAssistantPrompt(await get().promptTurn()), { tag: false })],
    tools: [
      defineTool({
        name: "kulo_connection_prepare",
        description:
          "Open a secret/authorization form in the right-hand Settings chat for preset apps (`category='app'`, `app_id`), "
          + "remote official/custom MCP apps (`kind='mcp'`, `mcp_preset_id` or public HTTPS `url`), website/server logins "
          + "(`category='credential'`), or user notes (`category='information'`). Accepts public metadata and field labels only—"
          + "never secret values, local stdio commands, or loopback/private URLs. 关键词：准备连接表单 录入密码密钥 新增SSH服务器账号 连接MCP应用",
        parameters: toolObj({
          kind: optEnum(["ssh", "account", "api-key", "custom", "app", "mcp"]),
          category: optEnum(["app", "credential", "information"]),
          app_id: optEnum(["messages", "mail", "github", "figma"]),
          mcp_preset_id: optStr(), mcp_auth_mode: optEnum(["oauth", "bearer", "header", "none"]),
          connection_id: optStr(), name: optStr(), host: optStr(), port: optNum(), username: optStr(), url: optStr(),
          auth_type: optEnum(["bearer", "basic", "header"]), header_name: optStr(),
          type_label: optStr(), instructions: optStr(), credential_fields: opt(arr(obj({ key: str(), label: str() }))),
        }),
        deferred: true, replay: "safe",
        execute: async (a, api) => jsonToolResult(await get().prepareConnection(SA.mapConnectionPrepareArgs(a), api.callId)),
      }),
      defineTool({
        name: "kulo_settings_remove_connection",
        description: "Propose removing a custom model connection via a user confirmation card (not applied until confirmed). 关键词：移除模型连接 删除自定义供应商连接",
        parameters: toolObj({ provider_id: str() }), deferred: true,
        execute: async (a, api) => jsonToolResult(await get().removeConnection(a.provider_id, api.callId)),
      }),
    ],
  });
}
