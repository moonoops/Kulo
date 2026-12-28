import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Harness, Tx } from "@earendil-works/pi-durable";
import { MODEL_TIMEOUTS } from "@kulo/protocol";
import type { AmbientModelService } from "../ambient-model-service.js";
import { AssistantDoc, plainJson } from "../assistant-state.js";
import { signature } from "../authorized-history-access.js";
import { BACKSTAGE_REVIEW_IN_FLIGHT_LEASE_MS, BackstageBudgetDoc, runBackstageReview, type BackstageReviewHost, type BackstageReviewResult } from "../backstage-review.js";
import { KuloUserEntry } from "../chat-submissions.js";
import { onGlobalProactivePreferencesChanged } from "../identity-files.js";
import {
  followupPolicy, followupScope, readContactContext, readFollowupWords, relevantUserTurn, safeFollowupDraft, type FollowupEvidenceHost, type FollowupScope,
} from "../personal-followup-evidence.js";
import {
  FOLLOWUP_GAP, FOLLOWUP_LIMIT, FOLLOWUP_SOURCE, nextPersonalWake, parsePersonalCandidate,
  PERSONAL_PROMPT, registerPersonalContextReader, type FollowupReference, type FollowupSchedule,
  type PersonalCandidate, type PersonalFollowups,
} from "../personal-followup-state.js";
import { PersonalityDoc } from "../personality-doc.js";
import { admitProactiveDeliveryInTx, allocateProactiveGenerationInTx, enqueuePrivateAttachNextInTx, ProactiveDeliveryDoc } from "../proactive-delivery.js";
import { createQuietResumeScheduler } from "../quiet-window.js";
import { KuloSettingsDoc } from "../settings.js";
import { KuloStateDoc } from "../state.js";
import { evaluateUnrequestedDeliveryGateInTx, SubconsciousTendingDoc } from "../subconscious-tending.js";
import { BuiltinMemoryDoc } from "../summary-source-doc.js";
import { executeWorkHandoffInTx } from "../work-handoff.js";
import {
  bindBackstageWhyRefsInTx, checkBackstageReadyAndAuthorized, isLocalAmbientMode, publishBackstageDraftInTx, settleTaskWithLeaseInTx,
} from "./hub-superagent-helpers.js";

interface PersonalFollowupHost extends FollowupEvidenceHost {
  harness: Harness;
  ambientModel: AmbientModelService;
  canMutateState: () => boolean;
  isForegroundBusy: () => boolean;
  isVoiceCallActive: () => boolean;
  sleepActive?: () => boolean;
  defaultProviderId?: string;
  readyHost: () => Promise<BackstageReviewHost>;
  refreshTopic: (topicId: string) => void;
  now?: () => number;
}
interface Claim {
  cid: number;
  scope: string;
  token: string;
  version: string;
  timezone: string;
  words: FollowupReference[];
  context: Awaited<ReturnType<typeof readContactContext>> & { smartQuiet: boolean };
  candidate?: PersonalCandidate;
}
type Policy = Awaited<ReturnType<typeof followupPolicy>>;
type Outcome = "idle" | "scheduled" | "retry" | "record" | "attached" | "published";
const LEASE_MS = MODEL_TIMEOUTS.totalMs + BACKSTAGE_REVIEW_IN_FLIGHT_LEASE_MS;
const MAX_FAILURES = 2;
const followupReason = {
  continuation: "你之前提过的一件事到了适合再聊的时间",
  new_idea: "我们之前讨论过的想法有了值得补充的地方",
  interest: "你关心的话题有了新信息",
  care: "你之前提过这件事，我想听听近况",
};
const leaseLive = (w: FollowupSchedule, now: number) => w.lease && w.lease.until > now;
const ready = (w: FollowupSchedule, now: number) => Math.max(w.dueAt, w.postponedUntil ?? 0) <= now && !leaseLive(w, now);
const pendingInput = (state: PersonalFollowups, ids: number[], now: number) => {
  const incoming = ids.filter(id => id > state.watermark);
  if (!incoming.length) return;
  const merged = [...new Set([...(state.pending?.ids ?? []), ...incoming])].sort((a, b) => a - b);
  state.recentInputIds = [...new Set([...(state.recentInputIds ?? []), ...incoming])].slice(-32);
  if (merged.length > 6) state.watermark = merged.at(-7)!;
  state.pending = { ids: merged.slice(-6), dueAt: now + FOLLOWUP_GAP, attempts: 0 };
};
const handled = (state: PersonalFollowups, key?: string) => {
  if (key) state.candidates = state.candidates.filter(c => c.key !== key);
  else if (state.pending) {
    state.watermark = Math.max(state.watermark, ...state.pending.ids);
    delete state.pending;
  }
};
const clearReferences = async (tx: Tx, state: PersonalFollowups, keep: PersonalCandidate[]) => {
  if (!state.candidates.some(c => c.attached)) return;
  const doc = await tx.doc(ProactiveDeliveryDoc), cid = String(state.conversationId);
  const items = doc.attachNext?.[cid];
  if (!items?.length) return;
  const next = items.filter(item => item.sourceApp !== FOLLOWUP_SOURCE || keep.some(c => c.attached && c.key === item.id));
  if (next.length === items.length) return;
  if (next.length) doc.attachNext[cid] = next;
  else delete doc.attachNext[cid];
};

