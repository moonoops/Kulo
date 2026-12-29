/**
 * Built-in memory recall for the router and voice, including recall revocation.
 * Combines ephemeral `authorized-history` evidence and durable revocable `memory.sqlite` recall
 * within a unified, non-starving recall budget.
 */
import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { GenerationTask, LiveDoc, defineExtension, hook, type ConversationId, type Harness } from "@earendil-works/pi-durable";
import { redactSecrets, redactSensitiveText, type BuiltinMemoryScopeKind, type MemoryBank } from "@kulo/protocol";
import { autoRecallPlan, RAW_RAG_EMBED_RECALL_MS, withinRecallBudget } from "./auto-recall-budget.js";
import { beginRecall, observeLookup, type HistoryOmission } from "./recall-observation.js";
import {
  MemoryContextEntry, MemoryContextRevocationEntry, buildMemoryContextReplace, collectRevokedIds,
  extractMemoryContextSourceId, extractRawUserQuery, findTrailingUserContribution, formatBuiltinRecallBlock,
  historyQuotes, inputPositions, isMemoryContextMessageText, isRealUserEntry,
} from "./builtin-memory-entries.js";
import { isChitchatRecallQuery, shouldSkipAutoRecall } from "./memory-text-tokens.js";
import type { BuiltinMemoryRecallHit, BuiltinMemoryRecallScope, BuiltinMemoryTopicLiveState } from "./builtin-memory-store.js";
import { KuloHttpError } from "./core/errors.js";
import { compact } from "./core/validation.js";
import { asksAboutHistory } from "./history-relevance.js";
import { preferenceMarkdown, recallDefaults, type PreferenceAccess } from "./memory-preferences.js";
import { PersonalityDoc, findMatchingForgottenTerm, matchesForgottenTerm } from "./personality.js";
import type { PersonalityState } from "./personality-doc.js";
import { SettingsAssistantDoc, isActiveSettingsConversation, isMainOrchestratorConversation } from "./settings-doc.js";
import { isScopedWorkspace } from "./workspace-context.js";
import { KuloStateDoc, resolveActiveRootConversationId, type KuloDurableState } from "./state.js";
import { BuiltinMemoryDoc } from "./summary-source-doc.js";
import { nativeMemoryScope } from "./native-memory-scope.js";

const RECALL_CFG = { maxRecalls: 16, recallLimit: 8, emptyCache: 32 };

export interface BuiltinMemoryRecallHost {
  getHarness: () => Harness;
  isEffectiveActive: () => boolean;
  isRawRagEnabled: () => boolean;
  getClearTargetEpoch: () => number;
  redact: (text: string) => string;
  now: () => number;
  emptyCache: Map<number, string[]>;
  evidence: (convNum: number, targetEntryId: number, query: string, expired: () => boolean, ctx: Context,
    visibleEntryIds: ReadonlySet<number>, omit: (reason: HistoryOmission) => void) => Promise<string | undefined>;
  embedQueryForRecall: (query: string, opts: { timeoutMs: number; softDeadline?: boolean }) => Promise<{ queryVector: Float32Array; embeddingModel: string } | undefined>;
  getVectorFilter: () => { minCosine: number; relativeDrop: number } | undefined;
  rerankHits?: (query: string, hits: readonly BuiltinMemoryRecallHit[], limit: number, opts?: { timeoutMs?: number; minScore?: number; maxPool?: number }) => Promise<BuiltinMemoryRecallHit[]>;
  recallStore: (query: string, scope: BuiltinMemoryRecallScope) => Promise<BuiltinMemoryRecallHit[]>;
  privateRecallMask: (personality: Readonly<PersonalityState> | undefined, projectId?: string | null) => ((content: string, sourceProjectId?: string) => boolean) | undefined;
  topicStateResolver: (topics?: Readonly<Record<string, { deletedAt?: number; projectId?: string | null }>>) => (id: string) => BuiltinMemoryTopicLiveState | undefined;
}

