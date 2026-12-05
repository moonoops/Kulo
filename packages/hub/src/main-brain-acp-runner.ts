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
  type ExternalClientConnection, type IdentityFile,
  type MainBrainConfig, type MainBrainSessionBinding, type ModelGatewayConfig,
  type ProjectView, type RolePreset,
} from "@kulo/protocol";
import type { AmbientModelService } from "./ambient-model-service.js";
import type { ChatMessageSource } from "./chat-submissions.js";
import { buildMainBrainAttachmentPromptContext, type MainBrainUploadReader } from "./main-brain-attachments.js";
import {
  buildMainBrainAssistantMessage,
  buildMainBrainDeltaContext,
  buildMainBrainFallbackAlternatives,
  clientToExternalBinding,
  extractMainBrainEntryPlainText,
  isTerminalExternalRunState,
  mergeMainBrainLiveOverlay,
  selectMainBrainAntigravityClient,
  wasMainBrainRunSubmitted,
  type MainBrainLiveOverlay,
} from "./main-brain-delta-sync.js";
import { generateMainBrainFallback } from "./main-brain-fallback.js";
import {
  buildMainBrainSystemPromptAppend,
  formatMainBrainUserPrompt,
} from "./prompts/main-brain-acp.js";
import { KuloUserEntry } from "./ui-cards.js";

export { mergeMainBrainLiveOverlay, type MainBrainLiveOverlay };

const DEFAULT_AGENT_NAME = "kulo-main", DEFAULT_POLL_INTERVAL_MS = 250, LIVE_THROTTLE_MS = 100;
const TURN_TIMEOUT_MS = 10 * 60_000, DELTA_SCAN_LIMIT = 40;

export interface MainBrainDurableState { sessions: Record<string, MainBrainSessionBinding>; }

export const MainBrainStateDoc = defineDoc<MainBrainDurableState & JsonObject>({
  kind: "kulo.main_brain",
  version: 1,
  scope: "session",
  initial: () => ({ sessions: {} }) as unknown as MainBrainDurableState & JsonObject,
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 16,
});

export interface MainBrainEnqueueInput {
  topicId: string;
  conversationId: number;
  inputEntryId?: number;
  promptText: string;
  attachments?: ExternalAgentInputAttachment[];
  attachmentIds?: string[];
  requestId?: string;
  whenBusy?: "steer" | "followUp";
  receivedAt?: number;
  source?: ChatMessageSource;
  sourceDeviceId?: string;
}

export interface MainBrainEnqueuedTurn { turnId: string; done: Promise<void>; }

export interface MainBrainAuthorizedTurn {
  conversationId: number;
  topicId: string;
  inputEntryIds: number[];
  envId: string;
  sourceDeviceId?: string;
  markPrivateHealth: () => void;
}

export interface MainBrainSettingsSlice {
  model: Pick<ModelGatewayConfig, "mainBrain" | "defaultProvider" | "defaultModel">;
  roles?: Readonly<Record<string, RolePreset>>;
  externalClients?: Readonly<Record<string, ExternalClientConnection>>;
  presentation?: { agentName?: string; language?: string };
}

export interface MainBrainAcpRunnerDeps {
  harness: Harness;
  envManager: Pick<EnvManager, "requestExternalAgent" | "getEnvDescriptor" | "listEnvs" | "localEnvId">;
  getSettings: () => MainBrainSettingsSlice;
  ambientModel?: Pick<AmbientModelService, "status" | "completeDedicatedBackgroundJson">;
  listProjects?: () => Promise<ProjectView[]>;
  getIdentityDocuments?: () => Array<{ file: IdentityFile | string; text: string }>;
  getTopicMeta?: (topicId: string) => Promise<{ projectId?: string; targetDeviceId?: string } | undefined>;
  uploads?: MainBrainUploadReader;
  materializeImageAttachments?: (
    envId: string,
    conversationId: number,
    attachmentIds: readonly string[],
    runEpoch: number,
  ) => Promise<ExternalAgentInputAttachment[]>;
  onLiveChange: (topicId: string, conversationId: number) => void;
  redact?: (text: string) => string;
  pollIntervalMs?: number;
}

interface QueuedTurn extends MainBrainEnqueueInput {
  turnId: string;
  resolveDone: () => void;
  carriedText?: string;
  carriedInputEntryIds?: number[];
  carriedPrivateHealth?: boolean;
  carriedDoneResolvers?: Array<() => void>;
  coalescedItems?: QueuedTurn[];
}