async function processReview(
  tx: Tx, host: PersonalFollowupHost, claim: Claim, policy: Policy, review: BackstageReviewResult, now: number,
): Promise<Outcome> {
  const { key, sourceId, reason } = claim.candidate!, cid = claim.cid;
  const currentTask = (await tx.doc(BackstageBudgetDoc)).reviewTasks?.[key];
  if (!review.leaseToken || !currentTask || currentTask.status !== "in_flight" || currentTask.leaseToken !== review.leaseToken) return "record";
  const attach = review.disposition === "attach_next" && review.outcome === "prepared";
  const deliver = review.disposition === "deliver" && review.outcome === "publish_requested";
  const draft = review.draftText?.trim() ?? "";
  if (!(attach || deliver) || (deliver && (!safeFollowupDraft(draft) || !policy.allowed(draft) || host.redactAsst(draft) !== draft))) return "record";
  const doc = await tx.doc(SubconsciousTendingDoc);
  const base = {
    key, wakeId: key, situationKey: key, topicId: "root", conversationId: cid,
    track: "unrequested" as const, title: "Kulo", sourceApp: FOLLOWUP_SOURCE, now,
  };
  const gate = await evaluateUnrequestedDeliveryGateInTx(tx, {
    ...base, personalLease: claim.token, kind: "personal_followup", projectId: null,
    reviewedSmartQuiet: claim.context.smartQuiet && policy.smartQuiet,
    summary: attach ? "Kulo" : draft, worthMentioningReason: followupReason[reason], evidenceRefs: ["entry:" + cid + ":" + sourceId],
    coverage: "partial", timelyNow: true, lockScreenSafe: true, proactivePreferencesText: policy.prefs,
    preferredDisposition: attach ? "attach_next" : "deliver", timezone: claim.timezone,
    executeHandoff: false, redact: host.redactAsst,
  });
  if (gate.finalDisposition !== "deliver") {
    // Don't retain unpublished text or store a private hint as a public explanation.
    delete doc.whyRecords[key];
    if (!attach || gate.finalDisposition !== "attach_next") return "record";
    await enqueuePrivateAttachNextInTx(tx, {
      id: key, conversationId: cid, topicId: "root", projectScope: null, sourceApp: FOLLOWUP_SOURCE,
      summary: "", createdAt: now,
    });
    return "attached";
  }
  const rec = await admitProactiveDeliveryInTx(tx, {
    ...base, target: "root", generation: await allocateProactiveGenerationInTx(tx, key, "root"),
    situationId: key, sourceLabel: "Kulo", summary: draft, ruleIds: [],
    requestId: "kulo:backstage:" + key, createdAt: now, updatedAt: now,
  });
  const { pubRef, txWithPub } = await publishBackstageDraftInTx(tx, {
    convId: cid, wakeId: key, deliveryKey: rec.key, text: draft, projectScope: null, now,
    speech: { groupId: key, index: 0, kind: "followup" },
  });
  const handoff = await executeWorkHandoffInTx(txWithPub, {
    ...base, id: key, deliveryKey: rec.key, disposition: "deliver", requested: false, summary: draft,
    publicationRef: pubRef, redact: host.redactAsst,
  });
  if (handoff.deliveryRecord?.deliveryStatus !== "published" || handoff.deliveryRecord.publicationRef !== pubRef
    || handoff.deliveryRecord.track !== "unrequested") throw new Error("followup_missing_receipt");
  await bindBackstageWhyRefsInTx(txWithPub, {
    key, taskCandidateKey: key, pubRef, delivKey: rec.key, expectedLeaseToken: review.leaseToken, now,
  });
  doc.lastPersonalContactAt = now;
  return "published";
}

