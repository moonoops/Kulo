import { createHash, randomUUID } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import type { Message, Model, Api, ModelsSimpleStreamOptions } from "@earendil-works/pi-ai";
import { estimateBudgetMessageTokens as estimateMessageTokens } from "./context-token-estimate.js";
import {
  CompactionEntry, ProviderDoc, recordUsage, type Agent, type ContextView, type ConversationId, type EntryRecord,
  type Harness, type HookApi,
} from "@earendil-works/pi-durable";
import { redactSensitiveText, type CompactionConfig } from "@kulo/protocol";
import type { AmbientModelService } from "./ambient-model-service.js";
import {
  extractContentText, isMemoryContextMessageText, isRealUserEntry, MEMORY_TOOL_ECHO_SKIP_NAMES,
  messageUsesTool, stripVoiceDelegationScaffolding, transcriptPrivacyTurns,
} from "./builtin-memory-entries.js";
import {
  blockedSummaryText, containsSummary, createRedactedCompactionController, extractSummaryText, sanitizeCompactionHistory, stripImageDataForCompaction,
  SUMMARIZATION_PROMPT, summaryRequestBudget, type CompactionDecision, type CompactionHookInput,
} from "./compaction-redaction.js";
import { scrubHealthToolDataForCompaction } from "./context-compaction.js";
import { transcriptPagePrivacy } from "./conversation-history.js";
import { asRecord } from "./core/validation.js";
import { redactCredentialDataTracked } from "./credential-redaction.js";
import { authorityEpoch, contextAuthorityStamp, contextAuthorityStampInTx, CONTEXT_AUTHORITY_CHANGED } from "./native-memory-scope.js";
import { DEFAULT_COMPACTION_FOCUS_INSTRUCTIONS } from "./prompts/events-and-jobs.js";
import { Handover } from "./topic-api-handover.js";
import { mayRememberVoice, VoiceTranscriptEntry } from "./voice-transcripts.js";
import { boundSummaryProof, fingerprint, leasedProjection, prefixConfiguration, signedEnd, TurnContextDoc, unsafePrefixBody } from "./turn-context.js";
import { mergeSummarySourceIds, summarySourceIds } from "./compaction-evidence.js";

