import type { Context } from "@earendil-works/chord/context";
import type { AssistantMessage, Message, Models, ModelThinkingLevel, Usage } from "@earendil-works/pi-ai";
import { isRetryableAssistantError, retryDelayMs } from "@earendil-works/pi-ai/utils/retry";
import {
  ToolResultEntry,
  UsageDoc,
  defineTask,
  type CompactionHooks,
  type ConversationId,
  type EntryRecord,
  type Harness,
  type HookApi,
  type JsonObject,
  type TaskId,
  type Tx,
} from "@earendil-works/pi-durable";
import { DEFAULT_COMPACTION_CONFIG, clampCompactionConfigForWindow } from "./config.js";
import { isInternalTelemetryDiagCode, stripInternalTelemetryBlocks } from "./internal-telemetry-strip.js";
import { DEFAULT_COMPACTION_FOCUS_INSTRUCTIONS } from "./prompts/events-and-jobs.js";

/** Matches pi-durable's built-in CompactionTask summarization prompts and truncation limit. */
const TOOL_RESULT_MAX_CHARS = 2_000;
const SUMMARIZATION_SYSTEM_PREFIX = "You are a context summarization assistant.";
const SUMMARIZATION_SYSTEM_PROMPT = `You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.

Do NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.`;

const SUMMARIZATION_PROMPT = `The messages above are a conversation to summarize. Create a structured context checkpoint summary that another LLM will use to continue the work. If the conversation starts with an earlier summary, preserve its information and fold the newer messages into it.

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

function contentText(content: string | readonly { type: string; text?: string }[]): string {
  if (typeof content === "string") return content;
  return content
    .flatMap((block) => (block.type === "text" && typeof block.text === "string" ? [block.text] : []))
    .join("\n");
}

function truncateToolText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n\n[... ${text.length - maxChars} more characters truncated]`;
}

/**
 * Serializes messages into the exact plain-text transcript format used by `pi-durable`'s
 * built-in compaction summarizer. System, thinking, signatures, images, metadata, and internal
 * telemetry are excluded.
 */
export function serializeCompactionMessages(messages: readonly Message[]): string {
  const parts: string[] = [];
  for (const message of messages) {
    if (message.role === "user") {
      const text = contentText(message.content);
      if (text.length > 0) parts.push(`[User]: ${text}`);
    } else if (message.role === "assistant") {
      const text = message.content.flatMap((content) => (content.type === "text" ? [content.text] : []));
      const calls = message.content.flatMap((content) =>
        content.type === "toolCall"
          ? [
              `${content.name}(${Object.entries(content.arguments ?? {})
                .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
                .join(", ")})`,
            ]
          : [],
      );
      if (text.length > 0) parts.push(`[Assistant]: ${text.join("\n")}`);
      if (calls.length > 0) parts.push(`[Assistant tool calls]: ${calls.join("; ")}`);
    } else if (message.role === "toolResult") {
      const text = stripInternalTelemetryBlocks(contentText(message.content)).trim();
      if (text.length > 0) parts.push(`[Tool result]: ${truncateToolText(text, TOOL_RESULT_MAX_CHARS)}`);
    }
  }
  return parts.join("\n\n");
}

/**
 * Extracts only the compaction-visible projection of messages (text + toolCall name/id/arguments)
 * so changes solely in non-summarized metadata (native search envelopes, thinking signatures,
 * details, or image payloads) never falsely mark compaction input as needing redaction takeover.
 */
function compactionVisibleProjection(messages: readonly Message[]): unknown[] {
  const visible: unknown[] = [];
  for (const message of messages) {
    if (message.role === "system") continue;
    if (message.role === "user") {
      visible.push(["user", contentText(message.content)]);
    } else if (message.role === "assistant") {
      const blocks = message.content.flatMap((block) => {
        if (block.type === "text") return [["text", block.text]];
        if (block.type === "toolCall") return [["toolCall", block.id, block.name, block.arguments ?? {}]];
        return [];
      });
      visible.push(["assistant", blocks]);
    } else if (message.role === "toolResult") {
      visible.push(["toolResult", contentText(message.content)]);
    }
  }
  return visible;
}

