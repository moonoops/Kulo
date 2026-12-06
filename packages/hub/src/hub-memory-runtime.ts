import fs from "node:fs";
import path from "node:path";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { CompactionEntry, type ConversationId, type Harness } from "@earendil-works/pi-durable";
import type { BuiltinMemoryStateView, HindsightMemoryConfig, MainArchiveFlushStatus, MemoryBank } from "@kulo/protocol";
import { BuiltinMemoryService } from "./builtin-memory-service.js";
import { BUILTIN_MEMORY_FAILOVER_PAUSE_FILE } from "./cluster-sync-extras.js";
import { abortConversationSafely } from "./conversation-abort.js";
import { compact } from "./core/validation.js";
import { BUILTIN_MEMORY_REDACTION_PENDING_FILE, scrubBuiltinMemorySecrets } from "./credential-redaction.js";
import type { HubRuntimeGates } from "./hub-kernel-ports.js";
import { createMemoryFlushExtension } from "./memory-flush.js";
import type { createMemoryLifecycleExtension } from "./memory-lifecycle.js";
import type { ScrubWatermarkOptions } from "./scrub-watermark.js";
import { KuloStateDoc } from "./state.js";
import { createBuiltinMemoryTools } from "./tools-memory.js";
import {
  classifyTicketOutcome, purgeDeletedScopeWorkingMemory, recordTicketOutcomeToWorkingMemory, revokeWorkingMemoryTerm,
} from "./working-memory.js";

export interface HubMemoryRuntimeDeps {
  stateDir: string;
  getHarness: () => Harness;
  getRuntimeGates: () => Pick<HubRuntimeGates, "isClosed" | "isRecovering" | "isHandoverBarrierActive">;
  getMemoryLifecycle: () => Pick<ReturnType<typeof createMemoryLifecycleExtension>, "retainGlobalWorkingMemoryRecords" | "revokePrivateRetainsForTerm">;
  getEffectiveMemoryConfig: () => HindsightMemoryConfig;
  getRawMemoryConfig?: () => HindsightMemoryConfig;
  onBuiltinMemoryModeChanged?: (state: BuiltinMemoryStateView) => void | Promise<void>;
  onBuiltinMemoryStoreWrite?: () => void;
  isClusterStandbyActive?: () => boolean;
  redact: (text: string) => string;
  isPersonalityCapped: () => { capped: boolean; resetAt?: number };
  willUseCloudModel: () => Promise<boolean>;
  completeZeroToolJson: (input: {
    systemPrompt: string; userContent: string; maxTokens?: number; signal?: AbortSignal; allowCloudFallback?: boolean;
  }) => Promise<string>;
}

export class HubMemoryRuntime {
  readonly #deps: HubMemoryRuntimeDeps;
  readonly builtinMemory: BuiltinMemoryService;
  readonly builtinMemoryRecallExt: ReturnType<BuiltinMemoryService["createRecallExtension"]>;
  readonly memoryFlushExt: ReturnType<typeof createMemoryFlushExtension>;
  #startupScrub: Promise<void> | null = null;
  #closing = false;
  #scrubClean = false;

