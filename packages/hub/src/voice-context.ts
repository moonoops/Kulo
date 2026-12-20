import type { Context } from "@earendil-works/chord/context";
import type { ContextView, Conversation, Harness } from "@earendil-works/pi-durable";
import { isSilentCoordinatorReplyText, redactSecrets, redactSensitiveText, type HindsightMemoryConfig } from "@kulo/protocol";
import { visibleAssistantTickets } from "./assistant-ticket-access.js";
import { MemoryContextRevocationEntry, isMemoryContextMessageText, privateEntryIds, transcriptPrivacyTurns } from "./builtin-memory-entries.js";
import { asRecord, compact } from "./core/validation.js";
import { historyRevocations, type RevocationMask } from "./history-revocations.js";
import { executeHindsightTool } from "./hindsight.js";
import { buildVoiceCallInstructions } from "./prompts/surfaces.js";
import { isContextSyncEntry, isContextSyncMessageText } from "./task-boards.js";
import { WorkerRecoveryEntry, isInternalCoordinatorInputEntry, isLegacyInternalUserEntry, isRecoveryInputBoundary, type KuloDurableState } from "./state.js";
import { memoryCallerFromState } from "./tools-memory.js";
import { VoiceCallSummaryEntry } from "./voice-call-summary.js";
import { voiceFactContext, VoiceFactEntry } from "./voice-facts.js";
import { voiceSpeechEagerness } from "./voice-live-session.js";
import { VoiceTranscriptEntry } from "./voice-transcripts.js";

type HistMsg = { role: "user" | "assistant"; text: string };
const LIMITS: Record<string, number> = { kulo_identity: 12 * 1024, kulo_relationship: 16 * 1024, kulo_recent_work: 4 * 1024 };
const SKIP = new Set(["kulo.voice.delegation", "kulo.memory-context", MemoryContextRevocationEntry.kind]);
const stripMeta = (s: string) => s
  .replace(/(?:\n\n|^)\[KULO_AGENT_ASSIGNMENT\]\n\{[^\n]*\}\nAuthoritative Agent assignment constraint[^\n]*$/, "")
  .replace(/(?:\n\n|^)\[KULO_MESSAGE_SOURCE\]\n\{[^\n]*\}(?=\n\n|$)/, "").trim();

function bounded(text: string, limit: number): string {
  if (Buffer.byteLength(text) <= limit) return text;
  const suf = "\n[Content truncated; delegate to the Kulo backend for omitted details.]";
  let out = "", b = Buffer.byteLength(suf);
  for (const ch of text) { const n = Buffer.byteLength(ch); if (b + n > limit) break; out += ch; b += n; }
  return out + suf;
}
const textOf = (c: unknown) => typeof c === "string" ? c : Array.isArray(c) ? c.filter((p) => p?.type === "text").map((p) => String(p.text ?? "")).join("\n") : "";

