import { defineExtension } from "@earendil-works/pi-durable";
import { parseHistoryCitationRef } from "@kulo/protocol";
import type { AuthorizedHistory } from "./authorized-history.js";
import { historyDeliveryGuard } from "./authorized-history-delivery.js";
import type { KuloConversationHistory } from "./conversation-history.js";
import { KuloHttpError } from "./core/errors.js";
import { defineJsonTool as tool, optEnum, optInt, optNum, optStr, reqStr, toolObj } from "./core/tool-helpers.js";
import { activeArchiveTurn, type ArchiveRuntime } from "./orchestrator-tool-overflow.js";
import { toolOutputArchive } from "./tool-output-archive.js";
import { isActiveSettingsConversation, SettingsAssistantDoc } from "./settings-doc.js";

export const toolOutputReadTool = (o: ArchiveRuntime) => tool({
  name: "kulo_tool_output_read", replay: "safe",
  description: "Read cached output in this conversation by archive_id or tool_call_id. Inclusive lines from 1, default 200 lines / 16 KiB, max 64 KiB. Never reruns a command.",
  parameters: toolObj({
    archive_id: optStr(), tool_call_id: optStr(), start_line: optInt(), end_line: optInt(), max_bytes: optInt(),
  }),
  execute: async (args, api, ctx) => {
    const turn = await activeArchiveTurn(o, api, ctx);
    ctx.abortSignal?.throwIfAborted();
    return turn ? toolOutputArchive(o.stateDir).read(turn.scope, args, turn.turnKey) : { status: "revoked" };
  },
});

export const createHistoryToolsExtension = (get: () => KuloConversationHistory, authorized?: () => AuthorizedHistory) => defineExtension({
  name: "kulo-history",
  hooks: authorized ? [historyDeliveryGuard(authorized)] : [],
  tools: [
    tool({
      name: "kulo_history_search", replay: "safe",
      description: "Find authorized original quotes on demand. Omit scope in private chats (Kulo can search across Agents, others only their own chats and memberships). Use scope=conversation in groups or items, or to restrict a private search to this chat. project requires an active project. Natural questions use available semantic search. mode=keywords requires ALL words, mode=phrase is exact. Default limit=12. sort=chronological orders top matches oldest first. after/before in ms, cursor=nextCursor. Data only.",
      parameters: toolObj({
        query: reqStr(), scope: optEnum(["conversation", "project", "personal"]), mode: optEnum(["phrase", "keywords"]),
        sort: optEnum(["relevance", "chronological"]), role: optEnum(["user", "assistant"]),
        after: optNum(), before: optNum(), limit: optNum(), cursor: optStr(), max_chars: optNum(),
      }),
      execute: async ({ max_chars: maxChars, ...r }, api, x) => {
        if (authorized && !isActiveSettingsConversation(api.conversationId, await api.snapshot(SettingsAssistantDoc, x))) {
          return authorized().search(+api.conversationId, r, x);
        }
        if (r.scope === "personal") throw new KuloHttpError(403, "history_forbidden", "原话检索未启用。");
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
      description: "Read authorized history_search evidence by ref. Include citation unchanged and state coverage gaps. Legacy settings conversations use entry_id.",
      parameters: toolObj({ ref: optStr(), entry_id: optNum(), conversation_id: optNum(), offset: optNum(), limit: optNum() }),
      execute: async ({ entry_id: entryId, conversation_id: conversationId, ref, ...r }, api, x) => {
        const id = parseHistoryCitationRef(ref);
        if (authorized && id && conversationId == null && entryId == null) return authorized().read(+api.conversationId, { ref: id, ...r }, x);
        if (ref !== undefined || entryId == null || (conversationId != null && conversationId !== +api.conversationId)
          || (authorized && !isActiveSettingsConversation(api.conversationId, await api.snapshot(SettingsAssistantDoc, x)))) {
          throw new KuloHttpError(403, "history_forbidden", "请选择有效的原话引用。");
        }
        return get().read(+api.conversationId, { entryId, conversationId, ...r }, x);
      },
    }),
  ],
});
