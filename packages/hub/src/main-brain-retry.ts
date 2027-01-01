import { randomUUID } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import * as D from "@earendil-works/pi-durable";
import { KuloUserEntry } from "./chat-submissions.js";
import { reserveExternalRetry } from "./conversation-links.js";
import { compact } from "./core/validation.js";
import { KuloHttpError } from "./core/errors.js";
import { replayBlocked } from "./main-brain-recovery.js";
import type { MainBrainEnqueueInput } from "./main-brain-acp-helpers.js";
import { extractMainBrainEntryPlainText, type MainBrainUploadReader } from "./main-brain-delta-sync.js";
import { entryProjectScope, relayIsCurrent, unverifiedLegacyRelay } from "./main-brain-relay.js";
import { CoordinatorEventEntry, WorkerRelayEntry } from "./state.js";
import { voiceReplyInstructions, voiceRouteForEntry } from "./voice-delivery.js";
import { isParallelWorkspaceEntry } from "./workspace-memory-replay.js";

// Reserve the next attempt before returning it to the volatile queue. Relay
// and voice delegation use their own receipts, never a nearby user's input.
export async function externalRetry(
  h: D.Harness, conv: D.Conversation, topicId: string, ctx: Context,
  options: { uploads?: MainBrainUploadReader; redact: (s: string) => string; onAdmit?: (tx: D.Tx) => Promise<void>; failure?: string },
): Promise<MainBrainEnqueueInput | undefined> {
  if (replayBlocked(options.failure)) {
    throw new KuloHttpError(409, "retry_effects_uncertain", "请先核对原任务和已送达的内容，避免重复执行。");
  }
  const conversationId = +conv.id;
  let sawAssistant = false;
  for (const entry of (await conv.entries({ order: "descending" }, 20, undefined, ctx)).items) {
    if (isParallelWorkspaceEntry(entry)) continue;
    if (D.AssistantEntry.is(entry)) { sawAssistant = true; continue; }
    const base = { topicId, conversationId, inputEntryId: +entry.id, requestId: "retry-" + randomUUID() };
    if (!sawAssistant && CoordinatorEventEntry.is(entry) && (entry.data?.sourceEntryKind === WorkerRelayEntry.kind || Boolean(entry.data?.eventKind))) {
      if (unverifiedLegacyRelay(entry) || !await relayIsCurrent(h, conversationId, entry.data.requestId)) return;
      const ext = extractMainBrainEntryPlainText(entry, options);
      if (ext?.text && options.onAdmit) await h.commit(options.onAdmit, ctx);
      if (ext?.text) return compact({
        ...base, voiceReply: voiceRouteForEntry(entry), promptText: ext.text, whenBusy: "followUp" as const,
        receivedAt: typeof entry.data.at === "number" ? entry.data.at : typeof entry.data.createdAt === "number" ? entry.data.createdAt : undefined,
        relayRequestId: entry.data.requestId ?? "internal",
      });
    }
    if (!KuloUserEntry.is(entry) && !D.UserEntry.is(entry) && entry.kind !== "kulo.voice.delegation") continue;
    const ext = extractMainBrainEntryPlainText(entry, options);
    if (!ext || (!ext.retryPromptText && !ext.attachmentIds?.length && !ext.text)) continue;
    const voiceReply = voiceRouteForEntry(entry);
    const handoffs = await reserveExternalRetry(h, entry, options.onAdmit);
    if (handoffs === false) return;
    return compact({
      ...base, voiceReply, handoffs, hasReply: KuloUserEntry.is(entry) && entry.data.replyTo ? true : undefined,
      promptText: [ext.retryPromptText ?? ext.text, voiceReply && voiceReplyInstructions(voiceReply.delivery)].filter(Boolean).join("\n"),
      expectedProjectScope: entryProjectScope(entry), attachmentIds: ext.attachmentIds?.length ? ext.attachmentIds : undefined,
      receivedAt: ext.createdAt, source: ext.source, sourceDeviceId: ext.source?.deviceId,
    });
  }
}