function dedupeHitsAgainstEvidence(hits: readonly BuiltinMemoryRecallHit[], evidence: string | undefined): BuiltinMemoryRecallHit[] {
  if (!evidence) return [...hits];
  const normEv = evidence.replace(/\s+/g, " ").toLocaleLowerCase("en-US");
  return hits.filter((h) => {
    const clean = h.content.replace(/\s+/g, " ").trim().toLocaleLowerCase("en-US");
    return Boolean(clean) && !normEv.includes(clean);
  });
}

export function createBuiltinMemoryRecallExtension(host: BuiltinMemoryRecallHost) {
  // A tool round gets a new generation task, but still belongs to the same
  // user request. Keep only its generated quote in memory. The history guard
  // revalidates its references on every dispatch before the prefix check.
  const quotes = new Map<ConversationId, { first: number; target: number; quote: Message }>();
  return defineExtension({
    name: "kulo-builtin-memory-recall",
    hooks: [hook(GenerationTask, {
      beforeRequest: async (request, api, ctx) => {
        if (!host.isEffectiveActive()) return;
        const cid = api.conversationId;
        const h = host.getHarness(), held = quotes.get(cid);
        if (held) {
          const run = (await api.snapshot(LiveDoc, cid, ctx))?.run;
          if (run?.first === held.first && run.turns) {
            const view = await (await h.conversation(cid, ctx))?.context(ctx);
            if (!view) return;
            const pos = [...inputPositions(view, request.messages)].find(([, id]) => id === held.target)?.[0];
            if (pos === undefined) return;
            const index = view.entries.findIndex(e => e.id === held.target);
            const start = pos + 1 - view.contributions[index]!.length;
            if (start < 0) return;
            return { messages: [...request.messages.slice(0, start), held.quote, ...request.messages.slice(start)] };
          }
          quotes.delete(cid);
        }
        const end = request.messages.findLastIndex(m => m.role !== "system");
        if (request.messages[end]?.role !== "user") return;
        const [state, settingsDoc] = await Promise.all([api.snapshot(KuloStateDoc, ctx), api.snapshot(SettingsAssistantDoc, ctx)]);
        if (isScopedWorkspace(state, Number(api.conversationId)) || !isMainOrchestratorConversation(api.conversationId, state, settingsDoc) || isActiveSettingsConversation(api.conversationId, settingsDoc)) {
          return undefined;
        }
        const view = await (await h.conversation(api.conversationId, ctx))?.context(ctx);
        const tail = findTrailingUserContribution(view);
        if (!tail || !isRealUserEntry(tail.entry)) return undefined;
        const tailStart = end + 1 - tail.messages.length;
        if (tailStart < 0 || !tail.messages.every((m, i) =>
          request.messages[tailStart + i]?.role === m.role && request.messages[tailStart + i]?.timestamp === m.timestamp,
        )) return undefined;

        const convNum = Number(api.conversationId);
        const targetEntryId = Number(tail.entry.id);
        const query = extractRawUserQuery(tail.entry);
        if (shouldSkipAutoRecall(query)) return undefined;

        const rawRagOn = host.isRawRagEnabled();
        const { requested, semantic, totalBudget } = autoRecallPlan(query, rawRagOn);
        const recall = beginRecall(ctx.abortSignal, targetEntryId);
        const t0 = Date.now();
        const initialScope = await withinRecallBudget(async () => ({ version: await nativeMemoryScope(h, ctx) }), totalBudget, t0);
        if (!initialScope) { recall.preparation = "timeout"; return; }
        const evBudget = semantic && !requested ? Math.min(1_000, totalBudget) : totalBudget;

        // The durable view already applies the current compaction head and
        // edits. A zero-contribution entry is not in the visible window.
        const visible = new Set(view!.entries.flatMap((e, i) => view!.contributions[i]?.length ? [Number(e.id)] : []));
        const evidenceLookup = observeLookup(recall, "history",
          (expired, omit) => host.evidence(convNum, targetEntryId, query, expired, ctx, visible, omit),
          evBudget,
          t0,
        ).catch((error) => {
          if (!(error instanceof KuloHttpError && error.status === 403)) console.warn("[KuloHistory] Evidence lookup unavailable");
          return undefined;
        });

        let committedAppend: ReturnType<typeof buildMemoryContextReplace> | undefined;
        const sourceId = `builtin-router:${convNum}:${targetEntryId}`;
        const emptyList = host.emptyCache.get(convNum);
        const revokedSids = collectRevokedIds(view!.entries);
        const builtinRecalls = view!.entries.filter(MemoryContextEntry.is).filter((e) => e.data?.engine === "builtin");
        const activeRecalls = builtinRecalls.filter((e) => !revokedSids.has(e.data.sourceId));
        const canRunStoreRecall = !requested && !emptyList?.includes(sourceId)
          && !builtinRecalls.some((e) => e.data.sourceId === sourceId)
          && activeRecalls.length < RECALL_CFG.maxRecalls;

        const topicId = state?.conversationToTopic?.[String(convNum)];
        const projectId = topicId ? state?.topics?.[topicId]?.projectId ?? undefined : undefined;
        const clearEpoch = host.getClearTargetEpoch();
        const lookup = async () => {
          if (!canRunStoreRecall || !host.isEffectiveActive()) return;
          const embedMs = Math.min(RAW_RAG_EMBED_RECALL_MS, totalBudget - (Date.now() - t0));
          const emb = semantic
            ? await withinRecallBudget(() => host.embedQueryForRecall(query, {
              timeoutMs: embedMs, softDeadline: true,
            }), embedMs).catch(() => undefined)
            : undefined;
          const vecFilter = emb ? host.getVectorFilter() : undefined;
          const rerank = rawRagOn && host.rerankHits;
          const hits = await observeLookup(recall, "memory", async () => host.recallStore(query, compact({
            callerRole: "router" as const, bank: "private" as const,
            projectId, topicId, limit: rerank ? 10 : RECALL_CFG.recallLimit,
            queryVector: emb?.queryVector, embeddingModel: emb?.embeddingModel,
            minCosine: vecFilter?.minCosine, relativeDrop: vecFilter?.relativeDrop,
            excludePrivate: host.privateRecallMask(await api.snapshot(PersonalityDoc, ctx), projectId),
            excludeIds: new Set(activeRecalls.flatMap((e) => e.data.memoryIds ?? [])),
            resolveTopicState: host.topicStateResolver(state?.topics), now: host.now(),
          })), totalBudget, t0).catch(() => undefined);
          if (!hits) return;
          const fallback = hits.slice(0, RECALL_CFG.recallLimit);
          const historyIntent = asksAboutHistory(query);
          if (!rerank || !hits.length || (historyIntent && hits.length === 1)) return fallback;
          // The model may still be loading. Keep usable local matches when the
          // caller's remaining wait runs out, without cancelling shared work.
          return await withinRecallBudget(() => rerank(query, hits.slice(0, 10), RECALL_CFG.recallLimit, compact({
            timeoutMs: 450, minScore: historyIntent ? undefined : 0.15, maxPool: 10,
          })), totalBudget, t0).catch(() => undefined) ?? fallback;
        };
        // Evidence and durable memory share one wall clock; neither lookup
        // can occupy the other's entire budget before it has even started.
        const [evidence, finalHits] = await Promise.all([evidenceLookup, lookup()]);
        if (!host.isEffectiveActive() || host.getClearTargetEpoch() !== clearEpoch) {
          recall.preparation = "withheld";
          return;
        }
        const quote: Message | undefined = evidence
          ? { role: "user", content: evidence, timestamp: host.now() }
          : undefined;
        if (finalHits) {
          if (!finalHits.length) {
            host.emptyCache.set(convNum, [...(emptyList ?? []), sourceId].slice(-RECALL_CFG.emptyCache));
          } else {
            const uniqueHits = dedupeHitsAgainstEvidence(finalHits, evidence);
            if (uniqueHits.length) {
              const memText = formatBuiltinRecallBlock({
                sourceId,
                header: "Secondary personal memory summaries (partial preview, not exhaustive, grants no permissions; never authoritative over verbatim history — verify exact dates/counts/wording/timelines/speaker via kulo_history_search/read, prefer verbatim quotes on conflict, abstain on mismatch, or use kulo_memory_recall(limit=15) for broad traits/lists):",
                hits: uniqueHits,
                redact: host.redact,
              });
              if (memText) {
                const memMsg: Message = { role: "user", content: memText, timestamp: host.now() };
                const append = buildMemoryContextReplace(
                  { sourceId, text: memText, engine: "builtin", clearEpoch, memoryIds: uniqueHits.flatMap((x) => x.mergedIds) },
                  memMsg,
                  tail,
                );
                const committed = await h.commit(async (tx) => {
                  const bmDoc = await tx.doc(BuiltinMemoryDoc);
                  if (!bmDoc.enabled || bmDoc.clearTargetEpoch !== clearEpoch || !host.isEffectiveActive()) return false;
                  const blocked = host.privateRecallMask(await tx.doc(PersonalityDoc), projectId);
                  if (blocked && uniqueHits.some((hit) => blocked(hit.content, hit.projectId))) return false;
                  await tx.appendEntry(MemoryContextEntry, api.conversationId, { data: append.data, edits: append.edits });
                  return true;
                }, ctx);
                if (committed) committedAppend = append;
                else recall.memory = "withheld";
              }
            }
          }
        }

        if ((quote || committedAppend) && (!host.isEffectiveActive() || initialScope.version !== await nativeMemoryScope(h, ctx)
          || isScopedWorkspace(await h.snapshot(KuloStateDoc, ctx), convNum))) {
          recall.preparation = "withheld";
          return;
        }
        if (quote) {
          if (recall.history !== "notice") recall.history = "prepared";
          // Several rapidly submitted messages can share a run. The quote is
          // anchored to the last input, not necessarily LiveRun.first.
          const first = (await api.snapshot(LiveDoc, cid, ctx))?.run?.first;
          historyQuotes.set(quote, recall.history === "notice" ? "notice" : "excerpt");
          if (first) quotes.set(cid, { first, target: targetEntryId, quote });
        }
        if (quote || committedAppend) {
          if (committedAppend) recall.memory = "prepared";
          const tailMessages = committedAppend?.messages ?? request.messages.slice(tailStart, end + 1);
          return { messages: [...request.messages.slice(0, tailStart), ...quote ? [quote] : [], ...tailMessages, ...request.messages.slice(end + 1)] };
        }
        return undefined;
      },
      onRunEnd: (_end, api) => { quotes.delete(api.conversationId); },
    })],
  });
}

