/**
 * Per-turn bounded `<recalled_memory>` auto-recall for external ACP Main Brain:
 * uses BuiltinMemory (`kulo_builtin_memory`) with strict time/size budgets, redaction,
 * frame neutralization, and recent-turn deduplication. Relay, settings, and chitchat turns are skipped.
 */
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { ConversationId, EntryId, EntryRecord, Harness } from "@earendil-works/pi-durable";
import { redactSensitiveText } from "@kulo/protocol";
import { extractRawUserQuery, formatMemoryDate, isRealUserEntry } from "./builtin-memory-entries.js";
import type { BuiltinMemoryService } from "./builtin-memory-service.js";
import type { BuiltinMemoryRecallHit } from "./builtin-memory-store.js";
import { shouldSkipAutoRecall } from "./memory-text-tokens.js";
import { resolveMainBrainMemoryCaller } from "./main-brain-memory-bridge.js";
import { SettingsAssistantDoc, isActiveSettingsConversation } from "./settings-doc.js";
import { AUTO_RECALL_MS, autoRecallPlan, RAW_RAG_EMBED_RECALL_MS, withinRecallBudget } from "./auto-recall-budget.js";
import { observeLookup, recallFailure, type MainBrainTurnContextInput, type RecallObservation } from "./recall-observation.js";
import { asksAboutHistory } from "./history-relevance.js";
import { oldPreferenceValues, outdatedSummary } from "./preference-replay.js";
import { KuloStateDoc } from "./state.js";
import { BuiltinMemoryDoc } from "./summary-source-doc.js";
import { nativeMemoryScope } from "./native-memory-scope.js";
import { isScopedWorkspace } from "./workspace-context.js";

