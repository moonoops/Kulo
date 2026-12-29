import fs from "node:fs";
import path from "node:path";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { CompactionEntry, GenerationTask, LiveDoc, defineExtension, hook, type ConversationId, type Extension, type Harness } from "@earendil-works/pi-durable";
import type { BuiltinMemoryStateView, MainArchiveFlushStatus, MemoryBank } from "@kulo/protocol";
import { formatMemoryDate, inputPositions, runInput } from "./builtin-memory-entries.js";
import { BuiltinMemoryService, type BuiltinMemoryServiceDeps } from "./builtin-memory-service.js";
import { BUILTIN_MEMORY_FAILOVER_PAUSE_FILE } from "./cluster-sync-extras.js";
import { abortConversationSafely } from "./conversation-abort.js";
import { compact } from "./core/validation.js";
import { BUILTIN_MEMORY_REDACTION_PENDING_FILE, scrubBuiltinMemorySecrets } from "./credential-redaction.js";
import type { HubRuntimeGates } from "./hub-kernel-ports.js";
import { createMemoryFlushExtension, type MemoryFlushHost } from "./memory-flush.js";
import { capturePreferences } from "./memory-preferences.js";
import { PersonalityDoc } from "./personality-doc.js";
import { oldPreferenceValues, stripStaleMemory, withoutForgottenPreferences } from "./preference-replay.js";
import { withoutRevokedMessages } from "./workspace-memory-replay.js";
import { usesMemberMemory, workspaceTopic } from "./workspace-context.js";
import { isWorkerRelayCommitted } from "./scheduler-relay.js";
import type { ResolvedRawRagProviderModel } from "./rawrag-client.js";
import type { LocalRawRagRuntime } from "./rawrag-local-runtime.js";
import type { ScrubWatermarkOptions } from "./scrub-watermark.js";
import { KuloStateDoc } from "./state.js";
import { BuiltinMemoryDoc, type BuiltinMemoryPendingPurge } from "./summary-source-doc.js";
import { createBuiltinMemoryTools } from "./tools-memory.js";
import {
  buildTicketOutcomeRecord, classifyTicketOutcome, commitWorkingMemory, purgeDeletedScopeWorkingMemory,
  revokeWorkingMemoryTerm, upsertWorkingMemoryRecord,
} from "./working-memory.js";

export interface HubMemoryRuntimeDeps extends Pick<MemoryFlushHost, "completeZeroToolJson"> {
  stateDir: string;
  getHarness: () => Harness;
  getRuntimeGates: () => Pick<HubRuntimeGates, "isClosed" | "isRecovering" | "isHandoverBarrierActive">;
  onBuiltinMemoryModeChanged?: (state: BuiltinMemoryStateView) => void | Promise<void>;
  onBuiltinMemoryStoreWrite?: () => void;
  onPreferencesRevoked?: (target: { topicId: string } | { allPreferences: true }) => Promise<unknown>;
  purgeLegacyHistory?: (ids?: readonly number[]) => Promise<void>;
  isClusterStandbyActive?: () => boolean;
  redact: (text: string) => string;
  resolveProviderModel?: (providerId: string, modelId: string) => Promise<ResolvedRawRagProviderModel | undefined>;
  localRawRagRuntime?: LocalRawRagRuntime;
  ambient?: BuiltinMemoryServiceDeps["ambient"];
  foregroundBusy?: () => boolean;
}

export class HubMemoryRuntime {
  readonly #deps: HubMemoryRuntimeDeps;
  readonly builtinMemory: BuiltinMemoryService;
  readonly builtinMemoryRecallExt: Extension;
  readonly memoryFlushExt: ReturnType<typeof createMemoryFlushExtension>;
  #startupScrub: Promise<void> | null = null;
  #closing = false;
  #scrubClean = false;

