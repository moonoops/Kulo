import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
  AssistantEntry, UserEntry, defineDoc,
  type ConversationId, type EntryId, type Harness, type JsonObject,
} from "@earendil-works/pi-durable";
import type { EnvManager } from "@kulo/env";
import {
  isMainBrainProviderId, redactSensitiveText,
  type EnvNodeDescriptor, type ExternalAgentInputAttachment, type ExternalAgentRun,
  type ExternalClientConnection, type IdentityFile, type MainBrainConfig,
  type MainBrainSessionBinding, type ModelGatewayConfig, type ProjectView, type RolePreset,
} from "@kulo/protocol";
import type { AmbientModelService } from "./ambient-model-service.js";
import type { ChatMessageSource } from "./chat-submissions.js";
import { compact } from "./core/validation.js";
import {
  buildMainBrainAssistantMessage, buildMainBrainAttachmentPromptContext, buildMainBrainDeltaContext,
  buildMainBrainFallbackAlternatives, clientToExternalBinding, extractMainBrainEntryPlainText,
  generateMainBrainFallback, isTerminalExternalRunState, mergeMainBrainLiveOverlay,
  selectMainBrainAntigravityClient, wasMainBrainRunSubmitted,
  type MainBrainLiveOverlay, type MainBrainUploadReader,
} from "./main-brain-delta-sync.js";
import { buildMainBrainSystemPromptAppend, formatMainBrainUserPrompt } from "./prompts/main-brain-acp.js";
import { KuloUserEntry } from "./ui-cards.js";

export { mergeMainBrainLiveOverlay, type MainBrainLiveOverlay };

const DEFAULT_AGENT = "kulo-main", POLL_MS = 250, THROTTLE_MS = 100, TIMEOUT_MS = 10 * 60_000, DELTA_LIMIT = 40;

export const MainBrainStateDoc = defineDoc<{ sessions: Record<string, MainBrainSessionBinding> } & JsonObject>({
  kind: "kulo.main_brain", version: 1, scope: "session",
  initial: () => ({ sessions: {} }) as unknown as { sessions: Record<string, MainBrainSessionBinding> } & JsonObject,
  checkpointWhen: (_v, _o, info) => info.deltasSinceBase >= 16,
});

export interface MainBrainEnqueueInput {
  topicId: string; conversationId: number; inputEntryId?: number; promptText: string;
  attachments?: ExternalAgentInputAttachment[]; attachmentIds?: string[]; requestId?: string;
  whenBusy?: "steer" | "followUp"; receivedAt?: number; source?: ChatMessageSource; sourceDeviceId?: string;
}
export interface MainBrainAuthorizedTurn {
  conversationId: number; topicId: string; inputEntryIds: number[]; envId: string;
  sourceDeviceId?: string; markPrivateHealth: () => void;
}
export interface MainBrainSettingsSlice {
  model: Pick<ModelGatewayConfig, "mainBrain" | "defaultProvider" | "defaultModel">;
  roles?: Readonly<Record<string, RolePreset>>; externalClients?: Readonly<Record<string, ExternalClientConnection>>;
  presentation?: { agentName?: string; language?: string };
}
interface RunnerDeps {
  harness: Harness; envManager: Pick<EnvManager, "requestExternalAgent" | "getEnvDescriptor" | "listEnvs" | "localEnvId">;
  getSettings: () => MainBrainSettingsSlice; ambientModel?: Pick<AmbientModelService, "status" | "completeDedicatedBackgroundJson">;
  listProjects?: () => Promise<ProjectView[]>; getIdentityDocuments?: () => Array<{ file: IdentityFile | string; text: string }>;
  getTopicMeta?: (topicId: string) => Promise<{ projectId?: string; targetDeviceId?: string } | undefined>;
  uploads?: MainBrainUploadReader; onLiveChange: (topicId: string, convId: number) => void;
  materializeImageAttachments?: (envId: string, convId: number, ids: readonly string[], epoch: number) => Promise<ExternalAgentInputAttachment[]>;
  redact?: (t: string) => string; pollIntervalMs?: number;
}
interface QueuedTurn extends MainBrainEnqueueInput {
  turnId: string; resolveDone: () => void; carriedText?: string; carriedInputEntryIds?: number[];
  carriedPrivateHealth?: boolean; carriedDoneResolvers?: Array<() => void>; coalescedItems?: QueuedTurn[];
}
interface ActiveTurn {
  turnId: string; turnToken: string; topicId: string; conversationId: number; envId: string; runId: string;
  inputEntryIds: number[]; sourceDeviceId?: string; privateHealth: boolean; cancelled: boolean; dispatched: boolean; committing: boolean;
  preLaunchSteers: QueuedTurn[]; steerChain: Promise<void>; deferredSteers: QueuedTurn[];
  doneResolvers: Array<() => void>; cancelSnapshot?: ExternalAgentRun; wakePoll?: () => void;
  finished: Promise<void>; resolveFinished: () => void;
}

