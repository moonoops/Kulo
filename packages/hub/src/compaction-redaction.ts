import type { Context } from "@earendil-works/chord/context";
import type { AssistantMessage, Message, Models, ModelThinkingLevel, Usage } from "@earendil-works/pi-ai";
import { createHash, randomUUID } from "node:crypto";
import {
  UsageDoc, defineTask, type CompactionHooks, type ConversationId, type EntryRecord,
  type Harness, type HookApi, type JsonObject, type TaskId, type Tx,
} from "@earendil-works/pi-durable";
import { DEFAULT_COMPACTION_CONFIG, clampCompactionConfigForWindow } from "./config.js";
import { cloneJson } from "./core/json-store.js";
import { compact, isRecord } from "./core/validation.js";
import { DEFAULT_COMPACTION_FOCUS_INSTRUCTIONS } from "./prompts/events-and-jobs.js";

/** Matches pi-durable's built-in CompactionTask summarization prompts and truncation limit. */
const TOOL_RESULT_MAX_CHARS = 2_000;
const SUMMARIZATION_SYSTEM_PREFIX = "You are a context summarization assistant.";
const SUMMARIZATION_SYSTEM_PROMPT = `You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.

Do NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.`;

export const SUMMARIZATION_PROMPT = `The messages above are a conversation to summarize. Create a structured context checkpoint summary that another LLM will use to continue the work. If the conversation starts with an earlier summary, preserve its information and fold the newer messages into it.

Use this EXACT format:

## Goal
[What is the user trying to accomplish? Can be multiple items if the session covers different tasks.]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned by user]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of what should happen next]

## Critical Context
- [Any data, examples, or references needed to continue]
- [Or "(none)" if not applicable]

Keep each section concise. Preserve exact file paths, function names, and error messages.`;

export type CompactionHookInput = Parameters<CompactionHooks["beforeCompact"]>[0];
export type CompactionDecision = { readonly kind: "summary"; readonly summary: string } | { readonly kind: "decline" };

export const containsSummary = (messages: readonly Message[]) => messages.some(m => m.role === "user" &&
  (typeof m.content === "string" ? m.content.includes("<summary>") :
    m.content.some(b => b.type === "text" && b.text.includes("<summary>"))));

const contentText = (content: string | readonly { type: string; text?: string }[]): string =>
  typeof content === "string" ? content : content.flatMap((b) => (b.type === "text" && typeof b.text === "string" ? [b.text] : [])).join("\n");
const truncateToolText = (text: string, maxChars: number): string =>
  text.length <= maxChars ? text : `${text.slice(0, maxChars)}\n\n[... ${text.length - maxChars} more characters truncated]`;

/** Serializes messages into the exact plain-text transcript format used by `pi-durable`'s built-in compaction summarizer. */
export function serializeCompactionMessages(messages: readonly Message[]): string {
  const parts: string[] = [];
  for (const msg of messages) {
    if (msg.role === "user") { const t = contentText(msg.content); if (t) parts.push(`[User]: ${t}`); }
    else if (msg.role === "assistant") {
      const text = msg.content.flatMap((c) => (c.type === "text" ? [c.text] : []));
      const calls = msg.content.flatMap((c) => c.type === "toolCall"
        ? [`${c.name}(${Object.entries(c.arguments ?? {}).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(", ")})`] : []);
      if (text.length) parts.push(`[Assistant]: ${text.join("\n")}`);
      if (calls.length) parts.push(`[Assistant tool calls]: ${calls.join("; ")}`);
    } else if (msg.role === "toolResult") {
      const t = contentText(msg.content);
      if (t) parts.push(`[Tool result]: ${truncateToolText(t, TOOL_RESULT_MAX_CHARS)}`);
    }
  }
  return parts.join("\n\n");
}

function compactionVisibleProjection(messages: readonly Message[]): unknown[] {
  return messages.flatMap((msg) => {
    if (msg.role === "user") return [["user", contentText(msg.content)]];
    if (msg.role === "assistant") {
      return [["assistant", msg.content.flatMap((b) => b.type === "text" ? [["text", b.text]] : b.type === "toolCall" ? [["toolCall", b.id, b.name, b.arguments ?? {}]] : [])]];
    }
    return msg.role === "toolResult" ? [["toolResult", contentText(msg.content)]] : [];
  });
}

