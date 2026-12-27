import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EXTERNAL_AGENT_EXACT_MODEL_CAPABILITY, type ExternalAgentRunSnapshot } from "@kulo/protocol";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { createRegistry, defineExtension, Harness, MemoryStorage, type ConversationId } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
  commitProactiveWakeFailureOrCompensation, eventReceiptKeys, reconcilePendingProactiveDeliveries,
} from "../packages/hub/src/assistant-delivery.js";
import { AssistantCoordinator } from "../packages/hub/src/assistant-engine.js";
import { AssistantLedger } from "../packages/hub/src/assistant-ledger.js";
import { AssistantProactiveWakeService, evaluateWatchRulesForEvents, flushResumedQuietHoursObligations } from "../packages/hub/src/assistant-proactive.js";
import { CheckBackRuntime } from "../packages/hub/src/check-back-runtime.js";
import { DeliveryReceiptDoc } from "../packages/hub/src/delivery-receipts.js";
import { ContentPublicationEntry, KuloUserEntry } from "../packages/hub/src/ui-cards.js";
import {
  AssistantDoc, createWatchRuleInDoc, deleteWatchRuleInDoc, isAssistantSourceEnabled, setQuietHoursInDoc, upsertAssistantCardInDoc,
} from "../packages/hub/src/assistant-state.js";
import {
  evaluateProactivePreferencesText, IDENTITY_FILES, isUneditedIdentityPlaceholder,
  KULO_IDENTITY_TEMPLATES, KULO_IDENTITY_TEMPLATES_ZH, KuloIdentityFiles,
  PROACTIVE_PREFERENCES_FILE, readIdentityContext, shouldPersistProactivePreferenceForCardAction,
} from "../packages/hub/src/identity-files.js";
import { createMainCheckinScheduler, KuloMainCheckinsDoc } from "../packages/hub/src/main-checkin-scheduler.js";
import { OngoingTasks } from "../packages/hub/src/ongoing-tasks.js";
import { PersonalityDoc } from "../packages/hub/src/personality-doc.js";
import { KuloPersonality } from "../packages/hub/src/personality.js";
import {
  admitProactiveDeliveryInTx, confirmProactiveNotificationInTx, ProactiveDeliveryDoc,
  proactiveDeliveryKey, settleProactiveDeliveryInTx,
} from "../packages/hub/src/proactive-delivery.js";
import { buildMainBrainIdentityDelta, buildMainBrainSystemPromptAppend } from "../packages/hub/src/prompts/main-brain-acp.js";
import { createOrchestratorSections } from "../packages/hub/src/prompts/orchestrator.js";
import { resolveScheduleCallerFromState } from "../packages/hub/src/schedule-authority.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { CoordinatorEventEntry, KuloStateDoc } from "../packages/hub/src/state.js";
import {
  appendGoalCheckpointInTx, claimCheckBack, claimCheckBackInTx, collectDueCheckBacksInTx,
  completeCheckBackInTx, controlAuthorizedCheckBack, controlCheckBackInTx, createAuthorizedGoal,
  createGoalInTx, drainDeferredQuietHoursObligationsInTx, evaluateEffectiveQuietWindow,
  inspectDeferredQuietWakeScheduleInTx, isCheckBackBackupFrozen, isCommitmentOwed, isGoalBackupFrozen,
  mutateProactivePreferencesWithRevision,
  queryAuthorizedAgendaInTx, recordDecisionBasisInTx, recordWorkCommitmentInTx, recoverCheckBacksInTx,
  rescheduleCheckBackInTx, reviewDecisionBasisInTx, scheduleAuthorizedCheckBack, scheduleCheckBackInTx,
  settleFiniteWatchHitInTx, settleWorkCommitmentInTx, syncGoalAuthorityFromGrantInTx, updateGoalStatusInTx,
  verifyClaimedCheckBackBeforeDispatchInTx, WorkContinuityDoc,
} from "../packages/hub/src/work-continuity.js";
import { createGuardedMainBrainScheduleDeps } from "../packages/hub/src/main-brain-tools.js";
import { resolveSoulCommandId } from "../packages/web/src/features/settings/agent-soul-editor.tsx";
import {
  executeWorkHandoff, executeWorkHandoffInTx, getWorkAuthorityGrantInTx, isOwnerWakeBackupFrozenInDocs,
  transferWorkAuthority, transferWorkAuthorityInTx, WorkHandoffDoc,
} from "../packages/hub/src/work-handoff.js";
import { makeAssistantEvent, makeEnvDescriptor } from "./helpers/domain-fixtures.js";
import { allToolResults, collectContextTools, createHubFixture, sendAndWait, textTurn, toolResultText, toolTurn } from "./helpers/hub-harness.js";
import { autoCleanup, registerCleanup, stubEnv, useTempDir, waitFor, writeTree } from "./helpers/temp-env.js";

beforeEach(() => {
  const ex = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation((f) => (path.basename(String(f)) === ".env" ? false : ex(f)));
  stubEnv({ KULO_MODEL: "", KULO_DEFAULT_PROVIDER: "", KULO_API_KEY: "", OPENAI_API_KEY: "", KULO_ENV_TOKENS: "" });
});
afterEach(() => vi.restoreAllMocks());

async function openHarness(dbPath?: string) {
  const storage = dbPath ? await openNodeSqliteStorage(dbPath) : new MemoryStorage();
  const registry = createRegistry();
  registry.install(defineExtension({
    name: "p1-continuity-test-entries",
    entries: [ContentPublicationEntry, KuloUserEntry, CoordinatorEventEntry],
  }));
  const harness = await Harness.open(storage, { models: createModels(), registry }, BG);
  const close = autoCleanup(() => harness.close(BG));
  return { harness, close };
}

function createOngoingHarness(harness: Harness, clock: { now: number }) {
  const scheduler = createMainCheckinScheduler({
    harness, now: () => clock.now, canRun: () => true,
    resolveConversation: async () => 1 as ConversationId,
    wakeCheckin: async () => ({ outcome: "silent_ok" }),
  });
  registerCleanup(() => scheduler.close());
  const ongoing = new OngoingTasks({
    harness, scheduler, now: () => clock.now, canMutate: () => true, changed: async () => {},
    redact: (t) => t, isRelayPending: () => false,
    workerTask: undefined as never,
    stopDeps: () => { throw new Error("unexpected ticket stop"); },
    suppressWake: () => {}, abortRelay: async () => false,
  });
  return { ongoing, scheduler };
}

