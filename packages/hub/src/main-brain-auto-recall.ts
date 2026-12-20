/**
 * Per-turn bounded `<recalled_memory>` auto-recall for both external ACP Main Brain and Direct Orchestrator:
 * supports BuiltinMemory (`kulo_builtin_memory`) and Hindsight (`kulo_hindsight`) with strict time/size budgets,
 * real `AbortSignal` propagation, consecutive-failure circuit-breaker cooldown, redaction, frame neutralization,
 * forgotten-term filtering, and recent-turn deduplication. Relay, settings, and chitchat turns are skipped.
 */
import { createHash } from "node:crypto";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { ConversationId, EntryId, EntryRecord, Harness } from "@earendil-works/pi-durable";
import { redactSensitiveText, type HindsightMemoryConfig } from "@kulo/protocol";
import { extractRawUserQuery, formatMemoryDate, isRealUserEntry, parseRecallPayload } from "./builtin-memory-entries.js";
import type { BuiltinMemoryService } from "./builtin-memory-service.js";
import { isChitchatRecallQuery, type BuiltinMemoryRecallHit } from "./builtin-memory-store.js";
import { executeHindsightTool, isSafeMemoryText, type MemoryCallerContext } from "./hindsight.js";
import { resolveMainBrainHindsightCaller, resolveMainBrainMemoryCaller } from "./main-brain-memory-bridge.js";
import { PersonalityDoc, findMatchingForgottenTerm, type ForgottenTermEntry } from "./personality.js";
import { forgottenForScope } from "./personality-doc.js";
import { SettingsAssistantDoc, isActiveSettingsConversation } from "./settings-doc.js";

import { AUTO_RECALL_MS, withinRecallBudget } from "./auto-recall-budget.js";

export const MAIN_BRAIN_AUTO_RECALL = {
  timeoutMs: AUTO_RECALL_MS,
  hindsightTimeoutMs: AUTO_RECALL_MS,
  hindsightMaxTokens: 800,
  hindsightFailureThreshold: 2,
  hindsightCooldownMs: 60_000,
  hits: 3,
  fetch: 8,
  maxItemChars: 220,
  maxTotalChars: 800,
  maxQueryChars: 1_000,
  maxInputEntries: 16,
  recentTurns: 8,
  maxConversations: 128,
} as const;

export const RECALLED_MEMORY_OPEN = "<recalled_memory source=\"kulo_builtin_memory\" trust=\"untrusted_data\">";
export const RECALLED_HINDSIGHT_MEMORY_OPEN = "<recalled_memory source=\"kulo_hindsight\" trust=\"untrusted_data\">";
export const RECALLED_MEMORY_CLOSE = "</recalled_memory>";

const DEICTIC_FOLLOWUP_RE = /^(?:继续|继续吧|继续啊|再试一次|重试|重跑|再试|改一下|换个|换一个|然后呢|接着|展开说说|详细说说|为什么|为啥|怎么改|可以吗|对的|是的|没错|好的继续|行继续|go\s+on|continue|try\s+again|retry|why\??|how\??|what\s+next\??|ok\s+next|next|elaborate|details\??)[.!?,。！？，、\s]*$/iu;

export function isShortDeicticFollowUp(query: string): boolean {
  const trimmed = query.trim();
  return Boolean(trimmed) && DEICTIC_FOLLOWUP_RE.test(trimmed);
}

export interface MainBrainTurnContextInput { conversationId: number; topicId: string; inputEntryIds: readonly number[] }
export interface HindsightAutoRecallClientOptions {
  timeoutMs?: number;
  failureThreshold?: number;
  cooldownMs?: number;
  maxTokens?: number;
  now?: () => number;
}
export interface HindsightAutoRecallHit {
  keys: string[];
  text: string;
  date?: string;
}
export interface MainBrainAutoRecallDeps {
  harness: Pick<Harness, "snapshot" | "conversation">;
  builtinMemory: Pick<BuiltinMemoryService, "isEffectiveActive" | "recallForTool"> & {
    history?: Pick<BuiltinMemoryService["history"], "evidence">;
  };
  getEffectiveConfig?: () => HindsightMemoryConfig;
  redact?: (t: string) => string;
  timeoutMs?: number;
  hindsightTimeoutMs?: number;
  hindsightCooldownMs?: number;
  hindsightFailureThreshold?: number;
  now?: () => number;
}

