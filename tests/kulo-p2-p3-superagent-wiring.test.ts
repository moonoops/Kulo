import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { EXTERNAL_AGENT_NODE_CAPABILITIES } from "../packages/env/src/external-agents.js";
import * as P from "@kulo/protocol";
import { AssistantDoc, situationIdFromKey, upsertAssistantCardInDoc } from "../packages/hub/src/assistant-state.js";
import { CONTINUITY_HIGHWATER_FILENAME, GoalConvergenceDoc, readContinuityHighwater } from "../packages/hub/src/goal-convergence.js";
import { ProactiveDeliveryDoc } from "../packages/hub/src/proactive-delivery.js";
import { CoordinatorEventEntry, KuloStateDoc } from "../packages/hub/src/state.js";
import { setSubconsciousRuntimeModeInTx, SubconsciousTendingDoc } from "../packages/hub/src/subconscious-tending.js";
import { ContentPublicationEntry, KuloUserEntry } from "../packages/hub/src/ui-cards.js";
import { createGoalInTx, scheduleCheckBackInTx, WorkContinuityDoc } from "../packages/hub/src/work-continuity.js";
import { executeWorkHandoff, WorkHandoffDoc } from "../packages/hub/src/work-handoff.js";
import { openTestHub } from "./helpers/secure-hub.js";
import {
  allToolResults, collectContextTools, createHubFixture, sendAndWait, textTurn, toolResultText, toolTurn,
} from "./helpers/hub-harness.js";
import { useTempDir, waitFor } from "./helpers/temp-env.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("P2 + P3 Superagent Production Assembly Closure", () => {
  it("1. Env advertises BACKSTAGE_REVIEW_COMPLETION_CAPABILITY & onKuloBackstageWake runs real backstage short inference with voice/forgottenTerms, authorized evidence pass, 4-tier handoff & explainProactiveWhy", async () => {
    expect(EXTERNAL_AGENT_NODE_CAPABILITIES).toContain(P.EXTERNAL_AGENT_COMPLETION_CAPABILITY);
    expect(EXTERNAL_AGENT_NODE_CAPABILITIES).toContain(P.BACKSTAGE_REVIEW_COMPLETION_CAPABILITY);

    let backstageCallCount = 0;
    const seenPrompts: string[] = [];
    const fx = await createHubFixture({
      prefix: "kulo-p2p3-wake-", provider: "openai", modelId: "test-model", config: { model: { apiKey: "" } },
      respond: (req) => {
        const full = JSON.stringify(req);
        if (full.includes("无会话零工具幕后审议引擎") || full.includes("isolated zero-tool backstage review engine")) {
          seenPrompts.push(full);
          backstageCallCount++;
          if (backstageCallCount === 1) {
            return textTurn(JSON.stringify({
              outcome: "needs_evidence",
              disposition: "record",
              whyEvidence: "需核对飞书最近摘要确认构建状态",
              whyDelivery: "待补证后再决定是否交付",
              evidenceQuery: { query: "金丝雀压测", sourceApps: ["lark:default"] },
            }));
          }
          return textTurn(JSON.stringify({
            outcome: "publish_requested",
            disposition: "deliver",
            draftText: "阿卡，刚核对完飞书记录，金丝雀压测已经全部跑通，现在可以推进正式切流了。",
            whyEvidence: "飞书增量摘要确认金丝雀压测 0 错误通过",
            whyDelivery: "改变你下一步切流安排，且当前不在免打扰时段",
          }));
        }
        return textTurn("OK");
      },
    });

    const { hub } = fx;
    vi.spyOn(hub._rt.models, "checkAuth").mockResolvedValue({ type: "oauth" });
    const rootCid = Number(hub.rootConversation.id);
    const now = Date.now();

    // Configure userName, edited relationship.md + forgotten term, active Lark source & active subconscious mode
    const pres = hub.getSettingsView().blocks.presentation;
    await hub.updateSettingsBlock("presentation", pres.revision, { ...pres.value, userName: "阿卡", language: "zh-CN" });
    const rel0 = await hub.identityFiles.read("relationship.md");
    await hub.personality.saveRelationship({
      expected: rel0.version,
      content: "# 协作关系\n- 称呼我阿卡，结论先行\n- 旧项目禁忌词暗影计划\n",
      summary: "偏好与历史词条",
    });
    await hub.personality.addForgottenTerm("暗影计划");

    await hub.harness.commit(async (tx) => {
      const asst = await tx.doc(AssistantDoc);
      asst.lark = { enabled: true, selectedProfiles: ["default"] };
      await setSubconsciousRuntimeModeInTx(tx, "active");
      await createGoalInTx(tx, {
        id: "goal-bs-e2e", topicId: "root", conversationId: rootCid,
        userWords: "盯着金丝雀压测，跑通后告诉我切流", assistantDistillation: "金丝雀压测切流核验",
        stopCondition: "压测通过", deliveryTarget: "root", now,
      });
    }, BG);

    // Seed an authorized Lark digest in AssistantLedger for `fetchAuthorizedEvidence`
    const batch = await hub.assistantLedger.ingestBatch("local", {
      batchId: "b-bs-1", streamId: "s-bs-1", sourceEpoch: "ep-1", driverId: "lark-cli",
      events: [{
        nativeEventId: "ev-canary-ok", eventVersion: "1", appId: "lark:default", appLabel: "飞书",
        sender: "SRE", title: "发布群", body: "金丝雀压测 100% 绿灯", occurredAt: now,
      }],
    }, (s) => s, now);
    await hub.assistantLedger.recordDigest({
      createdAt: now, appId: "lark:default", appLabel: "飞书",
      category: "work", disposition: "notify_brain", urgency: "normal",
      situationKey: "lark:canary", digest: "金丝雀压测 100% 绿灯，零错误",
      eventIds: batch.inserted.map((e) => e.id),
    }, (s) => s);

    await executeWorkHandoff(hub.harness, {
      disposition: "wake_owner", key: "canary-check-1", ownerId: "kulo",
      targetKey: "goal:goal-bs-e2e", targetKind: "goal", priority: true,
      summary: "收到压测阶段完成信号，请复核是否通知用户切流", now: now + 100,
    }, BG);
    const recRes = await hub._rt.reconcileOwnerWakes(BG);
    expect(recRes.dispatched).toContain("canary-check-1:1");
    expect(backstageCallCount).toBe(2);
    expect(seenPrompts[0]).toContain("阿卡");
    expect(seenPrompts[0]).not.toContain("暗影计划");
    expect(seenPrompts[1]).toContain("金丝雀压测 100% 绿灯");

    // Verify bounded ContentPublicationEntry landed (ZERO CoordinatorEventEntry / [COORDINATOR_OK] pollution!)
    const entries = (await hub.rootConversation.entries({ order: "ascending" }, 50, undefined, BG)).items;
    expect(entries.filter(CoordinatorEventEntry.is)).toHaveLength(0);
    const pubs = entries.filter(ContentPublicationEntry.is);
    expect(pubs).toHaveLength(1);
    expect(pubs[0]?.data.fallbackText).toContain("金丝雀压测已经全部跑通");
    const pubRef = `pub:${rootCid}:${Number(pubs[0]!.id)}`;

    // Verify `explainProactiveWhy` resolves by `publicationRef`
    const why = await hub._rt.superagent.explainProactiveWhy({ publicationRef: pubRef });
    expect(why.found).toBe(true);
    expect(why.explanationText).toContain("金丝雀压测 0 错误通过");
  });

  it("2. Passive wake bridge & right-rail noise reduction: active backstage mode settles silent_decided with 0 foreground entries & attach_next privately, while getAssistantItemsSnapshot deduplicates right-rail spam", async () => {
    let nextVerdict: Record<string, unknown> = {
      outcome: "silent_decided", disposition: "record",
      whyEvidence: "群内闲聊无需打扰", whyDelivery: "静默消化",
    };
    const fx = await createHubFixture({
      prefix: "kulo-p2p3-rail-", provider: "openai", modelId: "test-model", config: { model: { apiKey: "" } },
      respond: (req) => {
        const full = JSON.stringify(req);
        if (full.includes("无会话零工具幕后审议引擎") || full.includes("isolated zero-tool backstage review engine")) {
          return textTurn(JSON.stringify(nextVerdict));
        }
        if (full.includes("L1 潜意识整理器")) {
          return textTurn(JSON.stringify({ extractedFacts: [], partialProposals: [], candidates: [] }));
        }
        return textTurn(JSON.stringify({ disposition: "archive", category: "work", urgency: "low", situationKey: "k", digest: "d" }));
      },
    });
    const { hub } = fx;
    vi.spyOn(hub._rt.models, "checkAuth").mockResolvedValue({ type: "oauth" });
    const rootCid = Number(hub.rootConversation.id);
    const now = Date.now();

    await hub.harness.commit(async (tx) => {
      const asst = await tx.doc(AssistantDoc);
      asst.lark = { enabled: true, selectedProfiles: ["default"] };
      await setSubconsciousRuntimeModeInTx(tx, "active");
    }, BG);

    const beforeCount = (await hub.rootConversation.entries({ order: "ascending" }, 50, undefined, BG)).items.length;
    const mkWake = (id: string, title: string, summary: string) => ({
      situationId: situationIdFromKey(id), situationKey: id, title, summary,
      matchedRules: [], isCritical: false, priorUpdatedAt: 0,
      digest: {
        id: 1, createdAt: now, appId: "lark:default", appLabel: "飞书",
        category: "work" as const, disposition: "notify_brain" as const, urgency: "normal" as const,
        digest: summary, eventIds: ["e1"], situationKey: id,
      },
      events: [{
        id: "e1", envId: "local", driverId: "lark-cli" as const, streamId: "s", sourceEpoch: "ep",
        nativeEventId: "ne1", appId: "lark:default", appLabel: "飞书", title, body: summary, occurredAt: now, ingestedAt: now,
      }],
    });

    // (a) `silent_decided` -> 0 entries written to rootConversation!
    const wSilent = await hub._rt.superagent.executeCoordinatorWake(mkWake("lark:silent-1", "下午茶接龙", "奶茶拼单"));
    expect(wSilent.status).toBe("woken");
    expect((await hub.rootConversation.entries({ order: "ascending" }, 50, undefined, BG)).items.length).toBe(beforeCount);

    // (b) `attach_next` -> enqueued in ProactiveDeliveryDoc.attachNext without polluting rootConversation!
    nextVerdict = {
      outcome: "prepared", disposition: "attach_next",
      draftText: "顺带一提：设计规范 v3 文档刚更新到了共享盘。",
      whyEvidence: "与当前项目相关但不紧急", whyDelivery: "暂存至下次对话顺带提及",
    };
    const wAttach = await hub._rt.superagent.executeCoordinatorWake(mkWake("lark:attach-1", "设计规范更新", "v3 已上传"));
    expect(wAttach.status).toBe("woken");
    expect((await hub.rootConversation.entries({ order: "ascending" }, 50, undefined, BG)).items.length).toBe(beforeCount);
    const attachList = (await hub.harness.snapshot(ProactiveDeliveryDoc, BG))?.attachNext?.[String(rootCid)] ?? [];
    expect(attachList.some((a) => a.summary.includes("设计规范 v3"))).toBe(true);

    // (c) Right-rail projection (`getAssistantItemsSnapshot`) deduplicates duplicate auth/fallback & unruled FYI noise while preserving alerts & decisions!
    await hub.harness.commit(async (tx) => {
      const doc = await tx.doc(AssistantDoc);
      upsertAssistantCardInDoc(doc, { situationId: "s-auth-1", situationKey: "k-auth-1", kind: "fyi", sourceApp: "lark:default", sourceLabel: "飞书", title: "飞书鉴权已失效", summary: "旧提示", now: now - 2_000 });
      upsertAssistantCardInDoc(doc, { situationId: "s-auth-1", situationKey: "k-auth-1", kind: "fyi", sourceApp: "lark:default", sourceLabel: "飞书", title: "飞书鉴权已失效", summary: "最新鉴权过期提示", now: now - 500 });
      upsertAssistantCardInDoc(doc, { situationId: "s-fyi-a", situationKey: "k-fyi-a", kind: "fyi", sourceApp: "lark:default", sourceLabel: "飞书", title: "重复低优周报", summary: "第 1 次推送", now: now - 3_000 });
      upsertAssistantCardInDoc(doc, { situationId: "s-fyi-b", situationKey: "k-fyi-b", kind: "fyi", sourceApp: "lark:default", sourceLabel: "飞书", title: "重复低优周报", summary: "第 2 次重复推送", now: now - 100 });
      upsertAssistantCardInDoc(doc, { situationId: "s-alert-keep", situationKey: "k-alert-keep", kind: "alert", sourceApp: "lark:default", sourceLabel: "飞书", title: "线上告警保留", summary: "核心接口延迟升高", now });
    }, BG);
    const dec = await hub.assistantCoordinator.proposeDecisionCard({
      situationKey: "k-dec-keep", sourceApp: "lark:default", sourceLabel: "飞书",
      title: "待确认回复", summary: "确认发送",
      pendingAction: { actionId: "a1", kind: "lark_send_reply", label: "发送", targetLabel: "群", previewText: "ok", driverId: "lark-cli", operation: "im.messages.send", params: {} },
    });
    const projected = (await hub.getAssistantItemsSnapshot()).items;
    expect(projected.some((i) => i.id === dec.id)).toBe(true);
    expect(projected.some((i) => i.title === "线上告警保留")).toBe(true);
    expect(projected.filter((i) => i.title === "重复低优周报")).toHaveLength(1);
    expect(projected.find((i) => i.title === "重复低优周报")?.summary).toBe("第 2 次重复推送");
    expect(projected.filter((i) => i.title === "飞书鉴权已失效")).toHaveLength(1);

    // (d) Quiet-moment L0/L1 subconscious tending pass (`runQuietSubconsciousPass`) executes 0-LLM on unchanged watermark after commit!
    await hub.assistantLedger.recordDigest({
      createdAt: now, appId: "lark:default", appLabel: "飞书",
      category: "work", disposition: "archive", urgency: "low",
      situationKey: "lark:quiet-1", digest: "构建日志已同步归档", eventIds: ["e-q1"],
    }, (s) => s);
    await hub.ambientModel.configure({ mode: "kulo-provider", providerId: "openai", modelId: "test-model" });
    const p1 = await hub._rt.superagent.runQuietSubconsciousPass({ topicId: "root", minQuietGapMs: 0 });
    expect(p1?.status).toBe("completed");
    expect(p1?.watermarkCommitted).toBe(true);
    const p2 = await hub._rt.superagent.runQuietSubconsciousPass({ topicId: "root", minQuietGapMs: 0 });
    expect(p2?.status).toBe("noop_unchanged");
    expect(p2?.llmCalls).toBe(0);
  });

  it("3. P3 Startup backup-restore highwater freeze (Counterexample #15) + tool-layer wave advancement, restored goal reconfirmation & confirmed relationship.md evolution", async () => {
    const stateDir = useTempDir("kulo-p3-boot-state-");
    const workspaceDir = useTempDir("kulo-p3-boot-ws-");
    const identityDir = useTempDir("kulo-p3-boot-id-");
    const backupSqlite = path.join(useTempDir("kulo-p3-snap-"), "kulo-backup.sqlite");

    // Step 1: Open real KuloHub on disk SQLite, create active Goal + CheckBack + WavePlan, then snapshot SQLite before advancing epoch!
    let hub1 = await openTestHub({
      config: { stateDir, mainWorkspaceDir: workspaceDir, identityDir, enableLocalEnv: false, model: { defaultProvider: "openai", defaultModel: "test-model", apiKey: "" } },
    });
    const rootCid1 = Number(hub1.rootConversation.id);
    const now = Date.now();
    await hub1.harness.commit(async (tx) => {
      await createGoalInTx(tx, {
        id: "goal-backup-15", topicId: "root", conversationId: rootCid1,
        userWords: "执行双波次发布核验", assistantDistillation: "双波次发布核验",
        stopCondition: "两波次全部验收", deliveryTarget: "root", now,
      });
      await scheduleCheckBackInTx(tx, {
        id: "cb-backup-15", goalId: "goal-backup-15", topicId: "root", conversationId: rootCid1,
        title: "发布后半小时复查", dueAt: now + 1_800_000, stopCondition: "两波次全部验收", deliveryTarget: "root", now,
      });
    }, BG);
    await hub1._rt.superagent.handleTool({
      action: "create_wave_plan", conversationId: rootCid1, now, goalId: "goal-backup-15",
      authorizedSources: ["lark:ops", "spark:ops"],
      waves: [{ id: "w1", title: "Wave 1", waveSteps: [{ id: "s1", title: "归档长报告", primarySource: "lark:ops", requiredCriteriaIds: ["c1"] }] }],
    });
    expect(fs.existsSync(path.join(stateDir, CONTINUITY_HIGHWATER_FILENAME))).toBe(true);
    const hwEpoch1 = readContinuityHighwater(stateDir).maxEpoch;
    expect(hwEpoch1).toBeGreaterThanOrEqual(1);

    await hub1.close(BG);
    // Take backup of kulo.sqlite at epoch 1
    fs.copyFileSync(path.join(stateDir, "kulo.sqlite"), backupSqlite);

    // Advance continuity-highwater.json to epoch 5 (simulating newer runs before user restored old backupSqlite!)
    fs.writeFileSync(path.join(stateDir, CONTINUITY_HIGHWATER_FILENAME), JSON.stringify({ maxEpoch: hwEpoch1 + 5, lastStateDigest: "newer-epoch" }), "utf8");
    fs.rmSync(path.join(stateDir, "kulo.sqlite-wal"), { force: true });
    fs.rmSync(path.join(stateDir, "kulo.sqlite-shm"), { force: true });
    fs.copyFileSync(backupSqlite, path.join(stateDir, "kulo.sqlite"));

    // Step 2: Reopen KuloHub -> `completeStartup` runs `reconcileGoalConvergenceOnStartup` and MUST auto-freeze Goal, WavePlan, and CheckBack!
    const hub2 = await openTestHub({
      config: { stateDir, mainWorkspaceDir: workspaceDir, identityDir, enableLocalEnv: false, model: { defaultProvider: "openai", defaultModel: "test-model", apiKey: "" } },
    });
    try {
      const [convSnap, contSnap] = await Promise.all([
        hub2.harness.snapshot(GoalConvergenceDoc, BG),
        hub2.harness.snapshot(WorkContinuityDoc, BG),
      ]);
      expect(convSnap?.backupFrozen).toBe(true);
      expect(convSnap?.plans["goal-backup-15"]?.status).toBe("paused");
      expect(contSnap?.goals["goal-backup-15"]?.status).toBe("paused");
      expect(contSnap?.checkBacks["cb-backup-15"]?.status).toBe("paused");
      expect(hub2._rt.checkBackRuntime.armedTimerCount).toBe(0);
    } finally {
      await hub2.close(BG);
    }

    // Step 3: Exercise `kulo_task_board` tool layer end-to-end (reconfirm_restored_goal, advance_wave_step with >400-char upload asset, propose & confirm relationship.md evolution)!
    let phase: "reconfirm_and_wave" | "propose_rel" | "confirm_rel" | "idle" = "idle";
    let proposalId = "", seenResults = 0;
    const toolLog: Record<string, string> = {};
    const fx = await createHubFixture({
      prefix: "kulo-p3-tools-", provider: "openai", modelId: "test-model", config: { model: { apiKey: "" } },
      respond: (req) => {
        if (phase === "idle") return textTurn("OK");
        if (!collectContextTools(req).has("kulo_task_board")) return toolTurn("tool_search", { query: "kulo_task_board", limit: 4 });
        const results = allToolResults(req, "kulo_task_board").slice(seenResults);
        if (phase === "reconfirm_and_wave") {
          if (results.length === 0) {
            return toolTurn("kulo_task_board", { action: "reconfirm_restored_goal", goal_id: "goal-tool-p3", due_in_seconds: 1_800 });
          }
          if (results.length === 1) {
            return toolTurn("kulo_task_board", {
              action: "advance_wave_step", goal_id: "goal-tool-p3", wave_id: "w1", step_id: "s1",
              step_output_json: JSON.stringify({
                state: "ready",
                summary: "已完成长报告归档校验",
                deliverable: `# 深度巡检报告\n${"详细核验章节内容。".repeat(220)}`,
                criteria: [{ id: "c1", result: "passed", evidenceIds: ["ev-1"] }],
              }),
            });
          }
          toolLog.reconfirm = toolResultText(results[0]!);
          toolLog.advance = toolResultText(results[1]!);
          seenResults += results.length;
          phase = "idle";
          return textTurn("波次已解冻并收敛完成");
        }
        if (phase === "propose_rel") {
          if (results.length === 0) {
            return toolTurn("kulo_task_board", {
              action: "propose_relationship_evolution",
              note: "记录用户确认的汇报格式偏好",
              facts_json: JSON.stringify([{ id: "f1", text: "每周发布复盘统一先给三行摘要再附链接", epistemic: "confirmed", sourceKind: "user_entry" }]),
            });
          }
          const out = JSON.parse(toolResultText(results[0]!)) as { proposal: { id: string; unifiedDiff: string } };
          proposalId = out.proposal.id;
          toolLog.relDiff = out.proposal.unifiedDiff;
          seenResults += results.length;
          phase = "idle";
          return textTurn("已生成协作关系变更预览");
        }
        // confirm_rel
        if (results.length === 0) {
          return toolTurn("kulo_task_board", { action: "confirm_relationship_evolution", proposal_id: proposalId });
        }
        toolLog.relConfirm = toolResultText(results[0]!);
        seenResults += results.length;
        phase = "idle";
        return textTurn("已写入 relationship.md");
      },
    });

    const tCid = Number(fx.hub.rootConversation.id);
    await fx.hub.harness.commit(async (tx) => {
      (await tx.doc(AssistantDoc)).lark = { enabled: true, selectedProfiles: ["ops"] };
      await createGoalInTx(tx, {
        id: "goal-tool-p3", topicId: "root", conversationId: tCid,
        userWords: "巡检归档", assistantDistillation: "巡检归档", stopCondition: "完成", deliveryTarget: "root", now,
      });
      await scheduleCheckBackInTx(tx, {
        id: "cb-tool-p3", goalId: "goal-tool-p3", topicId: "root", conversationId: tCid,
        title: "复查", dueAt: now + 900_000, stopCondition: "完成", deliveryTarget: "root", now,
      });
    }, BG);
    await fx.hub._rt.superagent.handleTool({
      action: "create_wave_plan", conversationId: tCid, now, goalId: "goal-tool-p3",
      authorizedSources: ["lark:ops"],
      waves: [{ id: "w1", title: "Wave 1", waveSteps: [{ id: "s1", title: "生成报告", primarySource: "lark:ops", requiredCriteriaIds: ["c1"] }] }],
    });
    // Simulate backup-restore freeze on fx.hub
    fs.writeFileSync(path.join(fx.hub.config.stateDir, CONTINUITY_HIGHWATER_FILENAME), JSON.stringify({ maxEpoch: 99, lastStateDigest: "ahead" }), "utf8");
    const frozenRes = await fx.hub._rt.superagent.reconcileStartup();
    expect(frozenRes.mode).toBe("backup_restore_frozen");

    // Automatic turn attempting `reconfirm_restored_goal` MUST be denied with 403!
    await expect(fx.hub._rt.superagent.handleTool({
      action: "reconfirm_restored_goal", conversationId: tCid, automaticTurn: true, goalId: "goal-tool-p3", now,
    })).rejects.toMatchObject({ status: 403 });

    phase = "reconfirm_and_wave";
    await sendAndWait(fx.hub, "确认恢复巡检归档任务并执行第一波次");
    const advParsed = JSON.parse(toolLog.advance!) as { settled: { outcome: string; goalCompleted: boolean; plan: { waves: Array<{ waveSteps: Array<{ assetId?: string }> }> } } };
    expect(advParsed.settled.outcome).toBe("accepted");
    expect(advParsed.settled.goalCompleted).toBe(true);
    expect(advParsed.settled.plan.waves[0]?.waveSteps[0]?.assetId).toBeTruthy();

    phase = "propose_rel";
    await sendAndWait(fx.hub, "帮我把每周发布复盘先给三行摘要的习惯整理个预览");
    expect(proposalId).toBeTruthy();
    expect(toolLog.relDiff).toContain("+");
    expect((await fx.hub.identityFiles.read("relationship.md")).exists).toBe(false);

    phase = "confirm_rel";
    await sendAndWait(fx.hub, "确认同意应用这条协作关系更新");
    await waitFor(async () => (await fx.hub.identityFiles.read("relationship.md")).exists);
    expect((await fx.hub.identityFiles.read("relationship.md")).content).toContain("每周发布复盘统一先给三行摘要再附链接");
  });
});
