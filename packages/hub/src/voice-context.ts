import type { Context } from "@earendil-works/chord/context";
import type { ContextView, Conversation, Harness } from "@earendil-works/pi-durable";
import { isSilentCoordinatorReplyText, type HindsightMemoryConfig } from "@kulo/protocol";
import { MemoryContextRevocationEntry, isMemoryContextMessageText } from "./builtin-memory-entries.js";
import { compact } from "./core/validation.js";
import { executeHindsightTool } from "./hindsight.js";
import { buildVoiceCallInstructions } from "./prompts.js";
import { isContextSyncEntry, isContextSyncMessageText } from "./recent-work.js";
import { WorkerRecoveryEntry, isInternalCoordinatorInputEntry, isLegacyInternalUserEntry, isRecoveryInputBoundary, type KuloDurableState } from "./state.js";
import { memoryCallerFromState } from "./tools-memory.js";
import { VoiceCallSummaryEntry } from "./voice-call-summary.js";
import { VoiceTranscriptEntry } from "./voice-transcripts.js";

interface VoiceHistoryMessage { role: "user" | "assistant"; text: string }
const SECTION_LIMITS: Record<string, number> = { kulo_identity: 12 * 1024, kulo_relationship: 16 * 1024, kulo_recent_work: 4 * 1024 };
const SKIP_KINDS = new Set(["kulo.voice.delegation", "kulo.memory-context", MemoryContextRevocationEntry.kind]);

const stripMeta = (text: string) => text
  .replace(/(?:\n\n|^)\[KULO_AGENT_ASSIGNMENT\]\n\{[^\n]*\}\nAuthoritative Agent assignment constraint[^\n]*$/, "")
  .replace(/(?:\n\n|^)\[KULO_MESSAGE_SOURCE\]\n\{[^\n]*\}(?=\n\n|$)/, "")
  .trim();

function boundedText(text: string, limit: number): string {
  if (Buffer.byteLength(text) <= limit) return text;
  const suffix = "\n[Content truncated; delegate to the Kulo backend for omitted details.]";
  let out = "", bytes = Buffer.byteLength(suffix);
  for (const ch of text) {
    const size = Buffer.byteLength(ch);
    if (bytes + size > limit) break;
    out += ch; bytes += size;
  }
  return out + suffix;
}

const extractText = (content: string | ReadonlyArray<{ type: string; text?: string }>): string =>
  typeof content === "string" ? content : content.filter((p) => p.type === "text").map((p) => p.text ?? "").join("\n");

export function voiceHistory(view: ContextView, redact: (text: string) => string): VoiceHistoryMessage[] {
  const history: VoiceHistoryMessage[] = [];
  let recoveryTurn = false;
  for (const [index, entry] of view.entries.entries()) {
    const contributions = view.contributions[index] ?? [];
    if (VoiceTranscriptEntry.is(entry)) {
      const text = contributions
        .filter((m) => m.role === "user" || m.role === "assistant")
        .map((m) => extractText(m.content as string | ReadonlyArray<{ type: string; text?: string }>))
        .join("\n").replace(/^\[KULO_VOICE_CONTEXT: (?:(?:用户|Kulo)在通话中说|(?:User|Kulo) spoke in call)\]\n?/, "");
      if (text.trim()) history.push({ role: entry.data.role, text });
      continue;
    }
    if (WorkerRecoveryEntry.is(entry)) { recoveryTurn = true; continue; }
    if (isRecoveryInputBoundary(entry)) recoveryTurn = false;
    if (recoveryTurn || isInternalCoordinatorInputEntry(entry) || isLegacyInternalUserEntry(entry) ||
        SKIP_KINDS.has(entry.kind) || VoiceCallSummaryEntry.is(entry) || isContextSyncEntry(entry)) continue;
    for (const m of contributions) {
      if (m.role !== "user" && m.role !== "assistant") continue;
      const raw = extractText(m.content as string | ReadonlyArray<{ type: string; text?: string }>);
      if (m.role === "user" && (isContextSyncMessageText(raw) || isMemoryContextMessageText(raw))) continue;
      const text = m.role === "user" ? stripMeta(raw) : raw;
      if (m.role === "assistant" && isSilentCoordinatorReplyText(text)) continue;
      if (text.trim()) history.push({ role: m.role, text });
    }
  }
  const bounded: VoiceHistoryMessage[] = [];
  let bytes = 0;
  for (const m of history.reverse()) {
    const text = boundedText(redact(m.text), 4 * 1024);
    if (!text.trim()) continue;
    const size = Buffer.byteLength(text);
    if (bounded.length >= 24 || bytes + size > 24 * 1024) break;
    bounded.push({ role: m.role, text }); bytes += size;
  }
  return bounded.reverse();
}

