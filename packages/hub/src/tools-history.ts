import { defineExtension } from "@earendil-works/pi-durable";
import { num } from "@earendil-works/pi-schema";
import type { KuloConversationHistory } from "./conversation-history.js";
import { defineJsonTool as tool, optEnum, optNum, optStr, reqStr, toolObj } from "./core/tool-helpers.js";
export const createHistoryToolsExtension = (get: () => KuloConversationHistory) => defineExtension({
  name: "kulo-history",
  tools: [
    tool({
      name: "kulo_history_search", replay: "safe",
      description: "Search persisted chat transcripts in this conversation/project (incl. pre-compaction; `scope='project'` for project; `after`/`before` ms). For cross-session personal memory, use `kulo_memory_recall`.",
      parameters: toolObj({
        query: reqStr(), scope: optEnum(["conversation", "project"]), mode: optEnum(["phrase", "keywords"]),
        after: optNum(), before: optNum(), limit: optNum(), cursor: optStr(), max_chars: optNum(),
      }),
      execute: ({ max_chars: maxChars, ...r }, api, x) => get().search(+api.conversationId, { ...r, maxChars }, x),
    }),
    tool({
      name: "kulo_history_read", replay: "safe",
      description: "Read paginated verbatim text for a historical `entry_id` from `kulo_history_search` (historical evidence only).",
      parameters: toolObj({ entry_id: num(), conversation_id: optNum(), offset: optNum(), limit: optNum() }),
      execute: ({ entry_id: entryId, conversation_id: conversationId, ...r }, api, x) => get().read(+api.conversationId, { entryId, conversationId, ...r }, x),
    }),
  ],
});