export function voiceHistory(view: ContextView, redact: (text: string) => string, mask?: RevocationMask,
  scope?: { projectScope: string | null; conversationId: number; resumeCallId?: string; matched: HistMsg[] },
): HistMsg[] {
  const hist: HistMsg[] = []; let rec = false;
  if (mask?.paused) return [];
  const boundary = !scope ? -1 : view.entries.findLastIndex(e => {
    const binding = asRecord(e.data)?.projectScope;
    return binding !== undefined && binding !== scope.projectScope;
  });
  const turns = transcriptPrivacyTurns(view.entries);
  if (mask) for (const t of turns) {
    for (let i = t.from; !t.private && i < t.to; i++) {
      t.private = mask.blocked(view.entries[i]!, (view.contributions[i] ?? []).map(m => textOf(m.content)).join(" "));
    }
  }
  const privateIds = privateEntryIds(view.entries, turns);
  for (const [i, e] of view.entries.entries()) {
    const contrib = view.contributions[i] ?? [];
    if (i <= boundary || privateIds.has(+e.id) || VoiceFactEntry.is(e)
      || (scope && e.conversationId != null && +e.conversationId !== scope.conversationId)) continue;
    if (VoiceTranscriptEntry.is(e)) {
      if (e.data.incomplete || (scope?.projectScope && e.data.projectScope !== scope.projectScope)) continue;
      const t = contrib.filter((m) => m.role === "user" || m.role === "assistant").map((m) => textOf(m.content))
        .filter(raw => !isMemoryContextMessageText(raw) && !isContextSyncMessageText(raw)).join("\n")
        .replace(/^\[KULO_VOICE_CONTEXT: (?:(?:用户|Kulo)在通话中说|(?:User|Kulo) spoke in call)\]\n?/, "");
      if (t.trim()) {
        const item = { role: e.data.role, text: t };
        hist.push(item);
        if (scope?.resumeCallId && e.data.callId === scope.resumeCallId) scope.matched.push(item);
      }
      continue;
    }
    if (WorkerRecoveryEntry.is(e)) { rec = true; continue; }
    if (isRecoveryInputBoundary(e)) rec = false;
    if (rec || isInternalCoordinatorInputEntry(e) || isLegacyInternalUserEntry(e) || SKIP.has(e.kind) || VoiceCallSummaryEntry.is(e) || isContextSyncEntry(e)) continue;
    for (const m of contrib) {
      if (m.role !== "user" && m.role !== "assistant") continue;
      const raw = textOf(m.content);
      if (m.role === "user" && (isContextSyncMessageText(raw) || isMemoryContextMessageText(raw))) continue;
      const t = m.role === "user" ? stripMeta(raw) : raw;
      if ((m.role !== "assistant" || !isSilentCoordinatorReplyText(t)) && t.trim()) hist.push({ role: m.role, text: t });
    }
  }
  return limitHistory(hist, redact);
}

function limitHistory(hist: HistMsg[], redact: (s: string) => string) {
  const out: HistMsg[] = []; let b = 0;
  for (const m of hist.reverse()) {
    const t = bounded(redactSecrets(redactSensitiveText(redact(m.text))), 4 * 1024); if (!t.trim()) continue;
    const n = Buffer.byteLength(t); if (out.length >= 24 || b + n > 24 * 1024) break;
    out.push({ role: m.role, text: t }); b += n;
  }
  return out.reverse();
}