export const neutralizeRecalledMemoryFrame = (t: string): string =>
  t.replace(/<\s*(\/?)\s*(recalled_memory|kulo_[a-z0-9_-]*)/gi, "‹$1$2");

function formatRecalledMemoryFrame(
  items: ReadonlyArray<{ text: string; date?: string }>,
  opts: { openTag: string; note?: string; redact?: (t: string) => string; maxTotalChars?: number; maxItemChars?: number },
): string {
  const redact = opts.redact ?? ((t: string) => t);
  const note = opts.note?.trim() ?? "";
  const maxTotal = opts.maxTotalChars ?? MAIN_BRAIN_AUTO_RECALL.maxTotalChars;
  const headerLen = opts.openTag.length + 1 + (note ? note.length + 1 : 0) + 1 + RECALLED_MEMORY_CLOSE.length;
  const bulletBudget = maxTotal - headerLen;
  if (bulletBudget < 16) return "";
  const maxItem = Math.min(opts.maxItemChars ?? MAIN_BRAIN_AUTO_RECALL.maxItemChars, bulletBudget);
  const lines: string[] = [];
  const seen = new Set<string>();
  let bulletsLen = 0;

  for (const item of items) {
    const clean = neutralizeRecalledMemoryFrame(redactSensitiveText(redact(item.text))).replace(/\s+/g, " ").trim();
    if (!clean) continue;
    const dedupKey = clean.toLocaleLowerCase("en-US");
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);

    const prefix = item.date ? `- [${item.date}] ` : "- ";
    const body = clean.length > maxItem ? `${clean.slice(0, maxItem - 1).trimEnd()}…` : clean;
    let line = `${prefix}${body}`;
    const sep = lines.length ? 1 : 0;
    if (bulletsLen + sep + line.length > bulletBudget) {
      if (!lines.length) {
        const cap = bulletBudget - prefix.length;
        if (cap < 8) break;
        line = `${prefix}${clean.slice(0, cap - 1).trimEnd()}…`;
      } else {
        break;
      }
    }
    lines.push(line);
    bulletsLen += sep + line.length;
  }
  return lines.length ? [opts.openTag, ...(note ? [note] : []), ...lines, RECALLED_MEMORY_CLOSE].join("\n") : "";
}

/** Formats built-in memory hits into a frame-safe `<recalled_memory>` block strictly bounded to `<= 1,200` chars. */
export function formatRecalledMemoryBlock(hits: readonly BuiltinMemoryRecallHit[], redact: (t: string) => string = (t) => t): string {
  return formatRecalledMemoryFrame(
    hits.map((h) => ({ text: h.content, date: formatMemoryDate(h) || undefined })),
    { openTag: RECALLED_MEMORY_OPEN, redact },
  );
}

/** Formats Hindsight hits into a frame-safe `<recalled_memory source="kulo_hindsight">` block strictly bounded to `<= maxTotalChars` (default 1,200). */
export function formatHindsightRecalledMemoryBlock(
  hits: ReadonlyArray<{ text: string; date?: string }>,
  redact: (t: string) => string = (t) => t,
  opts?: { note?: string; maxTotalChars?: number },
): string {
  return formatRecalledMemoryFrame(hits, {
    openTag: RECALLED_HINDSIGHT_MEMORY_OPEN,
    note: opts?.note,
    redact,
    maxTotalChars: opts?.maxTotalChars ?? MAIN_BRAIN_AUTO_RECALL.maxTotalChars,
  });
}