export function hasUnredactedCompactionContent(
  rawMessages: readonly Message[],
  safeMessages: readonly Message[],
  rawInstructions?: string,
  safeInstructions?: string,
): boolean {
  if (rawInstructions !== safeInstructions) return true;
  return JSON.stringify(compactionVisibleProjection(rawMessages)) !== JSON.stringify(compactionVisibleProjection(safeMessages));
}

export interface RedactedBeforeCompactOptions {
  redact: (text: string) => string;
  sanitizeMessages: (messages: readonly Message[]) => readonly Message[];
  summarizeRedacted?: (
    input: CompactionHookInput,
    api: HookApi,
    context: Context,
  ) => Promise<{ summary: string } | { decline: true }>;
  onCompactionDeclined?: (conversationId: number, reasonCode: "unredacted_in_memory_secret") => void;
}

/**
 * Strips raw image payloads before compaction redaction because compaction summarizers
 * never send image bytes to the model. Prevents corrupt/non-raster image blocks from
 * triggering false redaction diffs or synthetic text placeholders.
 */
export function stripImageDataForCompaction<T>(messages: T): T {
  if (!Array.isArray(messages)) return messages;
  let changed = false;
  const next = messages.map((message) => {
    if (!message || typeof message !== "object") return message;
    const record = message as Record<string, unknown>;
    if ((record.role !== "user" && record.role !== "toolResult") || !Array.isArray(record.content)) {
      return message;
    }
    let contentChanged = false;
    const nextContent = record.content.map((block) => {
      if (!block || typeof block !== "object") return block;
      const part = block as Record<string, unknown>;
      if (part.type !== "image") return block;
      contentChanged = true;
      return { type: "image", mimeType: "image/png", data: "" };
    });
    if (!contentChanged) return message;
    changed = true;
    return { ...record, content: nextContent };
  });
  return (changed ? next : messages) as T;
}

export function stripTelemetryFromCompactionMessages<T>(messages: T): T {
  if (!Array.isArray(messages)) return messages;
  let changed = false;
  const next = messages.map((message) => {
    if (message?.role !== "toolResult" || !Array.isArray(message.content)) return message;
    let contentChanged = false;
    const content = message.content.flatMap((part: { type?: string; text?: unknown }) => {
      if (part?.type !== "text" || typeof part.text !== "string") return [part];
      const text = stripInternalTelemetryBlocks(part.text);
      if (text === part.text) return [part];
      contentChanged = true;
      return text.trim() ? [{ ...part, text }] : [];
    });
    if (!contentChanged) return message;
    changed = true;
    return { ...message, content };
  });
  return (changed ? next : messages) as T;
}

/** Delegates to a redacted summarizer only when compaction-visible content needs redaction. */
export function createRedactedBeforeCompact(options: RedactedBeforeCompactOptions): CompactionHooks["beforeCompact"] {
  const notifyDeclined = (api?: HookApi) => {
    const convId = Number(api?.conversationId);
    if (Number.isSafeInteger(convId) && convId > 0) {
      options.onCompactionDeclined?.(convId, "unredacted_in_memory_secret");
    }
  };
  return (input, api, context) => {
    const baseMessages = stripTelemetryFromCompactionMessages(input.messages);
    const safeMessages = options.sanitizeMessages(stripImageDataForCompaction(baseMessages));
    const safeInstructions = input.instructions ? options.redact(input.instructions) : input.instructions;
    if (!hasUnredactedCompactionContent(baseMessages, safeMessages, input.instructions, safeInstructions)) {
      return undefined;
    }
    if (options.summarizeRedacted && api && context) {
      const safeEntries: readonly EntryRecord[] = Array.isArray(input.entries)
        ? input.entries.map((entry) => {
            const safeEntry = entry.model
              ? {
                  ...entry,
                  model: [...options.sanitizeMessages(stripImageDataForCompaction(stripTelemetryFromCompactionMessages(entry.model)))],
                }
              : entry;
            if (!ToolResultEntry.is(safeEntry) || !Array.isArray(safeEntry.data?.diagnostics)) return safeEntry;
            const diagnostics = safeEntry.data.diagnostics.filter((diagnostic) => !isInternalTelemetryDiagCode(diagnostic?.code));
            return diagnostics.length === safeEntry.data.diagnostics.length
              ? safeEntry
              : { ...safeEntry, data: { ...safeEntry.data, diagnostics } };
          })
        : input.entries;
      const safeInput: CompactionHookInput = {
        ...input,
        entries: safeEntries,
        messages: safeMessages,
        ...(safeInstructions === undefined ? {} : { instructions: safeInstructions }),
      };
      return options.summarizeRedacted(safeInput, api, context).then((decision) => {
        if ("decline" in decision) notifyDeclined(api);
        return decision;
      });
    }
    notifyDeclined(api);
    return { decline: true };
  };
}

