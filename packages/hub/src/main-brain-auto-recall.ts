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
import { isChitchatRecallQuery, type BuiltinMemoryRecallHit } from "./builtin-memory-store.js";
import { resolveMainBrainMemoryCaller } from "./main-brain-memory-bridge.js";
import { SettingsAssistantDoc, isActiveSettingsConversation } from "./settings-doc.js";
import { AUTO_RECALL_MS, withinRecallBudget } from "./auto-recall-budget.js";
import { asksAboutHistory } from "./history-relevance.js";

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

export interface MainBrainTurnContextInput { conversationId: number; topicId: string; inputEntryIds: readonly number[] }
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
    { openTag: RECALLED_MEMORY_OPEN, redact },
  );
}

/**
 * Creates the `getTurnContext` hook for `MainBrainAcpRunner`. Never throws; returns `undefined` when built-in memory
 * is inactive, the turn has no real user input, the query is chitchat, nothing new is found, or the budget elapses.
 */
export function createMainBrainAutoRecall(d: MainBrainAutoRecallDeps): (input: MainBrainTurnContextInput) => Promise<string | undefined> {
  const redact = d.redact ?? ((t: string) => t);
  const builtinTimeoutMs = d.timeoutMs ?? MAIN_BRAIN_AUTO_RECALL.timeoutMs;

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
    const evidence = input.inputEntryIds.length === 1 && bm.history
      ? (bm.rawRag?.isEnabled() && asksAboutHistory(query)
        ? await withinRecallBudget(evExpired => bm.history!.evidence(cid, input.inputEntryIds[0]!, query, evExpired, BG), 800)
        : await bm.history.evidence(cid, input.inputEntryIds[0]!, query, expired, BG))
      : undefined;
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

  return async (input) => {
    if (!d.builtinMemory.isEffectiveActive()) return undefined;
    return withinRecallBudget(expired => runBuiltin(input, expired), builtinTimeoutMs).catch(() => undefined);
  };
}
