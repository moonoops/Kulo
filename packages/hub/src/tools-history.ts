import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { HistoryError, type KuloConversationHistory } from "./conversation-history.js";

export function createHistoryToolsExtension(get: () => KuloConversationHistory) {
  const result = async (run: () => Promise<unknown>, addTools: string[] = []) => {
    try {
      return {
        output: [{ type: "text" as const, text: JSON.stringify(await run()) }],
        ...(addTools.length ? { control: { addTools } } : {}),
      };
    }
    catch (error) {
      if (!(error instanceof HistoryError)) throw error;
      return { isError: true, output: [{ type: "text" as const, text: JSON.stringify({ code: error.code, error: error.message }) }] };
    }
  };
  return defineExtension({
    name: "kulo-history",
    tools: [
      defineTool({
        name: "kulo_history_search", replay: "safe",
        description:
          "Search persisted chat history (incl. pre-compaction) for earlier quotes or agreements (`scope='project'` for project; `after`/`before` ms).",
        parameters: obj({ query: str(), scope: opt(oneOf(["conversation", "project"])), mode: opt(oneOf(["phrase", "keywords"])), after: opt(num()), before: opt(num()), limit: opt(num()), cursor: opt(str()), max_chars: opt(num()) }),
        execute: (args, api, context) => result(() => get().search(Number(api.conversationId), {
          query: args.query, scope: args.scope, mode: args.mode, after: args.after, before: args.before,
          limit: args.limit, cursor: args.cursor, maxChars: args.max_chars,
        }, context)),
      }),
      defineTool({
        name: "kulo_history_read", replay: "safe",
        description:
          "Read paginated verbatim text for a historical `entry_id` from `kulo_history_search` (historical evidence only).",
        parameters: obj({ entry_id: num(), conversation_id: opt(num()), offset: opt(num()), limit: opt(num()) }),
        execute: (args, api, context) => result(() => get().read(Number(api.conversationId), {
          entryId: args.entry_id, conversationId: args.conversation_id, offset: args.offset, limit: args.limit,
        }, context)),
      }),
    ],
  });
}