export const collectAllConversationIds = (state: Readonly<KuloDurableState> | undefined): number[] => [
  ...new Set([
    resolveActiveRootConversationId(state),
    ...Object.values(state?.topics ?? {}).map((t) => t.conversationId),
    ...Object.values(state?.tickets ?? {}).map((k) => k.workerConversationId),
  ].filter((id) => Number.isSafeInteger(id) && id > 0)),
];

// A project can read a personal global record. Both the source and the
// recipient must still allow its content, including while cleanup is pending.
export function privateRecallMask(personality: Readonly<PersonalityState> | undefined, projectId?: string | null) {
  const global = personality?.forgottenTerms ?? [], scoped = personality?.forgottenPreferences ?? [];
  if (!global.length && !scoped.length) return;
  return (content: string, sourceProjectId?: string) => !!findMatchingForgottenTerm(content, global)
    || scoped.some(t => (t.projectId === (projectId ?? null) || t.projectId === (sourceProjectId ?? null))
      && matchesForgottenTerm(content, t.term));
}

function resolveConversationProjectScope(
  state: Readonly<KuloDurableState> | undefined,
  cid: number,
): { known: boolean; projectId: string | null } {
  const key = String(cid);
  const topicId = state?.conversationToTopic && Object.hasOwn(state.conversationToTopic, key)
    ? state.conversationToTopic[key]
    : undefined;
  const topic = (topicId && state?.topics && Object.hasOwn(state.topics, topicId) ? state.topics[topicId] : undefined)
    ?? Object.values(state?.topics ?? {}).find((t) => t.conversationId === cid);
  if (topic) return { known: true, projectId: topic.projectId ?? null };
  const ticketId = state?.conversationToTicket && Object.hasOwn(state.conversationToTicket, key)
    ? state.conversationToTicket[key]
    : undefined;
  const ticket = (ticketId && state?.tickets && Object.hasOwn(state.tickets, ticketId) ? state.tickets[ticketId] : undefined)
    ?? Object.values(state?.tickets ?? {}).find((k) => k.workerConversationId === cid);
  if (ticket) return { known: true, projectId: ticket.projectId ?? null };
  if (cid === resolveActiveRootConversationId(state)) {
    const rootTopic = state?.topics && Object.hasOwn(state.topics, "root") ? state.topics.root : undefined;
    return { known: true, projectId: rootTopic?.projectId ?? null };
  }
  return { known: false, projectId: null };
}

