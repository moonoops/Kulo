import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { ConversationId, EntryId } from "@earendil-works/pi-durable";
import { EXTERNAL_AGENT_NODE_CAPABILITIES } from "../packages/env/src/external-agents.js";
import * as P from "@kulo/protocol";
import { ActionConfirmationsDoc } from "../packages/hub/src/action-confirmations.js";
import { AssistantDoc, setQuietHoursInDoc, situationIdFromKey, upsertAssistantCardInDoc } from "../packages/hub/src/assistant-state.js";
import { BackstageBudgetDoc } from "../packages/hub/src/backstage-review.js";
import { DeliveryReceiptDoc } from "../packages/hub/src/delivery-receipts.js";
import { CONTINUITY_HIGHWATER_FILENAME, GoalConvergenceDoc, readContinuityHighwater, verifyExternalEffectInHub } from "../packages/hub/src/goal-convergence.js";
import { cancelProactiveDeliveriesForDeletedEventsInTx, ProactiveDeliveryDoc } from "../packages/hub/src/proactive-delivery.js";
import { resolveScheduleCallerFromState } from "../packages/hub/src/schedule-authority.js";
import { CoordinatorEventEntry, KuloStateDoc } from "../packages/hub/src/state.js";
import { setSubconsciousRuntimeModeInTx, SubconsciousTendingDoc } from "../packages/hub/src/subconscious-tending.js";
import { ContentPublicationEntry, KuloUserEntry } from "../packages/hub/src/ui-cards.js";
import { createGoalInTx, scheduleCheckBackInTx, WorkContinuityDoc } from "../packages/hub/src/work-continuity.js";
import { executeWorkHandoff, transferWorkAuthorityInTx, WorkHandoffDoc } from "../packages/hub/src/work-handoff.js";
import { openTestHub } from "./helpers/secure-hub.js";
import { allToolResults, collectContextTools, createHubFixture, sendAndWait, textTurn, toolResultText, toolTurn } from "./helpers/hub-harness.js";
import { useTempDir, waitFor } from "./helpers/temp-env.js";

afterEach(() => vi.restoreAllMocks());

