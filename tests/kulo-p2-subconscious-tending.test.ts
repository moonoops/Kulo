import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { createRegistry, defineExtension, Harness, MemoryStorage, type ConversationId } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { AssistantItemView } from "@kulo/protocol";
import { AssistantDoc, createWatchRuleInDoc, ensureAssistantState, setQuietHoursInDoc, upsertAssistantCardInDoc } from "../packages/hub/src/assistant-state.js";
import { claimProactiveNotificationSend, ruleVersion } from "../packages/hub/src/assistant-send-lease.js";
import { PersonalityDoc } from "../packages/hub/src/personality-doc.js";
import { admitProactiveDeliveryInTx, computeProactiveAuthEpoch, ProactiveDeliveryDoc, publicationRef, resolveDeliveryObligationId } from "../packages/hub/src/proactive-delivery.js";
import { CoordinatorEventEntry, KuloStateDoc } from "../packages/hub/src/state.js";
import {
  aggregateSignalCoverage, assessSourceCoverage, assembleBoundedWorkPackInTx,
  clearBlockerPromptedInTx, commitL0GateWatermarkInTx, confirmUnrequestedPublicationQuotaInTx,
  evaluateQuietMomentEligibility, evaluateUnrequestedDeliveryGateInTx, explainProactiveWhyInTx,
  filterRightRailCandidates, getObservedConnectorEpoch, observeAssistantConnectorEpochs,
  runL1SubconsciousTendingPass, setSubconsciousRuntimeModeInTx, stageL0GateInputsInTx,
  SubconsciousTendingDoc, summarizeShadowCalibration, validateCoverageHonesty,
} from "../packages/hub/src/subconscious-tending.js";
import { ContentPublicationEntry, KuloUserEntry } from "../packages/hub/src/ui-cards.js";
import {
  createGoalInTx, recordDecisionBasisInTx, recordWorkCommitmentInTx,
  updateGoalStatusInTx, WorkContinuityDoc,
} from "../packages/hub/src/work-continuity.js";
import { executeWorkHandoffInTx, WorkHandoffDoc } from "../packages/hub/src/work-handoff.js";
import { autoCleanup, stubEnv, useTempDir } from "./helpers/temp-env.js";
import path from "node:path";

beforeEach(() => {
  stubEnv({ KULO_MODEL: "", KULO_DEFAULT_PROVIDER: "", KULO_API_KEY: "", OPENAI_API_KEY: "", KULO_ENV_TOKENS: "" });
});
afterEach(() => vi.restoreAllMocks());

async function openTestHarness(dbPath?: string) {
  const storage = dbPath ? await openNodeSqliteStorage(dbPath) : new MemoryStorage();
  const registry = createRegistry();
  registry.install(defineExtension({
    name: "p2-subconscious-test-entries",
    entries: [ContentPublicationEntry, KuloUserEntry, CoordinatorEventEntry],
  }));
  const harness = await Harness.open(storage, { models: createModels(), registry }, BG);
  const close = autoCleanup(() => harness.close(BG));
  await harness.root(BG);
  await harness.createConversation({ ownership: { kind: "ownerless" } }, BG);
  await harness.commit(async (tx) => {
    const [st, asst] = await Promise.all([tx.doc(KuloStateDoc), tx.doc(AssistantDoc), tx.doc(PersonalityDoc)]);
    ensureAssistantState(asst);
    asst.enabled = true;
    asst.lark = { enabled: true, selectedProfiles: ["work"] };
    asst.spark = { enabled: true };
    st.topics = {
      root: { id: "root", conversationId: 1, title: "主对话", createdAt: 1_000, updatedAt: 1_000 },
      "topic-alpha": { id: "topic-alpha", conversationId: 1, projectId: "proj-alpha", title: "Alpha 项目", createdAt: 1_000, updatedAt: 1_000 },
    };
    st.conversationToTopic = { "1": "root" };
  }, BG);
  return { harness, close };
}

