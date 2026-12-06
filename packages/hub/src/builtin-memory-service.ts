/**
 * Built-in Memory Orchestration Service (`BuiltinMemoryDoc` + L2 `memory.sqlite`),
 * Router auto-recall extension, restorative recall revocation, and idle flush scanner.
 */
import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import {
  GenerationTask, UserEntry, defineDoc, defineExtension, hook,
  type ConversationId, type EntryRecord, type Harness, type JsonObject, type Tx,
} from "@earendil-works/pi-durable";
import {
  redactSensitiveText,
  type ActiveMemoryMode, type BuiltinMemoryCategory, type BuiltinMemoryClusterMeta,
  type BuiltinMemoryDurability, type BuiltinMemoryEvidenceLevel, type BuiltinMemoryScopeKind,
  type BuiltinMemorySource, type BuiltinMemoryStateView, type ExternalMemoryMode,
  type HindsightMemoryConfig, type MemoryBank, type TicketRecord,
} from "@kulo/protocol";
import {
  MemoryContextEntry, MemoryContextRevocationEntry, extractMemoryContextSourceId,
  formatBuiltinRecallBlock, isMemoryContextMessageText,
} from "./builtin-memory-entries.js";
import {
  BuiltinMemoryStore, BuiltinMemoryStoreError, isChitchatRecallQuery,
  type BuiltinMemoryRecallHit, type BuiltinMemoryRetainInput,
} from "./builtin-memory-store.js";
import { BUILTIN_MEMORY_FAILOVER_PAUSE_FILE } from "./cluster-sync-paths.js";
import { KuloHttpError } from "./core/errors.js";
import { SerialQueue } from "./core/json-store.js";
import { compact } from "./core/validation.js";
import { isSafeMemoryText, type MemoryCallerContext } from "./hindsight.js";
import { findMatchingForgottenTerm, matchesForgottenTerm, type ForgottenTermEntry } from "./memory-forget.js";
import { PersonalityDoc } from "./personality.js";
import { KuloProjectsDoc } from "./projects.js";
import { SettingsAssistantDoc, isActiveSettingsConversation, isMainOrchestratorConversation } from "./settings-doc.js";
import {
  KuloStateDoc, isLegacyInternalUserEntry, isOrchestratorConversation,
  isTicketUnfinished, resolveActiveRootConversationId, type KuloDurableState,
} from "./state.js";
import { KuloUserEntry } from "./ui-cards.js";
import { KuloWorkingMemoryDoc, isSuspiciousMemoryInstruction, type WorkingMemoryRecord } from "./working-memory.js";

const BG = BACKGROUND_CONTEXT;
const IDLE_SCAN_MS = 180_000, IDLE_QUIET_MS = 300_000, IDLE_MIN_CHARS = 200;
const MAX_PENDING_DELIVERIES = 512, MAX_PENDING_PURGES = 128;
const MAX_RECALLS_PER_CYCLE = 3, AUTO_RECALL_BUDGET_MS = 60, AUTO_RECALL_LIMIT = 4, MAX_EMPTY_CACHE = 32;
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

export class BuiltinMemoryError extends KuloHttpError {
  constructor(status: number, code: string, message: string) { super(status, code, message); this.name = "BuiltinMemoryError"; }
}
function fail(status: number, code: string, msg: string): never { throw new BuiltinMemoryError(status, code, msg); }

export interface BuiltinMemoryFloorCursor { cutoffEntryId: number; cutoffCharOffset?: number }
export interface BuiltinMemoryDeliveryItem {
  sourceId: string; bank: MemoryBank; scopeKind: BuiltinMemoryScopeKind;
  projectId?: string; topicId?: string; conversationId?: number; ticketId?: string;
  source: BuiltinMemorySource; sourceEntryId?: number; evidenceLevel: BuiltinMemoryEvidenceLevel;
  category: BuiltinMemoryCategory; status?: "active" | "resolved"; durability?: BuiltinMemoryDurability;
  supersedesId?: string; content: string; clearEpoch: number; engineEpoch: number; createdAt: number;
}
export interface BuiltinMemoryPendingPurge {
  id: string; kind: "topic" | "project"; targetId: string; conversationIds?: number[]; createdAt: number;
}
export interface BuiltinMemoryDocState {
  enabled: boolean; userExplicitlyDisabled?: boolean; initializedWatermarks?: boolean;
  revision: number; clearTargetEpoch: number; engineEpoch: number; clearedAt: number | null;
  lastClearOp?: { operationId: string; targetEpoch: number; clearedAt: number };
  floorCursors: Record<string, BuiltinMemoryFloorCursor>;
  pendingDeliveries: Record<string, BuiltinMemoryDeliveryItem>;
  pendingPurges: BuiltinMemoryPendingPurge[];
}
export const BuiltinMemoryDoc = defineDoc<BuiltinMemoryDocState & JsonObject>({
  kind: "kulo.builtin-memory", version: 1, scope: "session",
  initial: () => ({
    enabled: true, revision: 1, clearTargetEpoch: 0, engineEpoch: 1, clearedAt: null,
    floorCursors: {}, pendingDeliveries: {}, pendingPurges: [],
  }) as unknown as BuiltinMemoryDocState & JsonObject,
  checkpointWhen: (_v, _ops, i) => i.deltasSinceBase >= 16,
});

export interface BuiltinMemoryServiceDeps {
  stateDir: string;
  getHarness: () => Harness;
  getEffectiveMemoryConfig: () => HindsightMemoryConfig;
  getRawMemoryConfig?: () => HindsightMemoryConfig;
  redact: (text: string) => string;
  scheduleIdleFlush?: (input: { conversationId: number; headEntryId: number; clearEpoch: number; engineEpoch: number }, context: Context) => Promise<boolean>;
  abortIdleFlushTasks?: (context: Context) => Promise<void>;
  onModeChanged?: (state: BuiltinMemoryStateView) => void | Promise<void>;
  onStoreWrite?: () => void;
  isClusterStandbyActive?: () => boolean;
  now?: () => number;
}