interface ActiveTurnState {
  turnId: string;
  turnToken: string;
  topicId: string;
  conversationId: number;
  envId: string;
  runId: string;
  inputEntryIds: number[];
  sourceDeviceId?: string;
  privateHealth: boolean;
  cancelled: boolean;
  runDispatched: boolean;
  committing: boolean;
  preLaunchSteers: QueuedTurn[];
  steerChain: Promise<void>;
  deferredSteers: QueuedTurn[];
  doneResolvers: Array<() => void>;
  cancelSnapshot?: ExternalAgentRun;
  wakePoll?: () => void;
  finished: Promise<void>;
  resolveFinished: () => void;
}

function pushUniqueEntryId(list: number[], id: number | undefined): void {
  if (id !== undefined && id > 0 && !list.includes(id)) list.push(id);
}

function resolveTurnResolvers(item: QueuedTurn): void {
  item.resolveDone();
  for (const r of item.carriedDoneResolvers ?? []) r();
  for (const sub of item.coalescedItems ?? []) resolveTurnResolvers(sub);
}

export class MainBrainAcpRunner {
  readonly #deps: MainBrainAcpRunnerDeps;
  readonly #queues = new Map<number, QueuedTurn[]>(); readonly #draining = new Set<number>();
  readonly #activeTurns = new Map<number, ActiveTurnState>(); readonly #overlays = new Map<number, MainBrainLiveOverlay>();
  readonly #lastEmitAt = new Map<number, number>(); readonly #emitTimers = new Map<number, ReturnType<typeof setTimeout>>();
  readonly #runEpochs = new Map<number, number>(); #closed = false;

