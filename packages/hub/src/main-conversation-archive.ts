import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
  InboxDoc, LiveDoc, ROOT_CONVERSATION_ID, configure,
  type AgentChange, type Conversation, type ConversationId, type Cursor,
  type Extension, type Harness, type ModelRef, type ToolRegistration, type Tx,
} from "@earendil-works/pi-durable";
import type {
  ArchiveMainConversationInput, ArchiveMainConversationResult, MainArchiveFinalizeRecord,
  MainArchiveFinalizeSteps, MainArchiveFlushStatus, TicketRecord, TopicSummary,
} from "@kulo/protocol";
import { ActionConfirmationsDoc, effectiveConfirmationEffect, type PendingActionConfirmation } from "./action-confirmations.js";
import { KuloSettingsDoc } from "./settings.js";
import { primaryAssistant } from "./topic-assistant.js";
import { PendingChatAttachmentsDoc } from "./chat-attachment-deliveries.js";
import type { KuloConnections } from "./connections.js";
import type { HubContextGuard } from "./context-compaction.js";
import { compact } from "./core/validation.js";
import type { HubDeliveryCoordinator } from "./hub-delivery-coordinator.js";
import { extractDisplayMessages } from "./hub-display-projection.js";
import type { HubRuntimeGates } from "./hub-kernel-ports.js";
import { MediaNoticesDoc } from "./hub-media-delivery.js";
import type { HubMemoryRuntime } from "./hub-memory-runtime.js";
import type { HubTopicManager } from "./hub-topic-manager.js";
import { KuloMediaJobsDoc } from "./media-jobs.js";
import { extractEntryTextAndRole } from "./memory-flush.js";
import { MemoryFlushNotice } from "./memory-flush-notice.js";
import { ProjectError } from "./projects.js";
import { ORCHESTRATOR_MAX_TURNS } from "./run-health-policy.js";
import { abortSideQuestionConversations, offlineSideQuestionsInTx } from "./side-questions.js";
import { KuloStateDoc, ensureDefaultRootTopic, hasPendingWorkspaceApply, isTicketUnfinished, type KuloDurableState } from "./state.js";
import { UiCardsDoc } from "./ui-cards.js";
import type { KuloVoiceCalls } from "./voice-calls.js";
import { rehomeRootWorkingMemoryOnArchive } from "./working-memory.js";

export type { MainArchiveFinalizeRecord, MainArchiveFinalizeSteps };

const ACTIVE_MEDIA = new Set(["queued", "submitting", "running", "collecting"]);
const plain = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const gate = (blocked: boolean, code: string, msg: string, status = 409) => { if (blocked) throw new ProjectError(status, code, msg); };

interface ArchiveDeps {
  harness: Harness;
  runtimeGates: Pick<HubRuntimeGates, "isClosed" | "isRecovering" | "isHandoverBarrierActive">;
  delivery: Pick<HubDeliveryCoordinator, "queueChat">;
  topics: Pick<HubTopicManager, "drainTopicActivity" | "replaceWatchedTopic">;
  voiceCalls: Pick<KuloVoiceCalls, "hasActiveOrPendingCallForTopic">;
  contextGuard: Pick<HubContextGuard, "isCompacting">;
  memoryRuntime: Pick<HubMemoryRuntime, "scheduleForArchive" | "rebindArchivedRootConversation">;
  connectionManager: Pick<KuloConnections, "hasPendingAccessRequest" | "redact">;
  orchestrator: {
    resolveAgent: (assistant?: TopicSummary["assistant"]) => { model?: ModelRef; thinkingLevel?: ModelThinkingLevel };
    extensions: (isRoot: boolean) => readonly Extension[];
    tools: (isRoot: boolean) => readonly ToolRegistration[];
    mainWorkspaceDir: string;
  };
  hooks: {
    getAgentName: () => string; isLongTermMemoryActive: () => boolean;
    closeOrchestratorBrowserSessionByConversation: (id: number) => Promise<void>;
    onActiveRootChanged?: (conv: Conversation) => void; broadcastTicketsAndBoards?: (ctx: Context) => Promise<void>;
  };
  now?: () => number;
}