export const hasUnredactedCompactionContent = (
  rawMessages: readonly Message[], safeMessages: readonly Message[], rawInstructions?: string, safeInstructions?: string,
): boolean => rawInstructions !== safeInstructions
  || JSON.stringify(compactionVisibleProjection(rawMessages)) !== JSON.stringify(compactionVisibleProjection(safeMessages));

export interface RedactedBeforeCompactOptions {
  redact: (text: string) => string;
  sanitizeMessages: (messages: readonly Message[]) => readonly Message[];
  summarizeRedacted?: (input: CompactionHookInput, api: HookApi, context: Context) => Promise<CompactionDecision>;
  onCompactionDeclined?: (conversationId: number, reasonCode: "unredacted_in_memory_secret") => void;
}

/** Strips raw image payloads before compaction redaction so corrupt/non-raster images never cause false diffs. */
export function stripImageDataForCompaction<T>(messages: T): T {
  if (!Array.isArray(messages)) return messages;
  let changed = false;
  const next = messages.map((msg) => {
    if (!isRecord(msg) || (msg.role !== "user" && msg.role !== "toolResult") || !Array.isArray(msg.content)) return msg;
    let contentChanged = false;
    const nextContent = msg.content.map((b) => {
      if (!isRecord(b) || b.type !== "image") return b;
      contentChanged = true;
      return { type: "image", mimeType: "image/png", data: "" };
    });
    if (!contentChanged) return msg;
    changed = true;
    return { ...msg, content: nextContent };
  });
  return (changed ? next : messages) as T;
}

/** Delegates to a redacted summarizer only when compaction-visible content needs redaction. */
export function createRedactedBeforeCompact(options: RedactedBeforeCompactOptions): CompactionHooks["beforeCompact"] {
  const notifyDeclined = (api?: HookApi) => {
    const convId = Number(api?.conversationId);
    if (Number.isSafeInteger(convId) && convId > 0) options.onCompactionDeclined?.(convId, "unredacted_in_memory_secret");
  };
  return (input, api, context) => {
    const safeMessages = options.sanitizeMessages(stripImageDataForCompaction(input.messages));
    const safeInstructions = input.instructions ? options.redact(input.instructions) : input.instructions;
    if (!hasUnredactedCompactionContent(input.messages, safeMessages, input.instructions, safeInstructions)) return undefined;
    if (options.summarizeRedacted && api && context) {
      const safeEntries: readonly EntryRecord[] = Array.isArray(input.entries)
        ? input.entries.map((e) => (e.model ? { ...e, model: [...options.sanitizeMessages(stripImageDataForCompaction(e.model))] } : e)) : input.entries;
      const safeInput: CompactionHookInput = { ...input, entries: safeEntries, messages: safeMessages, ...(safeInstructions === undefined ? {} : { instructions: safeInstructions }) };
      return options.summarizeRedacted(safeInput, api, context).then((d) => {
        if (d.kind === "decline") notifyDeclined(api);
        return d;
      });
    }
    notifyDeclined(api);
    return { kind: "decline" };
  };
}

export const buildCompactionUserPrompt = (messages: readonly Message[], instructions?: string): string =>
  `<conversation>\n${serializeCompactionMessages(messages)}\n</conversation>\n\n${SUMMARIZATION_PROMPT}\n\nAdditional focus: ${instructions?.trim() || DEFAULT_COMPACTION_FOCUS_INSTRUCTIONS}`;

