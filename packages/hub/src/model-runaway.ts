import type { Context } from "@earendil-works/chord/context";
import type {
  Api, AssistantMessage, AssistantMessageEvent, Context as Request, Message, Model,
  Models, ModelsApiStreamOptions, ModelsSimpleStreamOptions, ProviderResponse, Usage,
} from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import {
  AssistantEntry, LiveDoc, ToolResultEntry, type ConversationId, type EntryId,
  type HookApi, type ToolExecutionResult, type ToolHookCall,
} from "@earendil-works/pi-durable";
import { RunawayTrajectory, RunawayWindow, type RunawayObservation } from "@kulo/env";

import { createModelDeadline, MODEL_TIMEOUTS } from "@kulo/protocol";
import { hasAmbientDeadline } from "./ambient-inference.js";
import { modelFetch } from "./http-transport.js";
import { contextFailure } from "./run-failure-stage.js";
import { providerFailureProbe } from "./runtime-provider-failure.js";

export { RunawayTrajectory, RunawayWindow, type RunawayObservation };

type StreamOptions = (ModelsSimpleStreamOptions | ModelsApiStreamOptions<Api>) & { disableNativeTools?: boolean };
type Method = "stream" | "streamSimple";
type StreamGuard = {
  // TurnContext indexes both the dispatch permit and background compaction
  // validator by signal identity. A child must inherit both checks each time.
  linkAttempt?: (parent: AbortSignal, child: AbortSignal) => void;
  nativeToolsEnabled?: (model: Model<Api>) => boolean;
  redact?: (message: string) => string;
};

const runawayMessage = "[runaway_tool_input] 工具参数持续重复，已取消本次生成。请缩短参数或分段重试。";
const blocked = {
  source: "runaway_guard",
  code: "runaway_action_blocked",
  ok: false,
  message: "同一动作已连续或累计失败 12 次且没有进展。请改换方案、请求协助或明确报告失败。",
} as const;