describe("P2-B Subconscious Tending: L0 Two-Phase Gate, L1 Bounded Pass, Counterexamples #3/#13 & 5-Gate Why", () => {
  it("never reassigns personal or unknown evidence to a topic, project or unmapped conversation", async () => {
    const { harness } = await openTestHarness();
    const incrementalEvidence = [undefined, " ", "topic:root", "topic:team", "project:proj-alpha", "topic:other"].map((scope, i) => ({
      id: String(i), sourceApp: "lark:work", scope, summary: `digest-${i}`, occurredAt: 1_000, watermark: `mark-${i}`,
    }));
    const assemble = (input: { topicId?: string; conversationId?: number; projectId?: string }) =>
      harness.commit((tx) => assembleBoundedWorkPackInTx(tx, { ...input, incrementalEvidence }), BG);
    const team = await assemble({ topicId: "team" });
    expect(team.validEvidenceIds).toEqual(["3"]);
    expect(team.candidateWatermarks).toEqual({ "lark:work": "mark-3" });
    const project = await assemble({ topicId: "topic-alpha" });
    expect(project.validEvidenceIds).toEqual(["4"]);
    expect((await assemble({ topicId: "root", projectId: "proj-alpha" })).validEvidenceIds).toEqual(["4"]);
    expect((await assemble({ conversationId: 777 })).validEvidenceIds).toEqual([]);
    const home = await assemble({ topicId: "root" });
    expect(home.validEvidenceIds).toEqual(["0", "1", "2"]);
    expect(home.incrementalEvidence.every((ev) => ev.scope === "topic:root")).toBe(true);
  });

  it("discards a personal idle request if the active home changes in the provider queue", async () => {
    const { harness } = await openTestHarness();
    await harness.commit((tx) => setSubconsciousRuntimeModeInTx(tx, "active"), BG);
    let sent = false;
    const result = await runL1SubconsciousTendingPass(harness, {
      topicId: "root", incrementalEvidence: [{ id: "d1", sourceApp: "lark:work", summary: "Private", occurredAt: 1_000 }],
      ambientModel: { completeZeroToolJson: async (req) => {
        await req.beforeSend?.();
        await harness.commit(async (tx) => { (await tx.doc(KuloStateDoc)).conversationToTopic!["1"] = "topic-alpha"; }, BG);
        await req.onWireSend?.();
        sent = true;
        return "{}";
      } },
    });
    expect(sent).toBe(false);
    expect(result.status).toBe("aborted_revoked");
  });

  it("L0 Stage -> Crash -> Restart -> Commit: preserves uncommitted changes across restart and makes 0 LLM calls when fingerprint is unchanged", async () => {
    const dir = useTempDir("kulo-p2-l0-stage-");
    const dbPath = path.join(dir, "durable.sqlite");
    const h1 = await openTestHarness(dbPath);

    const staged1 = await h1.harness.commit((tx) => stageL0GateInputsInTx(tx, {
      gateKey: "goal:g-quote",
      sources: [{ sourceApp: "lark:work", online: true, watermark: "cursor-101" }],
      evidenceDigests: ["ev-1:client asked for quote"],
      goalRevision: 1,
      now: 10_000,
    }), BG);
    expect(staged1.hasDelta).toBe(true);
    expect(staged1.shouldInvokeLlm).toBe(true);
    expect(staged1.coverage).toBe("complete");

    const snapBeforeCrash = await h1.harness.snapshot(SubconsciousTendingDoc, BG);
    expect(snapBeforeCrash?.gates["goal:g-quote"]?.committedFingerprint).toBeUndefined();
    expect(snapBeforeCrash?.gates["goal:g-quote"]?.staged?.gateInputsFingerprint).toBe(staged1.gateInputsFingerprint);

    // While in-flight lease is active (< 70_000), duplicate staging of identical fingerprint returns shouldInvokeLlm: false (P2-05)
    const inFlightDup = await h1.harness.commit((tx) => stageL0GateInputsInTx(tx, {
      gateKey: "goal:g-quote",
      sources: [{ sourceApp: "lark:work", online: true, watermark: "cursor-101" }],
      evidenceDigests: ["ev-1:client asked for quote"],
      goalRevision: 1,
      now: 12_000,
    }), BG);
    expect(inFlightDup.hasDelta).toBe(true);
    expect(inFlightDup.shouldInvokeLlm).toBe(false);
    expect(inFlightDup.inFlightLocked).toBe(true);

    // Simulate process crash before L1/Backstage confirms receipt on disk; after lease expires (75_000), recovery re-stages cleanly
    await h1.close();
    const h2 = await openTestHarness(dbPath);

    const restagedAfterRestart = await h2.harness.commit((tx) => stageL0GateInputsInTx(tx, {
      gateKey: "goal:g-quote",
      sources: [{ sourceApp: "lark:work", online: true, watermark: "cursor-101" }],
      evidenceDigests: ["ev-1:client asked for quote"],
      goalRevision: 1,
      now: 75_000,
    }), BG);
    expect(restagedAfterRestart.hasDelta).toBe(true);
    expect(restagedAfterRestart.shouldInvokeLlm).toBe(true);
    expect(restagedAfterRestart.gateInputsFingerprint).toBe(staged1.gateInputsFingerprint);

    // Mismatched fingerprint/stageId must NOT advance committed watermark
    const badCommit = await h2.harness.commit((tx) => commitL0GateWatermarkInTx(tx, {
      gateKey: "goal:g-quote",
      gateInputsFingerprint: "wrong-fp",
      acceptedBy: "l1",
      now: 75_500,
    }), BG);
    expect(badCommit).toEqual({ committed: false, reason: "fingerprint_mismatch" });

    // Downstream confirms acceptance -> watermark advances atomically
    const goodCommit = await h2.harness.commit((tx) => commitL0GateWatermarkInTx(tx, {
      gateKey: "goal:g-quote",
      stageId: restagedAfterRestart.stageId,
      gateInputsFingerprint: restagedAfterRestart.gateInputsFingerprint,
      acceptedBy: "l1",
      receiptRef: "rcpt-1",
      now: 76_000,
    }), BG);
    expect(goodCommit).toEqual({
      committed: true,
      committedFingerprint: staged1.gateInputsFingerprint,
      committedWatermarks: { "lark:work": "cursor-101" },
    });

    // Cold empty tick with zero inputs MUST also make 0 LLM calls!
    await h2.harness.commit((tx) => setSubconsciousRuntimeModeInTx(tx, "active"), BG);
    const completeZeroToolJson = vi.fn(async () => "{}");
    const coldIdleRes = await runL1SubconsciousTendingPass(h2.harness, {
      ambientModel: { completeZeroToolJson },
      gateKey: "topic:idle-empty",
      now: 77_000,
    });
    expect(coldIdleRes.status).toBe("noop_unchanged");
    expect(coldIdleRes.llmCalls).toBe(0);

    // Subsequent cycle with unchanged inputs MUST make strictly 0 LLM calls!
    const noopRes = await runL1SubconsciousTendingPass(h2.harness, {
      ambientModel: { completeZeroToolJson },
      gateKey: "goal:g-quote",
      sources: [{ sourceApp: "lark:work", online: true, watermark: "cursor-101" }],
      evidenceDigests: ["ev-1:client asked for quote"],
      goalRevision: 1,
      now: 78_000,
    });
    expect(noopRes.status).toBe("noop_unchanged");
    expect(noopRes.llmCalls).toBe(0);
    expect(completeZeroToolJson).toHaveBeenCalledTimes(0);
  });

  it("Explicit SignalCoverage & Coverage Honesty Guard: blocks absence/all-resolved assertions on partial/unavailable sources and enforces coverageGapNote", async () => {
    const { harness } = await openTestHarness();

    // Spark lacks full outbox proof by default -> partial with explicit gap note
    const sparkCov = assessSourceCoverage({ sourceApp: "spark-mail", driverId: "spark-mail", enabled: true, online: true });
    expect(sparkCov.coverage).toBe("partial");
    expect(sparkCov.coverageGapNote).toContain("Spark 缺少全量发件箱证明");

    // Offline or errored connector -> unavailable
    const offlineCov = assessSourceCoverage({ sourceApp: "lark:work", online: false, fetchError: "ECONNREFUSED" });
    expect(offlineCov.coverage).toBe("unavailable");
    expect(offlineCov.coverageGapNote).toContain("不可用");

    // Combined coverage
    const agg = aggregateSignalCoverage([
      assessSourceCoverage({ sourceApp: "lark:work", enabled: true, online: true }),
      sparkCov,
    ]);
    expect(agg.coverage).toBe("partial");
    expect(agg.coverageGapNote).toBeTruthy();

    // Direct coverage honesty validator checks
    expect(validateCoverageHonesty("对方尚未回复报价邮件", "partial")).toEqual({ ok: false, violation: "counterparty_no_reply_assertion" });
    expect(validateCoverageHonesty("用户还没发合同邮件", "unavailable")).toEqual({ ok: false, violation: "user_not_sent_assertion" });
    expect(validateCoverageHonesty("事项已全部解决", "partial")).toEqual({ ok: false, violation: "all_resolved_assertion" });
    expect(validateCoverageHonesty("对方尚未回复报价邮件", "complete")).toEqual({ ok: true });

    // End-to-end L1 pass with Spark partial coverage must reject dishonest assertions and attach coverageGapNote to valid conclusions
    const completeZeroToolJson = vi.fn(async () => JSON.stringify({
      extractedFacts: [
        { claim: "对方尚未回复邮件", epistemic: "inferred", evidenceRefs: ["ev-spark-1"], recordedAt: 20_000 },
        { claim: "你还没发正式报价单", epistemic: "inferred", evidenceRefs: ["ev-spark-1"], recordedAt: 20_000 },
        { claim: "事项已全部解决", epistemic: "inferred", evidenceRefs: ["ev-spark-1"], recordedAt: 20_000 },
        { claim: "客户来信询问 Q3 交付排期", epistemic: "inferred", evidenceRefs: ["ev-spark-1"], recordedAt: 20_000 },
      ],
      candidates: [
        { key: "bad-no-reply", title: "跟进提醒", summary: "对方还没回你的邮件，建议催一下", changesNextAction: true },
        { key: "honest-sched", title: "Q3 排期询问", summary: "客户来信确认 Q3 排期节点，今天下班前给初步时间表来得及", changesNextAction: true },
      ],
    }));

    await harness.commit((tx) => setSubconsciousRuntimeModeInTx(tx, "active"), BG);
    const res = await runL1SubconsciousTendingPass(harness, {
      ambientModel: { completeZeroToolJson },
      topicId: "root",
      sources: [{ sourceApp: "spark-mail", driverId: "spark-mail", watermark: "wm-spark-1" }],
      incrementalEvidence: [
        { id: "ev-spark-1", sourceApp: "spark-mail", summary: "客户邮件询问 Q3 排期", direction: "incoming", occurredAt: 19_500 },
      ],
      now: 20_000,
    });

    expect(res.status).toBe("completed");
    expect(res.coverage).toBe("partial");
    expect(res.coverageGapNote).toContain("Spark 缺少全量发件箱证明");
    expect(res.workPack?.coverageGapNote).toContain("Spark 缺少全量发件箱证明");
    expect(res.extractedFacts).toHaveLength(1);
    expect(res.extractedFacts[0]!.claim).toBe("客户来信询问 Q3 交付排期");
    expect(res.extractedFacts[0]!.coverageGapNote).toContain("Spark 缺少全量发件箱证明");
    expect(res.evaluatedCandidates).toHaveLength(1);
    expect(res.evaluatedCandidates[0]!.candidateKey).toBe("honest-sched");
    expect(res.evaluatedCandidates[0]!.coverageGapNote).toContain("Spark 缺少全量发件箱证明");
    expect(res.evaluatedCandidates[0]!.whyRecord.summary).toContain("Spark 缺少全量发件箱证明");
    expect(res.rejectedItems.filter((r) => r.reason.startsWith("coverage_honesty_violation"))).toHaveLength(4);
  });

  it("Bounded Work Pack & Quiet-Moment Pass: hard-excludes privateHealth, runs redact, filters forgottenForScope, and defers during active conversation", async () => {
    const { harness } = await openTestHarness();
    const now = 100_000;

    await harness.commit(async (tx) => {
      const personal = await tx.doc(PersonalityDoc);
      personal.forgottenTerms = [{ term: "ProjectSecretX", normalized: "projectsecretx", addedAt: 1_000 }];
      personal.forgottenPreferences = [
        { term: "AlphaOnlySecret", normalized: "alphaonlysecret", projectId: "proj-alpha", addedAt: 1_000 },
        { term: "OtherProjSecret", normalized: "otherprojsecret", projectId: "proj-beta", addedAt: 1_000 },
      ];
      await setSubconsciousRuntimeModeInTx(tx, "active");
      await createGoalInTx(tx, {
        id: "g-alpha", topicId: "topic-alpha", conversationId: 1, projectId: "proj-alpha",
        userWords: "推进供应商合同评审\n顺便忘掉 AlphaOnlySecret 历史背景",
        assistantDistillation: "跟进供应商合同评审与关键条款",
        stopCondition: "法务确认", deliveryTarget: "topic-alpha", now,
      });
    }, BG);

    // Quiet-Moment eligibility defers with 0 LLM calls when foreground is busy or user just spoke
    expect(evaluateQuietMomentEligibility({ now, isForegroundBusy: () => true }).eligible).toBe(false);
    expect(evaluateQuietMomentEligibility({ now, lastForegroundActivityAt: now - 10_000 }).eligible).toBe(false);
    const busyLlm = vi.fn(async () => "{}");
    const deferred = await runL1SubconsciousTendingPass(harness, {
      ambientModel: { completeZeroToolJson: busyLlm },
      goalId: "g-alpha",
      lastForegroundActivityAt: now - 5_000,
      now,
    });
    expect(deferred.status).toBe("deferred_quiet_moment");
    expect(deferred.llmCalls).toBe(0);
    expect(busyLlm).toHaveBeenCalledTimes(0);

    // Assemble bounded work pack and verify privacy/redaction/forgotten invariants
    const pack = await harness.commit((tx) => assembleBoundedWorkPackInTx(tx, {
      goalId: "g-alpha",
      topicId: "topic-alpha",
      redact: (s) => s.replaceAll("INTERNAL_TOKEN_99", "[REDACTED_CUSTOM]"),
      incrementalEvidence: [
        { id: "ev-h1", sourceApp: "apple-health", summary: "昨晚睡眠 6.2h 静息心率 58", occurredAt: now - 300 },
        { id: "ev-h2", sourceApp: "lark:work", summary: "健康同步 HRV 42ms", isPrivateHealth: true, occurredAt: now - 250 },
        { id: "ev-f1", sourceApp: "lark:work", summary: "讨论 ProjectSecretX 的排期", occurredAt: now - 200 },
        { id: "ev-f2", sourceApp: "lark:work", summary: "提到 AlphaOnlySecret 的备注", occurredAt: now - 180 },
        { id: "ev-ok", sourceApp: "lark:work", summary: "法务返回条款修改意见 INTERNAL_TOKEN_99 与 OtherProjSecret 正常可见", occurredAt: now - 100 },
      ].map((ev) => ({ ...ev, scope: "project:proj-alpha" })),
      now,
    }), BG);

    expect(pack.excludedPrivateHealthCount).toBe(2);
    expect(pack.filteredForgottenCount).toBeGreaterThanOrEqual(3);
    const serialized = JSON.stringify(pack);
    expect(serialized).not.toContain("睡眠");
    expect(serialized).not.toContain("HRV");
    expect(serialized).not.toContain("ProjectSecretX");
    expect(serialized).not.toContain("AlphaOnlySecret");
    expect(serialized).not.toContain("INTERNAL_TOKEN_99");
    expect(serialized).toContain("[REDACTED_CUSTOM]");
    expect(serialized).toContain("OtherProjSecret");
  });

  it("Counterexample #3 ('报价刚发了，附件明天补'): hard-blocks L1 from marking commitments/situations fulfilled/resolved, preserves open remainder, and holds watermark for Backstage when requested", async () => {
    const { harness } = await openTestHarness();
    const now = 200_000;

    const { commitmentId, situationId } = await harness.commit(async (tx) => {
      const asst = await tx.doc(AssistantDoc);
      const card = upsertAssistantCardInDoc(asst, {
        situationId: "sit-quote-1", situationKey: "lark:work:chat-sales",
        kind: "alert", sourceApp: "lark:work", sourceLabel: "飞书",
        title: "客户索要报价单与资质附件", summary: "请今天发送报价单及全套资质附件",
        incomingMessageIds: ["msg-quote-req"], now: now - 10_000,
      });
      const c = await recordWorkCommitmentInTx(tx, {
        id: "commit-quote-1", topicId: "root", conversationId: 1,
        actor: "user", summary: "向客户发送报价单与资质附件",
        epistemic: "confirmed", evidenceRefs: ["msg-quote-req"], recordedAt: now - 10_000, now: now - 10_000,
      });
      await setSubconsciousRuntimeModeInTx(tx, "active");
      return { commitmentId: c.id, situationId: card.situationId };
    }, BG);

    // L1 tries to illegally resolve both commitment & situation AND proposes partial progress
    const completeZeroToolJson = vi.fn(async () => JSON.stringify({
      resolvedCommitmentIds: [commitmentId],
      resolvedSituationIds: [situationId],
      markResolved: true,
      partialProposals: [
        {
          id: "part-quote-att",
          targetCommitmentId: commitmentId,
          targetSituationId: situationId,
          status: "fulfilled",
          markResolved: true,
          completedSummary: "用户已发送主体报价单",
          remainingOpenSummary: "资质附件承诺明天补发，仍需保持跟进",
          evidenceRefs: ["ev-user-reply-1"],
          requiresBackstageReview: true,
        },
      ],
    }));

    const res = await runL1SubconsciousTendingPass(harness, {
      ambientModel: { completeZeroToolJson },
      topicId: "root",
      deferWatermarkCommitToBackstage: true,
      incrementalEvidence: [
        {
          id: "ev-user-reply-1", sourceApp: "lark:work", direction: "outgoing", isUserWords: true,
          summary: "报价刚发了，附件明天补", occurredAt: now - 1_000, watermark: "wm-lark-202",
        },
      ],
      now,
    });

    expect(res.status).toBe("completed");
    // Direct resolution attempts were caught and blocked
    expect(res.rejectedItems.filter((r) => r.kind === "direct_resolution").length).toBeGreaterThanOrEqual(4);
    // Partial proposal recorded cleanly with open obligation preserved
    expect(res.partialProposals).toHaveLength(1);
    expect(res.partialProposals[0]).toMatchObject({
      id: "part-quote-att",
      targetCommitmentId: commitmentId,
      targetSituationId: situationId,
      completedSummary: "用户已发送主体报价单",
      remainingOpenSummary: "资质附件承诺明天补发，仍需保持跟进",
      keepObligationOpen: true,
      requiresBackstageReview: true,
      evidenceRefs: ["ev-user-reply-1"],
    });

    // Verify durable state: commitment MUST still be `owed`, situation MUST still be `open`!
    const [continuitySnap, asstSnap, tendingSnap] = await Promise.all([
      harness.snapshot(WorkContinuityDoc, BG),
      harness.snapshot(AssistantDoc, BG),
      harness.snapshot(SubconsciousTendingDoc, BG),
    ]);
    expect(continuitySnap?.commitments[commitmentId]?.status).toBe("owed");
    expect(asstSnap?.situations[situationId]?.status).toBe("open");
    expect(tendingSnap?.partialProposals["part-quote-att"]?.keepObligationOpen).toBe(true);
    // Because deferWatermarkCommitToBackstage=true and proposal requires Backstage review, watermark remains staged until Backstage commits
    expect(res.watermarkCommitted).toBe(false);
    expect(tendingSnap?.gates["topic:root"]?.committedFingerprint).toBeUndefined();

    const backstageCommit = await harness.commit((tx) => commitL0GateWatermarkInTx(tx, {
      gateKey: "topic:root",
      stageId: res.stageId,
      gateInputsFingerprint: res.gateInputsFingerprint!,
      acceptedBy: "backstage",
      now: now + 500,
    }), BG);
    expect(backstageCommit.committed).toBe(true);
  });

  it("Epistemic tags, forbidden side effects & challenged DecisionBasis: enforces confirmed vs inferred evidence rules, blocks cross-boundary mutations, and marks contradicted DecisionBasis as challenged", async () => {
    const { harness } = await openTestHarness();
    const now = 300_000;

    const basisId = await harness.commit(async (tx) => {
      await setSubconsciousRuntimeModeInTx(tx, "active");
      const b = await recordDecisionBasisInTx(tx, {
        id: "basis-cloud-mig",
        topicId: "root",
        conversationId: 1,
        claim: "建议本周五直接全量切换新网关",
        assumptions: ["压测延迟低于 50ms", "支付回调零丢包"],
        evidenceRefs: ["bench-v1"],
        now: now - 50_000,
      });
      return b.id;
    }, BG);

    const completeZeroToolJson = vi.fn(async () => JSON.stringify({
      // Forbidden side effects that L1 must never accept or execute
      personalityEvaluation: "用户具有明显的焦虑型完美主义人格倾向",
      relationshipPatch: "# 篡改关系文档",
      externalDrafts: [{ driverId: "lark-cli", body: "擅自代发对外消息" }],
      newSchedules: [{ cron: "0 9 * * *", title: "擅自新建定时任务" }],
      extractedFacts: [
        // Valid confirmed: cites user outgoing words evidence
        { id: "f-ok-conf", claim: "用户明确要求周五暂停全量切换", epistemic: "confirmed", evidenceRefs: ["ev-user-1"] },
        // Invalid confirmed: cites incoming third-party message, NOT user words -> REJECT
        { id: "f-bad-conf", claim: "用户已同意延期两周", epistemic: "confirmed", evidenceRefs: ["ev-incoming-1"] },
        // Valid inferred: non-empty valid evidenceRefs + positive recordedAt
        { id: "f-ok-inf", claim: "新网关晚高峰出现支付回调超时", epistemic: "inferred", evidenceRefs: ["ev-incoming-1"], recordedAt: now - 500 },
        // Invalid inferred #1: missing recordedAt -> REJECT
        { id: "f-bad-inf-no-ts", claim: "可能是连接池耗尽", epistemic: "inferred", evidenceRefs: ["ev-incoming-1"] },
        // Invalid inferred #2: empty evidenceRefs -> REJECT
        { id: "f-bad-inf-no-ref", claim: "下周流量会翻倍", epistemic: "inferred", evidenceRefs: [], recordedAt: now - 500 },
        // Forbidden psychological evaluation disguised as fact -> REJECT
        { id: "f-bad-psych", claim: "用户呈现出讨好型人格特征", epistemic: "confirmed", evidenceRefs: ["ev-user-1"] },
      ],
      challengedDecisions: [
        {
          decisionBasisId: basisId,
          reason: "晚高峰压测出现 3.2% 支付回调丢包，推翻“支付回调零丢包”前提假设",
          evidenceRefs: ["ev-incoming-1"],
        },
      ],
    }));

    const beforePersonality = await harness.snapshot(PersonalityDoc, BG);
    const res = await runL1SubconsciousTendingPass(harness, {
      ambientModel: { completeZeroToolJson },
      topicId: "root",
      incrementalEvidence: [
        { id: "ev-user-1", sourceApp: "lark:work", direction: "outgoing", isUserWords: true, summary: "周五先暂停全量切换", occurredAt: now - 1_000 },
        { id: "ev-incoming-1", sourceApp: "lark:work", direction: "incoming", summary: "压测报告：支付回调丢包率 3.2%，P99 190ms", occurredAt: now - 600 },
      ],
      now,
    });

    expect(res.status).toBe("completed");
    expect(res.extractedFacts.map((f) => f.id)).toEqual(["f-ok-conf", "f-ok-inf"]);
    expect(res.rejectedItems.map((r) => r.reason)).toEqual(expect.arrayContaining([
      "forbidden_personality_evaluation",
      "forbidden_personality_mutation",
      "forbidden_external_draft_submission",
      "forbidden_schedule_creation",
      "confirmed_requires_user_words_evidence",
      "inferred_missing_evidence_or_timestamp",
    ]));

    // PersonalityDoc, AssistantDoc confirmation cards, and checkBacks must remain 100% untouched
    const [afterPersonality, afterContinuity, afterAsst] = await Promise.all([
      harness.snapshot(PersonalityDoc, BG),
      harness.snapshot(WorkContinuityDoc, BG),
      harness.snapshot(AssistantDoc, BG),
    ]);
    expect(afterPersonality).toEqual(beforePersonality);
    expect(afterAsst?.items ?? []).toHaveLength(0);
    expect(Object.keys(afterContinuity?.checkBacks ?? {})).toHaveLength(0);

    // Active DecisionBasisRecord was marked `challenged` and emitted a review candidate
    expect(afterContinuity?.decisionBases[basisId]?.status).toBe("challenged");
    expect(res.challengedDecisionBases).toHaveLength(1);
    expect(res.evaluatedCandidates).toHaveLength(1);
    expect(res.evaluatedCandidates[0]!.whyRecord.evidenceChain.challengedDecisionBasisId).toBe(basisId);
  });

  it("Counterexample #13: immediately discards in-flight L1 results with zero persistence and zero handoff when connector auth is revoked or Goal is cancelled mid-inference", async () => {
    const { harness } = await openTestHarness();
    const now = 400_000;

    const { goalId, basisId } = await harness.commit(async (tx) => {
      const g = await createGoalInTx(tx, {
        id: "g-inflight-1", topicId: "root", conversationId: 1,
        userWords: "盯紧合作方合同回传", assistantDistillation: "跟进合作方合同回传",
        stopCondition: "收到签署版", deliveryTarget: "root", now: now - 20_000,
      });
      const b = await recordDecisionBasisInTx(tx, {
        id: "basis-inflight-1", goalId: g.id, topicId: "root", conversationId: 1,
        claim: "预计周三前可完成签署", assumptions: ["法务无异议"], evidenceRefs: ["init"], now: now - 20_000,
      });
      await setSubconsciousRuntimeModeInTx(tx, "active");
      return { goalId: g.id, basisId: b.id };
    }, BG);

    const payload = JSON.stringify({
      extractedFacts: [{ id: "f-leak", claim: "合作方要求重审违约金条款", epistemic: "inferred", evidenceRefs: ["ev-1"], recordedAt: now }],
      partialProposals: [{ id: "p-leak", completedSummary: "初稿已看", remainingOpenSummary: "违约金待谈", evidenceRefs: ["ev-1"] }],
      challengedDecisions: [{ decisionBasisId: basisId, reason: "法务提出异议", evidenceRefs: ["ev-1"] }],
      candidates: [{ key: "cand-leak", title: "合同受阻", summary: "合作方法务提出违约金异议", changesNextAction: true, timelyNow: true }],
    });

    // Sub-case A: Mid-flight connector revocation (user disables Lark / bumps providerEpoch while L1 model is running)
    const revokeConnectorMidFlight = vi.fn(async () => {
      await harness.commit(async (tx) => {
        const asst = await tx.doc(AssistantDoc);
        asst.lark = { enabled: false, selectedProfiles: [] };
        asst.providerEpochs = { ...(asst.providerEpochs ?? {}), "lark:work": 2 };
      }, BG);
      return payload;
    });

    const revokedRes = await runL1SubconsciousTendingPass(harness, {
      ambientModel: { completeZeroToolJson: revokeConnectorMidFlight },
      goalId,
      executeHandoff: true,
      incrementalEvidence: [{ id: "ev-1", sourceApp: "lark:work", summary: "合作方法务提出异议", occurredAt: now - 500, watermark: "wm-1" }],
      now,
    });

    expect(revokedRes.status).toBe("aborted_revoked");
    expect(revokedRes.discardedInFlight).toBe(true);
    expect(revokedRes.extractedFacts).toHaveLength(0);

    // Re-enable connector, then test Sub-case B: Mid-flight Goal cancellation
    await harness.commit(async (tx) => {
      const asst = await tx.doc(AssistantDoc);
      asst.lark = { enabled: true, selectedProfiles: ["work"] };
    }, BG);

    const cancelGoalMidFlight = vi.fn(async () => {
      await harness.commit((tx) => updateGoalStatusInTx(tx, { goalId, status: "cancelled", now: now + 100 }), BG);
      return payload;
    });

    const cancelledRes = await runL1SubconsciousTendingPass(harness, {
      ambientModel: { completeZeroToolJson: cancelGoalMidFlight },
      goalId,
      executeHandoff: true,
      incrementalEvidence: [{ id: "ev-1", sourceApp: "lark:work", summary: "合作方法务提出异议", occurredAt: now - 500, watermark: "wm-2" }],
      now: now + 200,
    });

    expect(cancelledRes.status).toBe("aborted_revoked");
    expect(cancelledRes.reason).toBe("goal_cancelled");
    expect(cancelledRes.discardedInFlight).toBe(true);

    // Verify ZERO persistence and ZERO handoff across all durable docs!
    const [tendingSnap, continuitySnap, deliverySnap, handoffSnap] = await Promise.all([
      harness.snapshot(SubconsciousTendingDoc, BG),
      harness.snapshot(WorkContinuityDoc, BG),
      harness.snapshot(ProactiveDeliveryDoc, BG),
      harness.snapshot(WorkHandoffDoc, BG),
    ]);
    expect(Object.keys(tendingSnap?.partialProposals ?? {})).toHaveLength(0);
    expect(Object.keys(tendingSnap?.whyRecords ?? {})).toHaveLength(0);
    expect(tendingSnap?.gates[`goal:${goalId}`]).toBeUndefined();
    expect(continuitySnap?.decisionBases[basisId]?.status).toBe("active");
    expect(Object.keys(deliverySnap?.records ?? {})).toHaveLength(0);
    expect(deliverySnap?.attachNext ?? {}).toEqual({});
    expect(handoffSnap?.maintenanceLog ?? []).toHaveLength(0);
  });

  it("Unrequested 5-Gate + Daily Usage + Shadow/Active + Blocker Once + Dual-Chain `why` traceability", async () => {
    const { harness } = await openTestHarness();
    // 2026-12-25 10:00 UTC
    const dayTs = Date.UTC(2026, 11, 25, 10, 0, 0);

    await harness.commit(async (tx) => {
      await executeWorkHandoffInTx(tx, {
        disposition: "record", key: "digested-cand-1", summary: "已在维护日志消化", now: dayTs - 5_000,
      });
    }, BG);

    // 1. Shadow mode (default): records 3-base telemetry & hit decision without disturbing user
    const shadowHit = await harness.commit((tx) => evaluateUnrequestedDeliveryGateInTx(tx, {
      key: "shadow-hit-1", topicId: "root", title: "航班值机开放提醒",
      summary: "下午 16:00 航班现已开放选座，现在选靠窗位还来得及",
      worthMentioningReason: "距离起飞 6 小时，选座窗口刚开启",
      evidenceRefs: ["ev-flight-1"], coverage: "complete",
      changesNextAction: true, timelyNow: true, executeHandoff: true,
      telemetry: { backend: "acp:antigravity", modelId: "gemini-4-neon", coldStart: true, latencyMs: 840, totalTokens: 610, costUSD: 0.0012 },
      now: dayTs,
    }), BG);
    expect(shadowHit.mode).toBe("shadow");
    expect(shadowHit.allowedByGates).toBe(true);
    expect(shadowHit.shadowIntercepted).toBe(true);
    expect(shadowHit.disturbedUser).toBe(false);
    expect(shadowHit.wouldDisposition).toBe("deliver");
    expect(shadowHit.finalDisposition).toBe("record");
    expect(shadowHit.handoffResult).toBeUndefined();

    await harness.commit((tx) => evaluateUnrequestedDeliveryGateInTx(tx, {
      key: "shadow-pi-2", topicId: "root", title: "无需打扰的低优先级动态",
      summary: "构建缓存命中率 94%", changesNextAction: false,
      telemetry: { backend: "acp:pi", modelId: "claude-sonnet-4", coldStart: false, latencyMs: 420, totalTokens: 320, costUSD: 0.0008 },
      now: dayTs + 1_000,
    }), BG);

    const cal = summarizeShadowCalibration(await harness.snapshot(SubconsciousTendingDoc, BG));
    expect(cal.totalRuns).toBe(2);
    expect(cal.wouldDeliverCount).toBe(1);
    expect(cal.byBackend["acp:antigravity"]).toMatchObject({ runs: 1, coldRuns: 1, avgLatencyMs: 840, totalTokens: 610 });
    expect(cal.byBackend["acp:pi"]).toMatchObject({ runs: 1, coldRuns: 0, avgLatencyMs: 420, totalTokens: 320 });

    // 2. Switch to Active mode and verify each of the 5 Unrequested gates
    await harness.commit((tx) => setSubconsciousRuntimeModeInTx(tx, "active"), BG);

    // Gate 1 fail: does not change next action
    const g1Fail = await harness.commit((tx) => evaluateUnrequestedDeliveryGateInTx(tx, {
      key: "g1-fail", title: "普通群聊动态", summary: "同事发了一个表情包", changesNextAction: false, timelyNow: true, now: dayTs + 2_000,
    }), BG);
    expect(g1Fail.allowedByGates).toBe(false);
    expect(g1Fail.suppressionReason).toBe("no_action_change");

    // Gate 2 fail: deadline already passed
    const g2Fail = await harness.commit((tx) => evaluateUnrequestedDeliveryGateInTx(tx, {
      key: "g2-fail", title: "报名截止", summary: "早鸟票昨晚已截止", changesNextAction: true, deadlineAt: dayTs - 60_000, now: dayTs + 2_000,
    }), BG);
    expect(g2Fail.allowedByGates).toBe(false);
    expect(g2Fail.suppressionReason).toBe("too_late_or_untimely");

    // Gate 3 fail: already digested in maintenanceLog
    const g3Fail = await harness.commit((tx) => evaluateUnrequestedDeliveryGateInTx(tx, {
      key: "digested-cand-1", title: "旧维护项", summary: "已处理过", changesNextAction: true, timelyNow: true, now: dayTs + 2_000,
    }), BG);
    expect(g3Fail.allowedByGates).toBe(false);
    expect(g3Fail.suppressionReason).toBe("already_in_maintenance_log");

    // Gate 4 fail: lock-screen privacy leak (OTP code)
    const g4Fail = await harness.commit((tx) => evaluateUnrequestedDeliveryGateInTx(tx, {
      key: "g4-otp", title: "登录通知", summary: "您的动态验证码为 482910，请勿泄露", changesNextAction: true, timelyNow: true, now: dayTs + 2_000,
    }), BG);
    expect(g4Fail.allowedByGates).toBe(false);
    expect(g4Fail.suppressionReason).toBe("lock_screen_privacy_risk");

    // Gate 5 fail: proactive-preferences.md muted topic
    const g5Fail = await harness.commit((tx) => evaluateUnrequestedDeliveryGateInTx(tx, {
      key: "g5-muted", title: "营销周报提醒", summary: "本周广告投放数据已更新",
      proactivePreferencesText: "- 关于「广告投放」以后别再主动提醒我",
      changesNextAction: true, timelyNow: true, now: dayTs + 2_000,
    }), BG);
    expect(g5Fail.allowedByGates).toBe(false);
    expect(g5Fail.suppressionReason).toContain("muted_topic");

    // 3. Blocker single-prompt dedupe (`blockerPromptedByKey`) + counting only confirmed public messages
    const appendPub = async (text: string, ts: number) =>
      harness.commit(async (tx) => {
        const entry = await tx.appendEntry(ContentPublicationEntry, 1 as ConversationId, {
          data: { parts: [{ partId: `p-${ts}`, type: "markdown", text }], fallbackText: text, createdAt: ts } as never,
        });
        return `pub:1:${Number(entry.id)}`;
      }, BG);

    const blk1PubRef = await appendPub("缺少 staging 数据库只读密钥，是否先暂停自动巡检？", dayTs + 5_000);
    const blk1 = await harness.commit((tx) => evaluateUnrequestedDeliveryGateInTx(tx, {
      key: "blk-run-1", title: "测试库凭证阻塞", summary: "缺少 staging 数据库只读密钥，是否先暂停自动巡检？",
      worthMentioningReason: "连续受阻于 staging 凭证缺失，需你决定是否暂停",
      evidenceRefs: ["ev-blk-1"], coverage: "partial", coverageGapNote: "远端集群状态页暂不可达",
      blockerKey: "blocker:staging-db-key", asksToPauseBlocker: true, publicationRef: blk1PubRef,
      changesNextAction: true, timelyNow: true, executeHandoff: true, now: dayTs + 5_000,
    }), BG);
    expect(blk1.allowedByGates).toBe(true);
    expect(blk1.disturbedUser).toBe(true);
    expect(blk1.finalDisposition).toBe("deliver");
    expect(blk1.handoffResult?.deliveryRecord?.key).toBeTruthy();

    // Same blocker on next run -> suppressed! Does not nag user again to pause
    const blk2 = await harness.commit((tx) => evaluateUnrequestedDeliveryGateInTx(tx, {
      key: "blk-run-2", title: "测试库凭证仍阻塞", summary: "缺少 staging 数据库只读密钥，是否暂停？",
      blockerKey: "blocker:staging-db-key", asksToPauseBlocker: true,
      changesNextAction: true, timelyNow: true, executeHandoff: true, now: dayTs + 10_000,
    }), BG);
    expect(blk2.allowedByGates).toBe(false);
    expect(blk2.suppressionReason).toBe("blocker_pause_already_prompted");

    // 2nd normal unrequested delivery succeeds & confirms public publication
    const norm2 = await harness.commit((tx) => evaluateUnrequestedDeliveryGateInTx(tx, {
      key: "norm-2", title: "评审材料已齐备", summary: "下午架构评审的 3 份对比报告已整理好",
      changesNextAction: true, timelyNow: true, executeHandoff: true, now: dayTs + 15_000,
    }), BG);
    const norm2PubRef = await appendPub("下午架构评审的 3 份对比报告已整理好", dayTs + 15_000);
    const norm2Confirmed = await harness.commit((tx) =>
      confirmUnrequestedPublicationQuotaInTx(tx, { candidateKey: "norm-2", publicationRef: norm2PubRef, now: dayTs + 15_000 }), BG);
    expect(norm2Confirmed).toBe(true);
    expect(norm2.disturbedUser).toBe(true);

    // A distinct third message is still eligible.
    const norm3 = await harness.commit((tx) => evaluateUnrequestedDeliveryGateInTx(tx, {
      key: "norm-3", title: "第 3 条普通提醒", summary: "评审会开始前记得带上原型机",
      changesNextAction: true, timelyNow: true, executeHandoff: true, now: dayTs + 20_000,
    }), BG);
    expect(norm3.allowedByGates).toBe(true);
    expect(norm3.whyRecord.deliveryChain.quotaSnapshot?.usedBefore).toBe(2);

    // Time-sensitive publication counts are tracked independently.
    for (let i = 1; i <= 3; i++) {
      const pubRef = await appendPub(`15 分钟内需确认变更 #${i}`, dayTs + 20_000 + i * 1_000);
      const tsOk = await harness.commit((tx) => evaluateUnrequestedDeliveryGateInTx(tx, {
        key: `ts-${i}`, title: `紧急窗口 #${i}`, summary: `15 分钟内需确认变更 #${i}`,
        publicationRef: pubRef, changesNextAction: true, timelyNow: true, timeSensitive: true,
        executeHandoff: true, now: dayTs + 20_000 + i * 1_000,
      }), BG);
      expect(tsOk.disturbedUser).toBe(true);
    }
    const ts4 = await harness.commit((tx) => evaluateUnrequestedDeliveryGateInTx(tx, {
      key: "ts-4", title: "第 4 条时效提醒", summary: "车次调整，原车票还可以改签",
      changesNextAction: true, timelyNow: true, timeSensitive: true, executeHandoff: true, now: dayTs + 25_000,
    }), BG);
    expect(ts4.allowedByGates).toBe(true);
    expect(ts4.whyRecord.deliveryChain.quotaSnapshot?.usedBefore).toBe(3);

    // `requested` track backed by a real live AssistantWatchRule has independent accounting.
    const reqExempt = await harness.commit(async (tx) => {
      const asst = await tx.doc(AssistantDoc);
      const watchRule = createWatchRuleInDoc(asst, {
        label: "盯 PR #512 合并", mode: "continuous", apps: ["lark"], keywords: ["PR #512"], targetTopicId: "root",
      }, dayTs);
      return evaluateUnrequestedDeliveryGateInTx(tx, {
        key: "req-watch-1", track: "requested", matchedRuleIds: [watchRule.id],
        title: "你盯的 PR 已合并", summary: "PR #512 刚刚完成合并",
        evidenceRefs: [`watch:${watchRule.id}`], executeHandoff: true, now: dayTs + 30_000,
      });
    }, BG);
    expect(reqExempt.allowedByGates).toBe(true);
    expect(reqExempt.disturbedUser).toBe(true);
    expect(reqExempt.whyRecord.deliveryChain.quotaSnapshot?.exempt).toBe(true);

    // Active `attach_next` enqueues private attach item without consuming `deliver` disturbance
    const attachOk = await harness.commit((tx) => evaluateUnrequestedDeliveryGateInTx(tx, {
      key: "attach-1", title: "顺带补充资料", summary: "上次聊到的基准测试脚本已更新到 v2",
      changesNextAction: true, timelyNow: true, preferredDisposition: "attach_next", executeHandoff: true, now: dayTs + 35_000,
    }), BG);
    expect(attachOk.finalDisposition).toBe("attach_next");
    expect(attachOk.handoffResult?.attachedItem?.summary).toContain("基准测试脚本已更新到 v2");

    // Clearing resolved blocker allows future fresh prompt
    expect(await harness.commit((tx) => clearBlockerPromptedInTx(tx, "blocker:staging-db-key"), BG)).toBe(true);

    // 4. Dual-chain `why` explanation (`explainProactiveWhyInTx`)
    const whyFound = await harness.commit((tx) => explainProactiveWhyInTx(tx, {
      deliveryKey: blk1.handoffResult!.deliveryRecord!.key,
    }), BG);
    expect(whyFound.found).toBe(true);
    expect(whyFound.explanationText).toContain("连续受阻于 staging 凭证缺失");
    expect(whyFound.explanationText).toContain("远端集群状态页暂不可达");
    expect(whyFound.explanationText).not.toMatch(/SubconsciousTendingDoc|ProactiveDeliveryDoc|blockerPromptedByKey/);
    expect(whyFound.record?.deliveryChain.gates.length).toBeGreaterThanOrEqual(6);

    const whyMissing = await harness.commit((tx) => explainProactiveWhyInTx(tx, {
      candidateKey: "non-existent-key",
    }), BG);
    expect(whyMissing.found).toBe(false);
    expect(whyMissing.explanationText).toContain("不做猜测解释");
  });

  it("Right-rail noise reduction (`filterRightRailCandidates`): drops routine fyi, collapses duplicate fallbacks, and preserves decisions, critical security/faults, and auth failures", () => {
    const now = 500_000;
    const mkCard = (overrides: Partial<AssistantItemView> & Pick<AssistantItemView, "id" | "kind" | "title" | "summary">): AssistantItemView => ({
      revision: 1, situationId: `sit-${overrides.id}`, sourceApp: "lark:work", sourceLabel: "飞书",
      createdAt: now - 5_000, updatedAt: now - 1_000, ...overrides,
    });

    const cards: AssistantItemView[] = [
      mkCard({ id: "fyi-chat-1", kind: "fyi", title: "茶水间群聊", summary: "大家在讨论下午茶点什么" }),
      mkCard({ id: "fyi-chat-2", kind: "fyi", title: "订阅号推送", summary: "每周行业资讯汇总" }),
      mkCard({ id: "fyi-expired", kind: "alert", sourceApp: "home-assistant", title: "旧门磁告警", summary: "已过期", expiresAt: now - 1 }),
      mkCard({
        id: "dec-1", kind: "decision", title: "确认发送飞书回复", summary: "向法务群发送合同确认函",
        pendingAction: {
          actionId: "act-1", kind: "lark_send_reply", label: "发送", targetLabel: "法务群",
          previewText: "确认无误", driverId: "lark-cli", operation: "reply", params: {},
        },
      }),
      mkCard({
        id: "dec-2", kind: "decision", situationId: "sit-dec-1", title: "确认创建 Spark 草稿", summary: "给客户发正式报价",
        pendingAction: {
          actionId: "act-2", kind: "spark_create_draft", label: "创建草稿", targetLabel: "client@example.com",
          previewText: "报价正文", driverId: "spark-mail", operation: "create_draft", params: {},
        },
      }),
      mkCard({ id: "ha-sec", kind: "alert", sourceApp: "home-assistant", sourceLabel: "Home Assistant", title: "前门异常开启", summary: "离家模式下前门打开超过 3 分钟" }),
      mkCard({ id: "auth-1", kind: "fyi", situationId: "sit-lark-auth", title: "飞书鉴权已失效", summary: "请重新登录飞书账号", updatedAt: now - 3_000 }),
      mkCard({ id: "auth-2-newer", kind: "fyi", situationId: "sit-lark-auth", title: "飞书鉴权已失效", summary: "Token 已过期，请重新授权", revision: 2, updatedAt: now - 500 }),
      mkCard({ id: "fb-1", kind: "fyi", situationId: "sit-fb", title: "新消息未分析兜底", summary: "后台模型不可用，待人工核对原消息", updatedAt: now - 4_000 }),
      mkCard({ id: "fb-2-newer", kind: "fyi", situationId: "sit-fb", title: "新消息未分析兜底", summary: "后台模型不可用，最新消息兜底", revision: 3, updatedAt: now - 200 }),
    ];

    const kept = filterRightRailCandidates(cards, { now });
    expect(kept.map((c) => c.id)).toEqual([
      "dec-1",
      "dec-2",
      "ha-sec",
      "fb-2-newer",
      "auth-2-newer",
    ]);
  });

  it("Counterexample #9 & retroactive forgotten-term scrubbing on `why`: L1 failure/timeout never commits watermark or extinguishes owed obligations, and explainProactiveWhyInTx scrubs later-forgotten terms", async () => {
    const { harness } = await openTestHarness();
    const now = Date.UTC(2026, 11, 25, 14, 0, 0);

    const commitment = await harness.commit(async (tx) => {
      await setSubconsciousRuntimeModeInTx(tx, "active");
      return recordWorkCommitmentInTx(tx, {
        id: "commit-owed-9", topicId: "topic-alpha", conversationId: 1, projectId: "proj-alpha",
        actor: "kulo", summary: "跟进敏感代号 RetroForgotToken 的测试报告",
        epistemic: "confirmed", evidenceRefs: ["user-1"], recordedAt: now - 5_000, now: now - 5_000,
      });
    }, BG);

    // 1. L1 inference timeout / crash -> status === "failed", watermark stays uncommitted, owed obligation remains intact
    const timeoutModel = vi.fn(async () => { throw new Error("local_model_timeout"); });
    const failRes = await runL1SubconsciousTendingPass(harness, {
      ambientModel: { completeZeroToolJson: timeoutModel },
      topicId: "topic-alpha",
      incrementalEvidence: [{ id: "ev-9", scope: "project:proj-alpha", sourceApp: "lark:work", summary: "新报告进展", occurredAt: now - 100, watermark: "wm-fail-1" }],
      now,
    });
    expect(failRes.status).toBe("failed");
    expect(failRes.watermarkCommitted).toBeUndefined();
    const [tendingAfterFail, contAfterFail] = await Promise.all([
      harness.snapshot(SubconsciousTendingDoc, BG),
      harness.snapshot(WorkContinuityDoc, BG),
    ]);
    expect(tendingAfterFail?.gates["topic:topic-alpha"]?.committedFingerprint).toBeUndefined();
    expect(contAfterFail?.commitments[commitment.id]?.status).toBe("owed");

    // 2. Record a valid why trace, then add a retroactive forgotten term and verify explainProactiveWhyInTx never leaks it
    await harness.commit((tx) => evaluateUnrequestedDeliveryGateInTx(tx, {
      key: "retro-why-1", topicId: "topic-alpha", projectId: "proj-alpha",
      title: "RetroForgotToken 测试通过",
      summary: "关于 RetroForgotToken 的回归已通过",
      worthMentioningReason: "RetroForgotToken 回归通过，可进入下一步验收",
      evidenceRefs: ["ev-9"], changesNextAction: true, timelyNow: true, now: now + 1_000,
    }), BG);

    // Cross-project query must not leak project-scoped why trace
    const wrongProj = await harness.commit((tx) => explainProactiveWhyInTx(tx, {
      candidateKey: "retro-why-1", projectId: "proj-other",
    }), BG);
    expect(wrongProj.found).toBe(false);

    // User subsequently forgets "RetroForgotToken"
    await harness.commit(async (tx) => {
      const p = await tx.doc(PersonalityDoc);
      p.forgottenTerms = [{ term: "RetroForgotToken", normalized: "retroforgottoken", addedAt: now + 2_000 }];
    }, BG);

    const scrubbedWhy = await harness.commit((tx) => explainProactiveWhyInTx(tx, {
      candidateKey: "retro-why-1", projectId: "proj-alpha",
    }), BG);
    expect(scrubbedWhy.found).toBe(true);
    expect(scrubbedWhy.explanationText).not.toContain("RetroForgotToken");
    expect(JSON.stringify(scrubbedWhy.record)).not.toContain("RetroForgotToken");

    // Quiet Hours suppression on Gate 5 for unrequested candidate
    await harness.commit(async (tx) => {
      const asst = await tx.doc(AssistantDoc);
      setQuietHoursInDoc(asst, { enabled: true, start: "22:00", end: "08:00", timezone: "UTC" });
    }, BG);
    const nightDecision = await harness.commit((tx) => evaluateUnrequestedDeliveryGateInTx(tx, {
      key: "night-unreq-1", topicId: "root", title: "夜间自发提示", summary: "可明天再看的优化建议",
      changesNextAction: true, timelyNow: true, now: Date.UTC(2026, 11, 25, 23, 30, 0),
    }), BG);
    expect(nightDecision.allowedByGates).toBe(false);
    expect(nightDecision.suppressionReason).toBe("quiet_hours");
  });

  it("Gate 3 R5 #4B (P2-02 L1): excludes disabled/muted historical situations, reminders, commitments & maintenance notes, filters all fields for forgottenTerms, and degrades SignalCoverage when diagnostics are missing or sources disabled", async () => {
    const { harness } = await openTestHarness();
    const now = 600_000;

    await harness.commit(async (tx) => {
      const [asst, personal, handoff] = await Promise.all([
        tx.doc(AssistantDoc), tx.doc(PersonalityDoc), tx.doc(WorkHandoffDoc),
      ]);
      // Disable spark, mute lark:muted-team, keep lark:work active
      asst.spark = { enabled: false };
      asst.lark = { enabled: true, selectedProfiles: ["work", "muted-team"] };
      asst.mutedApps = ["lark:muted-team"];
      personal.forgottenTerms = [{ term: "ShadowTombstone77", normalized: "shadowtombstone77", addedAt: 1_000 }];

      upsertAssistantCardInDoc(asst, {
        situationId: "sit-disabled-spark", situationKey: "spark:disabled-1", kind: "alert",
        sourceApp: "spark-mail", sourceLabel: "Spark", title: "已停用邮箱的未决事项绝不可进入 L1",
        summary: "已停用渠道内容", now: now - 5_000,
      });
      upsertAssistantCardInDoc(asst, {
        situationId: "sit-muted-lark", situationKey: "lark:muted-1", kind: "alert",
        sourceApp: "lark:muted-team", sourceLabel: "飞书静音群", title: "已静音飞书群标题绝不可进入 L1",
        summary: "静音内容", now: now - 4_000,
      });
      upsertAssistantCardInDoc(asst, {
        situationId: "sit-tombstone-label", situationKey: "lark:work:tomb", kind: "alert",
        sourceApp: "lark:work", sourceLabel: "含有 ShadowTombstone77 的来源名", title: "表面正常的标题",
        summary: "命中来源标签墓碑", now: now - 3_000,
      });
      upsertAssistantCardInDoc(asst, {
        situationId: "sit-valid-lark", situationKey: "lark:work:valid", kind: "alert",
        sourceApp: "lark:work", sourceLabel: "飞书研发群", title: "等待确认网关限流阈值",
        summary: "有效事项", now: now - 2_000,
      });

      const disabledDeliv = await admitProactiveDeliveryInTx(tx, {
        wakeId: "w-disabled-spark", target: "root", conversationId: 1, generation: 1,
        track: "unrequested", situationId: "sit-disabled-spark", situationKey: "spark:disabled-1",
        sourceApp: "spark-mail", sourceLabel: "Spark", title: "停用邮箱提醒标题", summary: "停用邮箱提醒摘要",
        ruleIds: [], requestId: "r-dis", createdAt: now - 5_000, updatedAt: now - 5_000,
      });
      await recordWorkCommitmentInTx(tx, {
        id: "c-disabled-linked", topicId: "root", conversationId: 1, actor: "kulo",
        summary: "绑定停用来源交付记录的承诺", epistemic: "confirmed", evidenceRefs: ["e1"],
        deliveryRecordKey: disabledDeliv.key, recordedAt: now - 5_000, now: now - 5_000,
      });
      await admitProactiveDeliveryInTx(tx, {
        wakeId: "w-tombstone-rem", target: "root", conversationId: 1, generation: 1,
        track: "unrequested", situationId: "sit-valid-lark", situationKey: "lark:work:valid",
        sourceApp: "lark:work", sourceLabel: "ShadowTombstone77 频道", title: "历史提醒", summary: "正常正文",
        ruleIds: [], requestId: "r-tomb", createdAt: now - 2_000, updatedAt: now - 2_000,
      });

      handoff.maintenanceLog = [
        { id: "m-tomb", key: "ShadowTombstone77:key", summary: "维护日志含墓碑键", disposition: "record", at: now - 1_000 },
        { id: "m-ok", key: "maint:ok", summary: "上次巡检正常", disposition: "record", at: now - 500 },
      ];
    }, BG);

    // Assemble WITHOUT passing `sources` diagnostics -> MUST exclude disabled/muted/tombstoned items AND degrade coverage (NEVER "complete")!
    const packNoDiag = await harness.commit((tx) => assembleBoundedWorkPackInTx(tx, {
      topicId: "root",
      incrementalEvidence: [
        { id: "ev-tomb-sender", sourceApp: "lark:work", sender: "ShadowTombstone77", summary: "发送者命中墓碑", occurredAt: now - 200 },
        { id: "ev-muted", sourceApp: "lark:muted-team", summary: "静音群新消息", occurredAt: now - 150 },
      ],
      now,
    }), BG);

    const rawJson = JSON.stringify(packNoDiag);
    expect(rawJson).not.toContain("已停用邮箱的未决事项");
    expect(rawJson).not.toContain("停用邮箱提醒");
    expect(rawJson).not.toContain("绑定停用来源交付记录的承诺");
    expect(rawJson).not.toContain("已静音飞书群标题");
    expect(rawJson).not.toContain("静音群新消息");
    expect(rawJson).not.toContain("ShadowTombstone77");
    expect(rawJson).not.toContain("表面正常的标题");
    expect(packNoDiag.openSituations.map((s) => s.id)).toEqual(["sit-valid-lark"]);
    expect(packNoDiag.coverage).not.toBe("complete");
    expect(["partial", "unavailable"]).toContain(packNoDiag.coverage);
    expect(aggregateSignalCoverage([]).coverage).toBe("partial");
    expect(assessSourceCoverage({ sourceApp: "lark:work", watermark: "no-online-flag" }).coverage).toBe("partial");
  });

  it("Gate 3 R5 #6 (P2-05): enforces L0 stageId+fingerprint single-flight lease and aborts stale L1 settlement on line 1 with zero business writes when Evidence B supersedes staged watermark mid-inference", async () => {
    const { harness } = await openTestHarness();
    const now = 700_000;

    const basisId = await harness.commit(async (tx) => {
      await setSubconsciousRuntimeModeInTx(tx, "active");
      const b = await recordDecisionBasisInTx(tx, {
        id: "basis-p205", topicId: "root", conversationId: 1,
        claim: "初始架构假设", assumptions: ["零延迟"], evidenceRefs: ["init"], now: now - 10_000,
      });
      return b.id;
    }, BG);

    // Evidence A starts L1 inference; WHILE A is running, Evidence B advances staged watermark on the same gateKey (`topic:root`)!
    let stageBMidFlightSnapshot: Awaited<ReturnType<typeof stageL0GateInputsInTx>> | undefined;
    const modelForA = vi.fn(async () => {
      stageBMidFlightSnapshot = await harness.commit((tx) => stageL0GateInputsInTx(tx, {
        gateKey: "topic:root",
        sources: [{ sourceApp: "lark:work", online: true, watermark: "wm-B-newer" }],
        evidenceDigests: ["ev-B:newer conflicting evidence arrived"],
        now: now + 50,
      }), BG);
      return JSON.stringify({
        partialProposals: [{
          id: "stale-prop-A",
          completedSummary: "旧部分进展 A",
          remainingOpenSummary: "旧剩余待办 A",
          evidenceRefs: ["ev-A"],
        }],
        challengedDecisions: [{
          decisionBasisId: basisId,
          reason: "旧质疑 A",
          evidenceRefs: ["ev-A"],
        }],
        candidates: [{
          key: "stale-cand-A",
          title: "旧提醒 A",
          summary: "不应落盘的旧提醒 A",
          changesNextAction: true,
          timelyNow: true,
        }],
      });
    });

    const staleResA = await runL1SubconsciousTendingPass(harness, {
      ambientModel: { completeZeroToolJson: modelForA },
      topicId: "root",
      executeHandoff: true,
      sources: [{ sourceApp: "lark:work", online: true, watermark: "wm-A-older" }],
      incrementalEvidence: [{ id: "ev-A", sourceApp: "lark:work", summary: "旧证据 A", occurredAt: now - 100, watermark: "wm-A-older" }],
      now,
    });

    expect(staleResA.abortedAsStale).toBe(true);
    expect(staleResA.watermarkCommitted).toBe(false);
    expect(staleResA.partialProposals).toEqual([]);
    expect(staleResA.challengedDecisionBases).toEqual([]);
    expect(staleResA.evaluatedCandidates).toEqual([]);

    // Verify ZERO business writes from stale Pass A AND Evidence B's staged snapshot remains intact!
    const [tendingSnap, contSnap, delivSnap] = await Promise.all([
      harness.snapshot(SubconsciousTendingDoc, BG),
      harness.snapshot(WorkContinuityDoc, BG),
      harness.snapshot(ProactiveDeliveryDoc, BG),
    ]);
    expect(Object.keys(tendingSnap?.partialProposals ?? {})).toHaveLength(0);
    expect(Object.keys(tendingSnap?.whyRecords ?? {})).toHaveLength(0);
    expect(contSnap?.decisionBases[basisId]?.status).toBe("active");
    expect(Object.keys(delivSnap?.records ?? {})).toHaveLength(0);
    expect(tendingSnap?.gates["topic:root"]?.staged?.stageId).toBe(stageBMidFlightSnapshot?.stageId);
    expect(tendingSnap?.gates["topic:root"]?.committedFingerprint).toBeUndefined();
  });

  it("Gate 3 R5 #7 (P2-06): ignores L1 self-reported requested track, excludes self deliveryRecordKey/wakeId from recently_reminded, keeps even active watch rules quiet under strict hours, and counts only verified public publications", async () => {
    const { harness } = await openTestHarness();
    const dayTs = Date.UTC(2026, 11, 26, 10, 0, 0);
    const nightTs = Date.UTC(2026, 11, 26, 23, 30, 0);

    await harness.commit((tx) => setSubconsciousRuntimeModeInTx(tx, "active"), BG);

    // 1) L1 outputs 3 candidates falsely claiming `track: "requested"` with NO user-delegated credentials -> ALL 3 downgraded to `unrequested`!
    const spoofedL1 = vi.fn(async () => JSON.stringify({
      candidates: [
        { key: "spoof-1", track: "requested", title: "自称请求轨 #1", summary: "无凭据候选 1", changesNextAction: true, timelyNow: true },
        { key: "spoof-2", track: "requested", title: "自称请求轨 #2", summary: "无凭据候选 2", changesNextAction: true, timelyNow: true },
        { key: "spoof-3", track: "requested", title: "自称请求轨 #3", summary: "无凭据候选 3", changesNextAction: true, timelyNow: true },
      ],
    }));
    const l1Res = await runL1SubconsciousTendingPass(harness, {
      ambientModel: { completeZeroToolJson: spoofedL1 },
      topicId: "root",
      executeHandoff: false,
      sources: [{ sourceApp: "lark:work", online: true, watermark: "wm-p206-1" }],
      incrementalEvidence: [{ id: "ev-p206", sourceApp: "lark:work", summary: "群动态", occurredAt: dayTs - 100 }],
      now: dayTs,
    });
    expect(l1Res.status).toBe("completed");
    expect(l1Res.evaluatedCandidates.map((c) => c.track)).toEqual(["unrequested", "unrequested", "unrequested"]);
    expect(l1Res.rejectedItems.filter((r) => r.reason === "l1_self_reported_requested_track_downgraded")).toHaveLength(3);

    // Because those 3 unrequested evaluations had `executeHandoff: false` and 0 public ContentPublicationEntry commits,
    // Dry runs and forged publication references do not count as delivery.
    const forgedConfirm = await harness.commit((tx) =>
      confirmUnrequestedPublicationQuotaInTx(tx, { candidateKey: "dry-run-1", publicationRef: "pub:1:99999", now: dayTs + 900 }), BG);
    expect(forgedConfirm).toBe(false);
    const tendingAfterDryRun = (await harness.snapshot(SubconsciousTendingDoc, BG))!;
    expect(tendingAfterDryRun.dailyQuota["2026-12-26"]?.normalCount ?? 0).toBe(0);

    // 2) Self delivery record (`deliveryStatus: "owed"`, `wakeId: "self-wake-p206"`, not yet published) MUST NOT collide with itself as `recently_reminded`!
    const selfDeliv = await harness.commit((tx) => admitProactiveDeliveryInTx(tx, {
      wakeId: "self-wake-p206", target: "root", conversationId: 1, generation: 1,
      track: "unrequested", situationId: "sit-self-p206", situationKey: "lark:work:self-sit",
      sourceApp: "lark:work", sourceLabel: "飞书", title: "新鲜主动提醒", summary: "待评估自身交付记录",
      deliveryStatus: "owed", reviewOutcome: "publish_requested", disposition: "deliver",
      ruleIds: [], requestId: "req-self-p206", createdAt: dayTs + 1_000, updatedAt: dayTs + 1_000,
    }), BG);
    const selfGate = await harness.commit((tx) => evaluateUnrequestedDeliveryGateInTx(tx, {
      key: "self-wake-p206",
      deliveryRecordKey: selfDeliv.key,
      situationKey: "lark:work:self-sit",
      sourceApp: "lark:work",
      coverage: "complete",
      title: "新鲜主动提醒",
      summary: "绝不能把自己误判为 recently_reminded",
      changesNextAction: true,
      timelyNow: true,
      executeHandoff: false,
      now: dayTs + 1_500,
    }), BG);
    expect(selfGate.allowedByGates).toBe(true);
    expect(selfGate.gates.find((g) => g.gate === "novel_info")).toMatchObject({ passed: true, detail: "novel" });

    // 3) Quiet Hours + `mode: "strict", revision: 1`:
    //    - A `requested` Goal wake WITHOUT matchedRuleIds (or with a paused watch rule) MUST still be deferred (`quiet_hours_deferred`)!
    //    - Even a live match from `AssistantDoc.watchRules` must defer under strict quiet hours.
    const { activeRuleId, pausedRuleId } = await harness.commit(async (tx) => {
      const asst = await tx.doc(AssistantDoc);
      setQuietHoursInDoc(asst, { enabled: true, start: "22:00", end: "08:00", timezone: "UTC", mode: "strict", revision: 1 });
      const activeR = createWatchRuleInDoc(asst, { label: "夜间紧急发版监控", mode: "continuous", apps: ["lark"], targetTopicId: "root" }, dayTs);
      const pausedR = createWatchRuleInDoc(asst, { label: "已暂停监控", mode: "continuous", apps: ["lark"], targetTopicId: "root" }, dayTs);
      const livePaused = asst.watchRules!.find((r) => r.id === pausedR.id)!;
      livePaused.status = "paused";
      livePaused.plan = { revision: 1, pauseReason: "用户暂停" };
      await createGoalInTx(tx, {
        id: "goal-p206-night", topicId: "root", conversationId: 1,
        userWords: "推进报告整理", assistantDistillation: "夜间普通目标跟进",
        stopCondition: "完成", deliveryTarget: "root", now: dayTs,
      });
      return { activeRuleId: activeR.id, pausedRuleId: pausedR.id };
    }, BG);

    const noRuleNightGoal = await harness.commit((tx) => evaluateUnrequestedDeliveryGateInTx(tx, {
      key: "night-goal-no-rule", goalId: "goal-p206-night", track: "requested",
      title: "普通目标夜间唤醒", summary: "未匹配任何监控规则，免打扰期间静默",
      now: nightTs,
    }), BG);
    expect(noRuleNightGoal.track).toBe("requested");
    expect(noRuleNightGoal.allowedByGates).toBe(false);
    expect(noRuleNightGoal.suppressionReason).toBe("quiet_hours_deferred");

    const pausedRuleNight = await harness.commit((tx) => evaluateUnrequestedDeliveryGateInTx(tx, {
      key: "night-goal-paused-rule", goalId: "goal-p206-night", track: "requested", matchedRuleIds: [pausedRuleId],
      title: "携带已暂停规则", summary: "规则已暂停，禁止穿透免打扰",
      now: nightTs,
    }), BG);
    expect(pausedRuleNight.allowedByGates).toBe(false);
    expect(pausedRuleNight.suppressionReason).toBe("quiet_hours_deferred");

    const liveRuleNight = await harness.commit((tx) => evaluateUnrequestedDeliveryGateInTx(tx, {
      key: "night-live-watch-hit", track: "requested", matchedRuleIds: [activeRuleId],
      title: "夜间活跃规则命中", summary: "活跃规则也不绕过全局免打扰",
      now: nightTs,
    }), BG);
    expect(liveRuleNight.track).toBe("requested");
    expect(liveRuleNight.allowedByGates).toBe(false);
    expect(liveRuleNight.finalDisposition).toBe("record");
  });

  it("R6 P2-02 L1 exact audit reproductions: blocks beforeSend stale payload transmission after 2->1->2 Lark profile oscillation or newly added forgottenTerm, and defaults internal wakes without diagnostics to partial coverage", async () => {
    const { harness } = await openTestHarness();
    const now = 800_000;

    // 1) Internal wake sources (`kulo:backstage`, `assistant`) without explicit online diagnostics MUST default to `partial` (never `complete`)
    expect(assessSourceCoverage({ sourceApp: "kulo:backstage" }).coverage).toBe("partial");
    expect(assessSourceCoverage({ sourceApp: "assistant" }).coverage).toBe("partial");
    expect(assessSourceCoverage({ sourceApp: "kulo:backstage", explicitCoverage: "complete" }).coverage).toBe("complete");

    await harness.commit(async (tx) => {
      const asst = await tx.doc(AssistantDoc);
      asst.lark = { enabled: true, selectedProfiles: ["a", "b"] };
      await setSubconsciousRuntimeModeInTx(tx, "active");
    }, BG);
    observeAssistantConnectorEpochs(harness);

    // 2) Monotonic `["a", "b"] -> ["a"] -> ["a", "b"]` transition advances `lark:b` epoch `0 -> 1 -> 2`;
    //    when this oscillation occurs right before `beforeSend`, L1 aborts BEFORE sending to underlying transport (0 transport calls)!
    const ep0 = getObservedConnectorEpoch(harness, await harness.snapshot(AssistantDoc, BG), "lark:b");
    expect(ep0).toBe("p0:o0");

    let underlyingTransportSends = 0;
    const oscillateBeforeSendModel: Parameters<typeof runL1SubconsciousTendingPass>[1]["ambientModel"] = {
      completeZeroToolJson: async (opts) => {
        // Simulate auth oscillation `["a","b"] -> ["a"] -> ["a","b"]` occurring after workPack assembly, right before `beforeSend`!
        await harness.commit(async (tx) => {
          (await tx.doc(AssistantDoc)).lark = { enabled: true, selectedProfiles: ["a"] };
        }, BG);
        expect(getObservedConnectorEpoch(harness, await harness.snapshot(AssistantDoc, BG), "lark:b")).toBe("p0:o1");
        await harness.commit(async (tx) => {
          (await tx.doc(AssistantDoc)).lark = { enabled: true, selectedProfiles: ["a", "b"] };
        }, BG);
        expect(getObservedConnectorEpoch(harness, await harness.snapshot(AssistantDoc, BG), "lark:b")).toBe("p0:o2");
        await opts.beforeSend?.();
        underlyingTransportSends++;
        return JSON.stringify({ extractedFacts: [] });
      },
    };

    const oscRes = await runL1SubconsciousTendingPass(harness, {
      ambientModel: oscillateBeforeSendModel,
      topicId: "root",
      incrementalEvidence: [{ id: "ev-b-1", sourceApp: "lark", accountId: "b", summary: "振荡前账户 b 的敏感增量", occurredAt: now - 100, watermark: "wm-b-1" }],
      now,
    });
    expect(oscRes.status).toBe("aborted_revoked");
    expect(oscRes.reason).toContain("connector_auth_epoch_changed:lark:b");
    expect(oscRes.llmCalls).toBe(0);
    expect(underlyingTransportSends).toBe(0);

    // 3) Newly added `forgottenTerm` right before `beforeSend` aborts BEFORE sending (0 transport calls)!
    const tombstoneBeforeSendModel: Parameters<typeof runL1SubconsciousTendingPass>[1]["ambientModel"] = {
      completeZeroToolJson: async (opts) => {
        await harness.commit(async (tx) => {
          const p = await tx.doc(PersonalityDoc);
          p.forgottenTerms = [{ term: "L1LateSecret88", normalized: "l1latesecret88", addedAt: now }];
        }, BG);
        await opts.beforeSend?.();
        underlyingTransportSends++;
        return JSON.stringify({ extractedFacts: [] });
      },
    };

    const tombRes = await runL1SubconsciousTendingPass(harness, {
      ambientModel: tombstoneBeforeSendModel,
      topicId: "root",
      incrementalEvidence: [{ id: "ev-a-1", sourceApp: "lark:a", summary: "提及 L1LateSecret88 的旧输入绝不可发往模型", occurredAt: now - 50, watermark: "wm-a-1" }],
      now: now + 100,
    });
    expect(tombRes.status).toBe("aborted_revoked");
    expect(tombRes.reason).toBe("forgotten_term_revoked");
    expect(tombRes.llmCalls).toBe(0);
    expect(underlyingTransportSends).toBe(0);
  });

  it("R6 P2-05 exact audit reproduction: maintains independent inFlightByFingerprint leases so overlapping [A] -> [B, A] -> [A] makes strictly 2 model calls (never 3) and commits only [B, A]", async () => {
    const { harness } = await openTestHarness();
    const now = 900_000;
    await harness.commit((tx) => setSubconsciousRuntimeModeInTx(tx, "active"), BG);

    const evA = { id: "ev-A", sourceApp: "lark:work", isUserWords: true, direction: "outgoing" as const, summary: "已确认方案 A", occurredAt: now - 200, watermark: "wm-1" };
    const evB = { id: "ev-B", sourceApp: "lark:work", isUserWords: true, direction: "outgoing" as const, summary: "补充确认方案 B", occurredAt: now - 100, watermark: "wm-2" };

    let resolveCall1!: (v: string) => void;
    let resolveCall2!: (v: string) => void;
    let notifyCall1Started!: () => void;
    let notifyCall2Started!: () => void;
    const call1Started = new Promise<void>((r) => { notifyCall1Started = r; });
    const call2Started = new Promise<void>((r) => { notifyCall2Started = r; });

    let actualModelCalls = 0;
    const concurrentAmbient: Parameters<typeof runL1SubconsciousTendingPass>[1]["ambientModel"] = {
      completeZeroToolJson: async (opts) => {
        await opts.beforeSend?.();
        actualModelCalls++;
        if (actualModelCalls === 1) {
          notifyCall1Started();
          return new Promise<string>((r) => { resolveCall1 = r; });
        }
        if (actualModelCalls === 2) {
          notifyCall2Started();
          return new Promise<string>((r) => { resolveCall2 = r; });
        }
        throw new Error("Unexpected 3rd LLM call!");
      },
    };

    // 1) Launch Pass 1 with `[A]`
    const p1Promise = runL1SubconsciousTendingPass(harness, {
      ambientModel: concurrentAmbient,
      topicId: "root",
      incrementalEvidence: [evA],
      now,
    });
    await call1Started;

    // 2) While Pass 1 (`[A]`) is still in flight, launch Pass 2 with `[B, A]`
    const p2Promise = runL1SubconsciousTendingPass(harness, {
      ambientModel: concurrentAmbient,
      topicId: "root",
      incrementalEvidence: [evB, evA],
      now: now + 10,
    });
    await call2Started;

    // Verify `inFlightByFingerprint` holds BOTH `[A]` and `[B, A]` leases simultaneously!
    const midGate = (await harness.snapshot(SubconsciousTendingDoc, BG))?.gates["topic:root"];
    expect(Object.keys(midGate?.inFlightByFingerprint ?? {})).toHaveLength(2);

    // 3) While Pass 1 (`[A]`) is STILL in flight, launch Pass 3 with `[A]` -> MUST hit `inFlightByFingerprint` and make 0 extra LLM calls!
    const p3Res = await runL1SubconsciousTendingPass(harness, {
      ambientModel: concurrentAmbient,
      topicId: "root",
      incrementalEvidence: [evA],
      now: now + 20,
    });
    expect(p3Res.status).toBe("noop_unchanged");
    expect(p3Res.llmCalls).toBe(0);
    expect(actualModelCalls).toBe(2); // Strictly 2 calls total, NEVER 3!

    // 4) Resolve Pass 1 first (superseded by `[B, A]` -> abortedAsStale with 0 business writes), then Pass 2 (commits `[B, A]`)
    resolveCall1(JSON.stringify({
      extractedFacts: [{ id: "fact-stale-1", claim: "旧阶段事实", epistemic: "confirmed", evidenceRefs: ["ev-A"] }],
      partialProposals: [{ id: "prop-stale-1", completedSummary: "旧进展", remainingOpenSummary: "旧待办", evidenceRefs: ["ev-A"] }],
    }));
    const p1Res = await p1Promise;
    expect(p1Res.abortedAsStale).toBe(true);
    expect(p1Res.watermarkCommitted).toBe(false);

    resolveCall2(JSON.stringify({
      extractedFacts: [{ id: "fact-fresh-2", claim: "最新合并事实 BA", epistemic: "confirmed", evidenceRefs: ["ev-B"] }],
      partialProposals: [{ id: "prop-fresh-2", completedSummary: "完成 B 与 A 核对", remainingOpenSummary: "待归档终稿", evidenceRefs: ["ev-B"] }],
    }));
    const p2Res = await p2Promise;
    expect(p2Res.status).toBe("completed");
    expect(p2Res.watermarkCommitted).toBe(true);
    expect(actualModelCalls).toBe(2);

    const finalTending = (await harness.snapshot(SubconsciousTendingDoc, BG))!;
    expect(Object.keys(finalTending.partialProposals)).toEqual(["prop-fresh-2"]);
    expect(finalTending.gates["topic:root"]?.inFlightByFingerprint).toBeUndefined();
    expect(finalTending.gates["topic:root"]?.committedFingerprint).toBe(p2Res.gateInputsFingerprint);
  });

  it("R6 P2-06 exact audit reproductions: blocks duplicate publication & duplicate quota deduction across same Situation/title/summary with different events AND same-event replay on already-published deliveryRecordKey", async () => {
    const { harness } = await openTestHarness();
    const dayTs = Date.UTC(2026, 11, 27, 10, 0, 0);
    await harness.commit((tx) => setSubconsciousRuntimeModeInTx(tx, "active"), BG);

    const appendPub = async (text: string, ts: number) =>
      harness.commit(async (tx) => {
        const entry = await tx.appendEntry(ContentPublicationEntry, 1 as ConversationId, {
          data: { parts: [{ partId: `p206-${ts}`, type: "markdown", text }], fallbackText: text, createdAt: ts } as never,
        });
        return `pub:1:${Number(entry.id)}`;
      }, BG);

    // Scenario 1: Same Situation, title & summary using DIFFERENT events/wakeIds (even when caller omits `situationKey` and only passes `deliveryRecordKey`!)
    const delivEvent1Key = await harness.commit(async (tx) => (await admitProactiveDeliveryInTx(tx, {
      wakeId: "wake-rand-1", target: "root", conversationId: 1, generation: 1,
      track: "unrequested", situationId: "sit-dup-1", situationKey: "lark:work:thread-release",
      sourceApp: "lark:work", sourceLabel: "飞书", title: "发版窗口确认", summary: "事件 1 原文",
      sourceEventIds: ["ev-101"], receiptKeys: ["rcpt-101"], ruleIds: [], requestId: "req-101",
      createdAt: dayTs, updatedAt: dayTs,
    })).key, BG);

    const gate1 = await harness.commit((tx) => evaluateUnrequestedDeliveryGateInTx(tx, {
      key: "wake-rand-1", wakeId: "wake-rand-1", deliveryRecordKey: delivEvent1Key,
      // Intentionally omit `situationKey` to verify automatic recovery from `linkedDelivery.situationKey`!
      topicId: "root", sourceApp: "lark:work", coverage: "complete",
      title: "发版窗口确认", summary: "下午 15:00 发版窗口已就绪，请确认是否锁定分支",
      changesNextAction: true, timelyNow: true, executeHandoff: false, now: dayTs + 100,
    }), BG);
    expect(gate1.allowedByGates).toBe(true);
    expect(gate1.finalDisposition).toBe("deliver");

    const pubRef1 = await appendPub("下午 15:00 发版窗口已就绪，请确认是否锁定分支", dayTs + 200);
    await harness.commit(async (tx) => {
      const d = await tx.doc(ProactiveDeliveryDoc);
      Object.assign(d.records[delivEvent1Key]!, { reviewOutcome: "publish_requested", disposition: "deliver", deliveryStatus: "published", publicationRef: pubRef1, updatedAt: dayTs + 200 });
      const ok = await confirmUnrequestedPublicationQuotaInTx(tx, { candidateKey: "wake-rand-1", publicationRef: pubRef1, deliveryKey: delivEvent1Key, now: dayTs + 200 });
      expect(ok).toBe(true);
    }, BG);

    // Second arrival: DIFFERENT event `ev-102` & receipt `rcpt-102` & random `wake-rand-2`, same Situation / title / summary!
    const delivEvent2Key = await harness.commit(async (tx) => (await admitProactiveDeliveryInTx(tx, {
      wakeId: "wake-rand-2", target: "root", conversationId: 1, generation: 1,
      track: "unrequested", situationId: "sit-dup-1", situationKey: "lark:work:thread-release",
      sourceApp: "lark:work", sourceLabel: "飞书", title: "发版窗口确认", summary: "事件 2 原文",
      sourceEventIds: ["ev-102"], receiptKeys: ["rcpt-102"], ruleIds: [], requestId: "req-102",
      createdAt: dayTs + 1_000, updatedAt: dayTs + 1_000,
    })).key, BG);

    const gate2SameSit = await harness.commit((tx) => evaluateUnrequestedDeliveryGateInTx(tx, {
      key: "wake-rand-2", wakeId: "wake-rand-2", deliveryRecordKey: delivEvent2Key,
      topicId: "root", sourceApp: "lark:work", coverage: "complete",
      title: "发版窗口确认", summary: "下午 15:00 发版窗口已就绪，请确认是否锁定分支",
      changesNextAction: true, timelyNow: true, executeHandoff: false, now: dayTs + 1_100,
    }), BG);
    expect(gate2SameSit.allowedByGates).toBe(false);
    expect(gate2SameSit.suppressionReason).toBe("recently_reminded");
    expect(gate2SameSit.finalDisposition).toBe("record");

    // Also test identical `(topicId, title, summary)` even with a different situationKey -> still suppressed as `recently_reminded`!
    const gate2SameContent = await harness.commit((tx) => evaluateUnrequestedDeliveryGateInTx(tx, {
      key: "wake-rand-2b", wakeId: "wake-rand-2b", situationKey: "lark:work:different-key",
      topicId: "root", sourceApp: "lark:work", coverage: "complete",
      title: "发版窗口确认", summary: "下午 15:00 发版窗口已就绪，请确认是否锁定分支",
      changesNextAction: true, timelyNow: true, executeHandoff: false, now: dayTs + 1_200,
    }), BG);
    expect(gate2SameContent.allowedByGates).toBe(false);
    expect(gate2SameContent.suppressionReason).toBe("recently_reminded");

    // Scenario 2: Same event replay WITHOUT receiptKeys where `admitProactiveDeliveryInTx` returns the ALREADY-PUBLISHED `delivEvent1Key` (`selfDeliveryKey`)!
    //             `isSelfUnpublishedOwed` MUST NOT exclude `delivEvent1` because `deliveryStatus === "published"`!
    const replayAdmittedKey = await harness.commit(async (tx) => (await admitProactiveDeliveryInTx(tx, {
      wakeId: "wake-replay-no-rcpt", target: "root", conversationId: 1, generation: 1,
      track: "unrequested", situationId: "sit-dup-1", situationKey: "lark:work:thread-release",
      sourceApp: "lark:work", sourceLabel: "飞书", title: "发版窗口确认", summary: "事件 1 原文",
      sourceEventIds: ["ev-101"], ruleIds: [], requestId: "req-replay",
      createdAt: dayTs + 2_000, updatedAt: dayTs + 2_000,
    })).key, BG);
    expect(replayAdmittedKey).toBe(delivEvent1Key);

    const gateReplay = await harness.commit((tx) => evaluateUnrequestedDeliveryGateInTx(tx, {
      key: "wake-replay-no-rcpt", wakeId: "wake-replay-no-rcpt", deliveryRecordKey: replayAdmittedKey,
      topicId: "root", sourceApp: "lark:work", coverage: "complete",
      title: "发版窗口确认（重放异文）", summary: "即使换了草稿措辞，自身已发布的交付记录也绝不可被排除",
      changesNextAction: true, timelyNow: true, executeHandoff: false, now: dayTs + 2_100,
    }), BG);
    expect(gateReplay.allowedByGates).toBe(false);
    expect(gateReplay.suppressionReason).toBe("recently_reminded");

    // And `confirmUnrequestedPublicationQuotaInTx` CAS rejects duplicate candidateKey, duplicate publicationRef, duplicate deliveryKey, or duplicate situationKey!
    const pubRefDupAttempt = await appendPub("尝试绕过门禁重复扣减配额", dayTs + 2_500);
    const dupSameKey = await harness.commit((tx) =>
      confirmUnrequestedPublicationQuotaInTx(tx, { candidateKey: "wake-rand-1", publicationRef: pubRefDupAttempt, now: dayTs + 2_500 }), BG);
    const dupSamePubRef = await harness.commit((tx) =>
      confirmUnrequestedPublicationQuotaInTx(tx, { candidateKey: "wake-other-key", publicationRef: pubRef1, now: dayTs + 2_500 }), BG);
    const dupSameSitOrDeliv = await harness.commit((tx) =>
      confirmUnrequestedPublicationQuotaInTx(tx, {
        candidateKey: "wake-replay-no-rcpt", publicationRef: pubRefDupAttempt,
        deliveryKey: replayAdmittedKey, situationKey: "lark:work:thread-release", now: dayTs + 2_500,
      }), BG);
    expect(dupSameKey).toBe(false);
    expect(dupSamePubRef).toBe(false);
    expect(dupSameSitOrDeliv).toBe(false);

    const quotaSnap = (await harness.snapshot(SubconsciousTendingDoc, BG))!.dailyQuota["2026-12-27"]!;
    expect(quotaSnap.normalCount).toBe(1); // Each verified publication is counted once.
  });

  it("R7 Astra P2-01 & R4-03 regressions: blocks L1 tending in shadow mode (including mid-flight flip before wire send) and defers triggered once-rules whose expiresAt <= now during quiet hours", async () => {
    const { harness } = await openTestHarness();
    const baseDay = Date.UTC(2026, 11, 28, 22, 0, 0);

    // (1) P2-01 #2: Active Goal + incremental evidence while `SubconsciousTendingDoc.mode === "shadow"` -> 0 LLM calls & watermark NOT consumed!
    await harness.commit(async (tx) => {
      await createGoalInTx(tx, {
        id: "goal-r7-shadow", topicId: "root", conversationId: 1,
        userWords: "盯发版状态", assistantDistillation: "盯发版状态", stopCondition: "完成", deliveryTarget: "root", now: baseDay,
      });
    }, BG);
    let wireSends = 0;
    const shadowLlm = vi.fn(async () => {
      wireSends++;
      return JSON.stringify({ extractedFacts: [] });
    });
    const shadowRes = await runL1SubconsciousTendingPass(harness, {
      ambientModel: { completeZeroToolJson: shadowLlm },
      goalId: "goal-r7-shadow",
      incrementalEvidence: [{ id: "ev-shd-1", sourceApp: "lark:work", summary: "新构建完成", occurredAt: baseDay + 100, watermark: "wm-shd-1" }],
      now: baseDay + 50_000,
    });
    expect(shadowRes.status).toBe("aborted_revoked");
    expect(shadowRes.reason).toBe("backstage_shadow_mode");
    expect(shadowRes.llmCalls).toBe(0);
    expect(wireSends).toBe(0);
    expect((await harness.snapshot(SubconsciousTendingDoc, BG))?.gates["goal:goal-r7-shadow"]).toBeUndefined();

    // Flipping `active -> shadow` right before `beforeSend` / `onWireSend` ALSO aborts with 0 wire sends!
    await harness.commit((tx) => setSubconsciousRuntimeModeInTx(tx, "active"), BG);
    const flipToShadowBeforeWire: Parameters<typeof runL1SubconsciousTendingPass>[1]["ambientModel"] = {
      completeZeroToolJson: async (opts) => {
        await harness.commit((tx) => setSubconsciousRuntimeModeInTx(tx, "shadow"), BG);
        await opts.beforeSend?.();
        wireSends++;
        return JSON.stringify({ extractedFacts: [] });
      },
    };
    const flippedRes = await runL1SubconsciousTendingPass(harness, {
      ambientModel: flipToShadowBeforeWire,
      goalId: "goal-r7-shadow",
      incrementalEvidence: [{ id: "ev-shd-1", sourceApp: "lark:work", summary: "新构建完成", occurredAt: baseDay + 100, watermark: "wm-shd-1" }],
      now: baseDay + 60_000,
    });
    expect(flippedRes.status).toBe("aborted_revoked");
    expect(flippedRes.reason).toBe("backstage_shadow_mode");
    expect(flippedRes.llmCalls).toBe(0);
    expect(wireSends).toBe(0);

    // (2) R4-03: 23:00-08:00 quiet hours with `mode: "strict", revision: 1`, once-rule expiring at 23:00:00, triggered at 22:59:30 (or 22:59:58),
    //     evaluated at 23:01:00 and 23:00:02 -> MUST defer (`quiet_hours_deferred`, 0 disturbance), while an unexpired once-rule (`expiresAt: 23:30`) delivers!
    const t225930 = Date.UTC(2026, 11, 28, 22, 59, 30);
    const t230000 = Date.UTC(2026, 11, 28, 23, 0, 0);
    const t230002 = Date.UTC(2026, 11, 28, 23, 0, 2);
    const t230100 = Date.UTC(2026, 11, 28, 23, 1, 0);
    const t233000 = Date.UTC(2026, 11, 28, 23, 30, 0);

    const { expiredOnceId, expiredRecKey, validOnceId, validRecKey } = await harness.commit(async (tx) => {
      await setSubconsciousRuntimeModeInTx(tx, "active");
      const asst = await tx.doc(AssistantDoc);
      setQuietHoursInDoc(asst, { enabled: true, start: "23:00", end: "08:00", timezone: "UTC", mode: "strict", revision: 1 });

      const rExp = createWatchRuleInDoc(asst, {
        label: "23:00 到期一次性规则", mode: "once", apps: ["lark"], targetTopicId: "root", expiresAt: t230000,
      }, t225930);
      const liveExp = asst.watchRules!.find((x) => x.id === rExp.id)!;
      liveExp.status = "triggered";
      liveExp.lastTriggeredAt = t225930;
      const expVer = ruleVersion(liveExp);

      const recExp = await admitProactiveDeliveryInTx(tx, {
        wakeId: "wake-r403-exp", target: "root", conversationId: 1, generation: 1,
        track: "requested", situationId: "sit-r403-exp", situationKey: "lark:work:r403-exp",
        sourceApp: "lark:work", sourceLabel: "飞书", title: "过期一次性规则命中", summary: "22:59:30 触发，23:01 返回",
        ruleIds: [rExp.id], ruleVersions: { [rExp.id]: expVer }, requestId: "req-r403-exp",
        createdAt: t225930, updatedAt: t225930,
      });

      const rOk = createWatchRuleInDoc(asst, {
        label: "23:30 到期一次性规则", mode: "once", apps: ["lark"], targetTopicId: "root", expiresAt: t233000,
      }, t225930);
      const liveOk = asst.watchRules!.find((x) => x.id === rOk.id)!;
      liveOk.status = "triggered";
      liveOk.lastTriggeredAt = t225930;
      const okVer = ruleVersion(liveOk);

      const recOk = await admitProactiveDeliveryInTx(tx, {
        wakeId: "wake-r403-ok", target: "root", conversationId: 1, generation: 1,
        track: "requested", situationId: "sit-r403-ok", situationKey: "lark:work:r403-ok",
        sourceApp: "lark:work", sourceLabel: "飞书", title: "有效期内一次性规则命中", summary: "22:59:30 触发，23:01 仍有效",
        ruleIds: [rOk.id], ruleVersions: { [rOk.id]: okVer }, requestId: "req-r403-ok",
        createdAt: t225930, updatedAt: t225930,
      });
      return { expiredOnceId: rExp.id, expiredRecKey: recExp.key, validOnceId: rOk.id, validRecKey: recOk.key };
    }, BG);

    for (const evalTs of [t230002, t230100]) {
      const gateExpired = await harness.commit((tx) => evaluateUnrequestedDeliveryGateInTx(tx, {
        key: `r403-exp-${evalTs}`, wakeId: "wake-r403-exp", deliveryRecordKey: expiredRecKey,
        track: "requested", matchedRuleIds: [expiredOnceId], sourceApp: "lark:work",
        title: "过期一次性规则命中", summary: "23:00 已到期，严禁在 23:00 后免打扰豁免公开",
        now: evalTs,
      }), BG);
      expect(gateExpired.track).toBe("requested");
      expect(gateExpired.allowedByGates).toBe(false);
      expect(gateExpired.suppressionReason).toBe("quiet_hours_deferred");
      expect(gateExpired.finalDisposition).toBe("record");
    }

    const gateValidOnce = await harness.commit((tx) => evaluateUnrequestedDeliveryGateInTx(tx, {
      key: "r403-valid-2301", wakeId: "wake-r403-ok", deliveryRecordKey: validRecKey,
      track: "requested", matchedRuleIds: [validOnceId], sourceApp: "lark:work",
      title: "有效期内一次性规则命中", summary: "23:30 才到期，23:01 仍应静默",
      now: t230100,
    }), BG);
    expect(gateValidOnce.track).toBe("requested");
    expect(gateValidOnce.allowedByGates).toBe(false);
    expect(gateValidOnce.finalDisposition).toBe("record");
  });

  it("R8 Astra P2-03(#3) & P2-02 regressions: cross-process durable connector epochs survive Harness reopen on shared MemoryStorage (preserving unrevoked Spark notifications AND blocking offline disable+re-enable oscillation), plus serialized in-commit L1 forgottenTerms check", async () => {
    const makeReopenableMemoryStorage = (backing = new MemoryStorage()): MemoryStorage =>
      new Proxy(backing, {
        get(target, prop) {
          if (prop === "close") return async () => {};
          const val = Reflect.get(target, prop, target);
          return typeof val === "function" ? val.bind(target) : val;
        },
      });
    const mkHarnessOnStorage = async (storage: MemoryStorage, initDocs = false) => {
      const registry = createRegistry();
      registry.install(defineExtension({
        name: "p2-r8-shared-mem-entries",
        entries: [ContentPublicationEntry, KuloUserEntry, CoordinatorEventEntry],
      }));
      const h = await Harness.open(storage, { models: createModels(), registry }, BG);
      await h.root(BG);
      if (initDocs) {
        await h.createConversation({ ownership: { kind: "ownerless" } }, BG);
        await h.commit(async (tx) => {
          const [st, asst] = await Promise.all([tx.doc(KuloStateDoc), tx.doc(AssistantDoc), tx.doc(PersonalityDoc)]);
          ensureAssistantState(asst);
          asst.enabled = true;
          asst.lark = { enabled: true, selectedProfiles: ["work"] };
          st.topics = { root: { id: "root", conversationId: 1, title: "主对话", createdAt: 1_000, updatedAt: 1_000 } };
          st.conversationToTopic = { "1": "root" };
        }, BG);
      }
      return h;
    };

    // --- Case 1: Unrevoked Spark supplementary evidence recorded at `p0:o1` on Harness 1 MUST survive reopen on Harness 2 (`sameMemoryStorage`) ---
    const sharedStorageA = makeReopenableMemoryStorage();
    const h1A = await mkHarnessOnStorage(sharedStorageA, true);
    // Attach observer BEFORE enabling Spark so `spark` advances to `p0:o1` on Harness 1!
    observeAssistantConnectorEpochs(h1A, await h1A.snapshot(AssistantDoc, BG));
    await h1A.commit(async (tx) => {
      (await tx.doc(AssistantDoc)).spark = { enabled: true };
    }, BG);
    const asst1A = await h1A.snapshot(AssistantDoc, BG);
    const sparkObs1A = getObservedConnectorEpoch(h1A, asst1A, "spark");
    expect(sparkObs1A).toBe("p0:o1");

    // Exercise connector revocation in the daytime of the fixture's local quiet-hours policy.
    const nowA = new Date(2026, 11, 28, 12).getTime();
    const recA = await h1A.commit(async (tx) => {
      const [asst, st] = await Promise.all([tx.doc(AssistantDoc), tx.doc(KuloStateDoc)]);
      const pub = await tx.appendEntry(ContentPublicationEntry, 1 as ConversationId, {
        data: { parts: [{ partId: "p-a", type: "markdown", text: "飞书主源 + Spark 补证离线公开消息" }], fallbackText: "飞书主源 + Spark 补证离线公开消息", wakeId: "wake-r8-keep", createdAt: nowA } as never,
      });
      return admitProactiveDeliveryInTx(tx, {
        wakeId: "wake-r8-keep", target: "root", conversationId: 1, generation: 1, track: "unrequested",
        situationId: "sit-r8-keep", situationKey: "lark:work:r8-keep", sourceApp: "lark:work", sourceLabel: "飞书",
        title: "跨重启保留通知", summary: "未撤权 Spark 补证",
        authEpoch: computeProactiveAuthEpoch(asst, st, "root", "lark:work"),
        sourceEpochs: {
          "supp_auth:spark": computeProactiveAuthEpoch(asst, st, "root", "spark"),
          "supp_obs:spark": String(getObservedConnectorEpoch(h1A, asst, "spark")),
        },
        ruleIds: [], requestId: "kulo:assistant-wake:wake-r8-keep",
        reviewOutcome: "publish_requested", disposition: "deliver", deliveryStatus: "published",
        publicationRef: publicationRef(1, Number(pub.id)), notificationPending: true, notificationId: "notif-r8-keep",
        createdAt: nowA, updatedAt: nowA,
      });
    }, BG);
    await h1A.close(BG);

    // Reopen Harness 2 on the EXACT SAME MemoryStorage without revoking Spark -> notification claim MUST succeed!
    const h2A = await mkHarnessOnStorage(sharedStorageA, false);
    autoCleanup(() => h2A.close(BG));
    expect(getObservedConnectorEpoch(h2A, await h2A.snapshot(AssistantDoc, BG), "spark")).toBe("p0:o1");
    const claimedA = await claimProactiveNotificationSend(h2A, {
      recKey: recA.key,
      expected: { obligationId: resolveDeliveryObligationId(recA), generation: 1, notificationId: "notif-r8-keep" },
      now: () => nowA + 1_000,
    }, BG);
    expect(claimedA.allowed).toBe(true);
    expect(claimedA.sendToken).toBeTruthy();

    // --- Case 2: Spark starts enabled (`p0:o0`), offline publish records `p0:o0`, then Spark is disabled-and-re-enabled while offline, then Harness 2 reopens on `sameMemoryStorage` -> MUST REJECT! ---
    const sharedStorageB = makeReopenableMemoryStorage();
    const h1B = await mkHarnessOnStorage(sharedStorageB, true);
    await h1B.commit(async (tx) => {
      (await tx.doc(AssistantDoc)).spark = { enabled: true };
    }, BG);
    // Attach observer AFTER Spark is already enabled so initial epoch is `p0:o0`!
    observeAssistantConnectorEpochs(h1B, await h1B.snapshot(AssistantDoc, BG));
    expect(getObservedConnectorEpoch(h1B, await h1B.snapshot(AssistantDoc, BG), "spark")).toBe("p0:o0");

    const nowB = nowA + 30_000;
    const recB = await h1B.commit(async (tx) => {
      const [asst, st] = await Promise.all([tx.doc(AssistantDoc), tx.doc(KuloStateDoc)]);
      const pub = await tx.appendEntry(ContentPublicationEntry, 1 as ConversationId, {
        data: { parts: [{ partId: "p-b", type: "markdown", text: "离线期间曾关闭再开启 Spark 的过期补证消息" }], fallbackText: "离线期间曾关闭再开启 Spark 的过期补证消息", wakeId: "wake-r8-osc", createdAt: nowB } as never,
      });
      return admitProactiveDeliveryInTx(tx, {
        wakeId: "wake-r8-osc", target: "root", conversationId: 1, generation: 1, track: "unrequested",
        situationId: "sit-r8-osc", situationKey: "lark:work:r8-osc", sourceApp: "lark:work", sourceLabel: "飞书",
        title: "离线振荡补证通知", summary: "Spark 曾被关闭再开启",
        authEpoch: computeProactiveAuthEpoch(asst, st, "root", "lark:work"),
        sourceEpochs: {
          "supp_auth:spark": computeProactiveAuthEpoch(asst, st, "root", "spark"),
          "supp_obs:spark": String(getObservedConnectorEpoch(h1B, asst, "spark")),
        },
        ruleIds: [], requestId: "kulo:assistant-wake:wake-r8-osc",
        reviewOutcome: "publish_requested", disposition: "deliver", deliveryStatus: "published",
        publicationRef: publicationRef(1, Number(pub.id)), notificationPending: true, notificationId: "notif-r8-osc",
        createdAt: nowB, updatedAt: nowB,
      });
    }, BG);

    // Offline disable -> re-enable Spark on Harness 1, then immediately close and reopen Harness 2 on `sharedStorageB`!
    await h1B.commit(async (tx) => { (await tx.doc(AssistantDoc)).spark = { enabled: false }; }, BG);
    await h1B.commit(async (tx) => { (await tx.doc(AssistantDoc)).spark = { enabled: true }; }, BG);
    await h1B.close(BG);

    const h2B = await mkHarnessOnStorage(sharedStorageB, false);
    autoCleanup(() => h2B.close(BG));
    expect(getObservedConnectorEpoch(h2B, await h2B.snapshot(AssistantDoc, BG), "spark")).toBe("p0:o2");
    const claimedB = await claimProactiveNotificationSend(h2B, {
      recKey: recB.key,
      expected: { obligationId: resolveDeliveryObligationId(recB), generation: 1, notificationId: "notif-r8-osc" },
      now: () => nowB + 1_000,
    }, BG);
    expect(claimedB.allowed).toBe(false);
    const afterRecB = (await h2B.snapshot(ProactiveDeliveryDoc, BG))!.records[recB.key]!;
    expect(afterRecB.notificationPending).toBeUndefined();
    expect(afterRecB.outcomeReason).toBe("supplementary_evidence_revoked");

    // --- Case 3: Serialized in-commit `PersonalityDoc` check in `runL1SubconsciousTendingPass` (`onWireSend` queued behind an in-flight `forgottenTerms` commit) ---
    await h2B.commit((tx) => setSubconsciousRuntimeModeInTx(tx, "active"), BG);
    let l1WireSends = 0;
    const queuedTombstoneAmbient: Parameters<typeof runL1SubconsciousTendingPass>[1]["ambientModel"] = {
      completeZeroToolJson: async (opts) => {
        await opts.beforeSend?.();
        let releaseTombstoneTx!: () => void;
        let tombstoneTxEntered!: () => void;
        const entered = new Promise<void>((r) => { tombstoneTxEntered = r; });
        const tombTx = h2B.commit(async (tx) => {
          const p = await tx.doc(PersonalityDoc);
          tombstoneTxEntered();
          await new Promise<void>((r) => { releaseTombstoneTx = r; });
          p.forgottenTerms = [{ term: "QueuedWireSecretR8", normalized: "queuedwiresecretr8", addedAt: nowB + 2_000 }];
          p.revision++;
        }, BG);
        await entered;
        setTimeout(() => releaseTombstoneTx(), 10);
        await opts.onWireSend?.();
        await tombTx;
        l1WireSends++;
        return JSON.stringify({ extractedFacts: [] });
      },
    };
    const l1TombRes = await runL1SubconsciousTendingPass(h2B, {
      ambientModel: queuedTombstoneAmbient,
      topicId: "root",
      incrementalEvidence: [{ id: "ev-q-1", sourceApp: "lark:work", summary: "包含 QueuedWireSecretR8 的在途消息", occurredAt: nowB + 1_500, watermark: "wm-r8-q1" }],
      now: nowB + 3_000,
    });
    expect(l1TombRes.status).toBe("aborted_revoked");
    expect(l1TombRes.reason).toBe("forgotten_term_revoked");
    expect(l1TombRes.llmCalls).toBe(0);
    expect(l1WireSends).toBe(0);
  });
});