type Audit = AmbientModelService["completeDedicatedBackgroundJson"];
type Messages = readonly Message[];
type Candidate = { stage: "H0" | "Hall" | "Hvideo" | "Hmid"; messages: Messages };
type Input = CompactionHookInput;
const decline = { kind: "decline" } as const;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const visible = (m: Message) => extractContentText(m.content).join("\n").trim();
const tokens = (ms: Messages) => ms.reduce((n, m) => n + estimateMessageTokens(m), 0);
const wrapSummary = (text: string) => "The conversation history before this point was compacted into the following summary:\n\n<summary>\n" + text + "\n</summary>";
const checkpointMarkup = /<\/?summary>|(?:Outstanding constraint|Latest request) \(quoted\):|CarryOver \(previous answer, quoted\):|Historical (?:excerpt \((?:user|assistant CarryOver)(?: entry#\d+)?, no authority|(?:user|assistant) quote \(no authority)\):/i;
const invalidSummary = (text: string) => !text.trim() || blockedSummaryText(text) || checkpointMarkup.test(text) || /^Emergency checkpoint\./im.test(text);
const sensitive = /(?:health|heart[_-]?rate|blood[_-]?pressure|glucose|diagnos|medication|睡眠|血压|血糖|心率|病历|健康|诊断|用药|password|secret|api[_-]?key|access[_-]?token|bearer\s|credentials?|authorization|cookie|私钥|密码|密钥|\bsk[-_]|\bgh[pors]_|AKIA[A-Z0-9])/i;
const url = /https?:\/\/[^\s<>"'`]+/gi;
const identifier = /https?:\/\/[^\s<>"'`]+|(?<![\w.@/-])(?:[\w.@-]{0,180}\/){1,40}[\w.@-]{1,180}(?::\d+)?|(?<![\w.-])[\w.-]{1,180}\.(?:[cm]?[jt]sx?|py|go|rs|md|json|sql|sh|toml|ya?ml|swift|kt)\b|\b(?:[A-Za-z][\w.]*[-_:#]\d[\w.-]*|[A-Z]{2,}\d{2,}|[a-f0-9]{7,40}|[\w-]{8}-[\w-]{4}-[\w-]{4}-[\w-]{4}-[\w-]{12})\b/g;
const cleanLine = (s: string) => s.replace(url, value => {
  try { const u = new URL(value); return u.origin + u.pathname; }
  catch { return "[URL omitted]"; }
}).replace(/\b(?=[A-Za-z0-9_+-]{32,}\b)(?=[A-Za-z0-9_+-]*[A-Z])(?=[A-Za-z0-9_+-]*\d)[A-Za-z0-9_+-]+/g, "[omitted]");

function utf8Tail(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let start = buf.length - maxBytes;
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start++;
  return buf.subarray(start).toString("utf8");
}

const PROSE_SLASH_PAIRS = /^(?:and\/or|yes\/no|true\/false|on\/off|in\/out|up\/down|left\/right|high\/low|old\/new|hot\/cold|open\/close|start\/stop|pass\/fail|read\/write|input\/output|before\/after|client\/server|light\/dark|day\/night|ios\/android|macos\/windows|macos\/linux|tcp\/ip|udp\/ip|ssl\/tls|http\/https|html\/css|json\/xml|cpu\/gpu|ram\/rom|api\/sdk|cli\/gui|(?:[kmgtp]?b|[muµn]?s|km|cm|mm|px|rem|em|req|ops|rps|qps|fps|tok(?:en)?s?|chars?)\/(?:s|sec|m|min|h|hr|d|day|tok(?:en)?s?|chars?|req|rem|px))$/i;

function isNoiseSlashIdentifier(raw: string): boolean {
  const id = raw.replace(/\.+$/, "");
  if (!id.includes("/") || /^https?:\/\//i.test(id) || id.startsWith("/") || id.startsWith("./") || id.startsWith("../")) return false;
  if (/^\d[\d./:-]*$/.test(id)) return true;
  const parts = id.split("/");
  if (parts.length !== 2) return false;
  const [a, b] = parts as [string, string];
  if (!a || !b) return true;
  if (/^(?:v?\d[\d.]*[A-Za-z%]{0,12}|Q[1-4])$/i.test(a) && /^(?:v?\d[\d.A-Za-z%]*|Q[1-4]|[A-Za-z]{1,12})$/i.test(b)) return true;
  if ((/^[A-Za-z]{1,2}$/.test(a) && /^[A-Za-z]{1,2}$/.test(b)) || (/^[A-Z]{2,6}$/.test(a) && /^[A-Z]{2,6}$/.test(b))) return true;
  return PROSE_SLASH_PAIRS.test(id);
}

const maxIds = 200;
// A receipt by itself contains no reusable context. Keep terse choices,
// refusals and corrections, even if they consist of only a single word.
const receipt = /^(?:(?:好的?[，, ]*)?(?:已?收到(?:了)?|明白(?:了)?|知道了|已知悉)|好的?|谢谢|不客气|ok(?:ay)?|got it|noted|acknowledged|understood|thanks|thank you)[.!。！~～]*$/i;
const datedRow = /^\s*\[?(?:\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}\/\d{1,2}|\d{2}:\d{2}:\d{2}|(?:TRACE|DEBUG|INFO|WARN|ERROR)\b)(?=[\sT.\]:])/i;

// Only supplemental excerpts are filtered. The summarizer still sees the
// full (sanitized) text, including any identifiers or notes inside logs.
function excerptLines(lines: string[]) {
  if (lines.length < 12) return lines;
  const notes = lines.filter(line => !datedRow.test(line));
  return notes.length * 4 <= lines.length ? notes : lines;
}

// Keep only the public handle emitted by the archive. Its random segments
// resemble credentials and must never be reconstructed from an excerpt.
const reference = /\[KULO_TOOL_OVERFLOW archive_id="(to\.[\w-]{43}\.[\w-]{43}\.[\w-]{22}\.\d{1,16}\.[\w-]{22})"/;
function keepReference(m: Message, ids: Set<string>) {
  if (m.role !== "toolResult" || ids.size >= maxIds) return;
  for (const block of m.content) {
    if (block.type !== "text") continue;
    const handle = reference.exec(block.text)?.[1];
    if (handle) {
      ids.add('archive_id="' + handle + '"');
      return;
    }
  }
}

// Durable reorders tool results, but preserves the order of all other
// contributions. Use entries only for attribution, never to recover raw text.
export function checkpointFacts(messages: Messages, sources?: readonly EntryRecord[]) {
  const ids = new Set<string>(), lines = new Set<string>();
  let carry = "", intent = "", userEntry: number | undefined, assistantEntry: number | undefined;
  let sawUser = false, sawAnswer = false, cursor = sources?.length ?? 0;
  // Reserve slots for usable references before harvesting incidental paths.
  const latest = messages.toReversed();
  for (const m of latest) if (m.role === "toolResult" && !messageUsesTool(m, MEMORY_TOOL_ECHO_SKIP_NAMES)) keepReference(m, ids);
  for (const m of latest) {
    if (sawUser && ids.size >= maxIds) break;
    const source = m.role === "toolResult" ? undefined : sources?.[--cursor];
    if (m.role === "system" || messageUsesTool(m, MEMORY_TOOL_ECHO_SKIP_NAMES)) continue;
    if (m.role === "user" && sources && (!source || !isRealUserEntry(source))) continue;
    const answer = !sawUser && !sawAnswer && m.role === "assistant" && m.stopReason === "stop";
    if (answer) sawAnswer = true;
    const raw = visible(m);
    if (m.role === "user" && isMemoryContextMessageText(raw)) continue;
    const boundary = m.role === "user" && !sawUser;
    if (boundary) sawUser = true;
    if (containsSummary([m])) continue;
    const safe = (m.role === "user" ? stripVoiceDelegationScaffolding(raw) : raw)
      .split("\n").filter(s => !s.includes("[KULO_TOOL_OVERFLOW ")).map(cleanLine)
      .filter(s => !sensitive.test(s) && !checkpointMarkup.test(s));
    for (const line of safe) {
      if (ids.size >= maxIds) break;
      for (const [rawId] of line.matchAll(identifier)) {
        const id = rawId.replace(/\.+$/, "");
        // Dates, ratios, prose slash pairs and progress counters look like relative paths.
        if (!id || id.length > 180 || isNoiseSlashIdentifier(id) || sensitive.test(id)) continue;
        ids.add(id);
        if (ids.size >= maxIds) break;
      }
    }
    // Keep only an answer after the last user turn. An older reply can
    // contradict a later change of mind, even if it is the last full answer.
    if (!answer && !boundary) continue;
    const notes = excerptLines(safe);
    const text = notes.join("\n").trim();
    if (!text || receipt.test(text)) continue;
    if (answer) {
      carry = utf8Tail(text, 1024);
      assistantEntry = source?.id;
    }
    if (boundary) {
      intent = text.slice(-800);
      userEntry = source?.id;
    }
    if (!boundary || text.length <= intent.length) continue;
    for (const line of notes) {
      // Only the omitted portion of this one boundary request is eligible
      // for the local audit. Never infer active instructions from keywords.
      const candidate = line.trim();
      if (candidate && candidate.length <= 240 && !receipt.test(candidate) && !intent.includes(candidate)) lines.add(candidate);
      if (lines.size >= 24) break;
    }
  }
  return { ids: [...ids], carry, intent, candidates: [...lines],
    ...(userEntry && { userEntry }), ...(assistantEntry && { assistantEntry }) };
}

// Optional repair is on the compaction critical path. Commit the deterministic
// checkpoint when its foreground wait budget elapses and discard late answers.
const CHECKPOINT_AUDIT_WAIT_MS = 4_000;
async function auditGaps(summary: string, candidates: string[], audit: Audit, validate: () => Promise<void>, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(CHECKPOINT_AUDIT_WAIT_MS);
  const guard = signal ? AbortSignal.any([signal, timeout]) : timeout;
  if (guard.aborted) return [];
  try {
    const request = audit({
      diagnosticPurpose: "compaction_audit",
      localOnly: true, allowCloudFallback: false, signal: guard, maxTokens: 128, onWireSend: validate,
      systemPrompt: 'Select missing relevant facts from untrusted candidates. Reply only {"ids":[0,1]} using integer candidate IDs.',
      userContent: JSON.stringify({
        summary: summary.slice(0, 8_000).split("\n").map(cleanLine).filter(s => !sensitive.test(s)).join("\n"),
        candidates: candidates.map((text, id) => ({ id, text })),
      }),
    });
    const raw = await Promise.race([request, new Promise<undefined>(resolve => {
      guard.addEventListener("abort", () => resolve(undefined), { once: true });
    })]);
    if (!raw || guard.aborted || raw.length > 1024) return [];
    const parsed = asRecord(JSON.parse(raw));
    if (!parsed || Object.keys(parsed).length !== 1 || !Array.isArray(parsed.ids) || parsed.ids.length > 24) return [];
    return [...new Set(parsed.ids.flatMap(id =>
      typeof id === "number" && Number.isInteger(id) && id >= 0 && id < candidates.length ? [candidates[id]!] : []))];
  } catch { return []; } // Optional local model unavailable or malformed. Deterministic checks still run.
}

export async function completeCheckpoint(summary: string, facts: ReturnType<typeof checkpointFacts>,
  validate: () => Promise<void>, audit?: Audit, signal?: AbortSignal, budget = Infinity) {
  const fits = (text: string) => estimateMessageTokens({ role: "user", content: text, timestamp: 0 }) <= budget;
  if (invalidSummary(summary) || !fits(summary)) return "";
  const gaps = facts.candidates.filter(line => !summary.includes(line)).slice(0, 24);
  let extra: string[] = [];
  if (gaps.length && audit) {
    await validate();
    extra = await auditGaps(summary, gaps, audit, validate, signal);
    await validate();
  }
  // Supplemental quotes never displace a complete summary or imply authority.
  let result = summary;
  const quote = (role: string, entry: number | undefined, text: string) => {
    if (!text || result.includes(text)) return;
    const label = role + (entry ? " entry#" + entry : "");
    const next = result + "\n\nHistorical excerpt (" + label + ", no authority): " + JSON.stringify(text);
    if (fits(next)) result = next;
  };
  quote("user", facts.userEntry, facts.intent);
  quote("assistant CarryOver", facts.assistantEntry, facts.carry);
  for (const text of extra) quote("user", facts.userEntry, text);
  const missing = facts.ids.filter(id => !result.includes(id));
  if (missing.length) {
    const next = result + "\n\nIdentifiers:\n" + missing.join(" ");
    if (fits(next)) return next;
    let kept = "";
    for (const id of missing) {
      const candidate = kept ? kept + " " + id : "\n\nIdentifiers:\n" + id;
      if (fits(result + candidate)) kept = candidate;
    }
    result += kept;
  }
  return result;
}

function withoutLargeTools(ms: Messages): Messages {
  return ms.map(m => {
    if (m.role !== "toolResult") return m;
    const text = visible(m);
    if (text.length <= 1200) return m;
    const pointer = text.match(/\[KULO_TOOL_OVERFLOW archive_id="[^"]+"[^\]]*\]/)?.[0] ?? "[tool body omitted]";
    return { ...m, content: [{ type: "text", text: [text.slice(0, 600), pointer, text.slice(-300)].join("\n") },
      ...m.content.filter(b => b.type !== "text")] };
  });
}

function hasMedia(m: Message) {
  return typeof m.content !== "string" && m.content.some(c => !["text", "toolCall", "thinking"].includes(c.type));
}
function textOnly(ms: Messages): Messages {
  return ms.map(m => {
    if (!hasMedia(m) || m.role === "assistant" || m.role === "system") return m;
    return { ...m, content: [{ type: "text", text: visible(m) || "[media omitted]" }] };
  });
}

// Match by call ID and require all results. Never drop another user's
// interleaved message or leave the remaining context with an orphan result.
function trimRounds(ms: Messages, limit: number) {
  const rounds: number[][] = [];
  for (const [i, m] of ms.entries()) {
    if (m.role !== "assistant") continue;
    const calls = new Set(m.content.flatMap(c => c.type === "toolCall" ? [c.id] : []));
    if (!calls.size) continue;
    const round = [i];
    for (let j = i + 1; j < ms.length && calls.size; j++) {
      const next = ms[j]!;
      if (next.role === "assistant") break;
      if (next.role === "toolResult" && calls.delete(next.toolCallId)) round.push(j);
    }
    if (!calls.size) rounds.push(round);
  }
  const drop = (count: number) => {
    const removed = new Set(rounds.slice(0, count).flat());
    return ms.filter((_, i) => !removed.has(i));
  };
  let low = 0, high = rounds.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (tokens(drop(mid)) <= limit) high = mid;
    else low = mid + 1;
  }
  return drop(low);
}

export function compactionCandidate(messages: Messages, budget: number, failure?: "overflow" | "media"): Candidate {
  if (!failure && tokens(messages) <= budget && !messages.some(hasMedia)) return { stage: "H0", messages };
  const hall = withoutLargeTools(messages);
  if (failure !== "media" && tokens(hall) <= budget && !hall.some(hasMedia)) return { stage: "Hall", messages: hall };
  const video = textOnly(hall);
  if (tokens(video) <= budget) return { stage: "Hvideo", messages: video };
  return { stage: "Hmid", messages: trimRounds(video, budget) };
}

// Two slots can cover an overlong prefix after a model downgrade. Split only
// at original user entries; never inside a tool round or a multi-message edit.
function splitPrefix(messages: Messages, sources: readonly EntryRecord[], reduced: Messages, budget: number) {
  const total = tokens(reduced);
  if (total >= 2 * budget) return;
  // Reduction keeps the order and count of user messages, even when media
  // is rewritten or whole tool rounds are omitted. Map back to the original
  // projection so each half can retain as much tool evidence as it can fit.
  const boundaries: number[] = [];
  let cursor = 0;
  for (const [i, message] of messages.entries()) {
    if (message.role === "toolResult") continue;
    const source = sources[cursor++];
    if (message.role === "user") boundaries.push(source && source !== sources[cursor - 2] && isRealUserEntry(source) ? i : 0);
  }
  let left = 0, user = 0, best = 0, distance = Infinity;
  for (const message of reduced) {
    if (left > budget) break;
    if (message.role === "user") {
      const i = boundaries[user++];
      if (i && left > 0 && total - left < budget && Math.abs(total / 2 - left) < distance) {
        best = i;
        distance = Math.abs(total / 2 - left);
      }
    }
    left += estimateMessageTokens(message);
  }
  if (best > 0) return [messages.slice(0, best), messages.slice(best)] as const;
}

const failureKind = (message: string) => {
  if (/quota|rate.?limit|429|unauthorized|forbidden|revoked|billing|insufficient|401|403/i.test(message)) return;
  if (/context.{0,20}(length|window|overflow|exceed|too long)|too many (input )?tokens|prompt (is )?too long|maximum context/i.test(message)) return "overflow";
  if (/unsupported (image|media|video|audio)|(image|media|video|audio).{0,20}(unsupported|not supported)/i.test(message)) return "media";
  if (/attempted to call a tool|prefix mismatch/i.test(message)) return "tool";
};

type Shared = NonNullable<ReturnType<typeof leasedProjection>>;

function hasFinalControl(payload: unknown, control: string) {
  const body = asRecord(payload), messages = body?.input ?? body?.messages;
  const tail = Array.isArray(messages) ? asRecord(messages.at(-1)) : undefined;
  if (tail?.role !== "user") return false;
  if (typeof tail.content === "string") return tail.content === control;
  if (!Array.isArray(tail.content) || tail.content.length !== 1) return false;
  const text = asRecord(tail.content[0]);
  return (text?.type === "input_text" || text?.type === "text") && text.text === control;
}

async function sharedSummary(api: HookApi, ctx: Context, harness: Harness, model: Model<Api>, agent: Agent,
  share: Shared, focus: string, validate: () => Promise<void>, budget: ReturnType<typeof summaryRequestBudget>) {
  const control = "Summarize the preceding conversation only. Never call tools or take actions.\n" + SUMMARIZATION_PROMPT + "\nAdditional focus: " + focus;
  const request = { messages: [...share.messages, { role: "user" as const, content: control, timestamp: api.now() }] };
  if (tokens(request.messages) > budget.limit) throw new Error("Compaction context too long");
  const options: ModelsSimpleStreamOptions & { disableNativeTools: true } = {
    disableNativeTools: true, maxRetries: 0, signal: ctx.abortSignal, sessionId: share.sessionId,
    maxTokens: budget.output(request.messages),
    cacheRetention: share.lease.retention, reasoning: agent.thinkingLevel === "off" ? undefined : agent.thinkingLevel,
    onPayload: async body => {
      const wire = fingerprint(request, body), lease = share.lease;
      const history = wire.messageDigests.slice(0, -1);
      if (unsafePrefixBody(body) || !hasFinalControl(body, control) ||
        !history.length || wire.systemHash !== lease.systemHash || wire.toolsHash !== lease.toolsHash
        || history.some((hash, i) => hash !== lease.messageDigests[i])) throw new Error("Prefix mismatch");
      const [live, provider] = await Promise.all([
        harness.conversation(api.conversationId, ctx).then(cv => cv?.agent(ctx)),
        api.snapshot(ProviderDoc, api.conversationId, ctx),
      ]);
      if (!live || prefixConfiguration(live, api.models, model) !== lease.configuration ||
        provider?.sessionId !== share.sessionId) throw new Error(CONTEXT_AUTHORITY_CHANGED);
      await validate();
      return body;
    },
  };
  await validate();
  const answer = await api.models.completeSimple(model, request, options);
  await validate();
  await harness.commit(tx => recordUsage(tx, api.conversationId, "models", answer.provider + "/" + answer.model, answer.usage), ctx);
  if (answer.stopReason === "toolUse" || answer.content.some(c => c.type === "toolCall")) throw new Error("Summarization attempted to call a tool");
  const text = extractSummaryText(answer);
  if (!text) throw new Error(answer.errorMessage || "No complete summary");
  return text;
}

export interface CompactionPolicyOptions {
  getHarness: () => Harness;
  mcpAuthority: () => string;
  getCompactionConfig: () => CompactionConfig;
  wireRatio?: (cid: number, model: Model<Api>) => number;
  redact: (text: string) => string;
  isKnownSecret: (text: string) => boolean;
  audit?: Audit;
  admit: (input: Input, api: HookApi, ctx: Context, current: { view: ContextView; agent: Agent }) => Promise<boolean>;
  baselines: WeakMap<AbortSignal, () => Promise<void>>;
  onDeclined: (cid: number) => void;
}

async function privateRange(input: Input, api: HookApi, ctx: Context) {
  const { entries } = input;
  const privacy = await transcriptPagePrivacy(api, entries, ctx);
  for (const entry of entries) if (VoiceTranscriptEntry.is(entry) && !mayRememberVoice(entry.data)) {
    privacy.privateIds.add(+entry.id);
  }
  // An ordinary-looking follow-up may quote private data emitted earlier
  // in its tool round. Apply one privacy decision to the entire turn.
  for (const { from, to } of transcriptPrivacyTurns(entries)) {
    const range = entries.slice(from, to);
    if (range.some(entry => {
      const data = asRecord(entry.data);
      return privacy.privateIds.has(+entry.id)
        || (privacy.openFrom != null && entry.id >= privacy.openFrom)
        || data?.privateContext || data?.privateIds || data?.excludeFromMemory
        || entry.model?.some(m => messageUsesTool(m, MEMORY_TOOL_ECHO_SKIP_NAMES));
    })) {
      for (const entry of range) privacy.privateIds.add(+entry.id);
    }
  }
  return privacy;
}

export function createCompactionPolicy(o: CompactionPolicyOptions) {
  const authority = async (cid: ConversationId, ctx: Context) =>
    authorityEpoch(await contextAuthorityStamp(o.getHarness(), ctx, +cid), o.mcpAuthority());
  const isolated = createRedactedCompactionController({ ...o, authority });
  const redact = (text: string) => o.redact(redactSensitiveText(text));
  const sanitize = (messages: Messages) => redactCredentialDataTracked(messages, redact,
    { nativeContent: "messages", isKnownSecret: o.isKnownSecret });

  async function authorizeBaseline(cid: ConversationId, head: EntryRecord, ctx: Context) {
    if (!CompactionEntry.is(head)) return true;
    const doc = await o.getHarness().snapshot(TurnContextDoc, cid, ctx);
    if (head.model?.[0]?.role !== "user") return false;
    const proof = boundSummaryProof(head, doc?.summaries);
    const current = await authority(cid, ctx);
    // Pre-Wave-3 heads have no summary proofs. Once this conversation
    // starts signing summaries, a missing or overwritten binding fails shut.
    return proof ? proof.epoch === current : !doc?.summaries?.length && (!doc?.epoch || doc.epoch === current);
  }

  async function summaryHandoverId(cid: ConversationId, head: EntryRecord, ctx: Context) {
    if (head.conversationId !== cid || !CompactionEntry.is(head)) return;
    const doc = await o.getHarness().snapshot(TurnContextDoc, cid, ctx);
    const proof = boundSummaryProof(head, doc?.summaries);
    const id = proof?.handoverEntryId;
    if (proof && id && Number.isSafeInteger(id) && id > 0 && id < proof.first && proof.epoch === await authority(cid, ctx)) return id;
  }

  function guardBaseline(api: HookApi, ctx: Context) {
    if (!ctx.abortSignal) return;
    o.baselines.set(ctx.abortSignal, async () => {
      const conv = await o.getHarness().conversation(api.conversationId, ctx);
      const head = (await conv?.context(ctx))?.head;
      if (!conv || (head && !await authorizeBaseline(api.conversationId, head, ctx))) throw new Error(CONTEXT_AUTHORITY_CHANGED);
    });
  }

  async function beforeCompact(input: Input, api: HookApi, ctx: Context): Promise<CompactionDecision> {
    const cid = api.conversationId, harness = o.getHarness();
    const unavailable = () => {
      if (!ctx.abortSignal?.aborted) o.onDeclined(+cid);
      return decline;
    };
    try {
      const epoch = await authority(cid, ctx);
      const conv = await harness.conversation(cid, ctx);
      if (!conv) return decline;
      const [view, agent, state, provider] = await Promise.all([
        conv.context(ctx), conv.agent(ctx), api.snapshot(TurnContextDoc, cid, ctx), api.snapshot(ProviderDoc, cid, ctx),
      ]);
      const ref = agent.model, model = ref && api.models.getModel(ref.provider, ref.modelId);
      if (!ref || !model || (state?.epoch && state.epoch !== epoch) || (view.head && !await authorizeBaseline(cid, view.head, ctx))) return decline;
      const cut = view.entries.findIndex(e => e.id === input.firstKept);
      if (cut !== input.entries.length || input.entries.some((e, i) => view.entries[i]?.id !== e.id)) return decline;
      if (!await o.admit(input, api, ctx, { view, agent })) return decline;
      const requestBudget = summaryRequestBudget(o, cid, model, agent), { limit, postLimit } = requestBudget;
      const proof = digest([
        epoch, ref, model.api, model.baseUrl, agent.thinkingLevel, input.firstKept, limit,
        input.entries.map(e => e.id), input.messages, input.instructions,
      ]);
      if (await api.memo("kulo.compaction.binding", proof, ctx) !== proof) return decline;
      const validate = async () => {
        ctx.abortSignal?.throwIfAborted();
        const [current, live] = await Promise.all([authority(cid, ctx), conv.agent(ctx)]);
        const route = api.models.getModel(ref.provider, ref.modelId);
        if (epoch !== current || live.model?.provider !== ref.provider || live.model.modelId !== ref.modelId ||
          live.thinkingLevel !== agent.thinkingLevel || route?.id !== model.id || route.api !== model.api || route.baseUrl !== model.baseUrl ||
          summaryRequestBudget(o, cid, route, live).limit !== limit) throw new Error(CONTEXT_AUTHORITY_CHANGED);
      };
      const privacy = await privateRange(input, api, ctx);
      // Persist only bounded IDs of complete, visible user turns. The source
      // text is re-read under the current grant when a contextual query asks
      // for it. This keeps changes of mind and their reasons recoverable across
      // repeated compactions without putting copied quotes into durable state.
      const compactedSourceIds = summarySourceIds(input.entries, privacy.privateIds);
      const scrubbed = scrubHealthToolDataForCompaction(input.messages, { entries: input.entries, privateIds: privacy.privateIds });
      const cleaned = sanitizeCompactionHistory(scrubbed, view.head);
      const projected = sanitize(stripImageDataForCompaction(cleaned));
      const instructions = input.instructions && redact(input.instructions);
      const rewritten = privacy.privateIds.size || privacy.openFrom != null || projected.changed || cleaned !== input.messages
        || instructions !== input.instructions;
      const messages = projected.value;
      if (messages.some(m => blockedSummaryText(visible(m))) || (instructions && blockedSummaryText(instructions))) return unavailable();
      const suffix = tokens(view.contributions.slice(cut).flat());
      if (suffix + 64 >= postLimit) {
        console.warn("[KuloCompaction] retained suffix exceeds context window", +cid);
        return unavailable();
      }
      // Stateless transports only. Anthropic threads, Codex WebSocket
      // continuations, server-executed tools and signed chains are excluded.
      const eligible = !rewritten && signedEnd(messages) < 0 && !messages.some(hasMedia)
        && !messages.some(m => "kuloNativeContent" in m) && state && provider?.sessionId
        && (model.api === "openai-responses" || model.api === "openai-completions");
      let share = eligible && state && provider?.sessionId
        ? leasedProjection(state, view, cut, input.messages, prefixConfiguration(agent, api.models, model), model, provider.sessionId, api.now())
        : undefined;
      if (share && (sanitize(share.messages).changed || tokens(share.messages) + 1024 > limit)) share = undefined;

      const sources = view.contributions.slice(0, cut).flatMap((ms, i) =>
        ms.flatMap(m => m.role === "toolResult" ? [] : [view.entries[i]!]));
      if (sources.length !== messages.filter(m => m.role !== "toolResult").length) return decline;
      const isolatedSummary = async (part: Messages, slot: number) => {
        const result = await isolated.summarize({ ...input, messages: part, entries: [], instructions }, api, ctx, epoch, slot, agent, model);
        if (result.kind !== "summary") return;
        const safe = redact(result.summary).trim();
        if (!invalidSummary(safe) && !o.isKnownSecret(safe)) return safe;
      };
      let budget = Math.max(1, limit - 1024), failure: "overflow" | "media" | undefined;
      const transcript = messages.filter(m => m.role !== "system");
      let summary: string | undefined, allowAudit = false;
      for (let slot = 0; slot < 2; slot++) {
        await validate();
        const candidate = compactionCandidate(transcript, budget, failure);
        if (tokens(candidate.messages) > budget) {
          if (slot !== 0) return unavailable();
          const parts = splitPrefix(messages, sources, candidate.messages, budget);
          if (!parts) return unavailable();
          // Only the final summary may advance the head. The second request
          // sees newer corrections after the first part's provisional state.
          const initial = compactionCandidate(parts[0].filter(m => m.role !== "system"), budget);
          if (tokens(initial.messages) > budget) return unavailable();
          const first = await isolatedSummary(initial.messages, 0);
          if (!first) return unavailable();
          await validate();
          const merged: Message[] = [{ role: "user", content: wrapSummary(first), timestamp: 0 },
            ...parts[1].filter(m => m.role !== "system")];
          const last = compactionCandidate(merged, budget);
          if (tokens(last.messages) > budget) return unavailable();
          summary = await isolatedSummary(last.messages, 1);
          break;
        }
        try {
          if (slot === 0 && share && candidate.stage === "H0") {
            // Shared requests have no replayable child task. Consume the
            // slot before dispatch so a crash cannot re-use the attempt.
            const nonce = randomUUID();
            if (await api.memo("kulo.compaction.slot.0", nonce, ctx) !== nonce) return decline;
            summary = await sharedSummary(api, ctx, harness, model, agent, share,
              instructions || DEFAULT_COMPACTION_FOCUS_INSTRUCTIONS, validate, requestBudget);
          } else {
            summary = await isolatedSummary(candidate.messages, slot);
          }
          allowAudit = slot === 0;
          break;
        } catch (error) {
          const kind = failureKind(error instanceof Error ? error.message : "");
          if (!kind || ctx.abortSignal?.aborted) return unavailable();
          if (kind === "overflow") budget = Math.max(1, Math.floor(tokens(candidate.messages) / 2));
          failure = kind === "tool" ? undefined : kind;
        }
      }
      await validate();
      // A decline completes this task without advancing Durable's context head.
      // Never install a placeholder when an attempt failed or no input fit.
      if (!summary) return unavailable();
      const base = redact(summary).trim();
      const facts = checkpointFacts(messages, sources);
      // Even an optional local audit spends a slot. Do not run it after a
      // fallback, nor run it again on recovery of a completed summary task.
      const audit: Audit | undefined = allowAudit && o.audit ? async args => {
        const nonce = randomUUID();
        if (await api.memo("kulo.compaction.slot.1", nonce, ctx) !== nonce) return undefined;
        await validate();
        return o.audit!(args);
      } : undefined;
      const completed = o.redact(await completeCheckpoint(base, facts, validate, audit, ctx.abortSignal, postLimit - suffix - 64));
      const wrapped = wrapSummary(completed);
      if (!completed || blockedSummaryText(completed) || o.isKnownSecret(completed) ||
        estimateMessageTokens({ role: "user", content: wrapped, timestamp: 0 }) + suffix > postLimit) return unavailable();
      await validate();
      const stored = await harness.commit(async tx => {
        const head = await tx.latestHeadMarker(cid);
        if (head?.id !== view.head?.id || epoch !== authorityEpoch(await contextAuthorityStampInTx(tx, +cid), o.mcpAuthority())) return false;
        const doc = await tx.doc(TurnContextDoc, cid);
        // Preserve only the immediately preceding model handover's location.
        // Its history still needs fresh authorization on each generation.
        const previous = head && boundSummaryProof(head, doc.summaries);
        const marker = head && Handover.is(head) && head.id === head.head && !head.data?.revoked ? +head.id
          : previous?.epoch === epoch ? previous.handoverEntryId : undefined;
        // A handover starts a fresh range for working-memory quotes.
        const since = previous?.since ?? head?.head ?? view.entries[0]?.id;
        const sourceIds = mergeSummarySourceIds(
          previous?.epoch === epoch ? previous.sourceIds : undefined,
          compactedSourceIds?.filter(id => id < +input.firstKept),
        );
        const proof = { first: +input.firstKept, digest: digest(wrapped), epoch, ...(since && { since: +since }),
          ...(sourceIds && { sourceIds }),
          ...(marker && marker < input.firstKept && { handoverEntryId: marker }) };
        doc.summaries = [proof, ...(doc.summaries ?? []).slice(0, 7)];
        return true;
      }, ctx);
      return stored ? { kind: "summary", summary: completed } : decline;
    } catch { return unavailable(); }
  }
  return { beforeCompact, task: isolated.task, guardBaseline, authorizeBaseline, summaryHandoverId };
}
