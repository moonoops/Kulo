import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { AssistantDoc, isHealthAppId } from "../assistant-state.js";
import { BackstageBudgetDoc, type BackstageReviewHost } from "../backstage-review.js";
import { reviewIdleWork } from "../main-review.js";
import { canReadPersonalDigests } from "../personal-evidence-scope.js";
import { KuloStateDoc } from "../state.js";
import { runL1SubconsciousTendingPass, SubconsciousTendingDoc, type WorkPackEvidenceItem } from "../subconscious-tending.js";
import { WorkContinuityDoc } from "../work-continuity.js";
import type { HubSuperagentAssembly, HubSuperagentWiringDeps } from "./hub-superagent-wiring.js";

export function createIdleReviewService(deps: HubSuperagentWiringDeps, readyHost: () => Promise<BackstageReviewHost>) {
  const { harness, assistantLedger, ambientModel, redactAsst } = deps;
  const controller = new AbortController(), { signal } = controller;
  const pending = new Map<string, { topicId: string; goalId?: string }>();
  let lastForegroundAt: number | undefined, timer: ReturnType<typeof setTimeout> | undefined;
  const run: HubSuperagentAssembly["runQuietSubconsciousPass"] = async (opts = {}, ctx = BG) => {
    if (signal.aborted || !deps.canMutateState() || deps.sleepActive?.()) return;
    if ((await harness.snapshot(SubconsciousTendingDoc, ctx))?.mode !== "active") return;
    const now = opts.now ?? Date.now();
    const goal = opts.goalId ? (await harness.snapshot(WorkContinuityDoc, ctx))?.goals[opts.goalId] : undefined;
    const topicId = opts.topicId?.trim() || goal?.topicId || "root";
    const read = () => assistantLedger.recentDigests({ sinceMs: now - 12 * 3_600_000, limit: 12 });
    const incrementalEvidence: WorkPackEvidenceItem[] = [];
    if (topicId === "root") {
      const target = opts.goalId ? goal : { topicId, conversationId: deps.getRootConversationId() };
      if (target && canReadPersonalDigests(await harness.snapshot(KuloStateDoc, ctx), target)) {
        for (const d of (await read()).items) if (!isHealthAppId(d.appId)) {
          incrementalEvidence.push({ id: `digest:${d.id}`, scope: "topic:root", sourceApp: d.appId,
            summary: d.digest, occurredAt: d.createdAt, watermark: String(d.id) });
        }
      }
    }
    const localOnly = !!(await harness.snapshot(BackstageBudgetDoc, ctx))?.localOnly;
    return runL1SubconsciousTendingPass(harness, {
      topicId, goalId: opts.goalId, incrementalEvidence, identityDir: deps.getIdentityDir(), redact: redactAsst,
      ambientModel: { completeZeroToolJson: options => ambientModel.completeZeroToolJson({
        ...options, localOnly,
        onWireSend: async () => {
          await options.onWireSend?.();
          if (!deps.canMutateState() || deps.sleepActive?.()
            || (!localOnly && (await harness.snapshot(BackstageBudgetDoc, ctx))?.localOnly)) throw new Error("idle_authority_changed");
        },
      }) },
      executeHandoff: true, isForegroundBusy: deps.isForegroundBusy, lastForegroundActivityAt: lastForegroundAt,
      minQuietGapMs: opts.minQuietGapMs, now, signal,
      reviewIdle: async req => {
        const digests = incrementalEvidence.filter(d => req.events.some(e => e.id === d.id));
        const live = async () => {
          if (!deps.canMutateState() || deps.sleepActive?.()) return false;
          if (!digests.length) return true;
          if (!canReadPersonalDigests(await harness.snapshot(KuloStateDoc, ctx), req)) return false;
          const current = (await read()).items;
          return digests.every(d => current.some(r => d.id === `digest:${r.id}` && d.sourceApp === r.appId && d.summary === r.digest));
        };
        const host = await readyHost();
        return reviewIdleWork(host, { ...req, beforeSend: async () => {
          await req.beforeSend();
          if (!await live()) throw new Error("idle_source_changed");
        } });
      },
    }, ctx);
  };

  const enqueue = (topicId: string, goalId?: string) => {
    if (signal.aborted) return;
    pending.set(goalId ? "goal:" + goalId : "topic:" + topicId, { topicId, goalId });
    if (timer) return;
    timer = setTimeout(async () => {
      timer = undefined;
      const work = [...pending.values()];
      pending.clear();
      for (const target of work) {
        if (signal.aborted) break;
        try { await run(target); }
        catch { if (!signal.aborted) console.warn("[Kulo] Quiet tending failed"); }
      }
    }, 45_000);
    timer.unref?.();
  };
  const schedule = (topicId?: string) => {
    if (signal.aborted || !deps.canMutateState()) return;
    void Promise.all([harness.snapshot(SubconsciousTendingDoc, BG), harness.snapshot(AssistantDoc, BG)]).then(([td, ad]) => {
      if (td?.mode !== "active" || !ad || ad.backgroundModel.mode === "off") return;
      if (topicId) enqueue(topicId);
      for (const gate of Object.values(td.gates)) {
        const p = gate.pendingReview;
        if (p && (!topicId || p.topicId === topicId)) enqueue(p.topicId, p.goalId);
      }
    }).catch(() => { if (!signal.aborted) console.warn("[Kulo] Could not schedule quiet tending"); });
  };
  return {
    run, schedule: (topicId = "root") => schedule(topicId), resume: () => schedule(),
    noteActivity: (now: number) => { lastForegroundAt = now; },
    close: () => { controller.abort(); if (timer) clearTimeout(timer); pending.clear(); },
  };
}