/** Wraps `models` so every built-in compaction summarization prompt includes default focus and passes through `redact`. */
const authorizedRequests = new WeakSet<object>();
export function withKuloCompactionModels(models: Models, redact?: (text: string) => string, strict = false): Models {
  return new Proxy(models, {
    get(target, property, receiver) {
      if (property === "completeSimple") {
        return (model: Parameters<Models["completeSimple"]>[0], context: Parameters<Models["completeSimple"]>[1], options?: Parameters<Models["completeSimple"]>[2]) => {
          const [sys, user] = context.messages;
          if (context.messages.length === 2 && sys?.role === "system" && typeof sys.content === "string"
            && sys.content.startsWith(SUMMARIZATION_SYSTEM_PREFIX) && user?.role === "user"
            && Array.isArray(user.content) && user.content.length === 1 && user.content[0]?.type === "text") {
            // Durable catches hook failures. Its default summarizer has no
            // authority or privacy proof, even when recovering an old task.
            if (strict && !authorizedRequests.has(context)) throw new Error("Unapproved compaction request");
            const rawText = user.content[0].text;
            const withFocus = rawText.includes("Additional focus:") ? rawText : `${rawText}\n\nAdditional focus: ${DEFAULT_COMPACTION_FOCUS_INSTRUCTIONS}`;
            const safeText = redact ? redact(withFocus) : withFocus;
            if (safeText !== rawText)
              return target.completeSimple(model, { ...context, messages: [sys, { ...user, content: [{ type: "text", text: safeText }] }] }, options);
          }
          return target.completeSimple(model, context, options);
        };
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export interface RedactedSummaryTaskInput { binding: string; epoch: string; model: { provider: string; modelId: string }; promptText: string; maxTokens: number; thinkingLevel?: ModelThinkingLevel }
type RedactedSummaryCheckpoint = { phase: "summarize"; attempt: number } | { phase: "retry"; attempt: number };
export interface RedactedSummaryTaskResult { summary: string; binding: string }

export async function recordSummaryUsage(tx: Tx, conversationId: ConversationId, key: string, usage: Usage): Promise<void> {
  const doc = await tx.doc(UsageDoc, conversationId), total = Object.hasOwn(doc.models, key) ? doc.models[key] : undefined;
  if (!total) { doc.models[key] = cloneJson(usage); return; }
  for (const f of ["input", "output", "cacheRead", "cacheWrite", "totalTokens"] as const) total[f] += usage[f];
  for (const f of ["cacheWrite1h", "reasoning"] as const) if (usage[f] !== undefined) total[f] = (total[f] ?? 0) + usage[f]!;
  for (const f of ["input", "output", "cacheRead", "cacheWrite", "total"] as const) total.cost[f] += usage.cost[f];
}

export const extractSummaryText = (msg: AssistantMessage): string | undefined =>
  msg.stopReason !== "stop" || msg.content.some((c) => c.type === "toolCall")
    ? undefined : msg.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("\n").trim() || undefined;
const summarizeFailureReason = (msg: AssistantMessage): string =>
  msg.stopReason === "error" || msg.stopReason === "aborted" ? `Summarization failed: ${msg.errorMessage ?? msg.stopReason}`
    : msg.stopReason === "length" ? "Summarization hit the token limit; the summary is incomplete"
    : msg.stopReason === "toolUse" || msg.content.some((c) => c.type === "toolCall") ? "Summarization attempted to call a tool" : "Summarization produced no text";

export interface RedactedCompactionControllerOptions {
  getHarness: () => Harness | undefined; redact: (text: string) => string;
  getReserveTokens?: (conversationId: ConversationId) => number;
  authority: (cid: ConversationId, context: Context) => Promise<string>;
}

/** Durable silent summarizer used when `pi-durable`'s in-memory session cache still holds unredacted messages. */
export function createRedactedCompactionController(options: RedactedCompactionControllerOptions) {
  const binding = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const redactedSummaryTask = defineTask<
    RedactedSummaryTaskInput & JsonObject, RedactedSummaryCheckpoint & JsonObject, RedactedSummaryTaskResult & JsonObject
  >({
    name: "kulo.redacted-compaction-summary", version: 1,
    initial: () => ({ phase: "summarize", attempt: 1 }) as RedactedSummaryCheckpoint & JsonObject,
    phases: {
      // Never resume a pre-Wave-3 retry without an authority binding.
      retry: async (_task, runtime, context) => {
        await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
      },
      summarize: async (task, runtime, context) => {
        const { input } = task, model = runtime.models.getModel(input.model.provider, input.model.modelId);
        const valid = async () => !!input.epoch && input.epoch === await options.authority(runtime.conversationId, context);
        // Sending is not atomic with recording the answer. A recovered task
        // may return an already completed result, never re-send a spent slot.
        const dispatch = randomUUID();
        if (!model || !await valid() || task.state.checkpoint.attempt !== 1 ||
            await runtime.memo("kulo.summary.sent", dispatch, context) !== dispatch) {
          await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
          return;
        }
        const now = runtime.now(), safePrompt = options.redact(input.promptText);
        const request = { messages: [
          { role: "system", content: SUMMARIZATION_SYSTEM_PROMPT, timestamp: now },
          { role: "user", content: [{ type: "text", text: safePrompt }], timestamp: now },
        ] as Message[] };
        authorizedRequests.add(request);
        const check = async () => {
          runtime.signal.throwIfAborted();
          if (!await valid()) throw new Error("Compaction authority changed");
        };
        const stream = compact({
          disableNativeTools: true, cacheRetention: "none" as const, maxTokens: input.maxTokens, maxRetries: 0,
          signal: runtime.signal, telemetry: context.telemetry, onPayload: check,
          reasoning: input.thinkingLevel && input.thinkingLevel !== "off" ? input.thinkingLevel : undefined,
        });
        const message = await runtime.models.completeSimple(model, request, stream);
        if (!await valid()) {
          await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
          return;
        }
        runtime.signal.throwIfAborted();
        const rawSummary = extractSummaryText(message), safeSummary = rawSummary ? options.redact(rawSummary).trim() : undefined;
        await runtime.commit(async (tx) => {
          await recordSummaryUsage(tx, runtime.conversationId, `${message.provider}/${message.model}`, message.usage);
          if (safeSummary) return { status: "terminal", outcome: { status: "completed", result: { summary: safeSummary, binding: input.binding } } };
          return { status: "terminal", outcome: { status: "failed", error: { message: options.redact(summarizeFailureReason(message)) } } };
        }, context);
      },
    },
    abort: async (_task, runtime, context) => { await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context); },
  });

  async function summarizeRedacted(safeInput: CompactionHookInput, api: HookApi, context: Context, epoch: string, slot: number): Promise<CompactionDecision> {
    const harness = options.getHarness();
    const conversation = harness ? await harness.conversation(api.conversationId, context) : undefined;
    const agent = conversation ? await conversation.agent(context) : undefined, ref = agent?.model;
    const model = ref ? api.models.getModel(ref.provider, ref.modelId) : undefined;
    if (!harness || !agent || !ref || !model) return { kind: "decline" };

    const rawReserve = agent.compaction?.modelOverrides?.[`${ref.provider}/${ref.modelId}`]?.reserveTokens
      ?? agent.compaction?.reserveTokens ?? options.getReserveTokens?.(api.conversationId) ?? 16_384;
    const reserveTokens = clampCompactionConfigForWindow({ ...DEFAULT_COMPACTION_CONFIG, enabled: true, reserveTokens: rawReserve }, model.contextWindow).reserveTokens;
    const maxTokens = Math.max(1, Math.min(Math.floor(0.8 * reserveTokens), model.maxTokens > 0 ? model.maxTokens : Number.POSITIVE_INFINITY));
    const promptText = options.redact(buildCompactionUserPrompt(safeInput.messages, safeInput.instructions));

    const proof = binding([epoch, ref, agent.thinkingLevel, safeInput.firstKept, safeInput.messages, promptText]);
    const memo = "kulo.redacted-compaction.taskId." + slot;
    const existingId = await api.memo<number>(memo, context);
    let taskId: TaskId<RedactedSummaryTaskResult & JsonObject>;
    if (typeof existingId === "number") taskId = existingId as TaskId<RedactedSummaryTaskResult & JsonObject>;
    else {
      const nonce = randomUUID();
      if (await api.memo("kulo.compaction.slot." + slot, nonce, context) !== nonce) return { kind: "decline" };
      const taskInput = compact({ epoch, binding: proof, model: { provider: ref.provider, modelId: ref.modelId }, promptText, maxTokens, thinkingLevel: agent.thinkingLevel }) as RedactedSummaryTaskInput & JsonObject;
      taskId = await harness.commit((tx) => tx.createTask(redactedSummaryTask, taskInput, { ownership: { kind: "task", taskId: api.taskId }, conversationId: api.conversationId }), context);
      await api.memo(memo, Number(taskId), context);
    }
    const done = await harness.waitForTask(taskId, context);
    if (done.state.outcome.status === "completed" && done.state.outcome.result.binding === proof
      && epoch === await options.authority(api.conversationId, context)) return { kind: "summary", summary: options.redact(done.state.outcome.result.summary) };
    if (done.state.outcome.status === "completed") return { kind: "decline" };
    if (done.state.outcome.status === "aborted") return { kind: "decline" };
    throw new Error("error" in done.state.outcome && done.state.outcome.error?.message ? options.redact(done.state.outcome.error.message) : "Summarization failed");
  }

  return { task: redactedSummaryTask, summarize: summarizeRedacted };
}