describe("P1-A Work Continuity, Finite Watch Quiet Hours, Check-Back CAS & Proactive Preferences", () => {
  it("Counterexample #11: stops finite watch polling immediately on Quiet Hours hit, preserves owed+deferred obligation, and drains when awake", async () => {
    const { harness } = await openHarness();
    // 2026-12-25 01:30 UTC (inside Quiet Hours 23:00 - 08:00 UTC)
    const quietHitTs = Date.UTC(2026, 11, 25, 1, 30, 0);
    const stillQuietTs = Date.UTC(2026, 11, 25, 3, 0, 0);
    const awakeTs = Date.UTC(2026, 11, 25, 8, 5, 0);

    await harness.root(BG);
    const prConv = await harness.createConversation({ ownership: { kind: "ownerless" } }, BG);
    const prCid = Number(prConv.id);

    const { ruleId, expiryRuleId } = await harness.commit(async (tx) => {
      const [st, asst] = await Promise.all([tx.doc(KuloStateDoc), tx.doc(AssistantDoc)]);
      st.topics = {
        root: { id: "root", conversationId: 1, title: "主对话", createdAt: quietHitTs, updatedAt: quietHitTs },
        "topic-pr": { id: "topic-pr", conversationId: prCid, title: "PR 构建跟进", createdAt: quietHitTs, updatedAt: quietHitTs },
      };
      st.conversationToTopic = { "1": "root", [String(prCid)]: "topic-pr" };
      asst.lark = { enabled: true };
      setQuietHoursInDoc(asst, { enabled: true, start: "23:00", end: "08:00", timezone: "UTC", mode: "strict", revision: 1 });
      const onceRule = createWatchRuleInDoc(asst, {
        label: "盯 PR #402 CI 通过", mode: "once", apps: ["lark"], keywords: ["PR #402", "passed"],
        targetTopicId: "topic-pr", expiresAt: Date.UTC(2026, 11, 25, 4, 0, 0),
      }, quietHitTs - 60_000);
      const expiringContinuousRule = createWatchRuleInDoc(asst, {
        label: "构建窗口到期汇总", mode: "continuous", apps: ["lark"], keywords: ["nightly"],
        targetTopicId: "topic-pr", expiresAt: quietHitTs,
      }, quietHitTs - 120_000);
      return { ruleId: onceRule.id, expiryRuleId: expiringContinuousRule.id };
    }, BG);

    const matchingEvent = makeAssistantEvent({
      appId: "lark:default", appLabel: "飞书", title: "CI Bot",
      body: "PR #402 checks passed", occurredAt: quietHitTs,
    });

    // Before hit: active rule matches incoming event
    const beforeSnap = await harness.snapshot(AssistantDoc, BG);
    expect(evaluateWatchRulesForEvents(beforeSnap?.watchRules, [matchingEvent], quietHitTs).deterministicMatches.map((r) => r.id))
      .toContain(ruleId);

    // Hit during Quiet Hours -> immediately flips both finite watch variants (`mode === "once"` and reached `expiresAt`) to `triggered`
    const settled = await harness.commit((tx) => settleFiniteWatchHitInTx(tx, {
      ruleId, now: quietHitTs, topicId: "topic-pr", conversationId: prCid,
      sourceApp: "lark", sourceLabel: "飞书", title: "PR #402 构建已通过",
      summary: "PR #402 全部流水线已在 01:30 通过，待清醒时段汇报。",
      evidenceRefs: ["lark:msg:pr-402-pass"], sourceEventIds: [matchingEvent.id],
    }), BG);
    expect(settled.settled).toBe(true);
    if (!settled.settled) throw new Error("expected settled");
    expect(settled.quietDeferred).toBe(true);
    expect(settled.rule.status).toBe("triggered");
    expect(settled.commitment.status).toBe("deferred");
    expect(isCommitmentOwed(settled.commitment)).toBe(true);
    expect(settled.delivery.deliveryStatus).toBe("deferred");
    expect(settled.delivery.preExistingOwed).toBe(true);
    expect(settled.delivery.matterObligationPreserved).toBe(true);
    expect(settled.commitment.deliveryRecordKey).toBe(settled.delivery.key);

    // Finite continuous rule that reached `expiresAt` also stops polling immediately upon hit
    const expirySettled = await harness.commit((tx) => settleFiniteWatchHitInTx(tx, {
      ruleId: expiryRuleId, now: quietHitTs, topicId: "topic-pr", conversationId: prCid,
      sourceApp: "lark", title: "Nightly 构建到期命中", summary: "Nightly 窗口结束前命中目标。",
    }), BG);
    expect(expirySettled.settled && expirySettled.rule.status).toBe("triggered");

    // Duplicate hit on already-triggered rule is a no-op (`already_triggered`) and creates zero extra commitments
    const dup = await harness.commit((tx) => settleFiniteWatchHitInTx(tx, {
      ruleId, now: quietHitTs + 5_000, title: "dup", summary: "dup",
    }), BG);
    expect(dup).toEqual({ settled: false, reason: "already_triggered" });

    // Polling check 1 minute later during Quiet Hours: watch rule is `triggered`, so 0 rules match further events!
    const afterHitSnap = await harness.snapshot(AssistantDoc, BG);
    expect(afterHitSnap?.watchRules?.find((r) => r.id === ruleId)?.status).toBe("triggered");
    expect(evaluateWatchRulesForEvents(afterHitSnap?.watchRules, [matchingEvent], quietHitTs + 60_000).deterministicMatches)
      .toHaveLength(0);

    // Attempt drain while still in Quiet Hours (03:00 UTC) -> nothing drained, obligation remains deferred
    const midNightDrain = await harness.commit((tx) => drainDeferredQuietHoursObligationsInTx(tx, { now: stillQuietTs }), BG);
    expect(midNightDrain).toEqual({ stillQuiet: true, drained: [], cancelledIds: [] });

    // Awake at 08:05 UTC (even though `onceRule.expiresAt` was 04:00 UTC, the 01:30 hit was valid!) -> drained & promoted to `owed`
    const awakeDrain = await harness.commit((tx) => drainDeferredQuietHoursObligationsInTx(tx, { now: awakeTs }), BG);
    expect(awakeDrain.stillQuiet).toBe(false);
    expect(awakeDrain.cancelledIds).toEqual([]);
    expect(awakeDrain.drained).toHaveLength(2);
    const prDrained = awakeDrain.drained.find((d) => d.commitment.id === settled.commitment.id)!;
    expect(prDrained.commitment.status).toBe("owed");
    expect(prDrained.delivery?.deliveryStatus).toBe("owed");
    expect(prDrained.delivery?.reviewOutcome).toBe("pending");

    // MF-08: Forged/missing/cross-conversation publicationRef MUST be rejected with 409 `unverified_commitment_fulfillment`
    await expect(harness.commit((tx) => settleWorkCommitmentInTx(tx, {
      id: settled.commitment.id, status: "fulfilled", publicationRef: `pub:${prCid}:88`, now: awakeTs + 500,
    }), BG)).rejects.toMatchObject({ status: 409, code: "unverified_commitment_fulfillment" });
    await expect(harness.commit((tx) => settleWorkCommitmentInTx(tx, {
      id: settled.commitment.id, status: "fulfilled", now: awakeTs + 500,
    }), BG)).rejects.toMatchObject({ status: 409, code: "unverified_commitment_fulfillment" });

    // Append a real ContentPublicationEntry on target conversation -> fulfills obligation cleanly
    const realPubRef = await harness.commit(async (tx) => {
      const entry = await tx.appendEntry(ContentPublicationEntry, prCid as ConversationId, {
        data: {
          parts: [{ partId: "p1", type: "markdown", text: "PR #402 已通过" }],
          fallbackText: "PR #402 已通过", commitmentId: settled.commitment.id, createdAt: awakeTs + 900,
        } as never,
      });
      return `pub:${prCid}:${Number(entry.id)}`;
    }, BG);
    const fulfilled = await harness.commit((tx) => settleWorkCommitmentInTx(tx, {
      id: settled.commitment.id, status: "fulfilled", publicationRef: realPubRef, now: awakeTs + 1_000,
    }), BG);
    expect(fulfilled.status).toBe("fulfilled");
    const finalDelivery = (await harness.snapshot(ProactiveDeliveryDoc, BG))?.records[settled.delivery.key];
    expect(finalDelivery?.deliveryStatus).toBe("published");
    expect(finalDelivery?.publicationRef).toBe(realPubRef);

    // If a finite watch hits in Quiet Hours and the user subsequently deletes/cancels the watch rule before morning,
    // `drainDeferredQuietHoursObligationsInTx` cancels the revoked obligation instead of delivering stale output
    const revokedDrain = await harness.commit(async (tx) => {
      const asst = await tx.doc(AssistantDoc);
      const tempRule = createWatchRuleInDoc(asst, {
        label: "夜间临时关注", mode: "once", apps: ["lark"], keywords: ["deploy"], targetTopicId: "topic-pr",
      }, quietHitTs);
      const hit = await settleFiniteWatchHitInTx(tx, {
        ruleId: tempRule.id, now: quietHitTs + 10_000, topicId: "topic-pr", conversationId: prCid,
        sourceApp: "lark", title: "临时部署完成", summary: "已被用户删规则撤权",
      });
      if (!hit.settled) throw new Error("expected temp hit settled");
      deleteWatchRuleInDoc(asst, tempRule.id);
      return { hit, res: await drainDeferredQuietHoursObligationsInTx(tx, { now: awakeTs + 10_000 }) };
    }, BG);
    expect(revokedDrain.res.cancelledIds).toContain(revokedDrain.hit.commitment.id);
    expect(revokedDrain.res.drained.some((d) => d.commitment.id === revokedDrain.hit.commitment.id)).toBe(false);
  });

  it("Counterexample #12: enforces single-winner generation CAS under concurrent timer vs early Worker receipt, survives SQLite restart, and supports OngoingTasks one-click controls", async () => {
    const dir = useTempDir("kulo-p1-cb-sqlite-");
    const dbPath = path.join(dir, "continuity.sqlite");
    const baseNow = Date.UTC(2026, 11, 25, 10, 0, 0);
    const clock = { now: baseNow };

    const first = await openHarness(dbPath);
    const { ongoing } = createOngoingHarness(first.harness, clock);

    const { raceCb, dueOnRestartCb, futureOnRestartCb, uiCancelCb } = await first.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      st.topics = {
        root: { id: "root", conversationId: 1, title: "主对话", createdAt: baseNow, updatedAt: baseNow },
        "topic-ops": { id: "topic-ops", conversationId: 22, title: "灰度发布跟进", createdAt: baseNow, updatedAt: baseNow },
      };
      st.conversationToTopic = { "1": "root", "22": "topic-ops" };
      const goal = await createGoalInTx(tx, {
        id: "goal-rollout", topicId: "topic-ops", conversationId: 22,
        userWords: "帮我盯灰度发布半小时后的错误率", assistantDistillation: "30 分钟后复查灰度错误率并汇报",
        stopCondition: "错误率平稳或触发回滚告警", deliveryTarget: "topic-ops", now: baseNow,
      });
      const race = await scheduleCheckBackInTx(tx, {
        id: "cb-race", goalId: goal.id, topicId: "topic-ops", conversationId: 22,
        title: "复查灰度 5xx 指标", dueAt: baseNow + 30_000,
        stopCondition: "灰度完成", deliveryTarget: "topic-ops", now: baseNow,
      });
      const dueRestart = await scheduleCheckBackInTx(tx, {
        id: "cb-overdue", goalId: goal.id, topicId: "topic-ops", conversationId: 22,
        title: "重启前已到期的单次复查", dueAt: baseNow + 60_000,
        stopCondition: "检查完成", deliveryTarget: "topic-ops", now: baseNow,
      });
      const futureRestart = await scheduleCheckBackInTx(tx, {
        id: "cb-upcoming", goalId: goal.id, topicId: "topic-ops", conversationId: 22,
        title: "重启后尚未到期的单次复查", dueAt: baseNow + 600_000,
        stopCondition: "检查完成", deliveryTarget: "topic-ops", now: baseNow,
      });
      const uiCancel = await scheduleCheckBackInTx(tx, {
        id: "cb-ui", goalId: goal.id, topicId: "root", conversationId: 1,
        title: "用户面板可一键取消的复查", dueAt: baseNow + 900_000,
        stopCondition: "用户取消或到期", deliveryTarget: "root", now: baseNow,
      });
      return { raceCb: race, dueOnRestartCb: dueRestart, futureOnRestartCb: futureRestart, uiCancelCb: uiCancel };
    }, BG);

    // Concurrent race (`Promise.all`) between early Worker receipt (t - 1000ms) and due timer (t) on the exact same generation
    const dueTs = raceCb.dueAt;
    const [receiptAttempt, timerAttempt] = await Promise.all([
      claimCheckBack(first.harness, {
        id: raceCb.id, expectedGeneration: raceCb.generation, claimant: "receipt", now: dueTs - 1_000,
      }),
      claimCheckBack(first.harness, {
        id: raceCb.id, expectedGeneration: raceCb.generation, claimant: "timer", now: dueTs,
      }),
    ]);

    const winners = [receiptAttempt, timerAttempt].filter((r) => r.claimed);
    const losers = [receiptAttempt, timerAttempt].filter((r) => !r.claimed);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(winners[0]!.claimed && winners[0]!.record.status).toBe("claimed");
    expect(winners[0]!.claimed && winners[0]!.record.generation).toBe(raceCb.generation + 1);
    expect(!losers[0]!.claimed && losers[0]!.reason).toBe("already_claimed");

    // Finalize the single winner so it becomes `completed`
    const winnerGen = winners[0]!.record!.generation;
    const completed = await first.harness.commit((tx) => completeCheckBackInTx(tx, {
      id: raceCb.id, expectedGeneration: winnerGen, outcome: "错误率 0.01%，灰度正常", now: dueTs + 100,
    }), BG);
    expect(completed?.status).toBe("completed");

    // OngoingTasks projection & one-click pause / resume / reschedule / archive / restore / cancel
    const list0 = (await ongoing.list()).tasks;
    const uiRow0 = list0.find((t) => t.id === `checkback:${uiCancelCb.id}`)!;
    expect(uiRow0).toMatchObject({
      id: `checkback:${uiCancelCb.id}`, source: "checkin", sourceId: uiCancelCb.id,
      trigger: "单次复查", status: "active", enabled: true, nextRunAt: uiCancelCb.dueAt,
    });
    expect(uiRow0.actions).toEqual(expect.arrayContaining(["reschedule", "pause", "cancel", "archive"]));

    // Pause -> Resume -> Reschedule -> Archive -> Restore -> One-click Cancel
    const afterPause = (await ongoing.act({ id: uiRow0.id, version: uiRow0.version, action: "pause" }))
      .tasks.find((t) => t.id === uiRow0.id)!;
    expect(afterPause.status).toBe("paused");
    expect(afterPause.actions).toContain("resume");

    const afterResume = (await ongoing.act({ id: afterPause.id, version: afterPause.version, action: "resume" }))
      .tasks.find((t) => t.id === uiRow0.id)!;
    expect(afterResume.status).toBe("active");

    const newDueAt = baseNow + 1_200_000;
    const afterReschedule = (await ongoing.act({ id: afterResume.id, version: afterResume.version, action: "reschedule", at: newDueAt }))
      .tasks.find((t) => t.id === uiRow0.id)!;
    expect(afterReschedule.nextRunAt).toBe(newDueAt);

    const afterArchive = (await ongoing.act({ id: afterReschedule.id, version: afterReschedule.version, action: "archive" }))
      .tasks.find((t) => t.id === uiRow0.id)!;
    expect(afterArchive.archived).toBe(true);
    expect(afterArchive.actions).toContain("restore");

    const afterRestore = (await ongoing.act({ id: afterArchive.id, version: afterArchive.version, action: "restore" }))
      .tasks.find((t) => t.id === uiRow0.id)!;
    expect(afterRestore.archived).toBe(false);

    const afterCancel = (await ongoing.act({ id: afterRestore.id, version: afterRestore.version, action: "cancel" }))
      .tasks.find((t) => t.id === uiRow0.id)!;
    expect(afterCancel.status).toBe("cancelled");
    expect(afterCancel.enabled).toBe(false);

    // Old timer attempting to claim the cancelled check_back gets `{ claimed: false, reason: "cancelled" }`
    const cancelledClaim = await claimCheckBack(first.harness, {
      id: uiCancelCb.id, expectedGeneration: 1, claimant: "timer", now: newDueAt,
    });
    expect(cancelledClaim.claimed).toBe(false);
    if (!cancelledClaim.claimed) expect(cancelledClaim.reason).toBe("cancelled");

    // Simulate process restart across real SQLite storage at `baseNow + 120_000`
    // (`dueOnRestartCb` @ +60s is now overdue; `futureOnRestartCb` @ +600s is still upcoming; `raceCb` & `uiCancelCb` are terminal)
    await first.close();
    const restartNow = baseNow + 120_000;
    const second = await openHarness(dbPath);
    const recovered = await second.harness.commit(async (tx) => {
      const due = await collectDueCheckBacksInTx(tx, restartNow);
      const full = await recoverCheckBacksInTx(tx, restartNow);
      return { due, full };
    }, BG);

    expect(recovered.due.map((c) => c.id)).toEqual([dueOnRestartCb.id]);
    expect(recovered.full.due.map((c) => c.id)).toEqual([dueOnRestartCb.id]);
    expect(recovered.full.upcoming.map((c) => c.id)).toEqual([futureOnRestartCb.id]);
    expect(recovered.full.upcoming[0]!.status).toBe("pending");

    // Also verify `OngoingTasks.revoke` pauses check_backs on affected topic and invalidates stale generation
    const secondOngoing = createOngoingHarness(second.harness, { now: restartNow }).ongoing;
    const preRevokeGen = recovered.full.upcoming[0]!.generation;
    const revokedCount = await secondOngoing.revoke({ changedOwner: "topic-ops" });
    expect(revokedCount).toBeGreaterThanOrEqual(2);
    const postRevokeClaim = await second.harness.commit((tx) => claimCheckBackInTx(tx, {
      id: futureOnRestartCb.id, expectedGeneration: preRevokeGen, claimant: "timer", now: futureOnRestartCb.dueAt,
    }), BG);
    expect(postRevokeClaim.claimed).toBe(false);
    if (!postRevokeClaim.claimed) expect(postRevokeClaim.reason).toBe("paused");
    await second.close();
  });

  it("validates GoalRecord assetId/path redlines, DecisionBasis revision, inferred WorkCommitment evidence, and queryAuthorizedAgendaInTx direct-chat isolation", async () => {
    const { harness } = await openHarness();
    const now = Date.UTC(2026, 11, 25, 14, 0, 0);

    await harness.commit(async (tx) => {
      const [st, asst, checks] = await Promise.all([
        tx.doc(KuloStateDoc), tx.doc(AssistantDoc), tx.doc(KuloMainCheckinsDoc),
      ]);
      st.topics = {
        root: { id: "root", conversationId: 1, title: "Kulo 主对话", createdAt: now, updatedAt: now },
        "topic-shared": {
          id: "topic-shared", conversationId: 10, title: "联合架构评审",
          collaboration: { kind: "group", members: ["kulo", "coder"], revision: 1 },
          createdAt: now, updatedAt: now,
        },
        "topic-coder-dm": {
          id: "topic-coder-dm", conversationId: 99, title: "与 Coder 的私聊",
          collaboration: { kind: "direct", members: ["coder"], revision: 1 },
          createdAt: now, updatedAt: now,
        },
      };
      st.conversationToTopic = { "1": "root", "10": "topic-shared", "99": "topic-coder-dm" };
      st.tickets = {
        "T-ROOT": {
          id: "T-ROOT", commandId: "c1", title: "Kulo 发起的基准测试", goal: "bench", scope: "packages/hub",
          role: "coder", status: "running", envId: "local", workspaceDir: "/ws",
          originTopicId: "root", originConversationId: 1, createdAt: now, updatedAt: now,
        },
        "T-CODER-SECRET": {
          id: "T-CODER-SECRET", commandId: "c2", title: "Coder 私聊机密薪酬脚本", goal: "secret", scope: "hr",
          role: "coder", status: "running", envId: "local", workspaceDir: "/ws-hr",
          originTopicId: "topic-coder-dm", originConversationId: 99, createdAt: now, updatedAt: now,
        },
      };
      createWatchRuleInDoc(asst, { label: "Root 公开告警", mode: "continuous", apps: ["lark"], targetTopicId: "root" }, now);
      createWatchRuleInDoc(asst, { label: "Coder 私聊专属监控", mode: "continuous", apps: ["lark"], targetTopicId: "topic-coder-dm" }, now);
      checks.checkins["chk-root"] = {
        id: "chk-root", title: "每日构建巡检", topicId: "root", boundConversationId: 1,
        enabled: true, delivery: "changes_only", schedule: { kind: "daily", hour: 9, minute: 0, timezone: "UTC" },
        nextRunAt: now + 3_600_000, version: 1, createdAt: now, updatedAt: now,
      };
      checks.checkins["chk-coder-dm"] = {
        id: "chk-coder-dm", title: "Coder 私聊定时检查", topicId: "topic-coder-dm", boundConversationId: 99,
        enabled: true, delivery: "always", schedule: { kind: "daily", hour: 10, minute: 0, timezone: "UTC" },
        nextRunAt: now + 3_600_000, version: 1, createdAt: now, updatedAt: now,
      };
    }, BG);

    // 1. GoalRecord + short checkpoints + assetId reference (strictly rejecting bare filesystem paths)
    const goal = await harness.commit(async (tx) => {
      const created = await createGoalInTx(tx, {
        id: "goal-migration", topicId: "root", conversationId: 1, projectId: "proj-1",
        userWords: "把网关鉴权切到新 token 并附上压测报告", assistantDistillation: "完成网关新 token 切换与压测核验",
        owner: "kulo", supervisors: ["architect"],
        acceptanceCriteria: [{ id: "ac-1", description: "压测 P99 < 50ms", required: true }],
        stopCondition: "压测达标并交付附件", deliveryTarget: "root",
        checkpoints: [{ summary: "已完成灰度配置核对", assetId: "att_bench_v1" }],
        now,
      });
      return appendGoalCheckpointInTx(tx, {
        goalId: created.id, summary: "第二轮压测 P99=38ms，长报告见托管资产", assetId: "att_bench_v2",
        madeProgress: true, researchOutputFingerprint: "fp-v2", now: now + 1_000,
      });
    }, BG);
    expect(goal.checkpoints).toHaveLength(2);
    expect(goal.checkpoints[1]!.assetId).toBe("att_bench_v2");
    expect(goal.consecutiveNoProgress).toBe(0);

    await expect(harness.commit((tx) => appendGoalCheckpointInTx(tx, {
      goalId: goal.id, summary: "错误传入裸路径资产", assetId: "/Users/alice/.kulo/report.html", now,
    }), BG)).rejects.toMatchObject({ code: "bare_path_forbidden" });

    await expect(harness.commit((tx) => appendGoalCheckpointInTx(tx, {
      goalId: goal.id, summary: "产物落在 /Users/alice/secret/output.md 请直接读", now,
    }), BG)).rejects.toMatchObject({ code: "bare_path_forbidden" });

    // 2. DecisionBasisRecord active -> challenged -> revised with replacement claim
    const basisLifecycle = await harness.commit(async (tx) => {
      const b1 = await recordDecisionBasisInTx(tx, {
        id: "basis-1", goalId: goal.id, topicId: "root", conversationId: 1,
        claim: "建议周四晚直切流量，预计停机 0 秒",
        assumptions: ["上游 Redis 双写已就绪"], evidenceRefs: ["msg:101"],
        sourceWatermarks: { lark: "wm-1" }, now,
      });
      await reviewDecisionBasisInTx(tx, { id: b1.id, status: "challenged", now: now + 500 });
      return reviewDecisionBasisInTx(tx, {
        id: b1.id, status: "revised",
        replacement: {
          id: "basis-2", claim: "撤回周四直切建议：Redis 从库同步延迟 12s，改为先切 5% 读流量",
          assumptions: ["从库复制延迟修复前不全量切"], evidenceRefs: ["msg:101", "metric:redis-lag-12s"],
        },
        now: now + 1_000,
      });
    }, BG);
    expect(basisLifecycle.previous.status).toBe("revised");
    expect(basisLifecycle.previous.revisedBy).toBe("basis-2");
    expect(basisLifecycle.replacement?.status).toBe("active");

    // 3. WorkCommitmentRecord: `inferred` MUST reject missing evidenceRefs or missing/zero recordedAt
    await expect(harness.commit((tx) => recordWorkCommitmentInTx(tx, {
      topicId: "root", conversationId: 1, actor: "user",
      summary: "明天补发合同附件", epistemic: "inferred", evidenceRefs: [], recordedAt: now,
    }), BG)).rejects.toMatchObject({ code: "invalid_inferred_commitment" });

    await expect(harness.commit((tx) => recordWorkCommitmentInTx(tx, {
      topicId: "root", conversationId: 1, actor: "user",
      summary: "明天补发合同附件", epistemic: "inferred", evidenceRefs: ["lark:msg:205"],
    }), BG)).rejects.toMatchObject({ code: "invalid_inferred_commitment" });

    // Seed authorized root/shared records vs private Coder DM records
    await harness.commit(async (tx) => {
      await recordWorkCommitmentInTx(tx, {
        id: "commit-spoofed-topic", topicId: "root", conversationId: 99,
        actor: "kulo", summary: "伪造 root topicId 但会话属于 Coder 私聊", epistemic: "confirmed",
        evidenceRefs: ["chat:99:2"], recordedAt: now, now,
      });
      await recordWorkCommitmentInTx(tx, {
        id: "commit-root", goalId: goal.id, topicId: "root", conversationId: 1,
        actor: "user", summary: "明天中午前补发报价附件", epistemic: "inferred",
        evidenceRefs: ["lark:msg:205"], recordedAt: now, dueAt: now + 43_200_000, now,
      });
      await recordWorkCommitmentInTx(tx, {
        id: "commit-shared", topicId: "topic-shared", conversationId: 10,
        actor: "kulo", summary: "联合评审会后发纪要", epistemic: "confirmed",
        evidenceRefs: ["chat:10:3"], recordedAt: now, now,
      });
      await createGoalInTx(tx, {
        id: "goal-coder-private", topicId: "topic-coder-dm", conversationId: 99,
        userWords: "私下帮我算下期权方案", assistantDistillation: "Coder 私聊未公开期权测算",
        owner: "coder", stopCondition: "仅私聊展示", deliveryTarget: "topic-coder-dm", now,
      });
      await recordWorkCommitmentInTx(tx, {
        id: "commit-coder-private", topicId: "topic-coder-dm", conversationId: 99,
        actor: "kulo", summary: "Coder 私聊承诺不外泄", epistemic: "confirmed",
        evidenceRefs: ["chat:99:1"], recordedAt: now, now,
      });
      await scheduleCheckBackInTx(tx, {
        id: "cb-coder-private", goalId: "goal-coder-private", topicId: "topic-coder-dm", conversationId: 99,
        title: "Coder 私聊复查", dueAt: now + 60_000, stopCondition: "done", deliveryTarget: "topic-coder-dm", now,
      });
    }, BG);

    // 4. queryAuthorizedAgendaInTx: Root Kulo live user turn sees `root` & `topic-shared` (where `kulo` is member),
    //    NEVER sees `topic-coder-dm` private direct chat records!
    const { rootAgenda, autoTurnAgenda, coderDmAgenda, workerAgenda } = await harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      const rootCaller = resolveScheduleCallerFromState(st, { conversationId: 1, topicId: "root", isAutomaticTurn: false });
      const autoCaller = resolveScheduleCallerFromState(st, { conversationId: 1, topicId: "root", isAutomaticTurn: true });
      const coderCaller = resolveScheduleCallerFromState(st, { conversationId: 99, topicId: "topic-coder-dm", isAutomaticTurn: false });
      const workerCaller = resolveScheduleCallerFromState(st, { conversationId: 1, topicId: "root", isWorker: true, isAutomaticTurn: false });
      return {
        rootAgenda: await queryAuthorizedAgendaInTx(tx, { caller: rootCaller, now }),
        autoTurnAgenda: await queryAuthorizedAgendaInTx(tx, autoCaller, { now }),
        coderDmAgenda: await queryAuthorizedAgendaInTx(tx, { caller: coderCaller, now }),
        workerAgenda: await queryAuthorizedAgendaInTx(tx, { caller: workerCaller, now }),
      };
    }, BG);

    const serializedRoot = JSON.stringify(rootAgenda);
    expect(rootAgenda.goals.map((g) => g.id)).toEqual(["goal-migration"]);
    expect(rootAgenda.commitments.map((c) => c.id).sort()).toEqual(["commit-root", "commit-shared"]);
    expect(rootAgenda.tickets.map((t) => t.id)).toEqual(["T-ROOT"]);
    expect(rootAgenda.checkins.map((c) => c.id)).toEqual(["chk-root"]);
    expect(serializedRoot).not.toContain("topic-coder-dm");
    expect(serializedRoot).not.toContain("期权");
    expect(serializedRoot).not.toContain("薪酬");
    expect(serializedRoot).not.toContain("Coder 私聊");

    // Automatic wake turn on root cannot cross-read even `topic-shared`
    expect(autoTurnAgenda.commitments.map((c) => c.id)).toEqual(["commit-root"]);

    // Coder inside Coder's own direct chat sees only `topic-coder-dm`, not `root`
    expect(coderDmAgenda.goals.map((g) => g.id)).toEqual(["goal-coder-private"]);
    expect(coderDmAgenda.tickets.map((t) => t.id)).toEqual(["T-CODER-SECRET"]);

    // Background worker gets zero agenda visibility
    expect(workerAgenda.items).toHaveLength(0);
  });

  it("suppresses unedited proactive-preferences.md (0 chars), applies edited plain-language rules, and never treats single-card dismiss as permanent unsubscribe", async () => {
    expect(IDENTITY_FILES).toEqual(["SOUL.md", "proactive-preferences.md"]);
    expect(isUneditedIdentityPlaceholder(PROACTIVE_PREFERENCES_FILE, "")).toBe(true);
    expect(isUneditedIdentityPlaceholder(PROACTIVE_PREFERENCES_FILE, KULO_IDENTITY_TEMPLATES[PROACTIVE_PREFERENCES_FILE])).toBe(true);
    expect(isUneditedIdentityPlaceholder(PROACTIVE_PREFERENCES_FILE, KULO_IDENTITY_TEMPLATES_ZH[PROACTIVE_PREFERENCES_FILE])).toBe(true);
    expect(isUneditedIdentityPlaceholder(
      PROACTIVE_PREFERENCES_FILE,
      `\r\n${KULO_IDENTITY_TEMPLATES_ZH[PROACTIVE_PREFERENCES_FILE].replace(/\n/g, "  \r\n")}\r\n`,
    )).toBe(true);

    // 1. Prompt injection: unedited `proactive-preferences.md` injects strictly 0 characters!
    const dir = useTempDir("kulo-proactive-prefs-");
    writeTree(dir, {
      "SOUL.md": KULO_IDENTITY_TEMPLATES_ZH["SOUL.md"],
      "proactive-preferences.md": KULO_IDENTITY_TEMPLATES_ZH["proactive-preferences.md"],
    });
    expect(readIdentityContext(dir).map((d) => d.file)).toEqual(["SOUL.md"]);

    const basePrompt = buildMainBrainSystemPromptAppend({
      agentName: "Kulo", language: "zh", kind: "hermes", posture: "isolated_brain",
    });
    const withUneditedPrefs = buildMainBrainSystemPromptAppend({
      agentName: "Kulo", language: "zh", kind: "hermes", posture: "isolated_brain",
      identityDocuments: [{ file: PROACTIVE_PREFERENCES_FILE, text: KULO_IDENTITY_TEMPLATES_ZH[PROACTIVE_PREFERENCES_FILE] }],
    });
    expect(withUneditedPrefs).toBe(basePrompt);
    expect(withUneditedPrefs.length - basePrompt.length).toBe(0);

    // 2. Direct CAS save & rollback without `dualSignConfirmed` (same tier as `saveRelationship`)
    const idFiles = new KuloIdentityFiles(() => ({ directory: dir, directoryRevision: 1 }), { getLanguage: () => "zh-CN" });
    const initialRead = await idFiles.read(PROACTIVE_PREFERENCES_FILE);
    expect(initialRead.exists).toBe(true);

    const editedText = [
      "# 主动提醒偏好",
      "- 晚上 22:30 到次日 08:00 免打扰，非紧急事项留到早上说",
      "- 关于「促销活动」以后别再提醒我了",
      "- 免打扰话题：周报催交、团建投票",
      "- 暂停早报",
    ].join("\n");
    const saved = await idFiles.saveProactivePreferences({
      expected: initialRead.version,
      content: editedText,
      summary: "记录静默时段与促销话题免打扰",
    });
    expect(saved.unchanged).toBe(false);
    expect(saved.backupId).toMatch(/^proactive-preferences\.md\./);

    // Edited `proactive-preferences.md` now injects into identity context & Plane 3 delta
    const activeDocs = readIdentityContext(dir);
    expect(activeDocs.map((d) => d.file)).toEqual(["SOUL.md", "proactive-preferences.md"]);
    const delta = buildMainBrainIdentityDelta({ language: "zh", identityDocuments: activeDocs });
    expect(delta).toContain("## proactive-preferences.md");
    expect(delta).toContain("促销活动");

    // Evaluate plain-language rules
    const nightEval = evaluateProactivePreferencesText(editedText, {
      track: "unrequested", kind: "reminder", title: "普通事项跟进",
      nowMs: Date.UTC(2026, 11, 25, 23, 15, 0), timezone: "UTC",
    });
    expect(nightEval).toMatchObject({ allowed: false, action: "defer_quiet_hours", quietWindow: { start: "22:30", end: "08:00" } });

    const daytimeTs = Date.UTC(2026, 11, 25, 11, 0, 0);
    const mutedEval = evaluateProactivePreferencesText(editedText, {
      track: "unrequested", kind: "reminder", title: "双十二促销活动通知",
      summary: "商城满减券即将过期", nowMs: daytimeTs, timezone: "UTC",
    });
    expect(mutedEval).toMatchObject({ allowed: false, action: "suppress_muted_topic" });

    const briefEval = evaluateProactivePreferencesText(editedText, {
      track: "unrequested", kind: "morning_brief", title: "今日晨报",
      nowMs: daytimeTs, timezone: "UTC",
    });
    expect(briefEval).toMatchObject({ allowed: false, action: "suppress_morning_brief", morningBriefDisabled: true });

    const normalEval = evaluateProactivePreferencesText(editedText, {
      track: "unrequested", kind: "decision_revision", title: "数据库迁移风险复核",
      summary: "发现新延迟证据", nowMs: daytimeTs, timezone: "UTC",
    });
    expect(normalEval).toMatchObject({ allowed: true, action: "allow" });

    // Appending a directive underneath the default template intro paragraph yields zero false-positive muted topics
    const appendedUnderTemplate = `${KULO_IDENTITY_TEMPLATES_ZH[PROACTIVE_PREFERENCES_FILE]}\n- 关于「理财推销」以后别提醒\n`;
    const appendedEval = evaluateProactivePreferencesText(appendedUnderTemplate, {
      track: "unrequested", kind: "reminder", title: "话题进展跟进", nowMs: daytimeTs, timezone: "UTC",
    });
    expect(appendedEval).toMatchObject({ allowed: true, action: "allow", mutedTopics: ["理财推销"] });

    // 3. Single-card `dismiss` NEVER writes `proactive-preferences.md` and NEVER counts as permanent unsubscribe
    expect(shouldPersistProactivePreferenceForCardAction("dismiss")).toBe(false);
    expect(shouldPersistProactivePreferenceForCardAction("snooze")).toBe(false);
    expect(shouldPersistProactivePreferenceForCardAction("resolve")).toBe(false);
    expect(shouldPersistProactivePreferenceForCardAction("explicit_unsubscribe")).toBe(true);

    const { harness } = await openHarness();
    await harness.commit(async (tx) => {
      const asst = await tx.doc(AssistantDoc);
      const card = upsertAssistantCardInDoc(asst, {
        situationId: "sit-once", situationKey: "lark:deploy-notice", kind: "fyi",
        sourceApp: "lark", sourceLabel: "飞书", title: "构建提示", summary: "单次划掉此卡片", now: daytimeTs,
      });
      card.status = "dismissed";
    }, BG);

    // File on disk is untouched by card dismissal, and a future candidate on the same topic with `dismissedOnce: true` remains allowed!
    const afterCardDismissRead = await idFiles.read(PROACTIVE_PREFERENCES_FILE);
    expect(afterCardDismissRead.version).toEqual(saved.version);
    expect(afterCardDismissRead.content).not.toContain("构建提示");
    expect(evaluateProactivePreferencesText(afterCardDismissRead.content, {
      track: "unrequested", kind: "reminder", title: "构建提示：新版本待验证",
      dismissedOnce: true, dismissCount: 1, nowMs: daytimeTs, timezone: "UTC",
    })).toMatchObject({ allowed: true, action: "allow" });

    // Rollback `proactive-preferences.md` restores the unedited template (which suppresses back to 0 chars!)
    const rolled = await idFiles.rollbackProactivePreferences({
      expected: saved.version, backupId: saved.backupId!, summary: "回滚至默认模板",
    });
    expect(rolled.unchanged).toBe(false);
    expect(readIdentityContext(dir).map((d) => d.file)).toEqual(["SOUL.md"]);
  });

  it("Cross-module 1 (Agenda explicit handoff visibility + Counterexample #14): surfaces sanitized summaries only for valid explicit supervisor/owner grants and revokes on authEpoch drift", async () => {
    const { harness } = await openHarness();
    await harness.root(BG);
    const now = Date.UTC(2026, 11, 25, 12, 0, 0);
    const { eSupId, eOwnId } = await harness.commit(async (tx) => {
      const eSup = await tx.appendEntry(KuloUserEntry, 1 as ConversationId, { data: { text: "@Kulo 支付网关灰度这个目标帮我盯一下" } });
      const eOwn = await tx.appendEntry(KuloUserEntry, 1 as ConversationId, { data: { text: "@Kulo 网关连接池调优这个任务接下来你来接手负责" } });
      return { eSupId: Number(eSup.id), eOwnId: Number(eOwn.id) };
    }, BG);

    await harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      st.activeRootConversationId = 1;
      st.workspaceAgents = {
        kulo: { id: "kulo", name: "Kulo", enabled: true, revision: 1, bindingRevision: 1 } as never,
        coder: { id: "coder", name: "Coder", enabled: true, topicId: "topic-coder-dm", revision: 1, bindingRevision: 1 } as never,
      };
      st.topics = {
        root: { id: "root", title: "Kulo", conversationId: 1, createdAt: now, updatedAt: now },
        "topic-coder-dm": {
          id: "topic-coder-dm", title: "Coder 私聊", conversationId: 99, createdAt: now, updatedAt: now,
          collaboration: { kind: "direct", members: ["coder"], revision: 1 },
        },
      };
      st.conversationToTopic = { "1": "root", "99": "topic-coder-dm" };
      st.tickets = {
        "T-CODER-GRANTED": {
          id: "T-CODER-GRANTED", commandId: "cmd-1", title: "网关连接池调优", goal: "降低连接超时率",
          scope: "write", role: "coder", status: "running", envId: "local", workspaceDir: "/tmp",
          workerConversationId: 201, runEpoch: 1, createdAt: now, updatedAt: now,
          originTopicId: "topic-coder-dm", originConversationId: 99,
          contextSummary: "私聊敏感背景：王五绩效复议细节与未公开薪酬包",
          memberUpdates: ["私聊草稿含敏感人事讨论"],
          memberExecution: {
            version: 1, memberId: "coder", name: "Coder", authorId: "coder", mode: "self", scope: "private",
            instructions: "私聊原始指令：勿外传王五调薪数据", grantKey: "gk-1", assistant: { provider: "openai", modelId: "m" },
          },
          latestReport: { state: "progress", summary: "连接池压测完成，密钥 sk-secret1234567890abcdef 已轮换", at: now + 10 },
        } as never,
        "T-CODER-PRIVATE": {
          id: "T-CODER-PRIVATE", commandId: "cmd-2", title: "未公开并购代号 Project-Vesper 测算", goal: "私密测算",
          scope: "read", role: "coder", status: "running", envId: "local", workspaceDir: "/tmp",
          workerConversationId: 202, runEpoch: 1, createdAt: now, updatedAt: now,
          originTopicId: "topic-coder-dm", originConversationId: 99,
        } as never,
      };

      await createGoalInTx(tx, {
        id: "goal-coder-granted", topicId: "topic-coder-dm", conversationId: 99,
        userWords: "私聊原话：顺便记一下赵六期权包，先把支付网关灰度验证盯完",
        assistantDistillation: "完成支付网关灰度验证",
        owner: "coder", stopCondition: "灰度零错误", deliveryTarget: "topic-coder-dm", now,
      });
      await createGoalInTx(tx, {
        id: "goal-coder-unshared", topicId: "topic-coder-dm", conversationId: 99,
        userWords: "私聊保密：独立私募条款对比", assistantDistillation: "Coder 私聊保密条款对比",
        owner: "coder", stopCondition: "仅私聊可见", deliveryTarget: "topic-coder-dm", now,
      });
      await recordWorkCommitmentInTx(tx, {
        id: "commit-coder-unshared", topicId: "topic-coder-dm", conversationId: 99,
        actor: "kulo", summary: "Coder 私聊独立承诺绝不进入 Kulo Agenda", epistemic: "confirmed",
        evidenceRefs: ["chat:99:8"], recordedAt: now, now,
      });

      const rootCaller = resolveScheduleCallerFromState(st, { conversationId: 1, topicId: "root", isAutomaticTurn: false });
      await transferWorkAuthorityInTx(tx, {
        caller: rootCaller, targetKey: "goal:goal-coder-granted", kind: "goal", topicId: "topic-coder-dm",
        initialOwnerId: "coder", mode: "supervisor", targetAgentId: "kulo",
        userText: "@Kulo 支付网关灰度这个目标帮我盯一下", grantedByEntryId: eSupId, now: now + 20,
      });
      await transferWorkAuthorityInTx(tx, {
        caller: rootCaller, targetKey: "ticket:T-CODER-GRANTED", kind: "ticket", topicId: "topic-coder-dm",
        initialOwnerId: "coder", mode: "owner", targetAgentId: "kulo",
        userText: "@Kulo 网关连接池调优这个任务接下来你来接手负责", grantedByEntryId: eOwnId, now: now + 30,
      });
    }, BG);

    const { liveAgenda, autoAgenda } = await harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      const liveRoot = resolveScheduleCallerFromState(st, { conversationId: 1, topicId: "root", isAutomaticTurn: false });
      const autoRoot = resolveScheduleCallerFromState(st, { conversationId: 1, topicId: "root", isAutomaticTurn: true });
      return {
        liveAgenda: await queryAuthorizedAgendaInTx(tx, { caller: liveRoot, now }),
        autoAgenda: await queryAuthorizedAgendaInTx(tx, { caller: autoRoot, now }),
      };
    }, BG);

    expect(liveAgenda.goals.map((g) => g.id)).toEqual(["goal-coder-granted"]);
    expect(liveAgenda.tickets.map((t) => t.id)).toEqual(["T-CODER-GRANTED"]);
    expect(liveAgenda.commitments).toEqual([]);
    expect(liveAgenda.items.find((i) => i.id === "T-CODER-GRANTED")?.owner).toBe("kulo");
    expect(liveAgenda.items.find((i) => i.id === "goal-coder-granted")?.owner).toBe("coder");

    // Minimal summary guarantee + Counterexample #14: raw private dialogue & un-transferred items NEVER leak!
    const dumped = JSON.stringify(liveAgenda);
    expect(dumped).not.toContain("赵六");
    expect(dumped).not.toContain("期权包");
    expect(dumped).not.toContain("王五");
    expect(dumped).not.toContain("薪酬包");
    expect(dumped).not.toContain("sk-secret1234567890abcdef");
    expect(dumped).not.toContain("Project-Vesper");
    expect(dumped).not.toContain("goal-coder-unshared");
    expect(dumped).not.toContain("commit-coder-unshared");

    // Automatic wake turn on root never cross-reads another member's direct topic even with grants
    expect(autoAgenda.goals).toEqual([]);
    expect(autoAgenda.tickets).toEqual([]);

    // Once topic state / collaboration revision changes (invalidating `grant.authEpoch`), cross-agent visibility immediately revokes!
    const afterEpochDrift = await harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      st.topics!["topic-coder-dm"]!.collaboration!.revision = 2;
      const liveRoot = resolveScheduleCallerFromState(st, { conversationId: 1, topicId: "root", isAutomaticTurn: false });
      return queryAuthorizedAgendaInTx(tx, { caller: liveRoot, now });
    }, BG);
    expect(afterEpochDrift.goals).toEqual([]);
    expect(afterEpochDrift.tickets).toEqual([]);
  });

  it("Cross-module 2 (Goal authority transfer sync): keeps GoalRecord aligned with WorkHandoffDoc.grants and invalidates stale-generation check_backs & in-flight advancements", async () => {
    const { harness } = await openHarness();
    await harness.root(BG);
    const now = Date.UTC(2026, 11, 25, 14, 0, 0);
    const { eSup2Id, eOwn2Id } = await harness.commit(async (tx) => {
      const eSup = await tx.appendEntry(KuloUserEntry, 1 as ConversationId, { data: { text: "@Kulo 帮我盯着这个索引重建目标" } });
      const eOwn = await tx.appendEntry(KuloUserEntry, 1 as ConversationId, { data: { text: "@Kulo 这个索引重建目标接下来你来接手负责" } });
      return { eSup2Id: Number(eSup.id), eOwn2Id: Number(eOwn.id) };
    }, BG);

    const { initialGoal, cbGen1 } = await harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      st.activeRootConversationId = 1;
      st.workspaceAgents = {
        kulo: { id: "kulo", name: "Kulo", enabled: true, revision: 1, bindingRevision: 1 } as never,
        coder: { id: "coder", name: "Coder", enabled: true, topicId: "topic-coder", revision: 1, bindingRevision: 1 } as never,
      };
      st.topics = {
        root: { id: "root", title: "Kulo", conversationId: 1, createdAt: now, updatedAt: now },
        "topic-coder": {
          id: "topic-coder", title: "Coder", conversationId: 50, createdAt: now, updatedAt: now,
          collaboration: { kind: "direct", members: ["coder"], revision: 1 },
        },
      };
      st.conversationToTopic = { "1": "root", "50": "topic-coder" };
      const g = await createGoalInTx(tx, {
        id: "goal-sync-1", topicId: "topic-coder", conversationId: 50, projectId: "proj-sync",
        userWords: "持续跟进索引重建直至零慢查询", assistantDistillation: "索引重建与慢查询清零",
        owner: "coder", stopCondition: "慢查询归零", deliveryTarget: "topic-coder", now,
      });
      const cb = await scheduleCheckBackInTx(tx, {
        id: "cb-old-gen", goalId: g.id, topicId: "topic-coder", conversationId: 50,
        title: "旧负责人第一代复查", dueAt: now + 30_000, stopCondition: "done", deliveryTarget: "topic-coder", now,
      });
      return { initialGoal: g, cbGen1: cb };
    }, BG);
    expect(initialGoal.generation).toBe(1);
    expect(cbGen1.goalGeneration).toBe(1);

    // 1. `"supervisor"` ("帮我盯"): preserves owner="coder" & generation=1, syncs supervisors & authEpoch, keeps gen-1 check_back pending.
    const supGrant = await harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      const caller = resolveScheduleCallerFromState(st, { conversationId: 1, topicId: "root", isAutomaticTurn: false });
      return transferWorkAuthorityInTx(tx, {
        caller, targetKey: "goal:goal-sync-1", kind: "goal", topicId: "topic-coder",
        mode: "supervisor", targetAgentId: "kulo", userText: "@Kulo 帮我盯着这个索引重建目标",
        grantedByEntryId: eSup2Id, now: now + 100,
      });
    }, BG);
    const afterSup = (await harness.snapshot(WorkContinuityDoc, BG))!.goals["goal-sync-1"]!;
    expect(afterSup).toMatchObject({
      owner: "coder", supervisors: ["kulo"], generation: 1, authEpoch: supGrant.authEpoch,
    });
    expect((await harness.snapshot(WorkContinuityDoc, BG))!.checkBacks["cb-old-gen"]!.status).toBe("pending");

    // 2. `"owner"` ("你来接手"): atomically transfers owner="kulo", bumps generation 1 -> 2, refreshes authEpoch, and invalidates gen-1 check_back!
    const oldEpoch = afterSup.authEpoch;
    const ownerGrant = await harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      const caller = resolveScheduleCallerFromState(st, { conversationId: 1, topicId: "root", isAutomaticTurn: false });
      return transferWorkAuthorityInTx(tx, {
        caller, targetKey: "goal:goal-sync-1", kind: "goal", topicId: "topic-coder",
        mode: "owner", targetAgentId: "kulo", userText: "@Kulo 这个索引重建目标接下来你来接手负责",
        grantedByEntryId: eOwn2Id, now: now + 200,
      });
    }, BG);
    expect(ownerGrant.ownerId).toBe("kulo");
    expect(ownerGrant.generation).toBe(2);
    expect(ownerGrant.authEpoch).not.toBe(oldEpoch);

    const syncedGoal = (await harness.snapshot(WorkContinuityDoc, BG))!.goals["goal-sync-1"]!;
    expect(syncedGoal).toMatchObject({
      owner: ownerGrant.ownerId, supervisors: ownerGrant.supervisors,
      generation: ownerGrant.generation, authEpoch: ownerGrant.authEpoch,
    });
    // Explicit helper `syncGoalAuthorityFromGrantInTx` remains idempotently aligned with `WorkHandoffDoc.grants`,
    // and monotonic generation CAS strictly rejects rolling back generation 2 -> generation 1 via a stale `supGrant`!
    const staleRollback = await harness.commit((tx) => syncGoalAuthorityFromGrantInTx(tx, { grant: supGrant, now: now + 205 }), BG);
    expect(staleRollback).toBeNull();
    const explicitResync = await harness.commit((tx) => syncGoalAuthorityFromGrantInTx(tx, { goalId: "goal-sync-1", now: now + 210 }), BG);
    expect(explicitResync).toMatchObject({
      owner: "kulo", supervisors: [], generation: 2, authEpoch: ownerGrant.authEpoch,
    });

    // Old-generation check_back is automatically invalidated: due scan ignores it & CAS claim rejects with `stale_generation`!
    const dueAfterTransfer = await harness.commit((tx) => collectDueCheckBacksInTx(tx, now + 60_000), BG);
    expect(dueAfterTransfer).toEqual([]);
    const staleClaim = await claimCheckBack(harness, {
      id: "cb-old-gen", expectedGeneration: cbGen1.generation, claimant: "timer", now: now + 30_000,
    });
    expect(staleClaim).toMatchObject({ claimed: false, reason: "stale_generation" });

    // Stale in-flight goal checkpoint / status updates & stale-generation `wake_owner` handoffs are rejected with 403!
    await expect(harness.commit((tx) => appendGoalCheckpointInTx(tx, {
      goalId: "goal-sync-1", summary: "旧代次在途推进", expectedGeneration: 1, now: now + 300,
    }), BG)).rejects.toMatchObject({ status: 403, code: "workspace_scope_denied" });
    await expect(harness.commit((tx) => appendGoalCheckpointInTx(tx, {
      goalId: "goal-sync-1", summary: "旧负责人越权推进", actorId: "coder", now: now + 300,
    }), BG)).rejects.toMatchObject({ status: 403, code: "workspace_scope_denied" });
    await expect(harness.commit((tx) => updateGoalStatusInTx(tx, {
      goalId: "goal-sync-1", status: "completed", expectedAuthEpoch: oldEpoch, now: now + 300,
    }), BG)).rejects.toMatchObject({ status: 403, code: "workspace_scope_denied" });
    await expect(executeWorkHandoff(harness, {
      disposition: "wake_owner", key: "stale-goal-step", targetKey: "goal:goal-sync-1", targetKind: "goal",
      expectedGeneration: 1, summary: "旧代次幕后唤醒", now: now + 300,
    }, BG)).rejects.toMatchObject({ status: 403, code: "workspace_scope_denied" });

    // Current-generation owner `"kulo"` advances cleanly!
    const validAdvance = await harness.commit((tx) => appendGoalCheckpointInTx(tx, {
      goalId: "goal-sync-1", summary: "新负责人 Kulo 完成第二阶段慢查询核验",
      expectedGeneration: 2, expectedAuthEpoch: ownerGrant.authEpoch, actorId: "kulo", now: now + 400,
    }), BG);
    expect(validAdvance.checkpoints).toHaveLength(1);
  });

  it("Cross-module 3 (Unified owed commitment ledger sync): record, attach_next, wake_owner, and un-published deliver never clear owed; only real publication fulfills commitments", async () => {
    const { harness } = await openHarness();
    await harness.root(BG);
    const now = Date.UTC(2026, 11, 25, 16, 0, 0);
    const sharedDeliveryKey = proactiveDeliveryKey("wake-shared-commit", "root", 1);

    await harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      st.activeRootConversationId = 1;
      st.topics = { root: { id: "root", title: "Kulo", conversationId: 1, createdAt: now, updatedAt: now } };
      st.conversationToTopic = { "1": "root" };

      await admitProactiveDeliveryInTx(tx, {
        wakeId: "wake-shared-commit", target: "root", conversationId: 1, generation: 1,
        track: "requested", situationId: "sit-commit-shared", situationKey: "sit:shared-owed",
        sourceApp: "lark:default", sourceLabel: "飞书", title: "承诺回传报告", summary: "压测完成后回传给用户",
        ruleIds: ["r-1"], requestId: "req-shared-1", deliveryStatus: "owed",
        createdAt: now, updatedAt: now,
      });
      await recordWorkCommitmentInTx(tx, {
        id: "commit-by-id", topicId: "root", conversationId: 1,
        actor: "kulo", summary: "傍晚前向用户交付网关核验结论", epistemic: "confirmed",
        evidenceRefs: ["chat:1:10"], recordedAt: now, status: "owed", now,
      });
      await recordWorkCommitmentInTx(tx, {
        id: "commit-by-dkey", topicId: "root", conversationId: 1,
        actor: "kulo", summary: "监控命中后交付飞书汇总", epistemic: "confirmed",
        evidenceRefs: ["watch:r-1"], recordedAt: now, status: "owed", deliveryRecordKey: sharedDeliveryKey, now,
      });
    }, BG);

    // 1. `record` + `attach_next` + `wake_owner`: NEVER settle `owed` commitments (neither by `commitmentId` nor by `deliveryRecordKey`)!
    const rec1 = await executeWorkHandoff(harness, {
      disposition: "record", key: "handoff-commit-1", commitmentId: "commit-by-id",
      deliveryKey: sharedDeliveryKey, summary: "内部阶段性对账落盘", now: now + 100,
    }, BG);
    expect(rec1.preservedCommitmentIds?.sort()).toEqual(["commit-by-dkey", "commit-by-id"]);
    expect(rec1.preservedOwedKeys).toContain(sharedDeliveryKey);

    await executeWorkHandoff(harness, {
      disposition: "attach_next", key: "handoff-commit-1", commitmentId: "commit-by-id",
      deliveryKey: sharedDeliveryKey, conversationId: 1, topicId: "root",
      summary: "顺带准备的草稿备注", now: now + 200,
    }, BG);

    await executeWorkHandoff(harness, {
      disposition: "wake_owner", key: "handoff-commit-1", ownerId: "kulo",
      commitmentId: "commit-by-id", deliveryKey: sharedDeliveryKey,
      summary: "唤醒 Kulo 幕后补齐最后一项指标", now: now + 300,
    }, BG);

    let contSnap = (await harness.snapshot(WorkContinuityDoc, BG))!;
    expect(contSnap.commitments["commit-by-id"]!.status).toBe("owed");
    expect(contSnap.commitments["commit-by-dkey"]!.status).toBe("owed");
    expect((await harness.snapshot(ProactiveDeliveryDoc, BG))!.records[sharedDeliveryKey]!.deliveryStatus).toBe("owed");

    // 2. `deliver` admission (even on the SAME key `"handoff-commit-1"` already recorded in `maintenanceLog`, and even if caller omits publicationRef!):
    //    - Must NOT be suppressed as digested because `commit-by-id` is `owed`;
    //    - Links `deliveryRecordKey` onto `commit-by-id`, while keeping `status === "owed"` until real publication lands!
    const admittedDeliver = await executeWorkHandoff(harness, {
      disposition: "deliver", key: "handoff-commit-1", commitmentId: "commit-by-id",
      deliveryStatus: "published", // without `publicationRef`, cannot forge fulfillment!
      title: "网关核验结论待发", summary: "已进入渠道投递队列", now: now + 400,
    }, BG);
    expect(admittedDeliver.suppressedAsDigested).toBeUndefined();
    expect(admittedDeliver.deliveryRecord?.deliveryStatus).toBe("owed");
    contSnap = (await harness.snapshot(WorkContinuityDoc, BG))!;
    expect(contSnap.commitments["commit-by-id"]!.status).toBe("owed");
    expect(contSnap.commitments["commit-by-id"]!.deliveryRecordKey).toBe(admittedDeliver.deliveryRecord!.key);

    // 3. ONLY real publication completion transitions `owed` -> `fulfilled` across both paths!
    const { realPubRef1, realPubRef2 } = await harness.commit(async (tx) => {
      const pub1 = await tx.appendEntry(ContentPublicationEntry, 1 as ConversationId, {
        data: { parts: [{ partId: "p1", type: "markdown", text: "真实发布已落库" }], fallbackText: "真实发布已落库", commitmentId: "commit-by-id" } as never,
      });
      const pub2 = await tx.appendEntry(ContentPublicationEntry, 1 as ConversationId, {
        data: { parts: [{ partId: "p2", type: "markdown", text: "监控命中飞书汇总" }], fallbackText: "监控命中飞书汇总", deliveryKey: sharedDeliveryKey } as never,
      });
      return { realPubRef1: `pub:1:${Number(pub1.id)}`, realPubRef2: `pub:1:${Number(pub2.id)}` };
    }, BG);

    const realPubDeliver = await executeWorkHandoff(harness, {
      disposition: "deliver", key: "handoff-commit-1", commitmentId: "commit-by-id",
      deliveryStatus: "published", publicationRef: realPubRef1,
      title: "网关核验结论", summary: "真实发布已落库", now: now + 500,
    }, BG);
    expect(realPubDeliver.deliveryRecord?.deliveryStatus).toBe("published");
    expect(realPubDeliver.syncedCommitmentIds).toEqual(["commit-by-id"]);

    await harness.commit((tx) => settleProactiveDeliveryInTx(tx, sharedDeliveryKey, {
      reviewOutcome: "publish_requested", disposition: "deliver",
      deliveryStatus: "published", publicationRef: realPubRef2, now: now + 600,
    }), BG);

    const finalCont = (await harness.snapshot(WorkContinuityDoc, BG))!;
    const finalDeliv = (await harness.snapshot(ProactiveDeliveryDoc, BG))!;
    expect(finalCont.commitments["commit-by-id"]!.status).toBe("fulfilled");
    expect(finalCont.commitments["commit-by-dkey"]!.status).toBe("fulfilled");
    expect(finalDeliv.records[admittedDeliver.deliveryRecord!.key]!.deliveryStatus).toBe("published");
    expect(finalDeliv.records[sharedDeliveryKey]!.deliveryStatus).toBe("published");

    // Subsequent `record` on an already-`published` delivery MUST NEVER regress `published` back to `owed`!
    await executeWorkHandoff(harness, {
      disposition: "record", key: "post-pub-maint", deliveryKey: sharedDeliveryKey,
      summary: "发布后归档日志不应回滚终态", now: now + 700,
    }, BG);
    expect((await harness.snapshot(ProactiveDeliveryDoc, BG))!.records[sharedDeliveryKey]!.deliveryStatus).toBe("published");
  });

  it("Gate 2 MF-1 & SF-1: protects Quiet Hours deferred finite-watch & unpublished deliver obligations from pruning and wake-reconcile cancellation, and filters archived/rotated check_backs", async () => {
    const { harness } = await openHarness();
    const quietHitTs = Date.UTC(2026, 11, 25, 1, 30, 0);
    const awakeTs = Date.UTC(2026, 11, 25, 8, 10, 0);

    // macOS notifications (`asst.enabled`) are OFF while Lark & Spark connectors are ON!
    const { onceId, windowId } = await harness.commit(async (tx) => {
      const [st, asst] = await Promise.all([tx.doc(KuloStateDoc), tx.doc(AssistantDoc)]);
      st.activeRootConversationId = 1;
      st.topics = {
        root: { id: "root", conversationId: 1, title: "主对话", createdAt: quietHitTs, updatedAt: quietHitTs },
        "topic-watch": { id: "topic-watch", conversationId: 15, title: "监控话题", createdAt: quietHitTs, updatedAt: quietHitTs },
      };
      st.conversationToTopic = { "1": "root", "15": "topic-watch" };
      asst.enabled = false;
      asst.lark = { enabled: true, selectedProfiles: [] };
      asst.spark = { enabled: true };
      setQuietHoursInDoc(asst, { enabled: true, start: "23:00", end: "08:00", timezone: "UTC", mode: "strict", revision: 1 });
      const onceRule = createWatchRuleInDoc(asst, {
        label: "夜间审批通过提醒", mode: "once", apps: ["lark"], keywords: ["approved"],
        targetTopicId: "topic-watch", expiresAt: Date.UTC(2026, 11, 25, 4, 0, 0),
      }, quietHitTs - 60_000);
      const windowRule = createWatchRuleInDoc(asst, {
        label: "邮件窗口截止提醒", mode: "continuous", apps: ["spark"], keywords: ["invoice"],
        targetTopicId: "topic-watch", expiresAt: quietHitTs,
      }, quietHitTs - 60_000);
      return { onceId: onceRule.id, windowId: windowRule.id };
    }, BG);

    const asstSnap0 = await harness.snapshot(AssistantDoc, BG);
    expect(isAssistantSourceEnabled(asstSnap0, "lark")).toBe(true);
    expect(isAssistantSourceEnabled(asstSnap0, "spark")).toBe(true);
    expect(isAssistantSourceEnabled(asstSnap0, "assistant")).toBe(true);
    expect(isAssistantSourceEnabled(asstSnap0, "kulo:handoff")).toBe(true);

    const hitOnce = await harness.commit((tx) => settleFiniteWatchHitInTx(tx, {
      ruleId: onceId, now: quietHitTs, topicId: "topic-watch", conversationId: 15,
      sourceApp: "lark", sourceLabel: "飞书", title: "审批单已在 01:30 通过", summary: "夜间命中，待清晨补发",
    }), BG);
    const hitWindow = await harness.commit((tx) => settleFiniteWatchHitInTx(tx, {
      ruleId: windowId, now: quietHitTs, topicId: "topic-watch", conversationId: 15,
      sourceApp: "spark", sourceLabel: "Spark", title: "账单窗口到期命中", summary: "Spark 邮件窗口命中",
    }), BG);
    if (!hitOnce.settled || !hitWindow.settled) throw new Error("expected settled finite watches");

    const handoffCommit = await harness.commit((tx) => recordWorkCommitmentInTx(tx, {
      id: "commit-crash-deliver", topicId: "root", conversationId: 1,
      actor: "kulo", summary: "待发布的交接结论", epistemic: "confirmed",
      evidenceRefs: ["chat:1:1"], recordedAt: quietHitTs, status: "owed", now: quietHitTs,
    }), BG);
    const unpublishedDeliver = await executeWorkHandoff(harness, {
      disposition: "deliver", key: "crash-safe-deliver-1", commitmentId: handoffCommit.id,
      title: "交接结论待发", summary: "尚未落库 ContentPublicationEntry", now: quietHitTs + 10,
    }, BG);
    const handoffDelivKey = unpublishedDeliver.deliveryRecord!.key;

    // Flood 180 already-settled unrequested records to trigger `pruneDeliveryRecords`:
    // Neither Quiet Hours `deferred` records nor unpublished `owed` deliver records may be evicted!
    await harness.commit(async (tx) => {
      for (let i = 0; i < 180; i++) {
        await admitProactiveDeliveryInTx(tx, {
          wakeId: `noise-${i}`, target: "root", conversationId: 1, generation: 1,
          track: "unrequested", situationId: `s-${i}`, situationKey: `sk-${i}`,
          sourceApp: "assistant", sourceLabel: "Kulo", title: `n-${i}`, summary: "done",
          ruleIds: [], requestId: `r-${i}`, reviewOutcome: "silent_decided",
          disposition: "record", deliveryStatus: "none", createdAt: quietHitTs + 100 + i, updatedAt: quietHitTs + 100 + i,
        });
      }
    }, BG);
    const afterFlood = (await harness.snapshot(ProactiveDeliveryDoc, BG))!;
    expect(afterFlood.records[hitOnce.delivery.key]?.deliveryStatus).toBe("deferred");
    expect(afterFlood.records[hitWindow.delivery.key]?.deliveryStatus).toBe("deferred");
    expect(afterFlood.records[handoffDelivKey]?.deliveryStatus).toBe("owed");

    // Awake at 08:10 UTC (past `onceRule.expiresAt` 04:00 UTC!) -> drain promotes both to `owed`,
    // and `reconcilePendingProactiveDeliveries` compensates ALL 3 without cancelling any commitment!
    const drained = await harness.commit((tx) => drainDeferredQuietHoursObligationsInTx(tx, { now: awakeTs }), BG);
    expect(drained.drained).toHaveLength(2);
    expect(drained.cancelledIds).toEqual([]);

    const compensatedKeys: string[] = [];
    const recoveredCount = await reconcilePendingProactiveDeliveries(harness, {
      isClosed: () => false,
      now: () => awakeTs + 1_000,
      onInFlight: () => {},
      onFailedOrUncertain: async (rec, kind, reason) => {
        const comp = await commitProactiveWakeFailureOrCompensation(harness, {
          recKey: rec.key, wakeId: rec.wakeId, topicId: rec.target, track: rec.track,
          situationId: rec.situationId, title: rec.title, summary: rec.summary,
          ruleIds: rec.ruleIds, reviewOutcome: kind, reason, now: () => awakeTs + 1_000,
        }, BG);
        if (comp.shouldNotify) compensatedKeys.push(rec.key);
      },
    }, BG);
    expect(recoveredCount).toBe(3);
    expect(compensatedKeys.sort()).toEqual([hitOnce.delivery.key, hitWindow.delivery.key, handoffDelivKey].sort());

    const contMid = (await harness.snapshot(WorkContinuityDoc, BG))!;
    expect(contMid.commitments[hitOnce.commitment.id]!.status).toBe("owed");
    expect(contMid.commitments[hitWindow.commitment.id]!.status).toBe("owed");
    expect(contMid.commitments[handoffCommit.id]!.status).toBe("owed");

    // Confirming two-phase notification delivery fulfills all 3 commitments cleanly!
    await harness.commit(async (tx) => {
      for (const k of compensatedKeys) await confirmProactiveNotificationInTx(tx, k, awakeTs + 2_000);
    }, BG);
    const contDone = (await harness.snapshot(WorkContinuityDoc, BG))!;
    expect(contDone.commitments[hitOnce.commitment.id]!.status).toBe("fulfilled");
    expect(contDone.commitments[hitWindow.commitment.id]!.status).toBe("fulfilled");
    expect(contDone.commitments[handoffCommit.id]!.status).toBe("fulfilled");

    // SF-1: `claimCheckBackInTx` & `recoverCheckBacksInTx` reject archived topics and rotated conversationIds!
    await harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      st.topics!["topic-archived"] = { id: "topic-archived", conversationId: 31, title: "已归档", archived: true, createdAt: awakeTs, updatedAt: awakeTs };
      st.topics!["topic-rotated"] = { id: "topic-rotated", conversationId: 999, title: "已轮换", createdAt: awakeTs, updatedAt: awakeTs };
      const g = await createGoalInTx(tx, {
        id: "g-sf1", topicId: "root", conversationId: 1, userWords: "核对", assistantDistillation: "核对",
        stopCondition: "done", deliveryTarget: "root", now: awakeTs,
      });
      await scheduleCheckBackInTx(tx, {
        id: "cb-arch", goalId: g.id, topicId: "topic-archived", conversationId: 31,
        title: "归档话题复查", dueAt: awakeTs - 1_000, stopCondition: "done", deliveryTarget: "topic-archived", now: awakeTs - 5_000,
      });
      await scheduleCheckBackInTx(tx, {
        id: "cb-rot", goalId: g.id, topicId: "topic-rotated", conversationId: 32,
        title: "轮换会话复查", dueAt: awakeTs - 1_000, stopCondition: "done", deliveryTarget: "topic-rotated", now: awakeTs - 5_000,
      });
    }, BG);
    const recoveredSf1 = await harness.commit((tx) => recoverCheckBacksInTx(tx, awakeTs), BG);
    expect(recoveredSf1.due).toEqual([]);
    expect(recoveredSf1.upcoming).toEqual([]);
    expect(await claimCheckBack(harness, { id: "cb-arch", expectedGeneration: 1, claimant: "timer", now: awakeTs }))
      .toMatchObject({ claimed: false, reason: "cancelled" });
    expect(await claimCheckBack(harness, { id: "cb-rot", expectedGeneration: 1, claimant: "timer", now: awakeTs }))
      .toMatchObject({ claimed: false, reason: "cancelled" });
  });

  it("Gate 2 MF-2: filters forgottenTerms tombstones from proactive-preferences.md across built-in pi-durable, external ACP identity delta, and kulo_proactive_preferences_read", async () => {
    const seenPrompts: string[] = [];
    let toolReadOutput = "";
    let step = 0;
    const fx = await createHubFixture({
      prefix: "kulo-p1-mf2-", provider: "openai", modelId: "test-model", config: { model: { apiKey: "" } },
      respond: (req) => {
        const sysText = req.messages.filter((m) => m.role === "system")
          .map((m) => [m.instructions ?? "", ...Object.values(m.sections ?? {})].join("\n")).join("\n");
        expect(sysText).not.toContain("proactive-preferences.md");
        seenPrompts.push(JSON.stringify(req.messages));
        if (step === 1) {
          const hit = allToolResults(req, "kulo_proactive_preferences_read").at(-1);
          if (hit) {
            toolReadOutput = toolResultText(hit);
            step = 0;
            return textTurn("收到");
          }
          return collectContextTools(req).has("kulo_proactive_preferences_read")
            ? toolTurn("kulo_proactive_preferences_read", { file: "proactive-preferences.md" })
            : toolTurn("tool_search", { query: "kulo_proactive_preferences_read", limit: 3 });
        }
        return textTurn("收到");
      },
    });

    // 1. Default unedited `proactive-preferences.md` injects strictly 0 chars into built-in `pi-durable`!
    await sendAndWait(fx.hub, "你好");
    expect(seenPrompts.at(-1)).not.toContain("proactive-preferences.md");

    // 2. Edit `proactive-preferences.md` with both an active rule and a topic that will later be forgotten.
    const current = await fx.hub.identityFiles.read("proactive-preferences.md");
    await fx.hub.identityFiles.saveProactivePreferences({
      expected: current.version,
      content: "# 主动提醒与打扰偏好\n- 每天 22:30 到 08:00 静默免打扰\n- 关于「秘密代号朱雀」以后别主动提醒\n",
      summary: "写入主动提醒偏好",
    });

    seenPrompts.length = 0;
    await sendAndWait(fx.hub, "查看当前设置");
    expect(seenPrompts.at(-1)).toContain("## proactive-preferences.md");
    expect(seenPrompts.at(-1)).toContain("22:30 到 08:00");
    expect(seenPrompts.at(-1)).toContain("秘密代号朱雀");

    // 3. Forget `"秘密代号朱雀"` -> tombstone MUST scrub it from built-in `pi-durable`, `kulo_proactive_preferences_read`, AND `personality.context`!
    const forgetRes = await fx.hub.personality.forgetFromPersonalDocs("秘密代号朱雀", "用户要求彻底遗忘");
    expect(forgetRes.removedLines).toBeGreaterThanOrEqual(1);

    seenPrompts.length = 0;
    step = 1;
    await sendAndWait(fx.hub, "读取身份文档");
    expect(seenPrompts.at(-1)).toContain("22:30 到 08:00");
    expect(seenPrompts.at(-1)).not.toContain("秘密代号朱雀");
    expect(toolReadOutput).toContain("22:30 到 08:00");
    expect(toolReadOutput).not.toContain("秘密代号朱雀");

    // Also verify standalone `KuloPersonality` + `createOrchestratorSections` suppresses back to 0 chars if all custom lines are forgotten!
    const dir2 = useTempDir("kulo-mf2-all-forgotten-");
    writeTree(dir2, {
      "SOUL.md": KULO_IDENTITY_TEMPLATES_ZH["SOUL.md"],
      "proactive-preferences.md": KULO_IDENTITY_TEMPLATES_ZH["proactive-preferences.md"],
    });
    const idFiles2 = new KuloIdentityFiles(() => ({ directory: dir2, directoryRevision: 1 }), { getLanguage: () => "zh-CN" });
    const init2 = await idFiles2.read(PROACTIVE_PREFERENCES_FILE);
    await idFiles2.saveProactivePreferences({
      expected: init2.version,
      content: `${KULO_IDENTITY_TEMPLATES_ZH[PROACTIVE_PREFERENCES_FILE]}\n- 关于「单行遗忘目标」别提醒\n`,
      summary: "仅追加单条将被遗忘的规则",
    });
    const { harness: h2 } = await openHarness();
    const pers2 = new KuloPersonality({ harness: h2, identityFiles: idFiles2 });
    await pers2.forgetFromPersonalDocs("单行遗忘目标");
    const ctxAfterForgetAll = await pers2.context();
    expect(ctxAfterForgetAll.proactivePreferences).toBeUndefined();
    const secs = createOrchestratorSections({
      getIdentityDir: () => dir2, getEnvs: () => [], getPersonalityContext: (pid) => pers2.context(pid),
    });
    expect(secs).toBeDefined();
  });

  it("Gate 2 MF-01 (Real AssistantCoordinator production call chain): Quiet Hours hit atomically claims event receipt, flips finite watches to triggered, records deferred commitment+delivery, distinguishes natural expiry vs revocation, and flushes on morning wake", async () => {
    const stateDir = useTempDir("kulo-mf01-real-engine-");
    const { harness } = await openHarness();
    const quietHitTs = Date.UTC(2026, 11, 25, 1, 30, 0);
    const morningTs = Date.UTC(2026, 11, 25, 8, 5, 0);
    const clock = { now: quietHitTs };

    const ledger = new AssistantLedger({ stateDir });
    registerCleanup(() => ledger.close());

    const { onceRule, windowRule, revokedRule } = await harness.commit(async (tx) => {
      const [st, asst] = await Promise.all([tx.doc(KuloStateDoc), tx.doc(AssistantDoc)]);
      st.activeRootConversationId = 1;
      st.topics = {
        root: { id: "root", conversationId: 1, title: "Kulo", createdAt: quietHitTs, updatedAt: quietHitTs },
        "topic-ci": { id: "topic-ci", conversationId: 18, title: "CI 盯盘", createdAt: quietHitTs, updatedAt: quietHitTs },
      };
      st.conversationToTopic = { "1": "root", "18": "topic-ci" };
      asst.lark = { enabled: true, selectedProfiles: [] };
      setQuietHoursInDoc(asst, { enabled: true, start: "23:00", end: "08:00", timezone: "UTC", mode: "strict", revision: 1 });
      const rOnce = createWatchRuleInDoc(asst, {
        label: "盯 PR #888 合并", mode: "once", apps: ["lark"], keywords: ["PR #888"],
        targetTopicId: "topic-ci", expiresAt: Date.UTC(2026, 11, 25, 4, 0, 0),
      }, quietHitTs - 60_000);
      const rWindow = createWatchRuleInDoc(asst, {
        label: "凌晨 4 点前发布窗口告警", mode: "continuous", apps: ["lark"], keywords: ["canary-green"],
        targetTopicId: "topic-ci", expiresAt: Date.UTC(2026, 11, 25, 4, 0, 0),
      }, quietHitTs - 60_000);
      const rRevoked = createWatchRuleInDoc(asst, {
        label: "稍后被撤权的夜间规则", mode: "once", apps: ["lark"], keywords: ["temp-job"],
        targetTopicId: "topic-ci", expiresAt: Date.UTC(2026, 11, 25, 5, 0, 0),
      }, quietHitTs - 60_000);
      return { onceRule: rOnce, windowRule: rWindow, revokedRule: rRevoked };
    }, BG);

    let wakeCalls = 0;
    const notifications: string[] = [];
    const coordinator = new AssistantCoordinator({
      harness, ledger,
      now: () => clock.now,
      ambientModel: {
        completeZeroToolJson: async () => JSON.stringify({
          action: "wake_chat", kind: "alert", title: "夜间命中", summary: "流水线已在静音期完成",
        }),
      } as never,
      agentName: () => "Kulo",
      redact: (t) => t,
      envDisplayName: () => "MacStudio",
      isForegroundBusy: () => false,
      createDetachedOrchestratorConversation: async () => ({ id: 999 as ConversationId }),
      onItemsChanged: () => {},
      onTopicsChanged: () => {},
      executeProactiveWake: async () => {
        wakeCalls += 1;
        return { status: "woken", topicId: "topic-ci", wakeId: "unexpected-quiet-wake" };
      },
    });
    registerCleanup(() => coordinator.close());

    const ingestAndEscalate = async (nativeId: string, body: string, rule: typeof onceRule) => {
      const rawEv = makeAssistantEvent({
        id: `ev-${nativeId}`, nativeEventId: nativeId, driverId: "lark-cli",
        appId: "lark:default", appLabel: "飞书", title: "CI Bot", body, occurredAt: clock.now,
      });
      const { inserted } = await ledger.ingestBatch("local", {
        streamId: "lark:default",
        sourceEpoch: "epoch-mf01",
        driverId: "lark-cli",
        batchId: `batch-${nativeId}`,
        events: [{
          nativeEventId: rawEv.nativeEventId, eventVersion: "v1", occurredAt: rawEv.occurredAt,
          appId: rawEv.appId, appLabel: rawEv.appLabel, category: "message", title: rawEv.title, body: rawEv.body,
        }],
      }, (t) => t, clock.now);
      const stored = inserted[0]!;
      const ruleVersions = { [rule.id]: (await import("../packages/hub/src/assistant-delivery.js")).ruleVersion(rule) };
      coordinator.enqueueEscalation({
        digest: {
          id: `dig-${nativeId}`, situationKey: `lark:${nativeId}`, appId: stored.appId, appLabel: stored.appLabel,
          category: "message", urgency: "high", digest: body, eventIds: [stored.id],
          firstAt: clock.now, lastAt: clock.now, createdAt: clock.now,
        },
        events: [stored],
        matchedRuleIds: [rule.id],
        deterministicRuleIds: [rule.id],
        decision: {
          id: `disp-${nativeId}`, digestId: `dig-${nativeId}`, startedAt: clock.now,
          title: rule.label, suggested: "verify", matchedRuleIds: [rule.id],
          ruleVersions, candidateRules: [rule],
        },
      });
      await coordinator.waitIdle();
      return stored;
    };

    const evOnce = await ingestAndEscalate("n-888", "PR #888 checks green", onceRule);
    const evWin = await ingestAndEscalate("n-canary", "canary-green rollout done", windowRule);
    await ingestAndEscalate("n-revoked", "temp-job finished", revokedRule);

    // Zero immediate wakes during Quiet Hours, event receipts are claimed, and ALL 3 finite rules immediately flipped to `triggered`!
    expect(wakeCalls).toBe(0);
    for (const ev of [evOnce, evWin]) {
      const [rKey] = eventReceiptKeys([ev], "topic-ci");
      const receipt = await harness.snapshot(DeliveryReceiptDoc, rKey!, BG);
      expect(receipt?.phase).toBe("complete");
    }

    const midNightAsst = (await harness.snapshot(AssistantDoc, BG))!;
    expect(midNightAsst.watchRules?.find((r) => r.id === onceRule.id)?.status).toBe("triggered");
    expect(midNightAsst.watchRules?.find((r) => r.id === windowRule.id)?.status).toBe("triggered");
    expect(evaluateWatchRulesForEvents(midNightAsst.watchRules, [evOnce, evWin], quietHitTs + 60_000).deterministicMatches).toHaveLength(0);

    const midNightCont = (await harness.snapshot(WorkContinuityDoc, BG))!;
    const midNightDeliv = (await harness.snapshot(ProactiveDeliveryDoc, BG))!;
    const deferredCommits = Object.values(midNightCont.commitments).filter((c) => c.status === "deferred");
    expect(deferredCommits).toHaveLength(3);
    for (const c of deferredCommits) {
      expect(midNightDeliv.records[c.deliveryRecordKey!]?.deliveryStatus).toBe("deferred");
    }

    // Explicitly cancel ONLY `revokedRule` before morning; `onceRule` & `windowRule` naturally pass `expiresAt` (04:00 < 08:05)!
    await harness.commit(async (tx) => {
      const asst = await tx.doc(AssistantDoc);
      const rev = asst.watchRules!.find((r) => r.id === revokedRule.id)!;
      rev.plan = { ...(rev.plan ?? { revision: 1 }), revision: (rev.plan?.revision ?? 1) + 1, cancelledAt: quietHitTs + 120_000 };
    }, BG);

    // Morning wakeup at 08:05 UTC: natural expiry preserves & delivers `onceRule` + `windowRule`, while `revokedRule` is cancelled!
    clock.now = morningTs;
    const flushed = await flushResumedQuietHoursObligations(harness, {
      now: () => clock.now,
      emitNotification: (ev) => { notifications.push(ev.summary); return true; },
    }, BG);
    expect(flushed.stillQuiet).toBe(false);
    expect(flushed.drained).toHaveLength(2);
    expect(flushed.cancelledIds).toHaveLength(1);
    expect(flushed.notified).toBe(2);
    expect(notifications).toHaveLength(2);

    const morningCont = (await harness.snapshot(WorkContinuityDoc, BG))!;
    const fulfilledCommits = Object.values(morningCont.commitments).filter((c) => c.status === "fulfilled");
    const cancelledCommits = Object.values(morningCont.commitments).filter((c) => c.status === "cancelled");
    expect(fulfilledCommits).toHaveLength(2);
    expect(cancelledCommits).toHaveLength(1);
  });

  it("Gate 2 MF-02 & MF-08 (Real CheckBackRuntime + unverified commitment fulfillment guard): enforces monotonic checkBackSeq across same-ID rebuilds, dueAt timer guard, early Worker receipt preemption, and SQLite claimed crash recovery", async () => {
    const dir = useTempDir("kulo-mf02-runtime-");
    const dbPath = path.join(dir, "checkback-runtime.sqlite");
    const t0 = Date.UTC(2026, 11, 25, 9, 0, 0);
    const clock = { now: t0 };

    const timers = new Map<number, { fn: () => void; at: number }>();
    let nextTimerId = 1;
    const setTimer = (fn: () => void, delayMs: number) => {
      const id = nextTimerId++;
      timers.set(id, { fn, at: clock.now + delayMs });
      return id as unknown as ReturnType<typeof setTimeout>;
    };
    const clearTimer = (handle: ReturnType<typeof setTimeout>) => {
      timers.delete(handle as unknown as number);
    };
    const fireDueTimers = () => {
      for (const [id, entry] of [...timers.entries()]) {
        if (entry.at <= clock.now) {
          timers.delete(id);
          entry.fn();
        }
      }
    };

    const first = await openHarness(dbPath);
    await first.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      st.topics = { root: { id: "root", conversationId: 1, title: "主对话", createdAt: t0, updatedAt: t0 } };
      st.conversationToTopic = { "1": "root" };
      await createGoalInTx(tx, {
        id: "g-rt", topicId: "root", conversationId: 1,
        userWords: "盯压测并在完成或 10 分钟后复查", assistantDistillation: "压测单次复查",
        stopCondition: "压测结束", deliveryTarget: "root", now: t0,
      });
    }, BG);

    // 1. Same-ID delete & recreate NEVER resets generation (`checkBackSeq` is strictly monotonic), and timer before dueAt returns `not_yet_due`
    const { firstGen, rebuiltCb } = await first.harness.commit(async (tx) => {
      const cb1 = await scheduleCheckBackInTx(tx, {
        id: "cb-same-id", goalId: "g-rt", topicId: "root", conversationId: 1,
        title: "第一代同 ID 复查", dueAt: t0 + 60_000, stopCondition: "done", deliveryTarget: "root", now: t0,
      });
      const doc = await tx.doc(WorkContinuityDoc);
      delete doc.checkBacks["cb-same-id"];
      const cb2 = await scheduleCheckBackInTx(tx, {
        id: "cb-same-id", goalId: "g-rt", ticketId: "T-EARLY", topicId: "root", conversationId: 1,
        title: "重建后的同 ID 复查", dueAt: t0 + 120_000, stopCondition: "done", deliveryTarget: "root", now: t0 + 1_000,
      });
      return { firstGen: cb1.generation, rebuiltCb: cb2 };
    }, BG);
    expect(rebuiltCb.generation).toBeGreaterThan(firstGen);

    // Premature timer claim before `dueAt` is rejected with `not_yet_due` even with current generation; stale generation is rejected too!
    const earlyTimerClaim = await claimCheckBack(first.harness, {
      id: "cb-same-id", expectedGeneration: rebuiltCb.generation, claimant: "timer", now: t0 + 60_000,
    });
    expect(earlyTimerClaim).toMatchObject({ claimed: false, reason: "not_yet_due" });

    const executions: Array<{ id: string; claimant: string; recovered?: boolean; summary?: string }> = [];
    const runtime1 = new CheckBackRuntime({
      harness: first.harness,
      now: () => clock.now,
      setTimer,
      clearTimer,
      executeCheckBack: async (ctx) => {
        executions.push({
          id: ctx.record.id, claimant: ctx.claimant,
          recovered: ctx.recoveredFromCrash, summary: ctx.earlySettlement?.summary,
        });
        return { outcome: ctx.earlySettlement?.summary ?? `done:${ctx.claimant}` };
      },
    });
    registerCleanup(() => runtime1.close());

    const startRes1 = await runtime1.start();
    expect(startRes1.armedUpcoming).toBe(1);

    // 2. Early Worker settlement (`onGoalWorkerSettled`) at t0 + 30s preempts the armed timer (`claimant: "receipt"`);
    //    advancing clock to t0 + 120s produces ZERO duplicate timer executions!
    const earlySettled = await runtime1.onGoalWorkerSettled({
      goalId: "g-rt", ticketId: "T-EARLY", summary: "Worker 提前完成压测 P99=21ms", now: t0 + 30_000,
    });
    expect(earlySettled.settledIds).toEqual(["cb-same-id"]);
    expect(runtime1.armedTimerCount).toBe(0);
    clock.now = t0 + 120_000;
    fireDueTimers();
    await runtime1.waitIdle();
    expect(executions).toEqual([{ id: "cb-same-id", claimant: "receipt", recovered: undefined, summary: "Worker 提前完成压测 P99=21ms" }]);
    const afterReceipt = (await first.harness.snapshot(WorkContinuityDoc, BG))!.checkBacks["cb-same-id"]!;
    expect(afterReceipt.status).toBe("completed");
    expect(afterReceipt.pendingExecution).toBeUndefined();

    // 3. Simulate process crash right AFTER `claimCheckBackInTx` commits `status: "claimed"` + `pendingExecution`, BEFORE `completeCheckBackInTx`!
    const crashCb = await first.harness.commit(async (tx) => {
      const scheduled = await scheduleCheckBackInTx(tx, {
        id: "cb-crash-claimed", goalId: "g-rt", topicId: "root", conversationId: 1,
        title: "认领后进程崩溃的复查", dueAt: clock.now + 10_000, stopCondition: "done", deliveryTarget: "root", now: clock.now,
      });
      clock.now += 10_000;
      const claimed = await claimCheckBackInTx(tx, {
        id: scheduled.id, expectedGeneration: scheduled.generation, claimant: "timer", now: clock.now,
      });
      if (!claimed.claimed) throw new Error("expected claimed");
      return claimed.record;
    }, BG);
    expect(crashCb.status).toBe("claimed");
    expect(crashCb.pendingExecution).toMatchObject({ claimedGeneration: crashCb.generation, claimant: "timer" });

    await runtime1.close();
    await first.close();

    // Reopen SQLite in new process -> `CheckBackRuntime.start()` recovers `interruptedClaimed` and finishes it to `completed`!
    const second = await openHarness(dbPath);
    const recoveredExecs: Array<{ id: string; recovered?: boolean }> = [];
    const runtime2 = new CheckBackRuntime({
      harness: second.harness,
      now: () => clock.now + 5_000,
      setTimer,
      clearTimer,
      executeCheckBack: async (ctx) => {
        recoveredExecs.push({ id: ctx.record.id, recovered: ctx.recoveredFromCrash });
        return "崩溃重启后恢复完成";
      },
    });
    registerCleanup(() => runtime2.close());
    const startRes2 = await runtime2.start();
    expect(startRes2.recoveredInterrupted).toBe(1);
    expect(recoveredExecs).toEqual([{ id: "cb-crash-claimed", recovered: true }]);
    const postRecoveryCb = (await second.harness.snapshot(WorkContinuityDoc, BG))!.checkBacks["cb-crash-claimed"]!;
    expect(postRecoveryCb.status).toBe("completed");
    expect(postRecoveryCb.pendingExecution).toBeUndefined();
    expect(postRecoveryCb.lastOutcome).toBe("崩溃重启后恢复完成");

    // 4. MF-08 negative checks: non-publication entry (KuloUserEntry) and cross-conversation publicationRef are rejected with 409!
    await second.harness.root(BG);
    const secondConv2 = await second.harness.createConversation({ ownership: { kind: "ownerless" } }, BG);
    const secondCid2 = Number(secondConv2.id);
    const { kuloCommitId, userEntryRef, wrongConvPubRef } = await second.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      st.topics!["topic-2"] = { id: "topic-2", conversationId: secondCid2, title: "二号会话", createdAt: t0, updatedAt: t0 };
      st.conversationToTopic![String(secondCid2)] = "topic-2";
      const c = await recordWorkCommitmentInTx(tx, {
        id: "commit-mf08-strict", topicId: "root", conversationId: 1,
        actor: "kulo", summary: "需真实发布凭据的承诺", epistemic: "confirmed",
        evidenceRefs: ["chat:1:1"], recordedAt: t0, status: "owed", now: t0,
      });
      const uEntry = await tx.appendEntry(KuloUserEntry, 1 as ConversationId, { data: { text: "用户消息不是发布凭据" } });
      const otherPubEntry = await tx.appendEntry(ContentPublicationEntry, secondCid2 as ConversationId, {
        data: { parts: [{ partId: "p", type: "markdown", text: "跨会话发布" }], fallbackText: "跨会话发布" },
      });
      return { kuloCommitId: c.id, userEntryRef: `pub:1:${Number(uEntry.id)}`, wrongConvPubRef: `pub:${secondCid2}:${Number(otherPubEntry.id)}` };
    }, BG);
    await expect(second.harness.commit((tx) => settleWorkCommitmentInTx(tx, {
      id: kuloCommitId, status: "fulfilled", publicationRef: userEntryRef,
    }), BG)).rejects.toMatchObject({ status: 409, code: "unverified_commitment_fulfillment" });
    await expect(second.harness.commit((tx) => settleWorkCommitmentInTx(tx, {
      id: kuloCommitId, status: "fulfilled", publicationRef: wrongConvPubRef,
    }), BG)).rejects.toMatchObject({ status: 409, code: "unverified_commitment_fulfillment" });

    await runtime2.close();
    await second.close();
  });

  it("Gate 2 MF-13 (Real kulo_proactive_preferences_write tool + anti-ABA monotonic revision + AssistantCoordinator preference evaluation): authorizes live root user writes, blocks wake/UI-action turns, increments revision across rollback ABA, and suppresses unrequested muted topics while preserving requested watches", async () => {
    let mode: "idle" | "write_v1" | "write_v2" | "rollback_v1" | "wake_attempt" = "idle";
    let seenWriteResults = 0;
    let lastWriteResult = "";
    let savedV1BackupTarget = "";
    let latestVersion: { directoryRevision: number; sha256: string | null; preferencesRevision?: number } = { directoryRevision: 1, sha256: null, preferencesRevision: 0 };

    const prefV1 = "# 主动提醒偏好\n- 关于「营销周刊」以后别再主动提醒我了\n";
    const prefV2 = "# 主动提醒偏好\n- 关于「营销周刊」以后别再主动提醒我了\n- 暂停早报\n";

    const fx = await createHubFixture({
      prefix: "kulo-mf13-e2e-", provider: "openai", modelId: "test-model", config: { model: { apiKey: "" } },
      respond: (req) => {
        if (mode === "idle") return textTurn("OK");
        const writes = allToolResults(req, "kulo_proactive_preferences_write");
        if (writes.length > seenWriteResults) {
          seenWriteResults = writes.length;
          lastWriteResult = toolResultText(writes.at(-1)!);
          mode = "idle";
          return textTurn("已处理");
        }
        if (!collectContextTools(req).has("kulo_proactive_preferences_write")) {
          return collectContextTools(req).has("kulo_proactive_preferences_read")
            ? toolTurn("kulo_proactive_preferences_read", { file: "proactive-preferences.md" })
            : toolTurn("tool_search", { query: "kulo_proactive_preferences_read", limit: 4 });
        }
        if (mode === "write_v1" || mode === "wake_attempt") {
          return toolTurn("kulo_proactive_preferences_write", {
            file: "proactive-preferences.md", action: "write",
            content: mode === "write_v1" ? prefV1 : "# 主动提醒偏好\n- 后台唤醒越权篡改\n",
            summary: "记录营销周刊免打扰偏好",
            expected_directory_revision: latestVersion.directoryRevision,
            expected_sha256: latestVersion.sha256 ?? "missing",
            ...(latestVersion.preferencesRevision !== undefined ? { expected_preferences_revision: latestVersion.preferencesRevision } : {}),
          });
        }
        if (mode === "write_v2") {
          return toolTurn("kulo_proactive_preferences_write", {
            file: "proactive-preferences.md", action: "write",
            content: prefV2, summary: "追加暂停早报",
            expected_directory_revision: latestVersion.directoryRevision,
            expected_sha256: latestVersion.sha256 ?? "missing",
            expected_preferences_revision: latestVersion.preferencesRevision,
          });
        }
        return toolTurn("kulo_proactive_preferences_write", {
          file: "proactive-preferences.md", action: "rollback",
          backup_id: savedV1BackupTarget, summary: "回滚到第一版偏好",
          expected_directory_revision: latestVersion.directoryRevision,
          expected_sha256: latestVersion.sha256 ?? "missing",
          expected_preferences_revision: latestVersion.preferencesRevision,
        });
      },
    });

    const initRead = await fx.hub.identityFiles.read("proactive-preferences.md");
    latestVersion = initRead.version;

    // 1. Live root user turn writes V1 via `kulo_proactive_preferences_write` without `dualSignConfirmed` -> revision becomes 1
    mode = "write_v1";
    await sendAndWait(fx.hub, "关于营销周刊以后别再提醒我了");
    const parsedV1 = JSON.parse(lastWriteResult) as { version: typeof latestVersion; proactivePreferencesRevision: number };
    expect(parsedV1.proactivePreferencesRevision).toBe(1);
    const v1Sha = parsedV1.version.sha256;
    latestVersion = parsedV1.version;

    // 2. Write V2 (`revision = 2`) then rollback to V1 (`sha256 === v1Sha` ABA!): `proactivePreferencesRevision` advances monotonically `1 -> 2 -> 3`!
    mode = "write_v2";
    await sendAndWait(fx.hub, "再帮我把早报也暂停");
    const parsedV2 = JSON.parse(lastWriteResult) as { version: typeof latestVersion; backupId: string; proactivePreferencesRevision: number };
    expect(parsedV2.proactivePreferencesRevision).toBe(2);
    latestVersion = parsedV2.version;
    savedV1BackupTarget = parsedV2.backupId;

    mode = "rollback_v1";
    await sendAndWait(fx.hub, "撤销刚才早报那条，回到上一版");
    const parsedRollback = JSON.parse(lastWriteResult) as { version: typeof latestVersion; proactivePreferencesRevision: number };
    expect(parsedRollback.version.sha256).toBe(v1Sha); // Same file hash as V1 (ABA)!
    expect(parsedRollback.proactivePreferencesRevision).toBe(3); // Monotonic revision NEVER regresses to 1!
    expect((await fx.hub.harness.snapshot(WorkContinuityDoc, BG))?.proactivePreferencesRevision).toBe(3);
    latestVersion = parsedRollback.version;

    // 3a. Automatic wake turn attempting `kulo_proactive_preferences_write` is blocked by read-only wake guardrail!
    mode = "wake_attempt";
    lastWriteResult = "";
    const sub = await fx.hub.rootConversation.submit({
      type: "input",
      requestId: "kulo:assistant-wake:test-unauthorized-pref-write",
      content: "[KULO_ASSISTANT_WAKE]\n测试自动唤醒回合拦截",
      entry: { kind: CoordinatorEventEntry.kind, data: { eventKind: "assistant_proactive_wake", wakeId: "w-1", createdAt: Date.now() } },
    }, BG);
    await sub.wait(BG);
    await fx.hub.rootConversation.waitForIdle(BG);
    expect(lastWriteResult).toMatch(/已拦截|严禁写入主动提醒偏好/);

    // 3b. UI-card-action turn (`{"type":"kulo.ui.action"...}`) attempting `kulo_proactive_preferences_write` is rejected by `detectAutomaticTurnFromDescendingEntries`!
    mode = "wake_attempt";
    lastWriteResult = "";
    await sendAndWait(fx.hub, '{"type":"kulo.ui.action","cardId":"uic_test","actionId":"dismiss"}');
    expect(lastWriteResult).toContain("严禁写入主动提醒偏好");
    expect((await fx.hub.identityFiles.read("proactive-preferences.md")).content).toBe(prefV1);
    expect((await fx.hub.harness.snapshot(WorkContinuityDoc, BG))?.proactivePreferencesRevision).toBe(3);

    // 4. Real `AssistantCoordinator` reads the persisted `proactive-preferences.md`:
    //    - suppresses `unrequested` "营销周刊" candidates (0 cards / 0 wakes),
    //    - preserves explicit `requested` watch-rule hits even when containing "营销周刊"!
    const daytimeTs = Date.UTC(2026, 11, 25, 11, 0, 0);
    const reqRule = await fx.hub.harness.commit(async (tx) => {
      const asst = await tx.doc(AssistantDoc);
      asst.lark = { enabled: true, selectedProfiles: [] };
      return createWatchRuleInDoc(asst, {
        label: "我明确要求盯的营销周刊核对单", mode: "once", apps: ["lark"], keywords: ["核对单已出"],
      }, daytimeTs - 10_000);
    }, BG);

    const surfacedTitles: string[] = [];
    const coord = new AssistantCoordinator({
      harness: fx.hub.harness,
      ledger: new AssistantLedger({ stateDir: useTempDir("kulo-mf13-ledger-") }),
      now: () => daytimeTs,
      ambientModel: {
        completeZeroToolJson: async () => JSON.stringify({
          action: "upsert_card", kind: "alert", title: "营销周刊推送", summary: "新一期营销周刊已发布",
        }),
      } as never,
      agentName: () => "Kulo", redact: (t) => t, envDisplayName: () => "Mac",
      isForegroundBusy: () => false,
      createDetachedOrchestratorConversation: async () => ({ id: 998 as ConversationId }),
      onItemsChanged: () => {}, onTopicsChanged: () => {},
      onAlertSurfaced: (e) => { surfacedTitles.push(e.title); },
    });
    registerCleanup(() => coord.close());

    // Unrequested candidate matching muted topic "营销周刊" -> suppressed!
    const unreqEv = makeAssistantEvent({
      id: "ev-unreq-muted", appId: "lark:default", appLabel: "飞书",
      title: "订阅号", body: "本周营销周刊精选", occurredAt: daytimeTs,
    });
    coord.enqueueEscalation({
      digest: {
        id: "dig-unreq", situationKey: "lark:unreq-newsletter", appId: "lark:default", appLabel: "飞书",
        category: "message", urgency: "high", digest: "本周营销周刊精选", eventIds: [unreqEv.id],
        firstAt: daytimeTs, lastAt: daytimeTs, createdAt: daytimeTs,
      },
      events: [unreqEv],
    });
    await coord.waitIdle();
    expect(surfacedTitles).toEqual([]);
    expect((await fx.hub.harness.snapshot(AssistantDoc, BG))?.items ?? []).toHaveLength(0);

    // Explicit `requested` watch-rule candidate mentioning "营销周刊" -> NOT swallowed by unrequested mute!
    const reqEv = makeAssistantEvent({
      id: "ev-req-watch", appId: "lark:default", appLabel: "飞书",
      title: "财务", body: "营销周刊核对单已出", occurredAt: daytimeTs + 1_000,
    });
    coord.enqueueEscalation({
      digest: {
        id: "dig-req", situationKey: "lark:req-watch", appId: "lark:default", appLabel: "飞书",
        category: "message", urgency: "high", digest: "营销周刊核对单已出", eventIds: [reqEv.id],
        firstAt: daytimeTs + 1_000, lastAt: daytimeTs + 1_000, createdAt: daytimeTs + 1_000,
      },
      events: [reqEv],
      matchedRuleIds: [reqRule.id],
      deterministicRuleIds: [reqRule.id],
      decision: {
        id: "disp-req", digestId: "dig-req", startedAt: daytimeTs + 1_000,
        title: "营销周刊核对单已出", suggested: "remind", matchedRuleIds: [reqRule.id],
        ruleVersions: { [reqRule.id]: (await import("../packages/hub/src/assistant-delivery.js")).ruleVersion(reqRule) },
        candidateRules: [reqRule],
      },
    });
    await coord.waitIdle();
    expect(surfacedTitles).toEqual(["营销周刊核对单已出"]);
  });

  it("Gate 2 Production Assembly Closure: wires CheckBackRuntime + _onTicketSettled preemption, Quiet Hours live flush, startup owner-wake recovery, unrequested deliver preference gating, and MF-09 source-deletion commitment scrub", async () => {
    const notifications: string[] = [];
    const fx = await createHubFixture({
      prefix: "kulo-p1-prod-closure-", provider: "openai", modelId: "test-model", config: { model: { apiKey: "" } },
      respond: () => textTurn("[COORDINATOR_OK]"),
    });
    const offSub = fx.hub.subscribe({
      onNotification: (ev) => { notifications.push(ev.summary); },
    });
    registerCleanup(() => offSub());

    const rootCid = Number(fx.hub.rootConversation.id);
    const now = Date.now();

    // 1. (2c) `executeWorkHandoff` `deliver` (`unrequested`) evaluates `proactive-preferences.md` (including forged pubRef defense),
    //    while preserving `requested` / `owed` deliveries!
    const curPrefs = await fx.hub.identityFiles.read("proactive-preferences.md");
    await fx.hub.identityFiles.saveProactivePreferences({
      expected: curPrefs.version,
      content: "# 主动提醒偏好\n- 关于「广告弹窗」以后别再主动提醒我了\n",
      summary: "静音广告弹窗主动提醒",
    });

    const suppressedUnreq = await executeWorkHandoff(fx.hub.harness, {
      disposition: "deliver", key: "unreq-ad-1", topicId: "root", conversationId: rootCid,
      track: "unrequested", title: "双十二广告弹窗推荐", summary: "点击领取优惠券",
      publicationRef: `pub:${rootCid}:999999`, // forged pubRef MUST NOT bypass preference suppression!
      now,
    }, BG);
    expect(suppressedUnreq).toMatchObject({
      disposition: "deliver", suppressedByPreferences: true, suppressionReason: "muted_topic:广告弹窗",
    });
    expect(suppressedUnreq.deliveryRecord).toBeUndefined();

    const allowedReq = await executeWorkHandoff(fx.hub.harness, {
      disposition: "deliver", key: "req-ad-audit", topicId: "root", conversationId: rootCid,
      requested: true, title: "用户要求核查的广告弹窗拦截报告", summary: "已定位 3 处广告弹窗脚本",
      now: now + 10,
    }, BG);
    expect(allowedReq.suppressedByPreferences).toBeUndefined();
    expect(allowedReq.deliveryRecord?.deliveryStatus).toBe("owed");

    // 2. (2c / MF-09) Ledger source-event deletion (`deleteEvents` -> `AssistantCoordinator.forgetEvents` -> `cancelProactiveDeliveriesForDeletedEventsInTx`)
    //    atomically cancels & scrubs linked `WorkCommitmentRecord`s (both via `deliveryRecordKey` and via `evidenceRefs`)!
    const ingested = await fx.hub.assistantLedger.ingestBatch("local", {
      batchId: "b-mf09", streamId: "s-mf09", sourceEpoch: "ep-mf09", driverId: "lark-cli",
      events: [{
        nativeEventId: "ne-mf09-1", eventVersion: "1", appId: "lark:default", appLabel: "飞书",
        title: "机密客户线索", body: "涉敏原文线索-7788", occurredAt: now,
      }],
    }, (v) => v, now);
    const srcEvId = ingested.inserted[0]!.id;
    await fx.hub.harness.commit(async (tx) => {
      const deliv = await admitProactiveDeliveryInTx(tx, {
        wakeId: "wake-mf09-del", target: "root", conversationId: rootCid, generation: 1, track: "requested",
        situationId: "sit-mf09-del", situationKey: "lark:mf09-del", sourceApp: "lark:default", sourceLabel: "飞书",
        title: "机密客户线索跟进", summary: "涉敏原文线索-7788", preExistingOwed: true,
        ruleIds: ["r-mf09"], sourceEventIds: [srcEvId], requestId: "kulo:mf09-del",
        deliveryStatus: "owed", createdAt: now, updatedAt: now,
      });
      await recordWorkCommitmentInTx(tx, {
        id: "commit-mf09-linked", topicId: "root", conversationId: rootCid, actor: "kulo",
        summary: "向用户汇报涉敏原文线索-7788", epistemic: "confirmed",
        evidenceRefs: ["watch:r-mf09"], status: "owed", deliveryRecordKey: deliv.key, now,
      });
      await recordWorkCommitmentInTx(tx, {
        id: "commit-mf09-evidence", topicId: "root", conversationId: rootCid, actor: "kulo",
        summary: "直接引用涉敏原文线索-7788 的承诺", epistemic: "inferred",
        evidenceRefs: [srcEvId], recordedAt: now, status: "owed", now,
      });
    }, BG);

    await fx.hub.assistantLedger.deleteEvents([srcEvId]);
    await waitFor(async () => {
      const cont = await fx.hub.harness.snapshot(WorkContinuityDoc, BG);
      return cont?.commitments["commit-mf09-linked"]?.status === "cancelled"
        && cont?.commitments["commit-mf09-evidence"]?.status === "cancelled";
    }, 5_000);
    const contAfterDelete = (await fx.hub.harness.snapshot(WorkContinuityDoc, BG))!;
    expect(contAfterDelete.commitments["commit-mf09-linked"]).toMatchObject({
      status: "cancelled", summary: "[已删除]", evidenceRefs: [],
    });
    expect(contAfterDelete.commitments["commit-mf09-evidence"]).toMatchObject({
      status: "cancelled", summary: "[已删除]", evidenceRefs: [],
    });
    expect(JSON.stringify(contAfterDelete.commitments)).not.toContain("涉敏原文线索-7788");

    // 3. (2b) `assistantWatchRules.setQuietHours({ enabled: false })` immediately flushes Quiet Hours deferred watch obligations!
    const quietWatchHit = await fx.hub.harness.commit(async (tx) => {
      const asst = await tx.doc(AssistantDoc);
      asst.lark = { enabled: true, selectedProfiles: [] };
      setQuietHoursInDoc(asst, { enabled: true, start: "00:00", end: "23:59", timezone: "UTC", mode: "strict", revision: 1 });
      const rule = createWatchRuleInDoc(asst, {
        label: "夜间构建成功通知", mode: "once", apps: ["lark"], keywords: ["构建通过"],
      }, now);
      return settleFiniteWatchHitInTx(tx, {
        ruleId: rule.id, now: Date.UTC(2026, 11, 25, 2, 0, 0), topicId: "root", conversationId: rootCid,
        sourceApp: "lark:default", sourceLabel: "飞书", title: "夜间构建通过", summary: "Release 包已签名就绪",
        quietHours: { enabled: true, start: "00:00", end: "23:59", timezone: "UTC" },
      });
    }, BG);
    expect(quietWatchHit.settled).toBe(true);
    if (!quietWatchHit.settled) throw new Error("expected settled");
    expect(quietWatchHit.commitment.status).toBe("deferred");

    await fx.hub.assistantWatchRules.setQuietHours({ enabled: false, mode: "strict", timezone: "UTC", revision: (await fx.hub.assistantWatchRules.list()).quietHours!.revision, start: "23:00", end: "08:00" });
    await waitFor(async () => {
      const c = (await fx.hub.harness.snapshot(WorkContinuityDoc, BG))?.commitments[quietWatchHit.commitment.id];
      return c?.status === "fulfilled";
    }, 5_000);
    expect(notifications.some((n) => n.includes("夜间构建通过"))).toBe(true);

    // 4. (2a + 2b) Production `CheckBackRuntime` + `OngoingTasks` schedule sync + `_onTicketSettled` early Worker receipt preemption + `reconcileOwnerWakes`:
    await fx.hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      st.tickets["T-PROD-PREEMPT"] = {
        id: "T-PROD-PREEMPT", commandId: "cmd-preempt", title: "线上回归压测", goal: "压测",
        scope: "read", role: "coder", status: "ready", envId: "local", workspaceDir: "/tmp",
        workerConversationId: 777, runEpoch: 1, originTopicId: "root", originConversationId: rootCid,
        createdAt: now, updatedAt: now + 50,
        latestReport: { state: "ready", summary: "全链路 0 错误提前完成", at: now + 50 },
      };
      await createGoalInTx(tx, {
        id: "goal-prod-rt", topicId: "root", conversationId: rootCid,
        userWords: "盯线上回归压测，30 分钟后或完成时复查", assistantDistillation: "线上回归压测复查",
        stopCondition: "压测完成", deliveryTarget: "root", now,
      });
      await scheduleCheckBackInTx(tx, {
        id: "cb-prod-preempt", goalId: "goal-prod-rt", ticketId: "T-PROD-PREEMPT",
        topicId: "root", conversationId: rootCid, title: "30 分钟兜底复查",
        dueAt: Date.now() + 1_800_000, stopCondition: "压测完成", deliveryTarget: "root", now,
      });
    }, BG);

    await fx.hub._rt.checkBackRuntime.onScheduleChanged(BG);
    expect(fx.hub._rt.checkBackRuntime.armedTimerCount).toBe(1);

    // Decision 2-A / R1-1 hard invariant: capture `rootConversation` entry count BEFORE `CheckBackRuntime` & `reconcileOwnerWakes`
    // and assert ZERO foreground entries are ever appended to `rootConversation`!
    const rootEntriesBeforeBackstage = (await fx.hub.rootConversation.entries({ order: "ascending" }, 200, undefined, BG)).items.length;

    await fx.hub._onTicketSettled("T-PROD-PREEMPT");
    await fx.hub._rt.checkBackRuntime.waitIdle();
    expect(fx.hub._rt.checkBackRuntime.armedTimerCount).toBe(0);
    const preemptedCb = (await fx.hub.harness.snapshot(WorkContinuityDoc, BG))?.checkBacks["cb-prod-preempt"];
    expect(preemptedCb?.status).toBe("completed");
    expect(preemptedCb?.claimedBy).toBe("receipt");
    expect(preemptedCb?.lastOutcome).toContain("全链路 0 错误提前完成");

    // Seed an un-dispatched `pendingWakes` entry and verify `hub._rt.reconcileOwnerWakes()` dispatches it in backstage
    // WITHOUT writing a single entry into `rootConversation`!
    await executeWorkHandoff(fx.hub.harness, {
      disposition: "wake_owner", key: "boot-recover-kulo-wake", ownerId: "kulo",
      priority: true, summary: "重启后待恢复的幕后唤醒", now: Date.now(),
    }, BG);
    expect((await fx.hub.harness.snapshot(WorkHandoffDoc, BG))?.pendingWakes?.["boot-recover-kulo-wake:1"]?.status).toBe("pending");
    const recWakes = await fx.hub._rt.reconcileOwnerWakes(BG);
    expect(recWakes.dispatched).toContain("boot-recover-kulo-wake:1");
    const handoffAfterBoot = (await fx.hub.harness.snapshot(WorkHandoffDoc, BG))!;
    expect(handoffAfterBoot.pendingWakes?.["boot-recover-kulo-wake:1"]?.status).toBe("dispatched");
    expect(handoffAfterBoot.maintenanceLog.some((e) => e.id === "backstage-wake:boot-recover-kulo-wake:1")).toBe(true);

    const rootEntriesAfterBackstage = (await fx.hub.rootConversation.entries({ order: "ascending" }, 200, undefined, BG)).items.length;
    expect(rootEntriesAfterBackstage).toBe(rootEntriesBeforeBackstage);

    // R1-1 generation-aware `requestId`: two consecutive `member_immediate` wakes across generation 1 & generation 2
    // with the EXACT SAME `summary` MUST derive distinct `requestId`s (via `idempotencyKey`) and NEVER get swallowed!
    const coder = await fx.hub.collaboration.saveAgent({
      name: "Coder",
      assistant: { defaultProvider: "openai", defaultModel: "test-model", thinkingLevel: "off" },
      instructions: "", memory: "",
    });
    const memCid = (await fx.hub.harness.snapshot(KuloStateDoc, BG))!.topics![coder.topicId]!.conversationId;
    const memConv = (await fx.hub.harness.conversation(memCid as ConversationId, BG))!;
    const coderCaller = resolveScheduleCallerFromState(
      (await fx.hub.harness.snapshot(KuloStateDoc, BG))!,
      { conversationId: memCid, topicId: coder.topicId, isAutomaticTurn: false },
    );
    for (const gen of [1, 2] as const) {
      await executeWorkHandoff(fx.hub.harness, {
        disposition: "wake_owner", key: "same-summary-multi-gen", generation: gen,
        ownerId: coder.id, topicId: coder.topicId, caller: coderCaller,
        priority: true, summary: "完全相同的高优唤醒摘要", now: Date.now() + gen,
      }, BG);
    }
    const recMemberGens = await fx.hub._rt.reconcileOwnerWakes(BG);
    expect(recMemberGens.dispatched).toEqual(["same-summary-multi-gen:1", "same-summary-multi-gen:2"]);
    await memConv.waitForIdle(BG);
    const memWakeEntries = (await memConv.entries({ order: "ascending" }, 50, undefined, BG)).items
      .filter((e) => CoordinatorEventEntry.is(e) && (e.data as { eventKind?: string })?.eventKind === "work_member_wake");
    expect(memWakeEntries).toHaveLength(2);
  });

  it("Gate 2 R2 MF-01 & MF-01/13: merges system quietHours (20:00–21:00) + personal preferences (22:30–08:00), defers daytime failed retries at 23:05, keeps 01:30 reconcile deferred, reschedules on preference edits, and auto-flushes at 08:05 via setTimeout without manual reconcile", async () => {
    const stateDir = useTempDir("kulo-r2-mf01-timer-");
    const identityDir = path.join(stateDir, "identity");
    fs.mkdirSync(identityDir, { recursive: true });
    const identityFiles = new KuloIdentityFiles(() => ({ directory: identityDir, directoryRevision: 1 }), {
      managedDirectory: identityDir,
    });
    const initPref = await identityFiles.read("proactive-preferences.md");
    await identityFiles.saveProactivePreferences({
      expected: initPref.version,
      content: "# 主动提醒偏好\n- 每天 22:30–08:00 免打扰，非紧急后台进展统一留到早上再提醒\n",
      summary: "设置个人夜间免打扰窗口",
    });

    const { harness } = await openHarness();
    const ledger = new AssistantLedger({ stateDir });
    registerCleanup(() => ledger.close());

    const daytimeTs = Date.UTC(2026, 11, 25, 15, 0, 0);
    const retryNightTs = Date.UTC(2026, 11, 25, 23, 5, 0); // system 20:00–21:00 OVER, personal 22:30–08:00 QUIET!
    const nightHitTs = Date.UTC(2026, 11, 26, 1, 30, 0);   // system 20:00–21:00 OVER, personal 22:30–08:00 QUIET!
    const naturalExpiryTs = Date.UTC(2026, 11, 26, 4, 0, 0);
    const morning800Ts = Date.UTC(2026, 11, 26, 8, 0, 0);
    const morning805Ts = Date.UTC(2026, 11, 26, 8, 5, 0);
    const clock = { now: daytimeTs };

    // Deterministic timer harness proving real `setTimeout` scheduling & rescheduling without external `reconcile`!
    let nextTimerId = 1;
    const timers = new Map<number, { fireAt: number; fn: () => void }>();
    const setTimer = (fn: () => void, delayMs: number) => {
      const id = nextTimerId++;
      timers.set(id, { fireAt: clock.now + Math.max(0, delayMs), fn });
      return id as unknown as ReturnType<typeof setTimeout>;
    };
    const clearTimer = (handle: ReturnType<typeof setTimeout>) => {
      timers.delete(handle as unknown as number);
    };
    const fireDueTimers = async () => {
      let guard = 0;
      while (guard++ < 16) {
        const due = [...timers.entries()].filter(([, t]) => t.fireAt <= clock.now).sort((a, b) => a[1].fireAt - b[1].fireAt)[0];
        if (!due) break;
        timers.delete(due[0]);
        due[1].fn();
        await new Promise((r) => setTimeout(r, 15));
      }
    };

    // Verify pure unified effective quiet window evaluator across 20:30 (system), 21:30 (awake), 23:05 (personal), and 01:30 (personal):
    const sysQh = { enabled: true, start: "20:00", end: "21:00", timezone: "UTC", mode: "strict", revision: 1 } as const;
    const prefsTextInitial = (await identityFiles.read("proactive-preferences.md")).content;
    expect(evaluateEffectiveQuietWindow({ nowMs: Date.UTC(2026, 11, 25, 20, 30, 0), quietHours: sysQh, proactivePreferencesText: prefsTextInitial }))
      .toMatchObject({ quiet: true, systemQuiet: true, preferenceQuiet: false, nextEffectiveWakeAt: Date.UTC(2026, 11, 25, 21, 0, 0) });
    expect(evaluateEffectiveQuietWindow({ nowMs: Date.UTC(2026, 11, 25, 21, 30, 0), quietHours: sysQh, proactivePreferencesText: prefsTextInitial }).quiet).toBe(false);
    expect(evaluateEffectiveQuietWindow({ nowMs: retryNightTs, quietHours: sysQh, proactivePreferencesText: prefsTextInitial }))
      .toMatchObject({ quiet: true, systemQuiet: false, preferenceQuiet: true, nextEffectiveWakeAt: morning800Ts });

    const rootConv = await harness.createConversation({ ownership: { kind: "ownerless" } }, BG);
    const rootCid = Number(rootConv.id);
    // Pause chat so `executeWake` enters fallback notification delivery deterministically without needing an LLM turn.
    const { dayRule, nightFiniteRule } = await harness.commit(async (tx) => {
      const [st, asst] = await Promise.all([tx.doc(KuloStateDoc), tx.doc(AssistantDoc)]);
      st.activeRootConversationId = rootCid;
      st.topics = { root: { id: "root", conversationId: rootCid, title: "Kulo", createdAt: daytimeTs, updatedAt: daytimeTs } };
      st.conversationToTopic = { [String(rootCid)]: "root" };
      st.pausedChats = { [String(rootCid)]: true };
      asst.lark = { enabled: true, selectedProfiles: [] };
      setQuietHoursInDoc(asst, sysQh);
      const rDay = createWatchRuleInDoc(asst, {
        label: "白天盯盘任务", mode: "continuous", apps: ["lark"], keywords: ["day-build"],
      }, daytimeTs - 10_000);
      const rNight = createWatchRuleInDoc(asst, {
        label: "凌晨 4 点窗口前一次性盯盘", mode: "once", apps: ["lark"], keywords: ["night-pr-901"],
        expiresAt: naturalExpiryTs,
      }, daytimeTs - 10_000);
      return { dayRule: rDay, nightFiniteRule: rNight };
    }, BG);

    let emitOnline = false; // Simulate daytime notification channel failure at 15:00!
    const notifications: Array<{ summary: string; at: number }> = [];
    const getProactivePreferencesText = () => identityFiles.read("proactive-preferences.md").then((r) => (r.exists ? r.content : ""));

    const wakeService = new AssistantProactiveWakeService({
      harness, ledgerDbPath: ledger.dbPath, getProactivePreferencesText,
      setTimer, clearTimer, now: () => clock.now,
      redact: (t) => t, agentName: () => "Kulo",
      canMutateState: () => true, isVoiceCallActive: () => false,
      queueChat: (_tid, fn) => fn(),
      resolveWatchedTopic: async (topicId) => ({ topicId, conversation: rootConv }),
      resumeIfNotRecovering: () => {},
      onItemsChanged: () => {}, onTopicsChanged: () => {},
      canEmitNotification: () => emitOnline,
      emitNotification: (ev) => {
        if (!emitOnline) return false;
        notifications.push({ summary: ev.summary ?? "", at: clock.now });
        return true;
      },
    });
    registerCleanup(() => wakeService.close());

    const coordinator = new AssistantCoordinator({
      harness, ledger, now: () => clock.now, setTimer, clearTimer, getProactivePreferencesText,
      ambientModel: {
        completeZeroToolJson: async () => JSON.stringify({ action: "wake_chat", kind: "alert", title: "盯盘命中", summary: "检查已完成" }),
      } as never,
      agentName: () => "Kulo", redact: (t) => t, envDisplayName: () => "MacStudio",
      isForegroundBusy: () => false,
      createDetachedOrchestratorConversation: async () => ({ id: rootConv.id }),
      onItemsChanged: () => {}, onTopicsChanged: () => {},
      executeProactiveWake: (inp) => wakeService.executeWake(inp),
      reconcileProactiveDeliveries: (c) => wakeService.reconcilePendingDeliveries(c).then(() => {}),
      onCardAlertNotification: (inp) => { wakeService.emitCardAlertNotification(inp); },
    });
    registerCleanup(() => coordinator.close());
    await coordinator.start(BG);

    const ingestRuleHit = async (nativeId: string, body: string, rule: typeof dayRule) => {
      const { inserted } = await ledger.ingestBatch("local", {
        streamId: "lark:default", sourceEpoch: "ep-r2-mf01", driverId: "lark-cli", batchId: `b-${nativeId}`,
        events: [{
          nativeEventId: nativeId, eventVersion: "v1", occurredAt: clock.now,
          appId: "lark:default", appLabel: "飞书", category: "message", title: "CI Bot", body,
        }],
      }, (t) => t, clock.now);
      const ev = inserted[0]!;
      coordinator.enqueueEscalation({
        digest: {
          id: `dig-${nativeId}`, situationKey: `lark:${nativeId}`, appId: ev.appId, appLabel: ev.appLabel,
          category: "message", urgency: "high", digest: body, eventIds: [ev.id],
          firstAt: clock.now, lastAt: clock.now, createdAt: clock.now,
        },
        events: [ev], matchedRuleIds: [rule.id], deterministicRuleIds: [rule.id],
      });
      await coordinator.waitIdle();
    };

    // (1) Daytime 15:00 hit while `emitOnline === false`: notification fails and stays `notificationPending: true`!
    await ingestRuleHit("day-1", "day-build artifact failed to push", dayRule);
    expect(notifications).toHaveLength(0);
    const afterDayFail = Object.values((await harness.snapshot(ProactiveDeliveryDoc, BG))!.records);
    expect(afterDayFail).toHaveLength(1);
    expect(afterDayFail[0]?.notificationPending).toBe(true);

    // (2) Notification channel recovers, and retry runs at 23:05 UTC (personal quiet hours 22:30–08:00):
    //     MUST NOT emit at 23:05; MUST transition to `deferred` and arm auto-resume timer for 08:00 UTC!
    emitOnline = true;
    clock.now = retryNightTs;
    await wakeService.reconcilePendingDeliveries(BG);
    expect(notifications).toHaveLength(0);
    const after2305 = Object.values((await harness.snapshot(ProactiveDeliveryDoc, BG))!.records)[0]!;
    expect(after2305.deliveryStatus).toBe("deferred");
    expect(after2305.notificationPending).toBeUndefined();
    expect([...timers.values()].some((t) => t.fireAt === morning800Ts)).toBe(true);

    // (3) At 01:30 UTC (system 20:00–21:00 ended hours ago, personal 22:30–08:00 still quiet!):
    //     finite `nightFiniteRule` (`expiresAt = 04:00`) hits -> deferred; calling `reconcile` at 01:30 MUST keep BOTH deferred!
    clock.now = nightHitTs;
    await ingestRuleHit("night-1", "night-pr-901 merged cleanly", nightFiniteRule);
    await wakeService.reconcilePendingDeliveries(BG);
    expect(notifications).toHaveLength(0);
    const contAt0130 = (await harness.snapshot(WorkContinuityDoc, BG))!;
    expect(Object.values(contAt0130.commitments).filter((c) => c.status === "deferred")).toHaveLength(2);

    // (4) User adjusts `proactive-preferences.md` quiet end from 08:00 to 08:05 -> auto-resume timer reschedules to 08:05!
    const curPref = await identityFiles.read("proactive-preferences.md");
    await identityFiles.saveProactivePreferences({
      expected: curPref.version,
      content: "# 主动提醒偏好\n- 每天 22:30–08:05 免打扰，非紧急后台进展统一留到早上再提醒\n",
      summary: "静默结束时间延后 5 分钟到 08:05",
    });
    await waitFor(() => [...timers.values()].some((t) => t.fireAt === morning805Ts), 2_000);

    // At 08:02 UTC (past 04:00 natural expiry & past old 08:00, but before new 08:05), timer has NOT fired yet:
    clock.now = Date.UTC(2026, 11, 26, 8, 2, 0);
    await fireDueTimers();
    expect(notifications).toHaveLength(0);

    // (5) Advance to 08:05 UTC and fire due `setTimeout` timers — ZERO manual `reconcile` or `flush` calls!
    clock.now = morning805Ts;
    await fireDueTimers();
    await waitFor(async () => {
      const cont = await harness.snapshot(WorkContinuityDoc, BG);
      return Object.values(cont?.commitments ?? {}).filter((c) => c.status === "fulfilled").length === 2;
    }, 3_000);
    expect(notifications).toHaveLength(2);
    expect(notifications.every((n) => n.at === morning805Ts)).toBe(true);
  });

  it("Gate 2 R2 MF-03 & MF-07: enforces monotonic goalGenerationHighWater against same-ID overwrite/regression and isolates cross-scope sub-records + strips non-whitelist fields in queryAuthorizedAgendaInTx", async () => {
    const { harness } = await openHarness();
    const now = Date.UTC(2026, 11, 25, 10, 0, 0);

    const rootConv = await harness.createConversation({ ownership: { kind: "ownerless" } }, BG);
    const rootCid = Number(rootConv.id);
    await harness.commit(async (tx) => {
      const [st, personal] = await Promise.all([tx.doc(KuloStateDoc), tx.doc(PersonalityDoc as never) as Promise<{ forgottenTerms: Array<{ term: string; forgottenAt: string }> }>]);
      st.activeRootConversationId = rootCid;
      st.topics = {
        root: { id: "root", conversationId: rootCid, title: "Kulo", projectId: "proj-alpha", createdAt: now, updatedAt: now },
        "topic-coder": { id: "topic-coder", conversationId: 11, title: "Coder", projectId: "proj-alpha", collaboration: { kind: "direct", members: ["coder"] }, createdAt: now, updatedAt: now },
        "topic-designer": { id: "topic-designer", conversationId: 22, title: "Designer 私聊", projectId: "proj-alpha", collaboration: { kind: "direct", members: ["designer"] }, createdAt: now, updatedAt: now },
        "topic-other-proj": { id: "topic-other-proj", conversationId: 33, title: "Other Project", projectId: "proj-beta", createdAt: now, updatedAt: now },
      };
      st.conversationToTopic = { [String(rootCid)]: "root", "11": "topic-coder", "22": "topic-designer", "33": "topic-other-proj" };
      st.workspaceAgents = {
        coder: { id: "coder", name: "Coder", topicId: "topic-coder", enabled: true } as never,
        designer: { id: "designer", name: "Designer", topicId: "topic-designer", enabled: true } as never,
      };
      personal.forgottenTerms = [{ term: "绝密代号朱雀", forgottenAt: new Date(now).toISOString() }];
    }, BG);

    // --- MF-03: Create gen-1 Goal (Coder) -> transfer to Kulo (gen-2) + add Coder supervisor (gen-3) -> reject same-ID createGoalInTx & stale rollback ---
    const g1 = await harness.commit((tx) => createGoalInTx(tx, {
      id: "goal-r2-hwm", topicId: "root", conversationId: rootCid, projectId: "proj-alpha",
      owner: "coder", userWords: "用户原话：预算底牌 50 万不能外露",
      assistantDistillation: "推进网关灰度迁移", stopCondition: "内部阈值 error_rate < 0.01%",
      deliveryTarget: "secret-goal-webhook", monitoringSignal: "grafana:internal-token",
      acceptanceCriteria: [{ id: "ac-1", description: "内部验收隐私条款", required: true }], now,
    }), BG);
    expect(g1.generation).toBe(1);
    expect((await harness.snapshot(WorkContinuityDoc, BG))?.goalGenerationHighWater?.["goal-r2-hwm"]).toBe(1);

    const rootCaller = resolveScheduleCallerFromState((await harness.snapshot(KuloStateDoc, BG))!, { conversationId: rootCid, isAutomaticTurn: false });
    const userMsg1 = "@Kulo goal-r2-hwm 接下来由你接手负责";
    const userMsg2 = "@Coder 帮我跟进监督 goal-r2-hwm";
    const [xferEntry1, xferEntry2] = await harness.commit(async (tx) => [
      await tx.appendEntry(KuloUserEntry, rootConv.id, { data: { text: userMsg1, createdAt: now + 90 } as never }),
      await tx.appendEntry(KuloUserEntry, rootConv.id, { data: { text: userMsg2, createdAt: now + 95 } as never }),
    ], BG);
    await harness.commit(async (tx) => {
      const grantOwner = await transferWorkAuthorityInTx(tx, {
        caller: rootCaller, targetKey: "goal:goal-r2-hwm", kind: "goal", topicId: "root", projectId: "proj-alpha",
        mode: "owner", targetAgentId: "kulo", grantedByEntryId: Number(xferEntry1.id), now: now + 100,
      });
      await syncGoalAuthorityFromGrantInTx(tx, { goalId: "goal-r2-hwm", grant: grantOwner, now: now + 100 });
      const grantSup = await transferWorkAuthorityInTx(tx, {
        caller: rootCaller, targetKey: "goal:goal-r2-hwm", kind: "goal", topicId: "root", projectId: "proj-alpha",
        mode: "supervisor", targetAgentId: "coder", grantedByEntryId: Number(xferEntry2.id), now: now + 110,
      });
      await syncGoalAuthorityFromGrantInTx(tx, { goalId: "goal-r2-hwm", grant: grantSup, now: now + 110 });
    }, BG);
    const afterXfer = (await harness.snapshot(WorkContinuityDoc, BG))!.goals["goal-r2-hwm"]!;
    expect(afterXfer).toMatchObject({ owner: "kulo", generation: 2, supervisors: ["coder"] });
    expect((await harness.snapshot(WorkContinuityDoc, BG))?.goalGenerationHighWater?.["goal-r2-hwm"]).toBe(2);

    // Same-ID `createGoalInTx` MUST throw 409 `goal_already_exists` and NEVER overwrite Kulo gen-2 back to Coder gen-1!
    await expect(harness.commit((tx) => createGoalInTx(tx, {
      id: "goal-r2-hwm", topicId: "root", conversationId: rootCid, owner: "coder",
      userWords: "企图覆盖回退", assistantDistillation: "回退攻击", stopCondition: "none", deliveryTarget: "root", now: now + 200,
    }), BG)).rejects.toMatchObject({ status: 409, code: "goal_already_exists" });

    // Stale gen-1 grant sync or checkpoint from old owner Coder MUST NOT regress Kulo's gen-2 goal!
    const staleSynced = await harness.commit((tx) => syncGoalAuthorityFromGrantInTx(tx, {
      goalId: "goal-r2-hwm",
      grant: {
        targetKey: "goal:goal-r2-hwm", kind: "goal", topicId: "root", projectId: "proj-alpha",
        ownerId: "coder", supervisors: [], generation: 1,
        authEpoch: afterXfer.authEpoch, updatedAt: now + 50,
      },
      now: now + 300,
    }), BG);
    expect(staleSynced).toBeNull();
    await expect(harness.commit((tx) => appendGoalCheckpointInTx(tx, {
      goalId: "goal-r2-hwm", summary: "旧代越权写入", expectedGeneration: 1, actorId: "coder", now: now + 300,
    }), BG)).rejects.toMatchObject({ status: 403, code: "workspace_scope_denied" });
    expect((await harness.snapshot(WorkContinuityDoc, BG))!.goals["goal-r2-hwm"]).toMatchObject({ owner: "kulo", generation: 2 });

    // Even if a separate terminal goal record is deleted/pruned and recreated with the same ID, generation advances from high-water (1 -> 2)!
    await harness.commit(async (tx) => {
      await createGoalInTx(tx, {
        id: "goal-ephemeral", topicId: "root", conversationId: 1, userWords: "第一代", assistantDistillation: "第一代",
        stopCondition: "done", deliveryTarget: "root", status: "completed", now,
      });
      const doc = await tx.doc(WorkContinuityDoc);
      delete doc.goals["goal-ephemeral"];
      const recreated = await createGoalInTx(tx, {
        id: "goal-ephemeral", topicId: "root", conversationId: 1, userWords: "重建同 ID", assistantDistillation: "重建同 ID",
        stopCondition: "done", deliveryTarget: "root", now: now + 500,
      });
      expect(recreated.generation).toBe(2);
    }, BG);

    // --- MF-07: Sub-record independent five-power check + whitelist DTO + forgottenForScope ---
    await harness.commit(async (tx) => {
      // 1) Same-scope ("root") commitment & checkBack under `goal-r2-hwm` -> visible to Coder supervisor ONLY as sanitized whitelist DTO
      await recordWorkCommitmentInTx(tx, {
        id: "c-root-ok", goalId: "goal-r2-hwm", topicId: "root", conversationId: rootCid, projectId: "proj-alpha",
        actor: "kulo", summary: "跟进网关灰度流量切换", epistemic: "confirmed",
        evidenceRefs: ["secret-msg-id-999"], status: "owed", now,
      });
      await scheduleCheckBackInTx(tx, {
        id: "cb-root-ok", goalId: "goal-r2-hwm", topicId: "root", conversationId: rootCid,
        title: "灰度 30 分钟复查", dueAt: now + 1_800_000,
        stopCondition: "内部敏感停止阈值 < 0.01%", deliveryTarget: "secret-webhook-url", now,
      });
      // 2) Tombstoned same-scope commitment -> MUST be filtered out by `forgottenForScope`!
      await recordWorkCommitmentInTx(tx, {
        id: "c-root-forgotten", goalId: "goal-r2-hwm", topicId: "root", conversationId: rootCid, projectId: "proj-alpha",
        actor: "kulo", summary: "汇报绝密代号朱雀专项进展", epistemic: "confirmed", status: "owed", now,
      });
      // 3) Designer private-chat commitment & checkBack linked to the SAME `goal-r2-hwm` -> MUST BE BLOCKED for Coder!
      await recordWorkCommitmentInTx(tx, {
        id: "c-designer-priv", goalId: "goal-r2-hwm", topicId: "topic-designer", conversationId: 22, projectId: "proj-alpha",
        actor: "kulo", summary: "Designer 私聊高管薪酬视觉稿承诺", epistemic: "confirmed", status: "owed", now,
      });
      await scheduleCheckBackInTx(tx, {
        id: "cb-designer-priv", goalId: "goal-r2-hwm", topicId: "topic-designer", conversationId: 22,
        title: "Designer 私聊复查", dueAt: now + 1_800_000, stopCondition: "私聊验收", deliveryTarget: "topic-designer", now,
      });
      // 4) Cross-project commitment linked to `goal-r2-hwm` -> MUST BE BLOCKED for Coder!
      await recordWorkCommitmentInTx(tx, {
        id: "c-cross-proj", goalId: "goal-r2-hwm", topicId: "topic-other-proj", conversationId: 33, projectId: "proj-beta",
        actor: "kulo", summary: "跨项目机密承诺", epistemic: "confirmed", status: "owed", now,
      });
    }, BG);

    const coderCaller = resolveScheduleCallerFromState((await harness.snapshot(KuloStateDoc, BG))!, {
      conversationId: 11, topicId: "topic-coder", isAutomaticTurn: false,
    });
    const coderAgenda = await harness.commit((tx) => queryAuthorizedAgendaInTx(tx, { caller: coderCaller, now }), BG);

    expect(coderAgenda.goals.map((g) => g.id)).toEqual(["goal-r2-hwm"]);
    expect(coderAgenda.goals[0]).toMatchObject({
      id: "goal-r2-hwm", assistantDistillation: "推进网关灰度迁移",
      userWords: "", stopCondition: "", deliveryTarget: "root", acceptanceCriteria: [], checkpoints: [],
    });
    expect(coderAgenda.goals[0]?.monitoringSignal).toBeUndefined();

    // Only `c-root-ok` & `cb-root-ok` are visible; Designer private-chat, cross-project, and tombstoned sub-records are completely absent!
    expect(coderAgenda.commitments.map((c) => c.id)).toEqual(["c-root-ok"]);
    expect(coderAgenda.commitments[0]?.evidenceRefs).toEqual([]);
    expect(coderAgenda.checkBacks.map((cb) => cb.id)).toEqual(["cb-root-ok"]);
    expect(coderAgenda.checkBacks[0]).toMatchObject({ id: "cb-root-ok", stopCondition: "", deliveryTarget: "root" });
    const serializedAgenda = JSON.stringify(coderAgenda);
    expect(serializedAgenda).not.toContain("Designer 私聊");
    expect(serializedAgenda).not.toContain("预算底牌 50 万");
    expect(serializedAgenda).not.toContain("内部敏感停止阈值");
    expect(serializedAgenda).not.toContain("secret-goal-webhook");
    expect(serializedAgenda).not.toContain("secret-webhook-url");
    expect(serializedAgenda).not.toContain("绝密代号朱雀");
  });

  it("Gate 2 R2 MF-02 & MF-13: exposes real authorized Goal/CheckBack/Agenda tools with automatic CheckBackRuntime re-arm, rejects non-preference user turns ('今天天气怎么样') with 403, and blocks A1->B2->A3 stale ABA writes inside serial lock", async () => {
    let phase: "idle" | "create_and_schedule" | "cancel_cb" | "weather_hijack" | "aba_stale_tool" = "idle";
    let seenBoardResults = 0;
    let seenIdentityWriteResults = 0;
    const toolOutputs: Record<string, string> = {};
    let staleA1ForTool: { directoryRevision: number; sha256: string | null; rev: number } = { directoryRevision: 1, sha256: null, rev: 1 };

    const fx = await createHubFixture({
      prefix: "kulo-r2-mf02-mf13-", provider: "openai", modelId: "test-model", config: { model: { apiKey: "" } },
      respond: (req) => {
        if (phase === "idle") return textTurn("OK");
        if (phase === "create_and_schedule") {
          const boardResults = allToolResults(req, "kulo_task_board");
          const statusResults = allToolResults(req, "kulo_status");
          if (!collectContextTools(req).has("kulo_task_board")) {
            return toolTurn("tool_search", { query: "kulo_task_board", limit: 4 });
          }
          if (boardResults.length === seenBoardResults) {
            return toolTurn("kulo_task_board", {
              action: "create_goal", goal_id: "goal-tool-r2",
              goal: "持续跟踪线上金丝雀构建并在半小时后复查",
              stop_condition: "金丝雀指标全绿或回滚完成", delivery_target: "chat",
            });
          }
          if (boardResults.length === seenBoardResults + 1) {
            return toolTurn("kulo_task_board", {
              action: "schedule_check_back", check_back_id: "cb-tool-r2", goal_id: "goal-tool-r2",
              board_title: "30 分钟金丝雀复查", due_in_seconds: 1_800,
              stop_condition: "金丝雀指标全绿", delivery_target: "chat",
            });
          }
          if (statusResults.length === 0) {
            return toolTurn("kulo_status", { action: "agenda" });
          }
          toolOutputs.createGoal = toolResultText(boardResults[seenBoardResults]!);
          toolOutputs.scheduleCb = toolResultText(boardResults[seenBoardResults + 1]!);
          toolOutputs.agenda = toolResultText(statusResults[0]!);
          seenBoardResults = boardResults.length;
          phase = "idle";
          return textTurn("已创建目标并预约复查");
        }
        if (phase === "cancel_cb") {
          const boardResults = allToolResults(req, "kulo_task_board");
          if (!collectContextTools(req).has("kulo_task_board")) {
            return toolTurn("tool_search", { query: "kulo_task_board", limit: 4 });
          }
          if (boardResults.length === seenBoardResults) {
            return toolTurn("kulo_task_board", {
              action: "control_check_back", check_back_id: "cb-tool-r2", check_back_action: "cancel",
            });
          }
          toolOutputs.cancelCb = toolResultText(boardResults.at(-1)!);
          seenBoardResults = boardResults.length;
          phase = "idle";
          return textTurn("已取消复查");
        }
        if (phase === "weather_hijack") {
          const writes = allToolResults(req, "kulo_proactive_preferences_write");
          if (writes.length > seenIdentityWriteResults) {
            seenIdentityWriteResults = writes.length;
            toolOutputs.weatherHijack = toolResultText(writes.at(-1)!);
            phase = "idle";
            return textTurn("被拦截");
          }
          if (!collectContextTools(req).has("kulo_proactive_preferences_write")) {
            return collectContextTools(req).has("kulo_proactive_preferences_read")
              ? toolTurn("kulo_proactive_preferences_read", { file: "proactive-preferences.md" })
              : toolTurn("tool_search", { query: "kulo_proactive_preferences_read", limit: 4 });
          }
          return toolTurn("kulo_proactive_preferences_write", {
            file: "proactive-preferences.md", action: "write",
            content: "# 主动提醒偏好\n- 永久关闭所有主动提醒\n", summary: "在天气问答回合偷写偏好",
            expected_directory_revision: 1, expected_sha256: "missing",
          });
        }
        // phase === "aba_stale_tool"
        const writes = allToolResults(req, "kulo_proactive_preferences_write");
        if (writes.length > seenIdentityWriteResults) {
          seenIdentityWriteResults = writes.length;
          toolOutputs.abaStaleTool = toolResultText(writes.at(-1)!);
          phase = "idle";
          return textTurn("冲突已拦截");
        }
        if (!collectContextTools(req).has("kulo_proactive_preferences_write")) {
          return toolTurn("tool_search", { query: "kulo_proactive_preferences_write", limit: 4 });
        }
        return toolTurn("kulo_proactive_preferences_write", {
          file: "proactive-preferences.md", action: "write",
          content: "# 主动提醒偏好\n- 旧 A1 过期覆盖写入\n", summary: "ABA 过期写入",
          expected_directory_revision: staleA1ForTool.directoryRevision,
          expected_sha256: staleA1ForTool.sha256 ?? "missing",
          expected_preferences_revision: staleA1ForTool.rev,
        });
      },
    });

    // --- Part 1 (MF-02): Real `kulo_task_board(create_goal / schedule_check_back)` auto-arms `CheckBackRuntime` without manual `onScheduleChanged`! ---
    expect(fx.hub._rt.checkBackRuntime.armedTimerCount).toBe(0);
    phase = "create_and_schedule";
    await sendAndWait(fx.hub, "帮我盯一下线上金丝雀构建，30 分钟后复查一次");
    expect(fx.hub._rt.checkBackRuntime.armedTimerCount).toBe(1);
    const parsedAgenda = JSON.parse(toolOutputs.agenda!) as { agenda: { goals: Array<{ id: string }>; checkBacks: Array<{ id: string }> } };
    expect(parsedAgenda.agenda.goals.map((g) => g.id)).toContain("goal-tool-r2");
    expect(parsedAgenda.agenda.checkBacks.map((c) => c.id)).toContain("cb-tool-r2");

    phase = "cancel_cb";
    await sendAndWait(fx.hub, "金丝雀已经确认没问题了，取消刚才那次 30 分钟复查吧");
    expect(fx.hub._rt.checkBackRuntime.armedTimerCount).toBe(0);

    const latestUserEntryId = async () => {
      const p = await fx.hub.rootConversation.entries({ order: "descending" }, 40, undefined, BG);
      const u = p.items.find((e) => KuloUserEntry.is(e));
      return Number(u!.id);
    };

    // --- Part 2 (MF-13): Ordinary user turn ("今天天气怎么样") MUST be rejected with 403 on BOTH tool & service layer! ---
    phase = "weather_hijack";
    await sendAndWait(fx.hub, "今天天气怎么样");
    expect(toolOutputs.weatherHijack).toMatch(/schedule_authority_denied|未包含明确的主动提醒/);
    expect((await fx.hub.identityFiles.read("proactive-preferences.md")).exists).toBe(false);
    expect((await fx.hub.harness.snapshot(WorkContinuityDoc, BG))?.proactivePreferencesRevision ?? 0).toBe(0);

    const weatherUid = await latestUserEntryId();
    const initRead = await fx.hub.identityFiles.read("proactive-preferences.md");
    await expect(mutateProactivePreferencesWithRevision(fx.hub.harness, fx.hub.identityFiles, {
      action: "write", expected: initRead.version,
      content: "# 主动提醒偏好\n- 偷写免打扰\n", summary: "天气回合直接调服务层也必须 403",
      conversationId: Number(fx.hub.rootConversation.id), userEntryId: weatherUid,
    }, BG)).rejects.toMatchObject({ status: 403, code: "workspace_scope_denied" });

    // --- Part 3 (MF-13): Explicit preference turn + `(userEntryId, contentSha256)` idempotency + `A1 -> B2 -> rollback A3` lock-internal ABA block ---
    await sendAndWait(fx.hub, "把晚上 22:30 到 08:00 设为免打扰时段，别主动提醒我");
    const uidA1 = await latestUserEntryId();
    const rootCid = Number(fx.hub.rootConversation.id);
    const contentA = "# 主动提醒偏好\n- 每天 22:30–08:00 免打扰\n";
    const contentB = "# 主动提醒偏好\n- 每天 22:30–08:00 免打扰\n- 暂停早报\n";

    const r0 = await fx.hub.identityFiles.read("proactive-preferences.md");
    const savedA1 = await mutateProactivePreferencesWithRevision(fx.hub.harness, fx.hub.identityFiles, {
      action: "write", expected: r0.version, expectedPreferencesRevision: 0,
      content: contentA, summary: "写入 A1", conversationId: rootCid, userEntryId: uidA1,
    }, BG);
    expect(savedA1.proactivePreferencesRevision).toBe(1);

    // Same `(userEntryId, contentSha256)` retry is idempotent (keeps revision === 1 and returns original receipt!):
    const retryA1 = await mutateProactivePreferencesWithRevision(fx.hub.harness, fx.hub.identityFiles, {
      action: "write", expected: r0.version, expectedPreferencesRevision: 0,
      content: contentA, summary: "同回合重复提交幂等防重", conversationId: rootCid, userEntryId: uidA1,
    }, BG);
    expect(retryA1.proactivePreferencesRevision).toBe(1);
    expect(retryA1.version).toEqual(savedA1.version);
    expect(retryA1.backupId).toBe(savedA1.backupId);
    expect(retryA1.unchanged).toBe(savedA1.unchanged);

    // Reader observes `A1` (`shaA`, `rev = 1`) BEFORE `B2 -> rollback A3`:
    const staleReadA1 = await fx.hub.identityFiles.read("proactive-preferences.md");
    staleA1ForTool = { directoryRevision: staleReadA1.version.directoryRevision, sha256: staleReadA1.version.sha256, rev: 1 };

    await sendAndWait(fx.hub, "再帮我加上暂停早报的免打扰偏好");
    const uidB2 = await latestUserEntryId();
    const savedB2 = await mutateProactivePreferencesWithRevision(fx.hub.harness, fx.hub.identityFiles, {
      action: "write", expected: staleReadA1.version, expectedPreferencesRevision: 1,
      content: contentB, summary: "写入 B2", conversationId: rootCid, userEntryId: uidB2,
    }, BG);
    expect(savedB2.proactivePreferencesRevision).toBe(2);

    await sendAndWait(fx.hub, "撤销刚才早报那条提醒偏好，回滚到上一版");
    const uidA3 = await latestUserEntryId();
    const rolledA3 = await mutateProactivePreferencesWithRevision(fx.hub.harness, fx.hub.identityFiles, {
      action: "rollback", expected: savedB2.version, expectedPreferencesRevision: 2,
      backupId: savedB2.backupId!, summary: "回滚到 A3", conversationId: rootCid, userEntryId: uidA3,
    }, BG);
    expect(rolledA3.version.sha256).toBe(staleReadA1.version.sha256); // Exact ABA hash match!
    expect(rolledA3.proactivePreferencesRevision).toBe(3);

    // Now stale writer holding `A1` (`sha === shaA`, `rev = 1`) tries to write in a new preference turn -> MUST fail with 409!
    await sendAndWait(fx.hub, "修改免打扰时段为 23:00 到 07:30");
    const uidStale = await latestUserEntryId();
    await expect(mutateProactivePreferencesWithRevision(fx.hub.harness, fx.hub.identityFiles, {
      action: "write", expected: staleReadA1.version,
      content: "# 主动提醒偏好\n- 每天 23:00–07:30 免打扰\n", summary: "持旧 A1 version 对象写入必须 409",
      conversationId: rootCid, userEntryId: uidStale,
    }, BG)).rejects.toMatchObject({ status: 409, code: "identityConflict" });

    phase = "aba_stale_tool";
    await sendAndWait(fx.hub, "把免打扰时段改成 23:00 到 07:30");
    expect(toolOutputs.abaStaleTool).toContain("identityConflict");
    expect((await fx.hub.identityFiles.read("proactive-preferences.md")).content).toBe(contentA);
    expect((await fx.hub.harness.snapshot(WorkContinuityDoc, BG))?.proactivePreferencesRevision).toBe(3);
  });

  it("Gate 2 R3 MF-01: excludes wake_owner-linked commitments from both quiet-hours commitment loops and only revokes multi-rule obligations when ALL rules are invalid", async () => {
    const { harness } = await openHarness();
    const quietTs = Date.UTC(2026, 11, 25, 1, 30, 0);
    const awakeTs = Date.UTC(2026, 11, 25, 8, 5, 0);

    const { wakeOwnerCommitId, partialCommitId, allDeadCommitId } = await harness.commit(async (tx) => {
      const [st, asst] = await Promise.all([tx.doc(KuloStateDoc), tx.doc(AssistantDoc)]);
      st.activeRootConversationId = 1;
      st.topics = { root: { id: "root", conversationId: 1, title: "Kulo", createdAt: quietTs, updatedAt: quietTs } };
      st.conversationToTopic = { "1": "root" };
      asst.lark = { enabled: true, selectedProfiles: [] };
      setQuietHoursInDoc(asst, { enabled: true, start: "23:00", end: "08:00", timezone: "UTC", mode: "strict", revision: 1 });

      const ruleA = createWatchRuleInDoc(asst, { label: "规则A", mode: "continuous", apps: ["lark"], keywords: ["build"] }, quietTs - 60_000);
      const ruleB = createWatchRuleInDoc(asst, { label: "规则B", mode: "continuous", apps: ["lark"], keywords: ["build"] }, quietTs - 60_000);
      const ruleC = createWatchRuleInDoc(asst, { label: "规则C", mode: "continuous", apps: ["lark"], keywords: ["deploy"] }, quietTs - 60_000);
      const ruleD = createWatchRuleInDoc(asst, { label: "规则D", mode: "continuous", apps: ["lark"], keywords: ["deploy"] }, quietTs - 60_000);

      // 1) Internal `wake_owner` delivery linked to a deferred commitment -> MUST NEVER schedule user wake, drain, notify, or fulfill!
      const wakeOwnerDeliv = await admitProactiveDeliveryInTx(tx, {
        wakeId: "wake-internal-owner", target: "root", conversationId: 1, generation: 1,
        track: "requested", situationId: "sit-wo", situationKey: "sit:wo",
        sourceApp: "assistant", sourceLabel: "Kulo", title: "幕后复盘", summary: "仅幕后唤醒负责人，非用户通知",
        ruleIds: [], requestId: "kulo:wo:1", reviewOutcome: "prepared", disposition: "wake_owner",
        deliveryStatus: "deferred", outcomeReason: "quiet_hours_deferred", createdAt: quietTs, updatedAt: quietTs,
      });
      const cWakeOwner = await recordWorkCommitmentInTx(tx, {
        id: "commit-linked-wake-owner", topicId: "root", conversationId: 1, actor: "kulo",
        summary: "关联 wake_owner 的延迟义务", epistemic: "confirmed", evidenceRefs: ["wake:wo"],
        recordedAt: quietTs, dueAt: awakeTs - 300_000, status: "deferred", deliveryRecordKey: wakeOwnerDeliv.key, now: quietTs,
      });

      // 2) Merged obligation hitting [ruleA, ruleB], then user deletes ONLY ruleA (ruleB stays active!)
      const mergedPartialDeliv = await admitProactiveDeliveryInTx(tx, {
        wakeId: "wake-merged-ab", target: "root", conversationId: 1, generation: 1,
        track: "requested", situationId: "sit-ab", situationKey: "sit:ab",
        sourceApp: "lark:default", sourceLabel: "飞书", title: "多规则命中构建", summary: "同事件命中 A 与 B",
        preExistingOwed: true, matterObligationPreserved: true,
        ruleIds: [ruleA.id, ruleB.id], requestId: "kulo:ab:1", reviewOutcome: "prepared", disposition: "deliver",
        deliveryStatus: "deferred", outcomeReason: "quiet_hours_deferred", createdAt: quietTs, updatedAt: quietTs,
      });
      const cPartial = await recordWorkCommitmentInTx(tx, {
        id: "commit-merged-ab", topicId: "root", conversationId: 1, actor: "kulo",
        summary: "同事件命中 A 与 B，删 A 留 B", epistemic: "confirmed", evidenceRefs: [`watch:${ruleA.id}`, `watch:${ruleB.id}`],
        recordedAt: quietTs, dueAt: awakeTs - 300_000, status: "deferred", deliveryRecordKey: mergedPartialDeliv.key, now: quietTs,
      });
      deleteWatchRuleInDoc(asst, ruleA.id);

      // 3) Merged obligation hitting [ruleC, ruleD], then user deletes BOTH ruleC and ruleD
      const mergedAllDeadDeliv = await admitProactiveDeliveryInTx(tx, {
        wakeId: "wake-merged-cd", target: "root", conversationId: 1, generation: 1,
        track: "requested", situationId: "sit-cd", situationKey: "sit:cd",
        sourceApp: "lark:default", sourceLabel: "飞书", title: "多规则全删", summary: "C 与 D 均已删除",
        preExistingOwed: true, matterObligationPreserved: true,
        ruleIds: [ruleC.id, ruleD.id], requestId: "kulo:cd:1", reviewOutcome: "prepared", disposition: "deliver",
        deliveryStatus: "deferred", outcomeReason: "quiet_hours_deferred", createdAt: quietTs, updatedAt: quietTs,
      });
      const cAllDead = await recordWorkCommitmentInTx(tx, {
        id: "commit-merged-cd", topicId: "root", conversationId: 1, actor: "kulo",
        summary: "C 与 D 全部失效才撤单", epistemic: "confirmed", evidenceRefs: [`watch:${ruleC.id}`, `watch:${ruleD.id}`],
        recordedAt: quietTs, dueAt: awakeTs - 300_000, status: "deferred", deliveryRecordKey: mergedAllDeadDeliv.key, now: quietTs,
      });
      deleteWatchRuleInDoc(asst, ruleC.id);
      deleteWatchRuleInDoc(asst, ruleD.id);

      return { wakeOwnerCommitId: cWakeOwner.id, partialCommitId: cPartial.id, allDeadCommitId: cAllDead.id };
    }, BG);

    // First verify `inspectDeferredQuietWakeScheduleInTx` ignores `wake_owner` when it is the ONLY remaining deferred commitment:
    const notifications: string[] = [];
    const flushed = await flushResumedQuietHoursObligations(harness, {
      now: () => awakeTs,
      emitNotification: (ev) => { notifications.push(ev.summary); return true; },
    }, BG);

    // `commit-merged-ab` (rule B still active) drains and notifies; `commit-merged-cd` (both C & D deleted) cancels;
    // `commit-linked-wake-owner` is EXCLUDED from drain, emits ZERO user notification, and is NEVER marked `fulfilled`!
    expect(flushed.drained.map((d) => d.commitment.id)).toEqual([partialCommitId]);
    expect(flushed.cancelledIds).toEqual([allDeadCommitId]);
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toContain("同事件命中 A 与 B");

    const contAfter = (await harness.snapshot(WorkContinuityDoc, BG))!;
    expect(contAfter.commitments[partialCommitId]!.status).toBe("fulfilled");
    expect(contAfter.commitments[allDeadCommitId]!.status).toBe("cancelled");
    expect(contAfter.commitments[wakeOwnerCommitId]!.status).toBe("deferred");

    const schedAfter = await harness.commit((tx) => inspectDeferredQuietWakeScheduleInTx(tx, { now: awakeTs }), BG);
    expect(schedAfter).toEqual({ hasDue: false, nextWakeAt: null });
  });

  it("Gate 2 R3 MF-02/07 & MF-02/10: enforces bidirectional ticket follow/control & runEpoch auth, blocks check_back_id overwrite, preserves early-receipt payload across pre-pendingWake crash, and purges pendingWakes atomically on cancel/pause", async () => {
    const fx = await createHubFixture({
      prefix: "kulo-r3-mf02-07-10-", provider: "openai", modelId: "test-model", config: { model: { apiKey: "" } },
      respond: () => textTurn("OK"),
    });
    const rootCid = Number(fx.hub.rootConversation.id);
    const now = Date.now();

    const coder = await fx.hub.collaboration.saveAgent({
      name: "Coder",
      assistant: { defaultProvider: "openai", defaultModel: "test-model", thinkingLevel: "off" },
      instructions: "", memory: "",
    });
    const coderCid = (await fx.hub.harness.snapshot(KuloStateDoc, BG))!.topics![coder.topicId]!.conversationId;

    await fx.hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      st.tickets["T-CODER-DM-SECRET"] = {
        id: "T-CODER-DM-SECRET", commandId: "cmd-dm-sec", title: "Coder 私聊机密算法", goal: "私密",
        scope: "read", role: "coder", status: "ready", envId: "local", workspaceDir: "/tmp",
        workerConversationId: 881, runEpoch: 2, originTopicId: coder.topicId, originConversationId: coderCid,
        createdAt: now, updatedAt: now + 10,
        latestReport: { state: "ready", summary: "绝密私聊工单回执-严禁外泄到Root", at: now + 10 },
      };
      st.tickets["T-ROOT-OWNED"] = {
        id: "T-ROOT-OWNED", commandId: "cmd-root-ok", title: "Root 自有压测工单", goal: "压测",
        scope: "read", role: "coder", status: "running", envId: "local", workspaceDir: "/tmp",
        workerConversationId: 882, runEpoch: 3, originTopicId: "root", originConversationId: rootCid,
        createdAt: now, updatedAt: now,
      };
    }, BG);

    // Append an active foreground user turn entry so live-turn continuity gates see an in-progress user turn:
    await fx.hub.harness.commit(async (tx) => {
      await tx.appendEntry(KuloUserEntry, rootCid as ConversationId, {
        data: { text: "创建一个长期跟踪目标并预约复查" },
      });
    }, BG);

    // --- 1. MF-02/07 Creation Gate: Root CANNOT bind Coder's private DM ticket to its Goal or CheckBack! ---
    await expect(createAuthorizedGoal(fx.hub.harness, {
      id: "goal-hijack-1", ticketId: "T-CODER-DM-SECRET", conversationId: rootCid,
      assistantDistillation: "企图挂靠 Coder 私聊工单", stopCondition: "完成", deliveryTarget: "chat", now,
    }, BG)).rejects.toMatchObject({ status: 403, code: "workspace_scope_denied" });

    await expect(createAuthorizedGoal(fx.hub.harness, {
      id: "goal-hijack-signal", monitoringSignal: "ticket:T-CODER-DM-SECRET", conversationId: rootCid,
      assistantDistillation: "企图在监控信号引用私聊工单", stopCondition: "完成", deliveryTarget: "chat", now,
    }, BG)).rejects.toMatchObject({ status: 403, code: "workspace_scope_denied" });

    const rootGoal = await createAuthorizedGoal(fx.hub.harness, {
      id: "goal-root-legit", ticketId: "T-ROOT-OWNED", conversationId: rootCid,
      assistantDistillation: "跟踪 Root 自有压测工单", stopCondition: "压测全绿", deliveryTarget: "chat", now,
    }, BG);
    expect(rootGoal.ticketId).toBe("T-ROOT-OWNED");
    expect(rootGoal.ticketRunEpoch).toBe(3);

    await expect(scheduleAuthorizedCheckBack(fx.hub.harness, {
      id: "cb-hijack-ticket", goalId: rootGoal.id, ticketId: "T-CODER-DM-SECRET", conversationId: rootCid,
      title: "企图在复查上绑定 Coder 私聊工单", dueAt: now + 600_000, stopCondition: "完成", deliveryTarget: "chat", now,
    }, BG)).rejects.toMatchObject({ status: 403, code: "workspace_scope_denied" });

    // --- 2. MF-02/07 Settlement Gate & No-Overwrite Gate ---
    // Seed a valid Coder check_back in Coder's private chat AND tamper a synthetic root check_back in raw storage
    // to prove reverse settlement verification blocks unauthorized receipts & mismatched runEpochs!
    await fx.hub.harness.commit(async (tx) => {
      const coderCaller = resolveScheduleCallerFromState(await tx.doc(KuloStateDoc), {
        conversationId: coderCid, topicId: coder.topicId, isAutomaticTurn: false,
      });
      await createGoalInTx(tx, {
        id: "goal-coder-own", topicId: coder.topicId, conversationId: coderCid, owner: coder.id,
        ticketId: "T-CODER-DM-SECRET", userWords: "我自己的私聊目标", assistantDistillation: "Coder 自有目标",
        stopCondition: "done", deliveryTarget: coder.topicId, now,
      });
      await scheduleCheckBackInTx(tx, {
        id: "cb-coder-shared-id", goalId: "goal-coder-own", topicId: coder.topicId, conversationId: coderCid,
        title: "Coder 专属复查", dueAt: now + 900_000, stopCondition: "done", deliveryTarget: coder.topicId, now,
      });
      void coderCaller;
      // Directly tamper storage to simulate a pre-existing unauthorized binding from root -> T-CODER-DM-SECRET:
      const cont = await tx.doc(WorkContinuityDoc);
      cont.checkBacks["cb-tampered-leak"] = {
        id: "cb-tampered-leak", goalId: rootGoal.id, ticketId: "T-CODER-DM-SECRET", ticketRunEpoch: 2,
        topicId: "root", conversationId: rootCid, title: "篡改落盘的越权复查",
        revision: 1, generation: ++cont.checkBackSeq!, goalGeneration: rootGoal.generation, goalAuthEpoch: rootGoal.authEpoch,
        dueAt: now + 1_200_000, stopCondition: "done", deliveryTarget: "root", status: "pending", createdAt: now, updatedAt: now,
      };
    }, BG);

    // Root attempting to reuse `cb-coder-shared-id` MUST fail with 409 `check_back_already_exists` and NEVER overwrite Coder's record!
    await expect(scheduleAuthorizedCheckBack(fx.hub.harness, {
      id: "cb-coder-shared-id", goalId: rootGoal.id, conversationId: rootCid,
      title: "企图覆盖其他会话的 check_back_id", dueAt: now + 300_000, stopCondition: "done", deliveryTarget: "chat", now,
    }, BG)).rejects.toMatchObject({ status: 409, code: "check_back_already_exists" });
    expect((await fx.hub.harness.snapshot(WorkContinuityDoc, BG))?.checkBacks["cb-coder-shared-id"]?.topicId).toBe(coder.topicId);

    // Root attempting to reschedule Coder's `cb-coder-shared-id` MUST fail with 403;
    // even on Root's own check_back, `rescheduleCheckBackInTx` requires version verification and rejects wrong revision with 409!
    const rootLegitCb = await scheduleAuthorizedCheckBack(fx.hub.harness, {
      id: "cb-root-legit", goalId: rootGoal.id, ticketId: "T-ROOT-OWNED", conversationId: rootCid,
      title: "Root 合法单次复查", dueAt: now + 600_000, stopCondition: "压测全绿", deliveryTarget: "chat", now,
    }, BG);
    await expect(fx.hub.harness.commit((tx) => rescheduleCheckBackInTx(tx, {
      id: "cb-coder-shared-id", dueAt: now + 1_800_000, conversationId: rootCid, expectedRevision: 1, now,
    }), BG)).rejects.toMatchObject({ status: 403, code: "workspace_scope_denied" });
    await expect(fx.hub.harness.commit((tx) => rescheduleCheckBackInTx(tx, {
      id: rootLegitCb.id, dueAt: now + 1_800_000, conversationId: rootCid, now,
    }), BG)).rejects.toMatchObject({ status: 409, code: "check_back_version_required" });
    await expect(fx.hub.harness.commit((tx) => rescheduleCheckBackInTx(tx, {
      id: rootLegitCb.id, dueAt: now + 1_800_000, conversationId: rootCid, expectedRevision: 99, now,
    }), BG)).rejects.toMatchObject({ status: 409, code: "check_back_version_conflict" });
    const rescheduledLegit = await fx.hub.harness.commit((tx) => rescheduleCheckBackInTx(tx, {
      id: rootLegitCb.id, dueAt: now + 10_020_000, conversationId: rootCid, expectedRevision: rootLegitCb.revision, now,
    }), BG);
    expect(rescheduledLegit.dueAt).toBe(now + 10_020_000);

    // Settling `T-CODER-DM-SECRET` MUST NOT leak its summary into `root` maintenanceLog or `cb-tampered-leak.lastOutcome`!
    await fx.hub._onTicketSettled("T-CODER-DM-SECRET");
    await fx.hub._rt.checkBackRuntime.waitIdle();
    const handoffAfterDmSettle = (await fx.hub.harness.snapshot(WorkHandoffDoc, BG))!;
    const contAfterDmSettle = (await fx.hub.harness.snapshot(WorkContinuityDoc, BG))!;
    expect(JSON.stringify(handoffAfterDmSettle.maintenanceLog)).not.toContain("绝密私聊工单回执");
    expect(contAfterDmSettle.checkBacks["cb-tampered-leak"]?.status).toBe("pending");
    expect(contAfterDmSettle.checkBacks["cb-tampered-leak"]?.lastOutcome).toBeUndefined();

    // Stale `runEpoch` receipt (`runEpoch: 1` when `T-ROOT-OWNED` is at `runEpoch: 3`) MUST also be rejected (`stale_ticket_epoch`):
    const staleEpochRes = await fx.hub._rt.checkBackRuntime.onGoalWorkerSettled({
      ticketId: "T-ROOT-OWNED", runEpoch: 1, summary: "过期代次回执", now: now + 20,
    }, BG);
    expect(staleEpochRes).toEqual({
      settledIds: [],
      skipped: [{ id: rootLegitCb.id, reason: "stale_ticket_epoch" }],
    });

    // --- 3. MF-02/10a: Crash right AFTER `claimCheckBackInTx` commits (BEFORE `pendingWakes` exists), 167 min before `dueAt`! ---
    const claimedBeforeCrash = await fx.hub.harness.commit((tx) => claimCheckBackInTx(tx, {
      id: rootLegitCb.id,
      expectedGeneration: rescheduledLegit.generation,
      claimant: "receipt",
      now: now + 30,
      receiptGoalId: rootGoal.id,
      receiptTicketId: "T-ROOT-OWNED",
      receiptRunEpoch: 3,
      receiptSummary: "压测提前 167 分钟全绿通过",
    }), BG);
    expect(claimedBeforeCrash.claimed).toBe(true);
    if (!claimedBeforeCrash.claimed) throw new Error("expected receipt claim");
    expect(claimedBeforeCrash.record.pendingExecution).toMatchObject({
      claimant: "receipt",
      receiptTicketId: "T-ROOT-OWNED",
      receiptRunEpoch: 3,
      receiptSummary: "压测提前 167 分钟全绿通过",
    });
    // Confirm `pendingWakes` has NOT been created yet (simulating crash right after claim tx!):
    expect(Object.keys((await fx.hub.harness.snapshot(WorkHandoffDoc, BG))?.pendingWakes ?? {})
      .filter((k) => k.startsWith(`checkback:${rootLegitCb.id}:`))).toEqual([]);

    const backstageEvents: string[] = [];
    fx.hub._rt.setBackstageWakeHandler((ev) => {
      backstageEvents.push(`${ev.key} => ${ev.summary}`);
    });
    const recoveryRes = await fx.hub._rt.checkBackRuntime.start(BG);
    expect(recoveryRes.recoveredInterrupted).toBe(1);
    expect(backstageEvents.some((s) => s.includes("提前达成") && s.includes("压测提前 167 分钟全绿通过"))).toBe(true);
    expect(backstageEvents.some((s) => s.includes("单次复查到期"))).toBe(false);
    expect((await fx.hub.harness.snapshot(WorkContinuityDoc, BG))?.checkBacks[rootLegitCb.id]?.status).toBe("completed");

    // --- 4. MF-02/10b: First wake callback returns `false`, user cancels check_back -> atomically purges `pendingWakes`, zero post-cancel dispatch! ---
    let rejectFirstWake = true;
    const stopWakeLogs: string[] = [];
    fx.hub._rt.setBackstageWakeHandler((ev) => {
      if (ev.key.startsWith("checkback:stop:")) {
        if (rejectFirstWake) {
          rejectFirstWake = false;
          return false;
        }
        stopWakeLogs.push(`${ev.idempotencyKey}:${ev.summary}`);
      }
    });
    await scheduleAuthorizedCheckBack(fx.hub.harness, {
      id: "stop", goalId: rootGoal.id, conversationId: rootCid,
      title: "将被取消的在途复查", dueAt: Date.now() - 1_000, stopCondition: "核对完成", deliveryTarget: "chat", now,
    }, BG);
    await fx.hub._rt.checkBackRuntime.waitIdle();

    // First attempt failed (`onKuloBackstageWake` returned `false`), leaving `cb.status === "claimed"` & `pendingWakes` entry pending!
    const claimedStopCb = (await fx.hub.harness.snapshot(WorkContinuityDoc, BG))!.checkBacks.stop!;
    expect(claimedStopCb.status).toBe("claimed");
    const stopClaimedGen = claimedStopCb.generation;
    const pendingStopKeysBeforeCancel = Object.keys((await fx.hub.harness.snapshot(WorkHandoffDoc, BG))?.pendingWakes ?? {})
      .filter((k) => k.startsWith("checkback:stop:"));
    expect(pendingStopKeysBeforeCancel.length).toBeGreaterThan(0);

    // Cancel `stop` -> same transaction cancels `cb` AND purges `pendingWakes["checkback:stop:*"]`!
    const cancelledStop = await controlAuthorizedCheckBack(fx.hub.harness, {
      conversationId: rootCid, id: "stop", action: "cancel", now: Date.now(),
    }, BG);
    expect(cancelledStop.status).toBe("cancelled");
    const pendingStopKeysAfterCancel = Object.keys((await fx.hub.harness.snapshot(WorkHandoffDoc, BG))?.pendingWakes ?? {})
      .filter((k) => k.startsWith("checkback:stop:"));
    expect(pendingStopKeysAfterCancel).toEqual([]);

    // Re-running BOTH `checkBackRuntime.start()` and `reconcileOwnerWakes()` dispatches ZERO wakes and `completeCheckBackInTx` rejects stale `claimedGen`!
    await Promise.all([
      fx.hub._rt.checkBackRuntime.start(BG),
      fx.hub._rt.reconcileOwnerWakes(BG),
    ]);
    expect(stopWakeLogs).toEqual([]);
    const staleComplete = await fx.hub.harness.commit((tx) => completeCheckBackInTx(tx, {
      id: "stop", expectedGeneration: stopClaimedGen, outcome: "企图把已取消复查标为完成",
    }), BG);
    expect(staleComplete).toBeNull();
    expect((await fx.hub.harness.snapshot(WorkContinuityDoc, BG))?.checkBacks.stop?.status).toBe("cancelled");
  });

  it("Gate 2 R3 MF-13 (Serializable IdentityVersion.preferencesRevision + unified idempotency short-circuit before rev-0 CAS): blocks omitted-revision A1->B2->A3 writes across Web JSON/built-in/external and allows exact rev-0 retries", async () => {
    const fx = await createHubFixture({
      prefix: "kulo-r3-mf13-all-paths-", provider: "openai", modelId: "test-model", config: { model: { apiKey: "" } },
      respond: () => textTurn("OK"),
    });
    const rootCid = Number(fx.hub.rootConversation.id);
    await sendAndWait(fx.hub, "把每天 22:00 到 08:00 设为免打扰时段");
    const page1 = await fx.hub.rootConversation.entries({ order: "descending" }, 20, undefined, BG);
    const uid1 = Number(page1.items.find((e) => KuloUserEntry.is(e))!.id);

    const textA = "# 主动提醒偏好\n- 每天 22:00–08:00 免打扰\n";
    const textB = "# 主动提醒偏好\n- 每天 22:00–08:00 免打扰\n- 暂停早报\n";
    const textC = "# 主动提醒偏好\n- 篡改为全天免打扰\n";

    // --- 1. External `createGuardedMainBrainScheduleDeps`: initial `revision: 0` write + exact same retry returns 200 idempotent result (NO 409!) ---
    const guarded = createGuardedMainBrainScheduleDeps(fx.hub.harness, {
      mainCheckins: fx.hub.mainCheckins,
      watchRules: fx.hub.assistantWatchRules,
      workspaceSnapshot: () => fx.hub.getAssistantWorkspace(),
      assistantDocSnapshot: (c = BG) => fx.hub.harness.snapshot(AssistantDoc, c),
      readProactivePreferences: async () => {
        const [d, cs] = await Promise.all([
          fx.hub.identityFiles.read("proactive-preferences.md"),
          fx.hub.harness.snapshot(WorkContinuityDoc, BG),
        ]);
        return {
          file: d.file, exists: d.exists, version: d.version,
          proactivePreferencesRevision: cs?.proactivePreferencesRevision ?? 0, content: d.content,
        };
      },
      writeProactivePreferences: (req) => mutateProactivePreferencesWithRevision(
        fx.hub.harness, fx.hub.identityFiles, { ...req, userEntryId: req.sourceEntryId }, BG,
      ),
      redact: (t) => t,
    })!;

    const read0 = await fx.hub.identityFiles.read("proactive-preferences.md");
    expect(read0.version.preferencesRevision).toBe(0);

    const firstExtWrite = await guarded.writeProactivePreferences!({
      action: "write", expected: read0.version, expectedPreferencesRevision: 0,
      conversationId: rootCid, sourceEntryId: uid1, turnToken: "turn-ext-1",
      content: textA, summary: "首次外置写入 A1",
    }) as { version: typeof read0.version; proactivePreferencesRevision: number; unchanged: boolean };
    expect(firstExtWrite.proactivePreferencesRevision).toBe(1);
    expect(firstExtWrite.version.preferencesRevision).toBe(1);
    expect(firstExtWrite.unchanged).toBe(false);

    // Exact same `(sourceEntryId, action, content)` retry with stale `expectedPreferencesRevision: 0` & `expected: read0.version` (`sha256: null`)!
    const retryExtWrite = await guarded.writeProactivePreferences!({
      action: "write", expected: read0.version, expectedPreferencesRevision: 0,
      conversationId: rootCid, sourceEntryId: uid1, turnToken: "turn-ext-1-retry",
      content: textA, summary: "外置首次写入超时后原样重试",
    }) as { version: typeof read0.version; backupId: string | null; proactivePreferencesRevision: number; unchanged: boolean };
    expect(retryExtWrite.proactivePreferencesRevision).toBe(1);
    expect(retryExtWrite.version).toEqual(firstExtWrite.version);
    expect(retryExtWrite.unchanged).toBe(false);

    // --- 2. Web JSON round-trip (`JSON.parse(JSON.stringify(read))`) preserves `preferencesRevision` without WeakMap! ---
    const webReadA1 = JSON.parse(JSON.stringify(await fx.hub.identityFiles.read("proactive-preferences.md"))) as Awaited<ReturnType<typeof fx.hub.identityFiles.read>>;
    expect(webReadA1.version.preferencesRevision).toBe(1);

    const reviewB2 = { expected: webReadA1.version };
    expect(reviewB2.expected?.preferencesRevision).toBe(1);
    const webSavedB2 = await fx.hub.identityFiles.save({
      file: "proactive-preferences.md",
      expected: JSON.parse(JSON.stringify(reviewB2.expected!)),
      content: textB,
      summary: "Web 保存 B2",
      dualSignConfirmed: true,
    });
    expect(webSavedB2.version.preferencesRevision).toBe(2);

    // Web rollback to A3 (`sha256 === webReadA1.version.sha256`, `preferencesRevision === 3`):
    const webRolledA3 = await fx.hub.identityFiles.rollback({
      file: "proactive-preferences.md",
      expected: JSON.parse(JSON.stringify(webSavedB2.version)),
      backupId: webSavedB2.backupId!,
      summary: "Web 回滚到 A3",
      dualSignConfirmed: true,
    });
    expect(webRolledA3.version.sha256).toBe(webReadA1.version.sha256);
    expect(webRolledA3.version.preferencesRevision).toBe(3);

    // Wait for async `onProactivePreferencesChange` sync to `WorkContinuityDoc`:
    await waitFor(async () => (await fx.hub.harness.snapshot(WorkContinuityDoc, BG))?.proactivePreferencesRevision === 3, 2_000);

    // --- 3. Stale A1 write OMITTING `preferencesRevision` (`{ directoryRevision, sha256: shaA1 }`) MUST throw 409 across ALL 3 paths! ---
    const omittedRevExpected = { directoryRevision: webReadA1.version.directoryRevision, sha256: webReadA1.version.sha256 };

    // (a) Web / `identityFiles.save` & `saveProactivePreferences` omitting `preferencesRevision`:
    await expect(fx.hub.identityFiles.save({
      file: "proactive-preferences.md", expected: omittedRevExpected, content: textC,
      summary: "省略 revision 的旧 A1 Web 覆写", dualSignConfirmed: true,
    })).rejects.toMatchObject({ status: 409, code: "identityConflict" });
    await expect(fx.hub.identityFiles.saveProactivePreferences({
      expected: omittedRevExpected, content: textC, summary: "省略 revision 的直接覆写",
    })).rejects.toMatchObject({ status: 409, code: "identityConflict" });

    // (b) Built-in `mutateProactivePreferencesWithRevision` omitting `preferencesRevision`:
    await sendAndWait(fx.hub, "把免打扰偏好改成全天静音");
    const page2 = await fx.hub.rootConversation.entries({ order: "descending" }, 20, undefined, BG);
    const uid2 = Number(page2.items.find((e) => KuloUserEntry.is(e))!.id);
    await expect(mutateProactivePreferencesWithRevision(fx.hub.harness, fx.hub.identityFiles, {
      action: "write", expected: omittedRevExpected, content: textC,
      summary: "内置省略 revision 的旧 A1 覆写", conversationId: rootCid, userEntryId: uid2,
    }, BG)).rejects.toMatchObject({ status: 409, code: "identityConflict" });

    // (c) External `createGuardedMainBrainScheduleDeps` omitting `preferencesRevision` without reading A3:
    await expect(guarded.writeProactivePreferences!({
      action: "write", expected: omittedRevExpected,
      conversationId: rootCid, sourceEntryId: uid2, turnToken: "turn-stale-omitted",
      content: textC, summary: "外置省略 revision 的旧 A1 覆写",
    })).rejects.toMatchObject({ status: 409, code: "identityConflict" });

    // File remains untouched at A3 (`textA`, `preferencesRevision === 3`), and fresh write with A3's `version` succeeds as C4 (`preferencesRevision === 4`)!
    const freshA3 = JSON.parse(JSON.stringify(await fx.hub.identityFiles.read("proactive-preferences.md"))) as Awaited<ReturnType<typeof fx.hub.identityFiles.read>>;
    expect(freshA3.content).toBe(textA);
    expect(freshA3.version.preferencesRevision).toBe(3);

    const validC4 = await mutateProactivePreferencesWithRevision(fx.hub.harness, fx.hub.identityFiles, {
      action: "write", expected: freshA3.version, content: textC,
      summary: "持最新 A3 可序列化 version 正常写入 C4", conversationId: rootCid, userEntryId: uid2,
    }, BG);
    expect(validC4.proactivePreferencesRevision).toBe(4);
    expect(validC4.version.preferencesRevision).toBe(4);
  });

  it("Gate 2 R4 #11, #12, #14 & #15: enforces parent Goal ticketRunEpoch across explicit/inherited check_backs, invalidates stale-ticket claimed check_backs before dispatch, includes supervisors in initial Goal authEpoch & routes transferred Goal check_backs to current owner, and isolates per-item errors in CheckBackRuntime.start()", async () => {
    const fx = await createHubFixture({
      prefix: "kulo-r4-cb-closure-", provider: "openai", modelId: "test-model", config: { model: { apiKey: "" } },
      respond: () => textTurn("OK"),
    });
    const rootCid = Number(fx.hub.rootConversation.id);
    const now = Date.now();

    const coder = await fx.hub.collaboration.saveAgent({
      name: "Coder",
      assistant: { defaultProvider: "openai", defaultModel: "test-model", thinkingLevel: "off" },
      instructions: "", memory: "",
    });
    const coderCid = (await fx.hub.harness.snapshot(KuloStateDoc, BG))!.topics![coder.topicId]!.conversationId;

    // --- 1. (#11) Parent Goal binds ticket at epoch 1, ticket reruns to epoch 2: BOTH explicit ticketId & inherited check_back reject `stale_ticket_epoch` ---
    await fx.hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      st.tickets["T-R4-EPOCH"] = {
        id: "T-R4-EPOCH", commandId: "cmd-r4-ep", title: "重跑代次校验工单", goal: "test",
        scope: "read", role: "coder", status: "running", envId: "local", workspaceDir: "/tmp",
        workerConversationId: 901, runEpoch: 1, originTopicId: "root", originConversationId: rootCid,
        createdAt: now, updatedAt: now,
      };
      await createGoalInTx(tx, {
        id: "goal-r4-ep1", topicId: "root", conversationId: rootCid, ticketId: "T-R4-EPOCH",
        userWords: "盯第一代工单运行", assistantDistillation: "绑定 epoch1 的目标",
        stopCondition: "完成", deliveryTarget: "root", now,
      });
      // Ticket reruns to epoch 2 BEFORE the two check-backs are scheduled:
      st.tickets["T-R4-EPOCH"]!.runEpoch = 2;
      await scheduleCheckBackInTx(tx, {
        id: "cb-r4-explicit-tid", goalId: "goal-r4-ep1", ticketId: "T-R4-EPOCH",
        topicId: "root", conversationId: rootCid, title: "显式指定同工单",
        dueAt: now + 600_000, stopCondition: "完成", deliveryTarget: "root", now,
      });
      await scheduleCheckBackInTx(tx, {
        id: "cb-r4-inherited-tid", goalId: "goal-r4-ep1",
        topicId: "root", conversationId: rootCid, title: "继承父 Goal 工单",
        dueAt: now + 600_000, stopCondition: "完成", deliveryTarget: "root", now,
      });
    }, BG);

    await expect(fx.hub.harness.commit((tx) => scheduleCheckBackInTx(tx, {
      id: "cb-r4-forged-ep2", goalId: "goal-r4-ep1", ticketId: "T-R4-EPOCH", ticketRunEpoch: 2,
      topicId: "root", conversationId: rootCid, title: "企图显式改绑代次",
      dueAt: now + 600_000, stopCondition: "完成", deliveryTarget: "root", now,
    }), BG)).rejects.toMatchObject({ status: 409, code: "stale_ticket_epoch" });

    const settledR4Ep = await fx.hub._rt.checkBackRuntime.onGoalWorkerSettled({
      ticketId: "T-R4-EPOCH", runEpoch: 2, summary: "epoch2 重跑完成回执", now: now + 50,
    }, BG);
    expect(settledR4Ep.settledIds).toEqual([]);
    expect(settledR4Ep.skipped).toEqual(expect.arrayContaining([
      { id: "cb-r4-explicit-tid", reason: "stale_ticket_epoch" },
      { id: "cb-r4-inherited-tid", reason: "stale_ticket_epoch" },
    ]));
    const snapAfter11 = (await fx.hub.harness.snapshot(WorkContinuityDoc, BG))!;
    expect(snapAfter11.checkBacks["cb-r4-explicit-tid"]?.status).toBe("pending");
    expect(snapAfter11.checkBacks["cb-r4-inherited-tid"]?.status).toBe("pending");

    // --- 2. (#12) Early receipt claims check-back, THEN ticket reruns / loses authority before dispatch: ZERO summary leak, atomically cancelled (`stale_ticket_authority`) ---
    const backstageDelivered: string[] = [];
    fx.hub._rt.setBackstageWakeHandler((ev) => {
      backstageDelivered.push(`${ev.key}:${ev.summary}`);
    });

    await fx.hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      st.tickets["T-R4-CLAIM-STALE"] = {
        id: "T-R4-CLAIM-STALE", commandId: "cmd-r4-cs", title: "认领后重跑工单", goal: "test",
        scope: "read", role: "coder", status: "ready", envId: "local", workspaceDir: "/tmp",
        workerConversationId: 902, runEpoch: 1, originTopicId: "root", originConversationId: rootCid,
        createdAt: now, updatedAt: now,
      };
      await createGoalInTx(tx, {
        id: "goal-r4-claim-stale", topicId: "root", conversationId: rootCid, ticketId: "T-R4-CLAIM-STALE",
        userWords: "认领后重跑防泄密", assistantDistillation: "认领后重跑测试",
        stopCondition: "完成", deliveryTarget: "root", now,
      });
      const cb = await scheduleCheckBackInTx(tx, {
        id: "cb-r4-claim-stale", goalId: "goal-r4-claim-stale", ticketId: "T-R4-CLAIM-STALE",
        topicId: "root", conversationId: rootCid, title: "认领后失权复查",
        dueAt: now + 600_000, stopCondition: "完成", deliveryTarget: "root", now,
      });
      const claimed = await claimCheckBackInTx(tx, {
        id: cb.id, expectedGeneration: cb.generation, claimant: "receipt", now: now + 10,
        receiptGoalId: "goal-r4-claim-stale", receiptTicketId: "T-R4-CLAIM-STALE",
        receiptRunEpoch: 1, receiptSummary: "绝密旧代次摘要-严禁外泄-9911",
      });
      if (!claimed.claimed) throw new Error("expected claimed");
      // Before dispatch/recovery runs, ticket reruns to epoch 2!
      st.tickets["T-R4-CLAIM-STALE"]!.runEpoch = 2;
    }, BG);

    await fx.hub._rt.checkBackRuntime.start(BG);
    expect(backstageDelivered.some((s) => s.includes("绝密旧代次摘要-严禁外泄-9911"))).toBe(false);
    const handoffAfter12 = (await fx.hub.harness.snapshot(WorkHandoffDoc, BG))!;
    expect(JSON.stringify(handoffAfter12.maintenanceLog)).not.toContain("绝密旧代次摘要-严禁外泄-9911");
    const cbAfter12 = (await fx.hub.harness.snapshot(WorkContinuityDoc, BG))!.checkBacks["cb-r4-claim-stale"]!;
    expect(cbAfter12.status).toBe("cancelled");
    expect(cbAfter12.lastOutcome).toBe("stale_ticket_authority");
    expect(cbAfter12.pendingExecution).toBeUndefined();

    // --- 3. (#14) Initial Goal with `supervisors: [coder.id]` settles without 403, AND transferred `root -> coder` Goal routes new check_back to Coder's session ---
    await fx.hub.harness.commit(async (tx) => {
      await createGoalInTx(tx, {
        id: "goal-r4-with-sup", topicId: "root", conversationId: rootCid,
        owner: "kulo", supervisors: [coder.id],
        userWords: "带初始监督人的目标", assistantDistillation: "带初始监督人的目标",
        stopCondition: "达标", deliveryTarget: "root", now,
      });
      await scheduleCheckBackInTx(tx, {
        id: "cb-r4-with-sup", goalId: "goal-r4-with-sup", topicId: "root", conversationId: rootCid,
        title: "初始监督指纹一致性复查", dueAt: now + 300_000, stopCondition: "达标", deliveryTarget: "root", now,
      });
    }, BG);
    const settledSup = await fx.hub._rt.checkBackRuntime.onGoalWorkerSettled({
      goalId: "goal-r4-with-sup", checkBackId: "cb-r4-with-sup", summary: "初始含 supervisors 目标提前完成", now: now + 100,
    }, BG);
    expect(settledSup.settledIds).toEqual(["cb-r4-with-sup"]);
    expect((await fx.hub.harness.snapshot(WorkContinuityDoc, BG))?.checkBacks["cb-r4-with-sup"]?.status).toBe("completed");

    // Root Goal transferred to Coder -> new check_back defaults to Coder's topic & conversationId and triggers without 403!
    const coderConv = (await fx.hub.harness.conversation(coderCid as ConversationId, BG))!;
    const xferMsg = await fx.hub.harness.commit(async (tx) => {
      await createGoalInTx(tx, {
        id: "goal-r4-root-to-coder", topicId: "root", conversationId: rootCid, owner: "kulo",
        userWords: "原本在主会话创建的目标", assistantDistillation: "移交 Coder 后的目标",
        stopCondition: "Coder 验收通过", deliveryTarget: "root", now,
      });
      const u = await tx.appendEntry(KuloUserEntry, rootCid as ConversationId, {
        data: { text: `@Coder goal-r4-root-to-coder 接下来由你接手负责` },
      });
      await tx.appendEntry(KuloUserEntry, coderCid as ConversationId, {
        data: { text: "为接手的目标安排一次复查" },
      });
      return Number(u.id);
    }, BG);
    await fx.hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      const rootCaller = resolveScheduleCallerFromState(st, { conversationId: rootCid, topicId: "root", isAutomaticTurn: false });
      const grant = await transferWorkAuthorityInTx(tx, {
        caller: rootCaller, targetKey: "goal:goal-r4-root-to-coder", kind: "goal", topicId: "root",
        mode: "owner", targetAgentId: coder.id, grantedByEntryId: xferMsg, now: now + 120,
      });
      await syncGoalAuthorityFromGrantInTx(tx, { goalId: "goal-r4-root-to-coder", grant, now: now + 120 });
    }, BG);

    const coderScheduledCb = await scheduleAuthorizedCheckBack(fx.hub.harness, {
      id: "cb-r4-transferred-owner", goalId: "goal-r4-root-to-coder", conversationId: coderCid,
      title: "移交后 Coder 新建的复查", dueAt: Date.now() + 300_000,
      stopCondition: "Coder 验收通过", deliveryTarget: "chat", now: now + 150,
    }, BG);
    expect(coderScheduledCb.topicId).toBe(coder.topicId);
    expect(coderScheduledCb.conversationId).toBe(coderCid);

    const settledTransferred = await fx.hub._rt.checkBackRuntime.onGoalWorkerSettled({
      goalId: "goal-r4-root-to-coder", checkBackId: "cb-r4-transferred-owner", summary: "Coder 接手后提前完成", now: now + 200,
    }, BG);
    expect(settledTransferred.settledIds).toEqual(["cb-r4-transferred-owner"]);
    await waitFor(async () => {
      const items = (await coderConv.entries({ order: "ascending" }, 30, undefined, BG)).items;
      return items.some((e) => CoordinatorEventEntry.is(e) && (e.data as { eventKind?: string })?.eventKind === "work_member_wake");
    }, 5_000);

    // --- 4. (#15) Per-item error isolation in `CheckBackRuntime.start()` & timer callbacks ---
    let transientRelayFail = true;
    fx.hub._rt.setBackstageWakeHandler((ev) => {
      if (ev.key.startsWith("checkback:cb-r4-transient:")) {
        if (transientRelayFail) return false;
      }
      backstageDelivered.push(`${ev.key}:${ev.summary}`);
    });

    await fx.hub.harness.commit(async (tx) => {
      await createGoalInTx(tx, {
        id: "goal-r4-broken-auth", topicId: coder.topicId, conversationId: coderCid, owner: coder.id,
        userWords: "失权目标", assistantDistillation: "失权目标", stopCondition: "done", deliveryTarget: coder.topicId, now,
      });
      const brokenCb = await scheduleCheckBackInTx(tx, {
        id: "cb-r4-broken-auth", goalId: "goal-r4-broken-auth", topicId: coder.topicId, conversationId: coderCid,
        title: "永久失权项", dueAt: Date.now() - 5_000, stopCondition: "done", deliveryTarget: coder.topicId, now,
      });
      const cont = await tx.doc(WorkContinuityDoc);
      cont.checkBacks[brokenCb.id]!.status = "claimed";
      cont.checkBacks[brokenCb.id]!.claimedBy = "receipt";
      cont.checkBacks[brokenCb.id]!.pendingExecution = { claimant: "receipt", claimedGeneration: brokenCb.generation, claimedAt: now + 210 };
      const st = await tx.doc(KuloStateDoc);
      st.topics![coder.topicId]!.assistantRevision = (st.topics![coder.topicId]!.assistantRevision ?? 0) + 1;

      await createGoalInTx(tx, {
        id: "goal-r4-healthy", topicId: "root", conversationId: rootCid, owner: "kulo",
        userWords: "正常目标", assistantDistillation: "正常目标", stopCondition: "done", deliveryTarget: "root", now,
      });
      const transientCb = await scheduleCheckBackInTx(tx, {
        id: "cb-r4-transient", goalId: "goal-r4-healthy", topicId: "root", conversationId: rootCid,
        title: "暂时未就绪的可恢复项", dueAt: Date.now() - 4_000, stopCondition: "done", deliveryTarget: "root", now,
      });
      cont.checkBacks[transientCb.id]!.status = "claimed";
      cont.checkBacks[transientCb.id]!.claimedBy = "timer";
      cont.checkBacks[transientCb.id]!.pendingExecution = { claimant: "timer", claimedGeneration: transientCb.generation, claimedAt: now + 220 };

      await scheduleCheckBackInTx(tx, {
        id: "cb-r4-healthy-due", goalId: "goal-r4-healthy", topicId: "root", conversationId: rootCid,
        title: "排在失败项之后的正常到期复查", dueAt: Date.now() - 1_000, stopCondition: "done", deliveryTarget: "root", now,
      });
    }, BG);

    const isolatedStart = await fx.hub._rt.checkBackRuntime.start(BG);
    expect(isolatedStart.executedDue).toBe(1);
    const snapAfter15 = (await fx.hub.harness.snapshot(WorkContinuityDoc, BG))!;
    // Permanent invalid item terminated cleanly:
    expect(snapAfter15.checkBacks["cb-r4-broken-auth"]?.status).toBe("cancelled");
    expect(snapAfter15.checkBacks["cb-r4-broken-auth"]?.pendingExecution).toBeUndefined();
    // Transient undispatched item preserved as `claimed` for retry:
    expect(snapAfter15.checkBacks["cb-r4-transient"]?.status).toBe("claimed");
    // Healthy due item NOT starved:
    expect(snapAfter15.checkBacks["cb-r4-healthy-due"]?.status).toBe("completed");

    // Once transient relay recovers, next `start()` completes `cb-r4-transient`!
    transientRelayFail = false;
    const retryStart = await fx.hub._rt.checkBackRuntime.start(BG);
    expect(retryStart.recoveredInterrupted).toBe(1);
    expect((await fx.hub.harness.snapshot(WorkContinuityDoc, BG))?.checkBacks["cb-r4-transient"]?.status).toBe("completed");
  });

  it("Gate 2 R4 MF-13a & MF-13b: blocks same-turn Read A1 -> Write B2 -> concurrent Rollback A3 + missing-revision stale C4 ABA, guarantees atomic single-lock read snapshots, and returns exact original A1 IdentitySaved receipt on idempotent retry after Web B2", async () => {
    const fx = await createHubFixture({
      prefix: "kulo-r4-mf13-aba-idemp-", provider: "openai", modelId: "test-model", config: { model: { apiKey: "" } },
      respond: () => textTurn("OK"),
    });
    const rootCid = Number(fx.hub.rootConversation.id);
    await sendAndWait(fx.hub, "把每天 22:30 到 08:00 设为免打扰时段并更新提醒偏好");
    const entries = await fx.hub.rootConversation.entries({ order: "descending" }, 20, undefined, BG);
    const uid = Number(entries.items.find((e) => KuloUserEntry.is(e))!.id);

    const guarded = createGuardedMainBrainScheduleDeps(fx.hub.harness, {
      mainCheckins: fx.hub.mainCheckins,
      watchRules: fx.hub.assistantWatchRules,
      workspaceSnapshot: () => fx.hub.getAssistantWorkspace(),
      assistantDocSnapshot: (c = BG) => fx.hub.harness.snapshot(AssistantDoc, c),
      readProactivePreferences: async (projectId) => {
        const [data, terms] = await Promise.all([
          fx.hub.identityFiles.read("proactive-preferences.md", {
            readRevisionFloor: async () => (await fx.hub.harness.snapshot(WorkContinuityDoc, BG))?.proactivePreferencesRevision ?? 0,
          }),
          fx.hub.personality.getForgottenTerms(projectId, "personal"),
        ]);
        const rev = data.version.preferencesRevision ?? 0;
        return {
          file: data.file, exists: data.exists,
          version: { ...data.version, preferencesRevision: rev },
          lastBackupId: data.lastBackup?.backupId ?? null, lastBackup: null,
          proactivePreferencesRevision: rev, content: data.content,
          _termsCount: terms.length,
        };
      },
      writeProactivePreferences: (req) => mutateProactivePreferencesWithRevision(
        fx.hub.harness, fx.hub.identityFiles, { ...req, userEntryId: req.sourceEntryId }, BG,
      ),
      redact: (t) => t,
    })!;

    const textA = "# 主动提醒偏好\n- 每天 22:30–08:00 免打扰\n";
    const textB = "# 主动提醒偏好\n- 每天 22:30–08:00 免打扰\n- 暂停早报\n";
    const textC = "# 主动提醒偏好\n- 旧 A1 SHA 无 revision 并发覆盖篡改\n";

    // --- 1. MF-13b: MCP writes A1, Web writes B2, MCP retries exact A1 -> returns A1's authentic { sha256, preferencesRevision: 1, backupId, unchanged: false }! ---
    const r0 = await guarded.readProactivePreferences!(undefined, { conversationId: rootCid, sourceEntryId: uid, turnToken: "turn-r4-1" }) as {
      version: { directoryRevision: number; sha256: string | null; preferencesRevision: number };
    };
    const savedA1 = await guarded.writeProactivePreferences!({
      action: "write", expected: r0.version, expectedPreferencesRevision: 0,
      conversationId: rootCid, sourceEntryId: uid, turnToken: "turn-r4-1",
      commandId: "cmd-r4-a1", content: textA, summary: "MCP 写入 A1",
    }) as {
      version: { directoryRevision: number; sha256: string | null; preferencesRevision?: number };
      backupId: string | null; unchanged: boolean; proactivePreferencesRevision: number;
      metadata: { savedAt: string; summary: string; operation: string };
    };
    expect(savedA1.proactivePreferencesRevision).toBe(1);
    expect(savedA1.unchanged).toBe(false);
    const shaA1 = savedA1.version.sha256;
    const backupA1 = savedA1.backupId;
    expect(shaA1).toMatch(/^[a-f0-9]{64}$/);
    expect(backupA1).toContain("proactive-preferences.md.");

    // Web writes B2 (advancing disk SHA to shaB2, backupId to backupB2, and revision to 2):
    const webRead1 = await fx.hub.identityFiles.read("proactive-preferences.md");
    const webSavedB2 = await fx.hub.identityFiles.saveProactivePreferences({
      expected: webRead1.version, content: textB, summary: "Web 写入 B2",
    });
    expect(webSavedB2.version.preferencesRevision).toBe(2);
    expect(webSavedB2.version.sha256).not.toBe(shaA1);
    expect(webSavedB2.backupId).not.toBe(backupA1);
    await waitFor(async () => (await fx.hub.harness.snapshot(WorkContinuityDoc, BG))?.proactivePreferencesRevision === 2, 2_000);

    // MCP retries A1 identically -> MUST return A1's original shaA1 & backupA1 (NEVER B2's SHA or backupId!):
    const retriedA1 = await guarded.writeProactivePreferences!({
      action: "write", expected: r0.version, expectedPreferencesRevision: 0,
      conversationId: rootCid, sourceEntryId: uid, turnToken: "turn-r4-1-retry",
      commandId: "cmd-r4-a1", content: textA, summary: "MCP 写入 A1",
    }) as typeof savedA1;
    expect(retriedA1.proactivePreferencesRevision).toBe(1);
    expect(retriedA1.version.preferencesRevision).toBe(1);
    expect(retriedA1.version.sha256).toBe(shaA1);
    expect(retriedA1.backupId).toBe(backupA1);
    expect(retriedA1.unchanged).toBe(false);
    expect(retriedA1.metadata).toEqual(savedA1.metadata);
    // Disk remains untouched at B2:
    expect((await fx.hub.identityFiles.read("proactive-preferences.md")).content).toBe(textB);

    // First roll back B2 -> A (rev 3) cleanly so we start the exact same-turn `Read A -> Write B -> Concurrent Rollback A + Stale C` reproduction:
    const curB2 = await fx.hub.identityFiles.read("proactive-preferences.md");
    await fx.hub.identityFiles.rollbackProactivePreferences({
      expected: curB2.version, backupId: webSavedB2.backupId!, summary: "恢复至 A 准备同回合并发复现",
    });
    await waitFor(async () => (await fx.hub.harness.snapshot(WorkContinuityDoc, BG))?.proactivePreferencesRevision === 3, 2_000);

    // --- 2. MF-13a: Same turn reads A(rev 3), writes B(rev 4), then CONCURRENTLY rolls back to A(rev 5) AND submits C with A's SHA omitting revision! ---
    await sendAndWait(fx.hub, "调整免打扰时段并更新早报提醒偏好");
    const entries2 = await fx.hub.rootConversation.entries({ order: "descending" }, 20, undefined, BG);
    const uid2 = Number(entries2.items.find((e) => KuloUserEntry.is(e))!.id);
    const sameTurn = "turn-r4-same-aba";

    const readA = await guarded.readProactivePreferences!(undefined, {
      conversationId: rootCid, sourceEntryId: uid2, turnToken: sameTurn,
    }) as { version: { directoryRevision: number; sha256: string | null; preferencesRevision: number }; content: string };
    expect(readA.version.sha256).toBe(shaA1);
    expect(readA.version.preferencesRevision).toBe(3);

    const wroteB = await guarded.writeProactivePreferences!({
      action: "write",
      expected: { directoryRevision: readA.version.directoryRevision, sha256: readA.version.sha256 },
      expectedPreferencesRevision: 3,
      conversationId: rootCid, sourceEntryId: uid2, turnToken: sameTurn,
      content: textB, summary: "同回合写入 B4",
    }) as { version: { directoryRevision: number; sha256: string | null; preferencesRevision: number }; backupId: string };
    expect(wroteB.version.preferencesRevision).toBe(4);

    // Concurrent Rollback to A5 + Stale Write C (carrying old `readA.version.sha256 === shaA1` and OMITTING `expectedPreferencesRevision`!):
    const [rbOutcome, staleCOutcome] = await Promise.allSettled([
      guarded.writeProactivePreferences!({
        action: "rollback",
        expected: { directoryRevision: wroteB.version.directoryRevision, sha256: wroteB.version.sha256 },
        expectedPreferencesRevision: 4,
        backupId: wroteB.backupId,
        conversationId: rootCid, sourceEntryId: uid2, turnToken: sameTurn,
        summary: "同回合并发回滚到 A5",
      }),
      guarded.writeProactivePreferences!({
        action: "write",
        expected: { directoryRevision: readA.version.directoryRevision, sha256: readA.version.sha256 },
        conversationId: rootCid, sourceEntryId: uid2, turnToken: sameTurn,
        content: textC, summary: "企图利用出队缓存补签旧 A SHA 写 C",
      }),
    ]);

    expect(rbOutcome.status).toBe("fulfilled");
    expect(staleCOutcome.status).toBe("rejected");
    if (staleCOutcome.status === "rejected") {
      expect(staleCOutcome.reason).toMatchObject({ status: 409, code: "identityConflict" });
    }

    // Also verify concurrent read + write never produces a torn `{ old content/sha, newer revision }` snapshot:
    const textD = "# 主动提醒偏好\n- 每天 23:00–07:30 免打扰\n";
    const afterA5 = await fx.hub.identityFiles.read("proactive-preferences.md");
    expect(afterA5.content).toBe(textA);
    expect(afterA5.version.preferencesRevision).toBe(5);

    const [concurrentRead, concurrentWriteD6] = await Promise.all([
      guarded.readProactivePreferences!(undefined, { conversationId: rootCid, sourceEntryId: uid2, turnToken: "turn-r4-snap" }) as Promise<{
        content: string; version: { sha256: string | null; preferencesRevision: number };
      }>,
      guarded.writeProactivePreferences!({
        action: "write", expected: afterA5.version, expectedPreferencesRevision: 5,
        conversationId: rootCid, sourceEntryId: uid2, turnToken: "turn-r4-write-d6",
        content: textD, summary: "并发写入 D6",
      }) as Promise<{ version: { sha256: string | null; preferencesRevision: number } }>,
    ]);
    if (concurrentRead.version.preferencesRevision === 5) {
      expect(concurrentRead.content).toBe(textA);
      expect(concurrentRead.version.sha256).toBe(shaA1);
    } else {
      expect(concurrentRead.version.preferencesRevision).toBe(6);
      expect(concurrentRead.content).toBe(textD);
      expect(concurrentRead.version.sha256).toBe(concurrentWriteD6.version.sha256);
    }
  });

  it("Gate 2-4 R5 #1 (R4-15): isolates per-item exceptions in CheckBackRuntime.onGoalWorkerSettled & _onTicketSettled so item #1 transient failure arms retry timer while item #2 settles in the same batch", async () => {
    const { harness } = await openHarness();
    await harness.root(BG);
    const t0 = Date.UTC(2026, 11, 25, 16, 0, 0);
    const clock = { now: t0 };
    const timers = new Map<number, { fn: () => void; dueAt: number }>();
    let seq = 1;
    const setTimer = (fn: () => void, ms: number) => {
      const id = seq++;
      timers.set(id, { fn, dueAt: clock.now + ms });
      return id as unknown as ReturnType<typeof setTimeout>;
    };
    const clearTimer = (h: ReturnType<typeof setTimeout>) => {
      timers.delete(h as unknown as number);
    };

    await harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      st.topics = { root: { id: "root", conversationId: 1, title: "主会话", createdAt: t0, updatedAt: t0 } };
      st.conversationToTopic = { "1": "root" };
      st.tickets = {
        "T-R5-BATCH": {
          id: "T-R5-BATCH", commandId: "cmd-r5-batch", title: "双复查提前回执工单", goal: "test",
          scope: "read", role: "coder", status: "ready", envId: "local", workspaceDir: "/tmp",
          workerConversationId: 77, runEpoch: 1, originTopicId: "root", originConversationId: 1,
          latestReport: { state: "ready", summary: "压测指标全绿", at: t0 + 10 },
          createdAt: t0, updatedAt: t0 + 10,
        },
      };
      await createGoalInTx(tx, {
        id: "goal-r5-batch", topicId: "root", conversationId: 1, ticketId: "T-R5-BATCH",
        userWords: "盯紧压测工单的两项检查", assistantDistillation: "双复查提前结算隔离验证",
        stopCondition: "两项复查均完成", deliveryTarget: "root", now: t0,
      });
      await scheduleCheckBackInTx(tx, {
        id: "cb-r5-batch-1", goalId: "goal-r5-batch", ticketId: "T-R5-BATCH",
        topicId: "root", conversationId: 1, title: "第一笔遇到临时派发失败的复查",
        dueAt: t0 + 300_000, stopCondition: "指标达标", deliveryTarget: "root", now: t0,
      });
      await scheduleCheckBackInTx(tx, {
        id: "cb-r5-batch-2", goalId: "goal-r5-batch", ticketId: "T-R5-BATCH",
        topicId: "root", conversationId: 1, title: "同一批次必须继续完成的第二笔复查",
        dueAt: t0 + 300_000, stopCondition: "指标达标", deliveryTarget: "root", now: t0,
      });
    }, BG);

    let failFirstOnce = true;
    const delivered: string[] = [];
    const runtime = new CheckBackRuntime({
      harness,
      now: () => clock.now,
      setTimer,
      clearTimer,
      retryDelayMs: 500,
      executeCheckBack: async (ctx) => {
        if (ctx.record.id === "cb-r5-batch-1" && failFirstOnce) {
          failFirstOnce = false;
          throw new Error("Transient dispatch relay failure on cb-r5-batch-1");
        }
        delivered.push(`${ctx.record.id}:${ctx.earlySettlement?.summary ?? ""}`);
        return { outcome: `settled:${ctx.record.id}:${ctx.earlySettlement?.summary ?? ""}` };
      },
    });
    registerCleanup(() => runtime.close());
    await runtime.start(BG);

    // Batch early receipt hits BOTH check-backs: #1 throws transient error, #2 MUST STILL COMPLETE in the same batch!
    const batchRes = await runtime.onGoalWorkerSettled({
      goalId: "goal-r5-batch", ticketId: "T-R5-BATCH", runEpoch: 1, summary: "提前回执完成", now: t0 + 50,
    }, BG);
    expect(batchRes.settledIds).toEqual(["cb-r5-batch-2"]);
    expect(batchRes.failed).toMatchObject([{ id: "cb-r5-batch-1", error: expect.stringContaining("Transient dispatch relay failure") }]);

    const midSnap = (await harness.snapshot(WorkContinuityDoc, BG))!;
    expect(midSnap.checkBacks["cb-r5-batch-2"]?.status).toBe("completed");
    expect(midSnap.checkBacks["cb-r5-batch-1"]?.status).toBe("claimed");
    expect(midSnap.checkBacks["cb-r5-batch-1"]?.pendingExecution).toMatchObject({
      claimant: "receipt", receiptSummary: "提前回执完成",
    });
    expect(runtime.armedRetryTimerCount).toBe(1);

    // Advance clock to fire the scheduled retry timer -> cb-r5-batch-1 automatically recovers and settles!
    clock.now = t0 + 1_000;
    for (const [id, entry] of [...timers.entries()]) {
      if (entry.dueAt <= clock.now) {
        timers.delete(id);
        entry.fn();
      }
    }
    await runtime.waitIdle();

    const finalSnap = (await harness.snapshot(WorkContinuityDoc, BG))!;
    expect(finalSnap.checkBacks["cb-r5-batch-1"]?.status).toBe("completed");
    expect(finalSnap.checkBacks["cb-r5-batch-1"]?.lastOutcome).toContain("提前回执完成");
    expect(runtime.armedRetryTimerCount).toBe(0);
    expect(delivered).toEqual(["cb-r5-batch-2:提前回执完成", "cb-r5-batch-1:提前回执完成"]);
  });

  it("Gate 2-4 R5 #2 (MF-13 Breakpoint 1): throws 409 identityConflict when a legacy numeric-only idempotency record lacks original ProactivePreferencesSavedReceipt instead of forging a receipt from current disk B2", async () => {
    const fx = await createHubFixture({
      prefix: "kulo-r5-mf13-legacy-idemp-", provider: "openai", modelId: "test-model", config: { model: { apiKey: "" } },
      respond: () => textTurn("OK"),
    });
    const rootCid = Number(fx.hub.rootConversation.id);
    await sendAndWait(fx.hub, "把晚上 23:00 到 07:00 设为免打扰时段");
    const entries = await fx.hub.rootConversation.entries({ order: "descending" }, 20, undefined, BG);
    const uid = Number(entries.items.find((e) => KuloUserEntry.is(e))!.id);

    const textA = "# 主动提醒偏好\n- 每天 23:00–07:00 免打扰\n";
    const textB = "# 主动提醒偏好\n- 每天 22:00–08:00 免打扰\n- 暂停早报\n";

    const read0 = await fx.hub.identityFiles.read("proactive-preferences.md");
    const savedA1 = await mutateProactivePreferencesWithRevision(fx.hub.harness, fx.hub.identityFiles, {
      action: "write", expected: read0.version, expectedPreferencesRevision: 0,
      content: textA, summary: "写入 A1", commandId: "legacy-cmd-a1",
      conversationId: rootCid, userEntryId: uid,
    }, BG);
    expect(savedA1.proactivePreferencesRevision).toBe(1);

    // Simulate pre-upgrade legacy durable state: numeric revision exists in proactivePreferencesCommands,
    // while proactivePreferencesReceipts is absent (or incomplete), then Web writes B2 on disk!
    await fx.hub.harness.commit(async (tx) => {
      const doc = await tx.doc(WorkContinuityDoc);
      delete doc.proactivePreferencesReceipts;
    }, BG);

    const readA1 = await fx.hub.identityFiles.read("proactive-preferences.md");
    const webB2 = await fx.hub.identityFiles.saveProactivePreferences({
      expected: readA1.version, content: textB, summary: "Web 写入 B2",
    });
    expect(webB2.version.preferencesRevision).toBe(2);
    expect(webB2.version.sha256).not.toBe(savedA1.version.sha256);

    // Retrying A1 MUST throw 409 identityConflict — NEVER fabricate a hybrid receipt with rev=1 + B2's sha256/backupId!
    await expect(mutateProactivePreferencesWithRevision(fx.hub.harness, fx.hub.identityFiles, {
      action: "write", expected: read0.version, expectedPreferencesRevision: 0,
      content: textA, summary: "写入 A1", commandId: "legacy-cmd-a1",
      conversationId: rootCid, userEntryId: uid,
    }, BG)).rejects.toMatchObject({ status: 409, code: "identityConflict" });

    // Also test malformed partial receipt in proactivePreferencesReceipts -> MUST throw 409 identityConflict!
    await fx.hub.harness.commit(async (tx) => {
      const doc = await tx.doc(WorkContinuityDoc);
      doc.proactivePreferencesReceipts = {
        [`cmd:${uid}:legacy-cmd-a1`]: { file: "proactive-preferences.md", proactivePreferencesRevision: 1 } as never,
      };
    }, BG);
    await expect(mutateProactivePreferencesWithRevision(fx.hub.harness, fx.hub.identityFiles, {
      action: "write", expected: read0.version, expectedPreferencesRevision: 0,
      content: textA, summary: "写入 A1", commandId: "legacy-cmd-a1",
      conversationId: rootCid, userEntryId: uid,
    }, BG)).rejects.toMatchObject({ status: 409, code: "identityConflict" });

    const finalDisk = await fx.hub.identityFiles.read("proactive-preferences.md");
    expect(finalDisk.content).toBe(textB);
    expect(finalDisk.version.sha256).toBe(webB2.version.sha256);
  });

  it("Gate 2-4 R5 #8 (P3-04 Continuity Side): advances monotonic mutationEpoch on every Goal/CheckBack mutation including check_back cancel, and blocks backupFrozen bypass across resume/reschedule/claim/dispatch/recover", async () => {
    const { harness } = await openHarness();
    await harness.root(BG);
    const now = Date.UTC(2026, 11, 25, 18, 0, 0);

    await harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      st.activeRootConversationId = 1;
      st.topics = { root: { id: "root", conversationId: 1, title: "主会话", createdAt: now, updatedAt: now } };
      st.conversationToTopic = { "1": "root" };
      await tx.appendEntry(KuloUserEntry, 1 as ConversationId, { data: { text: "帮我管理发布复查计划" } });
    }, BG);

    const readEpoch = async () => (await harness.snapshot(WorkContinuityDoc, BG))?.mutationEpoch ?? 0;
    const ep0 = await readEpoch();
    expect(ep0).toBe(0);

    // 1) Monotonic mutationEpoch across Goal create -> CheckBack schedule -> pause -> resume -> cancel -> second CheckBack claim -> complete -> Goal status update
    await harness.commit((tx) => createGoalInTx(tx, {
      id: "goal-p304", topicId: "root", conversationId: 1,
      userWords: "管理发布复查", assistantDistillation: "发布复查目标",
      stopCondition: "复查完成", deliveryTarget: "root", now,
    }), BG);
    const epCreateGoal = await readEpoch();
    expect(epCreateGoal).toBeGreaterThan(ep0);

    const cb1 = await harness.commit((tx) => scheduleCheckBackInTx(tx, {
      id: "cb-p304-cancel", goalId: "goal-p304", topicId: "root", conversationId: 1,
      title: "将被单独取消的复查", dueAt: now + 60_000, stopCondition: "完成", deliveryTarget: "root", now,
    }), BG);
    const epSched1 = await readEpoch();
    expect(epSched1).toBeGreaterThan(epCreateGoal);

    await harness.commit((tx) => controlCheckBackInTx(tx, { id: cb1.id, action: "pause", now: now + 10 }), BG);
    const epPause1 = await readEpoch();
    expect(epPause1).toBeGreaterThan(epSched1);

    await harness.commit((tx) => controlCheckBackInTx(tx, { id: cb1.id, action: "resume", at: now + 120_000, now: now + 20 }), BG);
    const epResume1 = await readEpoch();
    expect(epResume1).toBeGreaterThan(epPause1);

    // Standalone check_back cancellation MUST advance mutationEpoch so backup-restore anti-rollback detects it!
    await harness.commit((tx) => controlCheckBackInTx(tx, { id: cb1.id, action: "cancel", now: now + 30 }), BG);
    const epCancel1 = await readEpoch();
    expect(epCancel1).toBeGreaterThan(epResume1);

    const cb2 = await harness.commit((tx) => scheduleCheckBackInTx(tx, {
      id: "cb-p304-frozen", goalId: "goal-p304", topicId: "root", conversationId: 1,
      title: "恢复备份后冻结的复查", dueAt: now + 180_000, stopCondition: "完成", deliveryTarget: "root", now: now + 40,
    }), BG);
    const epSched2 = await readEpoch();
    expect(epSched2).toBeGreaterThan(epCancel1);

    // 2) Simulate backup-restore freeze (`doc.backupRestoreFrozen = true`, `cb.backupFrozen = true`, `goal.backupFrozen = true`)
    await harness.commit(async (tx) => {
      const doc = await tx.doc(WorkContinuityDoc);
      doc.backupRestoreFrozen = true;
      doc.goals["goal-p304"]!.status = "paused";
      doc.goals["goal-p304"]!.backupFrozen = true;
      doc.checkBacks[cb2.id]!.status = "paused";
      doc.checkBacks[cb2.id]!.backupFrozen = true;
      doc.revision++;
    }, BG);

    // Counterexample P3-04: attempting `controlAuthorizedCheckBack(..., { action: "resume" })` or `reschedule` MUST throw 409 backup_restore_frozen!
    await expect(controlAuthorizedCheckBack(harness, {
      conversationId: 1, id: cb2.id, action: "resume", at: now + 300_000, now: now + 50,
    }, BG)).rejects.toMatchObject({ status: 409, code: "backup_restore_frozen" });

    await expect(harness.commit((tx) => controlCheckBackInTx(tx, {
      id: cb2.id, action: "resume", at: now + 300_000, now: now + 50,
    }), BG)).rejects.toMatchObject({ status: 409, code: "backup_restore_frozen" });

    await expect(harness.commit((tx) => rescheduleCheckBackInTx(tx, {
      id: cb2.id, conversationId: 1, dueAt: now + 300_000, expectedRevision: cb2.revision, now: now + 50,
    }), BG)).rejects.toMatchObject({ status: 409, code: "backup_restore_frozen" });

    await expect(scheduleAuthorizedCheckBack(harness, {
      conversationId: 1, goalId: "goal-p304", title: "冻结期间偷建新复查",
      dueAt: now + 300_000, stopCondition: "完成", deliveryTarget: "root", now: now + 50,
    }, BG)).rejects.toMatchObject({ status: 409, code: "backup_restore_frozen" });

    // Even if a record sits in `pending` or `claimed` while `backupFrozen / backupRestoreFrozen` is active:
    await harness.commit(async (tx) => {
      const doc = await tx.doc(WorkContinuityDoc);
      doc.checkBacks[cb2.id]!.status = "pending";
    }, BG);

    // recoverCheckBacksInTx skips all frozen records (0 due, 0 upcoming, 0 interruptedClaimed)
    const recWhileFrozen = await harness.commit((tx) => recoverCheckBacksInTx(tx, now + 500_000), BG);
    expect(recWhileFrozen).toEqual({ due: [], upcoming: [], interruptedClaimed: [] });

    // claimCheckBackInTx on pending frozen record throws 409 backup_restore_frozen
    await expect(harness.commit((tx) => claimCheckBackInTx(tx, {
      id: cb2.id, expectedGeneration: cb2.generation, claimant: "timer", now: now + 500_000,
    }), BG)).rejects.toMatchObject({ status: 409, code: "backup_restore_frozen" });

    // verifyClaimedCheckBackBeforeDispatchInTx on claimed frozen record throws 409 backup_restore_frozen without cancelling it
    await harness.commit(async (tx) => {
      const doc = await tx.doc(WorkContinuityDoc);
      doc.checkBacks[cb2.id]!.status = "claimed";
      doc.checkBacks[cb2.id]!.pendingExecution = { claimedGeneration: cb2.generation, claimant: "timer", claimedAt: now + 60 };
    }, BG);
    await expect(harness.commit((tx) => verifyClaimedCheckBackBeforeDispatchInTx(tx, {
      id: cb2.id, expectedGeneration: cb2.generation, now: now + 500_000,
    }), BG)).rejects.toMatchObject({ status: 409, code: "backup_restore_frozen" });
    expect((await harness.snapshot(WorkContinuityDoc, BG))?.checkBacks[cb2.id]?.status).toBe("claimed");

    // 3) Gate 4 R7 P3-04 Counterexample 2: Reconfirming the sole Goal MUST unblock the Goal, its checkBacks, scheduleCheckBack, and new ordinary wakes even if `doc.backupRestoreFrozen` stays true due to an unrelated non-Goal frozen wake!
    await harness.commit(async (tx) => {
      const doc = await tx.doc(WorkContinuityDoc);
      const g = doc.goals["goal-p304"]!;
      delete g.backupFrozen;
      (g as { reconfirmedByEntryId?: number }).reconfirmedByEntryId = 99;
      g.status = "active";
      const cb = doc.checkBacks[cb2.id]!;
      delete cb.backupFrozen;
      cb.status = "pending";
      delete cb.pendingExecution;
      // Global flag stays true because an unrelated non-Goal frozen wake still sits in frozenPendingWakes:
      doc.backupRestoreFrozen = true;
      doc.revision++;
    }, BG);

    const [unfrozenCont, unfrozenSt, unfrozenHo] = await Promise.all([
      harness.snapshot(WorkContinuityDoc, BG),
      harness.snapshot(KuloStateDoc, BG),
      harness.snapshot(WorkHandoffDoc, BG),
    ]);
    expect(unfrozenCont!.backupRestoreFrozen).toBe(true);
    expect(isGoalBackupFrozen(unfrozenCont!, unfrozenCont!.goals["goal-p304"])).toBe(false);
    expect(isCheckBackBackupFrozen(unfrozenCont!, unfrozenCont!.checkBacks[cb2.id]!, unfrozenCont!.goals["goal-p304"])).toBe(false);
    expect(isGoalBackupFrozen(unfrozenCont!, undefined)).toBe(false);
    expect(isOwnerWakeBackupFrozenInDocs(unfrozenCont, unfrozenSt, unfrozenHo, {
      targetKey: "goal:goal-p304", targetKind: "goal", topicId: "root",
    })).toBe(false);
    expect(isOwnerWakeBackupFrozenInDocs(unfrozenCont, unfrozenSt, unfrozenHo, {
      targetKey: "topic:root", targetKind: "topic", topicId: "root",
    })).toBe(false);

    // Scheduling a new checkBack on the reconfirmed sole Goal succeeds immediately (no 409 backup_restore_frozen)!
    const cbAfterReconfirm = await scheduleAuthorizedCheckBack(harness, {
      conversationId: 1, goalId: "goal-p304", title: "重确认唯一Goal后新建复查",
      dueAt: now + 600_000, stopCondition: "完成", deliveryTarget: "root", now: now + 70,
    }, BG);
    expect(cbAfterReconfirm.status).toBe("pending");

    // Meanwhile, if a SECOND Goal is still backupFrozen, that second Goal remains isolated & frozen while the reconfirmed Goal stays unfrozen!
    await harness.commit(async (tx) => {
      const doc = await tx.doc(WorkContinuityDoc);
      const g2 = await createGoalInTx(tx, {
        id: "goal-p304-peer", topicId: "root", conversationId: 1,
        userWords: "第二个目标", assistantDistillation: "第二个仍冻结的目标",
        stopCondition: "完成", deliveryTarget: "root", status: "paused", now: now + 80,
      });
      doc.goals[g2.id]!.backupFrozen = true;
    }, BG);
    const partialCont = (await harness.snapshot(WorkContinuityDoc, BG))!;
    expect(isGoalBackupFrozen(partialCont, partialCont.goals["goal-p304"])).toBe(false);
    expect(isGoalBackupFrozen(partialCont, partialCont.goals["goal-p304-peer"])).toBe(true);
  });

  it("Gate 2-4 R8 MF-13: Web soul editor caches a stable commandId across post-503 retries for the same (expectedVersion, draft) and rotates only on draft/target edit or completion", () => {
    const cache: { current: { key: string; commandId: string } | null } = { current: null };
    const expectedV0: P.IdentityVersion = { directoryRevision: 1, sha256: "a".repeat(64), preferencesRevision: 0 };
    const draftA = "# SOUL.md\n- 简洁直给\n";
    const draftB = "# SOUL.md\n- 展开权衡\n";

    const cmd1 = resolveSoulCommandId(cache, {
      kind: "save", expected: expectedV0, target: draftA,
    });
    expect(cmd1).toMatch(/^[0-9a-f-]{8,}|^soul-/i);

    // Retry after 503 with identical (expected, target) reuses the EXACT same commandId!
    const cmdRetry = resolveSoulCommandId(cache, {
      kind: "save", expected: { ...expectedV0 }, target: draftA,
    });
    expect(cmdRetry).toBe(cmd1);

    // Editing draft content rotates to a new commandId!
    const cmdEdited = resolveSoulCommandId(cache, {
      kind: "save", expected: expectedV0, target: draftB,
    });
    expect(cmdEdited).not.toBe(cmd1);

    // Clearing ref after successful save rotates even if same content is later saved again on a new version!
    cache.current = null;
    const cmdAfterSuccess = resolveSoulCommandId(cache, {
      kind: "save", expected: { ...expectedV0, preferencesRevision: 1 }, target: draftB,
    });
    expect(cmdAfterSuccess).not.toBe(cmdEdited);
  });

  it("Gate 2-4 R9 MF-13: prioritizes explicit command_id over turn+content operationId in real kulo_proactive_preferences_write tool so same-turn cmd-A(X)->cmd-B(Y)->cmd-C(X) advances to rev3(X) and cmd-C(Z) throws 409 digest conflict", async () => {
    const textX = "# 主动提醒偏好\n- 每天 23:00–08:00 免打扰（版本 X）\n";
    const textY = "# 主动提醒偏好\n- 每天 22:00–07:30 免打扰（版本 Y）\n";
    const textZ = "# 主动提醒偏好\n- 暂停全部营销周刊与日报（版本 Z）\n";

    let activeTurn = false;
    let turnStep = 0;
    let initVersion: { directoryRevision: number; sha256: string | null; preferencesRevision?: number } = {
      directoryRevision: 1, sha256: null, preferencesRevision: 0,
    };
    const writeResults: Array<{ isError: boolean; text: string }> = [];
    const fx = await createHubFixture({
      prefix: "kulo-r9-mf13-explicit-cmd-", provider: "openai", modelId: "test-model", config: { model: { apiKey: "" } },
      respond: (req) => {
        if (!activeTurn || !collectContextTools(req).has("kulo_dispatch")) return textTurn("OK");
        const allWrites = allToolResults(req, "kulo_proactive_preferences_write");
        while (writeResults.length < allWrites.length) {
          const item = allWrites[writeResults.length]!;
          writeResults.push({ isError: Boolean(item.isError), text: toolResultText(item) });
        }
        if (!collectContextTools(req).has("kulo_proactive_preferences_write")) {
          return collectContextTools(req).has("kulo_proactive_preferences_read")
            ? toolTurn("kulo_proactive_preferences_read", { file: "proactive-preferences.md" })
            : toolTurn("tool_search", { query: "kulo_proactive_preferences_read", limit: 4 });
        }
        turnStep += 1;
        if (turnStep === 1) {
          return toolTurn("kulo_proactive_preferences_write", {
            file: "proactive-preferences.md", action: "write", content: textX,
            summary: "命令A写X", command_id: "cmd-A",
            expected_directory_revision: initVersion.directoryRevision,
            expected_sha256: initVersion.sha256 ?? "missing",
            expected_preferences_revision: initVersion.preferencesRevision ?? 0,
          });
        }
        if (turnStep === 2) {
          const resA = JSON.parse(writeResults[0]!.text) as {
            version: { directoryRevision: number; sha256: string; preferencesRevision: number };
          };
          return toolTurn("kulo_proactive_preferences_write", {
            file: "proactive-preferences.md", action: "write", content: textY,
            summary: "命令B写Y", command_id: "cmd-B",
            expected_directory_revision: resA.version.directoryRevision,
            expected_sha256: resA.version.sha256,
            expected_preferences_revision: resA.version.preferencesRevision,
          });
        }
        if (turnStep === 3) {
          const resB = JSON.parse(writeResults[1]!.text) as {
            version: { directoryRevision: number; sha256: string; preferencesRevision: number };
          };
          return toolTurn("kulo_proactive_preferences_write", {
            file: "proactive-preferences.md", action: "write", content: textX,
            summary: "命令C基于rev2重新写回X", command_id: "cmd-C",
            expected_directory_revision: resB.version.directoryRevision,
            expected_sha256: resB.version.sha256,
            expected_preferences_revision: resB.version.preferencesRevision,
          });
        }
        if (turnStep === 4) {
          const resC = JSON.parse(writeResults[2]!.text) as {
            version: { directoryRevision: number; sha256: string; preferencesRevision: number };
          };
          return toolTurn("kulo_proactive_preferences_write", {
            file: "proactive-preferences.md", action: "write", content: textZ,
            summary: "复用命令C企图改写Z", command_id: "cmd-C",
            expected_directory_revision: resC.version.directoryRevision,
            expected_sha256: resC.version.sha256,
            expected_preferences_revision: resC.version.preferencesRevision,
          });
        }
        activeTurn = false;
        return textTurn("已完成同回合四次显式命令核验");
      },
    });

    initVersion = (await fx.hub.identityFiles.read("proactive-preferences.md")).version;
    // Execute ALL FOUR kulo_proactive_preferences_write calls inside ONE single foreground user turn!
    activeTurn = true;
    await sendAndWait(fx.hub, "把每天 23:00 到 08:00 设为免打扰时段并更新主动提醒偏好");
    expect(writeResults).toHaveLength(4);

    // 1) cmd-A writes X -> rev1
    expect(writeResults[0]!.isError).toBe(false);
    const parsedA = JSON.parse(writeResults[0]!.text) as {
      proactivePreferencesRevision: number; backupId: string; version: { sha256: string; preferencesRevision: number };
    };
    expect(parsedA.proactivePreferencesRevision).toBe(1);
    expect(parsedA.version.preferencesRevision).toBe(1);

    // 2) cmd-B writes Y -> rev2
    expect(writeResults[1]!.isError).toBe(false);
    const parsedB = JSON.parse(writeResults[1]!.text) as {
      proactivePreferencesRevision: number; backupId: string; version: { sha256: string; preferencesRevision: number };
    };
    expect(parsedB.proactivePreferencesRevision).toBe(2);
    expect(parsedB.version.preferencesRevision).toBe(2);

    // 3) cmd-C writes X based on rev2 -> MUST advance to rev3 (NEVER return cmd-A's rev1!) and disk MUST be X!
    expect(writeResults[2]!.isError).toBe(false);
    const parsedC = JSON.parse(writeResults[2]!.text) as {
      proactivePreferencesRevision: number; backupId: string; version: { directoryRevision: number; sha256: string; preferencesRevision: number };
    };
    expect(parsedC.proactivePreferencesRevision).toBe(3);
    expect(parsedC.version.preferencesRevision).toBe(3);
    expect(parsedC.version.sha256).toBe(parsedA.version.sha256);
    expect(parsedC.backupId).not.toBe(parsedA.backupId);

    // 4) cmd-C reused to write Z -> MUST reject with 409 digest conflict!
    expect(writeResults[3]!.isError).toBe(true);
    expect(writeResults[3]!.text).toMatch(/commandId|proactive_preferences_command_conflict|不同的偏好修改内容/);

    // Disk file remains X at rev3!
    const finalRead = await fx.hub.identityFiles.read("proactive-preferences.md");
    expect(finalRead.content).toBe(textX);
    expect(finalRead.version.preferencesRevision).toBe(3);

    // Also verify direct same-turn replay of cmd-A vs cmd-C and 409 HTTP status on cmd-C(Z) via mutateProactivePreferencesWithRevision:
    const rootCid = Number(fx.hub.rootConversation.id);
    const entries = await fx.hub.rootConversation.entries({ order: "descending" }, 20, undefined, BG);
    const uid = Number(entries.items.find((e) => KuloUserEntry.is(e))!.id);

    const replayA = await mutateProactivePreferencesWithRevision(fx.hub.harness, fx.hub.identityFiles, {
      action: "write", expected: { directoryRevision: 1, sha256: null, preferencesRevision: 0 },
      content: textX, summary: "重放A", commandId: "cmd-A", conversationId: rootCid, userEntryId: uid,
    }, BG);
    expect(replayA.proactivePreferencesRevision).toBe(1);
    expect(replayA.backupId).toBe(parsedA.backupId);

    const replayC = await mutateProactivePreferencesWithRevision(fx.hub.harness, fx.hub.identityFiles, {
      action: "write", expected: { directoryRevision: 1, sha256: parsedB.version.sha256, preferencesRevision: 2 },
      content: textX, summary: "重放C", commandId: "cmd-C", conversationId: rootCid, userEntryId: uid,
    }, BG);
    expect(replayC.proactivePreferencesRevision).toBe(3);
    expect(replayC.backupId).toBe(parsedC.backupId);

    await expect(mutateProactivePreferencesWithRevision(fx.hub.harness, fx.hub.identityFiles, {
      action: "write", expected: parsedC.version, expectedPreferencesRevision: 3,
      content: textZ, summary: "cmd-C改写Z必须409", commandId: "cmd-C", conversationId: rootCid, userEntryId: uid,
    }, BG)).rejects.toMatchObject({ status: 409, code: "proactive_preferences_command_conflict" });
  });
});
