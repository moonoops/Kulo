import { externalRetry } from "./main-brain-retry.js";
import { failureEvidence, observeFailedRun } from "./main-brain-recovery.js";
import { beginExternal, endExternal, externalRecallInput, prepareExternalPublication } from "./conversation-links.js";
import { externalObservation } from "./runtime-observation.js";
import { externalReviewReceipt } from "./delivery-observation.js";
import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import * as D from "@earendil-works/pi-durable";
import { feedbackGuide } from "./interaction-feedback.js";
import { clearNativeInputs } from "./native-input-cards.js";
import { applyPiNativeMediaPatchCapabilities, type EnvManager, type MainBrainEffectiveCapabilityHints } from "@kulo/env";
import * as P from "@kulo/protocol";
import type { LivingSummaryTurnInput } from "./living-summary.js";
import type { AmbientModelService } from "./ambient-model-service.js";
import { declaresSpeech, holdsSpeechPrefix, parseSpeech } from "./speech-format.js";
import { prepareSpeech, publishAfterFirst, type SpeechAnswer } from "./speech-publication.js";
import { checkedNativeAnswer } from "./attachment-delivery.js";
import { KuloHttpError } from "./core/errors.js";
import { compact } from "./core/validation.js";
import {
  absorbMeta, after, pickTurnSourceFields, prepareExternalPrompt, queuedHandoffs, turnInputs, isAutoTurnItem, cancelRemoteExternalRun, closeExternalTurn, computeNextConsumedPublications, computeNextSyncedEntryId,
  createExternalRunStreamController, deferred, drainSteers, resolveAll, resolveExternalTurnPermissions, waitForNextPoll,
  canReuseMainBrainSession, mainBrainRestoreContext, mainBrainToolSurface, scanMainBrainDeltaEntries,
  type ActiveTurn, type MainBrainAuthorizedTurn, type MainBrainEnqueueInput, type MainBrainPromptSource, type MainBrainSettingsSlice,
  type MainBrainToolScope, type QueuedTurn,
} from "./main-brain-acp-helpers.js";
import { voiceRouteForEntry, voiceSummaryAnswer } from "./voice-delivery.js";
import { visibleWorkspaceText } from "./workspace-memory-replay.js";
import * as DS from "./main-brain-delta-sync.js";
import {
  consumePrivateAttachNext, ensureProactiveDeliveryState, ProactiveDeliveryDoc,
  wakeConsumptionRef, type PrivateAttachConsumeToken,
} from "./proactive-delivery.js";
import {
  consumeDeferredMailbox, type DeferredMailboxConsumeToken,
} from "./work-handoff.js";
import { prepareAcpNaturalTurn } from "./main-brain-acp-input.js";
import { MainBrainLiveUpdates } from "./main-brain-live.js";
import { assertMainBrainScopeCurrent, assertPinnedChatClient, assertSpecialistTurn, mainBrainWorkspace, MainBrainScopeError, readMainBrainScope, type MainBrainTopicMeta } from "./main-brain-scope.js";
import { assertOngoingWakeCurrent } from "./main-checkin-scheduler.js";
import { confirmPendingMainTool, mainSkillBundles, verifyCodexRun, prewarmMainClient, routeMainTurn, selectMainClient } from "./main-brain-routing.js";
import { resolveEffectiveMainBrainPosture } from "./main-brain-posture.js";
export { pickRunnerFallbackPermissionChoice } from "./main-brain-routing.js";
export type { MainBrainAuthorizedTurn, MainBrainEnqueueInput, MainBrainSettingsSlice, MainBrainToolScope } from "./main-brain-acp-helpers.js";
import { assistantFingerprint } from "./topic-assistant.js";
import { recordAssistantReview } from "./scheduler-relay.js";
import { settleConversationTicketDeliveries } from "./workspace-workflow.js";
import { MainBrainStateDoc, saveMainBrainBinding, forgetMainBrainSession, writeDetachedAnswer, observationAccess } from "./main-brain-state.js";
import { authorityEpoch, contextAuthorityStamp, contextAuthorityStampInTx, memoryScopedHistory } from "./native-memory-scope.js";
import { assertQueuedProject, assertRelayAccess, ExpiredRelayError, isTicketWake, relayIsCurrent, ticketDependencies, visibleTurnEntries } from "./main-brain-relay.js";
import { usesOutOfBandStaticSoulChannel } from "./prompts/main-brain-acp.js";
import { ContentPublicationEntry } from "./ui-cards.js";

export { mergeMainBrainLiveOverlay, type MainBrainLiveOverlay } from "./main-brain-delta-sync.js";

const assertOngoing = (tx: D.Tx, cid: number, requestId?: string) =>
  assertOngoingWakeCurrent(tx, cid, requestId).catch(() => { throw new ExpiredRelayError(); });
const memoryChanged = () => new MainBrainScopeError("记忆权限已变更，请重新发送。");
async function assertTurnAuthority(tx: D.Tx, turn: ActiveTurn) {
  await turn.checkObservation?.(tx);
  if (authorityEpoch(await contextAuthorityStampInTx(tx, turn.conversationId), turn.nativeGrant) !== turn.authorityEpoch) throw memoryChanged();
}
export { MainBrainStateDoc };
type IdentityDocuments = Array<{ file: string; text: string }>;
export interface MainBrainRunnerDeps extends MainBrainPromptSource, Pick<MainBrainSettingsSlice, "getLivingSummary" | "getSkillBundlePaths" | "resolveEnabledMcpTools"> {
  memberConnectionScope?: () => string; runtimeArtifact?: string;
  openOutputs?: (turn: ActiveTurn, clearEpoch: number, projectId?: string) => ActiveTurn["output"];
  uiCards?: import("./ui-cards.js").KuloUiCards;
  envManager: Pick<EnvManager, "requestExternalAgent" | "getEnvDescriptor" | "listEnvs" | "localEnvId">
    & Partial<Pick<EnvManager, "onExternalAgentStreamDelta">>;
  getSettings: () => MainBrainSettingsSlice; ambientModel?: Pick<AmbientModelService, "status" | "completeDedicatedBackgroundJson">;
  listProjects?: () => Promise<P.ProjectView[]>; getIdentityDocuments?: (projectId?: string) => IdentityDocuments | Promise<IdentityDocuments>;
  getTopicMeta?: (topicId: string, conversationId: number) => Promise<MainBrainTopicMeta | undefined>;
  getPreferences?: (projectId?: string, query?: string) => Promise<string | undefined>;
  updateLivingSummary?: (input: LivingSummaryTurnInput) => Promise<void>;
  onLiveChange: (topicId: string, convId: number) => void;
  onConversationIdle?: (topicId: string, convId: number) => void;
  /** Optional hub-side handler for any main-brain permission that parked in `waiting` (e.g. older remote env). */
  resolvePermission?: (input: {
    envId: string; runId: string; conversationId: number; topicId: string;
    kind: P.ExternalAgentKind; posture: P.MainBrainPosture; permission: P.ExternalAgentPermission;
  }) => Promise<string | undefined>;
  redact?: (t: string) => string; pollIntervalMs?: number; pushPollIntervalMs?: number;
  /** Optional bounded per-turn context (e.g. `<recalled_memory>`); must self-bound time/size and resolve `undefined` when not applicable. */
  getTurnContext?: (input: import("./recall-observation.js").MainBrainTurnContextInput) => Promise<string | undefined>;
}

