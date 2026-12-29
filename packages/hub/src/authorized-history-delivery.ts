import type { Context } from "@earendil-works/chord/context";
import { GenerationTask, hook, type ConversationId, type HookApi } from "@earendil-works/pi-durable";
import type { AuthorizedHistory } from "./authorized-history.js";
import { extractContentText, historyQuotes, messageUsesTool } from "./builtin-memory-entries.js";
import { KuloHttpError } from "./core/errors.js";
import { asRecord } from "./core/validation.js";

const searches = new Set(["kulo_history_search", "kulo_history_read"]);
const revoked = "本次查询的历史权限已变更，原话已不可用，请重新查询。";

/** A search may finish before another tool, or the user may revoke a grant
 * during generation. Retain only opaque handles for the lifetime of this run. */
export function historyDeliveryGuard(get: () => AuthorizedHistory) {
  // Generation tasks change at every tool boundary. A conversation has one
  // live run, and onRunEnd also covers failure and cancellation.
  type Sources = { refs: Set<string>; grants: Set<string> };
  const pending = new Map<ConversationId, Sources>();
  const valid = async (api: HookApi, ctx: Context, { refs, grants }: Sources) => {
    try {
      await get().validateReferences(+api.conversationId, refs, ctx, grants);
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
      const sources = pending.get(api.conversationId) ?? { refs: new Set<string>(), grants: new Set<string>() };
      // The memory projection has already removed prior runs' raw lookups.
      // A later instruction can follow a result in this very same request.
      for (const m of messages) {
        if (m.role === "toolResult" && (m.toolName === "kulo_history_read" || m.toolName === "kulo_status" || m.toolName === "kulo_evolve")) {
          const grant = asRecord(m.details)?.historyWindowKey;
          if (typeof grant === "string") sources.grants.add(grant);
        }
        if (historyQuotes.has(m) || (m.role === "toolResult" && !m.isError && messageUsesTool(m, searches))) {
          for (const ref of extractContentText(m.content).join("\n").matchAll(/#kulo-source-([a-f0-9]{40})/g)) sources.refs.add(ref[1]!);
        }
      }
      if (!sources.refs.size && !sources.grants.size) return;
      pending.set(api.conversationId, sources);
      if (!await valid(api, ctx, sources)) return { messages: [{ role: "user" as const, content: revoked, timestamp: api.now() }] };
    },
    afterResponse: async (answer, api, ctx) => {
      const sources = pending.get(api.conversationId);
      if (!sources || await valid(api, ctx, sources)) return;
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
