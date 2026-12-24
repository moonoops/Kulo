import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import * as D from "@earendil-works/pi-durable";
import { clearNativeInputs, syncNativeInputs } from "./native-input-cards.js";
import { applyPiNativeMediaPatchCapabilities, type EnvManager, type MainBrainEffectiveCapabilityHints, type MainBrainToolHandler } from "@kulo/env";
import * as P from "@kulo/protocol";
import type { LivingSummaryTurnInput } from "./living-summary.js";
import type { AmbientModelService } from "./ambient-model-service.js";
import type { ChatMessageSource } from "./chat-submissions.js";
import { checkedNativeAnswer } from "./attachment-delivery.js";
import { compact } from "./core/validation.js";
import * as DS from "./main-brain-delta-sync.js";
import { MainBrainLiveUpdates } from "./main-brain-live.js";
import { assertMainBrainScopeCurrent, assertPinnedChatClient, mainBrainWorkspace, MainBrainScopeError, readMainBrainScope, type MainBrainTopicMeta } from "./main-brain-scope.js";
import { assertOngoingWakeCurrent } from "./main-checkin-scheduler.js";
import { confirmPendingMainTool, mainSkillBundles, pickRunnerFallbackPermissionChoice, verifyCodexRun, prewarmMainClient, routeMainTurn, selectMainClient } from "./main-brain-routing.js";
import { resolveEffectiveMainBrainPosture } from "./main-brain-posture.js";
export { pickRunnerFallbackPermissionChoice } from "./main-brain-routing.js";
import { externalChatTools } from "./workspace-context.js";
import { assistantFingerprint } from "./topic-assistant.js";
import { recordAssistantReview } from "./scheduler-relay.js";
import { MainBrainStateDoc, saveMainBrainBinding, forgetMainBrainSession, writeDetachedAnswer } from "./main-brain-state.js";
import { memoryScopedHistory, nativeMemoryScope, nativeMemoryScopeInTx } from "./native-memory-scope.js";
import { assertQueuedProject, assertRelayAccess, entryProjectScope, ExpiredRelayError, isTicketWake, relayIsCurrent, ticketDependencies, unverifiedLegacyRelay, visibleTurnEntries } from "./main-brain-relay.js";
import { formatMainBrainUserPrompt } from "./prompts/main-brain-acp.js";
import { CoordinatorEventEntry, WorkerRelayEntry } from "./state.js";
import { KuloUserEntry } from "./ui-cards.js";

export { mergeMainBrainLiveOverlay, type MainBrainLiveOverlay } from "./main-brain-delta-sync.js";

const assertOngoing = (tx: D.Tx, cid: number, requestId?: string) =>
  assertOngoingWakeCurrent(tx, cid, requestId).catch(() => { throw new ExpiredRelayError(); });
const memoryChanged = () => new MainBrainScopeError("记忆权限已变更，请重新发送。");
const isSilentAckPrefix = (text: string) => {
  const trimmed = text.trim();
  return trimmed.length >= 2 && P.SILENT_COORDINATOR_REPLY_TOKENS.some((a) => a.startsWith(trimmed));
};
export { MainBrainStateDoc };
export interface MainBrainEnqueueInput {
  expectedProjectScope?: string | null; expectedAssistantRevision?: number; relayRequestId?: string;
  topicId: string; conversationId: number; inputEntryId?: number; promptText: string;
  attachments?: P.ExternalAgentInputAttachment[]; attachmentIds?: string[]; requestId?: string;
  whenBusy?: "steer" | "followUp"; receivedAt?: number; source?: ChatMessageSource; sourceDeviceId?: string;
}
export type MainBrainToolScope = Pick<Parameters<MainBrainToolHandler>[0], "envId" | "conversationId" | "turnToken" | "runId" | "taskId" | "runEpoch">;
export interface MainBrainAuthorizedTurn {
  scopedTools?: string[];
  markBackgroundDispatch?: () => void;
  relayRequestId?: string; assistant?: P.TopicAssistant; detached?: boolean;
  conversationId: number; topicId: string; inputEntryIds: number[]; envId: string; sourceDeviceId?: string; markPrivateHealth: () => void; assertScope?: () => Promise<void>;
}
export interface MainBrainSettingsSlice {
  model: Pick<P.ModelGatewayConfig, "mainBrain" | "defaultProvider" | "defaultModel">;
  executor?: Pick<P.ExecutorSlotsConfig, "executionTrustMode">; executionTrustModeRevision?: number;
  externalClients?: Readonly<Record<string, P.ExternalClientConnection>>;
  presentation?: { agentName?: string; userName?: string; language?: string };
  getLivingSummary?: (projectId?: string, query?: string) => Promise<string | undefined>;
  getSkillBundlePaths?: (kind: P.ExternalAgentKind) => Promise<string[]>;
  resolveEnabledMcpTools?: (opts: { kind: P.ExternalAgentKind; posture: P.MainBrainPosture; capabilityHints?: P.AgentCapabilityHints }) => string[];
}
type IdentityDocuments = Array<{ file: string; text: string }>;
export interface MainBrainRunnerDeps extends Pick<MainBrainSettingsSlice, "getLivingSummary" | "getSkillBundlePaths" | "resolveEnabledMcpTools"> {
  uiCards?: import("./ui-cards.js").KuloUiCards;
  harness: D.Harness;
  envManager: Pick<EnvManager, "requestExternalAgent" | "getEnvDescriptor" | "listEnvs" | "localEnvId">
    & Partial<Pick<EnvManager, "onExternalAgentStreamDelta">>;
  getSettings: () => MainBrainSettingsSlice; ambientModel?: Pick<AmbientModelService, "status" | "completeDedicatedBackgroundJson">;
  listProjects?: () => Promise<P.ProjectView[]>; getIdentityDocuments?: (projectId?: string) => IdentityDocuments | Promise<IdentityDocuments>;
  getTopicMeta?: (topicId: string) => Promise<MainBrainTopicMeta | undefined>;
  getPreferences?: (projectId?: string, query?: string) => Promise<string | undefined>;
  updateLivingSummary?: (input: LivingSummaryTurnInput) => Promise<void>;
  uploads?: DS.MainBrainUploadReader; onLiveChange: (topicId: string, convId: number) => void;
  onConversationIdle?: (topicId: string, convId: number) => void;
  materializeImageAttachments?: (envId: string, convId: number, ids: readonly string[], epoch: number, assertActive?: () => Promise<void>, caps?: MainBrainEffectiveCapabilityHints) => Promise<P.ExternalAgentInputAttachment[]>;
  /** Optional hub-side handler for any main-brain permission that parked in `waiting` (e.g. older remote env). */
  resolvePermission?: (input: {
    envId: string; runId: string; conversationId: number; topicId: string;
    kind: P.ExternalAgentKind; posture: P.MainBrainPosture; permission: P.ExternalAgentPermission;
  }) => Promise<string | undefined>;
  redact?: (t: string) => string; pollIntervalMs?: number; pushPollIntervalMs?: number;
  /** Optional bounded per-turn context (e.g. `<recalled_memory>`); must self-bound time/size and resolve `undefined` when not applicable. */
  getTurnContext?: (input: { conversationId: number; topicId: string; inputEntryIds: readonly number[] }) => Promise<string | undefined>;
}
type RunnerDeps = MainBrainRunnerDeps;
interface QueuedTurn extends MainBrainEnqueueInput {
  turnId: string; resolveDone: () => void; carriedText?: string; carriedInputEntryIds?: number[];
  carriedPrivateHealth?: boolean; carriedDoneResolvers?: Array<() => void>; coalescedItems?: QueuedTurn[];
  carriedUsage?: DS.MainBrainReplyUsage;
  carriedScope?: { memory?: string; project?: string; relayIds: string[] }; forceNewSession?: boolean;
}
interface ActiveTurn {
  workspaceAuthor?: P.WorkspaceAuthor; scopedTools?: string[];
  dispatchedInput?: number;
  turnId: string; turnToken: string; topicId: string; conversationId: number; envId: string; runId: string; runEpoch?: number;
  inputEntryIds: number[]; sourceDeviceId?: string; privateHealth: boolean; cancelled: boolean; dispatched: boolean; committing: boolean;
  assertScope?: (finishing?: boolean) => Promise<void>; projectScope?: string; memoryScope?: string; relayIds: Set<string>; isWake: boolean; relayRequestId?: string;
  assistant?: P.TopicAssistant; fingerprint?: string; detached?: boolean; assistantRevision?: number; verifying?: boolean; capabilityHints?: MainBrainEffectiveCapabilityHints;
  preLaunchSteers: QueuedTurn[]; steerChain: Promise<void>; deferredSteers: QueuedTurn[];
  doneResolvers: Array<() => void>; cancelSnapshot?: P.ExternalAgentRun; cancelling?: Promise<void>; wakePoll?: () => void; finished: Promise<void>; resolveFinished: () => void;
}
function deferred() {
  let resolve!: () => void;
  return { promise: new Promise<void>((r) => void (resolve = r)), resolve };
}
function after(ms: number, fn: () => void) {
  const t = setTimeout(fn, ms);
  t.unref?.();
  return t;
}
const resolveAll = (item: QueuedTurn) => {
  item.resolveDone();
  item.carriedDoneResolvers?.forEach((r) => r());
  item.coalescedItems?.forEach(resolveAll);
};
const drainSteers = (a: ActiveTurn) => [...a.preLaunchSteers.splice(0), ...a.deferredSteers.splice(0)].forEach(resolveAll);
function absorbMeta(a: ActiveTurn, s: QueuedTurn): number | undefined {
  const added = s.inputEntryId && s.inputEntryId > 0 && !a.inputEntryIds.includes(s.inputEntryId) ? s.inputEntryId : undefined;
  if (added !== undefined) a.inputEntryIds.push(added);
  const dev = s.source?.deviceId ?? s.sourceDeviceId;
  if (dev) a.sourceDeviceId = dev;
  return added;
}