export const MAIN_BRAIN_AUTO_RECALL = {
  timeoutMs: AUTO_RECALL_MS,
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
export const RECALLED_MEMORY_CLOSE = "</recalled_memory>";

const DEICTIC_FOLLOWUP_RE = /^(?:继续|继续吧|继续啊|再试一次|重试|重跑|再试|改一下|换个|换一个|然后呢|接着|展开说说|详细说说|为什么|为啥|怎么改|可以吗|对的|是的|没错|好的继续|行继续|go\s+on|continue|try\s+again|retry|why\??|how\??|what\s+next\??|ok\s+next|next|elaborate|details\??)[.!?,。！？，、\s]*$/iu;

export function isShortDeicticFollowUp(query: string): boolean {
  const trimmed = query.trim();
  return Boolean(trimmed) && DEICTIC_FOLLOWUP_RE.test(trimmed);
}

export interface MainBrainAutoRecallDeps {
  harness: Pick<Harness, "snapshot" | "conversation">;
  builtinMemory: Pick<BuiltinMemoryService, "isEffectiveActive" | "recallForTool"> & {
    history?: Pick<BuiltinMemoryService["history"], "evidence">;
    rawRag?: Pick<BuiltinMemoryService["rawRag"], "isEnabled">;
  };
  redact?: (t: string) => string;
  timeoutMs?: number;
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

/** Formats built-in memory hits into a frame-safe `<recalled_memory>` block strictly bounded to `<= 800` chars. */
export function formatRecalledMemoryBlock(hits: readonly BuiltinMemoryRecallHit[], redact: (t: string) => string = (t) => t): string {
  return formatRecalledMemoryFrame(
    hits.map((h) => ({ text: h.content, date: formatMemoryDate(h) || undefined })),
    {
      openTag: RECALLED_MEMORY_OPEN,
      note: "Partial preview of L2 summaries (not exhaustive; prefer verbatim history on conflict — verify exact dates/counts/speaker via history_search/read; abstain on mismatch).",
      redact,
    },
  );
}

/**
 * Creates the `getTurnContext` hook for `MainBrainAcpRunner`. Never throws; returns `undefined` when built-in memory
 * is inactive, the turn has no real user input, the query is chitchat, nothing new is found, or the budget elapses.
 */
export function createMainBrainAutoRecall(d: MainBrainAutoRecallDeps): (input: MainBrainTurnContextInput) => Promise<string | undefined> {
  const redact = d.redact ?? ((t: string) => t);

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
    if (shouldSkipAutoRecall(query) || isShortDeicticFollowUp(query)) return undefined;
    return { cid, key: ids.join(","), query };
  };

  const runBuiltin = async (
    input: MainBrainTurnContextInput,
    extracted: NonNullable<Awaited<ReturnType<typeof extractTurnQuery>>>,
    plan: ReturnType<typeof autoRecallPlan>,
    expired: () => boolean,
    startedAt: number,
    totalBudgetMs: number,
    recall: RecallObservation,
  ) => {
    const bm = d.builtinMemory;
    const { cid, key, query } = extracted;
    if (!bm.isEffectiveActive() || isScopedWorkspace(await d.harness.snapshot(KuloStateDoc, BG), cid)) return;
    const initialScope = await nativeMemoryScope(d.harness, BG);
    if (expired() || !bm.isEffectiveActive()) return;

    const { requested, history, semantic } = plan;
    const preview = (history || input.visibleEntryIds) && input.inputEntryIds.length === 1 && bm.history;
    // Reserve time to re-check scope after either lookup has produced a result.
    const lookupBudget = preview ? Math.max(1, totalBudgetMs - 15) : totalBudgetMs;
    const evBudget = semantic && !requested ? Math.min(1_000, lookupBudget) : lookupBudget;
    const evidenceLookup = preview
      ? observeLookup(recall, "history",
        (evExpired, omit) => preview.evidence(cid, input.inputEntryIds[0]!, query, evExpired, BG, input.visibleEntryIds, omit),
        evBudget,
        startedAt,
      ).catch(() => undefined)
      : undefined;

    const fetchDurable = async (overBudget: () => boolean) => {
      const caller = await resolveMainBrainMemoryCaller(d.harness, input);
      if (overBudget() || !bm.isEffectiveActive()) return;
      return bm.recallForTool({
        caller, bank: "private", query, limit: MAIN_BRAIN_AUTO_RECALL.fetch,
        embedTimeoutMs: semantic ? RAW_RAG_EMBED_RECALL_MS : 0,
        rerankTimeoutMs: semantic ? 400 : 0,
        rerankMinScore: asksAboutHistory(query) ? undefined : 0.15,
      }, BG);
    };
    const [evidence, hits] = await Promise.all([
      evidenceLookup,
      requested ? undefined : observeLookup(recall, "memory", fetchDurable, lookupBudget, startedAt).catch(() => undefined),
    ]);
    if (expired()) return;
    if (!bm.isEffectiveActive()) { recall.preparation = "withheld"; return; }
    let block = "", ids: string[] = [];
    if (hits?.length) {
      const prefs = (await d.harness.snapshot(BuiltinMemoryDoc, BG))?.preferences;
      const outdated = prefs?.entries.some(e => e.previous.length)
        ? oldPreferenceValues(prefs, await d.harness.snapshot(KuloStateDoc, BG), cid) : [];
      const seen = new Set((recent.get(cid) ?? []).filter((t) => t.key !== key).flatMap((t) => t.ids));
      const normEv = evidence ? evidence.replace(/\s+/g, " ").toLocaleLowerCase("en-US") : "";
      const fresh = hits.filter((h) => {
        if (h.mergedIds.some((id) => seen.has(id)) || outdatedSummary(h.content, outdated)) return false;
        if (!normEv) return true;
        const clean = h.content.replace(/\s+/g, " ").trim().toLocaleLowerCase("en-US");
        return Boolean(clean) && !normEv.includes(clean);
      }).slice(0, MAIN_BRAIN_AUTO_RECALL.hits);
      if (fresh.length) {
        block = formatRecalledMemoryBlock(fresh, redact);
        if (block) ids = fresh.flatMap((h) => h.mergedIds);
      }
    }
    const combined = [evidence, block].filter(Boolean).join("\n\n");
    if (!combined) return;
    if (!bm.isEffectiveActive() || expired() || initialScope !== await nativeMemoryScope(d.harness, BG)
      || isScopedWorkspace(await d.harness.snapshot(KuloStateDoc, BG), cid)) {
      recall.preparation = expired() ? "timeout" : "withheld";
      return;
    }
    return { combined, ids, history: !!evidence, memory: !!block };
  };

  return async (input) => {
    if (!d.builtinMemory.isEffectiveActive()) return undefined;
    const startedAt = Date.now();
    const recall: RecallObservation = {};
    try {
      const scan = await withinRecallBudget(
        async () => ({ query: await extractTurnQuery(input) }), d.timeoutMs ?? MAIN_BRAIN_AUTO_RECALL.timeoutMs, startedAt,
      );
      if (!scan) recall.preparation = "timeout";
      const extracted = scan?.query;
      if (!extracted) return;
      const plan = autoRecallPlan(extracted.query, Boolean(d.builtinMemory.rawRag?.isEnabled()));
      const timeoutMs = d.timeoutMs ?? plan.totalBudget;
      const completed = await withinRecallBudget(
        async expired => ({ result: await runBuiltin(input, extracted, plan, expired, startedAt, timeoutMs, recall) }),
        timeoutMs, startedAt,
      );
      if (!completed) recall.preparation = "timeout";
      const result = completed?.result;
      // Never mark an item seen if a late scope check prevented its delivery.
      if (result?.ids.length) remember(extracted.cid, extracted.key, result.ids);
      if (result?.history && recall.history !== "notice") recall.history = "prepared";
      if (result?.memory) recall.memory = "prepared";
      return result?.combined;
    } catch (error) {
      recall.preparation = recallFailure(error);
      return undefined;
    } finally {
      // A late lookup must not mutate the recorded outcome.
      if (Object.keys(recall).length) input.observeRecall?.({ ...recall });
    }
  };
}