// Keep this outside provider error/retry categories. In particular, never copy
// a raw stop reason, provider body, tool arguments or provider diagnostics.
function failure(model: Model<Api>, reason: "aborted" | "error", message: string): AssistantMessage {
  return {
    role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id,
    stopReason: reason, timestamp: Date.now(), errorMessage: message,
    usage: {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

function finish(out: AssistantMessageEventStream, message: AssistantMessage) {
  if (message.stopReason === "error" || message.stopReason === "aborted") {
    const error = { ...message, content: message.content.filter(b => b.type !== "toolCall") };
    out.push({ type: "error", reason: message.stopReason, error });
  } else {
    out.push({ type: "done", reason: message.stopReason as "stop" | "length" | "toolUse" | "deferred", message });
  }
  out.end();
}

// An interrupted upstream can have reported usage already. Keep only
// counters and use the native wrapper's aggregate marker so calibration
// never mistakes two attempts for one enormous context.
function withInterruptedUsage(message: AssistantMessage, prior?: Usage): AssistantMessage {
  if (!prior || !(prior.input || prior.output || prior.cacheRead || prior.cacheWrite || prior.cost?.total)) return message;
  const usage = { ...message.usage, cost: { ...message.usage.cost } };
  for (const field of ["input", "output", "cacheRead", "cacheWrite", "totalTokens"] as const)
    usage[field] += prior[field] ?? 0;
  for (const field of ["reasoning", "imageOutput", "cacheWrite1h"] as const)
    if (prior[field] !== undefined) usage[field] = (usage[field] ?? 0) + prior[field];
  for (const field of ["input", "output", "cacheRead", "cacheWrite", "total"] as const)
    usage.cost[field] += prior.cost?.[field] ?? 0;
  if (!prior.cost?.totalFromProvider) delete usage.cost.totalFromProvider;
  return Object.assign({ ...message, usage }, { kuloAggregatedUsage: true });
}

type PartialEvent = Exclude<AssistantMessageEvent, { type: "done" | "error" }>;

// Provider partials are live mutable objects. Never pass them to Durable's
// PartialChanges, even on a text event interleaved with tool calls.
class Attempt {
  readonly #windows = new Map<number, RunawayWindow>();
  #started = false;
  #published = false;
  usage?: Usage;

  get published() { return this.#published; }
  constructor(private readonly out: AssistantMessageEventStream) {}

  #start(message: AssistantMessage) {
    if (this.#started) return;
    this.#started = true;
    this.out.push({ type: "start", partial: { ...message, content: [] } });
  }

  feed(event: PartialEvent): boolean {
    this.usage = event.partial.usage;
    if (event.type === "start") {
      // A native pause_turn continuation starts another upstream request.
      this.#windows.clear();
      return false;
    }
    const index = event.contentIndex;
    switch (event.type) {
      case "toolcall_start":
        this.#windows.set(index, new RunawayWindow());
        return false;
      case "toolcall_delta": {
        let window = this.#windows.get(index);
        if (!window) this.#windows.set(index, window = new RunawayWindow());
        return window.push(event.delta);
      }
      case "toolcall_end": {
        const window = this.#windows.get(index);
        this.#windows.delete(index);
        return window?.end() ?? false;
      }
    }

    this.#published = true;
    this.#start(event.partial);
    const content = event.partial.content;
    const contentIndex = content.slice(0, index).filter(b => b.type !== "toolCall").length;
    const visible = content.filter(b => b.type !== "toolCall").map(b => ({ ...b }));
    this.out.push({ ...event, contentIndex, partial: { ...event.partial, content: visible } });
    return false;
  }

  end() {
    for (const window of this.#windows.values()) if (window.end()) return true;
    return false;
  }

  commit(message: AssistantMessage) {
    if (message.stopReason !== "error" && message.stopReason !== "aborted") {
      this.#start(message);
      // Publish only committed tool calls. In particular, retaining the
      // provider's argument deltas until commit would duplicate arbitrary JSON.
      message.content.forEach((toolCall, contentIndex) => {
        if (toolCall.type !== "toolCall") return;
        this.out.push({ type: "toolcall_start", contentIndex, partial: message });
        this.out.push({ type: "toolcall_end", contentIndex, toolCall, partial: message });
      });
    }
    finish(this.out, message);
  }
}

function guardStream(
  models: Models, method: Method, model: Model<Api>, request: Request, options: StreamOptions | undefined, guard: StreamGuard,
) {
  const out = new AssistantMessageEventStream();
  const parent = options?.signal;
  // Count one upstream generation, including a guarded retry. Tool execution
  // and human approval waits happen outside this stream.
  const timer = parent && hasAmbientDeadline(parent) ? undefined : createModelDeadline(parent, "stream");
  const lifetime = timer?.signal ?? parent!;
  let prior: Usage | undefined;
  let partial: Attempt | undefined;
  let progress = false;
  // Classify the transport from actual events, never from provider error text.
  const classify = (message: AssistantMessage, timeout?: string, probe?: ReturnType<typeof providerFailureProbe>) => {
    if (message.stopReason !== "error") return message;
    const stage = contextFailure in message ? "context" : progress ? "model_stream"
      : request.messages.at(-1)?.role === "toolResult" ? "continuation" : "model_start";
    const signal = contextFailure in message
      ? message[contextFailure] === "authority_changed" ? "authority_changed" : undefined
      : probe?.signal(message);
    const result = { ...message, kuloFailure: { stage, ...(timeout && { timeout }), ...(signal && { signal }) } };
    Reflect.deleteProperty(result, contextFailure);
    return result;
  };
  // Some transports can finish a request after cancellation. Close the
  // consumer immediately and never let such a late event trigger recovery.
  const cancel = () => {
    const reason = timer?.reason;
    if (!reason) return finish(out, failure(model, "aborted", "生成已取消。"));
    const detail = {
      first_response_timeout: "等待模型首次响应超时。",
      idle_timeout: "模型长时间没有新输出。",
      total_timeout: "本次模型生成已超过时限。",
    }[reason];
    const error = failure(model, "error", `[${reason}] ${detail}请重试。`);
    finish(out, classify(withInterruptedUsage(withInterruptedUsage(error, partial?.usage), prior), reason));
  };
  if (lifetime.aborted) { cancel(); return out; }
  lifetime.addEventListener("abort", cancel, { once: true });
  void (async () => {
    for (let attempt = 0; attempt < 2; ++attempt) {
      lifetime.throwIfAborted();
      const child = new AbortController();
      const signal = AbortSignal.any([lifetime, child.signal]);
      if (parent) guard.linkAttempt?.(parent, signal);
      const state = partial = new Attempt(out);
      const nativeTools = guard.nativeToolsEnabled?.(model);
      const probe = providerFailureProbe(options?.fetch ?? modelFetch);
      const streamOptions = {
        timeoutMs: MODEL_TIMEOUTS.totalMs, websocketConnectTimeoutMs: MODEL_TIMEOUTS.connectMs, ...options, signal,
        ...(model.api !== "bedrock-converse-stream" ? { fetch: probe.fetch } : {}),
        onResponse: (response: ProviderResponse, chosen: Model<Api>) => {
          probe.response(response.status);
          return options?.onResponse?.(response, chosen);
        },
      };
      const stream = method === "streamSimple"
        ? models.streamSimple(model, request, streamOptions as ModelsSimpleStreamOptions)
        : models.stream(model, request, streamOptions as ModelsApiStreamOptions<Api>);
      let terminal: AssistantMessage | undefined;
      let runaway = false;
      for await (const event of stream) {
        lifetime.throwIfAborted();
        if (event.type === "done" || event.type === "error") {
          terminal = event.type === "done" ? event.message : event.error;
          break;
        }
        if ((event.type === "thinking_delta" || event.type === "text_delta" || event.type === "toolcall_delta") && event.delta.length) {
          progress = true;
          timer?.progress();
        }
        if (state.feed(event)) {
          runaway = true;
          child.abort();
          break;
        }
      }
      if (!runaway && !state.end()) {
        const message = terminal ?? await stream.result();
        lifetime.throwIfAborted();
        return state.commit(classify(withInterruptedUsage(message, prior), undefined, probe));
      }
      child.abort();
      lifetime.throwIfAborted();
      // Durable has not seen a tool call yet. Server-side tools and dedicated
      // summary calls, on the other hand, may already have spent a slot.
      if (attempt || state.published || options?.disableNativeTools || nativeTools) {
        const error = withInterruptedUsage(failure(model, "error", runawayMessage), state.usage);
        return finish(out, classify(withInterruptedUsage(error, prior)));
      }
      prior = state.usage && { ...state.usage, cost: { ...state.usage.cost } };
    }
  })().catch((error: unknown) => {
    if (lifetime.aborted) return;
    const message = prior ? runawayMessage
      : error instanceof Error && guard.redact ? guard.redact(error.message) : "模型流异常中断。";
    finish(out, classify(withInterruptedUsage(failure(model, "error", message), prior)));
  }).finally(() => {
    timer?.dispose();
    lifetime.removeEventListener("abort", cancel);
  });
  return out;
}

export function withRunawayGuardModels(models: Models, guard: StreamGuard = {}): Models {
  return new Proxy(models, {
    get(target, property) {
      if (property === "stream" || property === "streamSimple" || property === "complete" || property === "completeSimple") {
        const method = property === "stream" || property === "complete" ? "stream" : "streamSimple";
        return (model: Model<Api>, request: Request, options?: StreamOptions) => {
          const stream = guardStream(target, method, model, request, options, guard);
          return property === "complete" || property === "completeSimple" ? stream.result() : stream;
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

type Prepared = ReturnType<RunawayTrajectory["prepare"]>;
type ActiveRun = {
  first: EntryId;
  lastRound?: EntryId;
  trajectory: RunawayTrajectory;
  prepared: Map<string, Prepared>;
};

export function recordBatchSubcallTrajectory(trajectory: RunawayTrajectory, calls: readonly RunawayObservation[]) {
  return trajectory.recordBatchSubcallTrajectory(calls);
}

// Never write a user entry, steer, follow-up or persisted prompt section. Keep
// provenance on the new block if a caller passes a request to a text extractor.
export function appendRunawayGuidance(messages: readonly Message[], reminder: string): readonly Message[] {
  const tail = messages.at(-1);
  if (!tail || (tail.role !== "toolResult" && tail.role !== "user")) return messages;
  const blocks = typeof tail.content === "string" ? [{ type: "text" as const, text: tail.content }] : tail.content;
  const guidance = { type: "text" as const, text: "\n\n" + reminder, source: blocked.source };
  issuedHints.set(guidance, reminder);
  return [...messages.slice(0, -1), { ...tail, content: [...blocks, guidance] } as Message];
}

// When the next answer signs a prefix that contains an ephemeral reminder,
// omitting it on the next tool round breaks the signature. Reconstruct only
// that exact prefix, in place, from our own controls. Never retain a message,
// an argument or a result. The caller still checks the complete signed digest.
const issuedHints = new WeakMap<object, string>();
export class SignedRunawayHints {
  readonly #hints = new Map<string, { index: number; text: string }[]>();

  remember(digest: string, history: readonly Message[]) {
    const hints: { index: number; text: string }[] = [];
    for (const [index, m] of history.entries()) {
      if (m.role !== "toolResult" && m.role !== "user") continue;
      if (typeof m.content === "string") continue;
      for (const block of m.content) {
        const text = issuedHints.get(block);
        if (text) hints.push({ index, text });
      }
    }
    if (!hints.length) return;
    // An evicted signature follows TurnContext's normal invalidate path.
    if (this.#hints.size >= 128) this.#hints.delete(this.#hints.keys().next().value!);
    this.#hints.set(digest, hints);
  }

  restore(digest: string, projected: Message[]) {
    for (const { index, text } of this.#hints.get(digest) ?? []) {
      // Projected wire context has one leading system message.
      const message = projected[index + 1];
      if (message) projected[index + 1] = appendRunawayGuidance([message], text)[0]!;
    }
  }
}

// pi-durable hands each completed tool round to a new task. LiveRun.first
// identifies the run across those handovers. The ledger is deliberately
// process-local and stores only keyed digests, classifications and counters.
export class RunawayRuns {
  readonly #active = new Map<ConversationId, ActiveRun>();

  // afterRun is skipped on interruption and failure. Reclaim abandoned
  // ledgers gradually, without expiring a long-running or parked tool.
  #sweep?: IterableIterator<[ConversationId, ActiveRun]>;
  async #retireOne(api: HookApi, ctx: Context) {
    if (this.#active.size < 32) return;
    this.#sweep ??= this.#active.entries();
    const next = this.#sweep.next();
    if (next.done) { this.#sweep = undefined; return; }
    const [cid, expected] = next.value;
    const current = await api.snapshot(LiveDoc, cid, ctx);
    if (current?.run?.first !== expected.first && this.#active.get(cid) === expected) this.#active.delete(cid);
  }

  async #resolve(api: HookApi, ctx: Context, create: boolean) {
    const cid = api.conversationId;
    if (!create && !this.#active.has(cid)) return;
    const first = (await api.snapshot(LiveDoc, cid, ctx))?.run?.first;
    const prior = this.#active.get(cid);
    if (first && prior?.first === first) return prior;
    this.#active.delete(cid);
    if (!create || !first) return;
    const current: ActiveRun = { first, trajectory: new RunawayTrajectory(), prepared: new Map() };
    this.#active.set(cid, current);
    await this.#retireOne(api, ctx);
    return current;
  }

  isBatchSubcallBlocked(cid: ConversationId, parentId: string, name: string, args: unknown) {
    const run = this.#active.get(cid);
    return !run?.prepared.has(parentId) || run.trajectory.isBlocked(name, args);
  }

  /** Wave 6 passes observations from the host, once per script. Only accept a
   * currently admitted parent, so a late script cannot charge the next run. */
  recordBatchSubcallTrajectory(cid: ConversationId, parentId: string, calls: readonly RunawayObservation[]) {
    const run = this.#active.get(cid);
    if (!run?.prepared.has(parentId)) return [];
    return recordBatchSubcallTrajectory(run.trajectory, calls);
  }

  async beforeTool(call: ToolHookCall, api: HookApi, ctx: Context) {
    const run = await this.#resolve(api, ctx, true);
    if (!run) return;
    const prepared = run.trajectory.prepare(call.name, call.arguments);
    if (run.trajectory.isPreparedBlocked(prepared)) {
      return { block: JSON.stringify(blocked) };
    }
    // Actual validated arguments can differ from the original provider entry.
    if (!call.parent) run.prepared.set(call.id, prepared);
  }

  afterTool(reply: ToolExecutionResult): ToolExecutionResult | undefined {
    if (!reply.diagnostics?.some(d => d.code === "blocked" && d.message.endsWith(JSON.stringify(blocked)))) return;
    return {
      isError: true, output: [{ type: "text", text: JSON.stringify(blocked) }],
      details: { source: blocked.source, code: blocked.code },
    };
  }

  async afterTools(assistant: EntryId, results: readonly EntryId[], api: HookApi, ctx: Context) {
    const run = await this.#resolve(api, ctx, true);
    if (!run || (run.lastRound !== undefined && run.lastRound >= assistant)) return;
    // Observe only committed step results, once per assistant entry. A
    // tool's own controlled verification retry, parking wake or process
    // recovery cannot be counted as a separate action by this observer.
    const entry = await api.entry(AssistantEntry, assistant, ctx);
    const calls = new Map(entry?.model?.flatMap(m => m.role === "assistant"
      ? m.content.flatMap(c => c.type === "toolCall" ? [[c.id, c] as const] : [])
      : []));
    const rows = await Promise.all(results.map(id => api.entry(ToolResultEntry, id, ctx)));
    ctx.abortSignal?.throwIfAborted();
    for (const row of rows) {
      for (const message of row?.model ?? []) {
        if (message.role !== "toolResult") continue;
        const call = calls.get(message.toolCallId);
        if (!call) continue;
        const prepared = run.prepared.get(call.id) ?? run.trajectory.prepare(call.name, call.arguments);
        if (run.trajectory.isPreparedBlocked(prepared)) continue;
        const { content, details, isError } = message;
        run.trajectory.recordPrepared(prepared, { result: { content, details }, failed: isError });
      }
    }
    run.lastRound = assistant;
    run.prepared.clear();
  }

  async takeReminder(api: HookApi, ctx: Context) {
    return (await this.#resolve(api, ctx, false))?.trajectory.takeReminder();
  }

  finish(cid: ConversationId) { this.#active.delete(cid); }
  clear() {
    this.#active.clear();
    this.#sweep = undefined;
  }
}
