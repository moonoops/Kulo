import { defineEntry, defineExtension, hook, GenerationTask, LiveDoc, type ConversationId, type JsonObject, type Tx } from "@earendil-works/pi-durable";
import { privateEntryIds } from "./builtin-memory-entries.js";
import { KuloHttpError } from "./core/errors.js";
import { projectScope } from "./chat-project-scope.js";
import { buildMainBrainDeltaContext } from "./main-brain-delta-sync.js";
import { entryProjectScope } from "./main-brain-relay.js";
import { nativeMemoryScope, nativeMemoryScopeInTx, memoryScopedHistory } from "./native-memory-scope.js";
import { KuloProjectsDoc } from "./projects.js";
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

/** Read only a bounded, newly authorized excerpt. Never persist a second copy of it. */
export function createTopicHandoverExtension(redact: (t: string) => string) {
  return defineExtension({
    name: "kulo-topic-handover",
    hooks: [hook(GenerationTask, {
      beforeRequest: async ({ messages }, api, ctx) => {
        if (!messages.length || messages.length > 12) return;
        const state = await api.snapshot(KuloStateDoc, ctx);
        const tid = state?.conversationToTopic?.[String(api.conversationId)];
        const t = tid && state?.topics?.[tid];
        if (!t || (!t.assistantRevision && !t.collaboration && tid !== "root") || t.assistant?.mainBrain || t.deletedAt || t.archived) return;
        const page = await api.entries({ order: "descending" }, 32, undefined, ctx);
        const i = page.items.findIndex(e => Handover.is(e));
        const marker = page.items[i];
        if (!marker || i >= 16 || !Handover.is(marker) || marker.data.revoked) return;
        const current = t.projectId ? projectScope(t, await api.snapshot(KuloProjectsDoc, ctx)) : null;
        if (marker.data.project !== current) return;
        const scope = await nativeMemoryScope(api, ctx);
        if (marker.data.scope !== (scope ?? null)) return;
        const old = page.items.slice(i + 1, i + 17).filter(e => e.id < (marker.head ?? marker.id)).reverse();
        const boundary = old.findLastIndex(e => {
          const p = entryProjectScope(e);
          return p !== undefined && p !== current;
        });
        const priv = privateEntryIds(old);
        const prefs = (await api.snapshot(BuiltinMemoryDoc, ctx))?.preferences;
        const eligible = withoutRevokedEntries(memoryScopedHistory(old.slice(boundary + 1), [], scope, current), prefs)
          .filter(e => !priv.has(Number(e.id)));
        const { deltaPrefix } = buildMainBrainDeltaContext({
          conversationId: Number(api.conversationId),
          orderedEntries: eligible, excludeEntryIds: new Set(), queuedInputEntryIds: new Set(),
          resetSession: true, handover: true, projectScope: current, envs: [], redact,
        });
        if (!deltaPrefix) return;
        return { messages: [{ role: "user" as const, content: deltaPrefix, timestamp: api.now() }, ...messages] };
      },
    })],
  });
}