export function createPersonalFollowupRuntime(host: PersonalFollowupHost) {
  const { harness } = host;
  const now = host.now ?? (() => Date.now());
  let started = false, closed = false, recentActivity = 0, watching = false;
  let active: AbortController | undefined;
  let queued: Promise<void> = Promise.resolve();
  const busy = (at: number) => closed || !host.canMutateState() || !!host.sleepActive?.() || host.isForegroundBusy()
    || host.isVoiceCallActive() || at < recentActivity + FOLLOWUP_GAP;

  const reconcile = async (tx: Tx, ids: number[], at: number, reset = false) => {
    const doc = await tx.doc(SubconsciousTendingDoc);
    if (!doc.personal && !ids.length) return;
    const scope = reset ? undefined : await followupScope(tx, host);
    if (doc.personal && (doc.personal.conversationId !== scope?.cid || doc.personal.scope !== scope?.scope)) {
      await clearReferences(tx, doc.personal, []);
      delete doc.personal;
      doc.revision++;
      active?.abort();
    }
    if (!scope || (!ids.length && !doc.personal)) return;
    if (!doc.personal) doc.personal = { conversationId: scope.cid, scope: scope.scope, watermark: 0, candidates: [] };
    const state = doc.personal;
    const keep = state.candidates.filter(c => c.expiresAt > at);
    if (keep.some(c => c.attached)) {
      const items = (await tx.doc(ProactiveDeliveryDoc)).attachNext?.[String(scope.cid)] ?? [];
      for (const c of [...keep]) if (c.attached && !items.some(i => i.id === c.key)) keep.splice(keep.indexOf(c), 1);
    }
    if (keep.length !== state.candidates.length) {
      await clearReferences(tx, state, keep);
      state.candidates = keep;
      doc.revision++;
    }
    const waiting = [...state.candidates, ...(state.pending ? [state.pending] : [])].filter(w => w.postponedUntil);
    if (waiting.length) {
      const { quiet } = await followupPolicy(tx, host, scope, at);
      for (const item of waiting) {
        if (!quiet.quiet || !quiet.nextEffectiveWakeAt) delete item.postponedUntil;
        else if (item.postponedUntil !== quiet.nextEffectiveWakeAt) item.postponedUntil = quiet.nextEffectiveWakeAt;
      }
    }
    if (ids.length) {
      pendingInput(state, ids, at);
      doc.revision++;
    }
    return { state, scope, doc };
  };

  const validWords = async (tx: Tx, scope: FollowupScope, state: PersonalFollowups, at: number, candidate?: PersonalCandidate) => {
    const id = candidate?.sourceId ?? state.pending?.ids[0];
    if (!id) return;
    const words = await readFollowupWords(tx, scope, id, at);
    if (!words) return;
    if (!candidate && (!state.pending || words.some(word => !state.pending?.ids.includes(word.id)))) return;
    if (candidate && words.some(word => word.id > state.watermark)) return;
    return words;
  };

  const claimNext = async (tx: Tx): Promise<Claim | undefined> => {
    const at = now();
    const loaded = await reconcile(tx, [], at);
    if (!loaded || busy(at)) return;
    const { doc, state, scope } = loaded;
    const todo = state.pending;
    // Never review a previous idea until intervening messages have been considered.
    if (todo && !ready(todo, at)) return;
    const candidate = todo ? undefined : state.candidates.find(c => !c.attached && ready(c, at));
    const work = todo ?? candidate;
    if (!work) return;
    doc.revision++;
    const policy = await followupPolicy(tx, host, scope, at);
    if (policy.quiet.quiet) {
      const wake = policy.quiet.nextEffectiveWakeAt;
      if (!wake || (candidate && wake >= candidate.expiresAt)) handled(state, candidate?.key);
      else work.postponedUntil = wake;
      return;
    }
    if (work.attempts >= MAX_FAILURES || (todo && state.candidates.length >= FOLLOWUP_LIMIT)) {
      handled(state, candidate?.key);
      return;
    }
    const words = await validWords(tx, scope, state, at, candidate);
    const budget = await tx.doc(BackstageBudgetDoc);
    if (!words || !policy.allowed(words.map(w => w.text).join("\n"))
        || (budget.localOnly && !isLocalAmbientMode(scope.asst.backgroundModel.mode))) {
      handled(state, candidate?.key);
      return;
    }
    const context = { smartQuiet: policy.smartQuiet, ...await readContactContext(tx, scope, state.recentInputIds) };
    work.lease = { leaseId: randomUUID(), until: at + LEASE_MS };
    work.attempts++;
    return plainJson({ cid: scope.cid, scope: scope.scope, token: work.lease.leaseId, version: policy.version,
      words, context, timezone: policy.timezone, ...(candidate ? { candidate } : {}) });
  };

  const recheck = async (tx: Tx, claim: Claim, at: number) => {
    if (busy(at)) return;
    const scope = await followupScope(tx, host);
    if (!scope || scope.scope !== claim.scope) return;
    const doc = await tx.doc(SubconsciousTendingDoc);
    const state = doc.personal;
    if (!state || state.scope !== claim.scope) return;
    const candidate = state.candidates.find(c => c.key === claim.candidate?.key);
    if (claim.candidate && (!candidate || candidate.attached || at >= candidate.expiresAt || state.pending)) return;
    const work = candidate ?? state.pending;
    if (!work || work.lease?.leaseId !== claim.token || !leaseLive(work, at)) return;
    const policy = await followupPolicy(tx, host, scope, at);
    if (policy.quiet.quiet || policy.version !== claim.version || !policy.allowed(claim.words.map(w => w.text).join("\n"))) return;
    const words = await validWords(tx, scope, state, at, candidate);
    if (!words || signature(words) !== signature(claim.words)) return;
    if (signature({ smartQuiet: policy.smartQuiet, ...await readContactContext(tx, scope, state.recentInputIds) }) !== signature(claim.context)) return;
    return policy;
  };

  const finish = async (claim: Claim, result: { retry?: true; proposal?: PersonalCandidate; review?: BackstageReviewResult }) => {
    const outcome = await harness.commit(async (tx): Promise<Outcome> => {
      const at = now(), { review } = result;
      const doc = await tx.doc(SubconsciousTendingDoc), state = doc.personal;
      const key = claim.candidate?.key, candidate = state?.candidates.find(c => c.key === key);
      const work = key ? candidate : state?.pending;
      const settle = async () => {
        if (key && review?.leaseToken) await settleTaskWithLeaseInTx(tx, {
          candidateKey: key, expectedLeaseToken: review.leaseToken, outcomeReason: "followup_review_complete", now: at,
        });
      };
      if (!state || !work || work.lease?.leaseId !== claim.token) {
        await settle();
        return "record";
      }
      const policy = await recheck(tx, claim, at);
      doc.revision++;
      if (policy && result.retry && work.attempts < MAX_FAILURES) {
        work.dueAt = at + FOLLOWUP_GAP;
        delete work.lease;
        return "retry";
      }
      let action: Outcome = "record";
      if (policy && candidate && review && !result.retry) action = await processReview(tx, host, claim, policy, review, at);
      if (action !== "published") await settle();
      if (candidate && action === "attached") {
        candidate.attached = true;
        delete candidate.lease;
      } else handled(state, key);
      if (policy && !key && result.proposal && state.candidates.length < FOLLOWUP_LIMIT
        && !state.candidates.some(c => c.sourceId === result.proposal?.sourceId)) {
        state.candidates.push(result.proposal);
        action = "scheduled";
      }
      return action;
    }, BG);
    if (outcome === "published") host.refreshTopic("root");
    return outcome;
  };

  const infer = async (claim: Claim, signal: AbortSignal) => {
    const beforeSend = async () => {
      if (signal.aborted || !await harness.commit(async tx => !!await recheck(tx, claim, now()), BG)) {
        throw new Error("stale_followup");
      }
    };
    if (!claim.candidate) {
      const budget = await harness.snapshot(BackstageBudgetDoc, BG);
      await beforeSend();
      const text = await host.ambientModel.completeZeroToolJson({
        diagnosticPurpose: "personal_followup",
        systemPrompt: PERSONAL_PROMPT, userContent: JSON.stringify({ now: now(), timezone: claim.timezone, words: claim.words, ...claim.context }),
        maxTokens: 180, signal, preferMainModel: false, localOnly: budget?.localOnly,
        allowCloudFallback: budget?.localOnly ? false : undefined,
        beforeSend, onWireSend: beforeSend,
      });
      return { proposal: parsePersonalCandidate(text, claim.words, claim.cid, now()) };
    }
    const key = claim.candidate.key;
    const review = await runBackstageReview({
      ...await host.readyHost(), now, timezone: () => claim.timezone, fetchAuthorizedEvidence: undefined,
    }, {
      candidateKey: key, wakeId: key, kind: "personal_followup", topicId: "root", conversationId: claim.cid,
      track: "unrequested", requested: false, sourceApp: FOLLOWUP_SOURCE, sourceLabel: "Kulo", projectId: null,
      signalCoverage: "partial", title: "Kulo", signal, skipIfUnchanged: false, deferTaskSettleToCaller: true,
      summary: JSON.stringify({ reason: claim.candidate.reason, now: now(), timezone: claim.timezone, sourceId: claim.candidate.sourceId, ...claim.context }),
      events: claim.words.map(w => ({ id: String(w.id), sourceApp: FOLLOWUP_SOURCE, sourceLabel: "User", summary: w.text, occurredAt: w.createdAt })),
      personalSourceCurrent: async tx => !signal.aborted && !!await recheck(tx, claim, now()),
    });
    const retry = review.retryable && (review.outcome === "failed" || review.outcome === "blocked");
    return { review, ...(retry ? { retry: true as const } : {}) };
  };

  const run = async (): Promise<Outcome> => {
    if (closed || !started || active || !host.canMutateState()) return "idle";
    const own = new AbortController();
    active = own;
    try {
      const claim = await harness.commit(claimNext, BG);
      if (!claim) return "idle";
      let result: Parameters<typeof finish>[1];
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const admission = await checkBackstageReadyAndAuthorized(host);
        if (own.signal.aborted || !admission.ready || admission.mode !== "active") result = {};
        else result = await Promise.race([
          infer(claim, own.signal),
          new Promise<{ retry: true }>(resolve => {
            const remaining = Math.min(MODEL_TIMEOUTS.totalMs, (claim.candidate?.expiresAt ?? Infinity) - now());
            timer = setTimeout(() => {
              own.abort(new DOMException("Follow-up review timed out", "TimeoutError"));
              resolve({ retry: true });
            }, Math.max(0, remaining));
            timer.unref?.();
          }),
        ]);
      } catch {
        result = own.signal.aborted ? {} : { retry: true };
      } finally {
        clearTimeout(timer);
      }
      if (closed || !host.canMutateState()) return "idle";
      return await finish(claim, result);
    } finally {
      if (active === own) active = undefined;
    }
  };

  const scheduler = createQuietResumeScheduler({
    now, isBlocked: () => closed || !started || !host.canMutateState(),
    computeNextWakeAt: async at => {
      const state = (await harness.snapshot(SubconsciousTendingDoc, BG))?.personal;
      const due = nextPersonalWake(state);
      watching = due !== null;
      if (due === null) return { hasDue: false, nextWakeAt: null };
      const next = busy(at) && due <= at ? Math.max(at + FOLLOWUP_GAP, recentActivity + FOLLOWUP_GAP) : due;
      return { hasDue: next <= at, nextWakeAt: next > at ? next : null };
    },
    onWakeDue: async () => { await run(); },
  });

  // Durable entry ids are the sole producer. Scheduler wakes, Kulo replies, assistant events
  // and startup never collect historical user messages just because the mode was enabled.
  const changed = (ids: number[] = []) => {
    if (!started || closed || !host.canMutateState() || (!ids.length && !watching)) return;
    const observedAt = now();
    if (ids.length) {
      recentActivity = observedAt;
      active?.abort();
    }
    queued = queued.then(async () => {
      if (closed || !host.canMutateState()) return;
      await harness.commit(async tx => { await reconcile(tx, ids, observedAt); }, BG);
      if (!closed) await scheduler.sync(false);
    }).catch(() => {
      if (!closed) console.warn("[Kulo] Personal follow-up scheduling failed");
    });
  };
  const watched = new Set([
    AssistantDoc, BuiltinMemoryDoc, PersonalityDoc, KuloSettingsDoc, KuloStateDoc, SubconsciousTendingDoc, ProactiveDeliveryDoc, BackstageBudgetDoc,
  ].map(token => token.definition.kind));
  const observer = harness.observeCommits?.({
    advance(pub) {
      if (!started || closed) return;
      const ids: number[] = [];
      let verify = false;
      for (const ch of pub.changes) {
        if (ch.type === "entry" && KuloUserEntry.is(ch.value) && +ch.value.conversationId === host.getRootConversationId()) ids.push(+ch.value.id);
        if (ch.type === "document" && ch.conversationId === undefined && watched.has(ch.record.kind)) verify = true;
      }
      if (ids.length || verify) changed(ids);
    },
    end() {},
  });
  const removePreferences = onGlobalProactivePreferencesChanged(() => changed());
  const removeReader = registerPersonalContextReader(harness, async (tx, entries, doc) => {
    if (closed || !started || !entries.length) return doc;
    const at = now(), scope = await followupScope(tx, host), state = (await tx.doc(SubconsciousTendingDoc)).personal;
    if (!scope || !state || state.scope !== scope.scope || entries.some(e => +e.conversationId !== scope.cid)) return doc;
    const policy = await followupPolicy(tx, host, scope, at);
    if (policy.quiet.quiet) return doc;
    const cid = String(scope.cid), items = [...(doc.attachNext?.[cid] ?? [])];
    for (const c of state.candidates) {
      if (!c.attached || at >= c.expiresAt) continue;
      const index = items.findIndex(item => item.sourceApp === FOLLOWUP_SOURCE && item.id === c.key);
      if (index < 0) continue;
      const words = await readFollowupWords(tx, scope, c.sourceId, at, +entries[0]!.id);
      const text = words?.[0]?.text;
      if (!text || !policy.allowed(text) || !relevantUserTurn(entries, text)) continue;
      items[index] = { ...items[index]!, summary: text };
      return { ...doc, attachNext: { ...doc.attachNext, [cid]: items } };
    }
    return doc;
  });
  return {
    async start(reset = false) {
      if (closed) return;
      if (host.canMutateState()) await harness.commit(async tx => { await reconcile(tx, [], now(), reset); }, BG);
      started = true;
      await scheduler.sync(false);
    },
    noteForegroundActivity(at: number) {
      recentActivity = at;
      if (started && !closed && (active || watching)) {
        active?.abort();
        void scheduler.sync(false);
      }
    },
    async flush() {
      await queued;
      const result = await run();
      if (!closed) await scheduler.sync(false);
      return result;
    },
    close() {
      closed = true;
      active?.abort();
      observer?.detach();
      removePreferences();
      removeReader();
      scheduler.close();
    },
  };
}