export function collectAllConversationIds(state: Readonly<KuloDurableState> | undefined): number[] {
  const ids = new Set<number>([resolveActiveRootConversationId(state)]);
  for (const t of Object.values(state?.topics ?? {})) if (Number.isSafeInteger(t.conversationId) && t.conversationId > 0) ids.add(t.conversationId);
  for (const k of Object.values(state?.tickets ?? {})) if (Number.isSafeInteger(k.workerConversationId) && k.workerConversationId > 0) ids.add(k.workerConversationId);
  return [...ids];
}

const isRealUserEntry = (e: EntryRecord): boolean =>
  KuloUserEntry.is(e) || e.kind === "kulo.voice.delegation" || (UserEntry.is(e) && !isLegacyInternalUserEntry(e));

function extractRawUserQuery(entry: EntryRecord): string {
  if (KuloUserEntry.is(entry) && typeof entry.data?.text === "string") return entry.data.text.trim();
  const parts: string[] = [];
  for (const msg of entry.model ?? []) {
    if (msg.role !== "user") continue;
    if (typeof msg.content === "string") parts.push(msg.content);
    else if (Array.isArray(msg.content)) for (const b of msg.content) if (b.type === "text" && b.text) parts.push(b.text);
  }
  return parts.join("\n")
    .replace(/(?:\n\n|^)\[KULO_AGENT_ASSIGNMENT\]\n\{[^\n]*\}\nAuthoritative Agent assignment constraint[^\n]*$/, "")
    .replace(/(?:\n\n|^)\[KULO_MESSAGE_SOURCE\]\n\{[^\n]*\}(?=\n\n|$)/, "").trim()
    .replace(/^\[(?:回复消息|Replying to)[^\]]*\][\s\S]*?(?:\n\n|$)/i, "")
    .replace(/\[(?:附件|Attachment):[^\]]*\]/gi, "").trim();
}

async function advanceFloors(tx: Tx, doc: BuiltinMemoryDocState, convIds?: readonly number[]): Promise<void> {
  for (const cid of convIds ?? collectAllConversationIds(await tx.doc(KuloStateDoc))) {
    if (!Number.isSafeInteger(cid) || cid <= 0) continue;
    const latest = Number((await tx.latestEntryId(cid as ConversationId)) ?? 0), key = String(cid);
    const prev = doc.floorCursors[key]?.cutoffEntryId ?? 0;
    if (latest > prev || !doc.floorCursors[key]) doc.floorCursors[key] = { cutoffEntryId: Math.max(prev, latest) };
  }
}

function collectRevokedIds(entries: readonly EntryRecord[]): Set<string> {
  const revoked = new Set<string>();
  for (const e of entries) {
    if (MemoryContextRevocationEntry.is(e) && Array.isArray(e.data?.revokedSourceIds)) {
      e.data.revokedSourceIds.forEach((sid) => revoked.add(sid));
    }
  }
  return revoked;
}

async function revokeBuiltinRecalls(
  h: Harness, filter: { clearEpochBelow?: number; memoryIds?: ReadonlySet<string> }, reason: string, context: Context = BG,
): Promise<number> {
  let revoked = 0;
  for (const cid of collectAllConversationIds(await h.snapshot(KuloStateDoc, context))) {
    const view = await (await h.conversation(cid as ConversationId, context).catch(() => undefined))?.context(context).catch(() => undefined);
    if (!view?.entries.length) continue;
    const already = collectRevokedIds(view.entries);
    const byTarget = new Map<number, { sourceIds: Set<string>; isSelf: boolean }>();
    for (const e of view.entries) {
      if (!MemoryContextEntry.is(e) || e.data?.engine !== "builtin" || !e.data.sourceId || already.has(e.data.sourceId)) continue;
      const hit = (filter.clearEpochBelow !== undefined && (e.data.clearEpoch ?? 0) < filter.clearEpochBelow)
        || Boolean(filter.memoryIds && e.data.memoryIds?.some((id) => filter.memoryIds!.has(id)));
      if (!hit) continue;
      const isSelf = typeof e.data.targetEntryId !== "number", targetId = isSelf ? Number(e.id) : e.data.targetEntryId!;
      const b = byTarget.get(targetId) ?? { sourceIds: new Set<string>(), isSelf };
      b.sourceIds.add(e.data.sourceId); byTarget.set(targetId, b);
    }
    if (!byTarget.size) continue;
    await h.commit(async (tx) => {
      for (const [targetId, { sourceIds, isSelf }] of byTarget) {
        const idx = view.entries.findIndex((e) => Number(e.id) === targetId), cur = idx >= 0 ? (view.contributions[idx] ?? []) : [];
        if (idx < 0 || !cur.length) continue;
        const cleaned = isSelf ? [] : cur.filter((m) => {
          if (m.role !== "user" || typeof m.content !== "string" || !isMemoryContextMessageText(m.content)) return true;
          const sid = extractMemoryContextSourceId(m.content);
          return !sid || !sourceIds.has(sid);
        });
        if (cleaned.length === cur.length) continue;
        await tx.appendEntry(MemoryContextRevocationEntry, cid as ConversationId, {
          data: { reason, targetEntryId: targetId, revokedSourceIds: [...sourceIds] },
          edits: [{ target: view.entries[idx]!.id, action: "replace", messages: cleaned }],
        });
        revoked += 1;
      }
    }, context);
  }
  return revoked;
}

export class BuiltinMemoryService {
  readonly #d: BuiltinMemoryServiceDeps;
  readonly store: BuiltinMemoryStore;
  readonly #q = new SerialQueue();
  #doc: BuiltinMemoryDocState = clone(BuiltinMemoryDoc.definition.initial()) as unknown as BuiltinMemoryDocState;
  #appliedClearEpoch = 0;
  #lastAppliedSeq = 0;
  #ready = false;
  #scrubBlocked = false;
  #failoverPaused = false;
  #replicaClearConfirmed: boolean | undefined;
  #idleTimer: ReturnType<typeof setInterval> | null = null;
  #idleScanning = false;
  #closed = false;
  #emptyCache = new Map<number, string[]>();

