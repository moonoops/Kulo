/**
 * Built-in Memory Router Auto-Recall Extension (extracted from `builtin-memory-service.ts`).
 * Combines ephemeral `authorized-history` evidence and durable revocable `memory.sqlite` recall
 * within a unified, non-starving recall budget.
 */
import type { Context } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { GenerationTask, defineExtension, hook, type Harness } from "@earendil-works/pi-durable";
import { AUTO_RECALL_MS, RAW_RAG_AUTO_RECALL_MS, RAW_RAG_EMBED_RECALL_MS, withinRecallBudget } from "./auto-recall-budget.js";
import {
  MemoryContextEntry, buildMemoryContextReplace, collectRevokedIds, extractRawUserQuery,
  findTrailingUserContribution, formatBuiltinRecallBlock, isRealUserEntry,
} from "./builtin-memory-entries.js";
import { isChitchatRecallQuery } from "./memory-text-tokens.js";
import type { BuiltinMemoryRecallHit, BuiltinMemoryRecallScope, BuiltinMemoryTopicLiveState } from "./builtin-memory-store.js";
import { KuloHttpError } from "./core/errors.js";
import { compact } from "./core/validation.js";
import { asksAboutHistory } from "./history-relevance.js";
import { PersonalityDoc } from "./personality.js";
import type { PersonalityState } from "./personality-doc.js";
import { SettingsAssistantDoc, isActiveSettingsConversation, isMainOrchestratorConversation } from "./settings-doc.js";
import { isScopedWorkspace } from "./workspace-context.js";
import { KuloStateDoc } from "./state.js";
import { BuiltinMemoryDoc } from "./summary-source-doc.js";
import { nativeMemoryScope } from "./native-memory-scope.js";
import { requestedQuoteSubject } from "./authorized-history-request.js";

const RECALL_CFG = { maxRecalls: 16, recallLimit: 8, emptyCache: 32 };

