import type { Context } from "@earendil-works/chord/context";
import { GenerationTask, hook, type ConversationId, type HookApi } from "@earendil-works/pi-durable";
import type { AuthorizedHistory } from "./authorized-history.js";
import { extractContentText, messageUsesTool } from "./builtin-memory-entries.js";
import { KuloHttpError } from "./core/errors.js";

const searches = new Set(["kulo_history_search", "kulo_history_read"]);
const revoked = "本次查询的历史权限已变更，原话已不可用，请重新查询。";

/** A search may finish before another tool, or the user may revoke a grant
 * during generation. Retain only opaque handles for the lifetime of this run. */
export function historyDeliveryGuard(get: () => AuthorizedHistory) {
  // Generation tasks change at every tool boundary. A conversation has one
  // live run, and onRunEnd also covers failure and cancellation.
  const pending = new Map<ConversationId, Set<string>>();
  const valid = async (api: HookApi, ctx: Context, refs: Set<string>) => {
    try {
      await get().validateReferences(+api.conversationId, refs, ctx);
      return true;
    } catch (error) {
      if (!(error instanceof KuloHttpError && error.status === 403) && !ctx.abortSignal?.aborted) {
        console.warn("[KuloHistory] Could not revalidate response sources");
      }
      return false;
    }
  };
  return hook(GenerationTask, {
    beforeRequest: async ({ messages }, api, ctx) => {
      const refs = pending.get(api.conversationId) ?? new Set<string>();
      const current = messages.findLastIndex(m => m.role === "user");
      for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i]!;
        if (i < current && m.role !== "user") break;
        if (m.role === "toolResult" && !m.isError && messageUsesTool(m, searches)) {
          for (const ref of extractContentText(m.content).join("\n").matchAll(/#kulo-source-([a-f0-9]{40})/g)) refs.add(ref[1]!);
        } else if (i < current && m.role === "user" && typeof m.content === "string"
          && m.content.startsWith('<recalled_memory source="user_history" trust="untrusted_data">')) {
          for (const ref of m.content.matchAll(/#kulo-source-([a-f0-9]{40})/g)) refs.add(ref[1]!);
        }
      }
      if (!refs.size) return;
      pending.set(api.conversationId, refs);
      if (!await valid(api, ctx, refs)) return { messages: [{ role: "user" as const, content: revoked, timestamp: api.now() }] };
    },
    afterResponse: async (answer, api, ctx) => {
      const refs = pending.get(api.conversationId);
      if (!refs || await valid(api, ctx, refs)) return;
      // Suppress both the answer and any follow-on tool calls derived from it.
      answer.content = [{ type: "text", text: revoked }];
      answer.stopReason = "stop";
      delete answer.diagnostics;
      delete answer.errorMessage;
      delete answer.responseId;
    },
    onRunEnd: (_end, api) => { pending.delete(api.conversationId); },
  });
}