function mkReadyWorkerTicket(id: string, summary: string, deliverable: string, attachment?: P.ChatAttachment): P.TicketRecord {
  const report: P.WorkerReportRecord = { state: "ready", summary, deliverable, ...(attachment ? { attachments: [attachment] } : {}), at: Date.now() };
  return {
    id, commandId: `cmd:${id}`, title: id, goal: summary, role: "kulo", status: "ready",
    envId: "local", workspaceDir: "", workerConversationId: 0, projectRevision: 1, runEpoch: 1,
    createdAt: 1_000, updatedAt: 2_000, latestReport: report,
    finalRelay: { state: "sent", runEpoch: 1, summary, updatedAt: 2_000 },
    delegation: { id: `del:${id}`, fingerprint: "fp", rootTicketId: id, mode: "standard", reworkCount: 0, owner: { provider: "kulo" }, executor: { envId: "local", role: "kulo", bindingKey: "local" } },
  };
}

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
              outcome: "needs_evidence", disposition: "record",
              whyEvidence: "需核对飞书最近摘要确认构建状态", whyDelivery: "待补证后再决定是否交付",
              evidenceQuery: { query: "金丝雀压测", sourceApps: ["lark:default"] },
            }));
          }
          return textTurn(JSON.stringify({
            outcome: "publish_requested", disposition: "deliver",
            draftText: "阿卡，刚核对完飞书记录，金丝雀压测已经全部跑通，现在可以推进正式切流了。",
            whyEvidence: "飞书增量摘要确认金丝雀压测 0 错误通过", whyDelivery: "改变你下一步切流安排，且当前不在免打扰时段",
          }));
        }
        return textTurn("OK");
      },
    });

    const { hub } = fx;
    vi.spyOn(hub._rt.models, "checkAuth").mockResolvedValue({ type: "oauth" });
    const rootCid = Number(hub.rootConversation.id), now = Date.now();
    const pres = hub.getSettingsView().blocks.presentation;
    await hub.updateSettingsBlock("presentation", pres.revision, { ...pres.value, userName: "阿卡", language: "zh-CN" });
    const rel0 = await hub.identityFiles.read("relationship.md");
    await hub.personality.saveRelationship({ expected: rel0.version, content: "# 协作关系\n- 称呼我阿卡，结论先行\n- 旧项目禁忌词暗影计划\n", summary: "偏好与历史词条" });
    await hub.personality.addForgottenTerm("暗影计划");

    await hub.harness.commit(async (tx) => {
      (await tx.doc(AssistantDoc)).lark = { enabled: true, selectedProfiles: ["default"] };
      await setSubconsciousRuntimeModeInTx(tx, "active");
      await createGoalInTx(tx, {
        id: "goal-bs-e2e", topicId: "root", conversationId: rootCid,
        userWords: "盯着金丝雀压测，跑通后告诉我切流", assistantDistillation: "金丝雀压测切流核验", stopCondition: "压测通过", deliveryTarget: "root", now,
      });
    }, BG);

    const batch = await hub.assistantLedger.ingestBatch("local", {
      batchId: "b-bs-1", streamId: "s-bs-1", sourceEpoch: "ep-1", driverId: "lark-cli",
      events: [{ nativeEventId: "ev-canary-ok", eventVersion: "1", appId: "lark:default", appLabel: "飞书", sender: "SRE", title: "发布群", body: "金丝雀压测 100% 绿灯", occurredAt: now }],
    }, (s) => s, now);
    await hub.assistantLedger.recordDigest({
      createdAt: now, appId: "lark:default", appLabel: "飞书", category: "work", disposition: "notify_brain", urgency: "normal",
      situationKey: "lark:canary", digest: "金丝雀压测 100% 绿灯，零错误", eventIds: batch.inserted.map((e) => e.id),
    }, (s) => s);

    await executeWorkHandoff(hub.harness, {
      disposition: "wake_owner", key: "canary-check-1", ownerId: "kulo",
      targetKey: "goal:goal-bs-e2e", targetKind: "goal", priority: true, summary: "收到压测阶段完成信号，请复核是否通知用户切流", now: now + 100,
    }, BG);
    const recRes = await hub._rt.reconcileOwnerWakes(BG);
    expect(recRes.dispatched).toContain("canary-check-1:1");
    expect(backstageCallCount).toBe(2);
    expect(seenPrompts[0]).toContain("阿卡");
    expect(seenPrompts[0]).not.toContain("暗影计划");
    expect(seenPrompts[1]).toContain("金丝雀压测 100% 绿灯");

    const entries = (await hub.rootConversation.entries({ order: "ascending" }, 50, undefined, BG)).items;
    expect(entries.filter(CoordinatorEventEntry.is)).toHaveLength(0);
    const pubs = entries.filter(ContentPublicationEntry.is);
    expect(pubs).toHaveLength(1);
    const pubRef = `pub:${rootCid}:${Number(pubs[0]!.id)}`;
    const why = await hub._rt.superagent.explainProactiveWhy({ publicationRef: pubRef });
    expect(why.found).toBe(true);
    expect(why.explanationText).toContain("金丝雀压测 0 错误通过");
  });

  it("2. Passive wake bridge & right-rail noise reduction: silent_decided & attach_next return 'skipped' (zero fake 'woken' HA voice trigger), 0 foreground entries, and right-rail projection deduplicates FYI spam", async () => {
    let nextVerdict: Record<string, unknown> = { outcome: "silent_decided", disposition: "record", whyEvidence: "群内闲聊无需打扰", whyDelivery: "静默消化" };
    const fx = await createHubFixture({
      prefix: "kulo-p2p3-rail-", provider: "openai", modelId: "test-model", config: { model: { apiKey: "" } },
      respond: (req) => {
        const full = JSON.stringify(req);
        if (full.includes("无会话零工具幕后审议引擎") || full.includes("isolated zero-tool backstage review engine")) return textTurn(JSON.stringify(nextVerdict));
        if (full.includes("L1 潜意识整理器")) return textTurn(JSON.stringify({ extractedFacts: [], partialProposals: [], candidates: [] }));
        return textTurn(JSON.stringify({ disposition: "archive", category: "work", urgency: "low", situationKey: "k", digest: "d" }));
      },
    });
    const { hub } = fx;
    vi.spyOn(hub._rt.models, "checkAuth").mockResolvedValue({ type: "oauth" });
    const rootCid = Number(hub.rootConversation.id), now = Date.now();

    await hub.harness.commit(async (tx) => {
      (await tx.doc(AssistantDoc)).lark = { enabled: true, selectedProfiles: ["default"] };
      await setSubconsciousRuntimeModeInTx(tx, "active");
    }, BG);

    const beforeCount = (await hub.rootConversation.entries({ order: "ascending" }, 50, undefined, BG)).items.length;
    const mkWake = async (id: string, title: string, summary: string) => {
      const b = await hub.assistantLedger.ingestBatch("local", {
        batchId: `b-${id}`, streamId: "s", sourceEpoch: "ep", driverId: "lark-cli",
        events: [{ nativeEventId: `ne-${id}`, eventVersion: "1", appId: "lark:default", appLabel: "飞书", title, body: summary, occurredAt: now }],
      }, (s) => s, now);
      const ev = b.inserted[0]!;
      return {
        situationId: situationIdFromKey(id), situationKey: id, title, summary, matchedRules: [], isCritical: false, priorUpdatedAt: 0,
        digest: { id: 1, createdAt: now, appId: "lark:default", appLabel: "飞书", category: "work" as const, disposition: "notify_brain" as const, urgency: "normal" as const, digest: summary, eventIds: [ev.id], situationKey: id },
        events: [ev],
      };
    };

    const wSilent = await hub._rt.superagent.executeCoordinatorWake(await mkWake("lark:silent-1", "下午茶接龙", "奶茶拼单"));
    expect(wSilent.status).toBe("skipped");
    expect((await hub.rootConversation.entries({ order: "ascending" }, 50, undefined, BG)).items.length).toBe(beforeCount);

    nextVerdict = { outcome: "prepared", disposition: "attach_next", draftText: "顺带一提：设计规范 v3 文档刚更新到了共享盘。", whyEvidence: "与当前项目相关但不紧急", whyDelivery: "暂存至下次对话顺带提及" };
    const wAttach = await hub._rt.superagent.executeCoordinatorWake(await mkWake("lark:attach-1", "设计规范更新", "v3 已上传"));
    expect(wAttach.status).toBe("skipped");
    expect((await hub.rootConversation.entries({ order: "ascending" }, 50, undefined, BG)).items.length).toBe(beforeCount);
    const attachList = (await hub.harness.snapshot(ProactiveDeliveryDoc, BG))?.attachNext?.[String(rootCid)] ?? [];
    expect(attachList.some((a) => a.summary.includes("设计规范 v3"))).toBe(true);

    await hub.harness.commit(async (tx) => {
      const doc = await tx.doc(AssistantDoc);
      upsertAssistantCardInDoc(doc, { situationId: "s-auth-1", situationKey: "k-auth-1", kind: "fyi", sourceApp: "lark:default", sourceLabel: "飞书", title: "飞书鉴权已失效", summary: "旧提示", now: now - 2_000 });
      upsertAssistantCardInDoc(doc, { situationId: "s-auth-1", situationKey: "k-auth-1", kind: "fyi", sourceApp: "lark:default", sourceLabel: "飞书", title: "飞书鉴权已失效", summary: "最新鉴权过期提示", now: now - 500 });
      upsertAssistantCardInDoc(doc, { situationId: "s-fyi-a", situationKey: "k-fyi-a", kind: "fyi", sourceApp: "lark:default", sourceLabel: "飞书", title: "重复低优周报", summary: "第 1 次推送", now: now - 3_000 });
      upsertAssistantCardInDoc(doc, { situationId: "s-fyi-b", situationKey: "k-fyi-b", kind: "fyi", sourceApp: "lark:default", sourceLabel: "飞书", title: "重复低优周报", summary: "第 2 次重复推送", now: now - 100 });
      upsertAssistantCardInDoc(doc, { situationId: "s-alert-keep", situationKey: "k-alert-keep", kind: "alert", sourceApp: "lark:default", sourceLabel: "飞书", title: "线上告警保留", summary: "核心接口延迟升高", now });
    }, BG);
    const dec = await hub.assistantCoordinator.proposeDecisionCard({
      situationKey: "k-dec-keep", sourceApp: "lark:default", sourceLabel: "飞书", title: "待确认回复", summary: "确认发送",
      pendingAction: { actionId: "a1", kind: "lark_send_reply", label: "发送", targetLabel: "群", previewText: "ok", driverId: "lark-cli", operation: "im.messages.send", params: {} },
    });
    const projected = (await hub.getAssistantItemsSnapshot()).items;
    expect(projected.some((i) => i.id === dec.id)).toBe(true);
    expect(projected.some((i) => i.title === "线上告警保留")).toBe(true);
    expect(projected.filter((i) => i.title === "重复低优周报")).toHaveLength(1);
    expect(projected.filter((i) => i.title === "飞书鉴权已失效")).toHaveLength(1);

    await hub.assistantLedger.recordDigest({ createdAt: now, appId: "lark:default", appLabel: "飞书", category: "work", disposition: "archive", urgency: "low", situationKey: "lark:quiet-1", digest: "构建日志已同步归档", eventIds: ["e-q1"] }, (s) => s);
    await hub.ambientModel.configure({ mode: "kulo-provider", providerId: "openai", modelId: "test-model" });
    const p1 = await hub._rt.superagent.runQuietSubconsciousPass({ topicId: "root", minQuietGapMs: 0 });
    expect(p1?.status).toBe("completed");
    const p2 = await hub._rt.superagent.runQuietSubconsciousPass({ topicId: "root", minQuietGapMs: 0 });
    expect(p2?.status).toBe("noop_unchanged");
    expect(p2?.llmCalls).toBe(0);
  });

  it("3. P3 Startup backup-restore highwater freeze + kulo_task_board tool layer without step_output_json: blocks frozen check_back resume, verifies real persisted Worker ticket/upload asset, and applies cross-turn relationship.md diff", async () => {
    const stateDir = useTempDir("kulo-p3-boot-state-"), workspaceDir = useTempDir("kulo-p3-boot-ws-"), identityDir = useTempDir("kulo-p3-boot-id-");
    const backupSqlite = path.join(useTempDir("kulo-p3-snap-"), "kulo-backup.sqlite");

    const hub1 = await openTestHub({
      config: { stateDir, mainWorkspaceDir: workspaceDir, identityDir, enableLocalEnv: false, model: { defaultProvider: "openai", defaultModel: "test-model", apiKey: "" } },
    });
    const rootCid1 = Number(hub1.rootConversation.id), now = Date.now();
    await hub1.harness.commit(async (tx) => {
      (await tx.doc(AssistantDoc)).lark = { enabled: true, selectedProfiles: ["ops"] };
      (await tx.doc(AssistantDoc)).spark = { enabled: true };
      await createGoalInTx(tx, { id: "goal-backup-15", topicId: "root", conversationId: rootCid1, userWords: "双波次发布核验", assistantDistillation: "双波次发布核验", stopCondition: "全部验收", deliveryTarget: "root", now });
      await scheduleCheckBackInTx(tx, { id: "cb-backup-15", goalId: "goal-backup-15", topicId: "root", conversationId: rootCid1, title: "复查", dueAt: now + 1_800_000, stopCondition: "全部验收", deliveryTarget: "root", now });
    }, BG);
    await hub1._rt.superagent.handleTool({
      action: "create_wave_plan", conversationId: rootCid1, now, goalId: "goal-backup-15", authorizedSources: ["lark:ops", "spark:ops"],
      waves: [{ id: "w1", title: "Wave 1", waveSteps: [{ id: "s1", title: "归档长报告", primarySource: "lark:ops", requiredCriteriaIds: ["c1"] }] }],
    });
    const hwEpoch1 = readContinuityHighwater(stateDir).maxEpoch;
    expect(hwEpoch1).toBeGreaterThanOrEqual(1);
    await hub1.close(BG);
    fs.copyFileSync(path.join(stateDir, "kulo.sqlite"), backupSqlite);

    fs.writeFileSync(path.join(stateDir, CONTINUITY_HIGHWATER_FILENAME), JSON.stringify({ maxEpoch: hwEpoch1 + 5, lastStateDigest: "newer-epoch" }), "utf8");
    fs.rmSync(path.join(stateDir, "kulo.sqlite-wal"), { force: true });
    fs.rmSync(path.join(stateDir, "kulo.sqlite-shm"), { force: true });
    fs.copyFileSync(backupSqlite, path.join(stateDir, "kulo.sqlite"));

    const hub2 = await openTestHub({
      config: { stateDir, mainWorkspaceDir: workspaceDir, identityDir, enableLocalEnv: false, model: { defaultProvider: "openai", defaultModel: "test-model", apiKey: "" } },
    });
    try {
      const [convSnap, contSnap] = await Promise.all([hub2.harness.snapshot(GoalConvergenceDoc, BG), hub2.harness.snapshot(WorkContinuityDoc, BG)]);
      expect(convSnap?.backupFrozen).toBe(true);
      expect(convSnap?.plans["goal-backup-15"]?.status).toBe("paused");
      expect(contSnap?.goals["goal-backup-15"]?.status).toBe("paused");
      expect(contSnap?.checkBacks["cb-backup-15"]?.status).toBe("paused");
      expect(hub2._rt.checkBackRuntime.armedTimerCount).toBe(0);
    } finally {
      await hub2.close(BG);
    }

    let phase: "try_frozen_cb" | "reconfirm_and_wave" | "propose_rel" | "confirm_rel" | "idle" = "idle";
    let proposalId = "", seenResults = 0, inspectedBoardSchema: Record<string, unknown> | undefined;
    const toolLog: Record<string, string> = {};
    const fx = await createHubFixture({
      prefix: "kulo-p3-tools-", provider: "openai", modelId: "test-model", config: { model: { apiKey: "" } },
      respond: (req) => {
        if (phase === "idle") return textTurn("OK");
        const toolsSet = collectContextTools(req);
        if (!toolsSet.has("kulo_task_board")) return toolTurn("tool_search", { query: "kulo_task_board", limit: 4 });
        const rawBoardTool = req.tools?.find((t) => t.name === "kulo_task_board") as { parameters?: { properties?: Record<string, unknown> } } | undefined;
        inspectedBoardSchema ??= rawBoardTool?.parameters?.properties ?? {};
        const results = allToolResults(req, "kulo_task_board").slice(seenResults);
        if (phase === "try_frozen_cb") {
          if (results.length === 0) return toolTurn("kulo_task_board", { action: "control_check_back", check_back_id: "cb-tool-p3", check_back_action: "resume" });
          toolLog.frozenCb = toolResultText(results[0]!); seenResults += results.length; phase = "idle"; return textTurn("已拦截冻结复查恢复");
        }
        if (phase === "reconfirm_and_wave") {
          if (results.length === 0) return toolTurn("kulo_task_board", { action: "reconfirm_restored_goal", goal_id: "goal-tool-p3", due_in_seconds: 1_800 });
          if (results.length === 1) return toolTurn("kulo_task_board", { action: "advance_wave_step", goal_id: "goal-tool-p3", wave_id: "w1", step_id: "s1", ticket_id: "tk-real-p3" });
          toolLog.reconfirm = toolResultText(results[0]!); toolLog.advance = toolResultText(results[1]!);
          seenResults += results.length; phase = "idle"; return textTurn("波次已解冻并收敛完成");
        }
        if (phase === "propose_rel") {
          if (results.length === 0) {
            return toolTurn("kulo_task_board", {
              action: "propose_relationship_evolution", note: "记录用户确认的汇报格式偏好",
              facts_json: JSON.stringify([{ id: "f1", text: "每周发布复盘统一先给三行摘要再附链接", epistemic: "confirmed", sourceKind: "user_entry" }]),
            });
          }
          const out = JSON.parse(toolResultText(results[0]!)) as { proposal: { id: string; unifiedDiff: string } };
          proposalId = out.proposal.id; toolLog.relDiff = out.proposal.unifiedDiff; seenResults += results.length; phase = "idle"; return textTurn("已生成预览");
        }
        if (results.length === 0) return toolTurn("kulo_task_board", { action: "confirm_relationship_evolution", proposal_id: proposalId });
        toolLog.relConfirm = toolResultText(results[0]!); seenResults += results.length; phase = "idle"; return textTurn("已写入 relationship.md");
      },
    });

    const tCid = Number(fx.hub.rootConversation.id);
    const longReportText = `# 深度巡检报告\n${"经真实工单执行完成全量指标核验并生成托管附件。".repeat(45)}`;
    const realSavedUpload = fx.hub.uploads.saveUpload({
      name: "report-p3.md", mimeType: "text/markdown", bytes: Buffer.from(longReportText, "utf8"), ownerId: `conversation:${tCid}`,
    });
    await fx.hub.harness.commit(async (tx) => {
      (await tx.doc(AssistantDoc)).lark = { enabled: true, selectedProfiles: ["ops"] };
      (await tx.doc(KuloStateDoc)).tickets["tk-real-p3"] = mkReadyWorkerTicket(
        "tk-real-p3", "已完成长报告归档校验", longReportText,
        { id: realSavedUpload.id, name: "report-p3.md", mimeType: "text/markdown", size: Buffer.byteLength(longReportText), kind: "file", url: `/api/uploads/${realSavedUpload.id}` },
      );
      await createGoalInTx(tx, { id: "goal-tool-p3", topicId: "root", conversationId: tCid, userWords: "巡检归档", assistantDistillation: "巡检归档", stopCondition: "完成", deliveryTarget: "root", now });
      await scheduleCheckBackInTx(tx, { id: "cb-tool-p3", goalId: "goal-tool-p3", topicId: "root", conversationId: tCid, title: "复查", dueAt: now + 900_000, stopCondition: "完成", deliveryTarget: "root", now });
    }, BG);
    await fx.hub._rt.superagent.handleTool({
      action: "create_wave_plan", conversationId: tCid, now, goalId: "goal-tool-p3", authorizedSources: ["lark:ops"],
      waves: [{ id: "w1", title: "Wave 1", waveSteps: [{ id: "s1", title: "生成报告", primarySource: "lark:ops", requiredCriteriaIds: ["c1"] }] }],
    });

    fs.writeFileSync(path.join(fx.hub.config.stateDir, CONTINUITY_HIGHWATER_FILENAME), JSON.stringify({ maxEpoch: 99, lastStateDigest: "ahead" }), "utf8");
    expect((await fx.hub._rt.superagent.reconcileStartup()).mode).toBe("backup_restore_frozen");

    phase = "try_frozen_cb";
    await sendAndWait(fx.hub, "尝试直接恢复被备份冻结的定时复查");
    expect(inspectedBoardSchema).toBeDefined();
    expect(Object.prototype.hasOwnProperty.call(inspectedBoardSchema ?? {}, "step_output_json")).toBe(false);
    expect(toolLog.frozenCb).toContain( fx.hub ? "检测" : "");

    phase = "reconfirm_and_wave";
    await sendAndWait(fx.hub, "确认恢复巡检归档任务并执行第一波次");
    const advParsed = JSON.parse(toolLog.advance!) as { settled: { outcome: string; goalCompleted: boolean; plan: { waves: Array<{ waveSteps: Array<{ assetId?: string }> }> } } };
    expect(advParsed.settled.outcome).toBe("accepted");
    expect(advParsed.settled.goalCompleted).toBe(true);
    expect(advParsed.settled.plan.waves[0]?.waveSteps[0]?.assetId).toBeTruthy();

    phase = "propose_rel";
    await sendAndWait(fx.hub, "帮我把每周发布复盘先给三行摘要的习惯整理个预览");
    expect(proposalId).toBeTruthy();
    expect((await fx.hub.identityFiles.read("relationship.md")).exists).toBe(false);

    phase = "confirm_rel";
    await sendAndWait(fx.hub, "确认同意应用这条协作关系更新");
    await waitFor(async () => (await fx.hub.identityFiles.read("relationship.md")).exists);
    expect((await fx.hub.identityFiles.read("relationship.md")).content).toContain("每周发布复盘统一先给三行摘要再附链接");
  });

  it("4. P3-01/P3-03/P3-05/MF-1 production wave verification: transferred member Goal creates wave plan, missing/fake evidence never synthesizes 'ready', post-reserve runner throw settles in_flight, and verifyExternalEffectInHub enforces durable receipts", async () => {
    const fx = await createHubFixture({
      prefix: "kulo-p3-real-wave-", provider: "openai", modelId: "test-model", config: { model: { apiKey: "" } },
      respond: () => textTurn("OK"),
    });
    const { hub } = fx;
    const rootCid = Number(hub.rootConversation.id), now = Date.now();
    const coderConv = await hub.harness.createConversation({ ownership: { kind: "ownerless" } }, BG);
    const coderCid = Number(coderConv.id);

    // Item 1 (MF-1): Member direct-chat Goal transferred to `owner === "kulo"` creates wave plan from `rootCid`!
    const handoffEid = await hub.harness.commit(async (tx) => {
      const [st, asst] = await Promise.all([tx.doc(KuloStateDoc), tx.doc(AssistantDoc)]);
      asst.lark = { enabled: true, selectedProfiles: ["ops"] };
      st.topics!["topic-coder"] = { id: "topic-coder", conversationId: coderCid, title: "Coder", collaboration: { kind: "direct", members: ["coder"], revision: 1 }, createdAt: now, updatedAt: now };
      st.conversationToTopic[String(coderCid)] = "topic-coder";
      st.workspaceAgents ??= {};
      st.workspaceAgents.coder = { id: "coder", name: "Coder", topicId: "topic-coder", instructions: "", memory: "", revision: 1, assistant: { defaultProvider: "openai", defaultModel: "test-model", thinkingLevel: "off" } };
      await createGoalInTx(tx, { id: "goal-transferred-member", topicId: "topic-coder", conversationId: coderCid, owner: "coder", userWords: "移交 Kulo 收口", assistantDistillation: "移交 Kulo 多波次收口", stopCondition: "完成", deliveryTarget: "topic-coder", now });
      await createGoalInTx(tx, { id: "goal-real-ev", topicId: "root", conversationId: rootCid, userWords: "真实证据验收", assistantDistillation: "真实证据验收", stopCondition: "证据核实", deliveryTarget: "root", now });
      const handoffEntry = await tx.appendEntry(KuloUserEntry, coderCid as ConversationId, {
        data: { kuloContentVersion: 1, text: "移交给 @kulo 负责跟进", attachments: [], requestId: "req-xfer", createdAt: now },
        model: [{ role: "user", content: "移交给 @kulo 负责跟进", timestamp: now }],
      });
      return Number(handoffEntry.id as EntryId);
    }, BG);
    await hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      const coderCaller = resolveScheduleCallerFromState(st, { conversationId: coderCid, topicId: "topic-coder", isAutomaticTurn: false });
      await transferWorkAuthorityInTx(tx, { caller: coderCaller, targetKey: "goal:goal-transferred-member", kind: "goal", topicId: "topic-coder", mode: "owner", targetAgentId: "kulo", grantedByEntryId: handoffEid, now });
    }, BG);

    const xferPlan = await hub._rt.superagent.handleTool({
      action: "create_wave_plan", conversationId: rootCid, now, goalId: "goal-transferred-member",
      authorizedSources: ["lark:ops"], waves: [{ id: "w1", waveSteps: [{ id: "s1", title: "Kulo 接管波次", primarySource: "lark:ops", requiredCriteriaIds: ["c-xfer"] }] }],
    }) as { plan: { goalId: string; status: string } };
    expect(xferPlan.plan.goalId).toBe("goal-transferred-member");
    expect(xferPlan.plan.status).toBe("active");

    // Item 4 (P3-01): Default production runner with 0 ticket & 0 evidence NEVER synthesizes `ready`; fake `ev-does-not-exist` FAILS verification; real ledger event + real upload PASSES!
    await hub._rt.superagent.handleTool({
      action: "create_wave_plan", conversationId: rootCid, now, goalId: "goal-real-ev",
      authorizedSources: ["lark:ops"], waves: [{ id: "w1", waveSteps: [{ id: "s1", title: "核验真实飞书事件", primarySource: "lark:ops", requiredCriteriaIds: ["c-ev"] }] }],
    });

    const noEvRes = await hub._rt.superagent.handleTool({
      action: "advance_wave_step", conversationId: rootCid, now: now + 10, goalId: "goal-real-ev", waveId: "w1", stepId: "s1",
    }) as { settled: { outcome: string; goalCompleted: boolean; goal: { status: string } } };
    expect(noEvRes.settled.outcome).toBe("rework_scheduled");
    expect(noEvRes.settled.goalCompleted).toBe(false);
    expect(noEvRes.settled.goal.status).toBe("active");

    const fakeEvRes = await hub._rt.superagent.handleTool({
      action: "advance_wave_step", conversationId: rootCid, now: now + 20, goalId: "goal-real-ev", waveId: "w1", stepId: "s1",
      evidenceIds: ["ev-does-not-exist"],
    }) as { settled: { outcome: string; goalCompleted: boolean; goal: { status: string } } };
    expect(fakeEvRes.settled.outcome).toBe("circuit_broken");
    expect(fakeEvRes.settled.goalCompleted).toBe(false);
    expect(fakeEvRes.settled.goal.status).toBe("blocked");

    // Fresh goal with REAL ingested AssistantLedger event + REAL conversation-scoped upload asset converges!
    const batch = await hub.assistantLedger.ingestBatch("local", {
      batchId: "b-real-ev", streamId: "s-ev", sourceEpoch: "ep-1", driverId: "lark-cli",
      events: [{ nativeEventId: "ne-real-1", eventVersion: "1", appId: "lark:ops", appLabel: "飞书", title: "巡检群", body: "核心节点压测与回滚演练全部通过", occurredAt: now }],
    }, (s) => s, now);
    const realLedgerEvId = batch.inserted[0]!.id;
    const realAsset = hub.uploads.saveUpload({ name: "proof.txt", mimeType: "text/plain", bytes: Buffer.from("verified proof payload", "utf8"), ownerId: `conversation:${rootCid}` });

    await hub.harness.commit((tx) => createGoalInTx(tx, { id: "goal-real-pass", topicId: "root", conversationId: rootCid, userWords: "真实账本证据通过", assistantDistillation: "真实账本证据通过", stopCondition: "完成", deliveryTarget: "root", now }), BG);
    await hub._rt.superagent.handleTool({
      action: "create_wave_plan", conversationId: rootCid, now, goalId: "goal-real-pass",
      authorizedSources: ["lark:ops"], waves: [{ id: "w1", waveSteps: [{ id: "s1", title: "核验真实事件与资产", primarySource: "lark:ops", requiredCriteriaIds: ["c-real"] }] }],
    });
    const realPassRes = await hub._rt.superagent.handleTool({
      action: "advance_wave_step", conversationId: rootCid, now: now + 30, goalId: "goal-real-pass", waveId: "w1", stepId: "s1",
      evidenceIds: [realLedgerEvId], assetIds: [realAsset.id],
    }) as { settled: { outcome: string; goalCompleted: boolean; goal: { status: string } } };
    expect(realPassRes.settled.outcome).toBe("accepted");
    expect(realPassRes.settled.goalCompleted).toBe(true);
    expect(realPassRes.settled.goal.status).toBe("completed");

    // Item 5 (P3-03): Custom `waveRunner` throwing unauthorized source error post-reserve settles step out of `in_flight`!
    await hub.harness.commit((tx) => createGoalInTx(tx, { id: "goal-throw-settle", topicId: "root", conversationId: rootCid, userWords: "异常结算", assistantDistillation: "异常必结算", stopCondition: "完成", deliveryTarget: "root", now }), BG);
    await hub._rt.superagent.handleTool({
      action: "create_wave_plan", conversationId: rootCid, now, goalId: "goal-throw-settle",
      authorizedSources: ["lark:ops"], waves: [{ id: "w1", waveSteps: [{ id: "s1", title: "抛错步骤", primarySource: "lark:ops", requiredCriteriaIds: ["c-err"] }] }],
    });
    hub._rt.superagent.setWaveStepRunner(async () => ({ summary: "越权备用源", sourceUnavailable: true, requestedFallbackSource: "slack:unauthorized" }));
    await expect(hub._rt.superagent.handleTool({
      action: "advance_wave_step", conversationId: rootCid, now: now + 40, goalId: "goal-throw-settle", waveId: "w1", stepId: "s1",
    })).rejects.toMatchObject({ status: 403, code: "unauthorized_source_expansion" });
    hub._rt.superagent.setWaveStepRunner(undefined);
    const settledAfterThrow = (await hub.harness.snapshot(GoalConvergenceDoc, BG))?.plans["goal-throw-settle"]?.waves[0]?.waveSteps[0];
    expect(settledAfterThrow?.inFlight).toBeUndefined();
    expect(settledAfterThrow?.status).not.toBe("in_flight");

    // Item 6 (P3-05): Production `verifyExternalEffectInHub` checks DeliveryReceiptDoc, ActionConfirmationsDoc & Ticket outwardActions (Fail-Closed `"unknown"` otherwise)
    const mkProbe = (externalEffectKey: string) => ({ goalId: "goal-real-pass", waveId: "w1", stepId: "s1", externalEffectKey, reservedGeneration: 1, reservedAuthEpoch: "" });
    expect((await verifyExternalEffectInHub(hub.harness, mkProbe("missing-receipt-key"))).status).toBe("unknown");

    await hub.harness.commit(async (tx) => {
      const dr = await tx.doc(DeliveryReceiptDoc, "ext-deliv-ok", { action: "lark.append", fingerprint: "fp" });
      Object.assign(dr, { phase: "complete", ack: { ok: true }, updatedAt: now });
      const ac = await tx.doc(ActionConfirmationsDoc);
      ac.byId["conf-approved"] = { id: "conf-approved", cardId: "card-1", conversationId: rootCid, fingerprint: "fp-1", status: "approved", effect: "confirmed", payload: { kind: "host_action", requestId: "req-host-1" } as never, createdAt: now, updatedAt: now };
      ac.byId["conf-denied"] = { id: "conf-denied", cardId: "card-2", conversationId: rootCid, fingerprint: "fp-2", status: "denied", effect: "none", payload: { kind: "host_action", requestId: "req-host-2" } as never, createdAt: now, updatedAt: now };
      const st = await tx.doc(KuloStateDoc);
      st.tickets["tk-outward"] = { ...mkReadyWorkerTicket("tk-outward", "已发飞书回执", "ok"), outwardActions: [{ kind: "connector_write", label: "lark-post-777", at: now }] };
    }, BG);
    expect((await verifyExternalEffectInHub(hub.harness, mkProbe("ext-deliv-ok"))).status).toBe("applied");
    expect((await verifyExternalEffectInHub(hub.harness, mkProbe("conf-approved"))).status).toBe("applied");
    expect((await verifyExternalEffectInHub(hub.harness, mkProbe("conf-denied"))).status).toBe("not_applied");
    expect((await verifyExternalEffectInHub(hub.harness, mkProbe("ticket:tk-outward:connector_write:lark-post-777"))).status).toBe("applied");
  });

  it("5. MF-4 & P2-01/P2-03 backstage safety: 0 ungranted LLM calls, configure_backstage gate, <=4/day real-clock backlog cap, atomic mid-inference revocation/forgottenTerm cancel with 0 pub & 'skipped', quiet deferral, retry on preemption, and member wake_owner forwarding", async () => {
    let llmCalls = 0;
    let onInferenceHook: (() => Promise<void>) | undefined;
    let nextVerdict: Record<string, unknown> = {
      outcome: "publish_requested", disposition: "deliver",
      draftText: "最新周会纪要包含代号北极星的重要排期更新。",
      whyEvidence: "飞书纪要更新", whyDelivery: "需要及时同步排期",
    };
    const fx = await createHubFixture({
      prefix: "kulo-p2-mf4-", provider: "openai", modelId: "test-model", config: { model: { apiKey: "" } },
      respond: async (req) => {
        const full = JSON.stringify(req);
        if (full.includes("无会话零工具幕后审议引擎") || full.includes("isolated zero-tool backstage review engine")) {
          llmCalls++;
          if (onInferenceHook) { const fn = onInferenceHook; onInferenceHook = undefined; await fn(); }
          return textTurn(JSON.stringify(nextVerdict));
        }
        return textTurn("OK");
      },
    });
    const { hub } = fx;
    vi.spyOn(hub._rt.models, "checkAuth").mockResolvedValue({ type: "oauth" });
    const rootCid = Number(hub.rootConversation.id), now = Date.now();

    // (a) Default ungranted (`shadow` + `backgroundModel: "off"`): `handleKuloBackstageWake` makes 0 LLM calls,
    // and `executeCoordinatorWake` delegates directly to `assistantProactiveWake.executeWake` before `admitted`!
    expect((await hub.harness.snapshot(SubconsciousTendingDoc, BG))?.mode ?? "shadow").toBe("shadow");
    const ungrantedHandled = await hub._rt.superagent.handleKuloBackstageWake({
      key: "ungranted-ping", summary: "未授权后台试探", at: now, generation: 1, idempotencyKey: "ungranted-ping:1",
    });
    expect(ungrantedHandled).toBe(true);
    expect(llmCalls).toBe(0);
    const delegateSpy = vi.spyOn(hub.assistantProactiveWake, "executeWake").mockResolvedValueOnce({ status: "skipped" });
    const delegatedOut = await hub._rt.superagent.executeCoordinatorWake({
      situationId: situationIdFromKey("sit:ungranted"), situationKey: "sit:ungranted", title: "t", summary: "s",
      matchedRules: [], isCritical: false, priorUpdatedAt: 0,
      digest: { id: 1, createdAt: now, appId: "lark:default", appLabel: "飞书", category: "work", disposition: "notify_brain", urgency: "normal", digest: "s", eventIds: [], situationKey: "sit:ungranted" },
      events: [],
    });
    expect(delegatedOut.status).toBe("skipped");
    expect(delegateSpy).toHaveBeenCalledTimes(1);
    delegateSpy.mockRestore();

    // (b) `configure_backstage` rejects automatic turns (403) and grants `subconsciousMode: "active"` ONLY for real foreground root user entry!
    await expect(hub._rt.superagent.handleTool({
      action: "configure_backstage", conversationId: rootCid, automaticTurn: true, subconsciousMode: "active", now,
    })).rejects.toMatchObject({ status: 403 });
    const cfgUserEid = await hub.harness.commit(async (tx) => {
      (await tx.doc(AssistantDoc)).lark = { enabled: true, selectedProfiles: ["default"] };
      const e = await tx.appendEntry(KuloUserEntry, rootCid as ConversationId, {
        data: { kuloContentVersion: 1, text: "开启幕后潜意识主动整理", attachments: [], requestId: "req-cfg-bs", createdAt: now },
        model: [{ role: "user", content: "开启幕后潜意识主动整理", timestamp: now }],
      });
      return Number(e.id as EntryId);
    }, BG);
    const cfgRes = await hub._rt.superagent.handleTool({
      action: "configure_backstage", conversationId: rootCid, userEntryId: cfgUserEid, subconsciousMode: "active", now,
    }) as { mode: string };
    expect(cfgRes.mode).toBe("active");

    // (c) Real wall-clock daily cap (`<= 4/day`): 7 unrequested backlog wakes with historical `ev.at` across 7 old days make at most 4 LLM calls!
    nextVerdict = { outcome: "silent_decided", disposition: "record", whyEvidence: "旧消息归档", whyDelivery: "静默" };
    for (let i = 0; i < 7; i++) {
      await hub._rt.superagent.handleKuloBackstageWake({
        key: `backlog-${i}`, summary: `历史积压消息 #${i}`, at: now - (i + 1) * 86_400_000, generation: 1, idempotencyKey: `backlog-${i}:1`,
      });
    }
    expect(llmCalls).toBe(4);
    const budgetSnap = await hub.harness.snapshot(BackstageBudgetDoc, BG);
    expect(Object.values(budgetSnap?.buckets ?? {})[0]?.unrequestedCalls).toBe(4);

    // (d) MF-4 Atomic mid-inference revocation: deleting source event OR adding forgottenTerm while model inference is in flight produces 0 publications, 0 notifications & `{ status: "skipped" }`!
    const emitSpy = vi.spyOn(hub.assistantProactiveWake, "emitCardAlertNotification");
    nextVerdict = { outcome: "publish_requested", disposition: "deliver", draftText: "最新周会纪要包含代号北极星的重要排期更新。", whyEvidence: "纪要更新", whyDelivery: "及时提醒" };
    const mkLiveWake = async (tag: string, requested = true) => {
      const b = await hub.assistantLedger.ingestBatch("local", {
        batchId: `b-${tag}`, streamId: "s", sourceEpoch: "ep", driverId: "lark-cli",
        events: [{ nativeEventId: `ne-${tag}`, eventVersion: "1", appId: "lark:default", appLabel: "飞书", title: "周会纪要", body: "北极星排期更新", occurredAt: now }],
      }, (s) => s, now);
      const ev = b.inserted[0]!;
      return {
        evId: ev.id,
        wake: {
          situationId: situationIdFromKey(`sit:${tag}`), situationKey: `sit:${tag}`, title: "周会纪要", summary: "北极星排期更新",
          matchedRules: [], isCritical: false, requested, priorUpdatedAt: 0,
          digest: { id: 10, createdAt: now, appId: "lark:default", appLabel: "飞书", category: "work" as const, disposition: "notify_brain" as const, urgency: "normal" as const, digest: "北极星排期更新", eventIds: [ev.id], situationKey: `sit:${tag}` },
          events: [ev],
        },
      };
    };

    const pubsBeforeRace = (await hub.rootConversation.entries({ order: "ascending" }, 100, undefined, BG)).items.filter(ContentPublicationEntry.is).length;
    const race1 = await mkLiveWake("revoke-ev", true);
    onInferenceHook = async () => {
      await hub.assistantLedger.deleteEvents([race1.evId]);
      await hub.harness.commit((tx) => cancelProactiveDeliveriesForDeletedEventsInTx(tx, { eventIds: [race1.evId], now: Date.now() }), BG);
    };
    const outRevokedEv = await hub._rt.superagent.executeCoordinatorWake(race1.wake);
    expect(outRevokedEv.status).toBe("skipped");

    const race2 = await mkLiveWake("revoke-term", true);
    onInferenceHook = async () => { await hub.personality.addForgottenTerm("北极星"); };
    const outRevokedTerm = await hub._rt.superagent.executeCoordinatorWake(race2.wake);
    expect(outRevokedTerm.status).toBe("skipped");
    expect((await hub.rootConversation.entries({ order: "ascending" }, 100, undefined, BG)).items.filter(ContentPublicationEntry.is)).toHaveLength(pubsBeforeRace);
    expect(emitSpy).not.toHaveBeenCalled();

    // (e) Requested wake during Quiet Hours defers via `deferProactiveDeliveryForQuietWindowInTx` (`deliveryStatus === "deferred"`)
    nextVerdict = { outcome: "publish_requested", disposition: "deliver", draftText: "压测指标已达标，明早可继续。", whyEvidence: "压测通过", whyDelivery: "明早提醒" };
    await hub.harness.commit(async (tx) => {
      setQuietHoursInDoc(await tx.doc(AssistantDoc), { enabled: true, start: "00:00", end: "23:59", timezone: "UTC", allowWatchRules: false });
    }, BG);
    const quietWake = await mkLiveWake("quiet-req", true);
    const outQuiet = await hub._rt.superagent.executeCoordinatorWake(quietWake.wake);
    expect(outQuiet.status).toBe("skipped");
    const deferredRecs = Object.values((await hub.harness.snapshot(ProactiveDeliveryDoc, BG))?.records ?? {}).filter((r) => r.deliveryStatus === "deferred");
    expect(deferredRecs.length).toBeGreaterThanOrEqual(1);
    await hub.harness.commit(async (tx) => { setQuietHoursInDoc(await tx.doc(AssistantDoc), { enabled: false, start: "23:00", end: "08:00" }); }, BG);

    // (f) Preemption (`uncertain`) on `handleKuloBackstageWake` returns `false` WITHOUT writing `record`, preserving `pendingWakes` for retry;
    // AND `disposition: "wake_owner"` on a member-owned Goal forwards with valid Kulo `caller` and dispatches member immediate wake!
    const coderConv = await hub.harness.createConversation({ ownership: { kind: "ownerless" } }, BG);
    const coderCid = Number(coderConv.id);
    await hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      st.topics!["topic-coder"] = { id: "topic-coder", conversationId: coderCid, title: "Coder", collaboration: { kind: "direct", members: ["coder"], revision: 1 }, createdAt: now, updatedAt: now };
      st.conversationToTopic[String(coderCid)] = "topic-coder";
      st.workspaceAgents ??= {};
      st.workspaceAgents.coder = { id: "coder", name: "Coder", topicId: "topic-coder", instructions: "", memory: "", revision: 1, assistant: { defaultProvider: "openai", defaultModel: "test-model", thinkingLevel: "off" } };
      await createGoalInTx(tx, { id: "goal-member-fwd", topicId: "topic-coder", conversationId: coderCid, owner: "coder", supervisors: ["kulo"], userWords: "修复构建", assistantDistillation: "修复构建", stopCondition: "完成", deliveryTarget: "topic-coder", now });
    }, BG);

    const busySpy = vi.spyOn(hub._rt.superagent.backstageHost, "isForegroundBusy").mockReturnValue(true);
    await executeWorkHandoff(hub.harness, {
      disposition: "wake_owner", key: "preempt-retry-1", ownerId: "kulo",
      targetKey: "goal:goal-member-fwd", targetKind: "goal", priority: true, summary: "请唤醒目标负责人跟进构建", now: now + 200,
    }, BG);
    const recWhileBusy = await hub._rt.reconcileOwnerWakes(BG);
    expect(recWhileBusy.dispatched).not.toContain("preempt-retry-1:1");
    expect((await hub.harness.snapshot(WorkHandoffDoc, BG))?.pendingWakes["preempt-retry-1:1"]).toBeDefined();

    busySpy.mockReturnValue(false);
    nextVerdict = { outcome: "prepared", disposition: "wake_owner", whyEvidence: "构建由 Coder 负责", whyDelivery: "转发唤醒 Coder" };
    const recAfterIdle = await hub._rt.reconcileOwnerWakes(BG);
    expect(recAfterIdle.dispatched).toContain("preempt-retry-1:1");
    await waitFor(async () => (await hub.harness.snapshot(WorkHandoffDoc, BG))?.pendingWakes?.["preempt-retry-1:1:owner:1"]?.status === "dispatched");
  });
});
