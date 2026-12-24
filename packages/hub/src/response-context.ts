import { AssistantEntry, ToolResultEntry, type EntryRecord } from "@earendil-works/pi-durable";
import { isRecoveryInputBoundary, WorkerRecoveryEntry } from "./state.js";
import { sha256Hex } from "./ticket-card-view.js";
import { TurnAbortedEntry } from "./turn-aborted.js";
import { ContentPublicationEntry } from "./ui-cards.js";
import { WORKSPACE_REPLY } from "./workspace-context.js";

const hash = (v: unknown) => sha256Hex(JSON.stringify(v));

export function resolveResponseContext(entries: readonly EntryRecord[]): { responseIds: Map<number, number>; currentResponseId?: number } {
  const responseIds = new Map<number, number>(), calls = new Map<string, number>(), legacyAssets = new Map<string, number>();
  let currentResponseId: number | undefined, recovering = false;
  const resetTurn = (nextId?: number) => {
    currentResponseId = nextId;
    calls.clear();
    legacyAssets.clear();
  };

  for (const entry of entries) {
    const id = Number(entry.id);
    if (isRecoveryInputBoundary(entry) || entry.kind === WORKSPACE_REPLY) {
      resetTurn(id);
      recovering = WorkerRecoveryEntry.is(entry);
    } else if (TurnAbortedEntry.is(entry)) {
      resetTurn(undefined);
    } else if (recovering) {
      continue;
    } else if (AssistantEntry.is(entry)) {
      const msg = entry.model?.[0];
      if (msg?.role !== "assistant") continue;
      currentResponseId ??= id;
      responseIds.set(id, currentResponseId);
      const toolCalls = msg.content.filter((p) => p.type === "toolCall");
      for (const call of toolCalls) {
        calls.set(call.id, currentResponseId);
        if (call.name === "kulo_publish_asset") {
          const cid = Number(entry.conversationId);
          legacyAssets.set(`asset_${hash([cid, `asset:${hash([cid, call.id])}`]).slice(0, 32)}`, currentResponseId);
        }
      }
      if (msg.stopReason !== "toolUse" && !toolCalls.length) resetTurn(undefined);
    } else if (ToolResultEntry.is(entry)) {
      const msg = entry.model?.[0], rid = msg?.role === "toolResult" ? calls.get(msg.toolCallId) : undefined;
      if (rid !== undefined) responseIds.set(id, rid);
    } else if (ContentPublicationEntry.is(entry)) {
      const src = entry.data.source;
      const rid = src ? (src.conversationId === Number(entry.conversationId) ? calls.get(src.callId) : undefined)
        : (() => {
            const owners = entry.data.parts.map((p) => legacyAssets.get(p.partId));
            return owners.length && owners.every((o) => o !== undefined && o === owners[0]) ? owners[0] : undefined;
          })();
      if (rid !== undefined) responseIds.set(id, rid);
    }
  }
  return currentResponseId === undefined ? { responseIds } : { responseIds, currentResponseId };
}