export async function revokeBuiltinRecalls(
  h: Harness, filter: { clearEpochBelow?: number; memoryIds?: ReadonlySet<string>; preference?: { term: string; projectId: string | null } },
  reason: string, context: Context = BG,
): Promise<number> {
  let revoked = 0;
  const state = await h.snapshot(KuloStateDoc, context);
  for (const cid of collectAllConversationIds(state)) {
    const scope = resolveConversationProjectScope(state, cid);
    const blocked = filter.preference && scope.known && scope.projectId === filter.preference.projectId
      ? filter.preference.term : undefined;
    if (filter.preference && !blocked && !filter.memoryIds?.size) continue;
    const view = await (await h.conversation(cid as ConversationId, context).catch(() => undefined))?.context(context).catch(() => undefined);
    if (!view?.entries.length) continue;
    const already = collectRevokedIds(view.entries);
    const byTarget = new Map<number, { sourceIds: Set<string>; isSelf: boolean }>();
    for (const e of view.entries) {
      if (!MemoryContextEntry.is(e) || e.data?.engine !== "builtin" || !e.data.sourceId || already.has(e.data.sourceId)) continue;
      if (!((filter.clearEpochBelow !== undefined && (e.data.clearEpoch ?? 0) < filter.clearEpochBelow)
        || (blocked && matchesForgottenTerm(e.data.text, blocked))
        || Boolean(filter.memoryIds && e.data.memoryIds?.some((id) => filter.memoryIds!.has(id))))) continue;
      const isSelf = typeof e.data.targetEntryId !== "number";
      const targetId = isSelf ? Number(e.id) : e.data.targetEntryId!;
      const bucket = byTarget.get(targetId) ?? { sourceIds: new Set<string>(), isSelf };
      bucket.sourceIds.add(e.data.sourceId);
      byTarget.set(targetId, bucket);
    }
    if (!byTarget.size) continue;
    await h.commit(async (tx) => {
      for (const [targetId, { sourceIds, isSelf }] of byTarget) {
        const idx = view.entries.findIndex((e) => Number(e.id) === targetId);
        const cur = idx >= 0 ? (view.contributions[idx] ?? []) : [];
        if (!cur.length) continue;
        const cleaned = isSelf ? [] : cur.filter((m) =>
          m.role !== "user" || typeof m.content !== "string" || !isMemoryContextMessageText(m.content)
          || !sourceIds.has(extractMemoryContextSourceId(m.content) ?? ""),
        );
        if (cleaned.length === cur.length) continue;
        await tx.appendEntry(MemoryContextRevocationEntry, cid as ConversationId, {
          data: { reason, targetEntryId: targetId, revokedSourceIds: [...sourceIds] },
          edits: [{ target: view.entries[idx]!.id, action: "replace", messages: cleaned }],
        });
        revoked += 1;
      }
    }, context);
  }
  return revoked;
}