export interface BuiltinMemoryRecallHost {
  getHarness: () => Harness;
  isEffectiveActive: () => boolean;
  isRawRagEnabled: () => boolean;
  getClearTargetEpoch: () => number;
  redact: (text: string) => string;
  now: () => number;
  emptyCache: Map<number, string[]>;
  evidence: (convNum: number, targetEntryId: number, query: string, expired: () => boolean, ctx: Context) => Promise<string | undefined>;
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
  return defineExtension({
    name: "kulo-builtin-memory-recall",
    hooks: [hook(GenerationTask, {
      beforeRequest: async (request, api, ctx) => {
        if (!host.isEffectiveActive() || request.messages.at(-1)?.role !== "user") return undefined;
        const h = host.getHarness();
        const [state, settingsDoc] = await Promise.all([api.snapshot(KuloStateDoc, ctx), api.snapshot(SettingsAssistantDoc, ctx)]);
        if (isScopedWorkspace(state, Number(api.conversationId)) || !isMainOrchestratorConversation(api.conversationId, state, settingsDoc) || isActiveSettingsConversation(api.conversationId, settingsDoc)) {
          return undefined;
        }
        const view = await (await h.conversation(api.conversationId, ctx))?.context(ctx);
        const tail = findTrailingUserContribution(view);
        if (!tail || !isRealUserEntry(tail.entry)) return undefined;
        const tailStart = request.messages.length - tail.messages.length;
        if (tailStart < 0 || !tail.messages.every((m, i) =>
          request.messages[tailStart + i]?.role === m.role && request.messages[tailStart + i]?.timestamp === m.timestamp,
        )) return undefined;

        const convNum = Number(api.conversationId);
        const targetEntryId = Number(tail.entry.id);
        const query = extractRawUserQuery(tail.entry);
        if (isChitchatRecallQuery(query)) return undefined;

        const rawRagOn = host.isRawRagEnabled();
        const totalBudget = rawRagOn ? RAW_RAG_AUTO_RECALL_MS : AUTO_RECALL_MS;
        const t0 = Date.now();
        const initialScope = await nativeMemoryScope(h, ctx);
        const requested = requestedQuoteSubject(query);
        const evBudget = rawRagOn && !requested ? Math.min(1_000, totalBudget) : totalBudget;

        const evidence = await withinRecallBudget(
          (expired) => host.evidence(convNum, targetEntryId, query, expired, ctx),
          evBudget,
          t0,
        ).catch((error) => {
          if (!(error instanceof KuloHttpError && error.status === 403)) console.warn("[KuloHistory] Evidence lookup unavailable");
          return undefined;
        });
        const quote: Message | undefined = evidence && host.isEffectiveActive()
          ? { role: "user", content: evidence, timestamp: host.now() }
          : undefined;

        let committedAppend: ReturnType<typeof buildMemoryContextReplace> | undefined;
        const sourceId = `builtin-router:${convNum}:${targetEntryId}`;
        const emptyList = host.emptyCache.get(convNum);
        const revokedSids = collectRevokedIds(view!.entries);
        const builtinRecalls = view!.entries.filter(MemoryContextEntry.is).filter((e) => e.data?.engine === "builtin");
        const activeRecalls = builtinRecalls.filter((e) => !revokedSids.has(e.data.sourceId));
        const canRunStoreRecall = !requested && !emptyList?.includes(sourceId)
          && !builtinRecalls.some((e) => e.data.sourceId === sourceId)
          && activeRecalls.length < RECALL_CFG.maxRecalls;

        if (canRunStoreRecall && host.isEffectiveActive()) {
          const topicId = state?.conversationToTopic?.[String(convNum)];
          const projectId = topicId ? state?.topics?.[topicId]?.projectId ?? undefined : undefined;
          const clearEpoch = host.getClearTargetEpoch();
          const resolveTopicState = host.topicStateResolver(state?.topics);
          const afterEvRemaining = Math.max(AUTO_RECALL_MS, totalBudget - (Date.now() - t0));
          const emb = rawRagOn
            ? await host.embedQueryForRecall(query, {
              timeoutMs: Math.min(RAW_RAG_EMBED_RECALL_MS, afterEvRemaining),
              softDeadline: true,
            }).catch(() => undefined)
            : undefined;
          const vecFilter = emb ? host.getVectorFilter() : undefined;
          const storeBudget = Math.max(AUTO_RECALL_MS, totalBudget - (Date.now() - t0));
          const fetchLimit = rawRagOn && host.rerankHits ? 10 : RECALL_CFG.recallLimit;
          const hits = await withinRecallBudget(async () => host.recallStore(query, compact({
            callerRole: "router" as const, bank: "private" as const,
            projectId, topicId, limit: fetchLimit,
            queryVector: emb?.queryVector, embeddingModel: emb?.embeddingModel,
            minCosine: vecFilter?.minCosine, relativeDrop: vecFilter?.relativeDrop,
            excludePrivate: host.privateRecallMask(await api.snapshot(PersonalityDoc, ctx), projectId),
            excludeIds: new Set(activeRecalls.flatMap((e) => e.data.memoryIds ?? [])),
            resolveTopicState, now: host.now(),
          })), storeBudget, Date.now()).catch(() => undefined);

          if (hits) {
            let finalHits = hits;
            const historyIntent = asksAboutHistory(query);
            const rerankRem = totalBudget - (Date.now() - t0);
            if (rawRagOn && host.rerankHits && rerankRem >= 350 && (hits.length > 1 || (!historyIntent && hits.length === 1))) {
              finalHits = await host.rerankHits(query, hits.slice(0, 10), RECALL_CFG.recallLimit, compact({
                timeoutMs: Math.min(450, rerankRem - 50),
                minScore: historyIntent ? undefined : 0.15,
                maxPool: 10,
              })).catch(() => hits.slice(0, RECALL_CFG.recallLimit));
            } else {
              finalHits = hits.slice(0, RECALL_CFG.recallLimit);
            }
            if (!finalHits.length) {
              host.emptyCache.set(convNum, [...(emptyList ?? []), sourceId].slice(-RECALL_CFG.emptyCache));
            } else if (host.isEffectiveActive() && host.getClearTargetEpoch() === clearEpoch) {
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
                }
              }
            }
          }
        }

        if ((quote || committedAppend) && (!host.isEffectiveActive() || initialScope !== await nativeMemoryScope(h, ctx)
          || isScopedWorkspace(await h.snapshot(KuloStateDoc, ctx), convNum))) return;
        if (quote && committedAppend) {
          // Ephemeral history quote stays outside durable edits so source revocation erases it immediately.
          return { messages: [...request.messages.slice(0, tailStart), quote, ...committedAppend.messages!] };
        }
        if (quote) {
          return { messages: [...request.messages.slice(0, tailStart), quote, ...request.messages.slice(tailStart)] };
        }
        if (committedAppend) {
          return { messages: [...request.messages.slice(0, tailStart), ...committedAppend.messages!] };
        }
        return undefined;
      },
    })],
  });
}