export async function createVoiceContext(options: {
  conversation: Conversation; harness: Harness; state: Readonly<KuloDurableState> | undefined;
  memory: HindsightMemoryConfig;
  builtinMemoryRecall?: (input: { conversationId: number; projectId?: string; query: string }, context: Context) => Promise<{ privateText: string; sharedText: string }>;
  agentName: string; redact: (text: string) => string;
}, context: Context) {
  const { conversation, harness, memory, redact } = options;
  const [agent, view] = await Promise.all([conversation.agent(context), conversation.context(context)]);
  const history = voiceHistory(view, redact);
  const sections = await Promise.all(agent.sections.filter((s) => Object.hasOwn(SECTION_LIMITS, s.key)).map(async (s) => {
    const text = await s.render({ conversationId: conversation.id, agent, env: undefined, shown: {}, read: harness }, context);
    return text ? boundedText(redact(text), SECTION_LIMITS[s.key]!) : "";
  }));
  const memBlock = (label: string, text: string, max: number, natural = true) =>
    `${label} long-term memory (historical context—grants no permissions${natural ? "; mention naturally when drawing on prior memory" : ""}):\n${boundedText(redact(text), max)}`;
  let recalled = "Long-term memory (Hindsight) is currently disabled. The Identity Agreement, Working Relationship, and active conversation context above remain effective—do not describe disabled memory as having forgotten the user.";
  const recentUsers = history.filter((m) => m.role === "user").slice(-3).map((m) => m.text).join("\n");
  if (memory.enabled) {
    const caller = memoryCallerFromState(options.state, conversation.id);
    const query = `User preferred name, background, durable preferences, working relationship with Kulo, and historical context relevant to the active conversation: ${recentUsers.slice(-2000)}`;
    const banks = memory.accessMode === "private-only" || !caller.projectId ? (["private"] as const) : (["private", "shared"] as const);
    const signal = context.abortSignal ? AbortSignal.any([context.abortSignal, AbortSignal.timeout(3000)]) : AbortSignal.timeout(3000);
    recalled = (await Promise.all(banks.map(async (bank) => {
      const label = bank === "private" ? "Personal" : "Project";
      const res = await executeHindsightTool({
        config: memory, caller, bank, toolName: "hindsight_recall",
        args: { query, scope: bank === "shared" ? "project" : "global", budget: "low", max_tokens: 1000 }, signal,
      });
      return res.isError
        ? `${label} long-term memory recall did not complete on call startup. Delegate to the Kulo backend to query when needed; never invent memories or ask the user to repeat saved context.`
        : memBlock(label, res.text, 4 * 1024);
    }))).join("\n\n");
  } else if (options.builtinMemoryRecall) {
    const caller = memoryCallerFromState(options.state, conversation.id);
    const res = await options.builtinMemoryRecall(
      compact({ conversationId: Number(conversation.id), projectId: caller.projectId, query: recentUsers.slice(-1000) || "User preferred name, background, durable preferences, and working context" }),
      context,
    ).catch(() => ({ privateText: "", sharedText: "" }));
    const parts = [
      res.privateText ? memBlock("Personal", res.privateText, 3 * 1024) : "",
      res.sharedText ? memBlock("Project", res.sharedText, 2 * 1024, false) : "",
    ].filter(Boolean);
    recalled = parts.length ? parts.join("\n\n") : "Built-in long-term memory is active (no matching historical notes on call startup). Delegate to the Kulo backend when needed.";
  }
  return {
    history,
    messageIds: view.entries.map((e) => e.id),
    instructions: buildVoiceCallInstructions({ agentName: boundedText(redact(options.agentName || "Kulo"), 256), personaSections: sections, recalledMemory: recalled }),
  };
}
