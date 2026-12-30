import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import {
  AssistantEntry, ROOT_CONVERSATION_ID, defineDoc, type ConversationId, type Cursor, type Harness, type JsonObject,
} from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { entryTimestamp } from "../hub-display-projection.js";
import { RelationshipReviewsDoc } from "../personality.js";
import { KuloStateDoc, isTicketUnfinished } from "../state.js";
import { oauthAccountBase } from "../subscription-accounts.js";
import type { HubRuntime } from "./hub-runtime.js";
import { asRecord, readNonEmptyString } from "./validation.js";

type TokenUsage = { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; totalTokens?: number };
type Counts = {
  totalTokens: number; turns: number; unreportedTurns: number;
  inputTokens: number; cacheReadTokens: number; cacheWriteTokens: number;
};
type BackgroundRow = Counts & { provider: string; model: string; connectionName?: string };

// Direct calls have no transcript. Keep daily counters only, never prompts or responses.
const BackgroundUsageDoc = defineDoc<{ days: Record<string, BackgroundRow[]> } & JsonObject>({
  kind: "kulo.background_usage", version: 1, scope: "session", initial: () => ({ days: {} }),
  checkpointWhen: (_v, _o, info) => info.deltasSinceBase >= 32,
});

function startOfRange(now: number, range: P.UsageStatsView["range"]) {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  if (range !== "today") d.setDate(d.getDate() - Number(range) + 1);
  return d.getTime();
}

const tokens = (n?: number) => typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : 0;

function count(u?: TokenUsage): Counts {
  const cacheReadTokens = tokens(u?.cacheRead), cacheWriteTokens = tokens(u?.cacheWrite);
  const inputTokens = tokens(u?.input) + cacheReadTokens + cacheWriteTokens;
  const totalTokens = tokens(u?.totalTokens) || inputTokens + tokens(u?.output);
  return { totalTokens, turns: 1, unreportedTurns: totalTokens ? 0 : 1, inputTokens, cacheReadTokens, cacheWriteTokens };
}

function merge(to: Counts, from: Counts) {
  to.totalTokens += from.totalTokens;
  to.turns += from.turns;
  to.unreportedTurns += from.unreportedTurns;
  to.inputTokens += from.inputTokens;
  to.cacheReadTokens += from.cacheReadTokens;
  to.cacheWriteTokens += from.cacheWriteTokens;
}

export function recordBackgroundUsage(
  harness: Harness, usage: TokenUsage & { provider: string; model: string }, connectionName?: string, now = Date.now(),
) {
  const { provider, model } = usage;
  const day = String(startOfRange(now, "today")), cutoff = startOfRange(now, "30");
  return harness.commit(async (tx) => {
    const { days } = await tx.doc(BackgroundUsageDoc);
    for (const key of Object.keys(days)) if (Number(key) < cutoff) delete days[key];
    const rows = days[day];
    const prior = rows?.find(r => r.provider === provider && r.model === model);
    if (prior) {
      merge(prior, count(usage));
      if (connectionName) prior.connectionName = connectionName;
    } else {
      const row = { provider, model, ...count(usage), ...(connectionName ? { connectionName } : {}) };
      if (rows) rows.push(row);
      else days[day] = [row];
    }
  }, BG);
}

