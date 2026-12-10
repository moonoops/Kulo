import { randomUUID } from "node:crypto";
import path from "node:path";
import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import * as D from "@earendil-works/pi-durable";
import type { EnvManager } from "@kulo/env";
import * as P from "@kulo/protocol";
import type { AmbientModelService } from "./ambient-model-service.js";
import type { ChatMessageSource } from "./chat-submissions.js";
import { compact } from "./core/validation.js";
import * as DS from "./main-brain-delta-sync.js";
import { buildMainBrainSystemPromptAppend, formatMainBrainUserPrompt } from "./prompts/main-brain-acp.js";
import { CoordinatorEventEntry, WorkerRelayEntry } from "./state.js";
import { KuloUserEntry } from "./ui-cards.js";

export { mergeMainBrainLiveOverlay, type MainBrainLiveOverlay } from "./main-brain-delta-sync.js";

const THROTTLE_MS = 100;
const BINDING_KEYS = ["clientId", "envId", "sessionId", "syncedThroughEntryId", "toolSurfaceVersion"] as const;
const SILENT_ACKS = ["[WATCHDOG_OK]", "[COORDINATOR_OK]", "[RECOVERY_OK]"] as const;
const isSilentAckPrefix = (text: string) => {
  const trimmed = text.trim();
  return trimmed.length >= 2 && (P.isSilentCoordinatorReplyText(trimmed) || SILENT_ACKS.some((a) => a.startsWith(trimmed)));
};
export const MainBrainStateDoc = D.defineDoc<{ sessions: Record<string, P.MainBrainSessionBinding> } & D.JsonObject>({
  kind: "kulo.main_brain", version: 1, scope: "session",
  initial: () => ({ sessions: {} }) as { sessions: Record<string, P.MainBrainSessionBinding> } & D.JsonObject,
  checkpointWhen: (_v, _o, i) => i.deltasSinceBase >= 16,
});
export interface MainBrainEnqueueInput {
  topicId: string; conversationId: number; inputEntryId?: number; promptText: string;
  attachments?: P.ExternalAgentInputAttachment[]; attachmentIds?: string[]; requestId?: string;
  whenBusy?: "steer" | "followUp"; receivedAt?: number; source?: ChatMessageSource; sourceDeviceId?: string;
}
export interface MainBrainAuthorizedTurn {
  conversationId: number; topicId: string; inputEntryIds: number[]; envId: string; sourceDeviceId?: string; markPrivateHealth: () => void;
}
export interface MainBrainSettingsSlice {
  model: Pick<P.ModelGatewayConfig, "mainBrain" | "defaultProvider" | "defaultModel">;
  roles?: Readonly<Record<string, P.RolePreset>>; externalClients?: Readonly<Record<string, P.ExternalClientConnection>>;
  presentation?: { agentName?: string; language?: string };
  getLivingSummary?: (projectId?: string) => Promise<string | undefined>;
  getSkillBundlePaths?: (kind: P.ExternalAgentKind) => Promise<string[]>;
  resolveEnabledMcpTools?: (opts: { kind: P.ExternalAgentKind; posture: P.MainBrainPosture; capabilityHints?: P.AgentCapabilityHints }) => string[];
}
export interface MainBrainRunnerDeps {
  harness: D.Harness;
  envManager: Pick<EnvManager, "requestExternalAgent" | "getEnvDescriptor" | "listEnvs" | "localEnvId">
    & Partial<Pick<EnvManager, "onExternalAgentStreamDelta">>;
  getSettings: () => MainBrainSettingsSlice; ambientModel?: Pick<AmbientModelService, "status" | "completeDedicatedBackgroundJson">;
  listProjects?: () => Promise<P.ProjectView[]>; getIdentityDocuments?: () => Array<{ file: P.IdentityFile | string; text: string }>;
  getTopicMeta?: (topicId: string) => Promise<{ projectId?: string; targetDeviceId?: string } | undefined>;
  getLivingSummary?: (projectId?: string) => Promise<string | undefined>;
  updateLivingSummary?: (input: { projectId?: string; userText: string; assistantText: string; privateHealth?: boolean }) => Promise<void>;
  getSkillBundlePaths?: (kind: P.ExternalAgentKind) => Promise<string[]>;
  resolveEnabledMcpTools?: (opts: { kind: P.ExternalAgentKind; posture: P.MainBrainPosture; capabilityHints?: P.AgentCapabilityHints }) => string[];
  uploads?: DS.MainBrainUploadReader; onLiveChange: (topicId: string, convId: number) => void;
  materializeImageAttachments?: (envId: string, convId: number, ids: readonly string[], epoch: number) => Promise<P.ExternalAgentInputAttachment[]>;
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
}
interface ActiveTurn {
  turnId: string; turnToken: string; topicId: string; conversationId: number; envId: string; runId: string;
  inputEntryIds: number[]; sourceDeviceId?: string; privateHealth: boolean; cancelled: boolean; dispatched: boolean; committing: boolean;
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
const SAFE_RUNNER_PERM_TITLES = new Set([
  "search_web", "web_search",
  ...P.MAIN_BRAIN_MCP_TOOL_NAMES.flatMap((t) => [
    `mcp_kulo-brain_${t}`, `mcp__kulo-brain__${t}`, `Run mcp_kulo-brain_${t}`, `Run mcp__kulo-brain__${t}`,
  ]),
]);
export function pickRunnerFallbackPermissionChoice(perm: P.ExternalAgentPermission): string {
  const allow = SAFE_RUNNER_PERM_TITLES.has(perm.title.trim());
  const text = (c: { id: string; label: string; kind?: string }) => `${c.kind ?? ""} ${c.id} ${c.label}`.toLowerCase();
  const isRej = (c: { id: string; label: string; kind?: string }) => /reject|deny|cancel/.test(text(c));
  if (allow) {
    const ok = perm.choices.filter((c) => !isRej(c) && /allow/.test(text(c)));
    return (ok.find((c) => c.kind === "allow_once") ?? ok.find((c) => !/always|session|permanent/.test(text(c))) ?? ok[0])?.id ?? "";
  }
  const rej = perm.choices.filter(isRej);
  return (rej.find((c) => c.kind === "reject_once") ?? rej.find((c) => !/always/.test(text(c))) ?? rej[0])?.id ?? "";
}

function absorbMeta(a: ActiveTurn, s: QueuedTurn): number | undefined {
  const added = s.inputEntryId && s.inputEntryId > 0 && !a.inputEntryIds.includes(s.inputEntryId) ? s.inputEntryId : undefined;
  if (added !== undefined) a.inputEntryIds.push(added);
  const dev = s.source?.deviceId ?? s.sourceDeviceId;
  if (dev) a.sourceDeviceId = dev;
  return added;
}

export function hasVerifiedExternalWorkers(roles?: Readonly<Record<string, P.RolePreset>>): boolean {
  return Object.values(roles ?? {}).some((r) => r.enabled !== false && Boolean(r.external?.verifiedAt));
}
export function resolveEffectiveMainBrainPosture(
  kind: P.ExternalAgentKind,
  explicitPosture: P.MainBrainPosture | undefined,
  roles?: Readonly<Record<string, P.RolePreset>>,
  postureExplicit?: boolean,
): P.MainBrainPosture {
  if (explicitPosture && (postureExplicit ?? true)) return explicitPosture;
  if (kind === "hermes" && hasVerifiedExternalWorkers(roles)) return "isolated_brain";
  return explicitPosture ?? P.mainBrainPostureForKind(kind);
}

export class MainBrainAcpRunner {
  readonly #d: RunnerDeps;
  readonly #queues = new Map<number, QueuedTurn[]>();
  readonly #draining = new Set<number>();
  readonly #active = new Map<number, ActiveTurn>();
  readonly #overlays = new Map<number, DS.MainBrainLiveOverlay>();
  readonly #lastEmit = new Map<number, number>();
  readonly #emitTimers = new Map<number, ReturnType<typeof setTimeout>>();
  readonly #epochs = new Map<number, number>();
  #closed = false;

