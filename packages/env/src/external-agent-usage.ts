import { addExternalAgentTokenUsage, isExternalAgentTokenUsage, type ExternalAgentTokenUsage } from "@kulo/protocol";
import { asObj, asStr, RunawayTrajectory, RunawayWindow, type RpcValue } from "./external-agent-rpc.js";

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

/** Per driver turn. Native tools are observed separately from the authoritative
 * loopback execution gate. Neither permission snapshots nor titles are deltas. */
export class ExternalRunawayObserver {
  readonly #trajectory = new RunawayTrajectory();
  readonly #pending = new Map<string, ReturnType<RunawayTrajectory["prepare"]>>();
  readonly #finished = new Set<string>();
  readonly #windows = new Map<number, RunawayWindow>();

  constructor(private readonly warn: (message: string) => void) {}

  resetStream() { this.#windows.clear(); }

  piStream(event: RpcValue): boolean {
    const { type, contentIndex: index } = event;
    if (type === "start" || type === "done" || type === "error") this.resetStream();
    if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0) return false;
    if (type === "toolcall_start") this.#windows.delete(index);
    const current = this.#windows.get(index);
    if (type === "toolcall_end") {
      this.#windows.delete(index);
      return current?.end() ?? false;
    }
    if (type !== "toolcall_delta" || typeof event.delta !== "string") return false;
    if (!current && this.#windows.size >= 128) return false;
    const window = current ?? new RunawayWindow();
    this.#windows.set(index, window);
    return window.push(event.delta);
  }

  #prepare(id: string, name: string, args: unknown) {
    if (!id || id.length > 512 || this.#finished.has(id)) return;
    // Our own MCP controller already samples these before sending its reply.
    if (/^(?:Run )?mcp_+kulo[-_](?:brain|task)_+kulo_/i.test(name)) return;
    if (name && args != null && (this.#pending.size < 128 || this.#pending.has(id))) {
      this.#pending.set(id, this.#trajectory.prepare(name, args));
    }
    return this.#pending.get(id);
  }

  dismiss(id: string) {
    if (!id || id.length > 512) return;
    this.#pending.delete(id);
    if (this.#finished.size >= 512) this.#finished.delete(this.#finished.values().next().value!);
    this.#finished.add(id);
  }

  #finish(id: string, result: unknown, failed: boolean) {
    const action = this.#pending.get(id);
    this.dismiss(id);
    if (!action) return;
    this.#trajectory.recordPrepared(action, { result, failed });
    // Neither ACP nor Pi RPC has an ephemeral beforeRequest hook. Never send
    // a steer/prompt as a fabricated user request or replay a submitted turn.
    const reminder = this.#trajectory.takeReminder();
    if (reminder) this.warn(reminder);
  }

  piExecution(msg: RpcValue) {
    if (msg.parentToolCallId) return;
    const id = asStr(msg.toolCallId);
    if (msg.type === "tool_execution_start") this.#prepare(id, asStr(msg.toolName), msg.args);
    else if (msg.type === "tool_execution_end") this.#finish(id, msg.result, msg.isError === true);
  }

  acpBlocked(call: RpcValue, title?: string): boolean {
    const action = this.#prepare(asStr(call.toolCallId), asStr(call.name) || asStr(call.title) || title || "", call.rawInput ?? call.raw_input);
    return !!action && this.#trajectory.isPreparedBlocked(action);
  }

  acpUpdate(update: RpcValue, title?: string) {
    const id = asStr(update.toolCallId);
    this.#prepare(id, asStr(update.name) || title || "", update.rawInput ?? update.raw_input);
    if (update.status === "completed" || update.status === "failed") {
      this.#finish(id, update.rawOutput ?? update.raw_output ?? update.content, update.status === "failed");
    } else if (update.status === "cancelled") this.dismiss(id);
  }
}
