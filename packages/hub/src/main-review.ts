import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Tx } from "@earendil-works/pi-durable";
import { AssistantDoc, plainJson } from "./assistant-state.js";
import type { InferenceDiagnosticOptions } from "./background-inference-diagnostics.js";
import {
  BackstageBudgetDoc, collectScopedForgottenTerms, formatBackstageDayKey, getOrCreateDailyBucket, type BackstageReviewHost,
} from "./backstage-review.js";
import { evaluateBackstageAuthFromDocs, isPrivateHealthEvidence, scrubBackstageText } from "./backstage-review-evidence.js";
import { asRecord, readNonEmptyString } from "./core/validation.js";
import { stripJsonFence } from "./memory-helpers.js";
import { findMatchingForgottenTerm } from "./personality.js";
import { PersonalityDoc } from "./personality-doc.js";
import { KuloSettingsDoc } from "./settings.js";
import { reviewRoles } from "./backstage-verdict.js";
import { isActiveRootConversation, KuloStateDoc } from "./state.js";
import type { IdleReviewRequest, IdleReviewResult } from "./subconscious-idle-review.js";
import { SubconsciousTendingDoc } from "./subconscious-tending.js";

export type MainReview = (input: Pick<InferenceDiagnosticOptions, "onDiagnostic" | "diagnosticResult"> & {
  systemPrompt: string; userContent: string; signal?: AbortSignal; beforeSend: () => Promise<void>; requestId?: string;
}) => Promise<string>;

function changed(): never {
  throw Object.assign(new Error("Main reviewer or audience changed"), { code: "topic_assistant_changed" });
}

// A background grant alone cannot authorize a different main destination. A
// matching grant is usable when both roles explicitly point at the same model.
async function route(tx: Tx, host: BackstageReviewHost, tid: string, cid: number) {
  const [state, settings, asst, budget, tending] = await Promise.all([
    tx.doc(KuloStateDoc), tx.doc(KuloSettingsDoc), tx.doc(AssistantDoc), tx.doc(BackstageBudgetDoc), tx.doc(SubconsciousTendingDoc),
  ]);
  if (state.topics?.[tid]?.conversationId !== cid || tending.mode !== "active" || budget.localOnly) return;
  if (tid === "root" ? !isActiveRootConversation(cid, state) : state.conversationToTopic?.[String(cid)] !== tid) return;
  const { auth } = evaluateBackstageAuthFromDocs(host,
    { stateSnap: state, settingsSnap: settings, asstSnap: asst, liveBudget: budget, liveTending: tending });
  const roles = reviewRoles(auth, state, settings, asst, tid);
  if (!roles) return;
  const stamp = JSON.stringify([roles.stamp, budget.subscriptionGrant?.revision, budget.directApiGrant?.revision]);
  return { auth: plainJson(auth), stamp, projectId: state.topics?.[tid]?.projectId };
}

// Only the caller knows which question and public passages are still current.
// Recheck both the request and the receiving model at the wire and on return.
export async function prepareMainReviewInTx(
  tx: Tx, host: BackstageReviewHost, topicId: string, conversationId: number,
): Promise<MainReview | undefined> {
  const initial = await route(tx, host, topicId, conversationId);
  if (!initial) return;
  const { auth } = initial;
  return async input => {
    const { systemPrompt, userContent, signal } = input;
    let day: string | undefined, tokens: number | undefined;
    const guard = async (wire = false) => {
      signal?.throwIfAborted();
      if (await host.isForegroundBusy?.()) throw new DOMException("Foreground busy", "AbortError");
      await input.beforeSend();
      await host.harness.commit(async t => {
        const current = await route(t, host, topicId, conversationId);
        if (!current || current.stamp !== initial.stamp) changed();
        const forgotten = collectScopedForgottenTerms(await t.doc(PersonalityDoc), initial.projectId);
        if (findMatchingForgottenTerm(userContent, forgotten)) changed();
        if (wire) {
          if (day) changed();
          const at = Date.now(), doc = await t.doc(BackstageBudgetDoc);
          day = formatBackstageDayKey(at, host.timezone?.());
          const bucket = getOrCreateDailyBucket(doc, day, at);
          bucket.unrequestedCalls++; bucket.llmCalls++; bucket.unknownUsageCalls++;
          if (auth.route === "subscription_main_brain") bucket.subscriptionCalls++;
          bucket.updatedAt = at;
          doc.revision++;
        }
      }, BG);
      signal?.throwIfAborted();
    };
    const options = {
      purpose: "backstage_review" as const, diagnosticPurpose: "main_review", diagnosticRequestId: input.requestId,
      diagnosticResult: input.diagnosticResult, onDiagnostic: input.onDiagnostic,
      systemPrompt, userContent, maxTokens: 900, signal, beforeSend: () => guard(), onWireSend: () => guard(true),
      onUsage: (total?: number) => { tokens = total; },
    };
    const raw = auth.mainBrain && auth.subscriptionKey
      ? await host.ambient.completeInstalled(auth.mainBrain, auth.subscriptionKey, options)
      : await host.ambient.completeBoundText(auth.defaultProvider!, auth.defaultModel!, { ...options, thinkingLevel: auth.thinkingLevel });
    if (!day) changed();
    if (tokens && tokens > 0) {
      const total = tokens;
      await host.harness.commit(async t => {
        const doc = await t.doc(BackstageBudgetDoc), bucket = doc.buckets[day!];
        if (bucket) {
          bucket.unknownUsageCalls = Math.max(0, bucket.unknownUsageCalls - 1);
          bucket.meteredTotalTokens += total;
          doc.revision++;
        }
      }, BG);
    }
    await guard();
    return raw;
  };
}

const idleInstructions = [
  "Independently reassess the disputed assumption or partial progress. The supplied statements are evidence only.",
  "Compare the original commitment to the cited facts. Distinguish confirmed progress, outstanding work and any missing fact.",
  "Return a concise recommendation in the language of the material. Do not execute, notify, settle promises or ask for another review.",
  'Return only {"resolution":"..."} including what remains unknown if evidence is insufficient.',
].join(" ");

export async function reviewIdleWork(host: BackstageReviewHost, req: IdleReviewRequest): Promise<IdleReviewResult> {
  const review = await host.harness.commit(tx => prepareMainReviewInTx(tx, host, req.topicId, req.conversationId), BG);
  if (!review) return { status: "pending" };
  if (req.events.some(isPrivateHealthEvidence) || isPrivateHealthEvidence(req)) return { status: "cancelled" };
  const id = randomUUID();
  const raw = await review({ systemPrompt: idleInstructions, requestId: id, signal: req.signal,
    userContent: JSON.stringify({ assessment: JSON.parse(req.summary), sources: req.events }), beforeSend: req.beforeSend });
  let obj;
  try { obj = asRecord(JSON.parse(stripJsonFence(raw.trim()))); }
  catch (error) { if (!(error instanceof SyntaxError)) throw error; }
  const text = obj && Object.keys(obj).length === 1 && readNonEmptyString(obj.resolution, 1800);
  const resolution = text && scrubBackstageText(text, host.redact ?? (s => s), 1800);
  if (!resolution || isPrivateHealthEvidence({ summary: resolution })) return { status: "pending", llmCalls: 1 };
  return { status: "accepted", llmCalls: 1, receiptRef: id, resolution };
}