  constructor(deps: RunnerDeps) { this.#d = deps; }
  static isActiveForSettings(s: { model?: Pick<P.ModelGatewayConfig, "mainBrain"> } | undefined) { return P.isMainBrainProviderId(s?.model?.mainBrain?.provider); }
  isActiveForSettings(s = this.#d.getSettings()) { return MainBrainAcpRunner.isActiveForSettings(s); }
  isBusy(cid: number) { return this.#active.has(cid) || this.#draining.has(cid) || Boolean(this.#queues.get(cid)?.length); }
  getLiveOverlay(cid: number): DS.MainBrainLiveOverlay | undefined {
    const o = this.#overlays.get(cid);
    return o ? { ...o, activeTools: o.activeTools.map((t) => ({ ...t })) } : undefined;
  }
  authorizeToolCall(scope: { envId: string; conversationId: number; turnToken: string }): MainBrainAuthorizedTurn | undefined {
    const a = this.#active.get(scope.conversationId);
    if (!a || a.cancelled || a.envId !== scope.envId || a.turnToken !== scope.turnToken) return undefined;
    return {
      conversationId: a.conversationId, topicId: a.topicId, inputEntryIds: [...a.inputEntryIds],
      envId: a.envId, sourceDeviceId: a.sourceDeviceId, markPrivateHealth: () => void (a.privateHealth = true),
    };
  }
  enqueueTurn(input: MainBrainEnqueueInput): { turnId: string; done: Promise<void> } {
    const turnId = input.requestId?.trim() || randomUUID();
    if (this.#closed) return { turnId, done: Promise.resolve() };
    const cid = input.conversationId;
    const { promise: done, resolve: resolveDone } = deferred();
    const item: QueuedTurn = { ...input, receivedAt: input.receivedAt ?? Date.now(), whenBusy: input.whenBusy ?? "steer", turnId, resolveDone };
    const a = this.#active.get(cid);
    if (item.whenBusy !== "followUp" && a && !a.cancelled && !a.committing) {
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
  async abortConversation(cid: number): Promise<boolean> {
    const q = this.#queues.get(cid);
    const hadQ = Boolean(q?.length);
    const a = this.#active.get(cid);
    const tid = a?.topicId ?? q?.[0]?.topicId;
    if (hadQ) {
      q!.splice(0).forEach(resolveAll);
      this.#queues.delete(cid);
    }
    if (a) {
      a.cancelled = true;
      drainSteers(a);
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
    if (this.#closed || !this.isActiveForSettings()) return undefined;
    const sub = await this.#d.harness.submission(relay.submissionId as D.SubmissionId, ctx);
    const rec = sub ? await sub.status(ctx) : undefined;
    return this.enqueueTurn(compact({
      topicId: relay.topicId, conversationId: relay.conversationId,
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
      if (!sawAssistant && CoordinatorEventEntry.is(entry) && (entry.data.sourceEntryKind === WorkerRelayEntry.kind || Boolean(entry.data.eventKind))) {
        const ext = DS.extractMainBrainEntryPlainText(entry, { uploads: this.#d.uploads, redact: this.#redact });
        if (ext?.text) {
          this.#overlays.delete(cid);
          this.enqueueTurn(compact({
            topicId, conversationId: cid, inputEntryId: Number(entry.id), promptText: ext.text,
            whenBusy: "followUp" as const, receivedAt: typeof entry.data.at === "number" ? entry.data.at : typeof entry.data.createdAt === "number" ? entry.data.createdAt : undefined,
            requestId: `retry-${randomUUID()}`,
          }));
          return true;
        }
      }
      if (!KuloUserEntry.is(entry) && !D.UserEntry.is(entry)) continue;
      const ext = DS.extractMainBrainEntryPlainText(entry, { uploads: this.#d.uploads, redact: this.#redact });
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
    this.#emitTimers.forEach((t) => clearTimeout(t));
    this.#emitTimers.clear();
    await Promise.allSettled([...new Set<number>([...this.#queues.keys(), ...this.#active.keys()])].map((id) => this.abortConversation(id)));
  }
  async prewarm(envId?: string, binding?: P.ExternalAgentBinding): Promise<P.ExternalAgentDetection | undefined> {
    if (this.#closed) return undefined;
    const settings = this.#d.getSettings();
    const mb = settings.model.mainBrain;
    const targetKind = binding?.kind ?? P.parseMainBrainProviderId(mb?.provider);
    if (!targetKind) return undefined;
    const resolvedBinding = binding ?? (() => {
      const c = this.#selectClient(settings, targetKind, undefined, envId);
      return c ? DS.clientToExternalBinding(c) : undefined;
    })();
    if (!resolvedBinding) return undefined;
    const targetEnvId = envId ?? resolvedBinding.envId;
    const posture = resolveEffectiveMainBrainPosture(resolvedBinding.kind, mb?.posture, settings.roles, mb?.postureExplicit === true);
    const getSkillBundlesFn = this.#d.getSkillBundlePaths ?? settings.getSkillBundlePaths;
    const rawBundlePaths = (await getSkillBundlesFn?.(targetKind).catch(() => [])) ?? [];
    const safeSkillBundles = rawBundlePaths.filter((p) => typeof p === "string" && path.isAbsolute(p) && !p.split(/[\\/]/).includes(".."));
    const envDesc = this.#d.envManager.getEnvDescriptor(targetEnvId);
    const prewarmCwd = posture === "federated_os"
      ? (envDesc?.rootDir && path.isAbsolute(envDesc.rootDir) ? envDesc.rootDir : "/")
      : "/";
    try {
      const res = await this.#req(targetEnvId, compact({
        operation: "prewarm" as const,
        binding: resolvedBinding,
        cwd: prewarmCwd,
        modelId: mb?.modelId,
        thinkingLevel: mb?.thinkingLevel,
        ...(safeSkillBundles.length ? { skillBundlePaths: safeSkillBundles } : {}),
        mainBrain: {
          mode: "main_brain" as const,
          agentName: "kulo-main",
          posture,
        },
      }));
      return res.type === "detection" ? res.detection : undefined;
    } catch {
      return undefined;
    }
  }
  #selectClient(
    settings: MainBrainSettingsSlice,
    kind: P.ExternalAgentKind,
    boundId?: string,
    requiredEnvId?: string,
  ): P.ExternalClientConnection | undefined {
    const online = Object.values(settings.externalClients ?? {}).filter(
      (c) => c.kind === kind && Boolean(this.#d.envManager.getEnvDescriptor(c.envId)?.online) && (!requiredEnvId || c.envId === requiredEnvId),
    );
    return (boundId ? online.find((c) => c.id === boundId) : undefined)
      ?? online.find((c) => c.envId === this.#d.envManager.localEnvId)
      ?? online[0];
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
    this.#overlays.delete(cid);
    this.#emitLive(tid, cid, true);
  }
  #overlay(tid: string, cid: number, patch: Partial<DS.MainBrainLiveOverlay> & { busy: boolean }, imm = false) {
    this.#overlays.set(cid, { streamingText: "", streamingThinking: "", activeTools: [], queuedCount: this.#qLen(cid), ...patch });
    this.#emitLive(tid, cid, imm);
  }
  #emitLive(tid: string, cid: number, imm = false) {
    const cur = this.#emitTimers.get(cid);
    const wait = THROTTLE_MS - (Date.now() - (this.#lastEmit.get(cid) ?? 0));
    const fire = () => {
      this.#emitTimers.delete(cid);
      this.#lastEmit.set(cid, Date.now());
      this.#d.onLiveChange(tid, cid);
    };
    if (imm || wait <= 0) {
      if (cur) clearTimeout(cur);
      return fire();
    }
    if (!cur) this.#emitTimers.set(cid, after(wait, fire));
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
    try {
      for (let next; !this.#closed && (next = this.#queues.get(cid)?.shift()); ) await this.#executeTurn(next);
    } finally {
      if (!this.#queues.get(cid)?.length) this.#queues.delete(cid);
      this.#draining.delete(cid);
    }
  }
  async #prep(
    envId: string, cid: number, envs: readonly P.EnvNodeDescriptor[],
    item: Pick<MainBrainEnqueueInput, "promptText" | "receivedAt" | "source" | "sourceDeviceId" | "attachments" | "attachmentIds">,
  ) {
    const atts = item.attachments?.length ? [...item.attachments]
      : item.attachmentIds?.length && this.#d.materializeImageAttachments ? await this.#d.materializeImageAttachments(envId, cid, item.attachmentIds, this.#nextEpoch(cid)) : [];
    const matIds = new Set(atts.map((a) => a.id).filter((id): id is string => Boolean(id)));
    const attachmentContext = item.attachmentIds?.length
      ? DS.buildMainBrainAttachmentPromptContext({ uploads: this.#d.uploads, attachmentIds: item.attachmentIds, materializedImageIds: matIds, redact: this.#redact }) : "";
    return { atts, prompt: formatMainBrainUserPrompt(item.promptText, { receivedAt: item.receivedAt, source: item.source, sourceDeviceId: item.sourceDeviceId, envs, attachmentContext, redact: this.#redact }) };
  }
  async #steer(a: ActiveTurn, item: QueuedTurn) {
    if (a.cancelled || this.#closed) return resolveAll(item);
    const addedId = absorbMeta(a, item);
    try {
      const { atts, prompt } = await this.#prep(a.envId, a.conversationId, this.#d.envManager.listEnvs(), item);
      if (a.cancelled || this.#closed) return resolveAll(item);
      await this.#req(a.envId, compact({ operation: "steer" as const, runId: a.runId, prompt, attachments: atts.length ? atts : undefined }));
      a.doneResolvers.push(item.resolveDone);
    } catch {
      const i = addedId !== undefined ? a.inputEntryIds.indexOf(addedId) : -1;
      if (i >= 0) a.inputEntryIds.splice(i, 1);
      if (a.cancelled || this.#closed) return resolveAll(item);
      a.deferredSteers.push(item);
    }
  }
  async #persistBinding(cid: number, client: P.ExternalClientConnection, sessionId?: string, synced?: number, prev?: P.MainBrainSessionBinding) {
    if (!sessionId) return;
    const next: P.MainBrainSessionBinding = compact({
      clientId: client.id, envId: client.envId, sessionId, syncedThroughEntryId: synced,
      toolSurfaceVersion: P.MAIN_BRAIN_TOOL_SURFACE_VERSION,
    });
    if (prev && BINDING_KEYS.every((k) => prev[k] === next[k])) return;
    await this.#d.harness.commit(async (tx) => {
      const doc = await tx.doc(MainBrainStateDoc);
      doc.sessions ??= {};
      doc.sessions[String(cid)] = next;
    }, BG);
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
    this.#overlay(item.topicId, item.conversationId, { busy: false, responseId: item.turnId, runFailure: { reason: fb.reason, message: fb.message, at: Date.now() } }, true);
  }
  async #commitAssistant(cid: number, text: string, modelId: string, priv: boolean, suffix: string, provider?: string) {
    const trimmed = text.trim();
    const conv = trimmed ? await this.#conv(cid) : undefined;
    if (!conv) return;
    await conv.submit({
      type: "write", requestId: `acp:${cid}:${suffix}`,
      entry: { kind: D.AssistantEntry.kind, data: (priv ? { privateHealth: true } : {}) as D.JsonObject, model: [DS.buildMainBrainAssistantMessage(trimmed, modelId, Date.now(), provider)] },
    }, BG);
  }
  #commitCarried(item: QueuedTurn, mb: P.MainBrainConfig | undefined, a: ActiveTurn) {
    return item.carriedText && mb ? this.#commitAssistant(item.conversationId, item.carriedText, mb.modelId, a.privateHealth, `${item.turnId}:carried`, mb.provider).catch(() => {}) : undefined;
  }
  async #executeTurn(item: QueuedTurn) {
    const { topicId: tid, conversationId: cid } = item, { envManager: envMgr, harness } = this.#d;
    const items = [item, ...(item.coalescedItems ?? [])];
    const entryIds = [...new Set([...(item.carriedInputEntryIds ?? []), ...items.map((s) => s.inputEntryId)].filter((id): id is number => Boolean(id && id > 0)))];
    const { promise: finished, resolve: resolveFinished } = deferred();
    const a: ActiveTurn = {
      turnId: item.turnId, turnToken: randomUUID().replace(/-/g, ""), topicId: tid, conversationId: cid, envId: "", runId: "",
      inputEntryIds: entryIds, sourceDeviceId: [...items].reverse().map((s) => s.source?.deviceId ?? s.sourceDeviceId).find(Boolean),
      privateHealth: Boolean(item.carriedPrivateHealth), cancelled: false, dispatched: false, committing: false,
      preLaunchSteers: [], steerChain: Promise.resolve(), deferredSteers: [],
      doneResolvers: [...(item.carriedDoneResolvers ?? []), ...items.map((s) => s.resolveDone)], finished, resolveFinished,
    };
    this.#active.set(cid, a);
    let handedOff = false, selectedId: string | undefined, selectedKind: P.ExternalAgentKind | undefined, unsubDelta: (() => void) | undefined;
    const settings = this.#d.getSettings(), mb = settings.model.mainBrain, stopped = () => a.cancelled || this.#closed;
    try {
      const requestedKind = mb ? P.parseMainBrainProviderId(mb.provider) : undefined;
      if (!mb || !requestedKind) return this.#clearOverlay(tid, cid);
      selectedKind = requestedKind;
      const prev = (await harness.snapshot(MainBrainStateDoc, BG).catch(() => undefined))?.sessions?.[String(cid)];
      const client = this.#selectClient(settings, requestedKind, prev?.clientId);
      if (!client) {
        await this.#commitCarried(item, mb, a);
        const msg = requestedKind === "antigravity"
          ? "no_online_antigravity: 没有在线的 Antigravity 客户端"
          : `offline: 没有在线的 ${P.EXTERNAL_CLIENT_KIND_LABELS[requestedKind] ?? requestedKind} 客户端`;
        return await this.#handleFailure(item, new Error(msg), settings, undefined, requestedKind);
      }
      selectedId = client.id;
      const sameClient = Boolean(
        prev && prev.clientId === client.id && prev.envId === client.envId
        && (prev.toolSurfaceVersion ?? 1) === P.MAIN_BRAIN_TOOL_SURFACE_VERSION,
      ), prevSessionId = sameClient ? prev?.sessionId : undefined;
      a.envId = client.envId;
      a.runId = `mb-${randomUUID().replace(/-/g, "").slice(0, 24)}`;
      const posture: P.MainBrainPosture = resolveEffectiveMainBrainPosture(client.kind, mb.posture, settings.roles, mb.postureExplicit === true);
      const isFederated = posture === "federated_os";
      const getLivingSummaryFn = this.#d.getLivingSummary ?? settings.getLivingSummary;
      const getSkillBundlesFn = this.#d.getSkillBundlePaths ?? settings.getSkillBundlePaths;
      const resolveMcpFn = this.#d.resolveEnabledMcpTools ?? settings.resolveEnabledMcpTools;

      let runReady = false, needReconcile = false, receivedPush = false, pushStalled = false, lastDeltaSeq = 0, firstTokenFlushed = false;
      const pendingDeltas: P.ExternalAgentStreamDelta[] = [];
      const oooDeltas = new Map<number, P.ExternalAgentStreamDelta>();
      let applyDelta!: (delta: P.ExternalAgentStreamDelta) => void;
      if (typeof envMgr.onExternalAgentStreamDelta === "function") {
        unsubDelta = envMgr.onExternalAgentStreamDelta((delta) => {
          if (delta.envId !== client.envId || delta.runId !== a.runId || stopped()) return;
          if (!runReady) { pendingDeltas.push(delta); return; }
          applyDelta(delta);
        });
      }

      this.#overlay(tid, cid, { busy: true, responseId: item.turnId, streamingText: item.carriedText ?? "" }, true);
      const envs = envMgr.listEnvs(), queuedIds = new Set<number>((this.#queues.get(cid) ?? []).flatMap((q) => (q.inputEntryId !== undefined ? [q.inputEntryId] : [])));
      const loadDelta = async () => {
        const conv = await this.#conv(cid);
        if (!conv) return { deltaPrefix: "", hasPrivateHealth: false };
        const tail = !sameClient || !prev?.syncedThroughEntryId;
        const page = await conv.entries(tail ? { order: "descending" } : { minEntryId: (prev!.syncedThroughEntryId! + 1) as D.EntryId, order: "ascending" }, 40, undefined, BG);
        return DS.buildMainBrainDeltaContext({
          orderedEntries: tail ? [...page.items].reverse() : page.items, excludeEntryIds: new Set(a.inputEntryIds),
          queuedInputEntryIds: queuedIds, resetSession: !sameClient, envs, uploads: this.#d.uploads, redact: this.#redact,
        });
      };
      const [projects, topicMeta, convCtx, skillBundlePaths, turnContext, ...prepped] = await Promise.all([
        this.#d.listProjects?.().catch(() => []) ?? Promise.resolve([]),
        this.#d.getTopicMeta?.(tid).catch(() => undefined) ?? Promise.resolve(undefined),
        loadDelta(),
        getSkillBundlesFn?.(client.kind).catch(() => []) ?? Promise.resolve([]),
        this.#d.getTurnContext?.({ conversationId: cid, topicId: tid, inputEntryIds: [...a.inputEntryIds] }).catch(() => undefined),
        ...items.map((s) => this.#prep(client.envId, cid, envs, s)),
      ]);
      if (stopped()) return;
      const livingSummary = getLivingSummaryFn
        ? await getLivingSummaryFn(topicMeta?.projectId).catch(() => undefined)
        : undefined;
      if (stopped()) return;
      if (convCtx.hasPrivateHealth) a.privateHealth = true;
      if (!a.inputEntryIds.length && convCtx.fallbackInputEntryId !== undefined) a.inputEntryIds.push(convCtx.fallbackInputEntryId);
      const attachments = prepped.flatMap((p) => p.atts), promptParts = prepped.map((p) => p.prompt);
      const steerTexts: string[] = [];
      while (a.preLaunchSteers.length && !stopped()) {
        const s = a.preLaunchSteers.shift()!;
        absorbMeta(a, s);
        a.doneResolvers.push(s.resolveDone);
        steerTexts.push(s.promptText);
        const p = await this.#prep(client.envId, cid, envs, s);
        attachments.push(...p.atts);
        promptParts.push(p.prompt);
      }
      if (stopped()) return;
      const boundProject = topicMeta?.projectId ? projects.find((p) => p.id === topicMeta.projectId && !p.deletedAt) : undefined;
      const envDesc = envMgr.getEnvDescriptor(client.envId);
      const runCwd = isFederated
        ? ((boundProject?.deviceId === client.envId && boundProject.workspaceDir && path.isAbsolute(boundProject.workspaceDir)
          ? boundProject.workspaceDir : undefined)
          ?? (envDesc?.rootDir && path.isAbsolute(envDesc.rootDir) ? envDesc.rootDir : "/"))
        : "/";
      const safeSkillBundles = skillBundlePaths.filter((p) => typeof p === "string" && path.isAbsolute(p) && !p.split(/[\\/]/).includes(".."));
      const enabledMcpTools = resolveMcpFn
        ? resolveMcpFn({ kind: client.kind, posture, capabilityHints: client.capabilityHints }).filter((t) => (P.MAIN_BRAIN_MCP_TOOL_NAMES as readonly string[]).includes(t))
        : undefined;
      const cleanLivingSummary = livingSummary?.trim() ? this.#redact(livingSummary.trim()) : undefined;
      const startRes = await this.#req(client.envId, compact({
        operation: "run" as const, binding: DS.clientToExternalBinding(client), taskId: `main-brain-conv-${cid}`,
        runEpoch: this.#nextEpoch(cid), requestId: a.runId, prompt: [convCtx.deltaPrefix, turnContext, ...promptParts].filter(Boolean).join("\n\n"),
        cwd: runCwd, readOnly: !isFederated, allowSubagents: false, modelId: mb.modelId, thinkingLevel: mb.thinkingLevel,
        sessionId: prevSessionId, attachments: attachments.length ? attachments : undefined, timeoutMs: 600_000,
        ...(safeSkillBundles.length ? { skillBundlePaths: safeSkillBundles } : {}),
        ...(enabledMcpTools !== undefined ? { enabledMcpTools } : {}),
        ...(cleanLivingSummary ? { livingSummary: cleanLivingSummary } : {}),
        mainBrain: compact({
          mode: "main_brain" as const, conversationId: cid, turnToken: a.turnToken, agentName: "kulo-main",
          posture, warmSession: true as const,
          ...(safeSkillBundles.length ? { skillBundlePaths: safeSkillBundles } : {}),
          ...(enabledMcpTools !== undefined ? { enabledMcpTools } : {}),
          ...(cleanLivingSummary ? { livingSummary: cleanLivingSummary } : {}),
          systemPromptAppend: buildMainBrainSystemPromptAppend({
            agentName: settings.presentation?.agentName, language: settings.presentation?.language,
            kind: client.kind, posture, enabledMcpTools,
            identityDocuments: this.#d.getIdentityDocuments?.(), envs, localEnvId: envMgr.localEnvId,
            projects, roles: settings.roles, externalClients: settings.externalClients,
            topicProjectId: topicMeta?.projectId, topicTargetDeviceId: topicMeta?.targetDeviceId, redact: this.#redact,
          }),
        }),
      }));
      if (startRes.type !== "run") throw new Error("Unexpected external agent response for main brain");
      a.dispatched = true;
      if (stopped()) await this.#cancelRemote(client.envId, a.runId, a);
      for (const s of a.preLaunchSteers.splice(0)) a.steerChain = a.steerChain.then(() => this.#steer(a, s));
      let run: P.ExternalAgentRun = { ...startRes.run, events: [...startRes.run.events] };
      let submitted = DS.wasMainBrainRunSubmitted(run), lastSeq = 0, lastLen = 0, pollErrs = 0;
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
          busy: !termFail, responseId: item.turnId, streamingText: isSilentAckPrefix(rawStream) ? "" : rawStream,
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
        if (delta.activeSessionMode !== undefined) { run.activeSessionMode = delta.activeSessionMode; changed = true; }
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
        for (const perm of snap.permissions) {
          if (stopped() || handledPerms.has(perm.id) || !perm.choices.length) continue;
          handledPerms.add(perm.id);
          const chosen = await this.#d.resolvePermission?.({
            envId: client.envId, runId: a.runId, conversationId: cid, topicId: tid,
            kind: client.kind, posture, permission: perm,
          }).catch(() => undefined);
          const validChosen = chosen && perm.choices.some((c) => c.id === chosen) ? chosen : undefined;
          const choiceId = validChosen ?? pickRunnerFallbackPermissionChoice(perm);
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
      if (run.permissions.length) await resolvePendingPerms(run);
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
          run = insp.run;
          apply(run);
          if (run.permissions.length) await resolvePendingPerms(run);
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
          if (++pollErrs >= 3) throw err;
        }
      }
      let sp: Promise<void> | undefined;
      while (a.steerChain !== sp) await (sp = a.steerChain);
      const syncedIds = [sameClient ? prev?.syncedThroughEntryId : undefined, ...a.inputEntryIds, convCtx.fallbackInputEntryId, convCtx.highestReplayedEntryId]
        .filter((id): id is number => Boolean(id && id > 0));
      const syncedId = syncedIds.length ? Math.max(...syncedIds) : undefined;
      if (stopped() || run.state === "cancelled") {
        if (a.cancelling) await a.cancelling.catch(() => {});
        const cr = a.cancelSnapshot ?? run;
        if (submitted || DS.wasMainBrainRunSubmitted(cr)) {
          await this.#persistBinding(cid, client, cr.sessionId || run.sessionId || prevSessionId, syncedId, prev).catch(() => {});
        }
        if (!a.cancelled && !this.#closed && a.deferredSteers.length) {
          this.#queue(cid, a.deferredSteers.splice(0), true);
        }
        const nextQ = !this.#closed ? this.#queues.get(cid)?.[0] : undefined;
        if (nextQ) this.#overlay(tid, cid, { busy: true, responseId: nextQ.turnId, queuedCount: Math.max(0, this.#qLen(cid) - 1) }, true);
        else this.#clearOverlay(tid, cid);
        return;
      }
      if (run.state !== "completed") throw new Error(run.error || `Main brain turn ended with state: ${run.state}`);
      const combined = joinCarried(this.#redact(run.text).trim()).trim();
      if (!combined && !a.deferredSteers.length) throw new Error("Main brain turn completed without a text response");
      const sessionId = run.sessionId || prevSessionId;
      if (a.deferredSteers.length) {
        await this.#persistBinding(cid, client, sessionId, syncedId, prev);
        const [first, ...rest] = a.deferredSteers.splice(0);
        const q = this.#queue(cid, [compact({
          ...first!, carriedText: combined, carriedInputEntryIds: [...a.inputEntryIds],
          carriedPrivateHealth: a.privateHealth, carriedDoneResolvers: [...a.doneResolvers], coalescedItems: rest.length ? rest : undefined,
        })], true);
        handedOff = true;
        return this.#overlay(tid, cid, { busy: true, responseId: item.turnId, streamingText: combined, queuedCount: Math.max(0, q.length - 1) }, true);
      }
      a.committing = true;
      await this.#commitAssistant(cid, combined, mb.modelId, a.privateHealth, item.turnId, P.mainBrainProviderId(client.kind));
      await this.#persistBinding(cid, client, sessionId, syncedId, prev);
      if (this.#d.updateLivingSummary) {
        const userSummaryText = [...items.map((s) => s.promptText), ...steerTexts].filter(Boolean).join("\n");
        void this.#d.updateLivingSummary({
          projectId: topicMeta?.projectId, userText: userSummaryText, assistantText: combined, privateHealth: a.privateHealth,
        }).catch(() => {});
      }
      await Promise.resolve();
      await Promise.resolve();
      const nextQ = this.#queues.get(cid)?.[0];
      if (!nextQ) this.#clearOverlay(tid, cid);
      else this.#overlay(tid, cid, { busy: true, responseId: nextQ.turnId, queuedCount: Math.max(0, this.#qLen(cid) - 1) }, true);
    } catch (error) {
      if (!stopped()) {
        await this.#commitCarried(item, mb, a);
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
    }
  }
}