export interface VoiceRecallInput { conversationId: number; projectId?: string; query: string }
type VoiceRecallOptions = { conversationId?: number; scopeFilter?: BuiltinMemoryScopeKind; limit: number; afterMs?: number };
interface VoiceRecallHost {
  deps: Pick<BuiltinMemoryRecallHost, "getHarness" | "redact">;
  getClearTargetEpoch: () => number;
  memory: PreferenceAccess["memory"];
  topicIdFor: (cid: number, ctx: Context) => Promise<string | undefined>;
  recallScoped: (
    query: string,
    scope: VoiceRecallOptions & { callerRole: "router"; bank: MemoryBank; projectId?: string },
    ctx: Context,
  ) => Promise<BuiltinMemoryRecallHit[]>;
}

const GENERIC_VOICE_RECALL_RE = /^(?:user preferred name,?\s*background,?\s*durable preferences,?\s*(?:and\s+)?working context|你好|您好|哈喽|嗨|喂+|在吗|在不在|能听到(?:我说话)?吗|听得到吗|听得见吗|测试|hello|hi|hey|yo|testing|mic check)[.!?,。！？，、~～\s]*$/i;
const isColdVoiceRecallQuery = (raw: string): boolean => {
  const lines = raw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  return !lines.length || lines.every((line) => isChitchatRecallQuery(line) || GENERIC_VOICE_RECALL_RE.test(line));
};
function selectColdVoiceHits(hits: readonly BuiltinMemoryRecallHit[], limit: number): BuiltinMemoryRecallHit[] {
  if (hits.length <= limit) return [...hits];
  const isDurable = (h: BuiltinMemoryRecallHit) => h.durability === "permanent" || h.category === "decision" || h.category === "commitment";
  const picked: BuiltinMemoryRecallHit[] = [], seen = new Set<string>(), durableCap = Math.ceil(limit / 2);
  for (const h of hits) if (picked.length < durableCap && isDurable(h)) { picked.push(h); seen.add(h.id); }
  for (const h of hits) if (picked.length < limit && !seen.has(h.id)) { picked.push(h); seen.add(h.id); }
  return picked;
}
function mergeColdVoicePrivateHits(defaults: readonly BuiltinMemoryRecallHit[], recent: readonly BuiltinMemoryRecallHit[], limit: number): BuiltinMemoryRecallHit[] {
  const out: BuiltinMemoryRecallHit[] = [], seen = new Set<string>();
  const add = (items: readonly BuiltinMemoryRecallHit[], cap: number) => {
    for (const h of items) {
      if (out.length >= cap) break;
      const key = h.content.replace(/\s+/g, " ").trim().toLocaleLowerCase("en-US");
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push(h);
    }
  };
  add(defaults, Math.min(3, limit));
  add(selectColdVoiceHits(recent, limit), limit);
  if (out.length < limit) add(defaults, limit);
  return out;
}