export class MainBrainAcpRunner {
  readonly #d: RunnerDeps;
  readonly #queues = new Map<number, QueuedTurn[]>();
  readonly #draining = new Set<number>();
  readonly #active = new Map<number, ActiveTurn>();
  readonly #overlays: MainBrainLiveUpdates;
  readonly #epochs = new Map<number, number>();
  #closed = false;

  constructor(deps: RunnerDeps) { this.#d = deps; this.#overlays = new MainBrainLiveUpdates(deps.onLiveChange); }
  static isActiveForSettings(s: { model?: Pick<P.ModelGatewayConfig, "mainBrain"> } | undefined) { return P.isMainBrainProviderId(s?.model?.mainBrain?.provider); }
  isActiveForSettings(s = this.#d.getSettings()) { return MainBrainAcpRunner.isActiveForSettings(s); }
  isBusy(cid: number) { return this.#active.has(cid) || this.#draining.has(cid) || Boolean(this.#queues.get(cid)?.length); }
  getLiveOverlay(cid: number): DS.MainBrainLiveOverlay | undefined {
    const o = this.#overlays.get(cid);
    return o ? { ...o, activeTools: o.activeTools.map((t) => ({ ...t })) } : undefined;
  }
  async authorizeToolCall(scope: MainBrainToolScope): Promise<MainBrainAuthorizedTurn | undefined> {
    const a = this.#active.get(scope.conversationId);
    if (!a || a.cancelled || this.#closed || a.envId !== scope.envId || a.turnToken !== scope.turnToken) return undefined;
    if (!a.runEpoch || scope.runEpoch !== a.runEpoch || scope.runId !== a.runId || scope.taskId !== `main-brain-conv-${a.conversationId}`) return undefined;
    if (a.verifying && !await confirmPendingMainTool(this.#d.envManager, a)) return undefined;
    const expired = () => a.cancelled || a.committing || this.#closed || this.#active.get(scope.conversationId) !== a;
    if (expired()) return undefined;
    const inputId = a.inputEntryIds.at(-1);
    return {
      markBackgroundDispatch: () => { if (!expired() && !a.isWake) a.dispatchedInput = inputId; },
      scopedTools: a.scopedTools, relayRequestId: a.relayRequestId, assistant: a.assistant, detached: a.detached, conversationId: a.conversationId, topicId: a.topicId, inputEntryIds: [...a.inputEntryIds],
      envId: a.envId, sourceDeviceId: a.sourceDeviceId, markPrivateHealth: () => void (a.privateHealth = true),
      assertScope: async () => {
        await a.assertScope?.();
        if (expired()) throw new MainBrainScopeError("本轮对话已结束。");
      },
    };
  }
  enqueueTurn(input: MainBrainEnqueueInput): { turnId: string; done: Promise<void> } {
    const turnId = input.requestId?.trim() || randomUUID();
    if (this.#closed) return { turnId, done: Promise.resolve() };
    const cid = input.conversationId;
    const { promise: done, resolve: resolveDone } = deferred();
    const item: QueuedTurn = { ...input, receivedAt: input.receivedAt ?? Date.now(), whenBusy: input.whenBusy ?? "steer", turnId, resolveDone };
    const a = this.#active.get(cid);
    // A wake may be dropped on revocation. Keep user input in a separate turn.
    if (item.whenBusy !== "followUp" && a && !a.isWake && !a.cancelled && !a.committing) {
      if (!a.dispatched) a.preLaunchSteers.push(item);
      else a.steerChain = a.steerChain.then(() => this.#steer(a, item));
      return { turnId, done };
    }
    const q = this.#queue(cid, [item]);
    const cur = this.#overlays.get(cid);
    const activeCancelled = Boolean(a?.cancelled);
    this.#overlay(input.topicId, cid, {
      busy: true, responseId: !activeCancelled && cur?.responseId ? cur.responseId : turnId,
      ...(!activeCancelled && cur?.busy ? { streamingText: cur.streamingText, streamingThinking: cur.streamingThinking, activeTools: cur.activeTools } : {}),
      queuedCount: this.#active.has(cid) ? q.length : Math.max(0, q.length - 1),
    }, true);
    if (!this.#draining.has(cid)) {
      this.#draining.add(cid);
      void this.#drain(cid);
    }
    return { turnId, done };
  }
  isRelayPending(cid: number, requestId: string) {
    return this.#active.get(cid)?.relayRequestId === requestId ||
      Boolean(this.#queues.get(cid)?.some((item) => item.relayRequestId === requestId));
  }
  abortRelay(cid: number, requestId: string) { return this.abortConversation(cid, requestId); }
  async abortConversation(cid: number, onlyRelay?: string): Promise<boolean> {
    const q = this.#queues.get(cid);
    const active = this.#active.get(cid);
    const a = !onlyRelay || active?.relayRequestId === onlyRelay ? active : undefined;
    const index = onlyRelay ? q?.findIndex((item) => item.relayRequestId === onlyRelay) ?? -1 : 0;
    const hadQ = Boolean(q?.length && index >= 0);
    const tid = a?.topicId ?? q?.[0]?.topicId;
    if (hadQ) {
      q!.splice(index, onlyRelay ? 1 : q!.length).forEach(resolveAll);
      if (!q!.length) this.#queues.delete(cid);
    }
    if (a) {
      a.cancelled = true;
      if (onlyRelay) this.#queue(cid, [...a.preLaunchSteers.splice(0), ...a.deferredSteers.splice(0)], true);
      else drainSteers(a);
      if (a.runId && a.envId) {
        a.cancelling ??= this.#cancelRemote(a.envId, a.runId, a);
        a.wakePoll?.();
        await a.cancelling;
      } else {
        a.wakePoll?.();
      }
      let raceTimer: NodeJS.Timeout | undefined;
      await Promise.race([a.finished, new Promise<void>((r) => { raceTimer = after(1500, r); })]);
      if (raceTimer) clearTimeout(raceTimer);
    }
    if (!hadQ && !a) return false;
    if (!this.#active.has(cid) && !this.#qLen(cid)) {
      tid ? this.#clearOverlay(tid, cid) : this.#overlays.delete(cid);
    }
    return true;
  }
  async enqueueRelay(
    relay: { topicId: string; conversationId: number; submissionId: number; promptText: string; requestId: string; receivedAt: number },
    ctx: Context = BG,
  ): Promise<{ turnId: string; done: Promise<void> } | undefined> {
    if (this.#closed || !(await routeMainTurn(this.#d, relay.conversationId, relay.requestId)).mb) return undefined;
    if (!await relayIsCurrent(this.#d.harness, relay.conversationId, relay.requestId)) return undefined;
    const sub = await this.#d.harness.submission(relay.submissionId as D.SubmissionId, ctx);
    const rec = sub ? await sub.status(ctx) : undefined;
    return this.enqueueTurn(compact({
      topicId: relay.topicId, conversationId: relay.conversationId, relayRequestId: relay.requestId,
      inputEntryId: rec?.status === "done" && rec.entry != null ? Number(rec.entry) : undefined,
      promptText: relay.promptText, requestId: relay.requestId, whenBusy: "followUp" as const, receivedAt: relay.receivedAt,
    }));
  }
  async retryConversation(topicId: string, cid: number, ctx: Context = BG): Promise<boolean> {
    const conv = this.#closed || this.isBusy(cid) ? undefined : await this.#conv(cid, ctx);
    if (!conv) return false;
    let sawAssistant = false;
    for (const entry of (await conv.entries({ order: "descending" }, 20, undefined, ctx)).items) {
      if (D.AssistantEntry.is(entry)) { sawAssistant = true; continue; }
      if (!sawAssistant && CoordinatorEventEntry.is(entry) && (entry.data?.sourceEntryKind === WorkerRelayEntry.kind || Boolean(entry.data?.eventKind))) {
        if (unverifiedLegacyRelay(entry) || !await relayIsCurrent(this.#d.harness, cid, entry.data.requestId)) return false;
        const ext = DS.extractMainBrainEntryPlainText(entry, { uploads: this.#d.uploads, redact: this.#redact });
        if (ext?.text) {
          this.#overlays.delete(cid);
          this.enqueueTurn(compact({
            topicId, conversationId: cid, inputEntryId: Number(entry.id), promptText: ext.text,
            whenBusy: "followUp" as const, receivedAt: typeof entry.data.at === "number" ? entry.data.at : typeof entry.data.createdAt === "number" ? entry.data.createdAt : undefined,
            requestId: `retry-${randomUUID()}`, relayRequestId: entry.data.requestId ?? "internal",
          }));
          return true;
        }
      }
      if (!KuloUserEntry.is(entry) && !D.UserEntry.is(entry) && entry.kind !== "kulo.voice.delegation") continue;
      const ext = DS.extractMainBrainEntryPlainText(entry, { uploads: this.#d.uploads, redact: this.#redact });
      if (!ext || (!ext.retryPromptText && !ext.attachmentIds?.length && !ext.text)) continue;
      this.#overlays.delete(cid);
      this.enqueueTurn(compact({
        topicId, conversationId: cid, inputEntryId: Number(entry.id), promptText: ext.retryPromptText ?? ext.text,
        expectedProjectScope: entryProjectScope(entry), attachmentIds: ext.attachmentIds?.length ? ext.attachmentIds : undefined,
        receivedAt: ext.createdAt, source: ext.source, sourceDeviceId: ext.source?.deviceId, requestId: `retry-${randomUUID()}`,
      }));
      return true;
    }
    return false;
  }
  async close() {
    this.#closed = true;
    this.#overlays.close();
    await Promise.allSettled([...new Set<number>([...this.#queues.keys(), ...this.#active.keys()])].map((id) => this.abortConversation(id)));
  }
  async prewarm(envId?: string, binding?: P.ExternalAgentBinding) {
    return this.#closed ? undefined : prewarmMainClient(this.#d, envId, binding);
  }
  readonly #redact = (t: string) => P.redactSensitiveText(this.#d.redact?.(t) ?? t);
  #qLen(cid: number) { return this.#queues.get(cid)?.length ?? 0; }
  #conv(cid: number, ctx: Context = BG) { return this.#d.harness.conversation(cid as D.ConversationId, ctx); }
  #req(envId: string, body: P.ExternalAgentRequest) { return this.#d.envManager.requestExternalAgent(envId, body); }
  #nextEpoch(cid: number) {
    const next = Math.max(Math.max(1, Math.floor(Date.now() / 1000)), (this.#epochs.get(cid) ?? 0) + 1);
    this.#epochs.set(cid, next);
    return next;
  }
  #queue(cid: number, items: QueuedTurn[], front = false) {
    const q = this.#queues.get(cid) ?? [];
    front ? q.unshift(...items) : q.push(...items);
    this.#queues.set(cid, q);
    return q;
  }
  #clearOverlay(tid: string, cid: number) {
    this.#overlays.publish(cid, { topic: tid }, true);
  }
  #overlay(tid: string, cid: number, patch: Partial<DS.MainBrainLiveOverlay> & { busy: boolean }, imm = false) {
    const overlay = { streamingText: "", streamingThinking: "", activeTools: [], queuedCount: this.#qLen(cid), ...patch };
    const active = this.#active.get(cid);
    this.#overlays.publish(cid, { topic: tid, overlay, check: active?.assertScope ? () => active.assertScope!(true) : undefined }, imm);
  }
  async #cancelRemote(envId: string, runId: string, a: ActiveTurn) {
    const bounded = <T>(p: Promise<T>, ms: number) => {
      let t: NodeJS.Timeout | undefined;
      return Promise.race([
        p.finally(() => { if (t) clearTimeout(t); }),
        new Promise<undefined>((r) => { t = after(ms, () => r(undefined)); }),
      ]);
    };
    const res = await bounded(this.#req(envId, { operation: "cancel", runId }).catch(() => undefined), 3_500);
    if (res?.type === "run") a.cancelSnapshot = res.run;
    if (!res || res.type !== "run" || !DS.isTerminalExternalRunState(res.run.state)) {
      const closed = await bounded(this.#req(envId, { operation: "close", runId }).catch(() => undefined), 2_500);
      if (closed?.type === "run") a.cancelSnapshot = closed.run;
    }
  }
  async #drain(cid: number) {
    const topicId = this.#queues.get(cid)?.[0]?.topicId;
    try {
      for (let next; !this.#closed && (next = this.#queues.get(cid)?.shift()); ) await this.#executeTurn(next);
    } finally {
      if (!this.#queues.get(cid)?.length) this.#queues.delete(cid);
      this.#draining.delete(cid);
      if (!this.#closed && topicId) this.#d.onConversationIdle?.(topicId, cid);
    }
  }
  async #prep(
    envId: string, cid: number, envs: readonly P.EnvNodeDescriptor[],
    item: Pick<MainBrainEnqueueInput, "promptText" | "receivedAt" | "source" | "sourceDeviceId" | "attachments" | "attachmentIds">, caps?: MainBrainEffectiveCapabilityHints,
  ) {
    const atts = item.attachments?.length ? [...item.attachments]
      : item.attachmentIds?.length && this.#d.materializeImageAttachments ? await this.#d.materializeImageAttachments(envId, cid, item.attachmentIds, this.#nextEpoch(cid), this.#active.get(cid)?.assertScope, caps) : [];
    const matIds = new Set(atts.map((a) => a.id).filter((id): id is string => Boolean(id)));
    const attachmentContext = item.attachmentIds?.length
      ? DS.buildMainBrainAttachmentPromptContext({ uploads: this.#d.uploads, attachmentIds: item.attachmentIds, materializedImageIds: matIds, materializedAttachments: atts, redact: this.#redact }) : "";
    return { atts, prompt: formatMainBrainUserPrompt(item.promptText, { receivedAt: item.receivedAt, source: item.source, sourceDeviceId: item.sourceDeviceId, envs, attachmentContext, redact: this.#redact }) };
  }
  async #steer(a: ActiveTurn, item: QueuedTurn) {
    if (a.cancelled || this.#closed) return resolveAll(item);
    const addedId = absorbMeta(a, item);
    try {
      assertQueuedProject(item.expectedProjectScope, a.projectScope);
      await a.assertScope?.();
      const { atts, prompt } = await this.#prep(a.envId, a.conversationId, this.#d.envManager.listEnvs(), item, a.capabilityHints);
      if (a.cancelled || this.#closed) return resolveAll(item);
      await a.assertScope?.();
      await this.#req(a.envId, compact({ operation: "steer" as const, runId: a.runId, prompt, attachments: atts.length ? atts : undefined }));
      a.doneResolvers.push(item.resolveDone);
    } catch {
      const i = addedId !== undefined ? a.inputEntryIds.indexOf(addedId) : -1;
      if (i >= 0) a.inputEntryIds.splice(i, 1);
      if (a.cancelled || this.#closed) return resolveAll(item);
      a.deferredSteers.push(item);
    }
  }
  async #persistBinding(
    cid: number, client: P.ExternalClientConnection, posture: P.MainBrainPosture,
    sessionId?: string, synced?: number, prev?: P.MainBrainSessionBinding,
    instructionState?: P.MainBrainInstructionDeliveryState, projectScope?: string, memoryScope?: string,
  ) {
    if (!sessionId) return;
    const active = this.#active.get(cid);
    const next: P.MainBrainSessionBinding = compact({
      assistant: active?.assistant, fingerprint: active?.fingerprint, assistantRevision: active?.detached ? prev?.assistantRevision : active?.assistantRevision,
      clientId: client.id, envId: client.envId, sessionId, syncedThroughEntryId: active?.detached ? prev?.syncedThroughEntryId : synced,
      toolSurfaceVersion: P.MAIN_BRAIN_TOOL_SURFACE_VERSION, posture, instructionState, projectScope, memoryScope,
    });
    await saveMainBrainBinding(this.#d.harness, cid, prev, next, active?.detached);
  }
  async #handleFailure(item: QueuedTurn, error: unknown, settings: MainBrainSettingsSlice, failedClientId?: string, clientKind?: P.ExternalAgentKind) {
    const fb = await DS.generateMainBrainFallback({
      error, userMessage: item.promptText, language: settings.presentation?.language, clientKind, ambientModel: this.#d.ambientModel,
      alternatives: DS.buildMainBrainFallbackAlternatives({
        externalClients: settings.externalClients, defaultProvider: settings.model.defaultProvider,
        defaultModel: settings.model.defaultModel, failedClientId, kind: clientKind, envLookup: (id) => this.#d.envManager.getEnvDescriptor(id),
      }),
      redact: this.#redact,
    });
    const provider = clientKind ? P.mainBrainProviderId(clientKind) : settings.model.mainBrain?.provider;
    const rawErr = this.#redact(error instanceof Error ? error.message : String(error ?? "unknown error")).replace(/\s+/g, " ").trim().slice(0, 400);
    console.warn(`[KuloMainBrain] Turn failed (conv=${item.conversationId}, client=${failedClientId ?? clientKind ?? "unknown"}, category=${fb.category}): ${rawErr}`);
    this.#overlay(item.topicId, item.conversationId, {
      busy: false, responseId: item.turnId, runFailure: compact({ reason: fb.reason, message: fb.message, provider, at: Date.now() }),
    }, true);
  }
  async #commitAssistant(a: ActiveTurn, text: string, suffix: string, usage: DS.MainBrainReplyUsage) {
    const trimmed = text.trim(), cid = a.conversationId;
    const conv = trimmed ? await this.#conv(cid) : undefined;
    if (!conv) return;
    const data = compact({ projectScope: a.projectScope ?? null, memoryScope: a.memoryScope, privateHealth: a.privateHealth || undefined,
      detachedReview: a.detached || undefined, relayRequestIds: a.relayIds.size ? [...a.relayIds] : undefined });
    await this.#d.harness.commit(async (tx) => {
      if (await nativeMemoryScopeInTx(tx) !== a.memoryScope) throw memoryChanged();
      await assertRelayAccess(tx, cid, a.relayIds, true);
      await assertOngoing(tx, cid, a.relayRequestId);
      if (a.relayRequestId && suffix === a.turnId && isTicketWake(a.relayRequestId)) {
        await recordAssistantReview(tx, cid, a.relayRequestId, trimmed);
      }
      const requestId = `acp:${cid}:${suffix}`;
      const entry = { kind: D.AssistantEntry.kind,
        data: compact({ ...data, workspaceAuthor: a.workspaceAuthor, ...usage.data }) as unknown as D.JsonObject,
        model: [DS.buildMainBrainAssistantMessage(trimmed, usage.modelId, Date.now(), usage.provider, usage.tokenUsage)] };
      if (a.detached) await writeDetachedAnswer(tx, cid, requestId, entry);
      else await conv.admit(tx, { type: "write", requestId, entry });
    }, BG);
  }
  #commitCarried(item: QueuedTurn, a: ActiveTurn) {
    return item.carriedText && item.carriedUsage ? this.#commitAssistant(a, item.carriedText, `${item.turnId}:carried`, item.carriedUsage).catch(() => {}) : undefined;
  }
  async #executeTurn(item: QueuedTurn) {
    const { topicId: tid, conversationId: cid } = item, { envManager: envMgr, harness } = this.#d;
    const origCoalesced = item.coalescedItems ? [...item.coalescedItems] : [];
    const absorbedSteers: QueuedTurn[] = [];
    const items = [item, ...origCoalesced];
    const entryIds = [...new Set([...(item.carriedInputEntryIds ?? []), ...items.map((s) => s.inputEntryId)].filter((id): id is number => Boolean(id && id > 0)))];
    const { promise: finished, resolve: resolveFinished } = deferred();
    const a: ActiveTurn = {
      turnId: item.turnId, turnToken: randomUUID().replace(/-/g, ""), topicId: tid, conversationId: cid, envId: "", runId: "",
      inputEntryIds: entryIds, sourceDeviceId: [...items].reverse().map((s) => s.source?.deviceId ?? s.sourceDeviceId).find(Boolean),
      privateHealth: Boolean(item.carriedPrivateHealth), cancelled: false, dispatched: false, committing: false,
      relayIds: new Set(), relayRequestId: item.relayRequestId, isWake: Boolean(item.relayRequestId), preLaunchSteers: [], steerChain: Promise.resolve(), deferredSteers: [],
      doneResolvers: [...(item.carriedDoneResolvers ?? []), ...items.map((s) => s.resolveDone)], finished, resolveFinished,
    };
    this.#active.set(cid, a);
    let handedOff = false, submitted = false, hadRunText = false, prevSessionId: string | undefined;
    let selectedId: string | undefined, selectedKind: P.ExternalAgentKind | undefined, unsubDelta: (() => void) | undefined;
    const settings = this.#d.getSettings(), stopped = () => a.cancelled || this.#closed;
    let mb = settings.model.mainBrain;
    try {
      const route = await routeMainTurn(this.#d, cid, item.relayRequestId);
      if (items.some(s => s.expectedAssistantRevision !== undefined && s.expectedAssistantRevision !== route.revision)) {
        throw new MainBrainScopeError("话题的 AI 已变更，本次内容未发送。");
      }
      const profile = route.workspace;
      a.workspaceAuthor = profile.author;
      mb = route.mb;
      a.detached = route.detached;
      a.assistantRevision = route.revision;
      const requestedKind = mb ? P.parseMainBrainProviderId(mb.provider) : undefined;
      if (!mb || !requestedKind) return this.#clearOverlay(tid, cid);
      selectedKind = requestedKind;
      const scope = await readMainBrainScope(this.#d, tid, cid);
      const { topicMeta, projects, project, projectScope } = scope;
      a.projectScope = projectScope;
      a.memoryScope = await nativeMemoryScope(harness, BG);
      const carried = item.carriedScope;
      if (carried) {
        if (carried.memory !== a.memoryScope || carried.project !== projectScope) throw memoryChanged();
        for (const id of carried.relayIds) a.relayIds.add(id);
        if (a.relayIds.size) await harness.commit((tx) => assertRelayAccess(tx, cid, a.relayIds), BG);
      }
      for (const s of items) assertQueuedProject(s.expectedProjectScope, projectScope);
      const wakeId = item.relayRequestId;
      if (isTicketWake(wakeId)) a.relayIds.add(wakeId!);
      if (!await relayIsCurrent(harness, cid, wakeId)) return;
      const { prev } = route;
      const posture = profile.scoped ? "isolated_brain" : resolveEffectiveMainBrainPosture(requestedKind, mb.posture, mb.postureExplicit === true);
      const isFederated = posture === "federated_os";
      const client = selectMainClient(this.#d, { ...settings, model: { ...settings.model, mainBrain: mb } }, requestedKind, prev?.clientId, isFederated ? project?.deviceId : undefined);
      if (isTicketWake(wakeId) && prev && (prev.clientId !== client?.id || prev.envId !== client?.envId)) return;
      if (mb.clientId && !client && (settings.model.mainBrain?.clientId || route.revision || route.detached)) throw new MainBrainScopeError("所选 AI 不可用，请检查设备连接或重新选择 AI。");
      if (project && !client) throw new MainBrainScopeError("项目设备上的 AI 暂不可用，请检查设备连接和 AI 设置。");
      if (!client) {
        await this.#commitCarried(item, a);
        const msg = requestedKind === "antigravity"
          ? "no_online_antigravity: 没有在线的 Antigravity 客户端"
          : `offline: 没有在线的 ${P.EXTERNAL_CLIENT_KIND_LABELS[requestedKind] ?? requestedKind} 客户端`;
        return await this.#handleFailure(item, new Error(msg), settings, undefined, requestedKind);
      }
      selectedId = client.id;
      a.verifying = client.kind === "codex";
      const thinkingLevel = mb.thinkingLevel ?? "medium";
      a.assistant = { defaultModel: "", thinkingLevel, mainBrain: { ...mb, thinkingLevel, clientId: client.id } };
      const chosen = mb;
      const workspace = mainBrainWorkspace(scope, isFederated, envMgr.getEnvDescriptor(client.envId), envMgr.localEnvId);
      a.assertScope = async (finishing = false) => {
        const cfg = this.#d.getSettings();
        assertPinnedChatClient(route.pinned ? { model: { mainBrain: chosen }, externalClients: cfg.externalClients } : cfg, chosen, client);
        await assertMainBrainScopeCurrent(this.#d, tid, cid, scope, isFederated, () => envMgr.getEnvDescriptor(client.envId), envMgr.localEnvId);
        if (await nativeMemoryScope(harness, BG) !== a.memoryScope) throw memoryChanged();
        if (a.relayIds.size || wakeId?.startsWith("kulo:main-checkin:")) await harness.commit(async tx => {
          await assertRelayAccess(tx, cid, a.relayIds, finishing);
          await assertOngoing(tx, cid, wakeId);
        }, BG);
        if (stopped()) throw new MainBrainScopeError("已停止。");
      };
      if (stopped()) return;
      const resolveMcpFn = this.#d.resolveEnabledMcpTools ?? settings.resolveEnabledMcpTools;
      const surface = resolveMcpFn
        ? resolveMcpFn({ kind: client.kind, posture, capabilityHints: client.capabilityHints }).filter((t) => (P.MAIN_BRAIN_MCP_TOOL_NAMES as readonly string[]).includes(t))
        : undefined;
      const enabledMcpTools = externalChatTools(surface ?? P.MAIN_BRAIN_MCP_TOOL_NAMES, profile.scoped, !!projects.length, profile.toolTopic, profile.author?.id);
      if (profile.scoped) a.scopedTools = enabledMcpTools;
      const safeSkillBundles = profile.scoped ? [] : await mainSkillBundles(this.#d, settings, client.kind);
      const trust = `${settings.executor?.executionTrustMode ?? ""}:${settings.executionTrustModeRevision ?? 0}`;
      a.fingerprint = assistantFingerprint(client, mb, enabledMcpTools, safeSkillBundles, profile.binding ? trust + profile.binding : trust);
      const samePosture = (prev?.posture ?? P.mainBrainPostureForKind(client.kind)) === posture;
      const sameClient = !item.forceNewSession && Boolean(
        prev && prev.clientId === client.id && prev.envId === client.envId
        && prev.fingerprint === a.fingerprint && (prev.toolSurfaceVersion ?? 1) === P.MAIN_BRAIN_TOOL_SURFACE_VERSION
        && prev.projectScope === projectScope && prev.memoryScope === a.memoryScope && samePosture,
      );
      prevSessionId = sameClient ? prev?.sessionId : undefined;
      a.envId = client.envId; a.capabilityHints = applyPiNativeMediaPatchCapabilities(client.kind, mb.modelId, client.capabilityHints);
      a.runId = `mb-${randomUUID().replace(/-/g, "").slice(0, 24)}`;
      const getLivingSummaryFn = this.#d.getLivingSummary ?? settings.getLivingSummary;

      let runReady = false, needReconcile = false, receivedPush = false, pushStalled = false, lastDeltaSeq = 0, firstTokenFlushed = false;
      const pendingDeltas: P.ExternalAgentStreamDelta[] = [];
      const oooDeltas = new Map<number, P.ExternalAgentStreamDelta>();
      let applyDelta!: (delta: P.ExternalAgentStreamDelta) => void;
      if (typeof envMgr.onExternalAgentStreamDelta === "function") {
        unsubDelta = envMgr.onExternalAgentStreamDelta((delta) => {
          if (delta.envId !== client.envId || delta.runId !== a.runId || a.committing || stopped()) return;
          if (!runReady) { pendingDeltas.push(delta); return; }
          applyDelta(delta);
        });
      }

      this.#overlay(tid, cid, { busy: true, responseId: item.turnId, streamingText: item.carriedText ?? "" }, true);
      const envs = envMgr.listEnvs(), queuedIds = new Set<number>((this.#queues.get(cid) ?? []).flatMap((q) => (q.inputEntryId !== undefined ? [q.inputEntryId] : [])));
      const loadDelta = async () => {
        const conv = await this.#conv(cid);
        if (!conv || a.detached) return { deltaPrefix: "", hasPrivateHealth: false };
        const tail = !sameClient || !prev?.syncedThroughEntryId;
        const page = await conv.entries(tail ? { order: "descending" } : { minEntryId: (prev!.syncedThroughEntryId! + 1) as D.EntryId, order: "descending" }, tail ? 16 : 40, undefined, BG);
        const visible = prev && prev.projectScope !== projectScope
          ? page.items.filter((e) => a.inputEntryIds.includes(Number(e.id))) : [...page.items].reverse();
        const pageEntries = tail ? memoryScopedHistory(visible, a.inputEntryIds, a.memoryScope, projectScope ?? null) : visible;
        const delta = DS.buildMainBrainDeltaContext({
          handover: profile.scoped || route.revision !== (prev?.assistantRevision ?? 0) || (!sameClient && !!prev?.assistant),
          orderedEntries: await visibleTurnEntries(harness, cid, pageEntries, projectScope), excludeEntryIds: new Set(a.inputEntryIds),
          onReplay: (e) => { for (const id of ticketDependencies(e)) a.relayIds.add(id); },
          queuedInputEntryIds: queuedIds, resetSession: !sameClient, envs, uploads: this.#d.uploads, redact: this.#redact, projectScope: projectScope ?? null,
        });
        if (!sameClient && route.pending && route.pending.length) {
          delta.deltaPrefix += "\n尚未完成的任务（由原负责人继续处理）：" + route.pending.join("、");
        }
        return delta;
      };
      const query = items.map((s) => DS.stripVoiceDelegationScaffolding(s.promptText)).filter(Boolean).join("\n");
      const [convCtx, prefs, turnContext, ...prepped] = await Promise.all([
        loadDelta(),
        !a.detached && !profile.scoped ? this.#d.getPreferences?.(topicMeta?.projectId, query) : undefined,
        !a.detached && !profile.scoped ? this.#d.getTurnContext?.({ conversationId: cid, topicId: tid, inputEntryIds: [...a.inputEntryIds] }).catch(() => undefined) : undefined,
        ...items.map((s) => this.#prep(client.envId, cid, envs, s, a.capabilityHints)),
      ]);
      if (stopped()) return;
      const reanchor = DS.shouldReanchorMainBrainInstructions(prev?.instructionState, sameClient, Boolean(prevSessionId));
      const livingSummary = !profile.scoped && !a.detached && reanchor && getLivingSummaryFn
        ? await getLivingSummaryFn(topicMeta?.projectId, query).catch(() => undefined)
        : undefined;
      if (stopped()) return;
      if (convCtx.hasPrivateHealth) a.privateHealth = true;
      if (!a.inputEntryIds.length && convCtx.fallbackInputEntryId !== undefined) a.inputEntryIds.push(convCtx.fallbackInputEntryId);
      const attachments = prepped.flatMap((p) => p.atts), promptParts = prepped.map((p) => p.prompt);
      const steerTexts: string[] = [];
      while (a.preLaunchSteers.length && !stopped()) {
        const s = a.preLaunchSteers.shift()!;
        absorbMeta(a, s);
        absorbedSteers.push(s);
        a.doneResolvers.push(s.resolveDone);
        steerTexts.push(s.promptText);
        assertQueuedProject(s.expectedProjectScope, projectScope);
        const p = await this.#prep(client.envId, cid, envs, s, a.capabilityHints);
        attachments.push(...p.atts);
        promptParts.push(p.prompt);
      }
      if (stopped()) return;
      const preferences = prefs?.trim() ? this.#redact(prefs.trim()) : undefined;
      const preferencesHash = preferences ? DS.shortPromptHash(preferences) : undefined;
      const cleanLivingSummary = [preferences, livingSummary?.trim() && this.#redact(livingSummary.trim())].filter(Boolean).join("\n") || undefined;
      const globalDocs = profile.scoped ? [] : await this.#d.getIdentityDocuments?.(topicMeta?.projectId);
      const identityDocuments = [...(globalDocs ?? []), ...profile.docs];
      if (stopped()) return;
      const promptCtx = {
        agentName: profile.author?.name ?? settings.presentation?.agentName, userName: settings.presentation?.userName, language: settings.presentation?.language,
        kind: client.kind, posture, enabledMcpTools, identityDocuments, envs: profile.scoped ? [] : envs, localEnvId: envMgr.localEnvId,
        executionTrustMode: P.resolveEffectiveExecutionMode({ hubTrustMode: settings.executor?.executionTrustMode ?? "sandboxed",
          descriptor: envMgr.getEnvDescriptor(client.envId), isLocal: client.envId === envMgr.localEnvId }),
        projects, workspaceMemberId: profile.author?.id, scoped: profile.scoped,
        topicProjectId: topicMeta?.projectId, topicTargetDeviceId: topicMeta?.targetDeviceId, redact: this.#redact,
      };
      const { staticPrompt, staticHash, bindingHash, identityHash, sessionSeed, contextDelta } = DS.planMainBrainTurnInstructions({
        promptCtx, reanchor, prev: prev?.instructionState, preferences, preferencesHash, livingSummary: cleanLivingSummary,
      });
      await a.assertScope();
      a.runEpoch = this.#nextEpoch(cid);
      const startRes = await this.#req(client.envId, compact({
        operation: "run" as const, binding: DS.clientToExternalBinding(client), taskId: `main-brain-conv-${cid}`,
        runEpoch: a.runEpoch, requestId: a.runId, prompt: [convCtx.deltaPrefix, turnContext, ...promptParts].filter(Boolean).join("\n\n"),
        ...workspace, readOnly: !isFederated, allowSubagents: false, modelId: mb.modelId, thinkingLevel: mb.thinkingLevel,
        modelRequirement: client.kind === "codex" ? { modelId: mb.modelId, version: client.version!, accountRef: client.accountRef! } : undefined,
        sessionId: prevSessionId, attachments: attachments.length ? attachments : undefined, timeoutMs: 600_000,
        ...(safeSkillBundles.length ? { skillBundlePaths: safeSkillBundles } : {}),
        ...(enabledMcpTools !== undefined ? { enabledMcpTools } : {}),
        mainBrain: compact({
          mode: "main_brain" as const, conversationId: cid, turnToken: a.turnToken, agentName: "kulo-main",
          posture, warmSession: true as const,
          ...(safeSkillBundles.length ? { skillBundlePaths: safeSkillBundles } : {}),
          ...(enabledMcpTools !== undefined ? { enabledMcpTools } : {}),
          staticPrompt, ...(sessionSeed ? { sessionSeed } : {}), ...(contextDelta ? { contextDelta } : {}),
          reanchorInstructions: reanchor,
        }),
      }));
      if (startRes.type !== "run") throw new Error("Unexpected external agent response for main brain");
      a.dispatched = true;
      if (stopped()) await this.#cancelRemote(client.envId, a.runId, a);
      for (const s of a.preLaunchSteers.splice(0)) a.steerChain = a.steerChain.then(() => this.#steer(a, s));
      let run: P.ExternalAgentRun = { ...startRes.run, events: [...startRes.run.events] };
      submitted = DS.wasMainBrainRunSubmitted(run);
      let lastSeq = 0, lastLen = 0, pollErrs = 0;
      let activeTool: { id: string; name: string; status: string } | undefined;
      const pollMs = (errs: number) => {
        const fast = this.#d.pollIntervalMs ?? 250;
        const connOffline = envMgr.getEnvDescriptor(client.envId)?.online === false;
        const pushActive = receivedPush && !pushStalled && !connOffline;
        const pushDelay = this.#d.pushPollIntervalMs ?? (this.#d.pollIntervalMs !== undefined ? fast : 5_000);
        const base = pushActive ? pushDelay : fast;
        return errs ? Math.min(5_000, base * (errs + 1)) : base;
      };
      const joinCarried = (t: string) => (item.carriedText ? [item.carriedText, t].filter(Boolean).join("\n\n") : t);
      const apply = (snap: P.ExternalAgentRun, immediateToken = false) => {
        if (client.kind === "codex") a.verifying = !verifyCodexRun(snap, a, chosen.modelId, !!a.verifying);
        if (DS.wasMainBrainRunSubmitted(snap)) submitted = true;
        let sawTool = false;
        let sawFirstToken = false;
        for (const ev of snap.events) {
          if (ev.sequence <= lastSeq) continue;
          lastSeq = ev.sequence;
          if (ev.type === "tool") {
            sawTool = true;
            activeTool = { id: `tool-${ev.sequence}`, name: ev.text, status: "running" };
            if (!firstTokenFlushed) sawFirstToken = true;
          } else if (ev.type === "message" && ev.text.length) {
            sawTool = false;
            activeTool = undefined;
            if (!firstTokenFlushed) sawFirstToken = true;
          } else if (ev.type === "thought" && ev.text.length && !firstTokenFlushed) {
            sawFirstToken = true;
          }
        }
        if (!firstTokenFlushed && (immediateToken || sawFirstToken || snap.text.length > 0 || Boolean(snap.streamingThinking))) {
          firstTokenFlushed = true;
          sawFirstToken = true;
        }
        const term = DS.isTerminalExternalRunState(snap.state), termFail = term && snap.state !== "completed";
        if ((!sawTool && snap.text.length > lastLen) || term) activeTool = undefined;
        lastLen = snap.text.length;
        const rawStream = joinCarried(this.#redact(snap.text));
        this.#overlay(tid, cid, {
          busy: !termFail, responseId: item.turnId, streamingText: a.isWake && isSilentAckPrefix(rawStream) ? "" : rawStream,
          streamingThinking: this.#redact(snap.streamingThinking ?? ""), activeTools: activeTool ? [activeTool] : [],
        }, termFail || sawFirstToken);
      };
      const applyOneDelta = (delta: P.ExternalAgentStreamDelta): boolean => {
        let changed = false;
        let eventGap = false;
        if (delta.sessionId && run.sessionId !== delta.sessionId) { run.sessionId = delta.sessionId; changed = true; }
        if (delta.state && run.state !== delta.state) { run.state = delta.state; changed = true; }
        if (delta.error !== undefined && run.error !== delta.error) { run.error = delta.error; changed = true; }
        if (delta.contextUsage) { run.contextUsage = delta.contextUsage; changed = true; }
        if (delta.tokenUsage && delta.taskId === run.taskId && delta.runEpoch === run.runEpoch) run.tokenUsage = delta.tokenUsage;
        if (delta.activeSessionMode !== undefined) { run.activeSessionMode = delta.activeSessionMode; changed = true; }
        if (delta.compacted && !run.compacted) { run.compacted = true; changed = true; }
        if (delta.event) {
          if (delta.event.sequence > lastSeq) {
            if (delta.event.sequence > lastSeq + 1) eventGap = true;
            run.events = [...run.events, delta.event];
            if (delta.textDelta) run.text = (run.text + delta.textDelta).slice(-256_000);
            else if (delta.event.type === "message") run.text = (run.text + delta.event.text).slice(-256_000);
            if (delta.thinkingDelta) run.streamingThinking = ((run.streamingThinking ?? "") + delta.thinkingDelta).slice(-128_000);
            else if (delta.event.type === "thought") run.streamingThinking = ((run.streamingThinking ?? "") + delta.event.text).slice(-128_000);
            changed = true;
          }
        } else {
          if (delta.textDelta) { run.text = (run.text + delta.textDelta).slice(-256_000); changed = true; }
          if (delta.thinkingDelta) { run.streamingThinking = ((run.streamingThinking ?? "") + delta.thinkingDelta).slice(-128_000); changed = true; }
        }
        const hasTok = Boolean(delta.textDelta || delta.thinkingDelta || (delta.event && (delta.event.type === "message" || delta.event.type === "thought" || delta.event.type === "tool")));
        if (delta.state === "waiting" || delta.event?.type === "permission") eventGap = true;
        if (changed) apply(run, hasTok && !firstTokenFlushed);
        return eventGap;
      };
      applyDelta = (delta: P.ExternalAgentStreamDelta) => {
        if (a.verifying) { needReconcile = true; a.wakePoll?.(); return; }
        receivedPush = true;
        pushStalled = false;
        if (delta.sequence <= lastDeltaSeq || oooDeltas.has(delta.sequence)) return;
        if (delta.sequence > lastDeltaSeq + 1) {
          if (oooDeltas.size < 512) oooDeltas.set(delta.sequence, delta);
          needReconcile = true;
          a.wakePoll?.();
          return;
        }
        let gap = applyOneDelta(delta);
        lastDeltaSeq = delta.sequence;
        while (oooDeltas.has(lastDeltaSeq + 1)) {
          const next = oooDeltas.get(lastDeltaSeq + 1)!;
          oooDeltas.delete(lastDeltaSeq + 1);
          gap = applyOneDelta(next) || gap;
          lastDeltaSeq = next.sequence;
        }
        if (gap) needReconcile = true;
        else if (oooDeltas.size === 0) needReconcile = false;
        if (needReconcile || DS.isTerminalExternalRunState(run.state)) a.wakePoll?.();
      };
      const handledPerms = new Set<string>();
      const resolvePendingPerms = async (snap: P.ExternalAgentRun) => {
        if (snap.clarifications?.length && client.kind === "codex" && this.#d.uiCards) {
          await syncNativeInputs(this.#d.uiCards, envMgr, snap, {
            conversationId: cid, topicId: tid, envId: client.envId,
            assertActive: async () => {
              if (stopped() || this.#active.get(cid) !== a || snap.id !== a.runId || snap.confirmedModelId !== chosen.modelId) {
                throw new MainBrainScopeError("问题已失效。");
              }
              await a.assertScope?.(true);
            },
          });
        }
        for (const perm of snap.permissions) {
          if (stopped() || handledPerms.has(perm.id) || !perm.choices.length) continue;
          handledPerms.add(perm.id);
          await a.assertScope?.();
          const chosen = await this.#d.resolvePermission?.({
            envId: client.envId, runId: a.runId, conversationId: cid, topicId: tid,
            kind: client.kind, posture, permission: perm,
          }).catch(() => undefined);
          const validChosen = chosen && perm.choices.some((c) => c.id === chosen) ? chosen : undefined;
          const choiceId = validChosen ?? pickRunnerFallbackPermissionChoice(perm);
          await a.assertScope?.();
          if (!choiceId) {
            a.cancelling ??= this.#cancelRemote(client.envId, a.runId, a);
            await a.cancelling;
            if (a.cancelSnapshot) { run = a.cancelSnapshot; apply(run); }
            return;
          }
          try {
            const resp = await this.#req(client.envId, { operation: "respond", runId: a.runId, permissionId: perm.id, choiceId });
            if (resp.type === "run") { run = resp.run; apply(run); }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (!/no longer active|not found/i.test(msg)) handledPerms.delete(perm.id);
          }
        }
      };
      apply(run);
      if (run.permissions.length || run.clarifications?.length) await resolvePendingPerms(run);
      runReady = true;
      for (const d of pendingDeltas.splice(0).sort((x, y) => x.sequence - y.sequence)) applyDelta(d);
      while ((!DS.isTerminalExternalRunState(run.state) || needReconcile) && !stopped()) {
        if (!needReconcile) {
          await new Promise<void>((res) => {
            const fin = () => {
              clearTimeout(t);
              if (a.wakePoll === fin) a.wakePoll = undefined;
              res();
            };
            const t = after(pollMs(pollErrs), fin);
            a.wakePoll = fin;
          });
        }
        if (stopped()) break;
        if (DS.isTerminalExternalRunState(run.state) && !needReconcile) break;
        try {
          const preSeq = lastSeq, preState = run.state, preTextLen = run.text.length, wasReconcile = needReconcile;
          const insp = await this.#req(client.envId, { operation: "inspect", runId: a.runId, afterSequence: lastSeq });
          pollErrs = 0;
          needReconcile = false;
          if (insp.type !== "run") break;
          await a.assertScope(true);
          // An inspect started by a sequence gap can arrive after pushes already filled it.
          if (!a.verifying && insp.run.nextSequence <= lastSeq && !DS.isTerminalExternalRunState(insp.run.state) && !insp.run.clarifications?.length) {
            if (client.kind === "codex") verifyCodexRun(insp.run, a, chosen.modelId, false);
            continue;
          }
          run = insp.run;
          apply(run);
          if (run.permissions.length || run.clarifications?.length) await resolvePendingPerms(run);
          if (!wasReconcile && receivedPush && (lastSeq > preSeq || run.state !== preState || run.text.length !== preTextLen)) {
            pushStalled = true;
          }
          if (oooDeltas.size) {
            const sorted = [...oooDeltas.keys()].sort((x, y) => x - y);
            for (const seq of sorted) {
              const d = oooDeltas.get(seq)!;
              oooDeltas.delete(seq);
              if (d.event && d.event.sequence <= lastSeq) {
                lastDeltaSeq = Math.max(lastDeltaSeq, d.sequence);
                continue;
              }
              if (d.event && d.event.sequence > lastSeq + 1) {
                oooDeltas.set(seq, d);
                needReconcile = true;
                break;
              }
              if (applyOneDelta(d)) needReconcile = true;
              lastDeltaSeq = Math.max(lastDeltaSeq, d.sequence);
            }
          }
        } catch (err) {
          if (stopped()) break;
          if (err instanceof MainBrainScopeError || ++pollErrs >= 3) throw err;
        }
      }
      let sp: Promise<void> | undefined;
      while (a.steerChain !== sp) await (sp = a.steerChain);
      const syncedIds = [sameClient ? prev?.syncedThroughEntryId : undefined, ...a.inputEntryIds, convCtx.fallbackInputEntryId, convCtx.highestReplayedEntryId]
        .filter((id): id is number => Boolean(id && id > 0));
      const syncedId = syncedIds.length ? Math.max(...syncedIds) : undefined;
      const nextInstrState = (crSnap?: P.ExternalAgentRun) => DS.advanceMainBrainInstructionState({
        prev: prev?.instructionState, sameClient, reanchored: reanchor, staticHash, bindingHash, identityHash, preferencesHash,
        compacted: Boolean(crSnap?.compacted || run.compacted),
        usedTokens: (crSnap?.contextUsage ?? run.contextUsage)?.usedTokens,
      });
      if (stopped() || run.state === "cancelled") {
        if (a.cancelling) await a.cancelling.catch(() => {});
        const cr = a.cancelSnapshot ?? run;
        if (submitted || DS.wasMainBrainRunSubmitted(cr)) {
          await this.#persistBinding(cid, client, posture, cr.sessionId || run.sessionId || prevSessionId, syncedId, prev, nextInstrState(cr), projectScope, a.memoryScope).catch(() => {});
        }
        if (!a.cancelled && !this.#closed && a.deferredSteers.length) {
          this.#queue(cid, a.deferredSteers.splice(0), true);
        }
        const nextQ = !this.#closed ? this.#queues.get(cid)?.[0] : undefined;
        if (nextQ) this.#overlay(tid, cid, { busy: true, responseId: nextQ.turnId, queuedCount: Math.max(0, this.#qLen(cid) - 1) }, true);
        else this.#clearOverlay(tid, cid);
        return;
      }
      await a.assertScope(true);
      hadRunText = Boolean(run.text.trim());
      if (run.state !== "completed") throw new Error(run.error || `Main brain turn ended with state: ${run.state}`);
      let combined = joinCarried(this.#redact(run.text).trim()).trim() || (a.deferredSteers.length ? ""
        : DS.backgroundDispatchReceipt(run.events, settings.presentation?.language, a.dispatchedInput, a.inputEntryIds.at(-1)));
      const sessionId = run.sessionId || prevSessionId;
      const usage = DS.mainBrainReplyUsage(client, envMgr.getEnvDescriptor(client.envId)?.name, mb.modelId,
        run.id === a.runId && run.runEpoch === a.runEpoch && run.taskId === `main-brain-conv-${cid}` ? run.tokenUsage : undefined, item.carriedUsage);
      if (a.deferredSteers.length) {
        await this.#persistBinding(cid, client, posture, sessionId, syncedId, prev, nextInstrState(), projectScope, a.memoryScope);
        const [first, ...rest] = a.deferredSteers.splice(0);
        const q = this.#queue(cid, [compact({
          ...first!, carriedText: combined, carriedUsage: usage, carriedInputEntryIds: [...a.inputEntryIds],
          carriedScope: { memory: a.memoryScope, project: a.projectScope, relayIds: [...a.relayIds] },
          carriedPrivateHealth: a.privateHealth, carriedDoneResolvers: [...a.doneResolvers], coalescedItems: rest.length ? rest : undefined,
        })], true);
        handedOff = true;
        return this.#overlay(tid, cid, { busy: true, responseId: item.turnId, streamingText: combined, queuedCount: Math.max(0, q.length - 1) }, true);
      }
      a.committing = true; unsubDelta?.(); unsubDelta = undefined;
      combined = await checkedNativeAnswer(this.#d, a, combined);
      await this.#commitAssistant(a, combined, item.turnId, usage);
      await this.#persistBinding(cid, client, posture, sessionId, syncedId, prev, nextInstrState(), projectScope, a.memoryScope);
      if (!profile.scoped && this.#d.updateLivingSummary && !a.relayIds.size && !items.some((s) => s.relayRequestId)) {
        const userSummaryText = [...items.map((s) => s.promptText), ...steerTexts].map(DS.stripVoiceDelegationScaffolding).filter(Boolean).join("\n");
        void this.#d.updateLivingSummary({
          conversationId: cid, inputEntryIds: [...a.inputEntryIds],
          assertAccess: a.assertScope, projectId: topicMeta?.projectId, userText: userSummaryText, assistantText: combined, privateHealth: a.privateHealth,
        }).catch(() => {});
      }
      await Promise.resolve();
      await Promise.resolve();
      const nextQ = this.#queues.get(cid)?.[0];
      if (!nextQ) this.#clearOverlay(tid, cid);
      else this.#overlay(tid, cid, { busy: true, responseId: nextQ.turnId, queuedCount: Math.max(0, this.#qLen(cid) - 1) }, true);
    } catch (error) {
      if (!stopped()) {
        if (error instanceof MainBrainScopeError) {
          if (a.dispatched && !a.cancelling) a.cancelling = this.#cancelRemote(a.envId, a.runId, a);
          if (a.deferredSteers.length) this.#queue(cid, a.deferredSteers.splice(0), true);
          if (a.dispatched && prevSessionId) await harness.commit(async (tx) => {
            await forgetMainBrainSession(tx, cid, prevSessionId!);
          }, BG).catch(() => console.warn("Unable to invalidate an expired session."));
          if (error instanceof ExpiredRelayError && item.relayRequestId) return this.#clearOverlay(tid, cid);
          return this.#overlay(tid, cid, { busy: false, responseId: item.turnId, runFailure: { message: error.message, at: Date.now() } }, true);
        }
        if (!item.forceNewSession && prevSessionId && !submitted && !hadRunText && DS.isStaleMainBrainSessionError(error)) {
          const rawErr = this.#redact(error instanceof Error ? error.message : String(error ?? "unknown error")).replace(/\s+/g, " ").trim().slice(0, 200);
          console.warn(`[KuloMainBrain] Stale session for conv=${cid}; retrying with fresh session (${rawErr})`);
          const extra = [...origCoalesced, ...absorbedSteers, ...a.deferredSteers.splice(0)];
          this.#queue(cid, [compact({ ...item, forceNewSession: true, coalescedItems: extra.length ? extra : undefined })], true);
          handedOff = true;
          return;
        }
        await this.#commitCarried(item, a);
        if (a.deferredSteers.length) this.#queue(cid, a.deferredSteers.splice(0), true);
        await this.#handleFailure(item, error, settings, selectedId, selectedKind);
      }
    } finally {
      unsubDelta?.();
      a.wakePoll = undefined;
      if (this.#active.get(cid) === a) this.#active.delete(cid);
      if (!handedOff) {
        if (this.#overlays.get(cid)?.busy && (!this.#qLen(cid) || this.#closed)) this.#clearOverlay(tid, cid);
        a.doneResolvers.forEach((r) => r());
        drainSteers(a);
      }
      a.resolveFinished();
      if (a.runId && this.#d.uiCards) await clearNativeInputs(this.#d.uiCards, a.runId);
    }
  }
}