export class MainBrainAcpRunner {
  readonly #d: MainBrainRunnerDeps;
  readonly #queues = new Map<number, QueuedTurn[]>();
  readonly #draining = new Set<number>();
  readonly #active = new Map<number, ActiveTurn>();
  readonly #overlays: MainBrainLiveUpdates;
  readonly #epochs = new Map<number, number>();
  #closed = false;

  constructor(deps: MainBrainRunnerDeps) { this.#d = deps; this.#overlays = new MainBrainLiveUpdates(deps.onLiveChange); }
  static isActiveForSettings(s: { model?: Pick<P.ModelGatewayConfig, "mainBrain"> } | undefined) { return P.isMainBrainProviderId(s?.model?.mainBrain?.provider); }
  isActiveForSettings(s = this.#d.getSettings()) { return MainBrainAcpRunner.isActiveForSettings(s); }
  revalidateOutputs() { for (const a of this.#active.values()) a.output?.revalidate(); }
  isBusy(cid: number) { return this.#active.has(cid) || this.#draining.has(cid) || Boolean(this.#queues.get(cid)?.length); }
  hasBusyConversations() { return this.#active.size > 0 || this.#draining.size > 0 || [...this.#queues.values()].some(q => q.length > 0); }
  getProjectionRun(cid: number) { return { turnId: this.#overlays.get(cid)?.responseId, cancelled: this.#active.get(cid)?.cancelled }; }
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
      markBackgroundDispatch: (ticketId, announced) => {
        if (!expired() && !a.isWake) { a.dispatchedInput = inputId; a.dispatchedTicketId = ticketId; if (announced) a.announcedInput = inputId; }
      },
      markAssetPublished: () => { if (!expired()) a.assetPublished = true; },
      ...(a.scopedTools?.includes("kulo_evolve") && observationAccess(this.#d.harness, a, expired)),
      scopedTools: a.scopedTools, relayRequestId: a.relayRequestId, assistant: a.assistant, detached: a.detached, conversationId: a.conversationId, topicId: a.topicId, inputEntryIds: [...a.inputEntryIds],
      freshOwnerSession: !a.resumedSessionId, batchForeground: a.batchForeground, enabledTools: a.enabledTools, kuloWebFetchOnly: a.kuloWebFetchOnly,
      output: a.output, envId: a.envId, source: a.source, sourceDeviceId: a.source?.deviceId ?? a.sourceDeviceId,
      androidCalls: a.androidCalls ??= new Map(), supportsImages: a.capabilityHints?.imageInput !== false,
      markPrivateHealth: () => { a.privateHealth = true; a.output?.discard(); },
      assertScope: async () => {
        await a.assertScope?.();
        if (expired()) throw new MainBrainScopeError("本轮对话已结束。");
      },
    };
  }
  enqueueTurn(input: MainBrainEnqueueInput): { turnId: string; done: Promise<void> } {
    const turnId = input.requestId?.trim() || randomUUID();
    if (this.#closed) return { turnId, done: endExternal(this.#d.harness, input, "handoff_interrupted").then(() => {}) };
    const cid = input.conversationId;
    const { promise: done, resolve: resolveDone } = deferred();
    const item: QueuedTurn = { ...input, receivedAt: input.receivedAt ?? Date.now(), whenBusy: input.whenBusy ?? "steer", turnId, resolveDone };
    const a = this.#active.get(cid);
    // Automatic wakes & UI card action turns must never coalesce with natural user turns.
    if (item.whenBusy !== "followUp" && !item.voiceReply && !isAutoTurnItem(item) && a && !a.voiceReply && !a.isWake && !a.cancelled && !a.committing
        && !a.turnId.startsWith("kulo:")) {
      if (!a.dispatched) a.preLaunchSteers.push(item);
      else a.steerChain = a.steerChain.then(() => this.#steer(a, item));
      return { turnId, done };
    }
    const q = this.#queue(cid, [item]);
    const cur = this.#overlays.get(cid);
    this.#overlay(input.topicId, cid, {
      busy: true, responseId: !a?.cancelled && cur?.responseId ? cur.responseId : turnId,
      ...(!a?.cancelled && cur?.busy ? { streamingText: cur.streamingText, streamingThinking: cur.streamingThinking, activeTools: cur.activeTools } : {}),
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
    const cancelled = hadQ ? q!.splice(index, onlyRelay ? 1 : q!.length) : [];
    if (hadQ) {
      if (!q!.length) this.#queues.delete(cid);
    }
    if (a) {
      a.cancelled = true;
      a.output?.discard();
      if (onlyRelay) this.#queue(cid, [...a.preLaunchSteers.splice(0), ...a.deferredSteers.splice(0)], true);
      else cancelled.push(...a.preLaunchSteers.splice(0), ...a.deferredSteers.splice(0));
    }
    try {
      const handoffs = [...queuedHandoffs(cancelled), ...(a?.handoffs ?? [])];
      await endExternal(this.#d.harness, { conversationId: cid, handoffs }, this.#closed ? "external_result_unknown" : "aborted");
    } finally { cancelled.forEach(resolveAll); }
    if (a) {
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
    const entry = rec?.status === "done" && rec.entry != null ? await this.#d.harness.commit(tx => tx.entry(rec.entry!), ctx) : undefined;
    return this.enqueueTurn(compact({
      topicId: relay.topicId, conversationId: relay.conversationId, relayRequestId: relay.requestId,
      inputEntryId: entry ? Number(entry.id) : undefined, voiceReply: entry && voiceRouteForEntry(entry),
      promptText: relay.promptText, requestId: relay.requestId, whenBusy: "followUp" as const, receivedAt: relay.receivedAt,
    }));
  }
  async retryConversation(topicId: string, cid: number, ctx: Context = BG, onAdmit?: (tx: D.Tx) => Promise<void>): Promise<boolean> {
    const conv = this.#closed || this.isBusy(cid) ? undefined : await this.#conv(cid, ctx);
    if (!conv) return false;
    const next = await externalRetry(this.#d.harness, conv, topicId, ctx, { uploads: this.#d.uploads, redact: this.#redact, onAdmit,
      failure: this.#overlays.get(cid)?.runFailure?.reason });
    if (!next) return false;
    this.#overlays.delete(cid);
    this.enqueueTurn(next);
    return true;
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
    const turn = active?.turnId === patch.responseId ? active : this.#queues.get(cid)?.find(t => t.turnId === patch.responseId);
    if (turn?.voiceReply) Object.assign(overlay, { voiceDelegation: true, streamingText: "", streamingThinking: "", activeTools: [] });
    this.#overlays.publish(cid, { topic: tid, overlay, check: active?.assertScope ? () => active.assertScope!(true) : undefined }, imm);
  }
  #cancelRemote(envId: string, runId: string, a: ActiveTurn) {
    return cancelRemoteExternalRun((id, body) => this.#req(id, body), envId, runId, a);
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
    item: MainBrainEnqueueInput, caps?: MainBrainEffectiveCapabilityHints,
  ) {
    return prepareExternalPrompt(this.#d, envId, cid, envs, item, () => this.#nextEpoch(cid), this.#redact, this.#active.get(cid)?.assertScope, caps);
  }
  async #steer(a: ActiveTurn, item: QueuedTurn) {
    const discard = async () => {
      try { await endExternal(this.#d.harness, item, this.#closed ? "handoff_interrupted" : "aborted"); }
      finally { resolveAll(item); }
    };
    if (a.cancelled || this.#closed) return discard();
    const undoMeta = absorbMeta(a, item);
    try {
      assertQueuedProject(item.expectedProjectScope, a.projectScope);
      await a.assertScope?.();
      const { atts, prompt } = await this.#prep(a.envId, a.conversationId, this.#d.envManager.listEnvs(), item, a.capabilityHints);
      if (a.cancelled || this.#closed) return discard();
      await a.assertScope?.();
      await beginExternal(this.#d.harness, item);
      if (a.cancelled || this.#closed) return discard();
      await this.#req(a.envId, compact({ operation: "steer" as const, runId: a.runId, prompt, attachments: atts.length ? atts : undefined }));
      if (a.cancelled || this.#closed) return discard();
      a.handoffs!.push(...(item.handoffs ?? []));
      a.doneResolvers.push(item.resolveDone);
    } catch {
      undoMeta();
      if (a.cancelled || this.#closed) return discard();
      a.deferredSteers.push(item);
    }
  }
  async #persistBinding(
    cid: number, client: P.ExternalClientConnection, posture: P.MainBrainPosture,
    sessionId?: string, synced?: number, prev?: P.MainBrainSessionBinding,
    instructionState?: P.MainBrainInstructionDeliveryState, projectScope?: string, memoryScope?: string,
    pubWatermarks?: { consumedPublicationRefs?: string[]; consumedPublicationThroughEntryId?: number }, suppressReuse = false,
  ) {
    if (!sessionId) return;
    const active = this.#active.get(cid);
    const next: P.MainBrainSessionBinding = compact({
      assistant: active?.assistant, fingerprint: active?.fingerprint, assistantRevision: active?.detached ? prev?.assistantRevision : active?.assistantRevision,
      clientId: client.id, envId: client.envId, sessionId, syncedThroughEntryId: active?.detached ? prev?.syncedThroughEntryId : synced,
      consumedPublicationRefs: active?.detached ? prev?.consumedPublicationRefs : pubWatermarks?.consumedPublicationRefs,
      consumedPublicationThroughEntryId: active?.detached ? prev?.consumedPublicationThroughEntryId : pubWatermarks?.consumedPublicationThroughEntryId,
      toolSurfaceVersion: P.MAIN_BRAIN_TOOL_SURFACE_VERSION, posture, instructionState, projectScope, memoryScope, workspaceEpoch: active?.workspaceEpoch,
    });
    if (!active) throw memoryChanged();
    const prior = active.topicId === "root" && !active.detached ? undefined : prev;
    await saveMainBrainBinding(this.#d.harness, cid, prior, next, active.detached, active, tx => assertTurnAuthority(tx, active), suppressReuse || !!active.checkObservation);
  }
  async #handleFailure(a: ActiveTurn, item: QueuedTurn, error: unknown, settings: MainBrainSettingsSlice, failedClientId?: string, clientKind?: P.ExternalAgentKind, unverified = false) {
    const fb = await DS.generateMainBrainFallback({
      evidence: failureEvidence(a, unverified),
      error, userMessage: item.promptText, language: settings.presentation?.language, clientKind, ambientModel: this.#d.ambientModel,
      alternatives: DS.buildMainBrainFallbackAlternatives({
        externalClients: settings.externalClients, defaultProvider: settings.model.defaultProvider,
        defaultModel: settings.model.defaultModel, failedClientId, kind: clientKind, envLookup: (id) => this.#d.envManager.getEnvDescriptor(id),
      }),
      redact: this.#redact,
    });
    a.recovery = fb.recovery;
    const provider = clientKind ? P.mainBrainProviderId(clientKind) : settings.model.mainBrain?.provider;
    console.warn(`[KuloMainBrain] Turn failed (conv=${item.conversationId}, provider=${clientKind ?? "unknown"}, category=${fb.category})`);
    this.#overlay(item.topicId, item.conversationId, {
      busy: false, responseId: item.turnId, runFailure: compact({ reason: fb.reason, message: fb.message, provider, at: Date.now() }),
    }, true);
  }
  #speechHost(a: ActiveTurn) {
    return {
      harness: this.#d.harness, refresh: () => this.#d.onLiveChange(a.topicId, a.conversationId),
      voice: () => this.#d.getIdentityDocuments?.(a.projectScope),
    };
  }
  async #commitAssistant(
    a: ActiveTurn, text: string, suffix: string, usage: DS.MainBrainReplyUsage,
    consumeAttachTokens?: readonly PrivateAttachConsumeToken[],
    consumeMailboxTokens?: readonly DeferredMailboxConsumeToken[], draft?: SpeechAnswer["draft"],
  ) {
    const trimmed = (a.scopedTools?.includes("kulo_watch") ? visibleWorkspaceText(text) : text).trim(), cid = a.conversationId;
    const conv = trimmed ? await this.#conv(cid) : undefined;
    if (!conv) return;
    const data = compact({
      projectScope: a.projectScope ?? null, memoryScope: a.memoryScope, authorityEpoch: a.authorityEpoch, privateHealth: a.privateHealth || undefined, dispatchOnly: a.dispatchOnly,
      detachedReview: a.detached || undefined, relayRequestIds: a.relayIds.size ? [...a.relayIds] : undefined,
      wakeRequestId: a.relayRequestId, relayReceipt: a.relayReceipt, voiceReply: a.voiceReply ?? null, speech: draft?.speech, speechCount: draft ? draft.tail.length + 1 : undefined,
    });
    const admittedSubId = await this.#d.harness.commit(async (tx) => {
      await assertSpecialistTurn(tx, a);
      await assertTurnAuthority(tx, a);
      await assertRelayAccess(tx, cid, a.relayIds, true);
      await assertOngoing(tx, cid, a.relayRequestId);
      if (a.relayRequestId && suffix === a.turnId && isTicketWake(a.relayRequestId)) {
        await recordAssistantReview(tx, cid, a.relayRequestId, trimmed);
      }
      const requestId = `acp:${cid}:${suffix}`;
      const entry = { kind: D.AssistantEntry.kind,
        data: compact({ ...data, workspaceAuthor: a.workspaceAuthor, ...usage.data }) as unknown as D.JsonObject,
        model: [DS.buildMainBrainAssistantMessage(trimmed, usage.modelId, Date.now(), usage.provider, usage.tokenUsage)] };
      if (a.detached) {
        await writeDetachedAnswer(tx, cid, requestId, entry);
        return undefined;
      }
      if (this.#closed || this.#active.get(cid)?.cancelled) throw new MainBrainScopeError("本轮回复已结束。");
      const settle = await prepareExternalPublication(tx, a);
      return settle(await conv.admit(tx, { type: "write", requestId, entry }));
    }, BG);
    if (!a.detached && admittedSubId !== undefined && (draft || consumeAttachTokens?.length || consumeMailboxTokens?.length)) {
      const sub = await this.#d.harness.submission(admittedSubId, BG).catch(() => undefined);
      const st = await sub?.status(BG).catch(() => undefined);
      if (st?.status === "done" && st.entry !== undefined) {
        if (draft) publishAfterFirst(this.#speechHost(a), draft, st.entry);
        if (consumeAttachTokens?.length) await consumePrivateAttachNext(this.#d.harness, cid, consumeAttachTokens, BG).catch(() => {});
        if (consumeMailboxTokens?.length) await consumeDeferredMailbox(this.#d.harness, cid, consumeMailboxTokens, BG).catch(() => {});
      }
    }
    if (!a.detached && trimmed !== "[COORDINATOR_OK]") {
      await settleConversationTicketDeliveries(this.#d.harness, cid, BG).catch(() => {});
    }
  }
  #commitCarried(item: QueuedTurn, a: ActiveTurn) {
    if (!item.carriedText || !item.carriedUsage) return;
    return this.#commitAssistant({ ...a, inputEntryIds: item.carriedInputEntryIds ?? [], handoffs: item.carriedHandoffs },
      item.carriedText, `${item.turnId}:carried`, item.carriedUsage).catch(() => console.warn("[KuloMainBrain] Prior response was not committed"));
  }
  async #executeTurn(item: QueuedTurn) {
    const { topicId: tid, conversationId: cid } = item, { envManager: envMgr, harness } = this.#d;
    const origCoalesced = item.coalescedItems ? [...item.coalescedItems] : [];
    const absorbedSteers: QueuedTurn[] = [];
    const items = [item, ...origCoalesced];
    const entryIds = turnInputs(items);
    const { promise: finished, resolve: resolveFinished } = deferred();
    const a: ActiveTurn = {
      voiceReply: item.voiceReply, turnId: item.turnId, turnToken: randomUUID().replace(/-/g, ""), topicId: tid, conversationId: cid, envId: "", runId: "",
      handoffs: queuedHandoffs([item]), inputEntryIds: entryIds, ...pickTurnSourceFields(items),
      privateHealth: Boolean(item.carriedPrivateHealth), cancelled: false, dispatched: false, committing: false,
      relayIds: new Set(), relayRequestId: item.relayRequestId, isWake: Boolean(item.relayRequestId), preLaunchSteers: [], steerChain: Promise.resolve(), deferredSteers: [],
      doneResolvers: [...(item.carriedDoneResolvers ?? []), ...items.map((s) => s.resolveDone)], finished, resolveFinished,
    };
    this.#active.set(cid, a);
    let handedOff = false, submitted = false, hadRunText = false, turnPrepared = false, prevSessionId: string | undefined;
    let unverifiedEffects = false, failed = false;
    let selectedId: string | undefined, selectedKind: P.ExternalAgentKind | undefined, unsubDelta: (() => void) | undefined;
    const settings = this.#d.getSettings(), stopped = () => a.cancelled || this.#closed;
    let mb = settings.model.mainBrain;
    try {
      await beginExternal(harness, a);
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
      if (!mb || !requestedKind) { failed = true; return this.#clearOverlay(tid, cid); }
      selectedKind = requestedKind;
      const scope = await readMainBrainScope(this.#d, tid, cid);
      const { topicMeta, projects, project, projectScope } = scope;
      a.projectScope = projectScope;
      a.workspaceEpoch = project ? project.workspaceEpoch ?? 0 : undefined;
      a.memoryScope = route.memoryScope;
      a.nativeGrant = scope.grant;
      a.authorityEpoch = authorityEpoch(route.authority, scope.grant);
      const carried = item.carriedScope;
      if (carried) {
        if (carried.authorityEpoch !== a.authorityEpoch || carried.memory !== a.memoryScope || carried.project !== projectScope) throw memoryChanged();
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
      if (project && !client) throw new MainBrainScopeError("目录所在设备上的 AI 暂不可用，请检查设备连接和 AI 设置。");
      if (!client) {
        failed = true;
        await this.#commitCarried(item, a);
        const msg = requestedKind === "antigravity"
          ? "no_online_antigravity: 没有在线的 Antigravity 客户端"
          : `offline: 没有在线的 ${P.EXTERNAL_CLIENT_KIND_LABELS[requestedKind] ?? requestedKind} 客户端`;
        return await this.#handleFailure(a, item, new Error(msg), settings, undefined, requestedKind);
      }
      selectedId = client.id;
      a.verifying = client.kind === "codex";
      const thinkingLevel = mb.thinkingLevel ?? "medium";
      a.assistant = { defaultModel: "", thinkingLevel, mainBrain: { ...mb, thinkingLevel, clientId: client.id } };
      const chosen = mb;
      const workspace = mainBrainWorkspace(scope, isFederated, envMgr.getEnvDescriptor(client.envId), envMgr.localEnvId);
      // Scoped native sessions can retain a tool response outside Durable.
      // A changed connector grant requires a fresh session, including after restart.
      const memberConnections = profile.scoped ? this.#d.memberConnectionScope : undefined;
      const access = memberConnections?.();
      a.assertScope = async (finishing = false) => {
        if (access !== memberConnections?.()) throw new MainBrainScopeError("成员连接授权已变化。");
        const cfg = this.#d.getSettings();
        assertPinnedChatClient(route.pinned ? { model: { mainBrain: chosen }, externalClients: cfg.externalClients } : cfg, chosen, client);
        await assertMainBrainScopeCurrent(this.#d, tid, cid, scope, isFederated, () => envMgr.getEnvDescriptor(client.envId), envMgr.localEnvId);
        await assertSpecialistTurn(harness, a);
        if (authorityEpoch(await contextAuthorityStamp(harness, BG, cid), scope.grant) !== a.authorityEpoch) throw memoryChanged();
        if (a.relayIds.size || wakeId?.startsWith("kulo:main-checkin:")) await harness.commit(async tx => {
          await assertRelayAccess(tx, cid, a.relayIds, finishing);
          await assertOngoing(tx, cid, wakeId);
        }, BG);
        if (stopped()) throw new MainBrainScopeError("已停止。");
      };
      if (stopped()) return;
      const resolveMcpFn = this.#d.resolveEnabledMcpTools ?? settings.resolveEnabledMcpTools;
      const { enabledMcpTools, kuloWebFetchOnly } = mainBrainToolSurface(resolveMcpFn, client, posture,
        envMgr.getEnvDescriptor(client.envId)?.capabilities, profile.scoped, !!projects.length, profile.toolTopic, profile.author?.id);
      a.kuloWebFetchOnly = kuloWebFetchOnly;
      a.enabledTools = enabledMcpTools;
      if (profile.scoped) a.scopedTools = enabledMcpTools;
      const safeSkillBundles = profile.scoped ? [] : await mainSkillBundles(this.#d, settings, client.kind);
      const trust = `${settings.executor?.executionTrustMode ?? ""}:${settings.executionTrustModeRevision ?? 0}`;
      a.fingerprint = assistantFingerprint(client, mb, enabledMcpTools, safeSkillBundles, profile.binding ? trust + profile.binding : trust);
      const runtimeBinding = DS.shortPromptHash(JSON.stringify([a.fingerprint, posture, P.MAIN_BRAIN_TOOL_SURFACE_VERSION, kuloWebFetchOnly,
        client.capabilityHints?.nativeWebSearch, client.capabilityHints?.nativeBrowser, ...(access ? [access] : [])]));
      const convWatermarkMatches = !route.watermarks
        || (route.watermarks.projectScope === projectScope && route.watermarks.memoryScope === a.memoryScope);
      const sameClient = !item.forceNewSession && convWatermarkMatches && canReuseMainBrainSession(prev, a, client, posture, runtimeBinding);
      const restore = mainBrainRestoreContext(!!scope.grant, projects, workspace.workspaceEpoch, sameClient);
      const wmSource = !a.detached && route.watermarks
        ? (route.watermarks.projectScope === projectScope && route.watermarks.memoryScope === a.memoryScope ? route.watermarks : undefined)
        : (prev && prev.projectScope === projectScope && prev.memoryScope === a.memoryScope ? prev : undefined);
      const sameScope = Boolean(wmSource);
      const effPrevSynced = sameClient ? prev?.syncedThroughEntryId : wmSource?.syncedThroughEntryId;
      const effPrevPubThrough = sameClient ? prev?.consumedPublicationThroughEntryId : wmSource?.consumedPublicationThroughEntryId;
      const effPrevPubRefs = sameClient ? (prev?.consumedPublicationRefs ?? []) : (wmSource?.consumedPublicationRefs ?? []);
      a.resumedSessionId = prevSessionId = sameClient ? prev?.sessionId : undefined;
      a.envId = client.envId; a.capabilityHints = applyPiNativeMediaPatchCapabilities(client.kind, mb.modelId, client.capabilityHints);
      a.runId = `mb-${randomUUID().replace(/-/g, "").slice(0, 24)}`;
      const getLivingSummaryFn = this.#d.getLivingSummary ?? settings.getLivingSummary;

      let runReady = false;
      const pendingDeltas: P.ExternalAgentStreamDelta[] = [];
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
      const deliverySnap = !a.detached ? await harness.snapshot(ProactiveDeliveryDoc, BG).catch(() => undefined) : undefined;
      const oooKey = sameClient && prevSessionId ? `${cid}:${prevSessionId}` : undefined;
      const prevOooIds = oooKey ? (deliverySnap?.outOfOrderSyncedInputs?.[oooKey] ?? []) : [];
      const loadDelta = async () => {
        const conv = await this.#conv(cid);
        if (!conv || a.detached) {
          return {
            deltaPrefix: "", replayedPublicationRefs: [] as string[], hasPrivateHealth: false,
            scannedThroughEntryId: undefined as number | undefined,
            contiguousPubScannedThroughId: undefined as number | undefined,
            verifiedNoForegroundThroughId: undefined as number | undefined,
            firstSkippedUserId: undefined as number | undefined,
            firstSkippedPublicationId: undefined as number | undefined,
            fallbackInputEntryId: undefined as number | undefined,
            highestReplayedEntryId: undefined as number | undefined,
          };
        }
        const tail = !sameClient || !effPrevSynced;
        const consumedPubRefsSet = new Set(effPrevPubRefs);
        const isOwnAcpAsst = (e: D.EntryRecord) =>
          D.AssistantEntry.is(e) && P.isMainBrainProviderId((e.model?.[0] as { provider?: unknown } | undefined)?.provider);
        const {
          pageEntries, scannedThroughEntryId, contiguousPubScannedThroughId, verifiedNoForegroundThroughId,
          unscannedForegroundMinId, unscannedPublicationMinId,
        } = await scanMainBrainDeltaEntries({
          conv, cid, tail, sameClient, prev, watermarks: wmSource, projectScope, memoryScope: a.memoryScope,
          inputEntryIds: a.inputEntryIds, consumedPubRefsSet,
          isPublicationEntry: (e) => ContentPublicationEntry.is(e),
          isOwnMainBrainAssistantEntry: isOwnAcpAsst,
          applyMemoryScope: memoryScopedHistory, ctx: BG,
        });
        const delta = DS.buildMainBrainDeltaContext({
          conversationId: cid, scoped: profile.scoped,
          consumedPublicationRefs: consumedPubRefsSet,
          alreadyConsumedEntryIds: prevOooIds.length ? new Set(prevOooIds) : undefined,
          prevSyncedThroughEntryId: effPrevSynced,
          prevConsumedPubThroughEntryId: effPrevPubThrough,
          unscannedForegroundMinId,
          unscannedPublicationMinId,
          handover: profile.scoped || route.revision !== (prev?.assistantRevision ?? 0) || (!sameClient && !!prev?.assistant),
          orderedEntries: await visibleTurnEntries(harness, cid, pageEntries, projectScope, a.authorityEpoch), excludeEntryIds: new Set(a.inputEntryIds),
          onReplay: (e) => { for (const id of ticketDependencies(e)) a.relayIds.add(id); },
          queuedInputEntryIds: queuedIds, resetSession: !sameClient, envs, uploads: this.#d.uploads, redact: this.#redact, projectScope: projectScope ?? null,
        });
        if (!sameClient && route.pending && route.pending.length) {
          delta.deltaPrefix += "\n尚未完成的任务（由原负责人继续处理）：" + route.pending.join("、");
        }
        // Contiguously scanned range without any unkept foreground entry advances foreground cursor across 1,024+ pubs (MF-11).
        const effVerifiedNoFg = scannedThroughEntryId !== undefined && (!delta.firstSkippedUserId || scannedThroughEntryId < delta.firstSkippedUserId)
          ? Math.max(verifiedNoForegroundThroughId ?? 0, scannedThroughEntryId)
          : verifiedNoForegroundThroughId;
        return { ...delta, scannedThroughEntryId, contiguousPubScannedThroughId, verifiedNoForegroundThroughId: effVerifiedNoFg || undefined };
      };
      const query = items.map((s) => DS.stripVoiceDelegationScaffolding(s.promptText)).filter(Boolean).join("\n");
      const [convCtx, prefs, turnContext, ...prepped] = await Promise.all([
        loadDelta(),
        !a.detached && !profile.scoped ? this.#d.getPreferences?.(topicMeta?.projectId, query) : undefined,
        !a.detached && !profile.scoped ? this.#d.getTurnContext?.(externalRecallInput(a)).catch(() => undefined) : undefined,
        ...items.map((s) => this.#prep(client.envId, cid, envs, s, a.capabilityHints)),
      ]);
      if (stopped()) return;
      if (convCtx.hasPrivateHealth) a.privateHealth = true;
      if (!a.inputEntryIds.length && convCtx.fallbackInputEntryId !== undefined) a.inputEntryIds.push(convCtx.fallbackInputEntryId);
      const attachments = prepped.flatMap((p) => p.atts), promptParts = prepped.map((p) => p.prompt);
      const steerTexts: string[] = [];
      while (a.preLaunchSteers.length && !stopped()) {
        const s = a.preLaunchSteers.shift()!;
        absorbMeta(a, s);
        a.handoffs!.push(...(s.handoffs ?? []));
        absorbedSteers.push(s);
        a.doneResolvers.push(s.resolveDone);
        await beginExternal(harness, s);
        steerTexts.push(s.promptText);
        assertQueuedProject(s.expectedProjectScope, projectScope);
        const p = await this.#prep(client.envId, cid, envs, s, a.capabilityHints);
        attachments.push(...p.atts);
        promptParts.push(p.prompt);
      }
      if (stopped()) return;
      const hasAutoTurnMeta = a.detached || a.isWake || [...items, ...absorbedSteers].some(isAutoTurnItem);
      const turnNatural = hasAutoTurnMeta || !a.inputEntryIds.length ? undefined :
        await prepareAcpNaturalTurn({
          cid, inputEntryIds: a.inputEntryIds, projectScope: projectScope ?? null, scoped: profile.scoped,
          authorId: profile.author?.id || "kulo", redact: this.#redact, harness,
        });
      if (turnNatural) a.batchForeground = true;
      turnPrepared = true;
      const pendingAttach = turnNatural?.pendingAttach ?? { ids: [] as string[], tokens: [] as PrivateAttachConsumeToken[], block: "" };
      const pendingMailbox = turnNatural?.pendingMailbox ?? { tokens: [] as DeferredMailboxConsumeToken[], block: "" };
      const reanchor = DS.shouldReanchorMainBrainInstructions(prev?.instructionState, sameClient, Boolean(prevSessionId));
      const readSummary = reanchor || client.kind === "antigravity" || client.kind === "pi";
      const livingSummary = !profile.scoped && !a.detached && readSummary && getLivingSummaryFn
        ? await getLivingSummaryFn(topicMeta?.projectId, query)
        : undefined;
      if (stopped()) return;
      const preferences = prefs?.trim() ? this.#redact(prefs.trim()) : undefined;
      const preferencesHash = preferences ? DS.shortPromptHash(preferences) : undefined;
      const cleanLivingSummary = livingSummary?.trim() ? this.#redact(livingSummary.trim()) : undefined;
      const globalDocs = profile.scoped ? [] : await this.#d.getIdentityDocuments?.(topicMeta?.projectId);
      const identityDocuments = [...(globalDocs ?? []), ...profile.docs];
      if (stopped()) return;
      const promptCtx = {
        conversationId: cid, historyEnabled: route.historyEnabled, speech: tid === "root" && !profile.scoped,
        agentName: profile.author?.name ?? settings.presentation?.agentName, userName: settings.presentation?.userName, language: settings.presentation?.language,
        kind: client.kind, posture, enabledMcpTools, kuloWebFetchOnly, identityDocuments, envs: profile.scoped ? [] : envs, localEnvId: envMgr.localEnvId,
        nativeWebSearch: client.capabilityHints?.nativeWebSearch, nativeBrowser: client.capabilityHints?.nativeBrowser,
        executionTrustMode: P.resolveEffectiveExecutionMode({ hubTrustMode: settings.executor?.executionTrustMode ?? "sandboxed",
          descriptor: envMgr.getEnvDescriptor(client.envId), isLocal: client.envId === envMgr.localEnvId }),
        projects, workspaceMemberId: profile.author?.id, scoped: profile.scoped,
        topicProjectId: topicMeta?.projectId, topicTargetDeviceId: topicMeta?.targetDeviceId, redact: this.#redact,
      };
      const { staticPrompt, staticHash, bindingHash, identityHash, sessionSeed, contextDelta, livingSummaryHash } = DS.planMainBrainTurnInstructions({
        promptCtx, reanchor, prev: sameClient ? prev?.instructionState : undefined, preferences, preferencesHash, livingSummary: cleanLivingSummary,
        separateStaticChannel: usesOutOfBandStaticSoulChannel(client.kind, posture),
        extraInlineChars: DS.estimateMainBrainSkillIndexChars(safeSkillBundles, enabledMcpTools),
      });
      await a.assertScope();
      a.runEpoch = this.#nextEpoch(cid);
      if (turnNatural && !a.privateHealth && !pendingAttach.block && !pendingMailbox.block && !turnContext && !carried
        && enabledMcpTools.includes("kulo_tool_output_read")) {
        a.output = this.#d.openOutputs?.(a, route.authority.clearTargetEpoch, topicMeta?.projectId);
      }
      // An in-flight native transcript may already contain unpublished text if
      // the process exits. Keep the delivery watermarks and pin it again only
      // after an ordinary answer commits.
      if (prevSessionId && tid === "root" && turnNatural && !a.detached) {
        await harness.commit(tx => forgetMainBrainSession(tx, cid, prevSessionId!), BG);
      }
      const feedback = turnNatural && !a.privateHealth && !a.relayIds.size && promptCtx.speech && enabledMcpTools.includes("kulo_schedule")
        ? feedbackGuide(steerTexts.at(-1) ?? items.at(-1)?.promptText ?? "", "acp") : undefined;
      a.modelObservation = externalObservation(mb.provider, mb.modelId, mb.thinkingLevel, this.#d.runtimeArtifact);
      // A missing launch receipt cannot distinguish a lost request from a
      // lost acknowledgement. Require the remote result before replaying.
      unverifiedEffects = true;
      const launch = compact({
        operation: "run" as const, binding: DS.clientToExternalBinding(client), taskId: `main-brain-conv-${cid}`,
        runEpoch: a.runEpoch, requestId: a.runId, prompt: [convCtx.deltaPrefix, pendingAttach.block, pendingMailbox.block, turnContext, restore.prompt, feedback, ...promptParts].filter(Boolean).join("\n\n"),
        ...workspace, readOnly: !isFederated, allowSubagents: false, modelId: mb.modelId, thinkingLevel: mb.thinkingLevel,
        modelRequirement: client.kind === "codex" ? { modelId: mb.modelId, version: client.version!, accountRef: client.accountRef! } : undefined,
        sessionId: prevSessionId, attachments: attachments.length ? attachments : undefined, timeoutMs: P.MODEL_TIMEOUTS.totalMs,
        ...(safeSkillBundles.length ? { skillBundlePaths: safeSkillBundles } : {}),
        enabledMcpTools, kuloWebFetchOnly,
        mainBrain: compact({
          mode: "main_brain" as const, conversationId: cid, turnToken: a.turnToken, ...route.nativeIdentity,
          posture, warmSession: restore.warmSession,
          ...(safeSkillBundles.length ? { skillBundlePaths: safeSkillBundles } : {}),
          enabledMcpTools,
          staticPrompt, ...(sessionSeed ? { sessionSeed } : {}), ...(contextDelta ? { contextDelta } : {}),
          reanchorInstructions: reanchor,
        }),
      });
      const startRes = await this.#req(client.envId, launch);
      if (startRes.type !== "run") throw new Error("Unexpected external agent response for main brain");
      a.dispatched = true;
      if (stopped()) await this.#cancelRemote(client.envId, a.runId, a);
      for (const s of a.preLaunchSteers.splice(0)) a.steerChain = a.steerChain.then(() => this.#steer(a, s));
      const joinCarried = (t: string) => (item.carriedText ? [item.carriedText, t].filter(Boolean).join("\n\n") : t);
      const stream = createExternalRunStreamController({
        initialRun: startRes.run, active: a, client, chosenModelId: chosen.modelId, turnId: item.turnId,
        joinCarried: t => joinCarried(holdsSpeechPrefix(t) ? "" : t), redact: this.#redact,
        isEnvOffline: () => envMgr.getEnvDescriptor(client.envId)?.online === false,
        pollIntervalMs: this.#d.pollIntervalMs, pushPollIntervalMs: this.#d.pushPollIntervalMs,
        publishOverlay: (patch, imm) => this.#overlay(tid, cid, patch, imm),
      });
      submitted = stream.submitted;
      applyDelta = (delta) => {
        stream.applyDelta(delta);
        if (stream.submitted) submitted = true;
      };
      const handledPerms = new Set<string>();
      const resolvePendingPerms = (snap: P.ExternalAgentRun) => resolveExternalTurnPermissions({
        snap, stream, handledPerms, active: a, isActiveTurn: () => this.#active.get(cid) === a, stopped,
        client, chosenModelId: chosen.modelId, posture, uiCards: this.#d.uiCards, envMgr,
        resolvePermission: this.#d.resolvePermission, cancelRemote: () => this.#cancelRemote(client.envId, a.runId, a),
      });
      stream.apply(stream.run);
      submitted = stream.submitted;
      if (stream.run.permissions.length || stream.run.clarifications?.length) await resolvePendingPerms(stream.run);
      runReady = true;
      for (const d of pendingDeltas.splice(0).sort((x, y) => x.sequence - y.sequence)) applyDelta(d);
      let pollErrs = 0;
      while ((!DS.isTerminalExternalRunState(stream.run.state) || stream.needReconcile) && !stopped()) {
        if (!stream.needReconcile) await waitForNextPoll(a, stream.pollMs(pollErrs));
        if (stopped()) break;
        if (DS.isTerminalExternalRunState(stream.run.state) && !stream.needReconcile) break;
        try {
          const preSeq = stream.lastSeq, preState = stream.run.state, preTextLen = stream.run.text.length, wasReconcile = stream.needReconcile;
          const insp = await this.#req(client.envId, { operation: "inspect", runId: a.runId, afterSequence: stream.lastSeq });
          pollErrs = 0;
          stream.needReconcile = false;
          if (insp.type !== "run") break;
          await a.assertScope(true);
          // An inspect started by a sequence gap can arrive after pushes already filled it.
          if (!a.verifying && insp.run.nextSequence <= stream.lastSeq && !DS.isTerminalExternalRunState(insp.run.state) && !insp.run.clarifications?.length) {
            if (client.kind === "codex") verifyCodexRun(insp.run, a, chosen.modelId, false);
            continue;
          }
          stream.run = insp.run;
          stream.apply(stream.run);
          submitted = stream.submitted;
          if (stream.run.permissions.length || stream.run.clarifications?.length) await resolvePendingPerms(stream.run);
          if (!wasReconcile && stream.receivedPush && (stream.lastSeq > preSeq || stream.run.state !== preState || stream.run.text.length !== preTextLen)) {
            stream.pushStalled = true;
          }
          stream.drainOooDeltas();
          if (stream.submitted) submitted = true;
        } catch (err) {
          if (stopped()) break;
          if (err instanceof MainBrainScopeError || ++pollErrs >= 3) throw err;
        }
      }
      const run = stream.run;
      a.committing = true;
      submitted = submitted || stream.submitted;
      if (run.state === "uncertain" || run.state === "failed") a.failedRun = observeFailedRun(a, run, submitted);
      unverifiedEffects = a.dispatchedInput !== undefined || !!a.assetPublished ||
        (a.failedRun ? a.failedRun.receipt === "unconfirmed" : run.state !== "completed" || !!a.sawTool);
      let sp: Promise<void> | undefined;
      while (a.steerChain !== sp) await (sp = a.steerChain);
      const syncedId = computeNextSyncedEntryId({
        sameClient, sameScope, isWake: a.isWake, prevSyncedThroughEntryId: effPrevSynced, inputEntryIds: a.inputEntryIds,
        fallbackInputEntryId: convCtx.fallbackInputEntryId, highestReplayedEntryId: convCtx.highestReplayedEntryId,
        verifiedNoForegroundThroughId: convCtx.verifiedNoForegroundThroughId,
        firstSkippedUserId: convCtx.firstSkippedUserId,
      });
      const pubWatermarks = computeNextConsumedPublications({
        sameClient, sameScope, conversationId: cid, isWake: a.isWake, inputEntryIds: a.inputEntryIds,
        prevRefs: effPrevPubRefs, prevThroughEntryId: effPrevPubThrough,
        replayedRefs: convCtx.replayedPublicationRefs,
        scannedThroughEntryId: convCtx.contiguousPubScannedThroughId,
        firstSkippedPublicationId: convCtx.firstSkippedPublicationId,
        wakeRefFn: wakeConsumptionRef,
      });
      const syncOutOfOrderInputs = async (effSessionId?: string) => {
        if (a.detached || !effSessionId) return;
        const sk = `${cid}:${effSessionId}`;
        const nextOoo = syncedId !== undefined
          ? [...new Set([...prevOooIds, ...(!a.isWake ? a.inputEntryIds : [])])].filter((id) => id > syncedId).slice(-64)
          : [];
        if (!nextOoo.length && !prevOooIds.length) return;
        await harness.commit(async (tx) => {
          const doc = await tx.doc(ProactiveDeliveryDoc);
          ensureProactiveDeliveryState(doc);
          if (nextOoo.length) {
            doc.outOfOrderSyncedInputs ??= {};
            doc.outOfOrderSyncedInputs[sk] = nextOoo;
          } else if (doc.outOfOrderSyncedInputs?.[sk]) {
            delete doc.outOfOrderSyncedInputs[sk];
          }
        }, BG).catch(() => {});
      };
      const nextInstrState = (crSnap?: P.ExternalAgentRun) => DS.advanceMainBrainInstructionState({
        prev: prev?.instructionState, sameClient, reanchored: reanchor, staticHash, bindingHash, identityHash, preferencesHash,
        livingSummaryHash, runtimeBinding, authorityEpoch: a.authorityEpoch,
        compacted: Boolean(crSnap?.compacted || run.compacted),
        usedTokens: (crSnap?.contextUsage ?? run.contextUsage)?.usedTokens,
        conversationId: cid,
      });
      if (stopped() || run.state === "cancelled") {
        if (a.cancelling) await a.cancelling.catch(() => {});
        const cr = a.cancelSnapshot ?? run;
        if (submitted || DS.wasMainBrainRunSubmitted(cr)) {
          const effSid = cr.sessionId || run.sessionId || prevSessionId;
          const unsafe = !!cr.text && holdsSpeechPrefix(cr.text) || !!run.text && holdsSpeechPrefix(run.text);
          await this.#persistBinding(cid, client, posture, effSid, syncedId, prev, nextInstrState(cr), projectScope, a.memoryScope, pubWatermarks, unsafe).catch(() => {});
          await syncOutOfOrderInputs(effSid);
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
      const raw = this.#redact(run.text).trim();
      const declared = declaresSpeech(raw);
      const safe = !declared ? raw : a.deferredSteers.length ? "" : item.carriedText ? parseSpeech(raw, false).first : raw;
      let combined = joinCarried(safe).trim();
      if (!combined && !a.deferredSteers.length) {
        combined = DS.backgroundDispatchReceipt(run.events, settings.presentation?.language, a.dispatchedInput, a.inputEntryIds.at(-1), a.announcedInput);
        a.dispatchOnly = true;
      }
      const sessionId = run.sessionId || prevSessionId;
      const ownRun = run.id === a.runId && run.runEpoch === a.runEpoch && run.taskId === `main-brain-conv-${cid}`;
      if (ownRun && run.confirmedModelId) a.modelObservation.clientConfirmed = run.confirmedModelId === mb.modelId ? "matched" : "different";
      const usage = DS.mainBrainReplyUsage(client, envMgr.getEnvDescriptor(client.envId)?.name, mb.modelId, ownRun ? run.tokenUsage : undefined, item.carriedUsage, ownRun ? run.contextUsage : undefined);
      if (a.checkObservation && a.deferredSteers.length) this.#queue(cid, a.deferredSteers.splice(0), true);
      if (a.deferredSteers.length) {
        await this.#persistBinding(cid, client, posture, sessionId, syncedId, prev, nextInstrState(), projectScope, a.memoryScope, pubWatermarks, declared);
        await syncOutOfOrderInputs(sessionId);
        const [first, ...rest] = a.deferredSteers.splice(0);
        const q = this.#queue(cid, [compact({
          ...first!, carriedText: combined, carriedUsage: usage, carriedInputEntryIds: [...a.inputEntryIds], carriedHandoffs: a.handoffs,
          carriedScope: { authorityEpoch: a.authorityEpoch, memory: a.memoryScope, project: a.projectScope, relayIds: [...a.relayIds] },
          carriedPrivateHealth: a.privateHealth, carriedDoneResolvers: [...a.doneResolvers], coalescedItems: rest.length ? rest : undefined,
        })], true);
        handedOff = true;
        return this.#overlay(tid, cid, { busy: true, responseId: item.turnId, streamingText: combined, queuedCount: Math.max(0, q.length - 1) }, true);
      }
      unsubDelta?.(); unsubDelta = undefined;
      combined = await checkedNativeAnswer(this.#d, a, combined);
      const answer = declared && declaresSpeech(combined)
        ? await prepareSpeech(this.#speechHost(a), cid, a.inputEntryIds, combined, tid === "root" && !!turnNatural
          && !profile.scoped && !a.voiceReply && !a.privateHealth && !a.relayIds.size && !item.carriedText && !attachments.length
          && !pendingAttach.block && !pendingMailbox.block && !run.events.some(e => e.type === "tool") && !run.permissions.length)
        : { text: combined };
      combined = answer.text;
      if (ownRun && !item.carriedUsage && !item.carriedText) a.relayReceipt = externalReviewReceipt(a, launch);
      await this.#commitAssistant(a, combined, item.turnId, usage, pendingAttach.tokens, pendingMailbox.tokens, answer.draft);
      if (combined && !a.privateHealth && !stopped()) await a.output?.finish();
      await this.#persistBinding(cid, client, posture, sessionId, syncedId, prev, nextInstrState(), projectScope, a.memoryScope, pubWatermarks, declared);
      await syncOutOfOrderInputs(sessionId);
      const summaryAnswer = voiceSummaryAnswer(combined, a.voiceReply);
      if (!profile.scoped && summaryAnswer && this.#d.updateLivingSummary && (turnNatural || (!hasAutoTurnMeta && !a.inputEntryIds.length)) && !a.relayIds.size && !items.some((s) => s.relayRequestId)) {
        const userSummaryText = [...items.map((s) => s.promptText), ...steerTexts].map(DS.stripVoiceDelegationScaffolding).filter(Boolean).join("\n");
        void this.#d.updateLivingSummary({
          conversationId: cid, inputEntryIds: [...a.inputEntryIds],
          assertAccess: a.assertScope, projectId: topicMeta?.projectId, userText: userSummaryText, assistantText: summaryAnswer, privateHealth: a.privateHealth,
        }).catch(() => {});
      }
      await Promise.resolve();
      await Promise.resolve();
      const nextQ = this.#queues.get(cid)?.[0];
      if (!nextQ) this.#clearOverlay(tid, cid);
      else this.#overlay(tid, cid, { busy: true, responseId: nextQ.turnId, queuedCount: Math.max(0, this.#qLen(cid) - 1) }, true);
    } catch (error) {
      if (!stopped()) {
        failed = true;
        if (error instanceof MainBrainScopeError || error instanceof KuloHttpError) {
          if (a.dispatched && !a.cancelling) a.cancelling = this.#cancelRemote(a.envId, a.runId, a);
          if (a.deferredSteers.length) this.#queue(cid, a.deferredSteers.splice(0), true);
          if (a.dispatched && prevSessionId) await harness.commit(async (tx) => {
            await forgetMainBrainSession(tx, cid, prevSessionId!);
          }, BG).catch(() => console.warn("Unable to invalidate an expired session."));
          if (error instanceof ExpiredRelayError && item.relayRequestId) return this.#clearOverlay(tid, cid);
          return this.#overlay(tid, cid, { busy: false, responseId: item.turnId, runFailure: { message: this.#redact(error.message), at: Date.now() } }, true);
        }
        if (turnPrepared && !unverifiedEffects && !item.forceNewSession && prevSessionId && !submitted && !hadRunText && DS.isStaleMainBrainSessionError(error)) {
          console.warn(`[KuloMainBrain] Stale session for conv=${cid}; retrying with fresh session`);
          const extra = [...origCoalesced, ...absorbedSteers, ...a.deferredSteers.splice(0)];
          this.#queue(cid, [compact({ ...item, forceNewSession: true, coalescedItems: extra.length ? extra : undefined })], true);
          handedOff = true;
          return;
        }
        await this.#commitCarried(item, a);
        if (a.deferredSteers.length) this.#queue(cid, a.deferredSteers.splice(0), true);
        await this.#handleFailure(a, item, error, settings, selectedId, selectedKind, unverifiedEffects);
      }
    } finally {
      a.output?.discard();
      unsubDelta?.();
      a.wakePoll = undefined;
      if (this.#active.get(cid) === a) this.#active.delete(cid);
      if (!handedOff) {
        const notice = await closeExternalTurn(harness, a, this.#closed, unverifiedEffects, failed);
        const overlay = this.#overlays.get(cid);
        if (notice && overlay?.responseId === a.turnId && overlay.runFailure) {
          this.#overlay(tid, cid, { ...overlay, runFailure: { ...overlay.runFailure, ...notice } }, true);
        }
        if (this.#overlays.get(cid)?.busy && (!this.#qLen(cid) || this.#closed)) this.#clearOverlay(tid, cid);
        a.doneResolvers.forEach((r) => r());
        drainSteers(a);
      }
      a.resolveFinished();
      if (a.runId && this.#d.uiCards) await clearNativeInputs(this.#d.uiCards, a.runId);
    }
  }
}