  constructor(deps: MainBrainAcpRunnerDeps) { this.#deps = deps; }

  static isActiveForSettings(settings: { model?: Pick<ModelGatewayConfig, "mainBrain"> } | undefined): boolean {
    return isMainBrainProviderId(settings?.model?.mainBrain?.provider);
  }

  isActiveForSettings(settings = this.#deps.getSettings()): boolean {
    return MainBrainAcpRunner.isActiveForSettings(settings);
  }

  isBusy(conversationId: number): boolean {
    return this.#activeTurns.has(conversationId) || this.#draining.has(conversationId) || (this.#queues.get(conversationId)?.length ?? 0) > 0;
  }

  getLiveOverlay(conversationId: number): MainBrainLiveOverlay | undefined {
    const overlay = this.#overlays.get(conversationId);
    return overlay ? { ...overlay, activeTools: overlay.activeTools.map((tool) => ({ ...tool })) } : undefined;
  }

  authorizeToolCall(scope: { envId: string; conversationId: number; turnToken: string }): MainBrainAuthorizedTurn | undefined {
    const active = this.#activeTurns.get(scope.conversationId);
    if (!active || active.cancelled || active.envId !== scope.envId || active.turnToken !== scope.turnToken) return undefined;
    return {
      conversationId: active.conversationId,
      topicId: active.topicId,
      inputEntryIds: [...active.inputEntryIds],
      envId: active.envId,
      sourceDeviceId: active.sourceDeviceId,
      markPrivateHealth: () => { active.privateHealth = true; },
    };
  }

  enqueueTurn(input: MainBrainEnqueueInput): MainBrainEnqueuedTurn {
    const turnId = input.requestId?.trim() || randomUUID();
    let settled = false;
    let resolveRaw!: () => void;
    const done = new Promise<void>((resolve) => { resolveRaw = resolve; });
    const resolveDone = () => { if (!settled) { settled = true; resolveRaw(); } };
    if (this.#closed) { resolveDone(); return { turnId, done }; }

    const item: QueuedTurn = {
      ...input,
      receivedAt: input.receivedAt ?? Date.now(),
      whenBusy: input.whenBusy ?? "steer",
      turnId,
      resolveDone,
    };

    const active = this.#activeTurns.get(input.conversationId);
    if (item.whenBusy !== "followUp" && active && !active.cancelled && !active.committing) {
      if (!active.runDispatched) {
        active.preLaunchSteers.push(item);
      } else {
        active.steerChain = active.steerChain.then(() => this.#steerActiveTurn(active, item));
      }
      return { turnId, done };
    }

    const queue = this.#queues.get(input.conversationId) ?? [];
    queue.push(item);
    this.#queues.set(input.conversationId, queue);

    const existing = this.#overlays.get(input.conversationId);
    this.#overlays.set(input.conversationId, {
      busy: true,
      responseId: existing?.responseId ?? turnId,
      streamingText: existing?.busy ? existing.streamingText : "",
      streamingThinking: existing?.busy ? existing.streamingThinking : "",
      activeTools: existing?.busy ? existing.activeTools : [],
      queuedCount: this.#activeTurns.has(input.conversationId) ? queue.length : Math.max(0, queue.length - 1),
    });
    this.#emitLive(input.topicId, input.conversationId, true);

    if (!this.#draining.has(input.conversationId)) {
      this.#draining.add(input.conversationId);
      void this.#drainConversation(input.conversationId);
    }
    return { turnId, done };
  }

  async abortConversation(conversationId: number): Promise<boolean> {
    const queued = this.#queues.get(conversationId);
    let aborted = false;
    let topicId: string | undefined;
    if (queued?.length) {
      aborted = true;
      topicId = queued[0]?.topicId;
      for (const item of queued.splice(0)) resolveTurnResolvers(item);
      this.#queues.delete(conversationId);
    }
    const active = this.#activeTurns.get(conversationId);
    if (active) {
      aborted = true;
      topicId = active.topicId;
      active.cancelled = true;
      for (const steered of active.preLaunchSteers.splice(0)) resolveTurnResolvers(steered);
      for (const deferred of active.deferredSteers.splice(0)) resolveTurnResolvers(deferred);
      if (active.runId && active.envId) {
        const cancelRes = await this.#deps.envManager
          .requestExternalAgent(active.envId, { operation: "cancel", runId: active.runId })
          .catch(() => undefined);
        if (cancelRes?.type === "run") active.cancelSnapshot = cancelRes.run;
      }
      active.wakePoll?.();
      await Promise.race([
        active.finished,
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 1500);
          timer.unref?.();
        }),
      ]);
    }
    if (aborted) {
      this.#overlays.delete(conversationId);
      if (topicId) this.#emitLive(topicId, conversationId, true);
    }
    return aborted;
  }

  async retryConversation(topicId: string, conversationId: number, context: Context = BACKGROUND_CONTEXT): Promise<boolean> {
    if (this.#closed || this.isBusy(conversationId)) return false;
    const conv = await this.#deps.harness.conversation(conversationId as ConversationId, context);
    if (!conv) return false;
    const page = await conv.entries({ order: "descending" }, 20, undefined, context);
    for (const entry of page.items) {
      if (!KuloUserEntry.is(entry) && !UserEntry.is(entry)) continue;
      const extracted = extractMainBrainEntryPlainText(entry, {
        uploads: this.#deps.uploads,
        redact: (text) => this.#redact(text),
      });
      if (!extracted || (!extracted.retryPromptText && !extracted.attachmentIds?.length && !extracted.text)) continue;
      this.#overlays.delete(conversationId);
      this.enqueueTurn({
        topicId,
        conversationId,
        inputEntryId: Number(entry.id),
        promptText: extracted.retryPromptText ?? extracted.text,
        ...(extracted.attachmentIds?.length ? { attachmentIds: extracted.attachmentIds } : {}),
        ...(extracted.createdAt !== undefined ? { receivedAt: extracted.createdAt } : {}),
        ...(extracted.source ? { source: extracted.source, sourceDeviceId: extracted.source.deviceId } : {}),
        requestId: `retry-${randomUUID()}`,
      });
      return true;
    }
    return false;
  }

  async close(): Promise<void> {
    this.#closed = true;
    for (const timer of this.#emitTimers.values()) clearTimeout(timer);
    this.#emitTimers.clear();
    const convIds = new Set<number>([...this.#queues.keys(), ...this.#activeTurns.keys()]);
    await Promise.allSettled([...convIds].map((id) => this.abortConversation(id)));
  }

  #redact(text: string): string { return redactSensitiveText(this.#deps.redact?.(text) ?? text); }

  #nextRunEpoch(conversationId: number): number {
    const next = Math.max(Math.max(1, Math.floor(Date.now() / 1000)), (this.#runEpochs.get(conversationId) ?? 0) + 1);
    this.#runEpochs.set(conversationId, next);
    return next;
  }

  #emitLive(topicId: string, conversationId: number, immediate = false): void {
    const existingTimer = this.#emitTimers.get(conversationId);
    const elapsed = Date.now() - (this.#lastEmitAt.get(conversationId) ?? 0);
    if (immediate || elapsed >= LIVE_THROTTLE_MS) {
      if (existingTimer) { clearTimeout(existingTimer); this.#emitTimers.delete(conversationId); }
      this.#lastEmitAt.set(conversationId, Date.now());
      this.#deps.onLiveChange(topicId, conversationId);
      return;
    }
    if (!existingTimer) {
      const timer = setTimeout(() => {
        this.#emitTimers.delete(conversationId);
        this.#lastEmitAt.set(conversationId, Date.now());
        this.#deps.onLiveChange(topicId, conversationId);
      }, LIVE_THROTTLE_MS - elapsed);
      timer.unref?.();
      this.#emitTimers.set(conversationId, timer);
    }
  }

  async #drainConversation(conversationId: number): Promise<void> {
    try {
      while (!this.#closed) {
        const next = this.#queues.get(conversationId)?.shift();
        if (!next) { this.#queues.delete(conversationId); break; }
        await this.#executeTurn(next);
      }
    } finally { this.#draining.delete(conversationId); }
  }

  #formatUserTurnPrompt(
    item: Pick<MainBrainEnqueueInput, "promptText" | "receivedAt" | "source" | "sourceDeviceId" | "attachmentIds">,
    envs: readonly EnvNodeDescriptor[],
    materializedAttachments?: readonly ExternalAgentInputAttachment[],
  ): string {
    const materializedImageIds = new Set(
      (materializedAttachments ?? []).map((att) => att.id).filter((id): id is string => Boolean(id)),
    );
    const attachmentContext = item.attachmentIds?.length
      ? buildMainBrainAttachmentPromptContext({
          uploads: this.#deps.uploads,
          attachmentIds: item.attachmentIds,
          materializedImageIds,
          redact: (text) => this.#redact(text),
        })
      : "";
    return formatMainBrainUserPrompt(item.promptText, {
      receivedAt: item.receivedAt,
      source: item.source,
      sourceDeviceId: item.sourceDeviceId,
      envs,
      attachmentContext,
      redact: (text) => this.#redact(text),
    });
  }

  async #resolveTurnAttachments(
    envId: string,
    conversationId: number,
    item: Pick<MainBrainEnqueueInput, "attachments" | "attachmentIds">,
  ): Promise<ExternalAgentInputAttachment[]> {
    if (item.attachments?.length) return [...item.attachments];
    if (item.attachmentIds?.length && this.#deps.materializeImageAttachments) {
      return this.#deps.materializeImageAttachments(envId, conversationId, item.attachmentIds, this.#nextRunEpoch(conversationId));
    }
    return [];
  }

  async #steerActiveTurn(active: ActiveTurnState, item: QueuedTurn): Promise<void> {
    if (active.cancelled || this.#closed) {
      resolveTurnResolvers(item);
      return;
    }
    const addedEntryId = item.inputEntryId !== undefined && !active.inputEntryIds.includes(item.inputEntryId)
      ? item.inputEntryId
      : undefined;
    pushUniqueEntryId(active.inputEntryIds, item.inputEntryId);
    const devId = item.source?.deviceId ?? item.sourceDeviceId;
    if (devId) active.sourceDeviceId = devId;
    try {
      const envs = this.#deps.envManager.listEnvs();
      const attachments = await this.#resolveTurnAttachments(active.envId, active.conversationId, item);
      const prompt = this.#formatUserTurnPrompt(item, envs, attachments);
      if (active.cancelled || this.#closed) {
        resolveTurnResolvers(item);
        return;
      }
      await this.#deps.envManager.requestExternalAgent(active.envId, {
        operation: "steer",
        runId: active.runId,
        prompt,
        ...(attachments.length ? { attachments } : {}),
      });
      active.doneResolvers.push(item.resolveDone);
    } catch {
      if (addedEntryId !== undefined) {
        const idx = active.inputEntryIds.indexOf(addedEntryId);
        if (idx >= 0) active.inputEntryIds.splice(idx, 1);
      }
      if (active.cancelled || this.#closed) {
        resolveTurnResolvers(item);
        return;
      }
      active.deferredSteers.push(item);
    }
  }

  #selectAntigravityClient(clients: Readonly<Record<string, ExternalClientConnection>> | undefined, boundClientId?: string): ExternalClientConnection | undefined {
    return selectMainBrainAntigravityClient(
      clients,
      (envId) => this.#deps.envManager.getEnvDescriptor(envId),
      this.#deps.envManager.localEnvId,
      boundClientId,
    );
  }

  async #prepareConversationContext(
    conversationId: number,
    syncedThroughEntryId: number | undefined,
    excludeEntryIds: ReadonlySet<number>,
    queuedInputEntryIds: ReadonlySet<number>,
    resetSession: boolean,
    envs: readonly EnvNodeDescriptor[],
  ): Promise<{ deltaPrefix: string; fallbackInputEntryId?: number; highestReplayedEntryId?: number; hasPrivateHealth: boolean }> {
    const conv = await this.#deps.harness.conversation(conversationId as ConversationId, BACKGROUND_CONTEXT);
    if (!conv) return { deltaPrefix: "", hasPrivateHealth: false };
    const useTail = resetSession || !syncedThroughEntryId;
    const page = await conv.entries(
      useTail ? { order: "descending" } : { minEntryId: (syncedThroughEntryId + 1) as EntryId, order: "ascending" },
      DELTA_SCAN_LIMIT,
      undefined,
      BACKGROUND_CONTEXT,
    );
    const orderedEntries = useTail ? [...page.items].reverse() : page.items;
    return buildMainBrainDeltaContext({
      orderedEntries,
      excludeEntryIds,
      queuedInputEntryIds,
      resetSession,
      envs,
      uploads: this.#deps.uploads,
      redact: (text) => this.#redact(text),
    });
  }

  async #persistBindingIfChanged(conversationId: number, next: MainBrainSessionBinding, prev?: MainBrainSessionBinding): Promise<void> {
    if (prev && prev.clientId === next.clientId && prev.envId === next.envId && prev.sessionId === next.sessionId && prev.syncedThroughEntryId === next.syncedThroughEntryId) return;
    await this.#deps.harness.commit(async (tx) => {
      const doc = await tx.doc(MainBrainStateDoc);
      doc.sessions ??= {};
      doc.sessions[String(conversationId)] = next;
    }, BACKGROUND_CONTEXT);
  }

  async #handleFailure(item: QueuedTurn, error: unknown, settings: MainBrainSettingsSlice, failedClientId?: string): Promise<void> {
    const fallback = await generateMainBrainFallback({
      error,
      userMessage: item.promptText,
      language: settings.presentation?.language,
      ambientModel: this.#deps.ambientModel,
      alternatives: buildMainBrainFallbackAlternatives({
        externalClients: settings.externalClients,
        defaultProvider: settings.model.defaultProvider,
        defaultModel: settings.model.defaultModel,
        failedClientId,
        envLookup: (envId) => this.#deps.envManager.getEnvDescriptor(envId),
      }),
      redact: (text) => this.#redact(text),
    });
    this.#overlays.set(item.conversationId, {
      busy: false, responseId: item.turnId, streamingText: "", streamingThinking: "", activeTools: [],
      queuedCount: this.#queues.get(item.conversationId)?.length ?? 0,
      runFailure: { reason: fallback.reason, message: fallback.message, at: Date.now() },
    });
    this.#emitLive(item.topicId, item.conversationId, true);
  }

  async #executeTurn(item: QueuedTurn): Promise<void> {
    const initialItems: QueuedTurn[] = [item, ...(item.coalescedItems ?? [])];
    const initialEntryIds: number[] = [];
    for (const id of item.carriedInputEntryIds ?? []) pushUniqueEntryId(initialEntryIds, id);
    for (const sub of initialItems) pushUniqueEntryId(initialEntryIds, sub.inputEntryId);
    const lastDevId = [...initialItems].reverse().map((s) => s.source?.deviceId ?? s.sourceDeviceId).find(Boolean);

    let resolveFinished!: () => void;
    const finished = new Promise<void>((resolve) => { resolveFinished = resolve; });
    const active: ActiveTurnState = {
      turnId: item.turnId,
      turnToken: randomUUID().replace(/-/g, ""),
      topicId: item.topicId,
      conversationId: item.conversationId,
      envId: "",
      runId: "",
      inputEntryIds: initialEntryIds,
      sourceDeviceId: lastDevId,
      privateHealth: Boolean(item.carriedPrivateHealth),
      cancelled: false,
      runDispatched: false,
      committing: false,
      preLaunchSteers: [],
      steerChain: Promise.resolve(),
      deferredSteers: [],
      doneResolvers: [...(item.carriedDoneResolvers ?? []), ...initialItems.map((sub) => sub.resolveDone)],
      finished,
      resolveFinished,
    };
    this.#activeTurns.set(item.conversationId, active);

    let handedOffToContinuation = false;
    let selectedClientId: string | undefined;
    const settings = this.#deps.getSettings();
    const mainBrain: MainBrainConfig | undefined = settings.model.mainBrain;

    const commitAssistantText = async (text: string, modelId: string, privateHealth: boolean, reqSuffix: string) => {
      const trimmed = text.trim();
      if (!trimmed) return;
      const conv = await this.#deps.harness.conversation(item.conversationId as ConversationId, BACKGROUND_CONTEXT);
      if (!conv) return;
      await conv.submit(
        {
          type: "write",
          entry: {
            kind: AssistantEntry.kind,
            data: (privateHealth ? { privateHealth: true } : {}) as JsonObject,
            model: [buildMainBrainAssistantMessage(trimmed, modelId, Date.now())],
          },
          requestId: `acp:${item.conversationId}:${reqSuffix}`,
        },
        BACKGROUND_CONTEXT,
      );
    };

    try {
      if (!mainBrain || !isMainBrainProviderId(mainBrain.provider)) {
        this.#overlays.delete(item.conversationId);
        this.#emitLive(item.topicId, item.conversationId, true);
        return;
      }

      const stateSnap = await this.#deps.harness.snapshot(MainBrainStateDoc, BACKGROUND_CONTEXT).catch(() => undefined);
      const prevBinding = stateSnap?.sessions?.[String(item.conversationId)];
      const client = this.#selectAntigravityClient(settings.externalClients, prevBinding?.clientId);
      if (!client) {
        if (item.carriedText) {
          await commitAssistantText(item.carriedText, mainBrain.modelId, active.privateHealth, `${item.turnId}:carried`).catch(() => {});
        }
        await this.#handleFailure(item, new Error("no_online_antigravity: 没有在线的 Antigravity 客户端"), settings);
        return;
      }

      selectedClientId = client.id;
      const sameClient = Boolean(prevBinding && prevBinding.clientId === client.id && prevBinding.envId === client.envId);
      const runId = `mb-${randomUUID().replace(/-/g, "").slice(0, 24)}`;
      active.envId = client.envId;
      active.runId = runId;

      this.#overlays.set(item.conversationId, {
        busy: true,
        responseId: item.turnId,
        streamingText: item.carriedText ?? "",
        streamingThinking: "",
        activeTools: [],
        queuedCount: this.#queues.get(item.conversationId)?.length ?? 0,
      });
      this.#emitLive(item.topicId, item.conversationId, true);

      const envs = this.#deps.envManager.listEnvs();
      const queuedInputEntryIds = new Set<number>(
        (this.#queues.get(item.conversationId) ?? []).flatMap((q) => (q.inputEntryId !== undefined ? [q.inputEntryId] : [])),
      );
      const excludeIds = new Set<number>(active.inputEntryIds);
      const [projects, topicMeta, convCtx, ...initialAttachmentBatches] = await Promise.all([
        this.#deps.listProjects ? this.#deps.listProjects().catch(() => []) : Promise.resolve([]),
        this.#deps.getTopicMeta ? this.#deps.getTopicMeta(item.topicId).catch(() => undefined) : Promise.resolve(undefined),
        this.#prepareConversationContext(
          item.conversationId,
          prevBinding?.syncedThroughEntryId,
          excludeIds,
          queuedInputEntryIds,
          !sameClient,
          envs,
        ),
        ...initialItems.map((sub) => this.#resolveTurnAttachments(client.envId, item.conversationId, sub)),
      ]);
      if (active.cancelled || this.#closed) return;
      if (convCtx.hasPrivateHealth) active.privateHealth = true;
      if (active.inputEntryIds.length === 0 && convCtx.fallbackInputEntryId !== undefined) {
        active.inputEntryIds.push(convCtx.fallbackInputEntryId);
      }

      const materializedAttachments: ExternalAgentInputAttachment[] = initialAttachmentBatches.flat();
      const promptParts: string[] = initialItems.map((sub, idx) =>
        this.#formatUserTurnPrompt(sub, envs, initialAttachmentBatches[idx]),
      );

      while (active.preLaunchSteers.length > 0 && !active.cancelled && !this.#closed) {
        const batch = active.preLaunchSteers.splice(0);
        for (const steered of batch) {
          pushUniqueEntryId(active.inputEntryIds, steered.inputEntryId);
          const steeredDevId = steered.source?.deviceId ?? steered.sourceDeviceId;
          if (steeredDevId) active.sourceDeviceId = steeredDevId;
          active.doneResolvers.push(steered.resolveDone);
          const steeredAtts = await this.#resolveTurnAttachments(client.envId, item.conversationId, steered);
          if (steeredAtts.length) materializedAttachments.push(...steeredAtts);
          promptParts.push(this.#formatUserTurnPrompt(steered, envs, steeredAtts));
        }
      }
      if (active.cancelled || this.#closed) return;

      const systemPromptAppend = buildMainBrainSystemPromptAppend({
        agentName: settings.presentation?.agentName,
        language: settings.presentation?.language,
        identityDocuments: this.#deps.getIdentityDocuments?.(),
        envs,
        localEnvId: this.#deps.envManager.localEnvId,
        projects,
        roles: settings.roles,
        externalClients: settings.externalClients,
        topicProjectId: topicMeta?.projectId,
        topicTargetDeviceId: topicMeta?.targetDeviceId,
        redact: (text) => this.#redact(text),
      });
      const prompt = [convCtx.deltaPrefix, ...promptParts].filter(Boolean).join("\n\n");
      const runEpoch = this.#nextRunEpoch(item.conversationId);
      const startRes = await this.#deps.envManager.requestExternalAgent(client.envId, {
        operation: "run",
        binding: clientToExternalBinding(client),
        taskId: `main-brain-conv-${item.conversationId}`,
        runEpoch,
        requestId: runId,
        prompt,
        cwd: "/",
        readOnly: true,
        allowSubagents: false,
        modelId: mainBrain.modelId,
        thinkingLevel: mainBrain.thinkingLevel,
        ...(sameClient && prevBinding?.sessionId ? { sessionId: prevBinding.sessionId } : {}),
        ...(materializedAttachments.length ? { attachments: materializedAttachments } : {}),
        timeoutMs: TURN_TIMEOUT_MS,
        mainBrain: {
          mode: "main_brain",
          conversationId: item.conversationId,
          turnToken: active.turnToken,
          systemPromptAppend,
          agentName: DEFAULT_AGENT_NAME,
        },
      });
      if (startRes.type !== "run") throw new Error("Unexpected external agent response for main brain");

      active.runDispatched = true;
      if (active.cancelled || this.#closed) {
        const cancelRes = await this.#deps.envManager
          .requestExternalAgent(client.envId, { operation: "cancel", runId })
          .catch(() => undefined);
        if (cancelRes?.type === "run") active.cancelSnapshot = cancelRes.run;
      }
      for (const inFlightSteered of active.preLaunchSteers.splice(0)) {
        active.steerChain = active.steerChain.then(() => this.#steerActiveTurn(active, inFlightSteered));
      }

      let run = startRes.run;
      let everSubmitted = wasMainBrainRunSubmitted(run);
      let lastSeq = 0;
      let lastTextLength = 0;
      const activeTools = new Map<string, { id: string; name: string; status: string }>();
      const pollMs = this.#deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
      const waitPoll = (ms: number) =>
        new Promise<void>((resolve) => {
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            if (active.wakePoll === finish) active.wakePoll = undefined;
            resolve();
          };
          const timer = setTimeout(finish, ms);
          timer.unref?.();
          active.wakePoll = finish;
        });
      const combineWithCarried = (text: string) =>
        item.carriedText ? [item.carriedText, text].filter(Boolean).join("\n\n") : text;
      const applyRunUpdate = (snapshot: ExternalAgentRun) => {
        if (wasMainBrainRunSubmitted(snapshot)) everSubmitted = true;
        let sawToolInBatch = false;
        for (const ev of snapshot.events) {
          if (ev.sequence <= lastSeq) continue;
          lastSeq = ev.sequence;
          if (ev.type === "tool") {
            sawToolInBatch = true;
            activeTools.clear();
            activeTools.set(ev.text, { id: `tool-${ev.sequence}`, name: ev.text, status: "running" });
          } else if (ev.type === "message" && ev.text.length > 0) {
            sawToolInBatch = false;
            activeTools.clear();
          }
        }
        if (!sawToolInBatch && snapshot.text.length > lastTextLength) activeTools.clear();
        lastTextLength = snapshot.text.length;
        if (isTerminalExternalRunState(snapshot.state)) activeTools.clear();
        const immediateTerminal = isTerminalExternalRunState(snapshot.state) && snapshot.state !== "completed";
        this.#overlays.set(item.conversationId, {
          busy: !immediateTerminal,
          responseId: item.turnId,
          streamingText: combineWithCarried(this.#redact(snapshot.text)),
          streamingThinking: this.#redact(snapshot.streamingThinking ?? ""),
          activeTools: [...activeTools.values()].slice(-6),
          queuedCount: this.#queues.get(item.conversationId)?.length ?? 0,
        });
        this.#emitLive(item.topicId, item.conversationId, immediateTerminal);
      };

      applyRunUpdate(run);
      let pollErrors = 0;
      while (!isTerminalExternalRunState(run.state) && !active.cancelled && !this.#closed) {
        await waitPoll(pollErrors > 0 ? Math.min(2000, pollMs * (pollErrors + 1)) : pollMs);
        if (active.cancelled || this.#closed) break;
        try {
          const inspected = await this.#deps.envManager.requestExternalAgent(client.envId, { operation: "inspect", runId, afterSequence: lastSeq });
          pollErrors = 0;
          if (inspected.type !== "run") break;
          run = inspected.run;
          applyRunUpdate(run);
        } catch (pollErr) {
          if (active.cancelled || this.#closed) break;
          pollErrors += 1;
          if (pollErrors >= 3) throw pollErr;
        }
      }

      let prevChain: Promise<void> | undefined;
      while (active.steerChain !== prevChain) {
        prevChain = active.steerChain;
        await prevChain;
      }

      const computeSyncedEntryId = () => {
        const syncedCandidates = [
          sameClient ? prevBinding?.syncedThroughEntryId : undefined,
          ...active.inputEntryIds,
          convCtx.fallbackInputEntryId,
          convCtx.highestReplayedEntryId,
        ].filter((id): id is number => id !== undefined && id > 0);
        return syncedCandidates.length > 0 ? Math.max(...syncedCandidates) : undefined;
      };

      if (active.cancelled || this.#closed || run.state === "cancelled") {
        const cancelRun = active.cancelSnapshot ?? run;
        if (wasMainBrainRunSubmitted(cancelRun)) everSubmitted = true;
        const cancelSessionId = cancelRun.sessionId || run.sessionId || (sameClient ? prevBinding?.sessionId : undefined);
        const syncedEntryId = computeSyncedEntryId();
        if (everSubmitted && cancelSessionId) {
          await this.#persistBindingIfChanged(
            item.conversationId,
            { clientId: client.id, envId: client.envId, sessionId: cancelSessionId, ...(syncedEntryId !== undefined ? { syncedThroughEntryId: syncedEntryId } : {}) },
            prevBinding,
          ).catch(() => {});
        }
        this.#overlays.delete(item.conversationId);
        this.#emitLive(item.topicId, item.conversationId, true);
        return;
      }
      if (run.state !== "completed") throw new Error(run.error || `Main brain turn ended with state: ${run.state}`);

      const combinedText = combineWithCarried(this.#redact(run.text).trim()).trim();
      if (!combinedText && active.deferredSteers.length === 0) {
        throw new Error("Main brain turn completed without a text response");
      }
      const sessionId = run.sessionId || (sameClient ? prevBinding?.sessionId : undefined);
      const syncedEntryId = computeSyncedEntryId();

      if (active.deferredSteers.length > 0) {
        if (sessionId) {
          await this.#persistBindingIfChanged(
            item.conversationId,
            { clientId: client.id, envId: client.envId, sessionId, ...(syncedEntryId !== undefined ? { syncedThroughEntryId: syncedEntryId } : {}) },
            prevBinding,
          );
        }
        const deferred = active.deferredSteers.splice(0);
        const [first, ...rest] = deferred;
        const continuation: QueuedTurn = {
          ...first!,
          carriedText: combinedText,
          carriedInputEntryIds: [...active.inputEntryIds],
          carriedPrivateHealth: active.privateHealth,
          carriedDoneResolvers: [...active.doneResolvers],
          ...(rest.length ? { coalescedItems: rest } : {}),
        };
        const queue = this.#queues.get(item.conversationId) ?? [];
        queue.unshift(continuation);
        this.#queues.set(item.conversationId, queue);
        handedOffToContinuation = true;
        this.#overlays.set(item.conversationId, {
          busy: true,
          responseId: item.turnId,
          streamingText: combinedText,
          streamingThinking: "",
          activeTools: [],
          queuedCount: Math.max(0, queue.length - 1),
        });
        this.#emitLive(item.topicId, item.conversationId, true);
        return;
      }

      active.committing = true;
      await commitAssistantText(combinedText, mainBrain.modelId, active.privateHealth, item.turnId);
      if (sessionId) {
        await this.#persistBindingIfChanged(
          item.conversationId,
          { clientId: client.id, envId: client.envId, sessionId, ...(syncedEntryId !== undefined ? { syncedThroughEntryId: syncedEntryId } : {}) },
          prevBinding,
        );
      }
      await Promise.resolve();
      await Promise.resolve();
      const nextQueued = this.#queues.get(item.conversationId)?.[0];
      if (!nextQueued) {
        this.#overlays.delete(item.conversationId);
      } else {
        this.#overlays.set(item.conversationId, {
          busy: true,
          responseId: nextQueued.turnId,
          streamingText: "",
          streamingThinking: "",
          activeTools: [],
          queuedCount: Math.max(0, (this.#queues.get(item.conversationId)?.length ?? 1) - 1),
        });
      }
      this.#emitLive(item.topicId, item.conversationId, true);
    } catch (error) {
      if (!active.cancelled && !this.#closed) {
        if (item.carriedText && mainBrain) {
          await commitAssistantText(item.carriedText, mainBrain.modelId, active.privateHealth, `${item.turnId}:carried`).catch(() => {});
        }
        if (active.deferredSteers.length > 0) {
          const queue = this.#queues.get(item.conversationId) ?? [];
          queue.unshift(...active.deferredSteers.splice(0));
          this.#queues.set(item.conversationId, queue);
        }
        await this.#handleFailure(item, error, settings, selectedClientId);
      }
    } finally {
      active.wakePoll = undefined;
      if (this.#activeTurns.get(item.conversationId) === active) this.#activeTurns.delete(item.conversationId);
      if (!handedOffToContinuation) {
        const hasMoreQueued = (this.#queues.get(item.conversationId)?.length ?? 0) > 0;
        const overlay = this.#overlays.get(item.conversationId);
        if (overlay?.busy && (!hasMoreQueued || active.cancelled || this.#closed)) {
          this.#overlays.delete(item.conversationId);
          this.#emitLive(item.topicId, item.conversationId, true);
        }
        for (const r of active.doneResolvers) r();
        for (const steered of active.preLaunchSteers.splice(0)) resolveTurnResolvers(steered);
        for (const deferred of active.deferredSteers.splice(0)) resolveTurnResolvers(deferred);
      }
      active.resolveFinished();
    }
  }
}