const pushId = (list: number[], id?: number) => { if (id && id > 0 && !list.includes(id)) list.push(id); };
const resolveAll = (item: QueuedTurn) => {
  item.resolveDone();
  for (const r of item.carriedDoneResolvers ?? []) r();
  for (const s of item.coalescedItems ?? []) resolveAll(s);
};
function absorbMeta(a: ActiveTurn, s: QueuedTurn): number | undefined {
  const added = s.inputEntryId && !a.inputEntryIds.includes(s.inputEntryId) ? s.inputEntryId : undefined;
  pushId(a.inputEntryIds, s.inputEntryId);
  const dev = s.source?.deviceId ?? s.sourceDeviceId;
  if (dev) a.sourceDeviceId = dev;
  return added;
}

export class MainBrainAcpRunner {
  readonly #deps: RunnerDeps;
  readonly #queues = new Map<number, QueuedTurn[]>();
  readonly #draining = new Set<number>();
  readonly #active = new Map<number, ActiveTurn>();
  readonly #overlays = new Map<number, MainBrainLiveOverlay>();
  readonly #lastEmit = new Map<number, number>();
  readonly #emitTimers = new Map<number, ReturnType<typeof setTimeout>>();
  readonly #epochs = new Map<number, number>();
  #closed = false;

  constructor(deps: RunnerDeps) { this.#deps = deps; }
  static isActiveForSettings(s: { model?: Pick<ModelGatewayConfig, "mainBrain"> } | undefined) { return isMainBrainProviderId(s?.model?.mainBrain?.provider); }
  isActiveForSettings(s = this.#deps.getSettings()) { return MainBrainAcpRunner.isActiveForSettings(s); }
  isBusy(cid: number) { return this.#active.has(cid) || this.#draining.has(cid) || Boolean(this.#queues.get(cid)?.length); }
  getLiveOverlay(cid: number): MainBrainLiveOverlay | undefined {
    const o = this.#overlays.get(cid);
    return o ? { ...o, activeTools: o.activeTools.map((t) => ({ ...t })) } : undefined;
  }
  authorizeToolCall(scope: { envId: string; conversationId: number; turnToken: string }): MainBrainAuthorizedTurn | undefined {
    const a = this.#active.get(scope.conversationId);
    if (!a || a.cancelled || a.envId !== scope.envId || a.turnToken !== scope.turnToken) return undefined;
    return {
      conversationId: a.conversationId, topicId: a.topicId, inputEntryIds: [...a.inputEntryIds],
      envId: a.envId, sourceDeviceId: a.sourceDeviceId, markPrivateHealth: () => { a.privateHealth = true; },
    };
  }

  enqueueTurn(input: MainBrainEnqueueInput): { turnId: string; done: Promise<void> } {
    const turnId = input.requestId?.trim() || randomUUID(), cid = input.conversationId;
    let settled = false, raw!: () => void;
    const done = new Promise<void>((r) => { raw = r; });
    const resolveDone = () => { if (!settled) { settled = true; raw(); } };
    if (this.#closed) { resolveDone(); return { turnId, done }; }

    const item: QueuedTurn = { ...input, receivedAt: input.receivedAt ?? Date.now(), whenBusy: input.whenBusy ?? "steer", turnId, resolveDone };
    const a = this.#active.get(cid);
    if (item.whenBusy !== "followUp" && a && !a.cancelled && !a.committing) {
      if (!a.dispatched) a.preLaunchSteers.push(item);
      else a.steerChain = a.steerChain.then(() => this.#steer(a, item));
      return { turnId, done };
    }
    const q = this.#queues.get(cid) ?? [];
    q.push(item); this.#queues.set(cid, q);
    const cur = this.#overlays.get(cid);
    this.#setOverlay(input.topicId, cid, {
      busy: true, responseId: cur?.responseId ?? turnId,
      streamingText: cur?.busy ? cur.streamingText : "", streamingThinking: cur?.busy ? cur.streamingThinking : "",
      activeTools: cur?.busy ? cur.activeTools : [], queuedCount: this.#active.has(cid) ? q.length : Math.max(0, q.length - 1),
    }, true);
    if (!this.#draining.has(cid)) { this.#draining.add(cid); void this.#drain(cid); }
    return { turnId, done };
  }

  async abortConversation(cid: number): Promise<boolean> {
    const q = this.#queues.get(cid);
    let aborted = false, tid: string | undefined;
    if (q?.length) { aborted = true; tid = q[0]?.topicId; for (const item of q.splice(0)) resolveAll(item); this.#queues.delete(cid); }
    const a = this.#active.get(cid);
    if (a) {
      aborted = true; tid = a.topicId; a.cancelled = true;
      for (const s of [...a.preLaunchSteers.splice(0), ...a.deferredSteers.splice(0)]) resolveAll(s);
      if (a.runId && a.envId) await this.#cancelRemote(a.envId, a.runId, a);
      a.wakePoll?.();
      await Promise.race([a.finished, new Promise<void>((r) => { setTimeout(r, 1500).unref?.(); })]);
    }
    if (aborted) tid ? this.#clearOverlay(tid, cid) : this.#overlays.delete(cid);
    return aborted;
  }

  async retryConversation(topicId: string, cid: number, ctx: Context = BACKGROUND_CONTEXT): Promise<boolean> {
    if (this.#closed || this.isBusy(cid)) return false;
    const conv = await this.#deps.harness.conversation(cid as ConversationId, ctx);
    if (!conv) return false;
    for (const entry of (await conv.entries({ order: "descending" }, 20, undefined, ctx)).items) {
      if (!KuloUserEntry.is(entry) && !UserEntry.is(entry)) continue;
      const ext = extractMainBrainEntryPlainText(entry, { uploads: this.#deps.uploads, redact: (t) => this.#redact(t) });
      if (!ext || (!ext.retryPromptText && !ext.attachmentIds?.length && !ext.text)) continue;
      this.#overlays.delete(cid);
      this.enqueueTurn(compact({
        topicId, conversationId: cid, inputEntryId: Number(entry.id), promptText: ext.retryPromptText ?? ext.text,
        attachmentIds: ext.attachmentIds?.length ? ext.attachmentIds : undefined,
        receivedAt: ext.createdAt, source: ext.source, sourceDeviceId: ext.source?.deviceId, requestId: `retry-${randomUUID()}`,
      }));
      return true;
    }
    return false;
  }

  async close() {
    this.#closed = true;
    for (const t of this.#emitTimers.values()) clearTimeout(t);
    this.#emitTimers.clear();
    await Promise.allSettled([...new Set<number>([...this.#queues.keys(), ...this.#active.keys()])].map((id) => this.abortConversation(id)));
  }

  #redact(t: string) { return redactSensitiveText(this.#deps.redact?.(t) ?? t); }
  #qLen(cid: number) { return this.#queues.get(cid)?.length ?? 0; }
  #nextEpoch(cid: number) {
    const next = Math.max(Math.max(1, Math.floor(Date.now() / 1000)), (this.#epochs.get(cid) ?? 0) + 1);
    this.#epochs.set(cid, next);
    return next;
  }
  #prependQueue(cid: number, items: QueuedTurn[]) { const q = this.#queues.get(cid) ?? []; q.unshift(...items); this.#queues.set(cid, q); return q; }
  #clearOverlay(tid: string, cid: number) { this.#overlays.delete(cid); this.#emitLive(tid, cid, true); }
  #setOverlay(tid: string, cid: number, o: MainBrainLiveOverlay, imm = false) { this.#overlays.set(cid, o); this.#emitLive(tid, cid, imm); }
  #busyOverlay(tid: string, cid: number, responseId: string, streamingText: string, queuedCount: number) {
    this.#setOverlay(tid, cid, { busy: true, responseId, streamingText, streamingThinking: "", activeTools: [], queuedCount }, true);
  }
  #emitLive(tid: string, cid: number, imm = false) {
    const cur = this.#emitTimers.get(cid), elapsed = Date.now() - (this.#lastEmit.get(cid) ?? 0);
    if (imm || elapsed >= THROTTLE_MS) {
      if (cur) { clearTimeout(cur); this.#emitTimers.delete(cid); }
      this.#lastEmit.set(cid, Date.now()); this.#deps.onLiveChange(tid, cid);
    } else if (!cur) {
      const t = setTimeout(() => { this.#emitTimers.delete(cid); this.#lastEmit.set(cid, Date.now()); this.#deps.onLiveChange(tid, cid); }, THROTTLE_MS - elapsed);
      t.unref?.(); this.#emitTimers.set(cid, t);
    }
  }
  async #cancelRemote(envId: string, runId: string, a: ActiveTurn) {
    const res = await this.#deps.envManager.requestExternalAgent(envId, { operation: "cancel", runId }).catch(() => undefined);
    if (res?.type === "run") a.cancelSnapshot = res.run;
  }
  async #drain(cid: number) {
    try {
      while (!this.#closed) {
        const next = this.#queues.get(cid)?.shift();
        if (!next) { this.#queues.delete(cid); break; }
        await this.#executeTurn(next);
      }
    } finally { this.#draining.delete(cid); }
  }
  #formatPrompt(item: Pick<MainBrainEnqueueInput, "promptText" | "receivedAt" | "source" | "sourceDeviceId" | "attachmentIds">, envs: readonly EnvNodeDescriptor[], mat?: readonly ExternalAgentInputAttachment[]) {
    const matIds = new Set((mat ?? []).map((a) => a.id).filter((id): id is string => Boolean(id)));
    const attachmentContext = item.attachmentIds?.length
      ? buildMainBrainAttachmentPromptContext({ uploads: this.#deps.uploads, attachmentIds: item.attachmentIds, materializedImageIds: matIds, redact: (t) => this.#redact(t) }) : "";
    return formatMainBrainUserPrompt(item.promptText, {
      receivedAt: item.receivedAt, source: item.source, sourceDeviceId: item.sourceDeviceId, envs, attachmentContext, redact: (t) => this.#redact(t),
    });
  }
  async #resolveAtts(envId: string, cid: number, item: Pick<MainBrainEnqueueInput, "attachments" | "attachmentIds">) {
    if (item.attachments?.length) return [...item.attachments];
    return item.attachmentIds?.length && this.#deps.materializeImageAttachments ? this.#deps.materializeImageAttachments(envId, cid, item.attachmentIds, this.#nextEpoch(cid)) : [];
  }

  async #steer(a: ActiveTurn, item: QueuedTurn) {
    if (a.cancelled || this.#closed) return resolveAll(item);
    const addedId = absorbMeta(a, item);
    try {
      const atts = await this.#resolveAtts(a.envId, a.conversationId, item);
      const prompt = this.#formatPrompt(item, this.#deps.envManager.listEnvs(), atts);
      if (a.cancelled || this.#closed) return resolveAll(item);
      await this.#deps.envManager.requestExternalAgent(a.envId, compact({ operation: "steer" as const, runId: a.runId, prompt, attachments: atts.length ? atts : undefined }));
      a.doneResolvers.push(item.resolveDone);
    } catch {
      if (addedId !== undefined) { const i = a.inputEntryIds.indexOf(addedId); if (i >= 0) a.inputEntryIds.splice(i, 1); }
      if (a.cancelled || this.#closed) return resolveAll(item);
      a.deferredSteers.push(item);
    }
  }

  async #persistBinding(cid: number, client: ExternalClientConnection, sessionId?: string, synced?: number, prev?: MainBrainSessionBinding) {
    if (!sessionId) return;
    const next: MainBrainSessionBinding = compact({ clientId: client.id, envId: client.envId, sessionId, syncedThroughEntryId: synced });
    if (prev && prev.clientId === next.clientId && prev.envId === next.envId && prev.sessionId === next.sessionId && prev.syncedThroughEntryId === next.syncedThroughEntryId) return;
    await this.#deps.harness.commit(async (tx) => {
      const doc = await tx.doc(MainBrainStateDoc);
      doc.sessions ??= {};
      doc.sessions[String(cid)] = next;
    }, BACKGROUND_CONTEXT);
  }

  async #handleFailure(item: QueuedTurn, error: unknown, settings: MainBrainSettingsSlice, failedClientId?: string) {
    const fb = await generateMainBrainFallback({
      error, userMessage: item.promptText, language: settings.presentation?.language, ambientModel: this.#deps.ambientModel,
      alternatives: buildMainBrainFallbackAlternatives({
        externalClients: settings.externalClients, defaultProvider: settings.model.defaultProvider,
        defaultModel: settings.model.defaultModel, failedClientId, envLookup: (id) => this.#deps.envManager.getEnvDescriptor(id),
      }),
      redact: (t) => this.#redact(t),
    });
    this.#setOverlay(item.topicId, item.conversationId, {
      busy: false, responseId: item.turnId, streamingText: "", streamingThinking: "", activeTools: [],
      queuedCount: this.#qLen(item.conversationId), runFailure: { reason: fb.reason, message: fb.message, at: Date.now() },
    }, true);
  }

  async #commitAssistant(cid: number, text: string, modelId: string, priv: boolean, suffix: string) {
    const trimmed = text.trim();
    const conv = trimmed ? await this.#deps.harness.conversation(cid as ConversationId, BACKGROUND_CONTEXT) : undefined;
    if (!conv) return;
    await conv.submit({
      type: "write", requestId: `acp:${cid}:${suffix}`,
      entry: { kind: AssistantEntry.kind, data: (priv ? { privateHealth: true } : {}) as JsonObject, model: [buildMainBrainAssistantMessage(trimmed, modelId, Date.now())] },
    }, BACKGROUND_CONTEXT);
  }
  #commitCarried(item: QueuedTurn, mb: MainBrainConfig | undefined, a: ActiveTurn) {
    return item.carriedText && mb ? this.#commitAssistant(item.conversationId, item.carriedText, mb.modelId, a.privateHealth, `${item.turnId}:carried`).catch(() => {}) : undefined;
  }

  async #executeTurn(item: QueuedTurn) {
    const { topicId: tid, conversationId: cid } = item, envMgr = this.#deps.envManager, harness = this.#deps.harness;
    const items = [item, ...(item.coalescedItems ?? [])], entryIds: number[] = [];
    for (const id of item.carriedInputEntryIds ?? []) pushId(entryIds, id);
    for (const s of items) pushId(entryIds, s.inputEntryId);

    let resolveFinished!: () => void;
    const finished = new Promise<void>((r) => { resolveFinished = r; });
    const a: ActiveTurn = {
      turnId: item.turnId, turnToken: randomUUID().replace(/-/g, ""), topicId: tid, conversationId: cid,
      envId: "", runId: "", inputEntryIds: entryIds,
      sourceDeviceId: [...items].reverse().map((s) => s.source?.deviceId ?? s.sourceDeviceId).find(Boolean),
      privateHealth: Boolean(item.carriedPrivateHealth), cancelled: false, dispatched: false, committing: false,
      preLaunchSteers: [], steerChain: Promise.resolve(), deferredSteers: [],
      doneResolvers: [...(item.carriedDoneResolvers ?? []), ...items.map((s) => s.resolveDone)], finished, resolveFinished,
    };
    this.#active.set(cid, a);

    let handedOff = false, selectedId: string | undefined;
    const settings = this.#deps.getSettings(), mb = settings.model.mainBrain;

    try {
      if (!mb || !isMainBrainProviderId(mb.provider)) { this.#clearOverlay(tid, cid); return; }
      const prev = (await harness.snapshot(MainBrainStateDoc, BACKGROUND_CONTEXT).catch(() => undefined))?.sessions?.[String(cid)];
      const client = selectMainBrainAntigravityClient(settings.externalClients, (id) => envMgr.getEnvDescriptor(id), envMgr.localEnvId, prev?.clientId);
      if (!client) {
        await this.#commitCarried(item, mb, a);
        await this.#handleFailure(item, new Error("no_online_antigravity: 没有在线的 Antigravity 客户端"), settings);
        return;
      }

      selectedId = client.id;
      const sameClient = Boolean(prev && prev.clientId === client.id && prev.envId === client.envId);
      const runId = `mb-${randomUUID().replace(/-/g, "").slice(0, 24)}`;
      a.envId = client.envId; a.runId = runId;
      this.#busyOverlay(tid, cid, item.turnId, item.carriedText ?? "", this.#qLen(cid));

      const envs = envMgr.listEnvs();
      const queuedIds = new Set<number>((this.#queues.get(cid) ?? []).flatMap((q) => (q.inputEntryId !== undefined ? [q.inputEntryId] : [])));
      const loadDelta = async () => {
        const conv = await harness.conversation(cid as ConversationId, BACKGROUND_CONTEXT);
        if (!conv) return { deltaPrefix: "", hasPrivateHealth: false };
        const tail = !sameClient || !prev?.syncedThroughEntryId;
        const page = await conv.entries(tail ? { order: "descending" } : { minEntryId: (prev!.syncedThroughEntryId! + 1) as EntryId, order: "ascending" }, DELTA_LIMIT, undefined, BACKGROUND_CONTEXT);
        return buildMainBrainDeltaContext({
          orderedEntries: tail ? [...page.items].reverse() : page.items, excludeEntryIds: new Set(a.inputEntryIds),
          queuedInputEntryIds: queuedIds, resetSession: !sameClient, envs, uploads: this.#deps.uploads, redact: (t) => this.#redact(t),
        });
      };

      const [projects, topicMeta, convCtx, ...initAtts] = await Promise.all([
        this.#deps.listProjects?.().catch(() => []) ?? Promise.resolve([]),
        this.#deps.getTopicMeta?.(tid).catch(() => undefined) ?? Promise.resolve(undefined),
        loadDelta(), ...items.map((s) => this.#resolveAtts(client.envId, cid, s)),
      ]);
      if (a.cancelled || this.#closed) return;
      if (convCtx.hasPrivateHealth) a.privateHealth = true;
      if (!a.inputEntryIds.length && convCtx.fallbackInputEntryId !== undefined) a.inputEntryIds.push(convCtx.fallbackInputEntryId);

      const attachments: ExternalAgentInputAttachment[] = initAtts.flat();
      const promptParts = items.map((s, i) => this.#formatPrompt(s, envs, initAtts[i]));
      while (a.preLaunchSteers.length && !a.cancelled && !this.#closed) {
        for (const s of a.preLaunchSteers.splice(0)) {
          absorbMeta(a, s); a.doneResolvers.push(s.resolveDone);
          const sAtts = await this.#resolveAtts(client.envId, cid, s);
          if (sAtts.length) attachments.push(...sAtts);
          promptParts.push(this.#formatPrompt(s, envs, sAtts));
        }
      }
      if (a.cancelled || this.#closed) return;

      const systemPromptAppend = buildMainBrainSystemPromptAppend({
        agentName: settings.presentation?.agentName, language: settings.presentation?.language,
        identityDocuments: this.#deps.getIdentityDocuments?.(), envs, localEnvId: envMgr.localEnvId,
        projects, roles: settings.roles, externalClients: settings.externalClients,
        topicProjectId: topicMeta?.projectId, topicTargetDeviceId: topicMeta?.targetDeviceId, redact: (t) => this.#redact(t),
      });
      const startRes = await envMgr.requestExternalAgent(client.envId, compact({
        operation: "run" as const, binding: clientToExternalBinding(client), taskId: `main-brain-conv-${cid}`,
        runEpoch: this.#nextEpoch(cid), requestId: runId, prompt: [convCtx.deltaPrefix, ...promptParts].filter(Boolean).join("\n\n"),
        cwd: "/", readOnly: true, allowSubagents: false, modelId: mb.modelId, thinkingLevel: mb.thinkingLevel,
        sessionId: sameClient ? prev?.sessionId : undefined, attachments: attachments.length ? attachments : undefined, timeoutMs: TIMEOUT_MS,
        mainBrain: { mode: "main_brain" as const, conversationId: cid, turnToken: a.turnToken, systemPromptAppend, agentName: DEFAULT_AGENT },
      }));
      if (startRes.type !== "run") throw new Error("Unexpected external agent response for main brain");

      a.dispatched = true;
      if (a.cancelled || this.#closed) await this.#cancelRemote(client.envId, runId, a);
      for (const s of a.preLaunchSteers.splice(0)) a.steerChain = a.steerChain.then(() => this.#steer(a, s));

      let run = startRes.run, submitted = wasMainBrainRunSubmitted(run), lastSeq = 0, lastLen = 0, pollErrs = 0;
      const tools = new Map<string, { id: string; name: string; status: string }>(), pollMs = this.#deps.pollIntervalMs ?? POLL_MS;
      const joinCarried = (t: string) => (item.carriedText ? [item.carriedText, t].filter(Boolean).join("\n\n") : t);
      const apply = (snap: ExternalAgentRun) => {
        if (wasMainBrainRunSubmitted(snap)) submitted = true;
        let sawTool = false;
        for (const ev of snap.events) {
          if (ev.sequence <= lastSeq) continue;
          lastSeq = ev.sequence;
          if (ev.type === "tool") { sawTool = true; tools.clear(); tools.set(ev.text, { id: `tool-${ev.sequence}`, name: ev.text, status: "running" }); }
          else if (ev.type === "message" && ev.text.length) { sawTool = false; tools.clear(); }
        }
        if ((!sawTool && snap.text.length > lastLen) || isTerminalExternalRunState(snap.state)) tools.clear();
        lastLen = snap.text.length;
        const termFail = isTerminalExternalRunState(snap.state) && snap.state !== "completed";
        this.#setOverlay(tid, cid, {
          busy: !termFail, responseId: item.turnId, streamingText: joinCarried(this.#redact(snap.text)),
          streamingThinking: this.#redact(snap.streamingThinking ?? ""),
          activeTools: [...tools.values()].slice(-6), queuedCount: this.#qLen(cid),
        }, termFail);
      };

      apply(run);
      while (!isTerminalExternalRunState(run.state) && !a.cancelled && !this.#closed) {
        await new Promise<void>((res) => {
          let done = false;
          const fin = () => { if (!done) { done = true; clearTimeout(t); if (a.wakePoll === fin) a.wakePoll = undefined; res(); } };
          const t = setTimeout(fin, pollErrs ? Math.min(2000, pollMs * (pollErrs + 1)) : pollMs);
          t.unref?.(); a.wakePoll = fin;
        });
        if (a.cancelled || this.#closed) break;
        try {
          const insp = await envMgr.requestExternalAgent(client.envId, { operation: "inspect", runId, afterSequence: lastSeq });
          pollErrs = 0;
          if (insp.type !== "run") break;
          run = insp.run; apply(run);
        } catch (err) { if (a.cancelled || this.#closed) break; if (++pollErrs >= 3) throw err; }
      }

      for (let p: Promise<void> | undefined; a.steerChain !== p; ) { p = a.steerChain; await p; }
      const syncedIds = [sameClient ? prev?.syncedThroughEntryId : undefined, ...a.inputEntryIds, convCtx.fallbackInputEntryId, convCtx.highestReplayedEntryId]
        .filter((id): id is number => id !== undefined && id > 0);
      const syncedId = syncedIds.length ? Math.max(...syncedIds) : undefined;

      if (a.cancelled || this.#closed || run.state === "cancelled") {
        const cr = a.cancelSnapshot ?? run;
        if (submitted || wasMainBrainRunSubmitted(cr)) {
          await this.#persistBinding(cid, client, cr.sessionId || run.sessionId || (sameClient ? prev?.sessionId : undefined), syncedId, prev).catch(() => {});
        }
        this.#clearOverlay(tid, cid);
        return;
      }
      if (run.state !== "completed") throw new Error(run.error || `Main brain turn ended with state: ${run.state}`);

      const combined = joinCarried(this.#redact(run.text).trim()).trim();
      if (!combined && !a.deferredSteers.length) throw new Error("Main brain turn completed without a text response");
      const sessionId = run.sessionId || (sameClient ? prev?.sessionId : undefined);

      if (a.deferredSteers.length) {
        await this.#persistBinding(cid, client, sessionId, syncedId, prev);
        const [first, ...rest] = a.deferredSteers.splice(0);
        const q = this.#prependQueue(cid, [compact({
          ...first!, carriedText: combined, carriedInputEntryIds: [...a.inputEntryIds],
          carriedPrivateHealth: a.privateHealth, carriedDoneResolvers: [...a.doneResolvers], coalescedItems: rest.length ? rest : undefined,
        })]);
        handedOff = true;
        this.#busyOverlay(tid, cid, item.turnId, combined, Math.max(0, q.length - 1));
        return;
      }

      a.committing = true;
      await this.#commitAssistant(cid, combined, mb.modelId, a.privateHealth, item.turnId);
      await this.#persistBinding(cid, client, sessionId, syncedId, prev);
      await Promise.resolve(); await Promise.resolve();
      const nextQ = this.#queues.get(cid)?.[0];
      if (!nextQ) this.#clearOverlay(tid, cid);
      else this.#busyOverlay(tid, cid, nextQ.turnId, "", Math.max(0, this.#qLen(cid) - 1));
    } catch (error) {
      if (!a.cancelled && !this.#closed) {
        await this.#commitCarried(item, mb, a);
        if (a.deferredSteers.length) this.#prependQueue(cid, a.deferredSteers.splice(0));
        await this.#handleFailure(item, error, settings, selectedId);
      }
    } finally {
      a.wakePoll = undefined;
      if (this.#active.get(cid) === a) this.#active.delete(cid);
      if (!handedOff) {
        if (this.#overlays.get(cid)?.busy && (!this.#qLen(cid) || a.cancelled || this.#closed)) this.#clearOverlay(tid, cid);
        for (const r of a.doneResolvers) r();
        for (const s of [...a.preLaunchSteers.splice(0), ...a.deferredSteers.splice(0)]) resolveAll(s);
      }
      a.resolveFinished();
    }
  }
}
