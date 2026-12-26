import type { Api, Message, Model } from "@earendil-works/pi-ai";
import { calculateContextTokens, estimateMessageTokens as estimateNativeMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import { estimateBudgetMessageTokens as estimateMessageTokens, estimateBudgetTokens } from "./context-token-estimate.js";
import { DEFAULT_CONTEXT_WINDOW, tokenLimit, type ComputedContextThresholds } from "./config.js";
import { fingerprint, type NativeSearchMessage } from "./model-native-tools.js";

type Projection = ReturnType<typeof fingerprint>;

// Usage describes one exact prefix. A changed tool excerpt, removed attachment,
// switched route or new summary invalidates the measurement, even if the last
// assistant message still exists in the transcript.
function measuredPrefix(messages: readonly Message[], model: Model<Api>, previous?: Projection) {
  if (!previous) return;
  const end = messages.findLastIndex(m => m.role === "assistant");
  const reply = messages[end];
  if (reply?.role !== "assistant" || reply.provider !== model.provider || reply.model !== model.id
    || (reply as NativeSearchMessage).kuloAggregatedUsage || !["stop", "toolUse", "length"].includes(reply.stopReason)) return;
  const tokens = calculateContextTokens(reply.usage);
  if (!Number.isFinite(tokens) || tokens <= 0) return;
  const projected = fingerprint({ messages: messages.slice(0, end) });
  if (projected.systemHash !== previous.systemHash || projected.toolsHash !== previous.toolsHash
    || projected.messageDigests.length !== previous.messageDigests.length
    || projected.messageDigests.some((d, i) => d !== previous.messageDigests[i])) return;
  return { tokens, end };
}

/** Check the actual request after the dynamic sections, tool and media transforms.
 * Durable handles a local overflow like a provider overflow and retries only
 * after compaction. A declined blocking summary cannot send the same input. */
export function fitGenerationRequest(messages: readonly Message[], model: Model<Api>, budget: ComputedContextThresholds,
  ratio: number, requested?: number, previous?: Projection) {
  const anchor = measuredPrefix(messages, model, previous);
  const estimate = estimateBudgetTokens(messages, (anchor?.end ?? -1) + 1);
  const input = (anchor?.tokens ?? 0) + Math.ceil(estimate * ratio);
  // On a small model the fixed prompt alone can consume the reserve. If
  // there isn't enough history for a cut, fit a shorter reply instead.
  // Durable uses its own unweighted counter to decide whether a cut exists.
  const canShrink = budget.window <= DEFAULT_CONTEXT_WINDOW && input > budget.blocking &&
    messages.reduce((n, m) => m.role === "system" ? n : n + estimateNativeMessageTokens(m), 0) < budget.keepRecentTokens;
  const limit = budget.enabled && !canShrink ? budget.blocking : budget.window - 1;
  if (input > limit || input >= budget.window) {
    throw new Error(`context_length_exceeded 当前上下文预计 ${input} token，超过可用输入预算 ${limit}。已保留原对话，请重试整理、缩短本次输入或改用更大窗口。`);
  }
  // The reserve includes thinking and output. Fit the output within the
  // remaining window once, leaving SDK-specific safety margins to the SDK.
  const max = tokenLimit(model.maxTokens) ?? Infinity;
  const available = budget.window - input;
  const room = available - Math.min(4_096, Math.floor(budget.reserveTokens / 2), Math.floor(available / 2));
  const output = Math.min(tokenLimit(requested) ?? max, max, room);
  return { input, maxTokens: requested === undefined && output === max ? undefined : output };
}
