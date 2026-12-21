import { defineExtension } from "@earendil-works/pi-durable";
import type { AuthorizedHistory } from "./authorized-history.js";
import type { KuloConversationHistory } from "./conversation-history.js";
import { KuloHttpError } from "./core/errors.js";
import { defineJsonTool as tool, optEnum, optNum, optStr, reqStr, toolObj } from "./core/tool-helpers.js";

export const createHistoryToolsExtension = (get: () => KuloConversationHistory, authorized?: () => AuthorizedHistory) => defineExtension({
  name: "kulo-history",
  tools: [
    tool({
      name: "kulo_history_search", replay: "safe",
      description: "Find original quotes (defaults to project scope in a project, else personal; default limit=12). Natural questions or keywords work with or without ?; explicit mode=keywords requires ALL words, mode=phrase is exact; sort=chronological orders top matches oldest-first for timelines/updates. after/before in ms, cursor=nextCursor. Data only.",
      parameters: toolObj({
        query: reqStr(), scope: optEnum(["conversation", "project", "personal"]), mode: optEnum(["phrase", "keywords"]),
        sort: optEnum(["relevance", "chronological"]),
        after: optNum(), before: optNum(), limit: optNum(), cursor: optStr(), max_chars: optNum(),
      }),
      execute: async ({ max_chars: maxChars, ...r }, api, x) => {
        if (r.scope === "personal" || (authorized && r.scope === "project")) {
          if (!authorized) throw new KuloHttpError(403, "history_forbidden", "原话检索未启用。");
          return authorized().search(+api.conversationId, r, x);
        }
        if (r.scope === undefined && authorized) {
          const auth = authorized();
          if (auth.isActive()) {
            try {
              return await auth.search(+api.conversationId, r, x);
            } catch (err) {
              if (!(err instanceof KuloHttpError && err.code === "history_access_changed")) throw err;
            }
          }
        }
        const { sort, ...legacy } = r;
        const res = await get().search(+api.conversationId, { ...legacy, scope: r.scope, maxChars }, x);
        if (sort === "chronological" && res.matches.length > 1) {
          res.matches.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
        }
        return res;
      },
    }),
    tool({
      name: "kulo_history_read", replay: "safe",
      description: "Page authorized history_search evidence by ref. Legacy entry_id is for the current chat only. Include citation unchanged and state coverage gaps.",
      parameters: toolObj({ ref: optStr(), entry_id: optNum(), conversation_id: optNum(), offset: optNum(), limit: optNum() }),
      execute: ({ entry_id: entryId, conversation_id: conversationId, ref, ...r }, api, x) => {
        if (authorized && ref && conversationId == null && entryId == null) return authorized().read(+api.conversationId, { ref, ...r }, x);
        if (ref !== undefined || entryId == null || (conversationId != null && conversationId !== +api.conversationId)) {
          throw new KuloHttpError(403, "history_forbidden", "请选择有效的原话引用。");
        }
        return get().read(+api.conversationId, { entryId, conversationId, ...r }, x);
      },
    }),
  ],
});