export async function computeHubUsageStats(
  rt: HubRuntime, range: P.UsageStatsView["range"] = "today", ctx: Context = BG,
): Promise<P.UsageStatsView> {
  const fromMs = startOfRange(Date.now(), range);
  const [st, settingsIds, reviews, background] = await Promise.all([
    rt.harness.snapshot(KuloStateDoc, ctx), rt.settingsAssistant.conversationIds(), rt.harness.snapshot(RelationshipReviewsDoc, ctx),
    rt.harness.snapshot(BackgroundUsageDoc, ctx),
  ]);
  const cids = new Set<number>([Number(ROOT_CONVERSATION_ID), ...settingsIds, ...(reviews?.conversationIds ?? [])]);
  for (const t of Object.values(st?.topics ?? {})) cids.add(t.conversationId);
  for (const cid of Object.keys(st?.workspaceLanes ?? {})) cids.add(Number(cid));
  for (const tk of Object.values(st?.tickets ?? {})) if (tk.updatedAt >= fromMs || isTicketUnfinished(tk)) cids.add(tk.workerConversationId);
  for (const s of Object.values(st?.subagents ?? {})) if (s.updatedAt >= fromMs || s.state === "running" || s.state === "queued") cids.add(s.conversationId);
  for (const j of Object.values(st?.topicTitles ?? {})) if (j.conversationId !== undefined) cids.add(j.conversationId);

  const rows = new Map<string, P.UsageModelItem & Counts>();
  const names = new Map<string, Map<string, P.UsageModelItem[]>>();
  // Chat receipts have only the provider id. Use the last known display
  // name for that exact subscription, never the label of a sibling account.
  const days = Object.entries(background?.days ?? {}).filter(([day]) => Number(day) >= fromMs)
    .sort(([a], [b]) => Number(a) - Number(b));
  const subscriptionNames = new Map<string, string>();
  for (const [, items] of days) for (const row of items) {
    if (row.connectionName && row.connectionName !== row.provider && oauthAccountBase(row.provider)) {
      subscriptionNames.set(row.provider, row.connectionName);
    }
  }
  const disconnected = rt._rt.settingsStore.get().presentation.language?.startsWith("en") ? "Disconnected" : "已断开";
  const add = (
    source: "conversation" | "background", provider: string, model: string, usage: Counts,
    clientId?: string, label?: string, accountRef?: string,
  ) => {
    // An account switch on one client must not merge its histories. The private
    // account reference stays on the Hub, including for disconnected clients.
    const key = JSON.stringify([source, provider, clientId, accountRef, model]);
    const prior = rows.get(key);
    if (prior) return merge(prior, usage);
    const kind = P.parseMainBrainProviderId(provider);
    const vendor = oauthAccountBase(provider);
    const connectionName = kind ? label ?? P.externalClientDisplayName({ kind })
      : rt._rt.models.getProvider(provider)?.name || subscriptionNames.get(provider) || label
        || (vendor ? `${rt._rt.models.getProvider(vendor)?.name || vendor} (${disconnected})` : provider);
    const row = { source, provider, model, connectionId: clientId ?? provider, connectionName,
      turns: usage.turns, unreportedTurns: usage.unreportedTurns, totalTokens: usage.totalTokens, inputTokens: usage.inputTokens,
      cacheReadTokens: usage.cacheReadTokens, cacheWriteTokens: usage.cacheWriteTokens };
    rows.set(key, row);
    const identity = JSON.stringify([provider, accountRef, accountRef ? undefined : clientId]);
    const accounts = names.get(connectionName) ?? new Map<string, P.UsageModelItem[]>();
    const items = accounts.get(identity) ?? [];
    items.push(row);
    accounts.set(identity, items);
    names.set(connectionName, accounts);
  };
  for (const [, items] of days) {
    for (const row of items) add("background", row.provider, row.model, row, undefined, row.connectionName);
  }
  for (const cid of cids) {
    const conv = await rt.harness.conversation(cid as ConversationId, ctx);
    if (!conv) continue;
    let cursor: Cursor | undefined;
    do {
      const page = await conv.entries({ order: "descending" }, 200, cursor, ctx);
      let hasOlder = false, hasRecent = false;
      for (const e of page.items) {
        // A fork also returns its parent's entries. Bill each to its owner once.
        if (Number(e.conversationId) !== cid) continue;
        const ts = entryTimestamp(e);
        if (ts !== undefined && ts < fromMs) { hasOlder = true; continue; }
        if (ts !== undefined) hasRecent = true;
        if (!AssistantEntry.is(e)) continue;
        const msg = e.model?.[0];
        if (msg?.role !== "assistant") continue;
        const data = asRecord(e.data);
        const clientId = readNonEmptyString(data?.usageClientId);
        add("conversation", msg.provider || "", msg.model || "", count(msg.usage),
          clientId, readNonEmptyString(data?.usageClientLabel), readNonEmptyString(data?.usageAccountRef));
      }
      if (!page.items.length || (hasOlder && !hasRecent)) break;
      cursor = page.next;
    } while (cursor);
  }
  // Number only collisions. One account keeps its suffix across models, sources
  // and changes to the order of token totals, without exposing its reference.
  for (const [name, accounts] of names) {
    if (accounts.size < 2) continue;
    let suffix = 0;
    for (const id of [...accounts.keys()].sort()) {
      do { suffix += 1; } while (names.has(`${name} · ${suffix}`));
      for (const row of accounts.get(id)!) row.connectionName = `${name} · ${suffix}`;
    }
  }
  const models = [...rows.values()].sort((a, b) => b.totalTokens - a.totalTokens);
  let totalTokens = 0, turns = 0, backgroundTurns = 0, unreportedTurns = 0, input = 0, cacheRead = 0;
  for (const row of models) {
    totalTokens += row.totalTokens;
    turns += row.turns;
    unreportedTurns += row.unreportedTurns;
    if (row.source === "background") backgroundTurns += row.turns;
    input += row.inputTokens;
    cacheRead += row.cacheReadTokens;
    if (row.inputTokens) row.cacheHitRate = row.cacheReadTokens / row.inputTokens;
  }
  return { range, totalTokens, turns, backgroundTurns, unreportedTurns, ...(input ? { cacheHitRate: cacheRead / input } : {}), models };
}