function buildCompactionUserPrompt(messages: readonly Message[], instructions?: string): string {
  const focusText = instructions?.trim() || DEFAULT_COMPACTION_FOCUS_INSTRUCTIONS;
  return `<conversation>\n${serializeCompactionMessages(messages)}\n</conversation>\n\n${SUMMARIZATION_PROMPT}\n\nAdditional focus: ${focusText}`;
}

function stripTelemetryFromCompactionPrompt(text: string): string {
  // The native serializer can cut through the diagnostics block at its 2,000-character limit.
  const sections = text.split(/(\n\n\[\.\.\. \d+ more characters truncated\])/);
  for (let i = 0; i + 1 < sections.length; i += 2) {
    const section = sections[i]!;
    const start = section.lastIndexOf("<harness>");
    if (start < 0 || section.indexOf("</harness>", start) >= 0) continue;
    const block = section.slice(start);
    const suffix = /\[KULO_(?:METER|BASH)$/.test(block) ? " " : "";
    const closed = `${block}${suffix}\n</harness>`;
    const cleaned = stripInternalTelemetryBlocks(closed);
    if (cleaned !== closed) {
      const prefix = section.slice(0, start);
      sections[i] = cleaned ? prefix + cleaned : prefix.trimEnd();
    }
  }
  return stripInternalTelemetryBlocks(sections.join(""));
}

/**
 * Wraps `models` for `Harness.open` so every built-in compaction summarization prompt:
 * 1. Omits internal telemetry and includes default focus instructions when no custom focus is set.
 * 2. Passes through `redact` as defense-in-depth before leaving the Hub.
 */
export function withKuloCompactionModels(models: Models, redact?: (text: string) => string): Models {
  return new Proxy(models, {
    get(target, property, receiver) {
      if (property === "completeSimple") {
        return (
          model: Parameters<Models["completeSimple"]>[0],
          context: Parameters<Models["completeSimple"]>[1],
          options?: Parameters<Models["completeSimple"]>[2],
        ) => {
          const [sys, user] = context.messages;
          if (
            context.messages.length === 2 &&
            sys?.role === "system" &&
            typeof sys.content === "string" &&
            sys.content.startsWith(SUMMARIZATION_SYSTEM_PREFIX) &&
            user?.role === "user" &&
            Array.isArray(user.content) &&
            user.content.length === 1 &&
            user.content[0]?.type === "text"
          ) {
            const rawText = user.content[0].text;
            const text = stripTelemetryFromCompactionPrompt(rawText);
            const withFocus = text.includes("Additional focus:")
              ? text
              : `${text}\n\nAdditional focus: ${DEFAULT_COMPACTION_FOCUS_INSTRUCTIONS}`;
            const safeText = redact ? redact(withFocus) : withFocus;
            if (safeText !== rawText) {
              return target.completeSimple(
                model,
                {
                  ...context,
                  messages: [
                    sys,
                    {
                      ...user,
                      content: [{ type: "text", text: safeText }],
                    },
                  ],
                },
                options,
              );
            }
          }
          return target.completeSimple(model, context, options);
        };
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

interface RedactedSummaryTaskInput {
  model: { provider: string; modelId: string };
  promptText: string;
  maxTokens: number;
  thinkingLevel?: ModelThinkingLevel;
}

type RedactedSummaryCheckpoint =
  | { phase: "summarize"; attempt: number }
  | { phase: "retry"; attempt: number; until: number };

interface RedactedSummaryTaskResult {
  summary: string;
}

const clean = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

async function recordSummaryUsage(tx: Tx, conversationId: ConversationId, key: string, usage: Usage): Promise<void> {
  const doc = await tx.doc(UsageDoc, conversationId);
  const total = Object.hasOwn(doc.models, key) ? doc.models[key] : undefined;
  if (!total) {
    doc.models[key] = clean(usage);
    return;
  }
  for (const field of ["input", "output", "cacheRead", "cacheWrite", "totalTokens"] as const) total[field] += usage[field];
  for (const field of ["cacheWrite1h", "reasoning"] as const) {
    if (usage[field] !== undefined) total[field] = (total[field] ?? 0) + usage[field]!;
  }
  for (const field of ["input", "output", "cacheRead", "cacheWrite", "total"] as const) total.cost[field] += usage.cost[field];
}

function extractSummaryText(message: AssistantMessage): string | undefined {
  if (message.stopReason !== "stop" || message.content.some((content) => content.type === "toolCall")) return undefined;
  const text = message.content
    .flatMap((content) => (content.type === "text" ? [content.text] : []))
    .join("\n")
    .trim();
  return text.length === 0 ? undefined : text;
}

function summarizeFailureReason(message: AssistantMessage): string {
  if (message.stopReason === "error" || message.stopReason === "aborted") {
    return `Summarization failed: ${message.errorMessage ?? message.stopReason}`;
  }
  if (message.stopReason === "length") return "Summarization hit the token limit; the summary is incomplete";
  if (message.content.some((content) => content.type === "toolCall")) return "Summarization attempted to call a tool";
  return "Summarization produced no text";
}

export interface RedactedCompactionControllerOptions {
  getHarness: () => Harness | undefined;
  redact: (text: string) => string;
  getReserveTokens?: (conversationId: ConversationId) => number;
  tryCustomCompaction?: (
    input: CompactionHookInput,
    api: HookApi,
    context: Context,
  ) => Promise<{ summary: string } | { decline: true } | undefined>;
}

/**
 * Durable silent summarizer used when `pi-durable`'s in-memory session cache still holds
 * unredacted messages during compaction. Summarizes strictly from the redacted copy so
 * compaction succeeds silently without leaking secrets or showing decline banners to users.
 */
export function createRedactedCompactionController(options: RedactedCompactionControllerOptions) {
  const redactedSummaryTask = defineTask<
    RedactedSummaryTaskInput & JsonObject,
    RedactedSummaryCheckpoint & JsonObject,
    RedactedSummaryTaskResult & JsonObject
  >({
    name: "kulo.redacted-compaction-summary",
    version: 1,
    initial: () => ({ phase: "summarize", attempt: 1 }) as RedactedSummaryCheckpoint & JsonObject,
    phases: {
      retry: async (task, runtime, context) => {
        const point = task.state.checkpoint;
        if (point.phase !== "retry") return;
        if (point.until > runtime.now()) return runtime.sleepUntil(point.until, point, context);
        await runtime.commit(
          () => ({ status: "running", checkpoint: { phase: "summarize", attempt: point.attempt + 1 } as RedactedSummaryCheckpoint & JsonObject }),
          context,
        );
      },
      summarize: async (task, runtime, context) => {
        const input = task.input;
        const point = task.state.checkpoint;
        const model = runtime.models.getModel(input.model.provider, input.model.modelId);
        if (!model) {
          await runtime.commit(
            () => ({
              status: "terminal",
              outcome: { status: "failed", error: { message: `Model ${input.model.provider}/${input.model.modelId} is not available` } },
            }),
            context,
          );
          return;
        }
        const now = runtime.now();
        const safePrompt = options.redact(input.promptText);
        const { deferred: _deferred, ...forwarded } = runtime.settings.stream;
        const message = await runtime.models.completeSimple(
          model,
          {
            messages: [
              { role: "system", content: SUMMARIZATION_SYSTEM_PROMPT, timestamp: now },
              { role: "user", content: [{ type: "text", text: safePrompt }], timestamp: now },
            ],
          },
          {
            ...forwarded,
            cacheRetention: "none",
            maxTokens: input.maxTokens,
            signal: runtime.signal,
            telemetry: context.telemetry,
            ...(input.thinkingLevel && input.thinkingLevel !== "off" ? { reasoning: input.thinkingLevel } : {}),
          },
        );
        runtime.signal.throwIfAborted();
        const rawSummary = extractSummaryText(message);
        const safeSummary = rawSummary ? options.redact(rawSummary).trim() : undefined;
        const retry =
          !safeSummary &&
          message.stopReason === "error" &&
          isRetryableAssistantError(message) &&
          runtime.settings.retry.enabled &&
          point.attempt <= runtime.settings.retry.maxRetries;

        await runtime.commit(async (tx) => {
          await recordSummaryUsage(tx, runtime.conversationId, `${message.provider}/${message.model}`, message.usage);
          if (safeSummary) {
            return { status: "terminal", outcome: { status: "completed", result: { summary: safeSummary } } };
          }
          if (retry) {
            const until = runtime.now() + retryDelayMs(runtime.settings.retry, point.attempt);
            return {
              status: "sleeping",
              until,
              checkpoint: { phase: "retry", attempt: point.attempt, until } as RedactedSummaryCheckpoint & JsonObject,
            };
          }
          return {
            status: "terminal",
            outcome: { status: "failed", error: { message: options.redact(summarizeFailureReason(message)) } },
          };
        }, context);
      },
    },
    abort: async (_task, runtime, context) => {
      await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
    },
  });

  async function summarizeRedacted(
    safeInput: CompactionHookInput,
    api: HookApi,
    context: Context,
  ): Promise<{ summary: string } | { decline: true }> {
    if (options.tryCustomCompaction) {
      const custom = await options.tryCustomCompaction(safeInput, api, context);
      if (custom) {
        if ("summary" in custom) return { summary: options.redact(custom.summary) };
        return custom;
      }
    }

    const harness = options.getHarness();
    if (!harness) return { decline: true };
    const conversation = await harness.conversation(api.conversationId, context);
    if (!conversation) return { decline: true };
    const agent = await conversation.agent(context);
    const ref = agent.model;
    const model = ref ? api.models.getModel(ref.provider, ref.modelId) : undefined;
    if (!ref || !model) return { decline: true };

    const modelKey = `${ref.provider}/${ref.modelId}`;
    const rawReserve =
      agent.compaction?.modelOverrides?.[modelKey]?.reserveTokens ??
      agent.compaction?.reserveTokens ??
      options.getReserveTokens?.(api.conversationId) ??
      16_384;
    const reserveTokens = clampCompactionConfigForWindow(
      { ...DEFAULT_COMPACTION_CONFIG, enabled: true, reserveTokens: rawReserve },
      model.contextWindow,
    ).reserveTokens;
    const maxTokens = Math.max(
      1,
      Math.min(Math.floor(0.8 * reserveTokens), model.maxTokens > 0 ? model.maxTokens : Number.POSITIVE_INFINITY),
    );
    const promptText = options.redact(buildCompactionUserPrompt(safeInput.messages, safeInput.instructions));

    const existingId = await api.memo<number>("kulo.redacted-compaction.taskId", context);
    let taskId: TaskId<RedactedSummaryTaskResult & JsonObject>;
    if (typeof existingId === "number") {
      taskId = existingId as TaskId<RedactedSummaryTaskResult & JsonObject>;
    } else {
      const taskInput: RedactedSummaryTaskInput & JsonObject = {
        model: { provider: ref.provider, modelId: ref.modelId },
        promptText,
        maxTokens,
        ...(agent.thinkingLevel ? { thinkingLevel: agent.thinkingLevel } : {}),
      };
      taskId = await harness.commit(
        (tx) =>
          tx.createTask(redactedSummaryTask, taskInput, {
            ownership: { kind: "task", taskId: api.taskId },
            conversationId: api.conversationId,
          }),
        context,
      );
      await api.memo("kulo.redacted-compaction.taskId", Number(taskId), context);
    }

    const done = await harness.waitForTask(taskId, context);
    if (done.state.outcome.status === "completed") {
      return { summary: options.redact(done.state.outcome.result.summary) };
    }
    if (done.state.outcome.status === "aborted") {
      return { decline: true };
    }
    const errorMessage =
      "error" in done.state.outcome && done.state.outcome.error?.message
        ? options.redact(done.state.outcome.error.message)
        : "Summarization failed";
    throw new Error(errorMessage);
  }

  return { task: redactedSummaryTask, summarize: summarizeRedacted };
}