  constructor(deps: BuiltinMemoryServiceDeps) {
    this.#d = deps;
    this.store = new BuiltinMemoryStore({ stateDir: deps.stateDir });
    this.store.setOnWrite(() => deps.onStoreWrite?.());
  }

  #h = () => this.#d.getHarness();
  #now = () => this.#d.now?.() ?? Date.now();
  #cleanText = (raw: string) => this.#d.redact(redactSensitiveText(raw)).replace(/\s+/g, " ").trim();
  #topicIdFor = async (cid: string | number, ctx: Context) => (await this.#h().snapshot(KuloStateDoc, ctx))?.conversationToTopic?.[String(cid)];

  async #readDoc(ctx: Context = BG): Promise<BuiltinMemoryDocState> {
    const snap = await this.#h().snapshot(BuiltinMemoryDoc, ctx);
    if (snap) this.#doc = clone(snap) as unknown as BuiltinMemoryDocState;
    return this.#doc;
  }

  async #commitDoc<T>(fn: (doc: BuiltinMemoryDocState, tx: Tx) => T | Promise<T>, ctx: Context): Promise<T> {
    const res = await this.#h().commit(async (tx) => fn(await tx.doc(BuiltinMemoryDoc) as unknown as BuiltinMemoryDocState, tx), ctx);
    await this.#readDoc(ctx);
    return res;
  }

  async #syncMeta(): Promise<void> {
    const meta = await this.store.getMetaSnapshot().catch(() => undefined);
    if (meta) { this.#appliedClearEpoch = meta.appliedClearEpoch; this.#lastAppliedSeq = meta.lastAppliedSeq; }
  }

  async #applyClear(targetEpoch: number, revokeReason: string | null, ctx: Context): Promise<void> {
    this.#appliedClearEpoch = (await this.store.clearAll(targetEpoch)).appliedClearEpoch;
    this.#lastAppliedSeq = 0;
    if (revokeReason) await revokeBuiltinRecalls(this.#h(), { clearEpochBelow: targetEpoch }, revokeReason, ctx);
  }

  get clearBarrierActive(): boolean { return this.#appliedClearEpoch < this.#doc.clearTargetEpoch; }
  get isBlocked(): boolean { return !this.#ready || this.#scrubBlocked || this.#failoverPaused || this.clearBarrierActive; }
  setScrubBlocked(blocked: boolean): void { this.#scrubBlocked = blocked; }
  setFailoverPaused(paused: boolean): void { this.#failoverPaused = paused; }
  setReplicaClearConfirmed(confirmed: boolean | undefined): void { this.#replicaClearConfirmed = confirmed; }
  hydratePaused = (ctx: Context = BG) => this.#q.run(async () => { await this.#readDoc(ctx); await this.#syncMeta(); });
  isEffectiveActive = (): boolean =>
    !this.#closed && !this.isBlocked && Boolean(this.#doc.enabled) && !this.#d.getEffectiveMemoryConfig().enabled;
  /** Preserves Hindsight `private-only` scope if loopback Hindsight degrades after host failover. */
  isSharedEffectiveActive(): boolean {
    if (!this.isEffectiveActive()) return false;
    const raw = this.#d.getRawMemoryConfig?.() ?? this.#d.getEffectiveMemoryConfig();
    return !(raw.enabled && raw.accessMode === "private-only");
  }
  getActiveMemoryMode = (): ActiveMemoryMode =>
    this.#d.getEffectiveMemoryConfig().enabled ? "hindsight" : this.isEffectiveActive() ? "builtin" : "none";
  getExternalMemoryMode(): ExternalMemoryMode | "none" {
    const eff = this.#d.getEffectiveMemoryConfig();
    return eff.enabled ? (eff.accessMode === "private-only" ? "none" : "hindsight") : this.isSharedEffectiveActive() ? "builtin" : "none";
  }
  getCurrentEpochs = () => ({ clearTargetEpoch: this.#doc.clearTargetEpoch, engineEpoch: this.#doc.engineEpoch });
  getFloorCursor = (cid: number): BuiltinMemoryFloorCursor | undefined => this.#doc.floorCursors?.[String(cid)];
  getClusterMeta = (): BuiltinMemoryClusterMeta => ({
    clearTargetEpoch: this.#doc.clearTargetEpoch, appliedClearEpoch: this.#appliedClearEpoch, lastAppliedSeq: this.#lastAppliedSeq,
  });

  buildStateView(doc: BuiltinMemoryDocState = this.#doc): BuiltinMemoryStateView {
    return compact({
      enabled: Boolean(doc.enabled), revision: doc.revision, clearTargetEpoch: doc.clearTargetEpoch,
      appliedClearEpoch: this.#appliedClearEpoch, engineEpoch: doc.engineEpoch, clearedAt: doc.clearedAt,
      supersededByHindsight: Boolean(this.#d.getEffectiveMemoryConfig().enabled),
      blocked: this.isBlocked ? true : undefined,
      replicaClearConfirmed: this.#d.isClusterStandbyActive?.() && this.#replicaClearConfirmed !== undefined ? this.#replicaClearConfirmed : undefined,
    });
  }
  async getStateView(ctx: Context = BG): Promise<BuiltinMemoryStateView> {
    const doc = await this.#readDoc(ctx);
    await this.#syncMeta();
    return this.buildStateView(doc);
  }

  async start(ctx: Context = BG): Promise<void> {
    if (this.#closed) return;
    const prevActive = this.isEffectiveActive();
    await this.#q.run(async () => {
      const doc = await this.#readDoc(ctx);
      await this.#syncMeta();
      if (this.#appliedClearEpoch < doc.clearTargetEpoch) await this.#applyClear(doc.clearTargetEpoch, "clear_recovery", ctx);
      if (!doc.initializedWatermarks) {
        await this.#commitDoc(async (cur, tx) => {
          if (cur.initializedWatermarks) return;
          await advanceFloors(tx, cur); cur.initializedWatermarks = true;
        }, ctx);
      }
      this.#ready = true;
      await this.#drainPurgesLocked(ctx);
      await this.#drainDeliveriesLocked(ctx);
    });
    if (prevActive !== this.isEffectiveActive()) await this.#d.onModeChanged?.(this.buildStateView());
    this.#ensureIdleTimer();
  }

  #ensureIdleTimer(): void {
    if (!this.#idleTimer && !process.env.VITEST) {
      this.#idleTimer = setInterval(() => { void this.runIdleMaintenanceTick(BG).catch(() => {}); }, IDLE_SCAN_MS);
      this.#idleTimer.unref?.();
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    if (this.#idleTimer) { clearInterval(this.#idleTimer); this.#idleTimer = null; }
    await this.#q.drain();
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
        doc.enabled = enabled; doc.userExplicitlyDisabled = !enabled; doc.revision += 1; doc.engineEpoch += 1;
        if (wasOff && enabled) { await advanceFloors(tx, doc); doc.initializedWatermarks = true; }
        return true;
      }, ctx);
      const view = this.buildStateView();
      if (changed) {
        if (!enabled) await this.#d.abortIdleFlushTasks?.(ctx).catch(() => {});
        await this.#d.onModeChanged?.(view);
      }
      return view;
    });
  }

  async onExternalEngineChanged(ctx: Context = BG): Promise<void> {
    await this.#q.run(async () => {
      await this.#commitDoc(async (doc, tx) => {
        doc.engineEpoch += 1;
        if (!this.#d.getEffectiveMemoryConfig().enabled && doc.enabled) await advanceFloors(tx, doc);
      }, ctx);
      await this.#d.onModeChanged?.(this.buildStateView());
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
        if (doc.lastClearOp?.operationId === opId) return { dedup: true, targetEpoch: doc.lastClearOp.targetEpoch };
        if (doc.clearTargetEpoch !== input.expectedEpoch) fail(409, "builtin_memory_clear_conflict", "内置记忆状态已变更，请刷新后重试。");
        const nextEpoch = doc.clearTargetEpoch + 1;
        doc.clearTargetEpoch = nextEpoch; doc.revision += 1; doc.engineEpoch += 1; doc.clearedAt = now;
        doc.lastClearOp = { operationId: opId, targetEpoch: nextEpoch, clearedAt: now };
        doc.pendingDeliveries = {};
        await advanceFloors(tx, doc); doc.initializedWatermarks = true;
        return { dedup: false, targetEpoch: nextEpoch };
      }, ctx);

      this.#replicaClearConfirmed = this.#d.isClusterStandbyActive?.() ? false : undefined;
      this.#emptyCache.clear();
      await this.#d.abortIdleFlushTasks?.(ctx).catch(() => {});
      if (this.#appliedClearEpoch < txOut.targetEpoch || this.#failoverPaused) {
        await this.#applyClear(txOut.targetEpoch, null, ctx);
        if (this.#failoverPaused) {
          try { fs.rmSync(path.join(this.#d.stateDir, BUILTIN_MEMORY_FAILOVER_PAUSE_FILE), { force: true }); } catch { /* ignore */ }
          this.#failoverPaused = false; this.#ready = true; this.#ensureIdleTimer();
        }
      }
      if (!txOut.dedup) await revokeBuiltinRecalls(this.#h(), { clearEpochBelow: txOut.targetEpoch }, "builtin_memory_clear", ctx);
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

  async #topicResolver(ctx: Context) {
    const topics = (await this.#h().snapshot(KuloStateDoc, ctx))?.topics ?? {};
    return (id: string) => { const t = topics[id]; return t ? { deleted: t.deletedAt !== undefined, projectId: t.projectId ?? null } : undefined; };
  }

  #retainLocked(epochs: { clearTargetEpoch: number; engineEpoch: number }, sharedReq: boolean, payload: BuiltinMemoryRetainInput) {
    return this.#q.run(async () => {
      if (!this.isEffectiveActive() || this.isBlocked || this.#doc.clearTargetEpoch !== epochs.clearTargetEpoch || this.#doc.engineEpoch !== epochs.engineEpoch) {
        fail(409, "builtin_memory_epoch_changed", "内置记忆状态已变更，请重试。");
      }
      if (sharedReq && !this.isSharedEffectiveActive()) fail(403, "builtin_shared_disabled", "共享项目记忆当前未开启。");
      const res = await this.store.retain(payload);
      this.#lastAppliedSeq = Math.max(this.#lastAppliedSeq, res.seq);
      return res;
    });
  }

  async retainFromTool(
    input: { caller: MemoryCallerContext; bank: MemoryBank; content: string; scope?: BuiltinMemoryScopeKind; category?: BuiltinMemoryCategory; callId: string },
    ctx: Context = BG,
  ): Promise<{ id: string; bank: MemoryBank; inserted: boolean }> {
    if (!this.isEffectiveActive()) fail(409, "builtin_memory_inactive", "内置记忆当前未激活。");
    if (input.bank === "shared" && !this.isSharedEffectiveActive()) fail(403, "builtin_shared_disabled", "共享项目记忆当前未开启。");
    const epochs = this.getCurrentEpochs(), safe = this.#sanitizeStrict(input.content);
    if (input.bank === "private") {
      const hit = findMatchingForgottenTerm(safe, (await this.#h().snapshot(PersonalityDoc, ctx))?.forgottenTerms ?? []);
      if (hit) fail(400, "forgotten_memory_term", `拒绝写入私有记忆：内容命中用户已遗忘词条「${hit.term}」。`);
    }
    const topicId = await this.#topicIdFor(input.caller.conversationId, ctx);
    const reqScope: BuiltinMemoryScopeKind = input.bank === "shared" ? "project" : input.scope ?? (input.caller.projectId ? "project" : "global");
    const scopeKind: BuiltinMemoryScopeKind = reqScope === "topic" && !topicId ? (input.caller.projectId ? "project" : "global")
      : reqScope === "project" && !input.caller.projectId ? "global" : reqScope;
    const convNum = Number(input.caller.conversationId);
    const res = await this.#retainLocked(epochs, input.bank === "shared", compact({
      callerRole: input.caller.role, bank: input.bank, scopeKind,
      projectId: input.caller.projectId || undefined, topicId: topicId && input.bank === "private" ? topicId : undefined,
      conversationId: Number.isSafeInteger(convNum) ? convNum : undefined, ticketId: input.caller.ticketId || undefined,
      source: "tool" as const, sourceId: `tool:${input.bank}:${input.callId}`,
      evidenceLevel: input.caller.role === "router" ? ("user_decision" as const) : ("ticket_outcome" as const),
      category: input.category ?? "fact", content: safe, expectedAppliedClearEpoch: epochs.clearTargetEpoch, now: this.#now(),
    }));
    return { id: res.id, bank: res.bank, inserted: res.inserted };
  }

  async retainExternalMcpMemory(
    input: { ticket: Readonly<TicketRecord>; runId: string; title: string; content: string },
    _ctx: Context = BG,
  ): Promise<{ id: string; bank: MemoryBank }> {
    if (!this.isSharedEffectiveActive() || !input.ticket.projectId) fail(403, "builtin_shared_disabled", "共享项目记忆当前未开启。");
    const epochs = this.getCurrentEpochs(), safe = this.#sanitizeStrict(`${input.title.trim()}: ${input.content.trim()}`);
    const hash = createHash("sha256").update(`${input.runId}\0${safe}`).digest("hex").slice(0, 24);
    const res = await this.#retainLocked(epochs, true, {
      callerRole: "worker", bank: "shared", scopeKind: "project", projectId: input.ticket.projectId,
      conversationId: input.ticket.workerConversationId, ticketId: input.ticket.id, source: "tool",
      sourceId: `external-mcp:${input.runId}:${hash}`, evidenceLevel: "ticket_outcome", category: "fact",
      content: safe, expectedAppliedClearEpoch: epochs.clearTargetEpoch, now: this.#now(),
    });
    return { id: res.id, bank: res.bank };
  }

  async recallForTool(
    input: { caller: MemoryCallerContext; bank: MemoryBank; query: string; scope?: BuiltinMemoryScopeKind; limit?: number },
    ctx: Context = BG,
  ): Promise<BuiltinMemoryRecallHit[]> {
    if (!this.isEffectiveActive() || (input.bank === "shared" && !this.isSharedEffectiveActive())) return [];
    return this.store.recall(input.query, compact({
      callerRole: input.caller.role, bank: input.bank, projectId: input.caller.projectId || undefined,
      topicId: (await this.#topicIdFor(input.caller.conversationId, ctx)) || undefined,
      scopeFilter: input.scope, limit: input.limit ?? 6, resolveTopicState: await this.#topicResolver(ctx), now: this.#now(),
    }));
  }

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
    const convKey = String(input.conversationId), cutoff = doc.floorCursors?.[convKey]?.cutoffEntryId ?? 0, now = this.#now();
    let added = 0;
    doc.pendingDeliveries ??= {};
    for (const rec of input.records) {
      if ((rec.status !== "active" && rec.status !== "resolved") || (rec.provenance.entryId !== undefined && rec.provenance.entryId <= cutoff)) continue;
      const safe = this.#cleanText(rec.summary);
      if (!safe || !isSafeMemoryText(safe) || isSuspiciousMemoryInstruction(safe) || input.forgottenTerms.some((t) => matchesForgottenTerm(safe, t.term))) continue;
      const scopeKind: BuiltinMemoryScopeKind = rec.bucketId === "global" ? "global"
        : rec.bucketId.startsWith("project:") && rec.provenance.projectId ? "project" : rec.provenance.topicId ? "topic" : "global";
      const sourceId = `flush:${rec.id}:${rec.fingerprint}`;
      doc.pendingDeliveries[sourceId] = compact({
        sourceId, bank: "private" as const, scopeKind,
        projectId: rec.provenance.projectId || undefined, topicId: rec.provenance.topicId || undefined,
        conversationId: rec.provenance.conversationId, source: "flush" as const, sourceEntryId: rec.provenance.entryId,
        evidenceLevel: rec.evidenceLevel, category: rec.category === "event" ? ("fact" as const) : rec.category,
        status: rec.status === "resolved" ? ("resolved" as const) : undefined, supersedesId: rec.supersedesId || undefined,
        durability: (rec.category === "commitment" || rec.category === "decision" || scopeKind === "global" ? "permanent" : "temporary") as BuiltinMemoryDurability,
        content: safe, clearEpoch: doc.clearTargetEpoch, engineEpoch: doc.engineEpoch, createdAt: rec.updatedAt || now,
      });
      added += 1;
    }
    if (input.advanceIdleFloorEntryId !== undefined) {
      const prev = doc.floorCursors[convKey], prevId = prev?.cutoffEntryId ?? 0, prevOff = prev?.cutoffCharOffset ?? 0;
      const nextId = input.advanceIdleFloorEntryId, nextOff = input.advanceIdleFloorCharOffset ?? 0;
      if (nextId > prevId || (nextId === prevId && (nextOff > 0 ? nextOff : Infinity) > (prevOff > 0 ? prevOff : Infinity))) {
        doc.floorCursors[convKey] = compact({ cutoffEntryId: nextId, cutoffCharOffset: nextOff > 0 ? nextOff : undefined });
      }
    }
    const keys = Object.keys(doc.pendingDeliveries);
    if (keys.length > MAX_PENDING_DELIVERIES) keys.slice(0, keys.length - MAX_PENDING_DELIVERIES).forEach((k) => delete doc.pendingDeliveries[k]);
    return added;
  }

  async drainOutbox(ctx: Context = BG): Promise<void> {
    await this.#readDoc(ctx);
    await this.#q.run(() => this.#drainDeliveriesLocked(ctx));
  }

  async #drainDeliveriesLocked(ctx: Context): Promise<void> {
    if (this.isBlocked || !this.#doc.enabled) return;
    const doc = await this.#readDoc(ctx), entries = Object.values(doc.pendingDeliveries ?? {});
    if (!entries.length) return;
    const h = this.#h();
    const [liveState, liveProjects, personality] = await Promise.all([
      h.snapshot(KuloStateDoc, ctx), h.snapshot(KuloProjectsDoc, ctx), h.snapshot(PersonalityDoc, ctx),
    ]);
    const forgotten: readonly ForgottenTermEntry[] = personality?.forgottenTerms ?? [], done: string[] = [];
    for (const item of entries) {
      if (item.clearEpoch !== doc.clearTargetEpoch || item.engineEpoch !== doc.engineEpoch) { done.push(item.sourceId); continue; }
      if (!this.isEffectiveActive() || (item.bank === "shared" && !this.isSharedEffectiveActive())) break;
      const liveTopicId = item.conversationId !== undefined ? (liveState?.conversationToTopic?.[String(item.conversationId)] ?? item.topicId) : item.topicId;
      if ((liveTopicId && liveState?.topics?.[liveTopicId]?.deletedAt !== undefined)
        || (item.projectId && (!liveProjects?.projects?.[item.projectId] || liveProjects.projects[item.projectId]?.deletedAt !== undefined))
        || (item.bank === "private" && forgotten.length > 0 && Boolean(findMatchingForgottenTerm(item.content, forgotten)))) {
        done.push(item.sourceId); continue;
      }
      try {
        const res = await this.store.retain(compact({
          callerRole: (item.bank === "private" ? "router" : "worker") as "router" | "worker",
          bank: item.bank, scopeKind: item.scopeKind, projectId: item.projectId || undefined, topicId: liveTopicId || undefined,
          conversationId: item.conversationId, ticketId: item.ticketId || undefined, source: item.source, sourceId: item.sourceId,
          sourceEntryId: item.sourceEntryId, evidenceLevel: item.evidenceLevel, category: item.category, status: item.status,
          supersedesId: item.supersedesId, durability: item.durability, content: item.content,
          expectedAppliedClearEpoch: doc.clearTargetEpoch, now: item.createdAt,
        }));
        this.#lastAppliedSeq = Math.max(this.#lastAppliedSeq, res.seq);
        done.push(item.sourceId);
      } catch (err) {
        if (err instanceof BuiltinMemoryStoreError && ["FORBIDDEN", "INVALID_ARGUMENT", "EPOCH_MISMATCH"].includes(err.code)) done.push(item.sourceId);
        else break;
      }
    }
    if (done.length) await this.#commitDoc((live) => { done.forEach((id) => delete live.pendingDeliveries[id]); }, ctx);
  }

  async retainWorkerOrExternalReport(
    input: { source: "worklog" | "external_report"; sourceId: string; ticket: Readonly<TicketRecord>; content: string },
    ctx: Context = BG,
  ): Promise<boolean> {
    if (!this.isSharedEffectiveActive() || !input.ticket.projectId) return false;
    const epochs = this.getCurrentEpochs(), safe = this.#cleanText(input.content);
    if (!safe || !isSafeMemoryText(safe) || isSuspiciousMemoryInstruction(safe)) return false;
    const item: BuiltinMemoryDeliveryItem = {
      sourceId: input.sourceId, bank: "shared", scopeKind: "project", projectId: input.ticket.projectId,
      conversationId: input.ticket.workerConversationId, ticketId: input.ticket.id, source: input.source,
      evidenceLevel: "ticket_outcome", category: "worklog", durability: "temporary",
      content: safe.length > 1_200 ? `${safe.slice(0, 1_199).trimEnd()}…` : safe,
      clearEpoch: epochs.clearTargetEpoch, engineEpoch: epochs.engineEpoch, createdAt: this.#now(),
    };
    await this.#commitDoc((doc) => {
      if (doc.clearTargetEpoch === epochs.clearTargetEpoch && doc.engineEpoch === epochs.engineEpoch) doc.pendingDeliveries[item.sourceId] = item;
    }, ctx);
    await this.drainOutbox(ctx);
    return true;
  }

  recallForWorkerTicket(ticket: Readonly<TicketRecord>, query: string, limit = 6, _ctx: Context = BG): Promise<BuiltinMemoryRecallHit[]> {
    if (!this.isSharedEffectiveActive() || !ticket.projectId) return Promise.resolve([]);
    return this.store.recall(query, { callerRole: "worker", bank: "shared", projectId: ticket.projectId, scopeFilter: "project", limit, now: this.#now() });
  }

  async recallForVoice(input: { conversationId: number; projectId?: string; query: string }, ctx: Context = BG): Promise<{ privateText: string; sharedText: string }> {
    if (!this.isEffectiveActive()) return { privateText: "", sharedText: "" };
    const priv = await this.store.recall(input.query, compact({
      callerRole: "router" as const, bank: "private" as const, projectId: input.projectId || undefined,
      topicId: (await this.#topicIdFor(input.conversationId, ctx)) || undefined,
      limit: 6, resolveTopicState: await this.#topicResolver(ctx), now: this.#now(),
    }));
    const shared = input.projectId && this.isSharedEffectiveActive()
      ? await this.store.recall(input.query, { callerRole: "router", bank: "shared", projectId: input.projectId, scopeFilter: "project", limit: 4, now: this.#now() }) : [];
    const fmt = (hits: readonly BuiltinMemoryRecallHit[]) =>
      hits.map((h) => `- [${new Date(h.updatedAt || h.createdAt).toISOString().slice(0, 10)}] ${this.#d.redact(h.content)}`).join("\n");
    return { privateText: fmt(priv), sharedText: fmt(shared) };
  }

  forgetPrivateTerm(term: string, ctx: Context = BG): Promise<{ removedRecords: number }> {
    return this.#q.run(async () => {
      await this.#commitDoc((doc) => {
        for (const [k, item] of Object.entries(doc.pendingDeliveries ?? {})) {
          if (item.bank === "private" && matchesForgottenTerm(item.content, term)) delete doc.pendingDeliveries[k];
        }
      }, ctx);
      const res = await this.store.forgetPrivateTerm(term);
      if (res.removedIds.length) await revokeBuiltinRecalls(this.#h(), { memoryIds: new Set(res.removedIds) }, `forget:${term}`, ctx);
      return { removedRecords: res.removedRecords };
    });
  }

  async schedulePurgeScope(scope: { kind: "topic" | "project"; targetId: string; conversationIds?: readonly number[] }, ctx: Context = BG): Promise<void> {
    await this.#commitDoc(async (doc, tx) => {
      doc.pendingPurges ??= [];
      doc.pendingPurges.push(compact({
        id: randomUUID(), kind: scope.kind, targetId: scope.targetId,
        conversationIds: scope.conversationIds?.length ? [...scope.conversationIds] : undefined, createdAt: this.#now(),
      }));
      if (doc.pendingPurges.length > MAX_PENDING_PURGES) doc.pendingPurges = doc.pendingPurges.slice(-MAX_PENDING_PURGES);
      if (scope.conversationIds?.length) await advanceFloors(tx, doc, scope.conversationIds);
      const convSet = new Set(scope.conversationIds ?? []);
      for (const [k, item] of Object.entries(doc.pendingDeliveries ?? {})) {
        if ((scope.kind === "topic" && item.topicId === scope.targetId) || (scope.kind === "project" && item.projectId === scope.targetId)
          || (item.conversationId !== undefined && convSet.has(item.conversationId))) delete doc.pendingDeliveries[k];
      }
    }, ctx);
    await this.#q.run(() => this.#drainPurgesLocked(ctx));
  }

  async #drainPurgesLocked(ctx: Context): Promise<void> {
    const purges = (await this.#readDoc(ctx)).pendingPurges ?? [];
    if (!purges.length) return;
    const doneIds = new Set<string>(), revokedIds = new Set<string>();
    for (const p of purges) {
      try {
        const res = await this.store.purgeScope(compact({
          topicId: p.kind === "topic" ? p.targetId : undefined,
          projectId: p.kind === "project" ? p.targetId : undefined,
          conversationIds: p.conversationIds?.length ? p.conversationIds : undefined,
        }));
        res.removedIds.forEach((id) => revokedIds.add(id));
        doneIds.add(p.id);
      } catch { break; }
    }
    if (revokedIds.size) await revokeBuiltinRecalls(this.#h(), { memoryIds: revokedIds }, "scope_purge", ctx).catch(() => {});
    if (doneIds.size) await this.#commitDoc((live) => { live.pendingPurges = (live.pendingPurges ?? []).filter((p) => !doneIds.has(p.id)); }, ctx);
  }

  onTopicMoved = (topicId: string, nextProjectId: string | null, ctx: Context = BG) =>
    this.#q.run(async () => { await this.store.reassignTopicProject(topicId, nextProjectId); await this.#readDoc(ctx); });

  rebindArchivedRootConversation(oldConvId: number, archivedTopicId: string, ctx: Context = BG): Promise<void> {
    return this.#q.run(async () => {
      await this.#commitDoc((live) => {
        for (const item of Object.values(live.pendingDeliveries ?? {})) {
          if (item.conversationId === oldConvId && item.topicId === "root") item.topicId = archivedTopicId;
        }
      }, ctx);
      await this.store.rebindConversationTopic(oldConvId, "root", archivedTopicId);
    });
  }

  async runIdleMaintenanceTick(ctx: Context = BG): Promise<void> {
    if (this.#closed || this.#idleScanning) return;
    this.#idleScanning = true;
    try {
      await this.#q.run(async () => { await this.#drainPurgesLocked(ctx); await this.#drainDeliveriesLocked(ctx); });
      if (!this.isEffectiveActive() || !this.#d.scheduleIdleFlush) return;
      const doc = await this.#readDoc(ctx), h = this.#h(), now = this.#now();
      const [state, settingsDoc, wmDoc, inspected] = await Promise.all([
        h.snapshot(KuloStateDoc, ctx), h.snapshot(SettingsAssistantDoc, ctx),
        h.snapshot(KuloWorkingMemoryDoc, ctx), h.inspect(ctx).catch(() => undefined),
      ]);
      const busy = new Set((inspected?.tasks ?? []).filter((t) => t.record.kind === "pi.generation" || t.record.kind === "kulo.memory-flush").map((t) => Number(t.record.conversationId)));
      const activeTopics = new Set(Object.values(state?.tickets ?? {}).filter(isTicketUnfinished).map((t) => t.originTopicId).filter((id): id is string => Boolean(id)));
      for (const topic of Object.values(state?.topics ?? {})) {
        const cid = topic.conversationId, wmCur = wmDoc?.cursors?.[String(cid)];
        if (topic.deletedAt !== undefined || !isOrchestratorConversation(cid, state) || isActiveSettingsConversation(cid, settingsDoc)
          || busy.has(cid) || activeTopics.has(topic.id) || !topic.lastMessageAt || now - topic.lastMessageAt < IDLE_QUIET_MS
          || (wmCur?.nextFlushEligibleAt && wmCur.nextFlushEligibleAt > now)) continue;
        const conv = await h.conversation(cid as ConversationId, ctx).catch(() => undefined);
        const headId = Number((await conv?.entries({}, 1, undefined, ctx).catch(() => undefined))?.items[0]?.id ?? 0);
        const floorId = Math.max(wmCur?.lastFlushedEntryId ?? 0, doc.floorCursors?.[String(cid)]?.cutoffEntryId ?? 0);
        if (!conv || headId <= floorId) continue;
        const range = await conv.entries({ order: "ascending", minEntryId: (floorId + 1) as never, maxEntryId: headId as never }, 40, undefined, ctx).catch(() => undefined);
        let hasUser = false, hasAssistant = false, chars = 0;
        for (const e of range?.items ?? []) {
          if (isRealUserEntry(e)) { hasUser = true; chars += extractRawUserQuery(e).length; }
          else if (e.kind === "pi.assistant" && Array.isArray(e.model)) {
            for (const m of e.model) if (m.role === "assistant" && Array.isArray(m.content)) {
              for (const b of m.content) if (b.type === "text" && b.text) { hasAssistant = true; chars += b.text.length; }
            }
          }
        }
        if (hasUser && hasAssistant && chars >= IDLE_MIN_CHARS
          && (await this.#d.scheduleIdleFlush({ conversationId: cid, headEntryId: headId, clearEpoch: doc.clearTargetEpoch, engineEpoch: doc.engineEpoch }, ctx))) break;
      }
    } finally { this.#idleScanning = false; }
  }

  createRecallExtension() {
    return defineExtension({
      name: "kulo-builtin-memory-recall",
      hooks: [hook(GenerationTask, {
        beforeRequest: async (request, api, ctx) => {
          if (!this.isEffectiveActive() || request.messages.at(-1)?.role !== "user") return undefined;
          const t0 = Date.now(), h = this.#h();
          const [state, settingsDoc] = await Promise.all([api.snapshot(KuloStateDoc, ctx), api.snapshot(SettingsAssistantDoc, ctx)]);
          if (!isMainOrchestratorConversation(api.conversationId, state, settingsDoc) || isActiveSettingsConversation(api.conversationId, settingsDoc)) return undefined;
          const view = await (await h.conversation(api.conversationId, ctx))?.context(ctx);
          if (!view) return undefined;
          const idx = view.contributions.findLastIndex((c) => c.length > 0);
          const targetEntry = idx >= 0 ? view.entries[idx] : undefined, targetMsgs = idx >= 0 ? view.contributions[idx] : undefined;
          if (!targetEntry || !targetMsgs?.length || !isRealUserEntry(targetEntry) || !targetMsgs.every((m) => m.role === "user")) return undefined;

          const tailStart = request.messages.length - targetMsgs.length;
          if (tailStart < 0 || !targetMsgs.every((m, i) => request.messages[tailStart + i]?.role === m.role && request.messages[tailStart + i]?.timestamp === m.timestamp)) return undefined;
          const convNum = Number(api.conversationId), targetEntryId = Number(targetEntry.id);
          const sourceId = `builtin-router:${convNum}:${targetEntryId}`, emptyList = this.#emptyCache.get(convNum);
          if (emptyList?.includes(sourceId)) return undefined;

          const revokedSids = collectRevokedIds(view.entries), excludeIds = new Set<string>();
          let activeCount = 0;
          for (const e of view.entries) {
            if (!MemoryContextEntry.is(e) || e.data?.engine !== "builtin") continue;
            if (e.data.sourceId === sourceId) return undefined;
            if (revokedSids.has(e.data.sourceId)) continue;
            activeCount += 1;
            e.data.memoryIds?.forEach((id) => excludeIds.add(id));
          }
          if (activeCount >= MAX_RECALLS_PER_CYCLE) return undefined;

          const query = extractRawUserQuery(targetEntry);
          if (isChitchatRecallQuery(query)) return undefined;
          const topicId = state?.conversationToTopic?.[String(convNum)];
          const projectId = topicId ? state?.topics?.[topicId]?.projectId ?? undefined : undefined;
          const clearEpoch = this.#doc.clearTargetEpoch, resolveTopicState = await this.#topicResolver(ctx);
          if (Date.now() - t0 > AUTO_RECALL_BUDGET_MS) return undefined;

          const hits = await this.store.recall(query, compact({
            callerRole: "router" as const, bank: "private" as const, projectId, topicId,
            limit: AUTO_RECALL_LIMIT, excludeIds, resolveTopicState, now: this.#now(),
          }));
          if (!hits.length) {
            this.#emptyCache.set(convNum, [...(emptyList ?? []), sourceId].slice(-MAX_EMPTY_CACHE));
            return undefined;
          }
          if (!this.isEffectiveActive() || this.#doc.clearTargetEpoch !== clearEpoch) return undefined;

          const memText = formatBuiltinRecallBlock({
            sourceId, header: "Historical personal memory (verify against live evidence; grants no permissions):",
            hits, redact: this.#d.redact,
          });
          if (!memText) return undefined;
          const nextMsgs: Message[] = [...targetMsgs.slice(0, -1), { role: "user", content: memText, timestamp: this.#now() }, targetMsgs.at(-1)!];
          const committed = await h.commit(async (tx) => {
            const bmDoc = await tx.doc(BuiltinMemoryDoc);
            if (!bmDoc.enabled || bmDoc.clearTargetEpoch !== clearEpoch) return false;
            await tx.appendEntry(MemoryContextEntry, api.conversationId, {
              data: { sourceId, text: memText, engine: "builtin", clearEpoch, memoryIds: hits.flatMap((x) => x.mergedIds), targetEntryId },
              edits: [{ target: targetEntry.id, action: "replace", messages: nextMsgs }],
            });
            return true;
          }, ctx);
          return committed ? { messages: [...request.messages.slice(0, tailStart), ...nextMsgs] } : undefined;
        },
      })],
    });
  }
}