  constructor(deps: HubMemoryRuntimeDeps) {
    this.#deps = deps;
    this.builtinMemory = new BuiltinMemoryService(compact({
      stateDir: deps.stateDir, getHarness: deps.getHarness, getEffectiveMemoryConfig: deps.getEffectiveMemoryConfig,
      getRawMemoryConfig: deps.getRawMemoryConfig, redact: deps.redact,
      scheduleIdleFlush: (input: Parameters<ReturnType<typeof createMemoryFlushExtension>["scheduleForIdle"]>[0], ctx: Context) =>
        this.memoryFlushExt.scheduleForIdle(input, ctx),
      abortIdleFlushTasks: (ctx: Context) => this.memoryFlushExt.abortIdleFlushTasks(ctx),
      onModeChanged: deps.onBuiltinMemoryModeChanged, onStoreWrite: deps.onBuiltinMemoryStoreWrite,
      isClusterStandbyActive: deps.isClusterStandbyActive,
    }));
    this.builtinMemoryRecallExt = this.builtinMemory.createRecallExtension();
    this.memoryFlushExt = createMemoryFlushExtension({
      getHarness: deps.getHarness, redact: deps.redact,
      isClosed: () => deps.getRuntimeGates().isClosed(),
      isRecovering: () => deps.getRuntimeGates().isRecovering(),
      isHandoverBarrierActive: () => deps.getRuntimeGates().isHandoverBarrierActive(),
      isPersonalityCapped: deps.isPersonalityCapped, willUseCloudModel: deps.willUseCloudModel,
      completeZeroToolJson: deps.completeZeroToolJson,
      getBuiltinMemoryEpochs: () => this.builtinMemory.getCurrentEpochs(),
      getBuiltinMemoryFloorCursor: (cid) => this.builtinMemory.getFloorCursor(cid),
      onFlushCommitInTx: async (tx, p) => {
        await this.builtinMemory.enqueueFlushDeliveriesInTx(tx, compact({
          conversationId: p.conversationId, records: p.verifiedRecords, forgottenTerms: p.forgottenTerms,
          expectedClearEpoch: p.expectedClearEpoch, expectedEngineEpoch: p.expectedEngineEpoch,
          advanceIdleFloorEntryId: p.advanceIdleFloorEntryId, advanceIdleFloorCharOffset: p.advanceIdleFloorCharOffset,
        }));
      },
      onFlushCommitted: (ctx) => this.builtinMemory.drainOutbox(ctx),
      onRecordsCommitted: async (records, ctx) => { await deps.getMemoryLifecycle().retainGlobalWorkingMemoryRecords(records, ctx); },
    });
  }

  createBuiltinMemoryTools = (defaultBank: MemoryBank) => createBuiltinMemoryTools({ defaultBank, port: this.builtinMemory });
  isScrubClean = (): boolean => this.#scrubClean;
  startBuiltinMemory = (context: Context = BACKGROUND_CONTEXT) => this.builtinMemory.start(context);
  forgetFromBuiltinMemory = (term: string, context: Context = BACKGROUND_CONTEXT) => this.builtinMemory.forgetPrivateTerm(term, context);
  onTopicMoved = (topicId: string, nextProjectId: string | null, context: Context = BACKGROUND_CONTEXT) =>
    this.builtinMemory.onTopicMoved(topicId, nextProjectId, context).catch(() => {});
  scheduleForArchive = (conversationId: number, tailEntryId: number, context: Context = BACKGROUND_CONTEXT): Promise<MainArchiveFlushStatus> =>
    this.#deps.getEffectiveMemoryConfig().enabled ? Promise.resolve("skipped") : this.memoryFlushExt.scheduleForArchive(conversationId, tailEntryId, context);
  rebindArchivedRootConversation = (oldConvId: number, archivedTopicId: string, context: Context = BACKGROUND_CONTEXT) =>
    this.builtinMemory.rebindArchivedRootConversation(oldConvId, archivedTopicId, context);