  constructor(deps: HubMemoryRuntimeDeps) {
    this.#deps = deps;
    this.builtinMemory = new BuiltinMemoryService(compact({
      stateDir: deps.stateDir, getHarness: deps.getHarness, redact: deps.redact,
      scheduleIdleFlush: (input: Parameters<ReturnType<typeof createMemoryFlushExtension>["scheduleForIdle"]>[0], ctx: Context) =>
        this.memoryFlushExt.scheduleForIdle(input, ctx),
      abortIdleFlushTasks: (ctx: Context) => this.memoryFlushExt.abortIdleFlushTasks(ctx),
      onModeChanged: deps.onBuiltinMemoryModeChanged, onStoreWrite: deps.onBuiltinMemoryStoreWrite,
      isClusterStandbyActive: deps.isClusterStandbyActive,
      resolveProviderModel: deps.resolveProviderModel,
      localRawRagRuntime: deps.localRawRagRuntime, ambient: deps.ambient,
      maintenancePaused: () => this.#closing || deps.getRuntimeGates().isClosed() || deps.getRuntimeGates().isRecovering()
        || deps.getRuntimeGates().isHandoverBarrierActive() || Boolean(deps.foregroundBusy?.()),
      historyPaused: () => this.#closing || deps.getRuntimeGates().isHandoverBarrierActive(),
      onRevokeAll: async () => {
        await deps.onPreferencesRevoked?.({ allPreferences: true });
        await deps.purgeLegacyHistory?.();
      },
      onPurge: async (p: BuiltinMemoryPendingPurge, ctx: Context) => {
        const harness = deps.getHarness();
        const ids = p.conversationIds ?? [];
        const topics = p.kind === "topic" ? [p.targetId] : Object.values((await harness.snapshot(KuloStateDoc, ctx))?.topics ?? {})
          .filter(t => t.projectId === p.targetId || ids.includes(t.conversationId)).map(t => t.id);
        for (const topicId of topics) await deps.onPreferencesRevoked?.({ topicId });
        await deps.purgeLegacyHistory?.(ids);
        await purgeDeletedScopeWorkingMemory(harness, deps.redact, {
          ...(p.kind === "topic" ? { topicId: p.targetId } : { projectId: p.targetId }), conversationIds: ids,
        }, ctx);
      },
    }));
    this.builtinMemoryRecallExt = this.#createOrchestratorRecallExtension();
    this.memoryFlushExt = createMemoryFlushExtension({
      getHarness: deps.getHarness, redact: deps.redact,
      isClosed: () => deps.getRuntimeGates().isClosed(),
      isRecovering: () => deps.getRuntimeGates().isRecovering(),
      isHandoverBarrierActive: () => deps.getRuntimeGates().isHandoverBarrierActive(),
      completeZeroToolJson: deps.completeZeroToolJson,
      getBuiltinMemoryEpochs: () => this.builtinMemory.getCurrentEpochs(),
      getBuiltinMemoryFloorCursor: (cid) => this.builtinMemory.getFloorCursor(cid),
      queryExistingMemories: async (input, ctx) => {
        if (!this.builtinMemory.isEffectiveActive() || !input.queryText.trim() || ctx.abortSignal?.aborted) return [];
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const caller = compact({
            role: "router" as const,
            conversationId: String(input.conversationId),
            projectId: input.projectId || undefined,
          });
          const hits = await Promise.race([
            this.builtinMemory.recallForTool({
              caller, bank: "private", query: input.queryText, limit: input.limit,
              includeDefaults: false, embedTimeoutMs: 700, rerankTimeoutMs: 0,
            }, ctx).catch(() => []),
            new Promise<undefined>((resolve) => {
              timer = setTimeout(() => resolve(undefined), 1_500);
              timer.unref?.();
            }),
          ]);
          return (hits ?? []).map((h) => compact({
            id: h.id, date: formatMemoryDate(h) || undefined, category: h.category, content: h.content,
          }));
        } finally {
          if (timer) clearTimeout(timer);
        }
      },
      onFlushCommitInTx: async (tx, p) => {
        await this.builtinMemory.enqueueFlushDeliveriesInTx(tx, compact({
          conversationId: p.conversationId, records: p.verifiedRecords, forgottenTerms: p.forgottenTerms,
          expectedClearEpoch: p.expectedClearEpoch, expectedEngineEpoch: p.expectedEngineEpoch,
          advanceIdleFloorEntryId: p.advanceIdleFloorEntryId, advanceIdleFloorCharOffset: p.advanceIdleFloorCharOffset,
        }));
      },
      onFlushCommitted: (ctx) => this.builtinMemory.drainOutbox(ctx),
    });
  }

  createBuiltinMemoryTools = (defaultBank: MemoryBank) => createBuiltinMemoryTools({ defaultBank, port: this.builtinMemory });

  #createOrchestratorRecallExtension(): Extension {
    const builtinExt = this.builtinMemory.createRecallExtension();
    const preferenceHook = hook(GenerationTask, {
      beforeRequest: async ({ messages }, api, ctx) => {
        if (messages.length < 2) return;
        const [personal, memory, live] = await Promise.all([
          api.snapshot(PersonalityDoc, ctx), api.snapshot(BuiltinMemoryDoc, ctx), api.snapshot(LiveDoc, api.conversationId, ctx),
        ]);
        const needsScope = personal?.forgottenPreferences?.length || memory?.preferences?.entries.some(e => e.previous.length);
        const state = needsScope ? await api.snapshot(KuloStateDoc, ctx) : undefined, cid = Number(api.conversationId);
        const topic = usesMemberMemory(state, cid) ? undefined : workspaceTopic(state, cid);
        const terms = topic ? (personal?.forgottenPreferences ?? []).filter(t => t.projectId === (topic.projectId ?? null)) : [];
        const active = memory?.enabled !== false && this.builtinMemory.isEffectiveActive();
        let start = messages.findLastIndex(m => m.role === "user");
        if (live?.run?.first && (live.run.turns || live.run.inputs.length > 1)) {
          const cv = await this.#deps.getHarness().conversation(api.conversationId, ctx);
          const view = await cv?.context(ctx);
          if (view) start = runInput(view, live.run.first, inputPositions(view, messages))?.[0] ?? start;
        }
        const masked = withoutRevokedMessages(messages, memory?.preferences, cid, start);
        const current = masked && start >= 0 ? masked.indexOf(messages[start]!) : start;
        const cleaned = stripStaleMemory(masked ?? messages, active, memory?.clearedAt,
          [...(personal?.forgottenTerms ?? []), ...terms], current < 0 ? messages.length : current) ?? masked;
        if (!topic) return cleaned && { messages: cleaned };
        const filtered = withoutForgottenPreferences(cleaned ?? messages, terms,
          oldPreferenceValues(memory?.preferences, state, cid)) ?? cleaned;
        if (filtered) return { messages: filtered };
      },
      afterRun: async (_result, api, ctx) => {
        if (!this.builtinMemory.isEffectiveActive() || this.#closing || ctx.abortSignal?.aborted) return undefined;
        this.builtinMemory.history.schedule(Number(api.conversationId));
        try {
          await capturePreferences({
            harness: this.#deps.getHarness(), memory: this.builtinMemory, redact: this.#deps.redact,
          }, Number(api.conversationId));
        } catch {
          console.warn("[KuloPreferences] Could not verify the latest turn");
        }
        return undefined;
      },
    });
    return defineExtension({
      name: builtinExt.name,
      hooks: [...(builtinExt.hooks ?? []), preferenceHook],
    });
  }
  isScrubClean = (): boolean => this.#scrubClean;
  startBuiltinMemory = (context: Context = BACKGROUND_CONTEXT) => this.builtinMemory.start(context);
  forgetFromBuiltinMemory = async (term: string, context: Context = BACKGROUND_CONTEXT, projectId?: string | null) => {
    const result = await this.builtinMemory.forgetPrivateTerm(term, context, projectId);
    await this.#deps.purgeLegacyHistory?.();
    return result;
  };
  onTopicMoved = (topicId: string, nextProjectId: string | null, context: Context = BACKGROUND_CONTEXT) =>
    this.builtinMemory.onTopicMoved(topicId, nextProjectId, context).catch(() => {});
  scheduleForArchive = (conversationId: number, tailEntryId: number, context: Context = BACKGROUND_CONTEXT): Promise<MainArchiveFlushStatus> =>
    this.memoryFlushExt.scheduleForArchive(conversationId, tailEntryId, context);
  rebindArchivedRootConversation = (oldConvId: number, archivedTopicId: string, context: Context = BACKGROUND_CONTEXT) =>
    this.builtinMemory.rebindArchivedRootConversation(oldConvId, archivedTopicId, context);

  async start(options?: { hasCustomStorage?: boolean; isKnownSecret?: (text: string) => boolean; watermark?: ScrubWatermarkOptions }): Promise<void> {
    this.#closing = false;
    this.#scrubClean = false;
    const at = (f: string) => fs.existsSync(path.join(this.#deps.stateDir, f));
    if (this.builtinMemory.replicaPaused || at(BUILTIN_MEMORY_FAILOVER_PAUSE_FILE)) {
      this.builtinMemory.setFailoverPaused(true);
      await this.builtinMemory.hydratePaused(BACKGROUND_CONTEXT);
      return;
    }
    void this.memoryFlushExt.recoverPendingArchiveFlushes(BACKGROUND_CONTEXT).catch(() => {});
    if (!options?.hasCustomStorage && (at("memory.sqlite") || at(BUILTIN_MEMORY_REDACTION_PENDING_FILE))) {
      this.builtinMemory.setScrubBlocked(true);
      const permit = await this.builtinMemory.restorePermit(BACKGROUND_CONTEXT);
      const scrubWork = this.builtinMemory.store.runExclusiveUnopened(() =>
        scrubBuiltinMemorySecrets(this.#deps.stateDir, this.#deps.redact, compact({ isKnownSecret: options?.isKnownSecret, watermark: options?.watermark, permit })),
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
    if (this.builtinMemory.replicaPaused) return;
    try {
      const conv = await this.#deps.getHarness().conversation(conversationId, context);
      const compEntry = (await conv?.entries({}, 8, undefined, context))?.items.find((e) => CompactionEntry.is(e));
      await this.memoryFlushExt.scheduleForCompaction(conversationId, firstKept, compEntry ? Number(compEntry.id) : firstKept, context);
    } catch { /* best-effort */ }
  }

  async onTicketSettled(ticketId: string, key: string, context: Context = BACKGROUND_CONTEXT): Promise<void> {
    if (this.builtinMemory.replicaPaused) return;
    try {
      let record: ReturnType<typeof buildTicketOutcomeRecord>;
      await commitWorkingMemory(this.#deps.getHarness(), this.#deps.redact, (doc) => {
        upsertWorkingMemoryRecord(doc, record);
      }, context, undefined, async (tx) => {
        const ticket = (await tx.doc(KuloStateDoc)).tickets[ticketId];
        if (!ticket || ticket.memberExecution || !await isWorkerRelayCommitted(tx, ticketId, key)) return false;
        const outcome = classifyTicketOutcome(ticket, { failed: ticket.latestReport?.state === "failed" });
        if (!outcome) return false;
        record = buildTicketOutcomeRecord(ticket, outcome);
        return true;
      });
    } catch (error) {
      console.warn("[KuloWorkingMemory] Ticket outcome skipped", this.#deps.redact(String(error)));
    }
  }

  async forgetFromWorkingMemory(term: string, _reason?: string, context: Context = BACKGROUND_CONTEXT, projectId?: string | null): Promise<{ removedRecords: number }> {
    const res = await revokeWorkingMemoryTerm(this.#deps.getHarness(), this.#deps.redact, term, context, undefined, projectId);
    return { removedRecords: res.removedRecords };
  }

  async onTopicDeleted(topicId: string, conversationId: number, context: Context = BACKGROUND_CONTEXT): Promise<void> {
    await this.builtinMemory.schedulePurgeScope({ kind: "topic", targetId: topicId, conversationIds: [conversationId] }, context);
  }

  async onProjectDeleted(projectId: string, conversationIds: readonly number[], context: Context = BACKGROUND_CONTEXT): Promise<void> {
    const harness = this.#deps.getHarness();
    for (const cid of conversationIds) {
      const conv = await harness.conversation(cid as ConversationId, context).catch(() => undefined);
      if (conv) await abortConversationSafely(harness, conv, context);
    }
    await this.builtinMemory.schedulePurgeScope({ kind: "project", targetId: projectId, conversationIds }, context);
  }
}
