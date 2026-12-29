import type { Context } from "@earendil-works/chord/context";
import { estimateContextTokens, estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import {
  defineEntry, defineExtension, hook, CompactionEntry, GenerationTask, LiveDoc,
  type ConversationId, type Cursor, type EntryId, type EntryRecord, type Harness, type HookApi, type JsonObject, type Tx,
} from "@earendil-works/pi-durable";
import { marksPrivateHealthTurn, MEMORY_TOOL_ECHO_SKIP_NAMES, startsTranscriptTurn, transcriptPrivacyTurns } from "./builtin-memory-entries.js";
import { KuloUserEntry } from "./chat-submissions.js";
import { computeAgentContextThresholds, DEFAULT_COMPACTION_CONFIG } from "./config.js";
import { KuloHttpError } from "./core/errors.js";
import { asRecord } from "./core/validation.js";
import { projectScope } from "./chat-project-scope.js";
import { buildMainBrainDeltaContext } from "./main-brain-delta-sync.js";
import { entryProjectScope } from "./main-brain-relay.js";
import { nativeMemoryScope, nativeMemoryScopeInTx, memoryScopedHistory } from "./native-memory-scope.js";
import { KuloProjectsDoc } from "./projects.js";
import { KuloSettingsDoc } from "./settings.js";
import { SettingsAssistantDoc } from "./settings-doc.js";
import { BuiltinMemoryDoc } from "./summary-source-doc.js";
import { withoutRevokedEntries } from "./workspace-memory-replay.js";
import { KuloStateDoc } from "./state.js";

export const Handover = defineEntry<JsonObject>("kulo.topic.handover");

/** A pre-restore authorization cannot vouch for the existing short context.
 * Keep the transcript available for review while retiring every model head. */
export async function retireUnverifiedContexts(tx: Tx) {
  const st = await tx.doc(KuloStateDoc);
  const ids = new Set<ConversationId>();
  for (const t of Object.values(st.topics ?? {})) {
    const cid = t.conversationId as ConversationId;
    if (t.deletedAt == null && await tx.latestEntryId(cid)) ids.add(cid);
  }
  const settings = await tx.doc(SettingsAssistantDoc);
  for (const id of [settings.conversationId, ...(settings.archivedConversationIds ?? [])]) {
    if (id && !settings.deletedConversationIds?.includes(id) && await tx.latestEntryId(id as ConversationId)) ids.add(id as ConversationId);
  }
  for (const id of ids) await tx.appendEntry(Handover, id, { head: "self", data: { revoked: true } });
}

// A previous API request can contain both the old MEMORY.md section and replies
// quoting it. Invalidate only recipients of actual notes. No transcript is deleted.
export async function revokeAgentNotes(tx: Tx, clear: boolean, busy?: (cid: number) => boolean) {
  const state = await tx.doc(KuloStateDoc);
  const recipients = new Set<ConversationId>();
  const affected = new Set(state.workspaceMemory?.recipients ?? []);
  for (const agent of Object.values(state.workspaceAgents ?? {})) {
    if (!agent.memory) continue;
    const topic = state.topics?.[agent.topicId];
    if (topic && topic.deletedAt == null) affected.add(topic.conversationId);
    if (clear) { agent.memory = ""; agent.revision++; }
  }
  for (const id of affected) {
    const topic = state.topics?.[state.conversationToTopic?.[String(id)] ?? ""];
    if (!topic || topic.deletedAt != null || topic.conversationId !== id) continue;
    const cid = id as ConversationId;
    // An in-flight answer could append a quote of the old notes *after*
    // the new context head. Reject atomically, before acknowledging a reset.
    const live = await tx.doc(LiveDoc, cid);
    if ((live.run && !live.run.afterRun) || live.compactions?.length || busy?.(cid)) {
      throw new KuloHttpError(409, "collaboration_busy", "有个人记忆的 Agent 仍在回复或整理上下文，请在结束后重试。");
    }
    if (await tx.latestEntryId(cid)) recipients.add(cid);
  }
  if (state.workspaceMemory) {
    state.workspaceMemory.receipts = {};
    delete state.workspaceMemory.recipients;
  }
  // The durable transaction requires every table read before the first write.
  for (const cid of recipients) await tx.appendEntry(Handover, cid, { head: "self", data: { revoked: true } });
}

/** Move just the model context head. The user's transcript stays intact. */
export async function startApiContext(tx: Tx, cid: number, project: string | null) {
  if (!await tx.latestEntryId(cid as ConversationId)) return;
  const scope = await nativeMemoryScopeInTx(tx);
  await tx.appendEntry(Handover, cid as ConversationId, {
    head: "self", data: { project, scope: scope ?? null },
  });
}

// Admission reads submission tables and must precede the first table write.
// Capture the old scope first, then point the head at the newly admitted input.
export async function prepareWorkspaceHandover(tx: Tx, cid: ConversationId, project: string | null) {
  if (!await tx.latestEntryId(cid)) return;
  const scope = await nativeMemoryScopeInTx(tx);
  const live = await tx.doc(LiveDoc, cid);
  return async () => {
    const head = live.run?.first;
    if (!head) throw new Error("Missing workspace input after admission");
    await tx.appendEntry(Handover, cid, { head, data: { project, scope: scope ?? null } });
  };
}

/** Scan backward from the actual context cut. An earlier model switch under
 * the same grants may be crossed, but a revocation or project change may not. */
async function handoverHistory(api: HookApi, ctx: Context, before: EntryId, floor: number,
  current: string | null, scope: string | undefined, maxBytes: number, modelSwitch: boolean) {
  const entries: EntryRecord[] = [];
  let cursor: Cursor | undefined, truncated = false, userBytes = 0;
  if (before <= floor + 1) return { entries, truncated };
  const query = { order: "descending" as const, minEntryId: (floor + 1) as EntryId, maxEntryId: (before - 1) as EntryId };
  scan: do {
    const page = await api.entries(query, modelSwitch ? 64 : 16, cursor, ctx);
    for (const row of page.items) {
      if (row.id <= floor) break scan;
      if (Handover.is(row)) {
        if (row.data.revoked) {
          // A live reset points to the first newly authorized user input.
          floor = Math.max(floor, (row.head ?? row.id) - 1);
          continue;
        }
        if (row.data.project !== current || row.data.scope !== (scope ?? null)) break scan;
      }
      const project = entryProjectScope(row);
      if (project !== undefined && project !== current) { truncated = true; break scan; }
      entries.push(row);
      if (KuloUserEntry.is(row)) userBytes += Buffer.byteLength(row.data.text ?? "");
    }
    cursor = page.next;
    if (cursor && (!modelSwitch || entries.length >= 1_024 || userBytes >= maxBytes)) {
      truncated = true;
      break;
    }
  } while (cursor);
  entries.reverse();
  // A page starting halfway through a tool round cannot authorize its answer.
  if (truncated) {
    const first = entries.findIndex(startsTranscriptTurn);
    entries.splice(0, first < 0 ? entries.length : first);
  }
  return { entries, truncated };
}

function restrictedTurns(entries: readonly EntryRecord[]) {
  const blocked = new Set<number>();
  for (const { from, to, private: hidden } of transcriptPrivacyTurns(entries)) {
    const turn = entries.slice(from, to);
    if (hidden || turn.some(row => {
      const d = asRecord(row.data);
      return d?.privateContext || d?.privateIds || d?.excludeFromMemory || d?.detachedReview || d?.relayRequestIds
        || marksPrivateHealthTurn(row, MEMORY_TOOL_ECHO_SKIP_NAMES);
    })) for (const row of turn) blocked.add(Number(row.id));
  }
  return blocked;
}

/** A signed summary binds the original handover by ID only. Always reload its
 * source under the current grants, never copy historical quotes into a new head. */
export function createTopicHandoverExtension(redact: (t: string) => string, getHarness: () => Harness,
  summaryHandoverId: (cid: ConversationId, head: EntryRecord, ctx: Context) => Promise<number | undefined>) {
  return defineExtension({
    name: "kulo-topic-handover",
    hooks: [hook(GenerationTask, {
      beforeRequest: async ({ messages }, api, ctx) => {
        if (!messages.length) return;
        const state = await api.snapshot(KuloStateDoc, ctx);
        const tid = state?.conversationToTopic?.[String(api.conversationId)];
        const t = tid && state?.topics?.[tid];
        if (!t || (!t.assistantRevision && !t.collaboration && tid !== "root") || t.assistant?.mainBrain || t.deletedAt || t.archived) return;
        const head = await getHarness().commit(tx => tx.latestHeadMarker(api.conversationId), ctx);
        if (!head) return;
        let marker: EntryRecord | undefined = head;
        if (CompactionEntry.is(head)) {
          const id = await summaryHandoverId(api.conversationId, head, ctx);
          if (!id || !Number.isSafeInteger(id) || id < 1 || id >= head.head) return;
          marker = await api.entry(Handover, id as EntryId, ctx);
          if (!marker || marker.id !== marker.head || marker.conversationId !== api.conversationId) return;
        }
        if (!Handover.is(marker) || marker.data.revoked || !marker.head) return;
        const modelSwitch = marker.head === marker.id;
        // Tool pairs do not supersede a speaker's handover. Its lifetime is
        // the authorized head, bounded by the same input budget as other history.
        const current = t.projectId ? projectScope(t, await api.snapshot(KuloProjectsDoc, ctx)) : null;
        if (marker.data.project !== current) return;
        const scope = await nativeMemoryScope(api, ctx);
        if (marker.data.scope !== (scope ?? null)) return;
        const mem = await api.snapshot(BuiltinMemoryDoc, ctx);
        if (mem?.unverifiedReplica || mem?.pendingRevokeAll) return;
        const agent = await api.agent(ctx), ref = agent.model;
        const model = ref && api.models.getModel(ref.provider, ref.modelId);
        if (!ref || !model) return;
        const config = (await api.snapshot(KuloSettingsDoc, ctx))?.model.compaction ?? DEFAULT_COMPACTION_CONFIG;
        const limits = computeAgentContextThresholds(config, { ...model, id: ref.modelId }, agent.compaction);
        const used = Math.max(estimateContextTokens(messages).tokens, messages.reduce((n, m) => n + estimateMessageTokens(m), 0));
        // One token per UTF-8 byte bounds even dense input. Leave headroom for
        // the host's dynamic sections and tools, which are rendered later.
        const free = limits.blocking - used - Math.max(4_096, Math.ceil(used * 0.15));
        const maxBytes = Math.min(modelSwitch ? limits.keepRecentTokens : 8_000, free);
        const floor = mem?.historyFloors?.[String(api.conversationId)] ?? 0;
        const { entries, truncated } = await handoverHistory(api, ctx, marker.head, floor, current, scope, maxBytes, modelSwitch);
        const blocked = restrictedTurns(entries);
        const authorized = new Set(withoutRevokedEntries(entries, mem?.preferences).map(e => e.id));
        const eligible = memoryScopedHistory(entries, [], scope, current)
          .filter(e => authorized.has(e.id) && !blocked.has(Number(e.id)));
        const { deltaPrefix } = buildMainBrainDeltaContext({
          conversationId: Number(api.conversationId), scoped: !!t.collaboration && tid !== "root",
          orderedEntries: eligible, excludeEntryIds: new Set(), queuedInputEntryIds: new Set(),
          resetSession: true, projectScope: current, envs: [], redact,
          handover: { maxBytes, truncated: truncated || blocked.size > 0 || authorized.size !== entries.length },
        });
        if (!deltaPrefix) return;
        return { messages: [{ role: "user" as const, content: deltaPrefix, timestamp: Number(marker.id) }, ...messages] };
      },
    })],
  });
}