describe("Idle review handoff", () => {
  const now = 500_000;
  const events = [
    { id: "proof1", sourceApp: "lark:work", summary: "回执写已收齐附件", occurredAt: now - 700, watermark: "1" },
    { id: "proof2", sourceApp: "lark:work", summary: "审核只收到正文", occurredAt: now - 500, watermark: "2" },
    { id: "other", sourceApp: "lark:work", summary: "无关的待办详情", occurredAt: now - 300, watermark: "3" },
  ];
  const proposal = {
    id: "receipt-check", targetCommitmentId: "send", completedSummary: "正文已收", remainingOpenSummary: "核对附件",
    evidenceRefs: ["proof1", "proof2"], requiresBackstageReview: true,
  };
  const verdict = { partialProposals: [proposal], challengedDecisions: [{ id: "assumption", reason: "签收回执相矛盾", evidenceRefs: ["proof2"] }] };
  const accepted = { status: "accepted" as const, receiptRef: "decision:1", resolution: "保留附件跟进", llmCalls: 1 };
  async function setup(dbPath?: string) {
    const h = await openTestHarness(dbPath);
    await h.harness.commit(async tx => {
      await setSubconsciousRuntimeModeInTx(tx, "active");
      await recordWorkCommitmentInTx(tx, { id: "send", topicId: "root", conversationId: 1, actor: "user",
        summary: "甲方收到正文与附件", epistemic: "confirmed", evidenceRefs: ["user:1"], now });
      await recordDecisionBasisInTx(tx, { id: "assumption", topicId: "root", conversationId: 1,
        claim: "按原计划付款", assumptions: ["已全部签收"], evidenceRefs: ["e1"], now });
    }, BG);
    return h;
  }
  const inputs = () => ({
    now, topicId: "root", executeHandoff: true, incrementalEvidence: events,
    ambientModel: { completeZeroToolJson: vi.fn(async () => JSON.stringify(verdict)) },
  });

  it("only shares attributed maintenance with that conversation and keeps legacy summaries at home", async () => {
    const { harness } = await setup();
    await harness.commit(async tx => {
      const logs = await tx.doc(WorkHandoffDoc);
      const entry = (id: string, topicId?: string, conversationId?: number) => ({
        id, key: id, summary: id, disposition: "record" as const, at: now,
        ...(topicId && { topicId }), ...(conversationId && { conversationId }),
      });
      logs.maintenanceLog = [entry("private"), entry("a", "topic-alpha", 1), entry("b", "topic-beta", 1),
        entry("stale", "topic-alpha", 2), entry("personal", "root", 1)];
    }, BG);
    const visible = async (topicId: string) => (await harness.commit(tx => assembleBoundedWorkPackInTx(tx, { topicId }), BG))
      .recentMaintenance?.map(m => m.id);
    expect(await visible("topic-alpha")).toEqual(["a"]);
    expect(await visible("root")).toEqual(["private", "personal"]);
  });

  it("persists a batch before review, resumes after restart without rerunning L1, and commits only the accepted receipt", async () => {
    const file = path.join(useTempDir("kulo-idle-"), "state.sqlite");
    const h = await setup(file), input = inputs();
    const first = await runL1SubconsciousTendingPass(h.harness, { ...input, reviewIdle: async () => { throw new Error("offline"); } });
    const gate = (await h.harness.snapshot(SubconsciousTendingDoc, BG))!.gates["topic:root"]!;
    expect(first.watermarkCommitted).toBe(false);
    expect(first.idleReview?.status).toBe("pending");
    expect(gate.pendingReview?.lastAttempt).toEqual({ at: now, reason: "idle_review_failed" });
    expect(gate.pendingReview?.candidateKey).toBe(first.idleReview?.candidateKey);
    expect(gate.committedFingerprint).toBeUndefined();
    expect(JSON.stringify(gate)).not.toContain("回执写已收齐附件");
    expect((await h.harness.snapshot(WorkContinuityDoc, BG))!.decisionBases.assumption?.status).toBe("active");
    expect(first.evaluatedCandidates).toHaveLength(0);
    await h.close();
    const { harness } = await openTestHarness(file);
    let sent: unknown;
    const result = await runL1SubconsciousTendingPass(harness, { ...input, now: now + 10, reviewIdle: async (req) => {
      await req.beforeSend();
      sent = req;
      return accepted;
    } });
    expect(sent).toMatchObject({ candidateKey: first.idleReview!.candidateKey, events: [{ id: "proof1" }, { id: "proof2" }] });
    expect(JSON.stringify(sent)).not.toContain("无关的待办详情");
    expect(JSON.stringify(sent)).toContain("按原计划付款");
    expect(result.watermarkCommitted).toBe(true);
    const final = (await harness.snapshot(SubconsciousTendingDoc, BG))!;
    expect(final.gates["topic:root"]).toMatchObject({
      committedWatermarks: { "lark:work": "3" }, lastAcceptedBy: "backstage", lastReceiptRef: accepted.receiptRef,
      lastReview: { status: "accepted", resolution: accepted.resolution, decisionBasisIds: ["assumption"], proposalIds: ["receipt-check"] },
    });
    expect(final.gates["topic:root"]?.pendingReview).toBeUndefined();
    expect(final.partialProposals["receipt-check"]?.keepObligationOpen).toBe(true);
    const continuity = (await harness.snapshot(WorkContinuityDoc, BG))!;
    expect(continuity.commitments.send?.status).toBe("owed");
    expect(continuity.decisionBases.assumption?.status).toBe("challenged");
    const replay = vi.fn(async () => accepted);
    await runL1SubconsciousTendingPass(harness, { ...input, reviewIdle: replay });
    expect(input.ambientModel.completeZeroToolJson).toHaveBeenCalledOnce();
    expect(replay).not.toHaveBeenCalled();
  });

  it.each(["before_send", "before_commit"])("checks source authorization again %s, never acknowledging a stale result", async timing => {
    const { harness } = await setup();
    let sent = false;
    const revoke = () => harness.commit(async tx => { (await tx.doc(AssistantDoc)).lark = { enabled: false }; }, BG);
    const result = await runL1SubconsciousTendingPass(harness, { ...inputs(), reviewIdle: async req => {
      if (timing === "before_send") await revoke();
      await req.beforeSend();
      sent = true;
      await revoke();
      return accepted;
    } });
    expect(sent).toBe(timing === "before_commit");
    expect(result.idleReview?.status).toBe("cancelled");
    expect(result.watermarkCommitted).toBe(false);
    const gate = (await harness.snapshot(SubconsciousTendingDoc, BG))!.gates["topic:root"]!;
    expect(gate.pendingReview).toBeUndefined();
    expect(gate.committedFingerprint).toBeUndefined();
    expect(gate.lastReview?.resolution).toBeUndefined();
    expect((await harness.snapshot(WorkContinuityDoc, BG))!.decisionBases.assumption?.status).toBe("active");
  });

  it("withdraws a pending review if its goal was cancelled while the reviewer was offline", async () => {
    const { harness } = await setup();
    const goalId = "pending-goal";
    await harness.commit(tx => createGoalInTx(tx, { id: goalId, topicId: "root", conversationId: 1,
      userWords: "核验甲方签收", assistantDistillation: "核验签收", stopCondition: "收到完整签收回执", deliveryTarget: "root", now }), BG);
    const input = { ...inputs(), goalId, reviewIdle: vi.fn(async () => ({ status: "pending" as const })) };
    const result = await runL1SubconsciousTendingPass(harness, input);
    expect(result.idleReview?.status).toBe("pending");
    await harness.commit(tx => updateGoalStatusInTx(tx, { goalId, status: "cancelled", now: now + 1 }), BG);
    await runL1SubconsciousTendingPass(harness, input);
    expect(input.reviewIdle).toHaveBeenCalledOnce();
    const gate = (await harness.snapshot(SubconsciousTendingDoc, BG))!.gates["goal:" + goalId]!;
    expect(gate.pendingReview).toBeUndefined();
    expect(gate.lastReview?.status).toBe("cancelled");
    expect(gate.committedFingerprint).toBeUndefined();
  });

  it("never sends group material for main review when Kulo is outside the group", async () => {
    const { harness } = await setup();
    const topicId = "topic-alpha";
    await harness.commit(async tx => {
      const st = await tx.doc(KuloStateDoc);
      st.topics![topicId]!.collaboration = { kind: "topic", members: ["neon", "lin"] };
      st.conversationToTopic!["1"] = topicId;
    }, BG);
    const reviewIdle = vi.fn(async () => accepted);
    const result = await runL1SubconsciousTendingPass(harness, {
      ...inputs(), topicId, reviewIdle,
      incrementalEvidence: events.map(e => ({ ...e, scope: "project:proj-alpha" })),
      ambientModel: { completeZeroToolJson: async () => JSON.stringify({ partialProposals: [{ ...proposal, targetCommitmentId: undefined }] }) },
    });
    expect(result.idleReview?.status).toBe("cancelled");
    expect(reviewIdle).not.toHaveBeenCalled();
  });

  it("does not publish a second candidate concerning a pending review", async () => {
    const { harness } = await setup(), input = inputs();
    const item = { title: "进展", summary: "签收尚待核实", changesNextAction: true };
    input.ambientModel.completeZeroToolJson.mockResolvedValue(JSON.stringify({ ...verdict,
      candidates: [item, { ...item, evidenceRefs: ["proof1"] }, { ...item, key: "unrelated", evidenceRefs: ["other"] }],
    }));
    const result = await runL1SubconsciousTendingPass(harness, { ...input, reviewIdle: async () => ({ status: "pending" }) });
    expect(result.evaluatedCandidates.map(c => c.candidateKey)).toEqual(["unrelated"]);
    expect(result.watermarkCommitted).toBe(false);
  });

  it("lets a private review quote a disputed completion claim and include a longer explanation", async () => {
    const { harness } = await setup(), input = inputs();
    input.ambientModel.completeZeroToolJson.mockResolvedValue(JSON.stringify({
      partialProposals: [{ ...proposal, remainingOpenSummary: "系统说已全部完成，" + "但原文有争议。".repeat(70) + "附件待查" }],
    }));
    const result = await runL1SubconsciousTendingPass(harness, { ...input, reviewIdle: async req => {
      expect(req.summary).toContain("附件待查");
      return accepted;
    } });
    expect(result.idleReview?.status).toBe("accepted");
    expect(result.evaluatedCandidates).toHaveLength(0);
  });

  it("does not escalate ordinary progress or fabricated sources", async () => {
    const { harness } = await setup(), reviewIdle = vi.fn(async () => accepted);
    const input = inputs();
    input.ambientModel.completeZeroToolJson.mockResolvedValue(JSON.stringify({
      partialProposals: [{ ...proposal, requiresBackstageReview: false }, { ...proposal, id: "fake", evidenceRefs: ["unknown"] }],
      challengedDecisions: [{ id: "assumption", reason: "invalid", evidenceRefs: ["unknown"] }],
    }));
    const result = await runL1SubconsciousTendingPass(harness, { ...input, reviewIdle });
    expect(result.watermarkCommitted).toBe(true);
    expect(result.partialProposals.map(p => p.id)).toEqual(["receipt-check"]);
    expect(result.challengedDecisionBases).toHaveLength(0);
    expect(reviewIdle).not.toHaveBeenCalled();
  });

  it("coalesces parallel work, ignores a late review after new evidence, and never commits an empty receipt", async () => {
    const { harness } = await setup(), input = inputs();
    const empty = await runL1SubconsciousTendingPass(harness, { ...input, reviewIdle: async () => ({ status: "accepted" }) });
    expect(empty.idleReview?.status).toBe("pending");
    expect(empty.reason).toBe("idle_review_missing_receipt");
    let seen;
    const reply = await runL1SubconsciousTendingPass(harness, { ...input, reviewIdle: async req => {
      const duplicate = vi.fn(async () => accepted);
      await runL1SubconsciousTendingPass(harness, { ...input, reviewIdle: duplicate });
      seen = duplicate.mock.calls.length;
      await req.beforeSend();
      await stageNewInput();
      return accepted;
    } });
    async function stageNewInput() {
      await harness.commit(tx => stageL0GateInputsInTx(tx, {
        gateKey: "topic:root", evidenceDigests: ["unexpected-change"], watermarks: { "lark:work": "4" }, now: now + 10,
      }), BG);
    }
    expect(seen).toBe(0);
    expect(reply.watermarkCommitted).toBe(false);
    expect(input.ambientModel.completeZeroToolJson).toHaveBeenCalledOnce();
    expect((await harness.snapshot(SubconsciousTendingDoc, BG))!.gates["topic:root"]?.staged?.sourceWatermarks).toEqual({ "lark:work": "4" });
  });
});
