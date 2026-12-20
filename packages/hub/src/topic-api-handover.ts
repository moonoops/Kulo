import { defineEntry, defineExtension, hook, GenerationTask, type ConversationId, type JsonObject, type Tx } from "@earendil-works/pi-durable";
import { privateEntryIds } from "./builtin-memory-entries.js";
import { projectScope } from "./chat-project-scope.js";
import { buildMainBrainDeltaContext } from "./main-brain-delta-sync.js";
import { entryProjectScope } from "./main-brain-relay.js";
import { nativeMemoryScope, nativeMemoryScopeInTx, memoryScopedHistory } from "./native-memory-scope.js";
import { KuloProjectsDoc } from "./projects.js";
import { KuloStateDoc } from "./state.js";

const Handover = defineEntry<JsonObject>("kulo.topic.handover");

/** Move just the model context head. The user's transcript stays intact. */
export async function startApiContext(tx: Tx, cid: number, project: string | null) {
  if (!await tx.latestEntryId(cid as ConversationId)) return;
  const scope = await nativeMemoryScopeInTx(tx);
  await tx.appendEntry(Handover, cid as ConversationId, {
    head: "self", data: { project, scope: scope ?? null },
  });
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
        if (!t || !t.assistantRevision || t.assistant?.mainBrain || t.deletedAt || t.archived) return;
        const page = await api.entries({ order: "descending" }, 32, undefined, ctx);
        const i = page.items.findIndex(e => Handover.is(e));
        const marker = page.items[i];
        if (!marker || i >= 16 || !Handover.is(marker)) return;
        const current = t.projectId ? projectScope(t, await api.snapshot(KuloProjectsDoc, ctx)) : null;
        if (marker.data.project !== current) return;
        const scope = await nativeMemoryScope(api, ctx);
        if (marker.data.scope !== (scope ?? null)) return;
        const old = page.items.slice(i + 1, i + 17).reverse();
        const boundary = old.findLastIndex(e => {
          const p = entryProjectScope(e);
          return p !== undefined && p !== current;
        });
        const priv = privateEntryIds(old);
        const eligible = memoryScopedHistory(old.slice(boundary + 1), [], scope).filter(e => !priv.has(Number(e.id)));
        const { deltaPrefix } = buildMainBrainDeltaContext({
          orderedEntries: eligible, excludeEntryIds: new Set(), queuedInputEntryIds: new Set(),
          resetSession: true, handover: true, envs: [], redact,
        });
        if (!deltaPrefix) return;
        return { messages: [{ role: "user" as const, content: deltaPrefix, timestamp: api.now() }, ...messages] };
      },
    })],
  });
}
