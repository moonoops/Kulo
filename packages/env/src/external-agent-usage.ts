import { addExternalAgentTokenUsage, isExternalAgentTokenUsage, type ExternalAgentTokenUsage } from "@kulo/protocol";
import { asObj, type RpcValue } from "./external-agent-rpc.js";

// A missing optional count is common. Malformed counts must invalidate the sample.
const count = (v: unknown): number => v == null ? 0 : typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : NaN;

/** Pi reports uncached input, separately from both cache counts. */
export function piTokenUsage(value: unknown): ExternalAgentTokenUsage | undefined {
  const u = asObj(value);
  const input = count(u.input), output = count(u.output), cacheRead = count(u.cacheRead), cacheWrite = count(u.cacheWrite);
  const total = count(u.totalTokens);
  const usage = { input, output, cacheRead, cacheWrite, totalTokens: total === 0 ? input + output + cacheRead + cacheWrite : total };
  return isExternalAgentTokenUsage(usage) ? usage : undefined;
}

// ACP and Codex already include cached input in inputTokens, reasoning in outputTokens.
function inclusiveTokenUsage(u: RpcValue, read: unknown, write: unknown): ExternalAgentTokenUsage | undefined {
  const cacheRead = count(read), cacheWrite = count(write);
  const input = u.inputTokens == null ? 0 : count(u.inputTokens) - cacheRead - cacheWrite;
  const usage = { input, output: count(u.outputTokens), cacheRead, cacheWrite, totalTokens: count(u.totalTokens) };
  return isExternalAgentTokenUsage(usage) ? usage : undefined;
}

/** Only token_usage is per call. usage_update carries context occupancy and optional session totals. */
export function acpTokenUsage(update: RpcValue, modelId?: string): ExternalAgentTokenUsage | undefined {
  if (update.sessionUpdate !== "token_usage" || (modelId && update.model != null && update.model !== modelId)) return;
  const u = asObj(update.usage);
  return inclusiveTokenUsage(u, u.cachedReadTokens, u.cachedWriteTokens);
}

/** A Codex turn may contain several model calls and repeated snapshots for one call. */
export class CodexTurnUsage {
  // Notifications can arrive before the turn/start reply. Resolve the actual turn at completion.
  readonly #turns = new Map<string, { watermark: number; usage?: ExternalAgentTokenUsage }>();

  observe(turnId: string, value: unknown): void {
    if (!turnId || turnId.length > 512) return;
    const prev = this.#turns.get(turnId);
    if (!prev && this.#turns.size >= 4) return;
    const snapshot = asObj(value), last = asObj(snapshot.last);
    // total spans the entire native thread (including earlier Kulo turns). Use it only for de-duplication.
    const watermark = count(asObj(snapshot.total).totalTokens);
    if (!Number.isSafeInteger(watermark) || (prev && watermark <= prev.watermark)) return;
    const usage = inclusiveTokenUsage(last, last.cachedInputTokens, last.cacheWriteInputTokens);
    if (!usage || (watermark && watermark < usage.totalTokens)) return;
    this.#turns.set(turnId, { watermark, usage: addExternalAgentTokenUsage(prev?.usage, usage) });
  }

  get(turnId: string): ExternalAgentTokenUsage | undefined {
    return this.#turns.get(turnId)?.usage;
  }
}