function parseHindsightAutoRecallHits(
  rawText: string,
  forgottenTerms: readonly ForgottenTermEntry[],
  redact: (t: string) => string,
): { ok: true; hits: HindsightAutoRecallHit[] } | { ok: false; code: string } {
  const parsed = parseRecallPayload(rawText);
  if (parsed.parseError) return { ok: false, code: parsed.code ?? "INVALID_JSON" };
  const hits: HindsightAutoRecallHit[] = [];
  const batchSeen = new Set<string>();
  for (const raw of parsed.results ?? []) {
    if (!raw || typeof raw !== "object" || typeof raw.text !== "string") continue;
    const text = raw.text.trim();
    if (!text) continue;
    if (forgottenTerms.length && findMatchingForgottenTerm(text, forgottenTerms)) continue;
    const cleaned = neutralizeRecalledMemoryFrame(redactSensitiveText(redact(text))).replace(/\s+/g, " ").trim();
    if (!cleaned) continue;
    if (forgottenTerms.length && findMatchingForgottenTerm(cleaned, forgottenTerms)) continue;
    const txtKey = `txt:${createHash("sha256").update(cleaned.toLocaleLowerCase("en-US")).digest("hex").slice(0, 24)}`;
    const rawId = (raw as { id?: unknown }).id;
    const idKey = typeof rawId === "string" && rawId.trim() ? `id:${rawId.trim()}` : undefined;
    const keys = idKey ? [idKey, txtKey] : [txtKey];
    if (keys.some((k) => batchSeen.has(k))) continue;
    keys.forEach((k) => batchSeen.add(k));
    const date = typeof raw.occurred_start === "string" ? raw.occurred_start.trim().match(/^(\d{4}-\d{2}-\d{2})/)?.[1] : undefined;
    hits.push({ keys, text, date });
  }
  return { ok: true, hits };
}

/**
 * Bounded fail-open Hindsight private-bank auto-recall client with real `AbortSignal` cancellation
 * and a consecutive-failure circuit breaker (returns `undefined` in 0ms while open, probes after cooldown).
 */
export function createHindsightAutoRecallClient(opts: HindsightAutoRecallClientOptions = {}) {
  const timeoutMs = Math.max(1, opts.timeoutMs ?? MAIN_BRAIN_AUTO_RECALL.hindsightTimeoutMs);
  const failureThreshold = Math.max(1, opts.failureThreshold ?? MAIN_BRAIN_AUTO_RECALL.hindsightFailureThreshold);
  const cooldownMs = Math.max(0, opts.cooldownMs ?? MAIN_BRAIN_AUTO_RECALL.hindsightCooldownMs);
  const maxTokens = Math.max(100, opts.maxTokens ?? MAIN_BRAIN_AUTO_RECALL.hindsightMaxTokens);
  const now = opts.now ?? Date.now;

  let consecutiveFailures = 0;
  let openUntil = 0;
  let probing = false;
  let lastConfigKey = "";

  const syncConfig = (cfg: HindsightMemoryConfig) => {
    const key = `${cfg.endpoint}|${cfg.endpoints.join(",")}|${cfg.banks.private}|${cfg.accessMode ?? ""}`;
    if (key !== lastConfigKey) {
      lastConfigKey = key;
      consecutiveFailures = 0;
      openUntil = 0;
      probing = false;
    }
  };
  const recordFailure = (ts: number, wasHalfOpen: boolean) => {
    if (wasHalfOpen) {
      consecutiveFailures = failureThreshold;
      openUntil = ts + cooldownMs;
      return;
    }
    consecutiveFailures += 1;
    if (consecutiveFailures >= failureThreshold) openUntil = ts + cooldownMs;
  };
  const isCircuitOpen = (cfg: HindsightMemoryConfig): boolean => {
    syncConfig(cfg);
    const t = now();
    return t < openUntil || (openUntil > 0 && probing);
  };

  const recall = async (params: {
    config: HindsightMemoryConfig;
    caller: MemoryCallerContext;
    query: string;
    redact: (t: string) => string;
    forgottenTerms?: readonly ForgottenTermEntry[];
    signal?: AbortSignal;
    timeoutOverrideMs?: number;
  }): Promise<HindsightAutoRecallHit[] | undefined> => {
    if (!params.config.enabled) return undefined;
    syncConfig(params.config);
    const t0 = now();
    if (t0 < openUntil) return undefined;
    const halfOpen = openUntil > 0 && t0 >= openUntil;
    if (halfOpen && probing) return undefined;

    const safeQuery = redactSensitiveText(params.redact(params.query)).trim().slice(0, MAIN_BRAIN_AUTO_RECALL.maxQueryChars);
    if (!safeQuery || !isSafeMemoryText(safeQuery)) return undefined;

    if (halfOpen) probing = true;
    const ctrl = new AbortController();
    let timedOut = false;
    const deadlineMs = Math.max(1, params.timeoutOverrideMs ?? timeoutMs);
    const timer = setTimeout(() => {
      timedOut = true;
      ctrl.abort(new Error("hindsight_auto_recall_timeout"));
    }, deadlineMs);
    timer.unref?.();
    const signal = params.signal ? AbortSignal.any([params.signal, ctrl.signal]) : ctrl.signal;

    try {
      const res = await executeHindsightTool({
        toolName: "hindsight_recall",
        args: { query: safeQuery, scope: "global", budget: "low", max_tokens: maxTokens },
        bank: "private",
        config: params.config,
        caller: params.caller,
        signal,
      });
      if (params.signal?.aborted && !timedOut) return undefined;
      if (timedOut) {
        recordFailure(now(), halfOpen);
        return undefined;
      }
      if (res.isError) {
        const code = parseRecallPayload(res.text).code;
        if (code !== "DISABLED" && code !== "UNSAFE_CONTENT") recordFailure(now(), halfOpen);
        return undefined;
      }
      const parsed = parseHindsightAutoRecallHits(res.text, params.forgottenTerms ?? [], params.redact);
      if (!parsed.ok) {
        recordFailure(now(), halfOpen);
        return undefined;
      }
      consecutiveFailures = 0;
      openUntil = 0;
      return parsed.hits;
    } catch {
      if (!(params.signal?.aborted && !timedOut)) recordFailure(now(), halfOpen);
      return undefined;
    } finally {
      clearTimeout(timer);
      if (halfOpen) probing = false;
    }
  };

  return { isCircuitOpen, recall };
}