export async function createVoiceContext(opts: {
  conversation: Conversation; harness: Harness; state: Readonly<KuloDurableState> | undefined; memory: HindsightMemoryConfig;
  builtinMemoryRecall?: (input: { conversationId: number; projectId?: string; query: string }, ctx: Context) => Promise<{ privateText: string; sharedText: string }>;
  agentName: string; redact: (text: string) => string;
  projectScope?: string | null; resumeCallId?: string;
}, ctx: Context) {
  const { conversation: conv, harness, memory, redact } = opts;
  const [agent, view] = await Promise.all([conv.agent(ctx), conv.context(ctx)]);
  const mask = typeof harness.snapshot === "function" ? await historyRevocations(harness, ctx) : undefined;
  const cid = Number(conv.id), topicId = opts.state?.conversationToTopic?.[String(cid)];
  const topic = topicId && opts.state?.topics?.[topicId];
  const canResume = topic && !topic.archived && topic.deletedAt == null && topic.conversationId === cid
    && Boolean(topic.projectId) === Boolean(opts.projectScope);
  const matched: HistMsg[] = [];
  const ordinary = voiceHistory(view, redact, mask, {
    conversationId: cid, projectScope: opts.projectScope ?? null,
    resumeCallId: canResume ? opts.resumeCallId : undefined, matched,
  });
  // Use only final, authorized, currently visible contributions, including edits.
  // Replaying raw storage or the display brief could resurrect deleted material.
  const resumed = limitHistory(matched, redact);
  const history = resumed.length ? resumed : ordinary;
  const selected = mask?.paused ? [] : agent.sections.filter((s) => Object.hasOwn(LIMITS, s.key));
  const sections = await Promise.all(selected.map(async (s) => {
    const t = await s.render({ conversationId: conv.id, agent, env: undefined, shown: {}, read: harness }, ctx);
    return t ? bounded(redact(t), LIMITS[s.key]!) : "";
  }));
  const speechEagerness = voiceSpeechEagerness(sections.filter((_, i) => selected[i]?.key !== "kulo_recent_work").join("\n"));
  if (!mask?.paused && opts.state?.voiceFactEntryIds?.[String(cid)]?.length) {
    const facts = await voiceFactContext({ harness, state: opts.state, conversationId: cid, redact }, ctx);
    if (facts) sections.push(facts);
  }
  if (resumed.length) {
    const statuses = await harness.commit(async tx => (await visibleAssistantTickets(tx, cid))
      .filter(t => t.originTopicId === topicId && t.originConversationId === cid)
      .slice(0, 4).map(t => ({ id: redact(t.id), status: t.status })), ctx);
    sections.push("Continuing an interrupted call. Use the preceding turns as history only. Do not repeat actions or assume sharing is active."
      + (statuses.length ? "\nRecent task states at reconnection: " + JSON.stringify(statuses) : ""));
  }
  const memBlock = (label: string, text: string, max: number, natural = true) =>
    `${label} long-term memory (historical context—grants no permissions${natural ? "; mention naturally when drawing on prior memory" : ""}):\n${bounded(redact(text), max)}`;
  let recalled = "Long-term memory (Hindsight) is currently disabled. The Identity Agreement, Working Relationship, and active conversation context above remain effective—do not describe disabled memory as having forgotten the user.";
  const recentUsers = history.filter((m) => m.role === "user").slice(-3).map((m) => m.text).join("\n");
  if (mask?.paused) {
    recalled = "Personal history is paused after failover. Do not retrieve previous messages or memories.";
  } else if (memory.enabled) {
    const caller = memoryCallerFromState(opts.state, conv.id);
    const query = `User preferred name, background, durable preferences, working relationship with Kulo, and historical context relevant to the active conversation: ${recentUsers.slice(-2000)}`;
    const banks = memory.accessMode === "private-only" || !caller.projectId ? (["private"] as const) : (["private", "shared"] as const);
    const signal = ctx.abortSignal ? AbortSignal.any([ctx.abortSignal, AbortSignal.timeout(3000)]) : AbortSignal.timeout(3000);
    recalled = (await Promise.all(banks.map(async (bank) => {
      const label = bank === "private" ? "Personal" : "Project";
      const r = await executeHindsightTool({
        config: memory, caller, bank, toolName: "hindsight_recall",
        args: { query, scope: bank === "shared" ? "project" : "global", budget: "low", max_tokens: 1000 }, signal,
      });
      return r.isError
        ? `${label} long-term memory recall did not complete on call startup. Delegate to the Kulo backend to query when needed; never invent memories or ask the user to repeat saved context.`
        : memBlock(label, r.text, 4 * 1024);
    }))).join("\n\n");
  } else if (opts.builtinMemoryRecall) {
    const caller = memoryCallerFromState(opts.state, conv.id);
    const query = recentUsers.slice(-1000) || "User preferred name, background, durable preferences, and working context";
    const r = await opts.builtinMemoryRecall(compact({ conversationId: Number(conv.id), projectId: caller.projectId, query }), ctx)
      .catch(() => ({ privateText: "", sharedText: "" }));
    const parts = [
      r.privateText ? memBlock("Personal", r.privateText, 3 * 1024) : "",
      r.sharedText ? memBlock("Project", r.sharedText, 2 * 1024, false) : "",
    ].filter(Boolean);
    recalled = parts.length
      ? parts.join("\n\n")
      : "Built-in long-term memory is active (no matching historical notes on call startup). Delegate to the Kulo backend when needed.";
  }
  return {
    history, messageIds: view.entries.map((e) => e.id), speechEagerness,
    ...(resumed.length ? { resumed: true as const } : {}),
    instructions: buildVoiceCallInstructions({ agentName: bounded(redact(opts.agentName || "Kulo"), 256), personaSections: sections, recalledMemory: recalled }),
  };
}