const isBlockingTicket = (t: TicketRecord, oldId: number) => {
  const c = t.originConversationId;
  const belongs = (t.originTopicId ?? "root") === "root" && (c === undefined ? oldId === Number(ROOT_CONVERSATION_ID) : c === oldId);
  if (!belongs && c !== oldId) return false;
  return isTicketUnfinished(t) || hasPendingWorkspaceApply(t) || Boolean(t.cleanupPending || t.finalRelayPending) ||
    t.recovery?.state === "recovering" ||
    Boolean(t.schedule && t.schedule.deletedAt === undefined && (t.schedule.nextRunAt != null || (t.schedule.repeatEverySeconds && t.status === "ready")));
};
function allocateTopicId(state: Readonly<KuloDurableState>, oldId: number, now: number): string {
  const base = `topic-archive-${oldId}`;
  if (!state.topics?.[base]) return base;
  let cand = `${base}-${now}`, seq = 2;
  while (state.topics?.[cand]) cand = `${base}-${now}-${seq++}`;
  return cand;
}
function archiveTitle(now: number, existing: ReadonlySet<string>): string {
  const d = new Date(now), p = (n: number) => String(n).padStart(2, "0");
  const base = `主对话归档 · ${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  if (!existing.has(base)) return base;
  const timed = `${base} ${p(d.getHours())}:${p(d.getMinutes())}`;
  if (!existing.has(timed)) return timed;
  let seq = 2;
  while (existing.has(`${timed} (${seq})`)) seq++;
  return `${timed} (${seq})`;
}
async function hasArchivableEntries(tx: Tx, convId: ConversationId, redact: (t: string) => string): Promise<boolean> {
  for (let cursor: Cursor | undefined; ; ) {
    const page = await tx.scanEntries({ conversationId: convId, order: "descending" }, 100, cursor);
    if (!page.items.length) return false;
    const entries = page.items.filter(e => !MemoryFlushNotice.is(e));
    if (extractDisplayMessages(entries).length > 0 || entries.some((e) => extractEntryTextAndRole(e, redact) !== undefined)) return true;
    if (!page.next) return false;
    cursor = page.next;
  }
}

export class MainConversationArchiveService {
  readonly #deps: ArchiveDeps;
  #archiving = false;

  constructor(deps: ArchiveDeps) { this.#deps = deps; }
  isArchivingRoot() { return this.#archiving; }
  #now() { return this.#deps.now ? this.#deps.now() : Date.now(); }
  #assertReady() {
    const g = this.#deps.runtimeGates;
    gate(g.isClosed() || g.isRecovering() || g.isHandoverBarrierActive(), "hub_unavailable", "中枢当前不可归档。", 503);
  }
  #agentChange(isRoot: boolean, assistant?: TopicSummary["assistant"]): AgentChange {
    const o = this.#deps.orchestrator, { model, thinkingLevel } = o.resolveAgent(assistant);
    return { model, thinkingLevel, extensions: o.extensions(isRoot), tools: o.tools(isRoot), cwd: o.mainWorkspaceDir, maxTurns: ORCHESTRATOR_MAX_TURNS };
  }

  async archiveMainConversation(input: ArchiveMainConversationInput, ctx: Context = BACKGROUND_CONTEXT): Promise<ArchiveMainConversationResult> {
    const d = this.#deps, expectedId = input?.expectedConversationId;
    gate(!Number.isSafeInteger(expectedId) || expectedId < 1, "invalid_archive_request", "无效会话 ID。", 400);
    this.#assertReady();

    return d.delivery.queueChat("root", async () => {
      this.#assertReady();
      this.#archiving = true;
      try {
        await this.finalizeMainArchive(ctx);
        await d.topics.drainTopicActivity("root");
        gate(d.voiceCalls.hasActiveOrPendingCallForTopic("root"), "voice_call_active", "主对话正在通话。");
        const now = this.#now(), redact = (t: string) => d.connectionManager.redact(t);

        const res = await d.harness.commit(async (tx) => {
          const state = await tx.doc(KuloStateDoc), root = ensureDefaultRootTopic(state, d.hooks.getAgentName());
          const oldId = root.conversationId, oldKey = String(oldId);
          gate(oldId !== expectedId, "root_conversation_changed", "主对话已更新。");

          const [live, inbox, pendAtts, mediaJobs, mediaNotices, confs, uiCards] = await Promise.all([
            tx.doc(LiveDoc, oldId as ConversationId), tx.doc(InboxDoc, oldId as ConversationId),
            tx.doc(PendingChatAttachmentsDoc), tx.doc(KuloMediaJobsDoc), tx.doc(MediaNoticesDoc),
            tx.doc(ActionConfirmationsDoc), tx.doc(UiCardsDoc),
          ]);
          gate(Boolean(live.run || (live.compactions?.length ?? 0) > 0 || d.contextGuard.isCompacting(oldId)), "conversation_busy", "主对话繁忙。");
          gate(inbox.items.length > 0 || (state.pausedChats?.[oldKey]?.length ?? 0) > 0, "pending_messages", "有待处理消息。");
          gate(Object.values(pendAtts.messages ?? {}).some((m) => m.topicId === "root" || m.conversationId === oldId), "pending_attachments", "有待发附件。");
          gate(Object.values(state.tickets).some((t) => isBlockingTicket(t, oldId)), "blocking_tickets", "有未收尾任务。");

          const oldTids = new Set(Object.values(state.tickets ?? {}).filter((t) => t.originTopicId === "root" || t.originConversationId === oldId).map((t) => t.id));
          const jobMatch = (s: { setupClientId?: string; ticketId?: string; conversationId?: number; topicId?: string }) =>
            !s.setupClientId && ((!s.ticketId && (s.conversationId === oldId || s.topicId === "root")) || (s.ticketId !== undefined && oldTids.has(s.ticketId)) || s.topicId === "root");
          gate(Object.values(mediaJobs.jobs ?? {}).some((j) => jobMatch(j.source) && (ACTIVE_MEDIA.has(j.status) || (j.status === "completed" && !j.deliveredAt) || (j.settledVersion !== undefined && j.settledVersion !== j.notifiedSettledVersion))),
            "pending_media_jobs", "有未完成媒体任务。");
          gate((mediaNotices.pendingRelays?.[oldKey]?.length ?? 0) > 0, "pending_media_relays", "有待回传媒体。");

          const seenConf = new Map<string, PendingActionConfirmation>();
          for (const item of [...Object.values(confs.byId ?? {}), ...Object.values(confs.byCardId ?? {})]) seenConf.set(item.id, item);
          gate([...seenConf.values()].some((r) => r.conversationId === oldId && (r.status === "pending" || r.status === "pending_orchestrator" || effectiveConfirmationEffect(r) === "dispatched")),
            "pending_confirmations", "有待确认操作。");
          gate(d.connectionManager.hasPendingAccessRequest(oldId, oldTids), "pending_connection_approval", "有待审批连接。");

          if (!(await hasArchivableEntries(tx, oldId as ConversationId, redact))) return { archived: false as const, oldId };
          const tailEntryId = Number((await tx.latestEntryId(oldId as ConversationId)) ?? 0);
          const created = await tx.createConversation({ ownership: { kind: "ownerless" } });
          const assistant = primaryAssistant(state, await tx.doc(KuloSettingsDoc));
          await configure(tx, created.id, this.#agentChange(true, assistant));
          const newConvId = Number(created.id), archivedTopicId = allocateTopicId(state, oldId, now);
          const titles = new Set(Object.values(state.topics ?? {}).filter((t) => t.deletedAt === undefined).map((t) => t.title));
          const archivedTopic: TopicSummary = compact({
            id: archivedTopicId, conversationId: oldId, title: archiveTitle(now, titles),
            createdAt: root.createdAt, updatedAt: now, archived: true, archivedFromRoot: true,
            assistant: root.assistant ?? assistant, assistantRevision: root.assistantRevision,
            lastMessagePreview: root.lastMessagePreview, lastMessageAt: root.lastMessageAt, lastAssistantMessageAt: root.lastAssistantMessageAt,
          });

          for (const tid of oldTids) { const t = state.tickets[tid]; if (t) { t.originTopicId = archivedTopicId; t.originConversationId ??= oldId; } }
          for (const b of Object.values(state.boards ?? {})) {
            if (b.originConversationId === oldId || (b.originTopicId === "root" && b.originConversationId === undefined)) {
              b.originTopicId = archivedTopicId; b.originConversationId ??= oldId;
            }
          }
          for (const j of Object.values(mediaJobs.jobs ?? {})) {
            if (!j.source.setupClientId && j.source.topicId === "root" && (j.source.conversationId === oldId || (j.source.ticketId !== undefined && oldTids.has(j.source.ticketId)))) j.source.topicId = archivedTopicId;
          }
          for (const c of Object.values(uiCards.cards ?? {})) if (c.originConversationId === oldId && c.topicId === "root") c.topicId = archivedTopicId;
          const sideQIds = await offlineSideQuestionsInTx(tx, { topicId: "root", conversationId: oldId, reason: "主对话已归档", now, redact });

          state.topics ??= {}; state.conversationToTopic ??= {};
          state.topics[archivedTopicId] = archivedTopic;
          root.conversationId = newConvId; root.updatedAt = now;
          delete root.assistantRevision;
          if (assistant) root.assistant = assistant;
          else delete root.assistant;
          delete root.lastMessagePreview; delete root.lastMessageAt; root.lastAssistantMessageAt = 0; delete root.assistantMessageAts;
          state.topics.root = root;
          state.conversationToTopic[oldKey] = archivedTopicId;
          state.conversationToTopic[String(newConvId)] = "root";
          if (state.topicTitles?.root) delete state.topicTitles.root;
          state.pendingMainArchiveFinalize = {
            oldConvId: oldId, newConvId, archivedTopicId, tailEntryId, createdAt: now,
            steps: { reconfiguredOld: false, watchedNew: false, rehomedWorkingMemory: false, dispatchedFlush: false, reboundBuiltinMemory: false },
          };
          return { archived: true as const, archivedTopic: plain(archivedTopic), newConvId, sideQIds };
        }, ctx);

        if (!res.archived) return { archived: false, reason: "empty_conversation", rootConversationId: res.oldId };
        if (res.sideQIds.length) await abortSideQuestionConversations(d.harness, res.sideQIds, ctx);

        const longTermMemoryActive = d.hooks.isLongTermMemoryActive();
        try {
          const fin = await this.finalizeMainArchive(ctx);
          return { archived: true, archivedTopic: res.archivedTopic, rootConversationId: res.newConvId, memoryFlush: fin.memoryFlush ?? "already_up_to_date", longTermMemoryActive };
        } catch (error) {
          console.warn("[KuloMainArchive] Post-commit finalization deferred", error);
          return { archived: true, archivedTopic: res.archivedTopic, rootConversationId: res.newConvId, memoryFlush: "skipped", longTermMemoryActive, finalizePending: true };
        }
      } finally { this.#archiving = false; }
    });
  }

  async finalizeMainArchive(ctx: Context = BACKGROUND_CONTEXT): Promise<{ pending: boolean; memoryFlush?: MainArchiveFlushStatus }> {
    const d = this.#deps, state = await d.harness.snapshot(KuloStateDoc, ctx), pending = state?.pendingMainArchiveFinalize;
    if (!pending) return { pending: false };
    let memoryFlush: MainArchiveFlushStatus | undefined;
    const isDeleted = async () => { const t = (await d.harness.snapshot(KuloStateDoc, ctx))?.topics?.[pending.archivedTopicId]; return !t || t.deletedAt !== undefined; };
    const step = async (key: keyof MainArchiveFinalizeSteps, work: () => Promise<void>, clear = false) => {
      if (!pending.steps[key]) { await work(); await this.#markStep(pending, key, ctx, clear); }
      else if (clear) await this.#markStep(pending, undefined, ctx, true);
    };

    await step("reconfiguredOld", async () => {
      await d.hooks.closeOrchestratorBrowserSessionByConversation(pending.oldConvId).catch(() => {});
      const t = state.topics?.[pending.archivedTopicId];
      if (t && t.deletedAt === undefined) {
        const oldConv = await d.harness.conversation(pending.oldConvId as ConversationId, ctx);
        if (oldConv) await oldConv.configure(this.#agentChange(false, t.assistant), ctx);
      }
    });
    await step("watchedNew", async () => {
      const [latest, newConv] = await Promise.all([d.harness.snapshot(KuloStateDoc, ctx), d.harness.conversation(pending.newConvId as ConversationId, ctx)]);
      if (newConv && latest?.topics?.root?.conversationId === pending.newConvId) {
        d.hooks.onActiveRootChanged?.(newConv);
        await d.topics.replaceWatchedTopic("root", newConv, ctx);
      }
      await d.hooks.broadcastTicketsAndBoards?.(ctx).catch(() => {});
    });
    await step("rehomedWorkingMemory", async () => {
      await rehomeRootWorkingMemoryOnArchive({
        harness: d.harness, redact: (t) => d.connectionManager.redact(t),
        oldConvId: pending.oldConvId, newConvId: pending.newConvId, archivedTopicId: pending.archivedTopicId,
        tailEntryId: pending.tailEntryId, archivedDeleted: await isDeleted(), context: ctx,
      });
    });
    await step("dispatchedFlush", async () => {
      const del = await isDeleted();
      memoryFlush = !del && pending.tailEntryId > 0
        ? await d.memoryRuntime.scheduleForArchive(pending.oldConvId, pending.tailEntryId, ctx)
        : (del ? "skipped" : "already_up_to_date");
    });
    await step("reboundBuiltinMemory", () => d.memoryRuntime.rebindArchivedRootConversation(pending.oldConvId, pending.archivedTopicId, ctx), true);
    return compact({ pending: false, memoryFlush });
  }

  async #markStep(exp: MainArchiveFinalizeRecord, step: keyof MainArchiveFinalizeSteps | undefined, ctx: Context, clear = false) {
    await this.#deps.harness.commit(async (tx) => {
      const state = await tx.doc(KuloStateDoc), live = state.pendingMainArchiveFinalize;
      if (!live || live.oldConvId !== exp.oldConvId || live.newConvId !== exp.newConvId) return;
      if (step) live.steps[step] = true;
      if (clear && (!step || Object.values(live.steps).every(Boolean))) delete state.pendingMainArchiveFinalize;
    }, ctx);
  }
}