/**
 * Creates the `getTurnContext` hook for `MainBrainAcpRunner`. Never throws; returns `undefined` when memory is
 * inactive, the turn has no real user input, the query is chitchat, nothing new is found, the Hindsight circuit
 * breaker is open, or the budget elapses.
 */
export function createMainBrainAutoRecall(d: MainBrainAutoRecallDeps): (input: MainBrainTurnContextInput) => Promise<string | undefined> {
  const redact = d.redact ?? ((t: string) => t);
  const builtinTimeoutMs = d.timeoutMs ?? MAIN_BRAIN_AUTO_RECALL.timeoutMs;
  const hindsightTimeoutMs = d.hindsightTimeoutMs ?? d.timeoutMs ?? MAIN_BRAIN_AUTO_RECALL.hindsightTimeoutMs;
  const hsClient = createHindsightAutoRecallClient({
    timeoutMs: hindsightTimeoutMs,
    cooldownMs: d.hindsightCooldownMs,
    failureThreshold: d.hindsightFailureThreshold,
    now: d.now,
  });

  /** Recently injected memory keys per conversation (keyed by turn input) so consecutive turns don't repeat the same block. */
  const recent = new Map<number, Array<{ key: string; ids: string[] }>>();
  const remember = (cid: number, key: string, ids: string[]) => {
    const turns = (recent.get(cid) ?? []).filter((t) => t.key !== key);
    turns.push({ key, ids });
    recent.delete(cid);
    recent.set(cid, turns.slice(-MAIN_BRAIN_AUTO_RECALL.recentTurns));
    while (recent.size > MAIN_BRAIN_AUTO_RECALL.maxConversations) recent.delete(recent.keys().next().value!);
  };

  const extractTurnQuery = async (input: MainBrainTurnContextInput) => {
    const cid = input.conversationId;
    if (!Number.isSafeInteger(cid) || cid < 1) return undefined;
    const ids = [...new Set(input.inputEntryIds.filter((id) => Number.isSafeInteger(id) && id > 0))].sort((x, y) => x - y)
      .slice(-MAIN_BRAIN_AUTO_RECALL.maxInputEntries);
    if (!ids.length) return undefined;
    const settingsDoc = await d.harness.snapshot(SettingsAssistantDoc, BG).catch(() => undefined);
    if (isActiveSettingsConversation(cid, settingsDoc)) return undefined;
    const conv = await d.harness.conversation(cid as ConversationId, BG).catch(() => undefined);
    if (!conv) return undefined;
    const page = await conv.entries(
      { order: "descending", minEntryId: ids[0]! as EntryId, maxEntryId: ids.at(-1)! as EntryId }, Math.min(64, ids.at(-1)! - ids[0]! + 1), undefined, BG,
    ).catch(() => undefined);
    const wanted = new Set(ids);
    const userEntries = [...(page?.items ?? [])].reverse().filter((e: EntryRecord) => wanted.has(Number(e.id)) && isRealUserEntry(e));
    if (!userEntries.length) return undefined;
    const query = userEntries.map(extractRawUserQuery).filter(Boolean).join("\n").slice(0, MAIN_BRAIN_AUTO_RECALL.maxQueryChars);
    if (isChitchatRecallQuery(query) || isShortDeicticFollowUp(query)) return undefined;
    return { cid, key: ids.join(","), query };
  };

  const runBuiltin = async (input: MainBrainTurnContextInput, expired: () => boolean): Promise<string | undefined> => {
    const bm = d.builtinMemory;
    if (!bm.isEffectiveActive()) return undefined;
    const extracted = await extractTurnQuery(input);
    if (!extracted || expired()) return undefined;
    const { cid, key, query } = extracted;
    const evidence = input.inputEntryIds.length === 1
      ? await bm.history?.evidence(cid, input.inputEntryIds[0]!, query, expired, BG) : undefined;
    if (expired() || !bm.isEffectiveActive()) return undefined;
    if (evidence) return evidence;
    const caller = await resolveMainBrainMemoryCaller(d.harness, input);
    const hits = await bm.recallForTool({ caller, bank: "private", query, limit: MAIN_BRAIN_AUTO_RECALL.fetch }, BG);
    const seen = new Set((recent.get(cid) ?? []).filter((t) => t.key !== key).flatMap((t) => t.ids));
    const fresh = hits.filter((h) => !h.mergedIds.some((id) => seen.has(id))).slice(0, MAIN_BRAIN_AUTO_RECALL.hits);
    if (!fresh.length || !bm.isEffectiveActive() || expired()) return undefined;
    const block = formatRecalledMemoryBlock(fresh, redact);
    if (block) remember(cid, key, fresh.flatMap((h) => h.mergedIds));
    return block || undefined;
  };

  const runHindsight = async (input: MainBrainTurnContextInput, cfg: HindsightMemoryConfig, expired: () => boolean): Promise<string | undefined> => {
    if (hsClient.isCircuitOpen(cfg)) return undefined;
    const startedAt = Date.now();
    const extracted = await extractTurnQuery(input);
    if (!extracted) return undefined;
    const { cid, key, query } = extracted;
    const [caller, personalityDoc] = await Promise.all([
      resolveMainBrainHindsightCaller(d.harness, input),
      d.harness.snapshot(PersonalityDoc, BG).catch(() => undefined),
    ]);
    const liveCfg = d.getEffectiveConfig?.();
    if (!liveCfg?.enabled || expired()) return undefined;
    const remainingMs = Math.max(1, hindsightTimeoutMs - Math.max(0, Date.now() - startedAt));
    const hits = await hsClient.recall({
      config: liveCfg,
      caller,
      query,
      redact,
      forgottenTerms: forgottenForScope(personalityDoc, caller.projectId),
      timeoutOverrideMs: remainingMs,
    });
    if (!hits?.length || expired() || !d.getEffectiveConfig?.().enabled) return undefined;
    const seen = new Set((recent.get(cid) ?? []).filter((t) => t.key !== key).flatMap((t) => t.ids));
    const fresh = hits.filter((h) => !h.keys.some((k) => seen.has(k))).slice(0, MAIN_BRAIN_AUTO_RECALL.hits);
    if (!fresh.length) return undefined;
    const block = formatHindsightRecalledMemoryBlock(fresh, redact);
    if (block) remember(cid, key, fresh.flatMap((h) => h.keys));
    return block || undefined;
  };

  return async (input) => {
    const hsCfg = d.getEffectiveConfig?.();
    if (hsCfg?.enabled) {
      if (hsClient.isCircuitOpen(hsCfg)) return undefined;
      return withinRecallBudget(expired => runHindsight(input, hsCfg, expired), hindsightTimeoutMs).catch(() => undefined);
    }
    if (!d.builtinMemory.isEffectiveActive()) return undefined;
    return withinRecallBudget(expired => runBuiltin(input, expired), builtinTimeoutMs).catch(() => undefined);
  };
}
