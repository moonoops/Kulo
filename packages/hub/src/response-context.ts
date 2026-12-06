import { createHash } from "node:crypto";
import { AssistantEntry, ToolResultEntry, type EntryRecord } from "@earendil-works/pi-durable";
import { isRecoveryInputBoundary, WorkerRecoveryEntry } from "./state.js";
import { TurnAbortedEntry } from "./turn-aborted.js";
import { ContentPublicationEntry } from "./ui-cards.js";

const hash = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");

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
    if (isRecoveryInputBoundary(entry)) {
      resetTurn(id);
      recovering = WorkerRecoveryEntry.is(entry);
      continue;
    }
    if (TurnAbortedEntry.is(entry)) {
      resetTurn(undefined);
      continue;
    }
    if (recovering) continue;
    if (AssistantEntry.is(entry)) {
      const msg = entry.model?.[0];
      if (msg?.role !== "assistant") continue;
      currentResponseId ??= id;
      responseIds.set(id, currentResponseId);
      const toolCalls = msg.content.filter((p) => p.type === "toolCall");
      for (const call of toolCalls) {
        calls.set(call.id, currentResponseId);
        if (call.name === "kulo_publish_asset") {
          const srcCall = `asset:${hash([Number(entry.conversationId), call.id])}`;
          legacyAssets.set(`asset_${hash([Number(entry.conversationId), srcCall]).slice(0, 32)}`, currentResponseId);
        }
      }
      if (msg.stopReason !== "toolUse" && !toolCalls.length) resetTurn(undefined);
    } else if (ToolResultEntry.is(entry)) {
      const msg = entry.model?.[0];
      const rid = msg?.role === "toolResult" ? calls.get(msg.toolCallId) : undefined;
      if (rid !== undefined) responseIds.set(id, rid);
    } else if (ContentPublicationEntry.is(entry)) {
      const src = entry.data.source;
      const rid = src
        ? (src.conversationId === Number(entry.conversationId) ? calls.get(src.callId) : undefined)
        : (() => {
            const owners = entry.data.parts.map((p) => legacyAssets.get(p.partId));
            return owners.length && owners.every((o) => o !== undefined && o === owners[0]) ? owners[0] : undefined;
          })();
      if (rid !== undefined) responseIds.set(id, rid);
    }
  }
  return currentResponseId === undefined ? { responseIds } : { responseIds, currentResponseId };
}