  async start(options?: { hasCustomStorage?: boolean; isKnownSecret?: (text: string) => boolean; watermark?: ScrubWatermarkOptions }): Promise<void> {
    this.#closing = false; this.#scrubClean = false;
    const at = (f: string) => fs.existsSync(path.join(this.#deps.stateDir, f));
    if (!this.#deps.getEffectiveMemoryConfig().enabled) void this.memoryFlushExt.recoverPendingArchiveFlushes(BACKGROUND_CONTEXT).catch(() => {});
    if (at(BUILTIN_MEMORY_FAILOVER_PAUSE_FILE)) {
      this.builtinMemory.setFailoverPaused(true);
      await this.builtinMemory.hydratePaused(BACKGROUND_CONTEXT).catch(() => {});
      return;
    }
    if (!options?.hasCustomStorage && (at("memory.sqlite") || at(BUILTIN_MEMORY_REDACTION_PENDING_FILE))) {
      this.builtinMemory.setScrubBlocked(true);
      const scrubWork = this.builtinMemory.store.runExclusiveUnopened(() =>
        scrubBuiltinMemorySecrets(this.#deps.stateDir, this.#deps.redact, compact({ isKnownSecret: options?.isKnownSecret, watermark: options?.watermark })),
      );
      let task: Promise<void> | null = null;
      task = (async () => {
        try {
          if ((await scrubWork).deletedRows > 0) this.#deps.onBuiltinMemoryStoreWrite?.();
          if (this.#closing) return;
          this.#scrubClean = true;
          this.builtinMemory.setScrubBlocked(false);
          await this.builtinMemory.start(BACKGROUND_CONTEXT);
          void this.builtinMemory.drainOutbox(BACKGROUND_CONTEXT).catch(() => {});
          await this.#deps.onBuiltinMemoryModeChanged?.(this.builtinMemory.buildStateView());
        } catch (err) { console.warn("[KuloBuiltinMemory] Startup secret scrub failed; built-in memory paused", err); }
        finally { if (this.#startupScrub === task) this.#startupScrub = null; }
      })();
      this.#startupScrub = task;
      return;
    }
    this.#scrubClean = !options?.hasCustomStorage;
    await this.builtinMemory.start(BACKGROUND_CONTEXT).catch((err) => console.warn("[KuloBuiltinMemory] Startup initialization failed", err));
  }

  async close(): Promise<void> {
    this.#closing = true;
    await this.#startupScrub?.catch(() => {});
    await this.builtinMemory.close().catch(() => {});
  }

  async onCompactionCommitted(conversationId: ConversationId, firstKept: number, context: Context = BACKGROUND_CONTEXT): Promise<void> {
    if (this.#deps.getEffectiveMemoryConfig().enabled) return;
    try {
      const conv = await this.#deps.getHarness().conversation(conversationId, context);
      const compEntry = (await conv?.entries({}, 8, undefined, context))?.items.find((e) => CompactionEntry.is(e));
      await this.memoryFlushExt.scheduleForCompaction(conversationId, firstKept, compEntry ? Number(compEntry.id) : firstKept, context);
    } catch { /* best-effort */ }
  }

  async onTicketSettled(ticketId: string, context: Context = BACKGROUND_CONTEXT): Promise<void> {
    if (this.#deps.getEffectiveMemoryConfig().enabled) return;
    try {
      const harness = this.#deps.getHarness();
      const ticket = (await harness.snapshot(KuloStateDoc, context))?.tickets?.[ticketId];
      const outcome = ticket && classifyTicketOutcome(ticket, { failed: ticket.latestReport?.state === "failed" && ticket.status !== "closed" });
      if (ticket && outcome) {
        await recordTicketOutcomeToWorkingMemory(harness, this.#deps.redact, ticket, outcome, { detail: ticket.latestReport?.summary ?? ticket.closure?.reason ?? ticket.stoppedReason }, context);
      }
    } catch { /* best-effort */ }
  }

  async forgetFromWorkingMemory(term: string, reason?: string, context: Context = BACKGROUND_CONTEXT): Promise<{ removedRecords: number }> {
    const res = await revokeWorkingMemoryTerm(this.#deps.getHarness(), this.#deps.redact, term, context);
    await this.#deps.getMemoryLifecycle().revokePrivateRetainsForTerm(term, reason, context).catch(() => {});
    return { removedRecords: res.removedRecords };
  }

  async onTopicDeleted(topicId: string, conversationId: number, context: Context = BACKGROUND_CONTEXT): Promise<void> {
    await purgeDeletedScopeWorkingMemory(this.#deps.getHarness(), this.#deps.redact, { topicId, conversationIds: [conversationId] }, context);
    await this.builtinMemory.schedulePurgeScope({ kind: "topic", targetId: topicId, conversationIds: [conversationId] }, context).catch(() => {});
  }

  async onProjectDeleted(projectId: string, conversationIds: readonly number[], context: Context = BACKGROUND_CONTEXT): Promise<void> {
    const harness = this.#deps.getHarness();
    for (const cid of conversationIds) {
      const conv = await harness.conversation(cid as ConversationId, context).catch(() => undefined);
      if (conv) await abortConversationSafely(harness, conv, context);
    }
    await purgeDeletedScopeWorkingMemory(harness, this.#deps.redact, { projectId, conversationIds }, context);
    await this.builtinMemory.schedulePurgeScope({ kind: "project", targetId: projectId, conversationIds }, context).catch(() => {});
  }
}