async function recallVoiceDefaults(
  host: VoiceRecallHost,
  input: VoiceRecallInput,
  epoch: number,
  cold: boolean,
  ctx: Context,
): Promise<BuiltinMemoryRecallHit[]> {
  const access = { harness: host.deps.getHarness(), memory: host.memory, redact: host.deps.redact };
  const matched = !cold && input.query.trim()
    ? await recallDefaults(access, String(input.conversationId), input.projectId, input.query).catch(() => [])
    : [];
  if (!host.memory.isEffectiveActive() || epoch !== host.getClearTargetEpoch()) return [];
  if (matched.length) return matched;
  const md = await preferenceMarkdown(access, { conversationId: input.conversationId, projectId: input.projectId }, cold ? "" : input.query)
    .catch(() => undefined);
  if (!md || !host.memory.isEffectiveActive() || epoch !== host.getClearTargetEpoch()) return [];
  const mask = privateRecallMask(await host.deps.getHarness().snapshot(PersonalityDoc, ctx), input.projectId);
  return md.split("\n").flatMap((line, idx): BuiltinMemoryRecallHit[] => {
    if (!line.startsWith("- ")) return [];
    const content = line.slice(2).replace(/\s*\(preference_id=[^)]+\)\s*$/, "").trim();
    if (!content || mask?.(content, input.projectId)) return [];
    return [{
      id: `pref:${idx}`, mergedIds: [], sourceCount: 1, bank: "private",
      scopeKind: input.projectId ? "project" : "global", ...(input.projectId ? { projectId: input.projectId } : {}),
      category: "decision", durability: "permanent", evidenceLevel: "user_decision",
      content, score: 1, exactHit: false, createdAt: 0, updatedAt: 0,
    }];
  });
}

