/**
 * Built-in Memory Orchestration Service (`BuiltinMemoryDoc` + L2 `memory.sqlite`),
 * memory lifecycle, delivery and idle flush scanner.
 */
import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { ConversationId, Harness, Tx } from "@earendil-works/pi-durable";
import {
  redactSecrets, redactSensitiveText,
  type ActiveMemoryMode, type BuiltinMemoryCategory, type BuiltinMemoryClusterMeta,
  type BuiltinMemoryScopeKind, type BuiltinMemoryStateView,
  type ExternalMemoryMode, type MemoryBank, type TicketRecord,
} from "@kulo/protocol";
import { extractContentText, extractRawUserQuery, isCursorAhead, isRealUserEntry } from "./builtin-memory-entries.js";
import {
  collectAllConversationIds, createBuiltinMemoryRecallExtension, privateRecallMask,
  recallForVoice, revokeBuiltinRecalls, type VoiceRecallInput,
} from "./builtin-memory-recall.js";
import {
  BuiltinMemoryStore, BuiltinMemoryStoreError,
  type BuiltinMemoryRecallHit, type BuiltinMemoryRetainInput,
} from "./builtin-memory-store.js";
import { BUILTIN_MEMORY_FAILOVER_PAUSE_FILE } from "./cluster-sync-extras.js";
import type { AmbientModelService } from "./ambient-model-service.js";
import { sleepAccess, sleepStamp } from "./builtin-memory-sleep.js";
import { KuloHttpError } from "./core/errors.js";
import { SerialQueue } from "./core/json-store.js";
import { compact } from "./core/validation.js";
import { isSafeMemoryText, plainJson, type MemoryCallerContext } from "./memory-helpers.js";
import { PersonalityDoc, findMatchingForgottenTerm, matchesForgottenTerm } from "./personality.js";
import { forgottenForScope } from "./personality-doc.js";
import { BuiltinMemoryDoc, markMemoryDeletion, type BuiltinMemoryDocState, type BuiltinMemoryFloorCursor, type BuiltinMemoryDeliveryItem, type BuiltinMemoryPendingPurge } from "./summary-source-doc.js";
import { RAW_RAG_EMBED_RECALL_MS, withinRecallBudget } from "./auto-recall-budget.js";
import { AuthorizedHistory } from "./authorized-history.js";
import { updateHistoryBoundary } from "./authorized-history-access.js";
import { authorityEpoch, contextAuthorityStampInTx, clearNativeBindings } from "./native-memory-scope.js";
import { revokeAgentNotes } from "./topic-api-handover.js";
import { recallDefaults } from "./memory-preferences.js";
import { purgePreferences } from "./memory-preferences-state.js";
import { purgeWorkspaceMemory } from "./workspace-memory-state.js";
import type { ResolvedRawRagProviderModel } from "./rawrag-client.js";
import type { LocalRawRagRuntime } from "./rawrag-local-runtime.js";
import { RawRagService } from "./rawrag-service.js";
export { BuiltinMemoryDoc, type BuiltinMemoryDocState, type BuiltinMemoryFloorCursor, type BuiltinMemoryDeliveryItem, type BuiltinMemoryPendingPurge } from "./summary-source-doc.js";
import { KuloProjectsDoc } from "./projects.js";
import { isWorkerRelayCommitted } from "./scheduler-relay.js";
import { SettingsAssistantDoc, isActiveSettingsConversation } from "./settings-doc.js";
import { KuloStateDoc, isOrchestratorConversation, isTicketUnfinished } from "./state.js";
import { KuloWorkingMemoryDoc, isSuspiciousMemoryInstruction, type WorkingMemoryRecord } from "./working-memory.js";

export { collectAllConversationIds };
export { buildMemoryContextReplace, findTrailingUserContribution } from "./builtin-memory-entries.js";

const BG = BACKGROUND_CONTEXT;
const CFG = { scanMs: 180_000, quietMs: 300_000, minChars: 200, maxDeliveries: 512 };

const topicStateResolver = (
  topics: Readonly<Record<string, { deletedAt?: number; projectId?: string | null }>> = {},
) => (id: string) =>
  topics[id] ? { deleted: topics[id]!.deletedAt !== undefined, projectId: topics[id]!.projectId ?? null } : undefined;

export class BuiltinMemoryError extends KuloHttpError {
  constructor(status: number, code: string, message: string) {
    super(status, code, message);
    this.name = "BuiltinMemoryError";
  }
}
const fail = (status: number, code: string, msg: string): never => {
  throw new BuiltinMemoryError(status, code, msg);
};

export interface BuiltinMemoryServiceDeps {
  stateDir: string; getHarness: () => Harness; redact: (text: string) => string;
  scheduleIdleFlush?: (input: { conversationId: number; headEntryId: number; clearEpoch: number; engineEpoch: number }, context: Context) => Promise<boolean>;
  abortIdleFlushTasks?: (context: Context) => Promise<void>;
  onModeChanged?: (state: BuiltinMemoryStateView) => void | Promise<void>;
  onStoreWrite?: () => void; isClusterStandbyActive?: () => boolean;
  onPurge?: (purge: BuiltinMemoryPendingPurge, ctx: Context) => Promise<void>;
  onRevokeAll?: () => Promise<void>; historyPaused?: () => boolean;
  isConversationBusy?: (conversationId: number) => boolean; now?: () => number;
  resolveProviderModel?: (providerId: string, modelId: string) => Promise<ResolvedRawRagProviderModel | undefined>;
  localRawRagRuntime?: LocalRawRagRuntime;
  ambient?: () => Pick<AmbientModelService, "status" | "completeDedicatedBackgroundJson">;
  maintenancePaused?: () => boolean;
}

async function advanceFloors(tx: Tx, doc: BuiltinMemoryDocState, convIds?: readonly number[], restrictHistory = true): Promise<void> {
  if (restrictHistory) doc.historyFloors ??= {};
  for (const cid of convIds ?? collectAllConversationIds(await tx.doc(KuloStateDoc))) {
    if (!Number.isSafeInteger(cid) || cid <= 0) continue;
    const latest = Number((await tx.latestEntryId(cid as ConversationId)) ?? 0);
    const key = String(cid);
    if (restrictHistory) doc.historyFloors![key] = Math.max(doc.historyFloors![key] ?? 0, latest);
    const prev = doc.floorCursors[key]?.cutoffEntryId ?? 0;
    if (latest > prev || !doc.floorCursors[key]) doc.floorCursors[key] = { cutoffEntryId: Math.max(prev, latest) };
  }
}

