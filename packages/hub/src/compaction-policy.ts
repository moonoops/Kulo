import { createHash, randomUUID } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import type { Message, Model, Api, ModelsSimpleStreamOptions } from "@earendil-works/pi-ai";
import { estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import {
  CompactionEntry, ProviderDoc, type Agent, type ConversationId, type EntryRecord,
  type Harness, type HookApi,
} from "@earendil-works/pi-durable";
import { redactSensitiveText } from "@kulo/protocol";
import type { AmbientModelService } from "./ambient-model-service.js";
import { extractContentText, MEMORY_TOOL_ECHO_SKIP_NAMES, messageUsesTool, transcriptPrivacyTurns } from "./builtin-memory-entries.js";
import {
  containsSummary, createRedactedCompactionController, extractSummaryText, recordSummaryUsage, stripImageDataForCompaction,
  SUMMARIZATION_PROMPT, type CompactionDecision, type CompactionHookInput,
} from "./compaction-redaction.js";
import { clampCompactionConfigForWindow, DEFAULT_COMPACTION_CONFIG } from "./config.js";
import { scrubHealthToolDataForCompaction } from "./context-compaction.js";
import { transcriptPagePrivacy } from "./conversation-history.js";
import { asRecord } from "./core/validation.js";
import { redactCredentialDataTracked } from "./credential-redaction.js";
import { authorityEpoch, contextAuthorityStamp, contextAuthorityStampInTx, CONTEXT_AUTHORITY_CHANGED } from "./native-memory-scope.js";
import { DEFAULT_COMPACTION_FOCUS_INSTRUCTIONS } from "./prompts/events-and-jobs.js";
import { fingerprint, leasedProjection, prefixConfiguration, signedEnd, TurnContextDoc, unsafePrefixBody } from "./turn-context.js";

type Audit = AmbientModelService["completeDedicatedBackgroundJson"];
type Messages = readonly Message[];
type Candidate = { stage: "H0" | "Hall" | "Hvideo" | "Hmid"; messages: Messages };
type Input = CompactionHookInput;
const decline = { kind: "decline" } as const;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const visible = (m: Message) => extractContentText(m.content).join("\n").trim();
const tokens = (ms: Messages) => ms.reduce((n, m) => n + estimateMessageTokens(m), 0);
const sensitive = /(?:health|heart[_-]?rate|blood[_-]?pressure|glucose|diagnos|medication|睡眠|血压|血糖|心率|病历|健康|诊断|用药|password|secret|api[_-]?key|access[_-]?token|bearer\s|credentials?|authorization|cookie|私钥|密码|密钥|\bsk[-_]|\bgh[pors]_|AKIA[A-Z0-9])/i;
const url = /https?:\/\/[^\s<>"'`]+/gi;
const identifier = /https?:\/\/[^\s<>"'`]+|(?<![\w.@/-])(?:[\w.@-]{0,180}\/){1,40}[\w.@-]{1,180}(?::\d+)?|(?<![\w.-])[\w.-]{1,180}\.(?:[cm]?[jt]sx?|py|go|rs|md|json|sql|sh|toml|ya?ml|swift|kt)\b|\b(?:[A-Za-z][\w.]*[-_:#]\d[\w.-]*|[A-Z]{2,}\d{2,}|[a-f0-9]{7,40}|[\w-]{8}-[\w-]{4}-[\w-]{4}-[\w-]{4}-[\w-]{12})\b/g;
const cleanLine = (s: string) => s.replace(url, value => {
  try { const u = new URL(value); return u.origin + u.pathname; }
  catch { return "[URL omitted]"; }
}).replace(/\b(?=[A-Za-z0-9_+-]{32,}\b)(?=[A-Za-z0-9_+-]*[A-Z])(?=[A-Za-z0-9_+-]*\d)[A-Za-z0-9_+-]+/g, "[omitted]");
const actionable = /(?:TODO|FIXME|blocked|pending|must|decided|unfinished|待办|未完成|尚未|必须|禁止|决定|约定|下一步|待确认|阻塞)/i;

// Keep only the public handle emitted by the archive. Its random segments
// resemble credentials and must never be reconstructed from an excerpt.
const reference = /\[KULO_TOOL_OVERFLOW archive_id="(to\.[\w-]{43}\.[\w-]{43}\.[\w-]{22}\.\d{1,16}\.[\w-]{22})"/;
function keepReference(m: Message, ids: Set<string>) {
  if (m.role !== "toolResult" || ids.size >= 200) return;
  for (const block of m.content) {
    if (block.type !== "text") continue;
    const handle = reference.exec(block.text)?.[1];
    if (handle) {
      ids.add('archive_id="' + handle + '"');
      return;
    }
  }
}

// All deterministic features and the optional audit consume only this same,
// visible projection. Never mine hidden reasoning, metadata or tool arguments.
export function checkpointFacts(messages: Messages) {
  const ids = new Set<string>(), lines = new Set<string>();
  let carry = "", intent = "";
  for (const m of messages.toReversed()) {
    if (m.role === "system" || messageUsesTool(m, MEMORY_TOOL_ECHO_SKIP_NAMES)) continue;
    keepReference(m, ids);
    const safe = visible(m).split("\n").map(cleanLine).filter(s => !sensitive.test(s));
    const text = safe.join("\n").trim();
    if (!text) continue;
    // UTF-8 bytes give a conservative bound even on byte-fallback tokenizers.
    if (!carry && m.role === "assistant" && m.stopReason === "stop") {
      carry = Buffer.from(text).subarray(-1024).toString().replace(/^\uFFFD/, "");
    }
    if (!intent && m.role === "user" && !containsSummary([m])) intent = text.slice(-800);
    for (const line of safe) {
      if (lines.size < 24 && m.role !== "toolResult" && actionable.test(line)) lines.add(line.trim().slice(0, 240));
      if (ids.size === 200) continue;
      for (const [id] of line.matchAll(identifier)) {
        if (id.length <= 180 && !sensitive.test(id)) ids.add(id);
        if (ids.size === 200) break;
      }
    }
  }
  return { ids: [...ids], carry, intent, candidates: [...lines] };
}

async function auditGaps(summary: string, candidates: string[], audit: Audit, validate: () => Promise<void>, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(4_000);
  const guard = signal ? AbortSignal.any([signal, timeout]) : timeout;
  if (guard.aborted) return [];
  try {
    const request = audit({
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
  const gaps = facts.candidates.filter(line => !summary.includes(line)).slice(0, 24);
  const required = gaps.slice(0, 6);
  if (gaps.length && audit) {
    await validate();
    required.push(...await auditGaps(summary, gaps, audit, validate, signal));
    await validate();
  }
  const parts = [summary];
  if (facts.intent && !summary.includes(facts.intent)) parts.push("Latest request (quoted):\n" + facts.intent);
  if (facts.carry && !summary.includes(facts.carry)) parts.push("CarryOver (previous answer, quoted):\n" + facts.carry);
  for (const line of new Set(required)) parts.push("Outstanding constraint (quoted): " + line);
  const present = parts.join("\n"), missing = facts.ids.filter(id => !present.includes(id));
  if (missing.length) parts.push("Identifiers:\n" + missing.join(" "));
  const full = parts.join("\n\n");
  const fits = (text: string) => estimateMessageTokens({ role: "user", content: text, timestamp: 0 }) <= budget;
  if (fits(full)) return full;
  // A full identifier inventory alone can overflow a small window. Preserve
  // whole facts in priority order and explicitly signal the incomplete cut.
  const partial = ["Emergency checkpoint. Some facts did not fit. Verify missing details before acting."];
  if (!fits(partial[0]!)) return "";
  const keep = (line: string) => {
    if (line && fits([...partial, line].join("\n\n"))) partial.push(line);
  };
  if (facts.intent) keep("Latest request (quoted):\n" + facts.intent);
  if (facts.carry) keep("CarryOver (previous answer, quoted):\n" + facts.carry);
  for (const line of new Set(required)) keep(line);
  keep(summary);
  for (const id of facts.ids) keep(id);
  return partial.join("\n\n");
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
  share: Shared, focus: string, reserve: number, validate: () => Promise<void>) {
  const control = "Summarize the preceding conversation only. Never call tools or take actions.\n" + SUMMARIZATION_PROMPT + "\nAdditional focus: " + focus;
  const request = { messages: [...share.messages, { role: "user" as const, content: control, timestamp: api.now() }] };
  const options: ModelsSimpleStreamOptions & { disableNativeTools: true } = {
    disableNativeTools: true, maxRetries: 0, signal: ctx.abortSignal, sessionId: share.sessionId,
    cacheRetention: share.lease.retention, reasoning: agent.thinkingLevel === "off" ? undefined : agent.thinkingLevel,
    maxTokens: Math.max(1, Math.min(Math.floor(reserve * 0.8), model.maxTokens || Infinity)),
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
  await harness.commit(tx => recordSummaryUsage(tx, api.conversationId, answer.provider + "/" + answer.model, answer.usage), ctx);
  if (answer.stopReason === "toolUse" || answer.content.some(c => c.type === "toolCall")) throw new Error("Summarization attempted to call a tool");
  const text = extractSummaryText(answer);
  if (!text) throw new Error(answer.errorMessage || "No complete summary");
  return text;
}

export interface CompactionPolicyOptions {
  getHarness: () => Harness;
  mcpAuthority: () => string;
  getReserveTokens: () => number;
  redact: (text: string) => string;
  isKnownSecret: (text: string) => boolean;
  audit?: Audit;
  admit: (input: Input, api: HookApi, ctx: Context) => Promise<boolean>;
  baselines: WeakMap<AbortSignal, () => Promise<void>>;
  onDeclined: (cid: number) => void;
}

async function privateRange(input: Input, api: HookApi, ctx: Context) {
  const { entries } = input;
  const privacy = await transcriptPagePrivacy(api, entries, ctx);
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
    const message = head.model?.[0];
    if (!message || message.role !== "user") return false;
    const binding = digest(visible(message));
    const proof = doc?.summaries?.find(s => s.first === head.head && s.digest === binding);
    const current = await authority(cid, ctx);
    // Pre-Wave-3 heads have no summary proofs. Once this conversation
    // starts signing summaries, a missing or overwritten binding fails shut.
    return proof ? proof.epoch === current : !doc?.summaries?.length && (!doc?.epoch || doc.epoch === current);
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
    try {
      const epoch = await authority(cid, ctx);
      const conv = await harness.conversation(cid, ctx);
      if (!conv) return decline;
      const [view, agent, state, provider] = await Promise.all([
        conv.context(ctx), conv.agent(ctx), api.snapshot(TurnContextDoc, cid, ctx), api.snapshot(ProviderDoc, cid, ctx),
      ]);
      const ref = agent.model, model = ref && api.models.getModel(ref.provider, ref.modelId);
      if (!model || (state?.epoch && state.epoch !== epoch) || (view.head && !await authorizeBaseline(cid, view.head, ctx))) return decline;
      const cut = view.entries.findIndex(e => e.id === input.firstKept);
      if (cut !== input.entries.length || input.entries.some((e, i) => view.entries[i]?.id !== e.id)) return decline;
      if (!await o.admit(input, api, ctx)) return decline;
      const proof = digest([
        epoch, ref, model.api, model.baseUrl, agent.thinkingLevel, input.firstKept,
        input.entries.map(e => e.id), input.messages, input.instructions,
      ]);
      if (await api.memo("kulo.compaction.binding", proof, ctx) !== proof) return decline;
      const validate = async () => {
        ctx.abortSignal?.throwIfAborted();
        const [current, live] = await Promise.all([authority(cid, ctx), conv.agent(ctx)]);
        if (epoch !== current || live.model?.provider !== model.provider || live.model.modelId !== model.id ||
          live.thinkingLevel !== agent.thinkingLevel) throw new Error(CONTEXT_AUTHORITY_CHANGED);
      };
      const privacy = await privateRange(input, api, ctx);
      const scrubbed = scrubHealthToolDataForCompaction(input.messages, { entries: input.entries, privateIds: privacy.privateIds });
      const projected = sanitize(stripImageDataForCompaction(scrubbed));
      const instructions = input.instructions && redact(input.instructions);
      const rewritten = privacy.privateIds.size || privacy.openFrom != null || projected.changed || scrubbed !== input.messages
        || instructions !== input.instructions;
      const messages = projected.value;
      const rawReserve = agent.compaction?.modelOverrides?.[model.provider + "/" + model.id]?.reserveTokens
        ?? agent.compaction?.reserveTokens ?? o.getReserveTokens();
      const reserve = clampCompactionConfigForWindow({ ...DEFAULT_COMPACTION_CONFIG, reserveTokens: rawReserve }, model.contextWindow).reserveTokens;
      const limit = Math.max(1, model.contextWindow - reserve);
      const suffix = tokens(view.contributions.slice(cut).flat());
      if (suffix + 64 >= limit) {
        console.warn("[KuloCompaction] retained suffix exceeds context window", +cid);
        return decline;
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

      const facts = checkpointFacts(messages);
      let budget = Math.max(1, limit - 1024), failure: "overflow" | "media" | undefined;
      let summary: string | undefined, allowAudit = false;
      for (let slot = 0; slot < 2; slot++) {
        await validate();
        const candidate = compactionCandidate(messages.filter(m => m.role !== "system"), budget, failure);
        if (tokens(candidate.messages) > budget) break;
        try {
          if (slot === 0 && share && candidate.stage === "H0") {
            // Shared requests have no replayable child task. Consume the
            // slot before dispatch so a crash cannot re-use the attempt.
            const nonce = randomUUID();
            if (await api.memo("kulo.compaction.slot.0", nonce, ctx) !== nonce) return decline;
            summary = await sharedSummary(api, ctx, harness, model, agent, share,
              instructions || DEFAULT_COMPACTION_FOCUS_INSTRUCTIONS, reserve, validate);
          } else {
            const result = await isolated.summarize({ ...input, messages: candidate.messages, entries: [], instructions }, api, ctx, epoch, slot);
            if (result.kind !== "summary") return decline;
            summary = result.summary;
          }
          allowAudit = slot === 0;
          break;
        } catch (error) {
          const kind = failureKind(error instanceof Error ? error.message : "");
          if (!kind || ctx.abortSignal?.aborted) return decline;
          if (kind === "overflow") budget = Math.max(1, Math.floor(tokens(candidate.messages) / 2));
          failure = kind === "tool" ? undefined : kind;
        }
      }
      await validate();
      const base = summary ? redact(summary) : "Emergency checkpoint. Earlier details are incomplete. Verify missing facts before acting.";
      // Even an optional local audit spends a slot. Do not run it after a
      // fallback, nor run it again on recovery of a completed summary task.
      const audit: Audit | undefined = allowAudit && o.audit ? async args => {
        const nonce = randomUUID();
        if (await api.memo("kulo.compaction.slot.1", nonce, ctx) !== nonce) return undefined;
        await validate();
        return o.audit!(args);
      } : undefined;
      const completed = o.redact(await completeCheckpoint(base, facts, validate, audit, ctx.abortSignal, limit - suffix - 64));
      if (!completed || o.isKnownSecret(completed)) return decline;
      await validate();
      const stored = await harness.commit(async tx => {
        if (epoch !== authorityEpoch(await contextAuthorityStampInTx(tx, +cid), o.mcpAuthority())) return false;
        const doc = await tx.doc(TurnContextDoc, cid);
        const wrapped = "The conversation history before this point was compacted into the following summary:\n\n<summary>\n" + completed + "\n</summary>";
        doc.summaries = [{ first: +input.firstKept, digest: digest(wrapped), epoch }, ...(doc.summaries ?? []).slice(0, 7)];
        return true;
      }, ctx);
      return stored ? { kind: "summary", summary: completed } : decline;
    } catch {
      if (!ctx.abortSignal?.aborted) o.onDeclined(+cid);
      return decline;
    }
  }
  return { beforeCompact, task: isolated.task, guardBaseline, authorizeBaseline };
}