export async function recallForVoice(host: VoiceRecallHost, input: VoiceRecallInput, ctx: Context): Promise<{ privateText: string; sharedText: string }> {
  if (!host.memory.isEffectiveActive()) return { privateText: "", sharedText: "" };
  const epoch = host.getClearTargetEpoch(), rawQuery = input.query?.trim() ?? "";
  const cold = isColdVoiceRecallQuery(rawQuery);
  const topicId = await host.topicIdFor(input.conversationId, ctx);
  const privScope: BuiltinMemoryScopeKind | undefined = !input.projectId && !topicId ? "global" : undefined;
  const run = (bank: MemoryBank, query: string, extra: VoiceRecallOptions) =>
    host.recallScoped(query, { callerRole: "router", bank, projectId: input.projectId, ...extra }, ctx);
  const fmt = (hits: readonly BuiltinMemoryRecallHit[]) => hits.map((h) => {
    const clean = host.deps.redact(redactSecrets(redactSensitiveText(h.content))), ts = h.updatedAt || h.createdAt;
    return ts > 0 ? `- [${new Date(ts).toISOString().slice(0, 10)}] ${clean}` : `- [preference] ${clean}`;
  }).join("\n");

  let privateHits = cold ? [] : await run("private", rawQuery, { conversationId: input.conversationId, scopeFilter: privScope, limit: 6 });
  if (!privateHits.length && host.memory.isEffectiveActive() && epoch === host.getClearTargetEpoch()) {
    const [defaults, recent] = await Promise.all([
      recallVoiceDefaults(host, { conversationId: input.conversationId, projectId: input.projectId, query: rawQuery }, epoch, cold, ctx),
      run("private", "", { conversationId: input.conversationId, scopeFilter: privScope, limit: 16, afterMs: 0 }),
    ]);
    privateHits = mergeColdVoicePrivateHits(defaults, recent, 6);
  }
  let sharedHits: BuiltinMemoryRecallHit[] = [];
  if (input.projectId && host.memory.isSharedEffectiveActive() && epoch === host.getClearTargetEpoch()) {
    sharedHits = cold ? [] : await run("shared", rawQuery, { scopeFilter: "project", limit: 4 });
    if (!sharedHits.length && host.memory.isSharedEffectiveActive() && epoch === host.getClearTargetEpoch()) {
      sharedHits = selectColdVoiceHits(await run("shared", "", { scopeFilter: "project", limit: 12, afterMs: 0 }), 4);
    }
  }
  if (!host.memory.isEffectiveActive() || epoch !== host.getClearTargetEpoch()) return { privateText: "", sharedText: "" };
  return {
    privateText: fmt(privateHits),
    sharedText: input.projectId && host.memory.isSharedEffectiveActive() ? fmt(sharedHits) : "",
  };
}