export class BuiltinMemoryService {
  readonly #d: BuiltinMemoryServiceDeps;
  readonly store: BuiltinMemoryStore;
  readonly history: AuthorizedHistory;
  readonly rawRag: RawRagService;
  readonly #q = new SerialQueue();
  #doc: BuiltinMemoryDocState = plainJson(BuiltinMemoryDoc.definition.initial()) as unknown as BuiltinMemoryDocState;
  #s = { appliedEpoch: 0, lastSeq: 0, ready: false, scrubBlocked: false, failoverPaused: false, idleScanning: false, closed: false };
  #replicaClearConfirmed: boolean | undefined;
  #sleepActive = false;
  get sleepActive() { return this.#sleepActive; }
  #idleTimer: ReturnType<typeof setInterval> | null = null;
  #emptyCache = new Map<number, string[]>();
  #externalBusyCheck: ((conversationId: number) => boolean) | undefined;

  constructor(deps: BuiltinMemoryServiceDeps) {
    this.#d = deps;
    this.store = new BuiltinMemoryStore({ stateDir: deps.stateDir, now: this.#now });
    this.history = new AuthorizedHistory({
      stateDir: deps.stateDir, getHarness: deps.getHarness, redact: deps.redact,
      active: this.isEffectiveActive, shared: this.isSharedEffectiveActive,
      busy: cid => !!(deps.isConversationBusy?.(cid) || this.#externalBusyCheck?.(cid)),
      paused: () => this.#s.failoverPaused || this.#s.scrubBlocked || !!deps.historyPaused?.(),
    });
    this.rawRag = new RawRagService({
      stateDir: deps.stateDir, getHarness: deps.getHarness, store: this.store, historyIndex: this.history.index,
      authorizeHistoryIndex: chunks => this.history.authorizeIndex(chunks),
      redact: deps.redact, isMemoryActive: this.isEffectiveActive,
      isPaused: () => this.#s.failoverPaused || this.#s.scrubBlocked || !!deps.historyPaused?.(),
      getClearEpoch: () => this.#s.appliedEpoch,
      resolveProviderModel: deps.resolveProviderModel,
      localRuntime: deps.localRawRagRuntime,
      now: deps.now,
    });
    this.history.setRawRag(this.rawRag);
    this.store.setOnWrite(() => {
      deps.onStoreWrite?.();
      this.rawRag.scheduleIndexing();
    });
  }

  #h = () => this.#d.getHarness();
  #now = () => this.#d.now?.() ?? Date.now();
  #assertShared = () => {
    if (!this.isSharedEffectiveActive()) fail(403, "builtin_shared_disabled", "当前未开启工作目录的共享记忆。");
  };
  #cleanText = (raw: string) => {
    const flat = raw.replace(/\s+/g, " ").trim();
    const cleaned = this.#d.redact(redactSecrets(redactSensitiveText(flat))).replace(/\s+/g, " ").trim();
    return this.#d.redact(cleaned);
  };
  #topicIdFor = async (cid: string | number, ctx: Context) => {
    const state = await this.#h().snapshot(KuloStateDoc, ctx);
    const key = String(cid);
    return key === "root" && state?.topics?.root ? "root" : state?.conversationToTopic?.[key];
  };
  #readDoc = async (ctx: Context = BG): Promise<BuiltinMemoryDocState> => {
    const snap = await this.#h().snapshot(BuiltinMemoryDoc, ctx);
    return snap ? (this.#doc = plainJson(snap) as unknown as BuiltinMemoryDocState) : this.#doc;
  };
  #commitDoc = async <T>(fn: (doc: BuiltinMemoryDocState, tx: Tx) => T | Promise<T>, ctx: Context): Promise<T> => {
    const res = await this.#h().commit(async (tx) => fn(await tx.doc(BuiltinMemoryDoc) as unknown as BuiltinMemoryDocState, tx), ctx);
    await this.#readDoc(ctx);
    return res;
  };
  #syncMeta = async () => {
    const meta = await this.store.getMetaSnapshot().catch(() => undefined);
    if (meta) Object.assign(this.#s, { appliedEpoch: meta.appliedClearEpoch, lastSeq: meta.lastAppliedSeq });
  };
  #applyClear = async (targetEpoch: number, revokeReason: string | null, ctx: Context) => {
    Object.assign(this.#s, { appliedEpoch: (await this.store.clearAll(targetEpoch)).appliedClearEpoch, lastSeq: 0 });
    if (revokeReason) await revokeBuiltinRecalls(this.#h(), { clearEpochBelow: targetEpoch }, revokeReason, ctx);
  };

  get clearBarrierActive(): boolean {
    return this.#s.appliedEpoch < this.#doc.clearTargetEpoch;
  }
  get isBlocked(): boolean {
    return !this.#s.ready || this.#s.scrubBlocked || this.#s.failoverPaused || this.clearBarrierActive;
  }
  setScrubBlocked = (v: boolean): void => void (this.#s.scrubBlocked = v);
  get replicaPaused(): boolean { return this.#s.failoverPaused; }
  setFailoverPaused = (v: boolean): void => void (this.#s.failoverPaused = v);
  setReplicaClearConfirmed = (v: boolean | undefined): void => void (this.#replicaClearConfirmed = v);
  /** Registers an external turn-busy predicate (e.g. `MainBrainAcpRunner.isBusy`) so idle flush skips active ACP turns. */
  setExternalBusyCheck = (fn: ((conversationId: number) => boolean) | undefined): void => void (this.#externalBusyCheck = fn);
  hydratePaused = (ctx: Context = BG) => this.#q.run(() => this.#readDoc(ctx).then(() => this.#syncMeta()));
  isEffectiveActive = (): boolean => !this.#s.closed && !this.isBlocked && Boolean(this.#doc.enabled);
  isSharedEffectiveActive = (): boolean => this.isEffectiveActive();
  getActiveMemoryMode = (): ActiveMemoryMode => (this.isEffectiveActive() ? "builtin" : "none");
  getExternalMemoryMode = (): ExternalMemoryMode | "none" => (this.isSharedEffectiveActive() ? "builtin" : "none");
  getCurrentEpochs = () => ({ clearTargetEpoch: this.#doc.clearTargetEpoch, engineEpoch: this.#doc.engineEpoch });
  getFloorCursor = (cid: number): BuiltinMemoryFloorCursor | undefined => this.#doc.floorCursors?.[String(cid)];
  getClusterMeta = (): BuiltinMemoryClusterMeta => ({
    clearTargetEpoch: this.#doc.clearTargetEpoch, appliedClearEpoch: this.#s.appliedEpoch, lastAppliedSeq: this.#s.lastSeq,
  });
  buildStateView = (doc: BuiltinMemoryDocState = this.#doc): BuiltinMemoryStateView => compact({
    enabled: Boolean(doc.enabled), revision: doc.revision, clearTargetEpoch: doc.clearTargetEpoch,
    appliedClearEpoch: this.#s.appliedEpoch, engineEpoch: doc.engineEpoch, clearedAt: doc.clearedAt,
    blocked: this.isBlocked ? true : undefined, replicaPaused: this.replicaPaused || undefined,
    replicaClearConfirmed: this.#d.isClusterStandbyActive?.() && this.#replicaClearConfirmed !== undefined
      ? this.#replicaClearConfirmed : undefined,
  });
  getStateView = async (ctx: Context = BG): Promise<BuiltinMemoryStateView> => {
    const doc = await this.#readDoc(ctx);
    await this.#syncMeta();
    return this.buildStateView(doc);
  };

  async start(ctx: Context = BG): Promise<void> {
    if (this.#s.closed) return;
    const prevActive = this.isEffectiveActive();
    await this.#q.run(async () => {
      const doc = await this.#readDoc(ctx);
      await this.#syncMeta();
      if (this.#s.appliedEpoch < doc.clearTargetEpoch) await this.#applyClear(doc.clearTargetEpoch, "clear_recovery", ctx);
      if (!doc.initializedWatermarks || !doc.historyFloors || !doc.autoSummaryFloors
        || (doc.enabled && !doc.historyConsent)) {
        await this.#commitDoc(async (cur, tx) => {
          // Old versions merged maintenance and revocation watermarks. If the engine
          // ever switched or cleared, use the stricter bound until a new turn arrives.
          cur.historyFloors ??= cur.clearTargetEpoch || cur.engineEpoch > 1
            ? Object.fromEntries(Object.entries(cur.floorCursors).map(([id, c]) => [id, c.cutoffEntryId]))
            : {};
          // A resumed or retried pre-upgrade input must not become a new automatic summary.
          if (!cur.autoSummaryFloors) {
            cur.autoSummaryFloors = {};
            for (const cid of collectAllConversationIds(await tx.doc(KuloStateDoc))) {
              cur.autoSummaryFloors[String(cid)] = Number(await tx.latestEntryId(cid as ConversationId) ?? 0);
            }
          }
          await updateHistoryBoundary(tx, cur, Boolean(cur.enabled));
          if (cur.initializedWatermarks) return;
          await advanceFloors(tx, cur, undefined, false);
          cur.initializedWatermarks = true;
        }, ctx);
      }
      this.#s.ready = true;
      await this.#drainPurgesLocked(ctx);
      await this.#drainDeliveriesLocked(ctx);
    });
    if (prevActive !== this.isEffectiveActive()) await this.#d.onModeChanged?.(this.buildStateView());
    this.history.schedule();
    void this.rawRag.start(ctx).catch(() => {});
    this.#ensureIdleTimer();
  }
  #ensureIdleTimer(): void {
    if (this.#idleTimer || process.env.VITEST) return;
    this.#idleTimer = setInterval(() => void this.runIdleMaintenanceTick(BG).catch(() => console.warn("[KuloBuiltinMemory] Idle maintenance incomplete")), CFG.scanMs);
    this.#idleTimer.unref?.();
  }
  async close(): Promise<void> {
    this.#s.closed = true;
    if (this.#idleTimer) clearInterval(this.#idleTimer);
    this.#idleTimer = null;
    await this.#q.drain();
    await this.rawRag.close();
    await this.history.close();
    await this.store.close();
  }

  async setEnabled(enabled: boolean, expectedRevision: number, ctx: Context = BG): Promise<BuiltinMemoryStateView> {
    if (typeof enabled !== "boolean") fail(400, "invalid_builtin_memory_request", "启用状态必须为布尔值。");
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) fail(400, "invalid_builtin_memory_request", "配置版本号无效。");
    return this.#q.run(async () => {
      const changed = await this.#commitDoc(async (doc, tx) => {
        if (doc.revision !== expectedRevision) fail(409, "builtin_memory_conflict", "内置记忆设置已在其他窗口更新，请重试。");
        if (doc.enabled === enabled) return false;
        const wasOff = !doc.enabled;
        Object.assign(doc, { enabled, userExplicitlyDisabled: !enabled, revision: doc.revision + 1, engineEpoch: doc.engineEpoch + 1 });
        if (wasOff && enabled) {
          await advanceFloors(tx, doc);
          doc.initializedWatermarks = true;
        }
        await updateHistoryBoundary(tx, doc, enabled);
        await revokeAgentNotes(tx, false, this.#externalBusyCheck);
        return true;
      }, ctx);
      const view = this.buildStateView();
      if (changed) {
        this.history.schedule();
        if (!enabled) await this.#d.abortIdleFlushTasks?.(ctx).catch(() => {});
        await this.#d.onModeChanged?.(view);
      }
      return view;
    });
  }

  async clearAll(input: { confirm: true; expectedEpoch: number; operationId: string }, ctx: Context = BG): Promise<BuiltinMemoryStateView> {
    const opId = input.operationId?.trim();
    if (input.confirm !== true || !opId || opId.length > 128 || /[\x00-\x1f\x7f]/.test(opId) || !Number.isSafeInteger(input.expectedEpoch) || input.expectedEpoch < 0) {
      fail(400, "invalid_builtin_memory_clear", "清空内置记忆请求无效。");
    }
    return this.#q.run(async () => {
      const now = this.#now();
      const txOut = await this.#commitDoc(async (doc, tx) => {
        if (doc.lastClearOp?.operationId === opId) {
          if (this.replicaPaused) fail(409, "builtin_memory_clear_conflict", "接管后请重新确认清空。");
          return { dedup: true, targetEpoch: doc.lastClearOp.targetEpoch };
        }
        if (doc.clearTargetEpoch !== input.expectedEpoch) fail(409, "builtin_memory_clear_conflict", "内置记忆状态已变更，请刷新后重试。");
        const nextEpoch = doc.clearTargetEpoch + 1;
        Object.assign(doc, {
          clearTargetEpoch: nextEpoch, revision: doc.revision + 1, engineEpoch: doc.engineEpoch + 1, clearedAt: now,
          summarySources: {}, summaryFiles: {}, summaryRevision: (doc.summaryRevision ?? 0) + 1,
          lastClearOp: { operationId: opId, targetEpoch: nextEpoch, clearedAt: now }, pendingDeliveries: {}, initializedWatermarks: true,
        });
        if (this.#d.onRevokeAll) doc.pendingRevokeAll = true;
        await advanceFloors(tx, doc);
        purgePreferences(doc);
        await clearNativeBindings(tx);
        await updateHistoryBoundary(tx, doc, Boolean(doc.enabled), true);
        // Bump revisions along with MEMORY.md to reject stale open editors.
        await revokeAgentNotes(tx, true, this.#externalBusyCheck);
        const state = await tx.doc(KuloStateDoc);
        purgeWorkspaceMemory(state, () => true);
        if (state.workspaceMemory?.sharedNeedsReview) state.workspaceMemory = { entries: [], receipts: {}, sharedNeedsReview: true };
        else delete state.workspaceMemory;
        return { dedup: false, targetEpoch: nextEpoch };
      }, ctx);
      this.#replicaClearConfirmed = this.#d.isClusterStandbyActive?.() ? false : undefined;
      await this.#drainClearEffectsLocked(ctx);
      this.#emptyCache.clear();
      await this.#d.abortIdleFlushTasks?.(ctx).catch(() => {});
      if (this.#s.appliedEpoch < txOut.targetEpoch || this.#s.failoverPaused) {
        await this.#applyClear(txOut.targetEpoch, null, ctx);
        if (this.#s.failoverPaused) {
          await fs.promises.rm(path.join(this.#d.stateDir, BUILTIN_MEMORY_FAILOVER_PAUSE_FILE), { force: true });
          await this.#commitDoc(doc => { delete doc.unverifiedReplica; }, ctx);
          Object.assign(this.#s, { failoverPaused: false, ready: true });
          this.#ensureIdleTimer();
        }
      }
      if (!txOut.dedup) await revokeBuiltinRecalls(this.#h(), { clearEpochBelow: txOut.targetEpoch }, "builtin_memory_clear", ctx);
      this.rawRag.onMemoryCleared();
      this.history.schedule();
      const view = this.buildStateView();
      await this.#d.onModeChanged?.(view);
      return view;
    });
  }

  #sanitizeStrict(content: string): string {
    const cleaned = this.#cleanText(content);
    if (!cleaned) fail(400, "empty_memory_content", "记忆内容不能为空。");
    if (cleaned.length > 1_200) fail(400, "memory_too_long", "单条内置记忆长度不能超过 1200 字符。");
    if (!isSafeMemoryText(cleaned)) fail(400, "unsafe_memory_content", "记忆内容包含敏感凭据，已拒绝写入。");
    if (isSuspiciousMemoryInstruction(cleaned)) fail(400, "suspicious_memory_instruction", "记忆内容包含可疑指令片段，已拒绝写入。");
    return cleaned;
  }
  #topicResolver = async (ctx: Context) => topicStateResolver((await this.#h().snapshot(KuloStateDoc, ctx))?.topics);
  async restorePermit(ctx: Context) {
    const h = this.#h();
    const [state, projects, personality, doc] = await Promise.all([
      h.snapshot(KuloStateDoc, ctx), h.snapshot(KuloProjectsDoc, ctx), h.snapshot(PersonalityDoc, ctx), this.#readDoc(ctx),
    ]);
    return sleepAccess(state, projects, doc, privateRecallMask(personality)).authorize;
  }

  async #revoke(ids: string[] | undefined, ctx: Context) {
    if (ids?.length) await revokeBuiltinRecalls(this.#h(), { memoryIds: new Set(ids) }, "memory_revision", ctx);
  }

  #retainLocked = (epochs: { clearTargetEpoch: number; engineEpoch: number }, sharedReq: boolean, payload: BuiltinMemoryRetainInput, relayKey?: string) =>
    this.#q.run(async () => {
      const permit = await this.restorePermit(BG);
      if (!this.isEffectiveActive() || this.isBlocked || this.#doc.clearTargetEpoch !== epochs.clearTargetEpoch
        || this.#doc.engineEpoch !== epochs.engineEpoch) {
        fail(409, "builtin_memory_epoch_changed", "内置记忆状态已变更，请重试。");
      }
      if (sharedReq) this.#assertShared();
      if (relayKey !== undefined && !await this.#h().commit((tx) => isWorkerRelayCommitted(tx, payload.ticketId!, relayKey), BG)) {
        fail(409, "ticket_relay_expired", "工单回传已失效。");
      }
      const res = await this.store.retain(payload, permit);
      await this.#revoke(res.removedIds, BG);
      this.#s.lastSeq = Math.max(this.#s.lastSeq, res.seq);
      return res;
    });

  async retainFromTool(
    input: { caller: MemoryCallerContext; bank: MemoryBank; content: string; scope?: BuiltinMemoryScopeKind; category?: BuiltinMemoryCategory; callId: string },
    ctx: Context = BG,
  ): Promise<{ id: string; bank: MemoryBank; inserted: boolean }> {
    if ("source" in input) fail(400, "builtin_memory_source", "记忆来源由系统指定。");
    if (!this.isEffectiveActive()) fail(409, "builtin_memory_inactive", "内置记忆当前未激活。");
    if (input.bank === "shared") this.#assertShared();
    const epochs = this.getCurrentEpochs();
    const safe = this.#sanitizeStrict(input.content);
    if (input.bank === "private") {
      if (input.caller.role !== "router") fail(403, "private_memory_denied", "执行者不能写入个人记忆。");
      const hit = findMatchingForgottenTerm(safe, forgottenForScope(await this.#h().snapshot(PersonalityDoc, ctx), input.caller.projectId));
      if (hit) fail(400, "forgotten_memory_term", "拒绝写入已遗忘的内容。");
    }
    const topicId = await this.#topicIdFor(input.caller.conversationId, ctx);
    const reqScope: BuiltinMemoryScopeKind = input.bank === "shared" ? "project" : input.scope ?? (input.caller.projectId ? "project" : "global");
    const scopeKind: BuiltinMemoryScopeKind = reqScope === "topic" && !topicId ? (input.caller.projectId ? "project" : "global")
      : reqScope === "project" && !input.caller.projectId ? "global" : reqScope;
    const convNum = Number(input.caller.conversationId);
    const eventTs = typeof input.caller.sourceTimestamp === "number" && Number.isFinite(input.caller.sourceTimestamp) && input.caller.sourceTimestamp > 0
      ? input.caller.sourceTimestamp : this.#now();
    const { id, bank, inserted } = await this.#retainLocked(epochs, input.bank === "shared", compact({
      callerRole: input.caller.role, bank: input.bank, scopeKind,
      projectId: input.caller.projectId || undefined, topicId: topicId && input.bank === "private" ? topicId : undefined,
      conversationId: Number.isSafeInteger(convNum) ? convNum : undefined, ticketId: input.caller.ticketId || undefined,
      ownerAgentId: input.caller.workerRole ?? input.caller.role,
      sourceBinding: input.caller.ticketId ? `ticket:${input.caller.ticketId}:${input.caller.runEpoch}` : "personal-tool",
      source: "tool" as const, sourceId: `tool:${input.bank}:${input.callId}`,
      evidenceLevel: input.caller.role === "router" ? ("user_decision" as const) : ("ticket_outcome" as const),
      category: input.category ?? "fact", content: safe, expectedAppliedClearEpoch: epochs.clearTargetEpoch, now: eventTs,
    }));
    return { id, bank, inserted };
  }
  async retainExternalMcpMemory(input: { ticket: Readonly<TicketRecord>; runId: string; title: string; content: string }, _ctx: Context = BG): Promise<{ id: string; bank: MemoryBank }> {
    this.#assertShared();
    if (!input.ticket.projectId || input.ticket.memberExecution) fail(403, "builtin_shared_disabled", "本任务无法写入工作目录的共享记忆。");
    const epochs = this.getCurrentEpochs();
    const safe = this.#sanitizeStrict(`${input.title.trim()}: ${input.content.trim()}`);
    const hash = createHash("sha256").update(`${input.runId}\0${safe}`).digest("hex").slice(0, 24);
    const { id, bank } = await this.#retainLocked(epochs, true, {
      callerRole: "worker", bank: "shared", scopeKind: "project", projectId: input.ticket.projectId,
      conversationId: input.ticket.workerConversationId, ticketId: input.ticket.id, source: "tool",
      sourceBinding: `external-mcp:${input.runId}`, ownerAgentId: input.ticket.role,
      sourceId: `external-mcp:${input.runId}:${hash}`, evidenceLevel: "ticket_outcome", category: "fact",
      content: safe, expectedAppliedClearEpoch: epochs.clearTargetEpoch, now: this.#now(),
    }, input.ticket.finalRelay?.runEpoch === input.ticket.runEpoch ? input.ticket.finalRelay.key : undefined);
    return { id, bank };
  }

  #recallScoped = async (
    query: string,
    o: {
      callerRole: "router" | "worker"; bank: MemoryBank; projectId?: string; conversationId?: string | number;
      scopeFilter?: BuiltinMemoryScopeKind; limit: number; afterMs?: number; beforeMs?: number;
      deep?: boolean; localReadOnly?: boolean; embedTimeoutMs?: number; rerankTimeoutMs?: number; rerankMinScore?: number;
      onRecallMeta?: (meta: { totalMatched: number; truncated: boolean }) => void;
    },
    ctx: Context,
  ) => {
    const epoch = this.#doc.clearTargetEpoch;
    let meta: { totalMatched: number; truncated: boolean } | undefined;
    const mask = async () => o.bank === "private" ? privateRecallMask(await this.#h().snapshot(PersonalityDoc, ctx), o.projectId) : undefined;
    const rawRagOn = !o.localReadOnly && this.rawRag.isEnabled();
    const embed = () => this.rawRag.embedQueryForRecall(query, {
      timeoutMs: o.embedTimeoutMs ?? (o.deep ? 4_000 : RAW_RAG_EMBED_RECALL_MS), softDeadline: true,
    });
    const emb = rawRagOn && query.trim() && o.embedTimeoutMs !== 0
      ? await (o.embedTimeoutMs === undefined ? embed() : withinRecallBudget(embed, o.embedTimeoutMs))
      : undefined;
    const useRerank = Boolean(o.deep && rawRagOn && this.rawRag.hasRerank() && o.rerankTimeoutMs !== 0);
    const vecFilter = emb ? this.rawRag.getVectorFilter(useRerank) : undefined;
    const fetchLim = useRerank ? Math.min(20, Math.max(o.limit * 2, 16)) : o.limit;
    const hits = await this.store.recall(query, compact({
      excludePrivate: await mask(), localReadOnly: o.localReadOnly,
      callerRole: o.callerRole, bank: o.bank, projectId: o.projectId || undefined,
      topicId: o.conversationId !== undefined ? (await this.#topicIdFor(o.conversationId, ctx)) || undefined : undefined,
      scopeFilter: o.scopeFilter, limit: fetchLim, afterMs: o.afterMs, beforeMs: o.beforeMs,
      queryVector: emb?.queryVector, embeddingModel: emb?.embeddingModel,
      minCosine: vecFilter?.minCosine, relativeDrop: vecFilter?.relativeDrop,
      onRecallMeta: (m: { totalMatched: number; truncated: boolean }) => { meta = m; },
      resolveTopicState: o.bank === "private" ? await this.#topicResolver(ctx) : undefined, now: this.#now(),
    }));
    const current = hits.length ? await mask() : undefined;
    if (!this.isEffectiveActive() || epoch !== this.#doc.clearTargetEpoch || (o.bank === "shared" && !this.isSharedEffectiveActive())) return [];
    const visible = current ? hits.filter(h => !current(h.content, h.projectId)) : hits;
    const ranked = useRerank && query.trim()
      ? await this.rawRag.rerankMemoryHits(query, visible, o.limit, compact({ timeoutMs: o.rerankTimeoutMs, minScore: o.rerankMinScore }))
      : visible.slice(0, o.limit);
    if (meta) o.onRecallMeta?.(visible.length === hits.length ? { totalMatched: meta.totalMatched, truncated: meta.totalMatched > ranked.length } : { totalMatched: visible.length, truncated: visible.length > ranked.length });
    return ranked;
  };
  recallForTool = async (
    input: {
      caller: MemoryCallerContext; bank: MemoryBank; query: string; scope?: BuiltinMemoryScopeKind;
      limit?: number; afterMs?: number; beforeMs?: number; includeDefaults?: boolean; localReadOnly?: boolean;
      embedTimeoutMs?: number; rerankTimeoutMs?: number; rerankMinScore?: number;
      onRecallMeta?: (meta: { totalMatched: number; truncated: boolean }) => void;
    },
    ctx: Context = BG,
  ): Promise<BuiltinMemoryRecallHit[]> => {
    if (!this.isEffectiveActive() || (input.bank === "shared" && !this.isSharedEffectiveActive())) return [];
    const { caller, bank, query, scope, afterMs, beforeMs, limit = 6 } = input;
    const epoch = this.#doc.clearTargetEpoch;
    const hits = await this.#recallScoped(query, {
      callerRole: caller.role, bank, projectId: caller.projectId, conversationId: caller.conversationId,
      scopeFilter: scope, limit, afterMs, beforeMs, deep: true, localReadOnly: input.localReadOnly,
      embedTimeoutMs: input.embedTimeoutMs, rerankTimeoutMs: input.rerankTimeoutMs, rerankMinScore: input.rerankMinScore,
      onRecallMeta: input.onRecallMeta,
    }, ctx);
    // An empty fact search doesn't disprove a confirmed default. Only explicit
    // private lookups may consult current preferences, never dated scans or workers.
    if (hits.length || input.localReadOnly || !input.includeDefaults || bank !== "private" || caller.role !== "router" || !query.trim()
      || afterMs != null || beforeMs != null || scope && scope !== (caller.projectId ? "project" : "global")) return hits;
    const defaults = await recallDefaults({ harness: this.#h(), memory: this, redact: this.#d.redact },
      caller.conversationId, caller.projectId, query);
    if (!this.isEffectiveActive() || epoch !== this.#doc.clearTargetEpoch) return [];
    if (defaults.length) input.onRecallMeta?.({ totalMatched: defaults.length, truncated: defaults.length > limit });
    return defaults.slice(0, limit);
  };

  async enqueueFlushDeliveriesInTx(
    tx: Tx,
    input: {
      conversationId: number; records: readonly WorkingMemoryRecord[]; forgottenTerms: readonly { term: string }[];
      expectedClearEpoch?: number; expectedEngineEpoch?: number; advanceIdleFloorEntryId?: number; advanceIdleFloorCharOffset?: number;
    },
  ): Promise<number> {
    if (!this.isEffectiveActive()) return 0;
    const doc = await tx.doc(BuiltinMemoryDoc) as unknown as BuiltinMemoryDocState;
    if (!doc.enabled || (input.expectedClearEpoch !== undefined && doc.clearTargetEpoch !== input.expectedClearEpoch)
      || (input.expectedEngineEpoch !== undefined && doc.engineEpoch !== input.expectedEngineEpoch)) return 0;
    const convKey = String(input.conversationId);
    const cutoff = doc.floorCursors?.[convKey]?.cutoffEntryId ?? 0;
    const now = this.#now();
    let added = 0;
    doc.pendingDeliveries ??= {};
    for (const rec of input.records) {
      if ((rec.status !== "active" && rec.status !== "resolved") || (rec.provenance.entryId !== undefined && rec.provenance.entryId <= cutoff)) continue;
      const safe = this.#cleanText(rec.summary);
      if (!safe || this.#d.redact(safe) !== safe || !isSafeMemoryText(safe) || isSuspiciousMemoryInstruction(safe) || input.forgottenTerms.some((t) => matchesForgottenTerm(safe, t.term))) continue;
      const scopeKind: BuiltinMemoryScopeKind = rec.bucketId === "global" ? "global"
        : rec.bucketId.startsWith("project:") && rec.provenance.projectId ? "project" : rec.provenance.topicId ? "topic" : "global";
      const category = rec.category === "event" ? ("fact" as const) : rec.category;
      const sourceId = `flush:${rec.id}:${rec.fingerprint}`;
      const safeSupersedes = rec.supersedesId && isSafeMemoryText(rec.supersedesId)
        && this.#d.redact(redactSecrets(redactSensitiveText(rec.supersedesId))) === rec.supersedesId
        ? rec.supersedesId : undefined;
      doc.pendingDeliveries[sourceId] = compact({
        sourceId, bank: "private" as const, scopeKind, ownerAgentId: "router",
        sourceBinding: `flush:${rec.provenance.sourceRole ?? "unknown"}`,
        projectId: rec.provenance.projectId || undefined, topicId: rec.provenance.topicId || undefined,
        conversationId: rec.provenance.conversationId, source: "flush" as const, sourceEntryId: rec.provenance.entryId,
        evidenceLevel: rec.evidenceLevel, category, status: rec.status === "resolved" ? ("resolved" as const) : undefined,
        supersedesId: safeSupersedes,
        durability: category === "commitment" || category === "decision" || scopeKind === "global" ? ("permanent" as const) : ("temporary" as const),
        content: safe, clearEpoch: doc.clearTargetEpoch, engineEpoch: doc.engineEpoch, createdAt: rec.updatedAt || now,
      });
      added += 1;
    }
    if (input.advanceIdleFloorEntryId !== undefined) {
      const prev = doc.floorCursors[convKey];
      const nextOff = input.advanceIdleFloorCharOffset ?? 0;
      if (isCursorAhead(input.advanceIdleFloorEntryId, nextOff, prev?.cutoffEntryId ?? 0, prev?.cutoffCharOffset ?? 0)) {
        doc.floorCursors[convKey] = compact({ cutoffEntryId: input.advanceIdleFloorEntryId, cutoffCharOffset: nextOff > 0 ? nextOff : undefined });
      }
    }
    const keys = Object.keys(doc.pendingDeliveries);
    if (keys.length > CFG.maxDeliveries) keys.slice(0, keys.length - CFG.maxDeliveries).forEach((k) => delete doc.pendingDeliveries[k]);
    return added;
  }

  drainOutbox = async (ctx: Context = BG): Promise<void> => {
    await this.#readDoc(ctx);
    await this.#q.run(() => this.#drainDeliveriesLocked(ctx));
  };
  async #drainDeliveriesLocked(ctx: Context): Promise<void> {
    if (this.isBlocked || !this.#doc.enabled) return;
    const doc = await this.#readDoc(ctx);
    const entries = Object.values(doc.pendingDeliveries ?? {});
    if (!entries.length) return;
    const h = this.#h();
    const [liveState, liveProjects, personality] = await Promise.all([h.snapshot(KuloStateDoc, ctx), h.snapshot(KuloProjectsDoc, ctx), h.snapshot(PersonalityDoc, ctx)]);
    const done: string[] = [];
    for (const item of entries) {
      const stale = item.clearEpoch !== doc.clearTargetEpoch || item.engineEpoch !== doc.engineEpoch;
      if (!stale && (!this.isEffectiveActive() || (item.bank === "shared" && !this.isSharedEffectiveActive()))) break;
      const liveTopicId = item.conversationId !== undefined ? (liveState?.conversationToTopic?.[String(item.conversationId)] ?? item.topicId) : item.topicId;
      const ticket = item.ticketId ? liveState?.tickets[item.ticketId] : undefined;
      const drop = stale || (item.bank === "shared" && (!ticket || ticket.memberExecution))
        || Boolean(liveTopicId && liveState?.topics?.[liveTopicId]?.deletedAt !== undefined)
        || Boolean(item.projectId && (!liveProjects?.projects?.[item.projectId] || liveProjects.projects[item.projectId]?.deletedAt !== undefined))
        || (item.bank === "private" && Boolean(findMatchingForgottenTerm(item.content, forgottenForScope(personality, item.projectId))));
      if (drop || (item.relayKey !== undefined && (!item.ticketId || !await h.commit((tx) => isWorkerRelayCommitted(tx, item.ticketId!, item.relayKey!), ctx)))) {
        done.push(item.sourceId);
        continue;
      }
      try {
        const { clearEpoch: _c, engineEpoch: _e, createdAt, relayKey: _key, ...fields } = item;
        const res = await this.store.retain(compact({
          ...fields, callerRole: (item.bank === "private" ? "router" : "worker") as "router" | "worker",
          projectId: item.projectId || undefined, topicId: liveTopicId || undefined, ticketId: item.ticketId || undefined,
          expectedAppliedClearEpoch: doc.clearTargetEpoch, now: createdAt,
        }), sleepAccess(liveState, liveProjects, doc, privateRecallMask(personality)).authorize);
        await this.#revoke(res.removedIds, ctx);
        this.#s.lastSeq = Math.max(this.#s.lastSeq, res.seq);
        done.push(item.sourceId);
      } catch (err) {
        if (err instanceof BuiltinMemoryStoreError && ["FORBIDDEN", "INVALID_ARGUMENT", "EPOCH_MISMATCH"].includes(err.code)) done.push(item.sourceId);
        else break;
      }
    }
    if (done.length) await this.#commitDoc((live) => done.forEach((id) => delete live.pendingDeliveries[id]), ctx);
  }

  async retainWorkerOrExternalReport(
    input: { source: "worklog" | "external_report"; sourceId: string; ticket: Readonly<TicketRecord>; content: string },
    ctx: Context = BG,
  ): Promise<boolean> {
    if (!this.isSharedEffectiveActive() || !input.ticket.projectId || input.ticket.memberExecution) return false;
    const epochs = this.getCurrentEpochs();
    const safe = this.#cleanText(input.content);
    if (!safe || !isSafeMemoryText(safe) || isSuspiciousMemoryInstruction(safe)) return false;
    const item: BuiltinMemoryDeliveryItem = {
      sourceId: input.sourceId, bank: "shared", scopeKind: "project", projectId: input.ticket.projectId,
      conversationId: input.ticket.workerConversationId, ticketId: input.ticket.id, source: input.source,
      evidenceLevel: "ticket_outcome", category: "worklog", durability: "temporary",
      content: safe.length > 1_200 ? `${safe.slice(0, 1_199).trimEnd()}…` : safe,
      clearEpoch: epochs.clearTargetEpoch, engineEpoch: epochs.engineEpoch, createdAt: this.#now(),
    };
    const key = input.source === "external_report" ? input.ticket.finalRelay?.key : undefined;
    const accepted = await this.#commitDoc(async (doc, tx) => {
      if (doc.clearTargetEpoch !== epochs.clearTargetEpoch || doc.engineEpoch !== epochs.engineEpoch) return false;
      if (key !== undefined && !await isWorkerRelayCommitted(tx, input.ticket.id, key)) return false;
      doc.pendingDeliveries[item.sourceId] = key === undefined ? item : { ...item, relayKey: key };
      return true;
    }, ctx);
    if (!accepted) return false;
    await this.drainOutbox(ctx);
    return true;
  }
  recallForWorkerTicket = (ticket: Readonly<TicketRecord>, query: string, limit = 6, _ctx: Context = BG): Promise<BuiltinMemoryRecallHit[]> =>
    !this.isSharedEffectiveActive() || !ticket.projectId || ticket.memberExecution
      ? Promise.resolve([])
      : this.store.recall(query, { callerRole: "worker", bank: "shared", projectId: ticket.projectId, scopeFilter: "project", limit, now: this.#now() });

  recallForVoice(input: VoiceRecallInput, ctx: Context = BG): Promise<{ privateText: string; sharedText: string }> {
    return recallForVoice({
      deps: this.#d,
      memory: this,
      getClearTargetEpoch: () => this.#doc.clearTargetEpoch,
      topicIdFor: this.#topicIdFor,
      recallScoped: this.#recallScoped,
    }, input, ctx);
  }
  forgetPrivateTerm = (term: string, ctx: Context = BG, projectId?: string | null) =>
    this.#q.run(async () => {
      await this.#commitDoc((doc) => {
        for (const [k, item] of Object.entries(doc.pendingDeliveries ?? {})) {
          if (item.bank === "private" && (projectId === undefined || (item.projectId ?? null) === projectId)
            && matchesForgottenTerm(item.content, term)) delete doc.pendingDeliveries[k];
        }
      }, ctx);
      this.history.schedule();
      const res = await this.store.forgetPrivateTerm(term, projectId, await this.restorePermit(ctx));
      if (res.removedIds.length || projectId !== undefined) await revokeBuiltinRecalls(this.#h(), {
        memoryIds: new Set(res.removedIds), preference: projectId === undefined ? undefined : { term, projectId },
      }, "forget", ctx);
      return res;
    });

  async schedulePurgeScope(
    scope: { kind: "topic" | "project"; targetId: string; conversationIds?: readonly number[] },
    ctx: Context = BG,
  ): Promise<void> {
    await this.#commitDoc((_doc, tx) => markMemoryDeletion(tx, compact({
      id: randomUUID(), kind: scope.kind, targetId: scope.targetId,
      conversationIds: scope.conversationIds?.length ? [...scope.conversationIds] : undefined, createdAt: this.#now(),
    })), ctx);
    this.history.schedule();
    await this.#q.run(() => this.#drainPurgesLocked(ctx));
  }
  async #drainClearEffectsLocked(ctx: Context) {
    if (!this.#doc.pendingRevokeAll || !this.#d.onRevokeAll) return;
    try {
      await this.#d.onRevokeAll();
      await this.#commitDoc(doc => { delete doc.pendingRevokeAll; }, ctx);
    } catch {
      console.warn("[KuloBuiltinMemory] Clear effects pending. Will retry from the durable clear record.");
    }
  }
  async #drainPurgesLocked(ctx: Context): Promise<void> {
    const purges = (await this.#readDoc(ctx)).pendingPurges ?? [];
    await this.#drainClearEffectsLocked(ctx);
    if (!purges.length) return;
    const doneIds = new Set<string>();
    for (const p of purges) {
      try {
        await this.#d.onPurge?.(p, ctx);
        const res = await this.store.purgeScope(compact({
          topicId: p.kind === "topic" ? p.targetId : undefined,
          projectId: p.kind === "project" ? p.targetId : undefined,
          conversationIds: p.conversationIds?.length ? p.conversationIds : undefined,
        }), await this.restorePermit(ctx));
        if (res.removedIds.length) await this.#commitDoc(live => {
          const pending = live.pendingPurges.find(x => x.id === p.id);
          if (pending) pending.revokedIds = [...(p.revokedIds ?? []), ...res.removedIds];
        }, ctx);
        const ids = new Set([...(p.revokedIds ?? []), ...res.removedIds]);
        if (ids.size) await revokeBuiltinRecalls(this.#h(), { memoryIds: ids }, "scope_purge", ctx);
        doneIds.add(p.id);
      } catch {
        console.warn("[KuloBuiltinMemory] Cleanup incomplete. Will resume from the durable deletion record.");
        break;
      }
    }
    if (doneIds.size) await this.#commitDoc((live) => void (live.pendingPurges = (live.pendingPurges ?? []).filter((p) => !doneIds.has(p.id))), ctx);
  }
  async retryCleanup(ctx: Context = BG) {
    await this.#q.run(() => this.#drainPurgesLocked(ctx));
    await this.history.drain();
  }
  onTopicMoved = (topicId: string, nextProjectId: string | null, ctx: Context = BG) =>
    this.#q.run(async () => {
      this.history.schedule();
      const moved = await this.store.reassignTopicProject(topicId, nextProjectId, await this.restorePermit(ctx));
      await this.#revoke([...moved.affectedIds, ...moved.removedIds], ctx);
      await this.#readDoc(ctx);
    });
  rebindArchivedRootConversation = (oldConvId: number, archivedTopicId: string, ctx: Context = BG): Promise<void> =>
    this.#q.run(async () => {
      await this.#commitDoc((live) => {
        for (const item of Object.values(live.pendingDeliveries ?? {})) if (item.conversationId === oldConvId && item.topicId === "root") item.topicId = archivedTopicId;
      }, ctx);
      const moved = await this.store.rebindConversationTopic(oldConvId, "root", archivedTopicId, await this.restorePermit(ctx));
      await this.#revoke([...moved.affectedIds, ...moved.removedIds], ctx);
    });

  async #sleep(ctx: Context) {
    if (new Date(this.#now()).getHours() < 3 || this.#d.maintenancePaused?.() || !fs.existsSync(this.store.dbPath)) return;
    const h = this.#h(), { clearTargetEpoch, engineEpoch } = this.getCurrentEpochs();
    let conversations: number[] = [], interrupted = false;
    const idle = () => !interrupted && !ctx.abortSignal?.aborted && this.isEffectiveActive() && !this.#d.historyPaused?.()
      && !this.#d.maintenancePaused?.() && this.#doc.clearTargetEpoch === clearTargetEpoch && this.#doc.engineEpoch === engineEpoch
      && !conversations.some(cid => this.#d.isConversationBusy?.(cid) || this.#externalBusyCheck?.(cid));
    const stamp = async (tx: Tx) => {
      const current = await tx.doc(KuloStateDoc), doc = await tx.doc(BuiltinMemoryDoc);
      if (!idle() || !doc.enabled || doc.unverifiedReplica || doc.clearTargetEpoch !== clearTargetEpoch || doc.engineEpoch !== engineEpoch
        || doc.pendingPurges.length || Object.keys(doc.pendingDeliveries).length || Object.values(current.tickets).some(isTicketUnfinished)) return;
      return sleepStamp(authorityEpoch(await contextAuthorityStampInTx(tx, 0)), current, doc);
    };
    const epoch = await h.commit(stamp, ctx);
    if (!epoch || !idle()) return;
    const [state, projects, personality, memory] = await Promise.all([
      h.snapshot(KuloStateDoc, ctx), h.snapshot(KuloProjectsDoc, ctx), h.snapshot(PersonalityDoc, ctx), this.#readDoc(ctx),
    ]);
    if (!state || memory.unverifiedReplica || memory.pendingPurges.length || Object.keys(memory.pendingDeliveries).length) return;
    const { admissible, authorize } = sleepAccess(state, projects, memory, privateRecallMask(personality));
    conversations = collectAllConversationIds(state);
    const fence = async (work: () => Promise<boolean>) => {
      const inspection = await h.inspect(ctx);
      if (inspection.tasks.some(t => /^(pi\.(generation|compact)|kulo\.(memory-flush|failure-recovery))/.test(t.record.kind))) {
        interrupted = true;
        return false;
      }
      return h.commit(async tx => {
        if (epoch !== await stamp(tx)) interrupted = true;
        return idle() && work();
      }, ctx);
    };
    const semantic = async () => {
      const ambient = this.#d.ambient?.();
      if (!ambient || !this.rawRag.isEnabled()) return;
      const status = await ambient.status();
      if (!status.running || status.mode !== "local-managed") return;
      const calibration = await this.rawRag.sleepCalibration(idle);
      if (calibration) return { calibration, complete: ambient.completeDedicatedBackgroundJson.bind(ambient) };
    };
    this.#sleepActive = true;
    try {
      for (const bank of ["private", "shared"] as const) {
        if (!idle() || (bank === "shared" && !this.isSharedEffectiveActive())) break;
        await this.store.runSleep({
          bank, now: this.#now, clearTargetEpoch, idle, authorize: admissible, restore: authorize, fence, semantic,
          onExpire: ids => this.#revoke(ids, ctx),
        });
      }
    } finally {
      this.#sleepActive = false;
      await this.#syncMeta();
    }
  }

  async runIdleMaintenanceTick(ctx: Context = BG): Promise<void> {
    if (this.#s.closed || this.#s.idleScanning) return;
    this.#s.idleScanning = true;
    this.history.schedule();
    try {
      await this.#q.run(() => this.#drainPurgesLocked(ctx).then(() => this.#drainDeliveriesLocked(ctx)));
      if (!this.isEffectiveActive()) return;
      if (!this.#d.scheduleIdleFlush) return await this.#sleep(ctx);
      const doc = await this.#readDoc(ctx);
      const h = this.#h(), now = this.#now();
      const [state, settingsDoc, wmDoc, inspected] = await Promise.all([
        h.snapshot(KuloStateDoc, ctx), h.snapshot(SettingsAssistantDoc, ctx), h.snapshot(KuloWorkingMemoryDoc, ctx), h.inspect(ctx).catch(() => undefined),
      ]);
      const busy = new Set((inspected?.tasks ?? []).filter((t) => t.record.kind === "pi.generation" || t.record.kind === "kulo.memory-flush").map((t) => Number(t.record.conversationId)));
      const activeTopics = new Set(Object.values(state?.tickets ?? {}).filter(isTicketUnfinished).map((t) => t.originTopicId).filter((id): id is string => Boolean(id)));
      for (const topic of Object.values(state?.topics ?? {})) {
        const cid = topic.conversationId;
        const wmCur = wmDoc?.cursors?.[String(cid)];
        if ((topic.collaboration && topic.id !== "root") || topic.deletedAt !== undefined || !isOrchestratorConversation(cid, state) || isActiveSettingsConversation(cid, settingsDoc)
          || busy.has(cid) || this.#d.isConversationBusy?.(cid) || this.#externalBusyCheck?.(cid)
          || activeTopics.has(topic.id) || !topic.lastMessageAt || now - topic.lastMessageAt < CFG.quietMs
          || (wmCur?.nextFlushEligibleAt && wmCur.nextFlushEligibleAt > now)) continue;
        const conv = await h.conversation(cid as ConversationId, ctx).catch(() => undefined);
        const headId = Number((await conv?.entries({}, 1, undefined, ctx).catch(() => undefined))?.items[0]?.id ?? 0);
        const floorId = Math.max(wmCur?.lastFlushedEntryId ?? 0, doc.floorCursors?.[String(cid)]?.cutoffEntryId ?? 0);
        if (!conv || headId <= floorId) continue;
        const items = (await conv.entries(
          { order: "ascending", minEntryId: (floorId + 1) as never, maxEntryId: headId as never }, 40, undefined, ctx,
        ).catch(() => undefined))?.items ?? [];
        const userChars = items.filter(isRealUserEntry).reduce((n, e) => n + extractRawUserQuery(e).length, 0);
        const asstChars = items.filter((e) => e.kind === "pi.assistant" && Array.isArray(e.model))
          .flatMap((e) => e.model!.filter((m) => m.role === "assistant").flatMap((m) => extractContentText(m.content)))
          .reduce((n, s) => n + s.length, 0);
        if (items.some(isRealUserEntry) && asstChars > 0 && userChars + asstChars >= CFG.minChars
          && (await this.#d.scheduleIdleFlush({ conversationId: cid, headEntryId: headId, clearEpoch: doc.clearTargetEpoch, engineEpoch: doc.engineEpoch }, ctx))) return;
      }
      if (inspected && !busy.size) await this.#sleep(ctx);
    } finally {
      this.#s.idleScanning = false;
    }
  }

  createRecallExtension = () => createBuiltinMemoryRecallExtension({
    getHarness: this.#h,
    isEffectiveActive: this.isEffectiveActive,
    isRawRagEnabled: () => this.rawRag.isEnabled(),
    getClearTargetEpoch: () => this.#doc.clearTargetEpoch,
    redact: this.#d.redact,
    now: this.#now,
    emptyCache: this.#emptyCache,
    evidence: (...args) => this.history.evidence(...args),
    embedQueryForRecall: (query, opts) => this.rawRag.embedQueryForRecall(query, opts),
    getVectorFilter: () => this.rawRag.getVectorFilter(this.rawRag.hasRerank()),
    rerankHits: (query, hits, limit, opts) => this.rawRag.rerankMemoryHits(query, hits, limit, opts),
    recallStore: (query, scope) => this.store.recall(query, scope),
    privateRecallMask,
    topicStateResolver,
  });
}
