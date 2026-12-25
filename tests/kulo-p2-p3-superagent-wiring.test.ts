import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { ConversationId, EntryId } from "@earendil-works/pi-durable";
import { EXTERNAL_AGENT_NODE_CAPABILITIES } from "../packages/env/src/external-agents.js";
import * as P from "@kulo/protocol";
import { ActionConfirmationsDoc } from "../packages/hub/src/action-confirmations.js";
import { AssistantDoc, createWatchRuleInDoc, ensureAssistantState, setQuietHoursInDoc, situationIdFromKey, upsertAssistantCardInDoc } from "../packages/hub/src/assistant-state.js";
import { BackstageBudgetDoc, observeAssistantConnectorEpochs } from "../packages/hub/src/backstage-review.js";
import { LarkConnectorService } from "../packages/hub/src/connectors/lark-connector.js";
import { checkBackstageReadyAndAuthorized, hasExplicitBackstageConfigIntent, inspectDirectBackstageGrant } from "../packages/hub/src/core/hub-superagent-wiring.js";
import { DeliveryReceiptDoc } from "../packages/hub/src/delivery-receipts.js";
import { CONTINUITY_HIGHWATER_FILENAME, freezeOnBackupRestoreInTx, GoalConvergenceDoc, proposeRelationshipEvolutionInTx, readContinuityHighwater, reserveGoalWaveStepInTx, verifyExternalEffectInHub } from "../packages/hub/src/goal-convergence.js";
import { cancelProactiveDeliveriesForDeletedEventsInTx, ProactiveDeliveryDoc } from "../packages/hub/src/proactive-delivery.js";
import { PersonalityDoc } from "../packages/hub/src/personality-doc.js";
import { resolveScheduleCallerFromState } from "../packages/hub/src/schedule-authority.js";
import { agentSelection } from "../packages/hub/src/specialist-models.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { CoordinatorEventEntry, KuloStateDoc } from "../packages/hub/src/state.js";
import { setSubconsciousRuntimeModeInTx, SubconsciousTendingDoc } from "../packages/hub/src/subconscious-tending.js";
import { ContentPublicationEntry, KuloUserEntry } from "../packages/hub/src/ui-cards.js";
import { claimCheckBackInTx, createGoalInTx, scheduleCheckBackInTx, WorkContinuityDoc } from "../packages/hub/src/work-continuity.js";
import { executeWorkHandoff, isMaintenanceRecordDigested, transferWorkAuthorityInTx, WorkHandoffDoc } from "../packages/hub/src/work-handoff.js";
import { openTestHub } from "./helpers/secure-hub.js";
import { allToolResults, collectContextTools, createHubFixture, sendAndWait, textTurn, toolResultText, toolTurn } from "./helpers/hub-harness.js";
import { useTempDir, waitFor } from "./helpers/temp-env.js";

afterEach(() => vi.restoreAllMocks());

function stubReadyLarkProfiles(hub: Awaited<ReturnType<typeof openTestHub>>, profileNames: readonly string[] = ["default", "ops", "a", "b"]) {
  return vi.spyOn(hub.larkConnector, "status").mockImplementation(async () => {
    const cfg = (await hub.harness.snapshot(AssistantDoc, BG))?.lark ?? { enabled: false, selectedProfiles: [] };
    const names = [...new Set([...profileNames, ...cfg.selectedProfiles])];
    const profiles = names.map((name) => ({ name, ready: true, default: name === "default" }));
    const selectedProfiles = cfg.selectedProfiles.length ? cfg.selectedProfiles : profiles.filter((p) => p.ready).map((p) => p.name);
    return { enabled: cfg.enabled, cliAvailable: true, profiles, selectedProfiles };
  });
}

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
    stubReadyLarkProfiles(hub);
    vi.spyOn(hub._rt.models, "checkAuth").mockResolvedValue({ type: "oauth" });
    const rootCid = Number(hub.rootConversation.id), now = Date.now();
    const pres = hub.getSettingsView().blocks.presentation;
    await hub.updateSettingsBlock("presentation", pres.revision, { ...pres.value, userName: "阿卡", language: "zh-CN" });
    const rel0 = await hub.identityFiles.read("relationship.md");
    await hub.personality.saveRelationship({ expected: rel0.version, content: "# 协作关系\n- 称呼我阿卡，结论先行\n- 旧项目禁忌词暗影计划\n", summary: "偏好与历史词条" });
    await hub.personality.addForgottenTerm("暗影计划");

    await hub.ambientModel.configure({ mode: "kulo-provider", providerId: "openai", modelId: "test-model" });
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
    stubReadyLarkProfiles(hub);
    vi.spyOn(hub._rt.models, "checkAuth").mockResolvedValue({ type: "oauth" });
    const rootCid = Number(hub.rootConversation.id), now = Date.now();

    await hub.ambientModel.configure({ mode: "kulo-provider", providerId: "openai", modelId: "test-model" });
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
    stubReadyLarkProfiles(hub1);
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
    let proposalId = "", proposalToken = "", proposalPayloadHash = "", seenResults = 0, inspectedBoardSchema: Record<string, unknown> | undefined;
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
          const out = JSON.parse(toolResultText(results[0]!)) as { proposal: { id: string; unifiedDiff: string; confirmToken: string; payloadHash: string } };
          proposalId = out.proposal.id; proposalToken = out.proposal.confirmToken; proposalPayloadHash = out.proposal.payloadHash;
          toolLog.relDiff = out.proposal.unifiedDiff; seenResults += results.length; phase = "idle"; return textTurn("已生成预览");
        }
        if (results.length === 0) {
          return toolTurn("kulo_task_board", {
            action: "confirm_relationship_evolution", proposal_id: proposalId,
            confirm_token: proposalToken, expected_payload_hash: proposalPayloadHash,
          });
        }
        toolLog.relConfirm = toolResultText(results[0]!); seenResults += results.length; phase = "idle"; return textTurn("已写入 relationship.md");
      },
    });

    const tCid = Number(fx.hub.rootConversation.id);
    stubReadyLarkProfiles(fx.hub);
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
    stubReadyLarkProfiles(hub);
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

    // Item 6 (P3-05): Production `verifyExternalEffectInHub` checks DeliveryReceiptDoc, ActionConfirmationsDoc & Ticket outwardActions with frozen expectations (Fail-Closed `"unknown"` otherwise)
    const extResvByStep: Record<string, string> = {};
    await hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      for (const tid of ["tk-outward-1", "tk-outward-2", "tk-outward-3", "tk-outward-4"]) {
        st.tickets[tid] = mkReadyWorkerTicket(tid, "已发飞书回执", "ok");
      }
      await createGoalInTx(tx, { id: "goal-ext-verify", topicId: "root", conversationId: rootCid, userWords: "外部动作核验", assistantDistillation: "外部动作核验", stopCondition: "完成", deliveryTarget: "root", now });
    }, BG);
    await hub._rt.superagent.handleTool({
      action: "create_wave_plan", conversationId: rootCid, now, goalId: "goal-ext-verify",
      authorizedSources: ["lark:ops"],
      waves: [{
        id: "w1",
        waveSteps: [
          { id: "s1", title: "外部写入1", primarySource: "lark:ops", ticketId: "tk-outward-1", externalEffectKey: "ext-deliv-ok", expectedEffectKind: "lark.append", expectedCanonicalTarget: "lark:doc-ok", expectedOperationDigest: "sha256:op-ok" },
          { id: "s2", title: "外部写入2", primarySource: "lark:ops", ticketId: "tk-outward-2", externalEffectKey: "conf-approved", expectedEffectKind: "lark.append", expectedCanonicalTarget: "lark:doc-ok", expectedOperationDigest: "sha256:op-ok" },
          { id: "s3", title: "外部写入3", primarySource: "lark:ops", ticketId: "tk-outward-3", externalEffectKey: "conf-denied", expectedEffectKind: "lark.append", expectedCanonicalTarget: "lark:doc-ok", expectedOperationDigest: "sha256:op-ok" },
          { id: "s4", title: "外部写入4", primarySource: "lark:ops", ticketId: "tk-outward-4", externalEffectKey: "ticket:tk-outward-4:connector_write:lark-post-777", expectedEffectKind: "lark.append", expectedCanonicalTarget: "lark:doc-ok", expectedOperationDigest: "sha256:op-ok" },
        ],
      }],
    });
    await hub.harness.commit(async (tx) => {
      for (const sid of ["s1", "s2", "s3", "s4"]) {
        const r = await reserveGoalWaveStepInTx(tx, { goalId: "goal-ext-verify", waveId: "w1", stepId: sid, now: now + 50 });
        extResvByStep[sid] = r.reservation.reservationId;
      }
      const mkAttr = (stepId: string, tid: string) => ({
        reservationId: extResvByStep[stepId]!, goalId: "goal-ext-verify", waveId: "w1", stepId, goalGeneration: 1,
        ticketId: `ticket:${tid}:e1`, ticketRunEpoch: 1, effectKind: "lark.append", canonicalTarget: "lark:doc-ok", operationDigest: "sha256:op-ok",
        topicId: "root", conversationId: rootCid,
      });
      const dr = await tx.doc(DeliveryReceiptDoc, "ext-deliv-ok", { action: "lark.append", fingerprint: "fp" });
      Object.assign(dr, { phase: "complete", ack: { ok: true, ...mkAttr("s1", "tk-outward-1") }, updatedAt: now });
      const drUnattrib = await tx.doc(DeliveryReceiptDoc, "ext-deliv-unattributed", { action: "lark.append", fingerprint: "fp-u" });
      Object.assign(drUnattrib, { phase: "complete", ack: { ok: true }, updatedAt: now });
      const ac = await tx.doc(ActionConfirmationsDoc);
      ac.byId["conf-approved"] = { id: "conf-approved", cardId: "card-1", conversationId: rootCid, fingerprint: "fp-1", status: "approved", effect: "confirmed", payload: { kind: "host_action", requestId: "req-host-1", attribution: mkAttr("s2", "tk-outward-2") } as never, createdAt: now, updatedAt: now };
      ac.byId["conf-denied"] = { id: "conf-denied", cardId: "card-2", conversationId: rootCid, fingerprint: "fp-2", status: "denied", effect: "none", payload: { kind: "host_action", requestId: "req-host-2", attribution: mkAttr("s3", "tk-outward-3") } as never, createdAt: now, updatedAt: now };
      ac.byId["conf-unattributed"] = { id: "conf-unattributed", cardId: "card-u", conversationId: rootCid, fingerprint: "fp-u", status: "approved", effect: "confirmed", payload: { kind: "host_action", requestId: "req-host-u" } as never, createdAt: now, updatedAt: now };
      const st = await tx.doc(KuloStateDoc);
      st.tickets["tk-outward-4"] = { ...mkReadyWorkerTicket("tk-outward-4", "已发飞书回执", "ok"), outwardActions: [{ kind: "connector_write", label: "lark-post-777", at: now, ...mkAttr("s4", "tk-outward-4") } as never] };
    }, BG);
    const mkProbe = (stepId: string, externalEffectKey: string) => ({
      goalId: "goal-ext-verify", waveId: "w1", stepId, externalEffectKey, reservedGeneration: 1, reservedAuthEpoch: "",
      reservationId: extResvByStep[stepId]!, expectedEffectKind: "lark.append", expectedCanonicalTarget: "lark:doc-ok", expectedOperationDigest: "sha256:op-ok",
    });
    expect((await verifyExternalEffectInHub(hub.harness, mkProbe("s1", "missing-receipt-key"))).status).toBe("unknown");
    expect((await verifyExternalEffectInHub(hub.harness, mkProbe("s1", "ext-deliv-ok"))).status).toBe("applied");
    expect((await verifyExternalEffectInHub(hub.harness, mkProbe("s1", "ext-deliv-unattributed"))).status).toBe("unknown");
    expect((await verifyExternalEffectInHub(hub.harness, mkProbe("s2", "conf-approved"))).status).toBe("applied");
    expect((await verifyExternalEffectInHub(hub.harness, mkProbe("s3", "conf-denied"))).status).toBe("not_applied");
    expect((await verifyExternalEffectInHub(hub.harness, mkProbe("s2", "conf-unattributed"))).status).toBe("unknown");
    expect((await verifyExternalEffectInHub(hub.harness, mkProbe("s4", "ticket:tk-outward-4:connector_write:lark-post-777"))).status).toBe("applied");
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
    stubReadyLarkProfiles(hub);
    vi.spyOn(hub._rt.models, "checkAuth").mockResolvedValue({ type: "oauth" });
    const rootCid = Number(hub.rootConversation.id), now = Date.now();

    // (a) Default ungranted (`shadow` + `backgroundModel: "off"`): `handleKuloBackstageWake` makes 0 LLM calls and returns `false` (preserving retryable check_back/wake!),
    // and `executeCoordinatorWake` delegates directly to `assistantProactiveWake.executeWake` before `admitted`!
    expect((await hub.harness.snapshot(SubconsciousTendingDoc, BG))?.mode ?? "shadow").toBe("shadow");
    const ungrantedHandled = await hub._rt.superagent.handleKuloBackstageWake({
      key: "ungranted-ping", summary: "未授权后台试探", at: now, generation: 1, idempotencyKey: "ungranted-ping:1",
    });
    expect(ungrantedHandled).toBe(false);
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

    // (b) `configure_backstage` rejects automatic turns (403), rejects unrelated `"今天天气怎么样？"` (403), rejects enabling `active` without model/cost grant (`409 backstage_model_ungranted`), and grants `subconsciousMode: "active"` ONLY with explicit intent + grant!
    await expect(hub._rt.superagent.handleTool({
      action: "configure_backstage", conversationId: rootCid, automaticTurn: true, subconsciousMode: "active", now,
    })).rejects.toMatchObject({ status: 403 });
    const { weatherEid, cfgUserEid } = await hub.harness.commit(async (tx) => {
      (await tx.doc(AssistantDoc)).lark = { enabled: true, selectedProfiles: ["default"] };
      const w = await tx.appendEntry(KuloUserEntry, rootCid as ConversationId, {
        data: { kuloContentVersion: 1, text: "今天天气怎么样？", attachments: [], requestId: "req-weather", createdAt: now },
        model: [{ role: "user", content: "今天天气怎么样？", timestamp: now }],
      });
      const e = await tx.appendEntry(KuloUserEntry, rootCid as ConversationId, {
        data: { kuloContentVersion: 1, text: "同意授权并开启幕后潜意识主动整理", attachments: [], requestId: "req-cfg-bs", createdAt: now },
        model: [{ role: "user", content: "同意授权并开启幕后潜意识主动整理", timestamp: now }],
      });
      return { weatherEid: Number(w.id as EntryId), cfgUserEid: Number(e.id as EntryId) };
    }, BG);
    await expect(hub._rt.superagent.handleTool({
      action: "configure_backstage", conversationId: rootCid, userEntryId: weatherEid, subconsciousMode: "active", subscriptionConsent: "granted", now,
    })).rejects.toMatchObject({ status: 403 });
    await expect(hub._rt.superagent.handleTool({
      action: "configure_backstage", conversationId: rootCid, userEntryId: cfgUserEid, subconsciousMode: "active", now,
    })).rejects.toMatchObject({ status: 409, code: "backstage_model_ungranted" });
    const cfgRes = await hub._rt.superagent.handleTool({
      action: "configure_backstage", conversationId: rootCid, userEntryId: cfgUserEid, subconsciousMode: "active", subscriptionConsent: "granted", now,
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
    const mkLiveWake = async (tag: string, requested = true, bodyText = "北极星排期更新") => {
      const b = await hub.assistantLedger.ingestBatch("local", {
        batchId: `b-${tag}`, streamId: "s", sourceEpoch: "ep", driverId: "lark-cli",
        events: [{ nativeEventId: `ne-${tag}`, eventVersion: "1", appId: "lark:default", appLabel: "飞书", title: "周会纪要", body: bodyText, occurredAt: now }],
      }, (s) => s, now);
      const ev = b.inserted[0]!;
      return {
        evId: ev.id,
        wake: {
          situationId: situationIdFromKey(`sit:${tag}`), situationKey: `sit:${tag}`, title: "周会纪要", summary: bodyText,
          matchedRules: [], isCritical: false, requested, priorUpdatedAt: 0,
          digest: { id: 10, createdAt: now, appId: "lark:default", appLabel: "飞书", category: "work" as const, disposition: "notify_brain" as const, urgency: "normal" as const, digest: bodyText, eventIds: [ev.id], situationKey: `sit:${tag}` },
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
    const utcH = new Date().getUTCHours(), pad2 = (n: number) => String(n).padStart(2, "0");
    await hub.harness.commit(async (tx) => {
      setQuietHoursInDoc(await tx.doc(AssistantDoc), { enabled: true, start: `${pad2((utcH + 23) % 24)}:00`, end: `${pad2((utcH + 5) % 24)}:00`, timezone: "UTC", allowWatchRules: false });
    }, BG);
    const quietWake = await mkLiveWake("quiet-req", true, "压测指标已达标");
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

  it("6. R5 Wiring Closure (P2-01, P2-03, P2-04, P2-06 & P3-04 OngoingTasks): blocks ungranted active/drifted subscription, emits online leased notification vs offline deferred without HA voice, re-reads live proactive-preferences.md & purges attach_next, atomically rolls back wake_owner, deduplicates situationKey/replays, and syncs highwater on OngoingTasks.act", async () => {
    let backstageLlmCalls = 0;
    let onInferenceHook: (() => Promise<void>) | undefined;
    let nextVerdict: Record<string, unknown> = {
      outcome: "publish_requested", disposition: "deliver",
      draftText: "线上支付网关延迟恢复正常，可继续观察切流指标。",
      whyEvidence: "监控告警解除", whyDelivery: "影响下一步发布节奏",
    };
    const fx = await createHubFixture({
      prefix: "kulo-r5-wiring-", provider: "openai", modelId: "test-model", config: { model: { apiKey: "" } },
      respond: async (req) => {
        const full = JSON.stringify(req);
        if (full.includes("无会话零工具幕后审议引擎") || full.includes("isolated zero-tool backstage review engine")) {
          backstageLlmCalls++;
          if (onInferenceHook) { const fn = onInferenceHook; onInferenceHook = undefined; await fn(); }
          return textTurn(JSON.stringify(nextVerdict));
        }
        return textTurn("OK");
      },
    });
    const { hub } = fx;
    stubReadyLarkProfiles(hub);
    vi.spyOn(hub._rt.models, "checkAuth").mockResolvedValue({ type: "oauth" });
    const rootCid = Number(hub.rootConversation.id), now = Date.now();

    // --- (1) P2-01: Forcing `mode === "active"` while `backgroundModel === "off"` and ungranted -> `ready === false` & 0 LLM calls;
    // AND stale `acp:pi` subscriptionGrant after switching to direct `openai/test-model` -> `ready === false` (`backstage_subscription_binding_drifted`) & 1 foreground delegation! ---
    const claimedGen = await hub.harness.commit(async (tx) => {
      (await tx.doc(AssistantDoc)).lark = { enabled: true, selectedProfiles: ["default"] };
      await setSubconsciousRuntimeModeInTx(tx, "active");
      await createGoalInTx(tx, {
        id: "goal-oneshot-p204", topicId: "root", conversationId: rootCid,
        userWords: "一次性复查恢复校验", assistantDistillation: "一次性复查恢复校验", stopCondition: "完成", deliveryTarget: "root", now,
      });
      const cb0 = await scheduleCheckBackInTx(tx, {
        id: "cb-oneshot-p204", goalId: "goal-oneshot-p204", topicId: "root", conversationId: rootCid,
        title: "一次性复查", dueAt: now + 60_000, stopCondition: "完成", deliveryTarget: "root", now,
      });
      const claimed = await claimCheckBackInTx(tx, { id: "cb-oneshot-p204", expectedGeneration: cb0.generation, claimant: "timer", now: now + 60_001 });
      return claimed.claimed ? claimed.record.generation : 0;
    }, BG);
    expect(claimedGen).toBeGreaterThan(0);
    const activeNoGrant = await checkBackstageReadyAndAuthorized({ harness: hub.harness, ambientModel: hub.ambientModel, defaultProviderId: "openai" });
    expect(activeNoGrant.ready).toBe(false);
    const oneShotCbEvent = {
      key: `checkback:cb-oneshot-p204:${claimedGen}`, summary: "一次性复查唤醒", at: now, generation: 1, idempotencyKey: `checkback:cb-oneshot-p204:${claimedGen}:1`,
    };
    expect(await hub._rt.superagent.handleKuloBackstageWake(oneShotCbEvent)).toBe(false);
    expect(backstageLlmCalls).toBe(0);
    expect(isMaintenanceRecordDigested(await hub.harness.snapshot(WorkHandoffDoc, BG), oneShotCbEvent.idempotencyKey)).toBe(false);

    // Seed stale `acp:pi` subscriptionGrant while main model is direct `openai / test-model` in `shadow` mode
    await hub.harness.commit(async (tx) => {
      await setSubconsciousRuntimeModeInTx(tx, "shadow");
      const b = await tx.doc(BackstageBudgetDoc);
      b.subscriptionGrant = { consent: "granted", providerId: "acp:pi", modelId: "pi-pro", clientId: "pi-local", bindingKey: "acp:pi:pi-local:pi-pro", revision: 1, updatedAt: now };
      const s = await tx.doc(KuloSettingsDoc);
      s.model.defaultProvider = "openai"; s.model.defaultModel = "test-model";
    }, BG);
    const driftedAuth = await checkBackstageReadyAndAuthorized({ harness: hub.harness, ambientModel: hub.ambientModel, defaultProviderId: "openai" });
    expect(driftedAuth.ready).toBe(false);
    expect(driftedAuth.reason).toBe("backstage_subscription_binding_drifted");
    const fgSpy = vi.spyOn(hub.assistantProactiveWake, "executeWake").mockResolvedValueOnce({ status: "skipped" });
    const driftedWakeOut = await hub._rt.superagent.executeCoordinatorWake({
      situationId: situationIdFromKey("sit:drifted-sub"), situationKey: "sit:drifted-sub", title: "t", summary: "s",
      matchedRules: [], isCritical: false, priorUpdatedAt: 0,
      digest: { id: 1, createdAt: now, appId: "lark:default", appLabel: "飞书", category: "work", disposition: "notify_brain", urgency: "normal", digest: "s", eventIds: [], situationKey: "sit:drifted-sub" },
      events: [],
    });
    expect(driftedWakeOut.status).toBe("skipped");
    expect(fgSpy).toHaveBeenCalledTimes(1);
    expect(backstageLlmCalls).toBe(0);
    fgSpy.mockRestore();

    // Now configure authorized background model + active mode -> previously blocked `oneShotCbEvent` retries and completes (`P2-04`)!
    await hub.ambientModel.configure({ mode: "kulo-provider", providerId: "openai", modelId: "test-model" });
    await hub.harness.commit(async (tx) => {
      (await tx.doc(BackstageBudgetDoc)).subscriptionGrant = undefined;
      await setSubconsciousRuntimeModeInTx(tx, "active");
    }, BG);
    nextVerdict = { outcome: "silent_decided", disposition: "record", whyEvidence: "复查指标平稳", whyDelivery: "静默记录" };
    expect(await hub._rt.superagent.handleKuloBackstageWake(oneShotCbEvent)).toBe(true);
    expect(isMaintenanceRecordDigested(await hub.harness.snapshot(WorkHandoffDoc, BG), oneShotCbEvent.idempotencyKey)).toBe(true);

    // --- (2) P2-03: Online continuous watch rule publishes 1 entry + emits 1 notification (`notifiedAt` set, `status: "woken"`);
    // Offline compensation (`0` UI subscribers) NEVER sets `notifiedAt` and returns `{ status: "skipped" }` (0 HA voice)! ---
    let watchRule!: P.AssistantWatchRule;
    await hub.harness.commit(async (tx) => {
      watchRule = createWatchRuleInDoc(await tx.doc(AssistantDoc), {
        label: "盯支付网关恢复", mode: "continuous", apps: ["lark"], keywords: ["支付网关"], targetTopicId: "root",
      }, now);
    }, BG);

    const mkWatchWake = async (tag: string, sitKey: string, rules: P.AssistantWatchRule[] = [watchRule], withReceipt = true) => {
      const b = await hub.assistantLedger.ingestBatch("local", {
        batchId: `b-${tag}`, streamId: "s", sourceEpoch: "ep", driverId: "lark-cli",
        events: [{ nativeEventId: `ne-${tag}`, eventVersion: "1", appId: "lark:default", appLabel: "飞书", title: "网关监控群", body: "支付网关延迟恢复正常", occurredAt: now }],
      }, (s) => s, now);
      const ev = b.inserted[0]!;
      return {
        ev,
        wake: {
          situationId: situationIdFromKey(sitKey), situationKey: sitKey, title: "网关监控群", summary: "支付网关延迟恢复正常",
          matchedRules: rules, isCritical: false, requested: rules.length > 0, priorUpdatedAt: 0,
          ...(withReceipt ? { receiptKeys: [`rk-${tag}`] } : {}),
          digest: { id: 20, createdAt: now, appId: "lark:default", appLabel: "飞书", category: "work" as const, disposition: "notify_brain" as const, urgency: "normal" as const, digest: "支付网关延迟恢复正常", eventIds: [ev.id], situationKey: sitKey },
          events: [ev],
        },
      };
    };

    const emittedNotifs: unknown[] = [];
    const cardAlertNotifs = () => emittedNotifs.filter((n) => (n as { kind?: unknown }).kind === "assistant_alert");
    const emitAlertSpy = vi.spyOn(hub.assistantProactiveWake, "emitCardAlertNotification");
    const unsubUi = hub.subscribe({ onNotification: (ev) => emittedNotifs.push(ev) });
    nextVerdict = {
      outcome: "publish_requested", disposition: "deliver",
      draftText: "线上支付网关延迟已恢复正常，持续监控规则命中提醒。",
      whyEvidence: "飞书监控群确认恢复", whyDelivery: "命中持续盯盘规则",
    };
    const pubsBeforeOnline = (await hub.rootConversation.entries({ order: "ascending" }, 200, undefined, BG)).items.filter(ContentPublicationEntry.is).length;
    const onlineHit = await mkWatchWake("online-watch", "sit:watch-online", [watchRule]);
    const outOnline = await hub._rt.superagent.executeCoordinatorWake(onlineHit.wake);
    expect(outOnline.status).toBe("woken");
    expect(emitAlertSpy).toHaveBeenCalledTimes(1);
    expect(cardAlertNotifs()).toHaveLength(1);
    const pubsAfterOnline = (await hub.rootConversation.entries({ order: "ascending" }, 200, undefined, BG)).items.filter(ContentPublicationEntry.is).length;
    expect(pubsAfterOnline).toBe(pubsBeforeOnline + 1);
    const onlineRec = Object.values((await hub.harness.snapshot(ProactiveDeliveryDoc, BG))?.records ?? {}).find((r) => r.situationKey === "sit:watch-online");
    expect(onlineRec?.deliveryStatus).toBe("published");
    expect(onlineRec?.notifiedAt).toBeTypeOf("number");
    expect(onlineRec?.notificationPending).toBeUndefined();

    // Go offline (`unsubUi()` -> 0 listeners -> `canEmitNotification() === false`) and simulate foreground preemption (`uncertain`) compensation:
    unsubUi();
    const busySpy = vi.spyOn(hub._rt.superagent.backstageHost, "isForegroundBusy").mockReturnValue(true);
    const offlineComp = await mkWatchWake("offline-comp", "sit:watch-offline", [watchRule]);
    const outOfflineComp = await hub._rt.superagent.executeCoordinatorWake(offlineComp.wake);
    busySpy.mockReturnValue(false);
    expect(outOfflineComp.status).toBe("skipped");
    expect(emitAlertSpy).toHaveBeenCalledTimes(1);
    expect(cardAlertNotifs()).toHaveLength(1);
    const offlineRec = Object.values((await hub.harness.snapshot(ProactiveDeliveryDoc, BG))?.records ?? {}).find((r) => r.situationKey === "sit:watch-offline");
    expect(offlineRec?.notificationPending).toBe(true);
    expect(offlineRec?.notifiedAt).toBeUndefined();

    // Mid-inference `proactive-preferences.md` edit enabling quiet window defers requested delivery (`deliveryStatus === "deferred"`, 0 publications)!
    const prefsRead0 = await hub.identityFiles.read("proactive-preferences.md");
    const midQuietWake = await mkWatchWake("mid-quiet-prefs", "sit:mid-quiet-prefs", [watchRule]);
    const locH = new Date().getHours(), padLoc = (n: number) => String(n).padStart(2, "0");
    const activeQuietRange = `${padLoc((locH + 23) % 24)}:00-${padLoc((locH + 5) % 24)}:00`;
    onInferenceHook = async () => {
      const cur = await hub.identityFiles.read("proactive-preferences.md");
      await hub.identityFiles.saveProactivePreferences({
        expected: cur.version, content: `# 主动提醒偏好\n- 每天 ${activeQuietRange} 免打扰静默，所有非紧急提醒延后汇总\n`, summary: "开启免打扰静默",
      });
    };
    const pubsBeforeMidQuiet = (await hub.rootConversation.entries({ order: "ascending" }, 200, undefined, BG)).items.filter(ContentPublicationEntry.is).length;
    const outMidQuiet = await hub._rt.superagent.executeCoordinatorWake(midQuietWake.wake);
    expect(outMidQuiet.status).toBe("skipped");
    expect((await hub.rootConversation.entries({ order: "ascending" }, 200, undefined, BG)).items.filter(ContentPublicationEntry.is)).toHaveLength(pubsBeforeMidQuiet);
    const midQuietRec = Object.values((await hub.harness.snapshot(ProactiveDeliveryDoc, BG))?.records ?? {}).find((r) => r.situationKey === "sit:mid-quiet-prefs");
    expect(midQuietRec?.deliveryStatus).toBe("deferred");
    // Clear quiet preference file back to non-quiet
    const curPrefs = await hub.identityFiles.read("proactive-preferences.md");
    await hub.identityFiles.saveProactivePreferences({
      expected: curPrefs.version, content: prefsRead0.exists ? prefsRead0.content : "# 主动提醒偏好\n- 常规工作时间正常提醒\n", summary: "恢复提醒",
    });

    // Mid-inference `forgetEvents` when model returns `attach_next` purges `attachNext` (`0` leaked items)!
    nextVerdict = { outcome: "prepared", disposition: "attach_next", draftText: "绝密撤回事项：下周架构合并草案", whyEvidence: "相关", whyDelivery: "顺带提及" };
    const revokeAttach = await mkWatchWake("revoke-attach", "sit:revoke-attach", []);
    onInferenceHook = async () => {
      await hub.assistantLedger.deleteEvents([revokeAttach.ev.id]);
      await hub.harness.commit((tx) => cancelProactiveDeliveriesForDeletedEventsInTx(tx, { eventIds: [revokeAttach.ev.id], now: Date.now() }), BG);
    };
    const outRevokeAttach = await hub._rt.superagent.executeCoordinatorWake(revokeAttach.wake);
    expect(outRevokeAttach.status).toBe("skipped");
    const leakedAttach = ((await hub.harness.snapshot(ProactiveDeliveryDoc, BG))?.attachNext?.[String(rootCid)] ?? []).filter((x) => x.summary.includes("绝密撤回事项"));
    expect(leakedAttach).toHaveLength(0);

    // --- (3) P2-04: Cross-member `wake_owner` atomic commit rollback resets `reviewTasks` to `retry_pending` & unconsumes fingerprint so retry dispatches! ---
    const coderConv = await hub.harness.createConversation({ ownership: { kind: "ownerless" } }, BG);
    const coderCid = Number(coderConv.id);
    await hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      st.topics!["topic-p204"] = { id: "topic-p204", conversationId: coderCid, title: "Coder P204", collaboration: { kind: "direct", members: ["coder"], revision: 1 }, createdAt: now, updatedAt: now };
      st.conversationToTopic[String(coderCid)] = "topic-p204";
      st.workspaceAgents ??= {};
      st.workspaceAgents.coder = { id: "coder", name: "Coder", topicId: "topic-p204", instructions: "", memory: "", revision: 1, assistant: { defaultProvider: "openai", defaultModel: "test-model", thinkingLevel: "off" } };
      await createGoalInTx(tx, { id: "goal-p204-atom", topicId: "topic-p204", conversationId: coderCid, owner: "coder", supervisors: ["kulo"], userWords: "原子唤醒校验", assistantDistillation: "原子唤醒校验", stopCondition: "完成", deliveryTarget: "topic-p204", now });
    }, BG);

    nextVerdict = { outcome: "prepared", disposition: "wake_owner", whyEvidence: "需唤醒 Coder", whyDelivery: "转发负责人" };
    const atomicEv = {
      key: "atom-fwd-1", targetKey: "goal:goal-p204-atom", targetKind: "goal" as const,
      priority: true, summary: "请转发唤醒 Coder", at: now + 500, generation: 1, idempotencyKey: "atom-fwd-1:1",
    };
    const origCommit = hub.harness.commit.bind(hub.harness);
    let injectedHandoffAbort = false;
    const commitSpy = vi.spyOn(hub.harness, "commit").mockImplementation((async (fn: Parameters<typeof origCommit>[0], ctxArg?: Parameters<typeof origCommit>[1]) => {
      return origCommit(async (tx) => {
        const res = await fn(tx);
        if (!injectedHandoffAbort && res && typeof res === "object" && (res as { kind?: unknown }).kind === "forwarded_owner_wake") {
          injectedHandoffAbort = true;
          throw new Error("simulated_atomic_wake_owner_rollback");
        }
        return res;
      }, ctxArg);
    }) as typeof hub.harness.commit);

    await expect(hub._rt.superagent.handleKuloBackstageWake(atomicEv)).rejects.toThrow("simulated_atomic_wake_owner_rollback");
    commitSpy.mockRestore();
    const budgetAfterRollback = await hub.harness.snapshot(BackstageBudgetDoc, BG);
    expect(budgetAfterRollback?.reviewTasks?.["backstage-wake:atom-fwd-1:1"]?.status).toBe("retry_pending");
    expect(budgetAfterRollback?.lastInputFingerprints?.["backstage-wake:atom-fwd-1:1"]).toBeUndefined();
    expect((await hub.harness.snapshot(WorkHandoffDoc, BG))?.pendingWakes?.["atom-fwd-1:1:owner:1"]).toBeUndefined();

    // Retry immediately succeeds, re-runs without being skipped by a leaked fingerprint, and commits child `wake_owner` + parent `record` atomically!
    expect(await hub._rt.superagent.handleKuloBackstageWake(atomicEv)).toBe(true);
    expect((await hub.harness.snapshot(WorkHandoffDoc, BG))?.pendingWakes?.["atom-fwd-1:1:owner:1"]).toBeDefined();

    // --- (4) P2-06: Same `situationKey` across 2 distinct unrequested events suppresses the 2nd via `novel_info` (1 pub, 1 quota);
    // AND replaying the exact same event without `receiptKeys` returns `{ status: "deduplicated" }`! ---
    const unsubUi2 = hub.subscribe({ onNotification: (ev) => emittedNotifs.push(ev) });
    nextVerdict = {
      outcome: "publish_requested", disposition: "deliver",
      draftText: "观察到构建缓存命中率下降，建议清理过期镜像缓存。",
      whyEvidence: "构建耗时增加", whyDelivery: "建议清理缓存",
    };
    const pubsBeforeUnreq = (await hub.rootConversation.entries({ order: "ascending" }, 200, undefined, BG)).items.filter(ContentPublicationEntry.is).length;
    const unreq1 = await mkWatchWake("unreq-dup-1", "sit:unreq-same-key", [], true);
    const unreq2 = await mkWatchWake("unreq-dup-2", "sit:unreq-same-key", [], true);
    const outUnreq1 = await hub._rt.superagent.executeCoordinatorWake(unreq1.wake);
    const outUnreq2 = await hub._rt.superagent.executeCoordinatorWake(unreq2.wake);
    expect(outUnreq1.status).toBe("woken");
    expect(outUnreq2.status).toBe("skipped");
    const pubsAfterUnreq = (await hub.rootConversation.entries({ order: "ascending" }, 200, undefined, BG)).items.filter(ContentPublicationEntry.is).length;
    expect(pubsAfterUnreq).toBe(pubsBeforeUnreq + 1);
    const quotaBuckets = Object.values((await hub.harness.snapshot(SubconsciousTendingDoc, BG))?.dailyQuota ?? {});
    expect(quotaBuckets[0]?.normalCount).toBe(1);

    // Same event replayed without `receiptKeys` -> `{ status: "deduplicated" }` with 0 extra LLM calls & 0 extra publications!
    const callsBeforeReplay = backstageLlmCalls;
    const replayNoReceipts = { ...unreq1.wake, receiptKeys: undefined };
    const outReplay = await hub._rt.superagent.executeCoordinatorWake(replayNoReceipts);
    expect(outReplay.status).toBe("deduplicated");
    expect(backstageLlmCalls).toBe(callsBeforeReplay);
    unsubUi2();

    // --- (5) P3-04: `OngoingTasks.act` cancelling a `check_back` automatically advances `continuity-highwater.json`, and restoring pre-cancel backup freezes! ---
    const otStateDir = useTempDir("kulo-r5-ot-state-"), otWsDir = useTempDir("kulo-r5-ot-ws-"), otIdDir = useTempDir("kulo-r5-ot-id-");
    const otSnap = path.join(useTempDir("kulo-r5-ot-snap-"), "ot-backup.sqlite");
    const hubOt1 = await openTestHub({
      config: { stateDir: otStateDir, mainWorkspaceDir: otWsDir, identityDir: otIdDir, enableLocalEnv: false, model: { defaultProvider: "openai", defaultModel: "test-model", apiKey: "" } },
    });
    const otCid = Number(hubOt1.rootConversation.id);
    await hubOt1.harness.commit(async (tx) => {
      await createGoalInTx(tx, { id: "goal-ot-hw", topicId: "root", conversationId: otCid, userWords: "盯任务面板取消高水位", assistantDistillation: "盯任务面板取消高水位", stopCondition: "完成", deliveryTarget: "root", now });
      await scheduleCheckBackInTx(tx, { id: "cb-ot-hw", goalId: "goal-ot-hw", topicId: "root", conversationId: otCid, title: "面板待取消复查", dueAt: now + 3_600_000, stopCondition: "完成", deliveryTarget: "root", now });
    }, BG);
    await waitFor(async () => readContinuityHighwater(otStateDir).maxEpoch > 0);
    const hwBeforeAct = readContinuityHighwater(otStateDir);
    await hubOt1.close(BG);
    fs.copyFileSync(path.join(otStateDir, "kulo.sqlite"), otSnap);

    const hubOt2 = await openTestHub({
      config: { stateDir: otStateDir, mainWorkspaceDir: otWsDir, identityDir: otIdDir, enableLocalEnv: false, model: { defaultProvider: "openai", defaultModel: "test-model", apiKey: "" } },
    });
    const cbTask = (await hubOt2.ongoingTasks.list()).tasks.find((t) => t.sourceId === "cb-ot-hw")!;
    expect(cbTask).toBeDefined();
    await hubOt2.ongoingTasks.act({ id: cbTask.id, version: cbTask.version, action: "cancel" });
    const hwAfterAct = readContinuityHighwater(otStateDir);
    expect(hwAfterAct.maxEpoch).toBeGreaterThan(hwBeforeAct.maxEpoch);
    expect(hwAfterAct.lastStateDigest).not.toBe(hwBeforeAct.lastStateDigest);
    await hubOt2.close(BG);

    fs.rmSync(path.join(otStateDir, "kulo.sqlite-wal"), { force: true });
    fs.rmSync(path.join(otStateDir, "kulo.sqlite-shm"), { force: true });
    fs.copyFileSync(otSnap, path.join(otStateDir, "kulo.sqlite"));
    const hubOt3 = await openTestHub({
      config: { stateDir: otStateDir, mainWorkspaceDir: otWsDir, identityDir: otIdDir, enableLocalEnv: false, model: { defaultProvider: "openai", defaultModel: "test-model", apiKey: "" } },
    });
    try {
      const contRestored = await hubOt3.harness.snapshot(WorkContinuityDoc, BG);
      expect(contRestored?.goals["goal-ot-hw"]?.status).toBe("paused");
      expect(contRestored?.checkBacks["cb-ot-hw"]?.status).toBe("paused");
      expect((contRestored?.checkBacks["cb-ot-hw"] as { backupFrozen?: boolean } | undefined)?.backupFrozen).toBe(true);
      expect(hubOt3._rt.checkBackRuntime.armedTimerCount).toBe(0);
    } finally {
      await hubOt3.close(BG);
    }
  });

  it("7. R6 Wiring Astra Counterexamples (R4-03, P2-01..P2-04, P3-02 isSourceLive & R4-18): 23:00 expired once-rule quiet defer, shadow/fee-forbid 403 & 0-call shadow guard & quota rollback, [a,b]->[a]->[a,b] epoch rotation block, atomic reviewTasks/attach_next/supplementary Spark revocation, multi-retry check_back publish without submissionByRequest crash, live connector check, and cardless wait requestId", async () => {
    expect(hasExplicitBackstageConfigIntent("请将后台审议设置为影子模式，禁止收费", { subconsciousMode: "active", subscriptionConsent: "granted" })).toBe(false);
    expect(hasExplicitBackstageConfigIntent("请将后台审议设置为影子模式，禁止收费", { subconsciousMode: "active" })).toBe(false);
    expect(hasExplicitBackstageConfigIntent("请将后台审议设置为影子模式，禁止收费", { subscriptionConsent: "granted" })).toBe(false);
    expect(hasExplicitBackstageConfigIntent("请将后台审议设置为影子模式，禁止收费", { subconsciousMode: "shadow", subscriptionConsent: "declined" })).toBe(true);

    let llmCalls = 0;
    let askCardPhase: "card_a" | "cardless_b" | "idle" = "idle";
    let askTicketId = "";
    let seenAskResults = 0;
    const wakeScript = new Map<string, (callIdx: number) => Promise<Record<string, unknown>> | Record<string, unknown>>();
    const perTitleCalls = new Map<string, number>();
    let defaultVerdict: Record<string, unknown> = {
      outcome: "publish_requested", disposition: "deliver",
      draftText: "核验完毕，指标正常可推进。",
      whyEvidence: "飞书消息核实通过", whyDelivery: "影响下一步操作",
    };

    const fx = await createHubFixture({
      prefix: "kulo-r6-wiring-", provider: "openai", modelId: "test-model", config: { model: { apiKey: "" } },
      respond: async (req) => {
        const full = JSON.stringify(req);
        if (full.includes("无会话零工具幕后审议引擎") || full.includes("isolated zero-tool backstage review engine") || full.includes("L1 潜意识整理器")) {
          llmCalls++;
          for (const [marker, handler] of wakeScript.entries()) {
            if (full.includes(marker)) {
              const idx = (perTitleCalls.get(marker) ?? 0) + 1;
              perTitleCalls.set(marker, idx);
              return textTurn(JSON.stringify(await handler(idx)));
            }
          }
          return textTurn(JSON.stringify(defaultVerdict));
        }
        if (askCardPhase !== "idle") {
          const toolsSet = collectContextTools(req);
          if (!toolsSet.has("kulo_ticket_ask_user")) return toolTurn("tool_search", { query: "kulo_ticket_ask_user", limit: 4 });
          const results = allToolResults(req, "kulo_ticket_ask_user").slice(seenAskResults);
          if (results.length === 0) {
            if (askCardPhase === "card_a") {
              return toolTurn("kulo_ticket_ask_user", {
                ticket_id: askTicketId, question: "是否继续第一阶段？",
                options: [{ id: "stop_a", label: "停止任务", tone: "danger", action: "stop" }],
                show_card: true,
              });
            }
            return toolTurn("kulo_ticket_ask_user", {
              ticket_id: askTicketId, question: "第二阶段无卡片口头追问", show_card: false,
            });
          }
          seenAskResults += results.length;
          askCardPhase = "idle";
          return textTurn("已发起询问");
        }
        return textTurn("OK");
      },
    });

    const { hub } = fx;
    stubReadyLarkProfiles(hub);
    vi.spyOn(hub._rt.models, "checkAuth").mockResolvedValue({ type: "oauth" });
    const rootCid = Number(hub.rootConversation.id), now0 = Date.now();
    const emittedNotifs: unknown[] = [];
    const unsubNotif = hub.subscribe({ onNotification: (n) => emittedNotifs.push(n) });
    const alertCount = () => emittedNotifs.filter((n) => (n as { kind?: unknown }).kind === "assistant_alert").length;
    const pubCount = async () => (await hub.rootConversation.entries({ order: "ascending" }, 300, undefined, BG)).items.filter(ContentPublicationEntry.is).length;

    // --- (1) P2-01: `"请将后台审议设置为影子模式，禁止收费"` with `active + granted` throws 403; switching back to `shadow` after cost grant makes 0 model calls! ---
    const { shadowForbidEid, grantActiveEid, backToShadowEid } = await hub.harness.commit(async (tx) => {
      (await tx.doc(AssistantDoc)).lark = { enabled: true, selectedProfiles: ["a", "b"] };
      (await tx.doc(AssistantDoc)).spark = { enabled: true };
      const mkEntry = (text: string, reqId: string) => tx.appendEntry(KuloUserEntry, rootCid as ConversationId, {
        data: { kuloContentVersion: 1, text, attachments: [], requestId: reqId, createdAt: now0 },
        model: [{ role: "user", content: text, timestamp: now0 }],
      });
      const e1 = await mkEntry("请将后台审议设置为影子模式，禁止收费", "req-r6-forbid");
      const e2 = await mkEntry("同意授权付费并开启后台审议主动模式", "req-r6-grant");
      const e3 = await mkEntry("请将后台审议切回影子模式", "req-r6-shadow");
      return { shadowForbidEid: Number(e1.id as EntryId), grantActiveEid: Number(e2.id as EntryId), backToShadowEid: Number(e3.id as EntryId) };
    }, BG);

    await expect(hub._rt.superagent.handleTool({
      action: "configure_backstage", conversationId: rootCid, userEntryId: shadowForbidEid,
      subconsciousMode: "active", subscriptionConsent: "granted", now: now0,
    })).rejects.toMatchObject({ status: 403 });

    await hub.ambientModel.configure({ mode: "kulo-provider", providerId: "openai", modelId: "test-model" });
    await hub._rt.superagent.handleTool({
      action: "configure_backstage", conversationId: rootCid, userEntryId: grantActiveEid,
      subconsciousMode: "active", subscriptionConsent: "granted", now: now0 + 1,
    });
    // Now switch mode back to `shadow` while keeping cost grant + configured `backgroundModel`: MUST make 0 LLM calls!
    await hub._rt.superagent.handleTool({
      action: "configure_backstage", conversationId: rootCid, userEntryId: backToShadowEid,
      subconsciousMode: "shadow", now: now0 + 2,
    });
    const callsAtShadow = llmCalls;
    expect(await hub._rt.superagent.handleKuloBackstageWake({
      key: "shadow-after-grant", summary: "影子模式禁止调用模型", at: now0 + 3, generation: 1, idempotencyKey: "shadow-after-grant:1",
    })).toBe(false);
    expect(await hub._rt.superagent.runQuietSubconsciousPass({ topicId: "root", minQuietGapMs: 0 })).toBeUndefined();
    hub._rt.superagent.maybeScheduleQuietTending("root");
    expect(llmCalls).toBe(callsAtShadow);

    // --- (2) P2-04: Claimed one-shot `check_back` fails unauthorized TWICE in `shadow`, reuses generation 1, and once `active` + `deliver` publishes without `Tx.submissionByRequest()` error! ---
    const cbClaimedGen = await hub.harness.commit(async (tx) => {
      await createGoalInTx(tx, {
        id: "goal-r6-p204", topicId: "root", conversationId: rootCid,
        userWords: "多次未授权重试后发布", assistantDistillation: "多次未授权重试后发布", stopCondition: "完成", deliveryTarget: "root", now: now0 + 10,
      });
      const cb = await scheduleCheckBackInTx(tx, {
        id: "cb-r6-p204", goalId: "goal-r6-p204", topicId: "root", conversationId: rootCid,
        title: "复查发布", dueAt: now0 + 20_000, stopCondition: "完成", deliveryTarget: "root", now: now0 + 10,
      });
      const cl = await claimCheckBackInTx(tx, { id: "cb-r6-p204", expectedGeneration: cb.generation, claimant: "timer", now: now0 + 20_001 });
      return cl.claimed ? cl.record.generation : 0;
    }, BG);
    const cbWakeId = `checkback:cb-r6-p204:${cbClaimedGen}:1`;
    const cbEv = { key: `checkback:cb-r6-p204:${cbClaimedGen}`, summary: "复查到期请向用户汇报结论", at: now0 + 20_002, generation: 1, idempotencyKey: cbWakeId };
    expect(await hub._rt.superagent.handleKuloBackstageWake(cbEv)).toBe(false);
    expect(await hub._rt.superagent.handleKuloBackstageWake(cbEv)).toBe(false);
    const recsAfter2Fails = Object.values((await hub.harness.snapshot(ProactiveDeliveryDoc, BG))?.records ?? {}).filter((r) => r.wakeId === cbWakeId);
    expect(recsAfter2Fails).toHaveLength(1);
    expect(recsAfter2Fails[0]?.generation).toBe(1);

    await hub.harness.commit((tx) => setSubconsciousRuntimeModeInTx(tx, "active"), BG);
    const pubsBeforeCbPub = await pubCount();
    defaultVerdict = {
      outcome: "publish_requested", disposition: "deliver",
      draftText: "单次复查核验通过，所有前置条件均已满足。",
      whyEvidence: "复查目标状态正常", whyDelivery: "按约定时间主动回报",
    };
    expect(await hub._rt.superagent.handleKuloBackstageWake(cbEv)).toBe(true);
    expect(await pubCount()).toBe(pubsBeforeCbPub + 1);

    // --- (3) R4-03: Quiet hours 23:00-08:00 UTC (`allowWatchRules: true`), trigger at 22:59:30, rule expires at 23:00:00, review returns at 23:01:00 ---
    const t225930 = Date.UTC(2026, 11, 25, 22, 59, 30);
    const t230000 = Date.UTC(2026, 11, 25, 23, 0, 0);
    const t230100 = Date.UTC(2026, 11, 25, 23, 1, 0);
    const t233000 = Date.UTC(2026, 11, 25, 23, 30, 0);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(t225930);
      let rOnceExp!: P.AssistantWatchRule, rContExp!: P.AssistantWatchRule, rOnceValid!: P.AssistantWatchRule;
      await hub.harness.commit(async (tx) => {
        const asst = await tx.doc(AssistantDoc);
        setQuietHoursInDoc(asst, { enabled: true, start: "23:00", end: "08:00", timezone: "UTC", allowWatchRules: true });
        rOnceExp = createWatchRuleInDoc(asst, { label: "一次性23点过期", mode: "once", apps: ["lark"], keywords: ["MARKER_ONCE_EXP"], expiresAt: t230000, targetTopicId: "root" }, t225930);
        rContExp = createWatchRuleInDoc(asst, { label: "持续23点过期", mode: "continuous", apps: ["lark"], keywords: ["MARKER_CONT_EXP"], expiresAt: t230000, targetTopicId: "root" }, t225930);
        rOnceValid = createWatchRuleInDoc(asst, { label: "一次性23点半有效", mode: "once", apps: ["lark"], keywords: ["MARKER_ONCE_VALID"], expiresAt: t233000, targetTopicId: "root" }, t225930);
      }, BG);

      const mkTimedWake = async (marker: string, rule: P.AssistantWatchRule) => {
        const b = await hub.assistantLedger.ingestBatch("local", {
          batchId: `b-${marker}`, streamId: "s", sourceEpoch: "ep", driverId: "lark-cli",
          events: [{ nativeEventId: `ne-${marker}`, eventVersion: "1", appId: "lark:a", appLabel: "飞书", title: marker, body: `${marker} 命中提醒`, occurredAt: t225930 }],
        }, (s) => s, t225930);
        const ev = b.inserted[0]!;
        return {
          situationId: situationIdFromKey(`sit:${marker}`), situationKey: `sit:${marker}`, title: marker, summary: `${marker} 命中提醒`,
          matchedRules: [rule], isCritical: false, requested: true, priorUpdatedAt: 0, receiptKeys: [`rk-${marker}`],
          digest: { id: 30, createdAt: t225930, appId: "lark:a", appLabel: "飞书", category: "work" as const, disposition: "notify_brain" as const, urgency: "normal" as const, digest: marker, eventIds: [ev.id], situationKey: `sit:${marker}` },
          events: [ev],
        };
      };

      for (const m of ["MARKER_ONCE_EXP", "MARKER_CONT_EXP", "MARKER_ONCE_VALID"]) {
        wakeScript.set(m, async () => {
          vi.setSystemTime(t230100);
          return { outcome: "publish_requested", disposition: "deliver", draftText: `${m} 夜间审议完成提醒`, whyEvidence: "命中规则", whyDelivery: "交付" };
        });
      }

      const pubs0 = await pubCount(), alerts0 = alertCount();
      vi.setSystemTime(t225930);
      const outOnceExp = await hub._rt.superagent.executeCoordinatorWake(await mkTimedWake("MARKER_ONCE_EXP", rOnceExp));
      expect(outOnceExp.status).toBe("skipped");
      expect(await pubCount()).toBe(pubs0);
      expect(alertCount()).toBe(alerts0);
      const recOnceExp = Object.values((await hub.harness.snapshot(ProactiveDeliveryDoc, BG))?.records ?? {}).find((r) => r.situationKey === "sit:MARKER_ONCE_EXP");
      expect(recOnceExp?.deliveryStatus).toBe("deferred");

      vi.setSystemTime(t225930);
      const outContExp = await hub._rt.superagent.executeCoordinatorWake(await mkTimedWake("MARKER_CONT_EXP", rContExp));
      expect(outContExp.status).toBe("skipped");
      expect(await pubCount()).toBe(pubs0);
      expect(alertCount()).toBe(alerts0);
      const recContExp = Object.values((await hub.harness.snapshot(ProactiveDeliveryDoc, BG))?.records ?? {}).find((r) => r.situationKey === "sit:MARKER_CONT_EXP");
      expect(recContExp?.reviewOutcome).toBe("cancelled");

      vi.setSystemTime(t225930);
      const outOnceValid = await hub._rt.superagent.executeCoordinatorWake(await mkTimedWake("MARKER_ONCE_VALID", rOnceValid));
      expect(outOnceValid.status).toBe("woken");
      expect(await pubCount()).toBe(pubs0 + 1);
      expect(alertCount()).toBe(alerts0 + 1);
      const recOnceValid = Object.values((await hub.harness.snapshot(ProactiveDeliveryDoc, BG))?.records ?? {}).find((r) => r.situationKey === "sit:MARKER_ONCE_VALID");
      expect(recOnceValid?.deliveryStatus).toBe("published");
    } finally {
      vi.useRealTimers();
    }
    await hub.harness.commit(async (tx) => {
      setQuietHoursInDoc(await tx.doc(AssistantDoc), { enabled: false, start: "23:00", end: "08:00", timezone: "UTC", allowWatchRules: false });
    }, BG);
    await hub.assistantProactiveWake.reconcilePendingDeliveries(BG);

    // --- (4) P2-02: `fetchAuthorizedEvidence` with omitted `sourceApps` while Lark rotates `[a,b] -> [a] -> [a,b]` during `searchDigests` blocks old `lark:b` digest! ---
    const bDigestEv = await hub.assistantLedger.ingestBatch("local", {
      batchId: "b-rot-larkb", streamId: "s-b", sourceEpoch: "ep-b1", driverId: "lark-cli",
      events: [{ nativeEventId: "ne-rot-b1", eventVersion: "1", appId: "lark:b", appLabel: "飞书B", title: "B账号机密", body: "旋转前旧账号 B 财报摘要", occurredAt: Date.now() }],
    }, (s) => s, Date.now());
    await hub.assistantLedger.recordDigest({
      createdAt: Date.now(), appId: "lark:b", appLabel: "飞书B", category: "work", disposition: "archive", urgency: "low",
      situationKey: "sit:rot-b", digest: "旋转前旧账号 B 财报摘要", eventIds: bDigestEv.inserted.map((e) => e.id),
    }, (s) => s);

    const [asstBeforeRot, stBeforeRot] = await Promise.all([hub.harness.snapshot(AssistantDoc, BG), hub.harness.snapshot(KuloStateDoc, BG)]);
    observeAssistantConnectorEpochs(hub.harness, asstBeforeRot);
    const origSearchDigests = hub.assistantLedger.searchDigests.bind(hub.assistantLedger);
    const searchSpy = vi.spyOn(hub.assistantLedger, "searchDigests").mockImplementation((async (q) => {
      const rows = await origSearchDigests(q);
      // Oscillate `[a,b] -> [a] -> [a,b]` mid-query!
      await hub.harness.commit(async (tx) => { (await tx.doc(AssistantDoc)).lark = { enabled: true, selectedProfiles: ["a"] }; }, BG);
      observeAssistantConnectorEpochs(hub.harness, await hub.harness.snapshot(AssistantDoc, BG));
      await hub.harness.commit(async (tx) => { (await tx.doc(AssistantDoc)).lark = { enabled: true, selectedProfiles: ["a", "b"] }; }, BG);
      observeAssistantConnectorEpochs(hub.harness, await hub.harness.snapshot(AssistantDoc, BG));
      return rows;
    }) as typeof hub.assistantLedger.searchDigests);

    const { computeProactiveAuthEpoch } = await import("../packages/hub/src/proactive-delivery.js");
    const primaryEpochA = computeProactiveAuthEpoch(asstBeforeRot, stBeforeRot, "root", "lark:a");
    const rotFetchOut = await hub._rt.superagent.backstageHost.fetchAuthorizedEvidence!({
      topicId: "root", projectId: null, sourceApp: "lark:a", authEpoch: primaryEpochA,
      query: { query: "财报摘要" }, maxItems: 5,
    });
    searchSpy.mockRestore();
    expect(rotFetchOut.authorized).toBe(false);
    expect(rotFetchOut.reason).toBe("evidence_source_revoked");

    // --- (5) P2-03 (#4/#1/#2) & P2-01 quota rollback: atomic `reviewTasks` in `admitted`, concurrent `attach_next` A & B isolation, supplementary Spark revocation & `supp_auth:spark` persistence ---
    const mkSimpleWake = async (marker: string, requested = false) => {
      const nowW = Date.now();
      const b = await hub.assistantLedger.ingestBatch("local", {
        batchId: `b-${marker}`, streamId: "s", sourceEpoch: "ep", driverId: "lark-cli",
        events: [{ nativeEventId: `ne-${marker}`, eventVersion: "1", appId: "lark:a", appLabel: "飞书A", title: marker, body: `${marker} 内容`, occurredAt: nowW }],
      }, (s) => s, nowW);
      const ev = b.inserted[0]!;
      return {
        ev,
        wake: {
          situationId: situationIdFromKey(`sit:${marker}`), situationKey: `sit:${marker}`, title: marker, summary: `${marker} 内容`,
          matchedRules: [], isCritical: false, requested, priorUpdatedAt: 0, receiptKeys: [`rk-${marker}`],
          digest: { id: 40, createdAt: nowW, appId: "lark:a", appLabel: "飞书A", category: "work" as const, disposition: "notify_brain" as const, urgency: "normal" as const, digest: marker, eventIds: [ev.id], situationKey: `sit:${marker}` },
          events: [ev],
        },
      };
    };

    // Concurrent `attach_next` A & B in same conversation + check (#4) `reviewTasks` already `in_flight` during inference!
    let sawInFlightReviewTaskBeforeModel = false;
    let releaseBarrier!: () => void;
    const bothInFlight = new Promise<void>((r) => { releaseBarrier = r; });
    let enteredCount = 0;
    for (const m of ["CONC_ATTACH_A", "CONC_ATTACH_B"]) {
      wakeScript.set(m, async () => {
        const bSnap = await hub.harness.snapshot(BackstageBudgetDoc, BG);
        if (Object.values(bSnap?.reviewTasks ?? {}).some((t) => t.status === "in_flight" && Boolean(t.deliveryRecordKey))) {
          sawInFlightReviewTaskBeforeModel = true;
        }
        enteredCount++;
        if (enteredCount >= 2) releaseBarrier();
        await bothInFlight;
        return { outcome: "prepared", disposition: "attach_next", draftText: `顺带提醒 ${m}`, whyEvidence: "相关", whyDelivery: "下次顺带提" };
      });
    }
    const [concA, concB] = await Promise.all([mkSimpleWake("CONC_ATTACH_A", true), mkSimpleWake("CONC_ATTACH_B", true)]);
    const [resConcA, resConcB] = await Promise.all([
      hub._rt.superagent.executeCoordinatorWake(concA.wake),
      hub._rt.superagent.executeCoordinatorWake(concB.wake),
    ]);
    expect([resConcA.status, resConcB.status]).toEqual(["skipped", "skipped"]);
    expect(sawInFlightReviewTaskBeforeModel).toBe(true);

    const delivAfterConc = await hub.harness.snapshot(ProactiveDeliveryDoc, BG);
    const recConcA = Object.values(delivAfterConc?.records ?? {}).find((r) => r.situationKey === "sit:CONC_ATTACH_A")!;
    const recConcB = Object.values(delivAfterConc?.records ?? {}).find((r) => r.situationKey === "sit:CONC_ATTACH_B")!;
    const attachItems = delivAfterConc?.attachNext?.[String(rootCid)] ?? [];
    const itemA = attachItems.find((x) => x.summary.includes("CONC_ATTACH_A")) as { deliveryRecordKey?: string; sourceEventIds?: string[] } | undefined;
    const itemB = attachItems.find((x) => x.summary.includes("CONC_ATTACH_B")) as { deliveryRecordKey?: string; sourceEventIds?: string[] } | undefined;
    expect(itemA?.deliveryRecordKey).toBe(recConcA.key);
    expect(itemA?.sourceEventIds).toEqual([concA.ev.id]);
    expect(itemB?.deliveryRecordKey).toBe(recConcB.key);
    expect(itemB?.sourceEventIds).toEqual([concB.ev.id]);

    // Deleting ONLY `ev-B` + `cancelProactiveDeliveriesForDeletedEventsInTx` purges B's `attach_next` while A's survives!
    await hub.assistantLedger.deleteEvents([concB.ev.id]);
    await hub.harness.commit((tx) => cancelProactiveDeliveriesForDeletedEventsInTx(tx, { eventIds: [concB.ev.id], now: Date.now() }), BG);
    const attachAfterPurgeB = (await hub.harness.snapshot(ProactiveDeliveryDoc, BG))?.attachNext?.[String(rootCid)] ?? [];
    expect(attachAfterPurgeB.some((x) => x.summary.includes("CONC_ATTACH_A"))).toBe(true);
    expect(attachAfterPurgeB.some((x) => x.summary.includes("CONC_ATTACH_B"))).toBe(false);

    // Supplementary Spark evidence (`P2-03 #2`):
    // 1) Surviving Spark stamps `supp_auth:spark` and `supp_obs:spark` on `curRec.sourceEpochs`;
    // 2) Disabling Spark right after Pass-2 model response (before `pubStage`) cancels with `0` publications & `0` notifications!
    const sparkEv = await hub.assistantLedger.ingestBatch("local", {
      batchId: "b-spark-supp", streamId: "s-spark", sourceEpoch: "ep-sp1", driverId: "spark-mail",
      events: [{ nativeEventId: "ne-spark-1", eventVersion: "1", appId: "spark", appLabel: "Spark", title: "供应商合同", body: "Spark 邮件确认合同附录已签署", occurredAt: Date.now() }],
    }, (s) => s, Date.now());
    await hub.assistantLedger.recordDigest({
      createdAt: Date.now(), appId: "spark", appLabel: "Spark", category: "work", disposition: "archive", urgency: "normal",
      situationKey: "sit:spark-contract", digest: "Spark 邮件确认合同附录已签署", eventIds: sparkEv.inserted.map((e) => e.id),
    }, (s) => s);

    wakeScript.set("SUPP_SPARK_SURVIVE", async (idx) => idx === 1
      ? { outcome: "needs_evidence", disposition: "record", whyEvidence: "查邮件", whyDelivery: "待查", evidenceQuery: { query: "合同附录", sourceApps: ["spark"] } }
      : { outcome: "publish_requested", disposition: "deliver", draftText: "合同附录已在邮件确认签署。", whyEvidence: "Spark 证实", whyDelivery: "提醒推进" });
    const suppSurviveWake = await mkSimpleWake("SUPP_SPARK_SURVIVE", true);
    const outSuppSurvive = await hub._rt.superagent.executeCoordinatorWake(suppSurviveWake.wake);
    expect(outSuppSurvive.status).toBe("woken");
    const recSuppSurvive = Object.values((await hub.harness.snapshot(ProactiveDeliveryDoc, BG))?.records ?? {}).find((r) => r.situationKey === "sit:SUPP_SPARK_SURVIVE");
    expect(recSuppSurvive?.sourceEpochs?.["supp_auth:spark"]).toBeTruthy();
    expect(recSuppSurvive?.sourceEpochs?.["supp_obs:spark"]).toBeTruthy();

    wakeScript.set("SUPP_SPARK_REVOKED", async (idx) => idx === 1
      ? { outcome: "needs_evidence", disposition: "record", whyEvidence: "查邮件", whyDelivery: "待查", evidenceQuery: { query: "合同附录", sourceApps: ["spark"] } }
      : { outcome: "publish_requested", disposition: "deliver", draftText: "不应发布的已禁用邮件摘要。", whyEvidence: "Spark", whyDelivery: "交付" });
    const origInspectOutgoing = hub.assistantLedger.inspectOutgoingResolution.bind(hub.assistantLedger);
    const inspectSpy = vi.spyOn(hub.assistantLedger, "inspectOutgoingResolution").mockImplementationOnce((async (arg) => {
      // Disable Spark AFTER Pass-2 backstage review finishes and RIGHT BEFORE `pubStage` commits!
      await hub.harness.commit(async (tx) => { (await tx.doc(AssistantDoc)).spark = { enabled: false }; }, BG);
      observeAssistantConnectorEpochs(hub.harness, await hub.harness.snapshot(AssistantDoc, BG));
      return origInspectOutgoing(arg);
    }) as typeof hub.assistantLedger.inspectOutgoingResolution);
    const pubsBeforeSparkRevoke = await pubCount(), alertsBeforeSparkRevoke = alertCount();
    const suppRevokedWake = await mkSimpleWake("SUPP_SPARK_REVOKED", false);
    const outSuppRevoked = await hub._rt.superagent.executeCoordinatorWake(suppRevokedWake.wake);
    inspectSpy.mockRestore();
    expect(outSuppRevoked.status).toBe("skipped");
    expect(await pubCount()).toBe(pubsBeforeSparkRevoke);
    expect(alertCount()).toBe(alertsBeforeSparkRevoke);
    const recSuppRevoked = Object.values((await hub.harness.snapshot(ProactiveDeliveryDoc, BG))?.records ?? {}).find((r) => r.situationKey === "sit:SUPP_SPARK_REVOKED");
    expect(recSuppRevoked?.reviewOutcome).toBe("cancelled");
    expect(recSuppRevoked?.outcomeReason).toBe("supplementary_evidence_revoked");

    // P2-01 quota confirmation abort (`confirmUnrequestedPublicationQuotaInTx` returning `false`): rolls back `ContentPublicationEntry` (`0` publications)!
    wakeScript.set("QUOTA_CONFIRM_REJECT", () => ({
      outcome: "publish_requested", disposition: "deliver",
      draftText: "配额复核拒绝时必须整体回滚且绝不残留公开条目。",
      whyEvidence: "非请求提醒", whyDelivery: "配额边界验证",
    }));
    const origCommitForQuota = hub.harness.commit.bind(hub.harness);
    let injectedQuotaDuplicate = false;
    const quotaCommitSpy = vi.spyOn(hub.harness, "commit").mockImplementation(((fn: Parameters<typeof origCommitForQuota>[0], ctxArg?: Parameters<typeof origCommitForQuota>[1]) => {
      return origCommitForQuota(async (tx) => {
        const origAppend = tx.appendEntry.bind(tx);
        const proxyTx = new Proxy(tx, {
          get(target, prop) {
            if (prop === "appendEntry") {
              return async (...a: Parameters<typeof origAppend>) => {
                const entry = await origAppend(...a);
                if (!injectedQuotaDuplicate && a[0] === ContentPublicationEntry) {
                  injectedQuotaDuplicate = true;
                  const td = await target.doc(SubconsciousTendingDoc);
                  td.whyRecords["dup-pub-claim"] = {
                    candidateKey: "dup-pub-claim", topicId: "root", conversationId: rootCid, track: "requested",
                    title: "dup", summary: "dup", publicationRef: `pub:${rootCid}:${Number(entry.id)}`,
                    whyEvidence: "dup", whyDelivery: "dup", coverage: "complete",
                    deliveryChain: { mode: "active", wouldDisposition: "deliver", finalDisposition: "deliver", suppressed: false, publicationRef: `pub:${rootCid}:${Number(entry.id)}` },
                    createdAt: Date.now(), updatedAt: Date.now(),
                  };
                }
                return entry;
              };
            }
            const v = Reflect.get(target, prop, target);
            return typeof v === "function" ? v.bind(target) : v;
          },
        });
        return fn(proxyTx);
      }, ctxArg);
    }) as typeof hub.harness.commit);
    const pubsBeforeQuotaReject = await pubCount(), alertsBeforeQuotaReject = alertCount();
    const quotaRejectWake = await mkSimpleWake("QUOTA_CONFIRM_REJECT", false);
    const outQuotaReject = await hub._rt.superagent.executeCoordinatorWake(quotaRejectWake.wake);
    quotaCommitSpy.mockRestore();
    expect(injectedQuotaDuplicate).toBe(true);
    expect(outQuotaReject.status).toBe("skipped");
    expect(await pubCount()).toBe(pubsBeforeQuotaReject);
    expect(alertCount()).toBe(alertsBeforeQuotaReject);
    const recQuotaReject = Object.values((await hub.harness.snapshot(ProactiveDeliveryDoc, BG))?.records ?? {}).find((r) => r.situationKey === "sit:QUOTA_CONFIRM_REJECT");
    expect(recQuotaReject?.outcomeReason).toBe("quota_confirm_rejected");
    expect(recQuotaReject?.publicationRef).toBeUndefined();

    // --- (6) P3-02 (`isSourceLive` in `hub-assistant-wiring.ts`): unselected `lark:finance` and disabled `spark` rejected by live connector check! ---
    await hub.harness.commit((tx) => createGoalInTx(tx, {
      id: "goal-r6-liveness", topicId: "root", conversationId: rootCid,
      userWords: "实时连接器存活核验", assistantDistillation: "实时连接器存活核验", stopCondition: "完成", deliveryTarget: "root", now: Date.now(),
    }), BG);
    // `AssistantDoc.lark.selectedProfiles` is `["a", "b"]` (NOT `"finance"`) and `AssistantDoc.spark.enabled` is `false`!
    await expect(hub._rt.superagent.handleTool({
      action: "create_wave_plan", conversationId: rootCid, now: Date.now(), goalId: "goal-r6-liveness",
      authorizedSources: ["lark:finance"], waves: [{ id: "w1", waveSteps: [{ id: "s1", title: "财务", primarySource: "lark:finance" }] }],
    })).rejects.toMatchObject({ status: 403, code: "workspace_scope_denied" });
    await expect(hub._rt.superagent.handleTool({
      action: "create_wave_plan", conversationId: rootCid, now: Date.now(), goalId: "goal-r6-liveness",
      authorizedSources: ["spark"], waves: [{ id: "w1", waveSteps: [{ id: "s1", title: "邮件", primarySource: "spark" }] }],
    })).rejects.toMatchObject({ status: 403, code: "workspace_scope_denied" });

    // --- (7) R4-18 (`tools-router.ts` `kulo_ticket_ask_user` with `show_card: false`): generates unique `waiting.requestId` so old card A's `directStop` cannot stop wait B! ---
    askTicketId = "tk-r418-cardless";
    await hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      st.tickets[askTicketId] = {
        id: askTicketId, commandId: "cmd:r418", title: "双阶段询问任务", goal: "验证无卡等待", role: "kulo", status: "waiting",
        originConversationId: rootCid, envId: "local", workspaceDir: "", workerConversationId: 0, projectRevision: 1, runEpoch: 1,
        createdAt: Date.now(), updatedAt: Date.now(),
        delegation: { id: "d:r418", fingerprint: "fp", rootTicketId: askTicketId, mode: "standard", reworkCount: 0, owner: { provider: "kulo" }, executor: { envId: "local", role: "kulo", bindingKey: "local" } },
      };
    }, BG);

    askCardPhase = "card_a";
    await sendAndWait(hub, "先弹决策卡片 A 询问第一阶段");
    const tkAfterCardA = (await hub.harness.snapshot(KuloStateDoc, BG))?.tickets[askTicketId];
    const cardAId = tkAfterCardA?.waiting?.cardId;
    const reqAId = tkAfterCardA?.waiting?.requestId;
    expect(cardAId).toBeTruthy();
    expect(reqAId).toBeTruthy();

    // Ticket enters second wait B with `show_card: false` (same `runEpoch: 1`, card A still pending in `ActionConfirmationsDoc`)!
    askCardPhase = "cardless_b";
    await sendAndWait(hub, "进入第二阶段无卡片等待 B");
    const tkAfterWaitB = (await hub.harness.snapshot(KuloStateDoc, BG))?.tickets[askTicketId];
    expect(tkAfterWaitB?.waiting?.cardId).toBeUndefined();
    expect(tkAfterWaitB?.waiting?.requestId).toMatch(/^(?:cfm_wait_|req-wait-)/);
    expect(tkAfterWaitB?.waiting?.requestId).not.toBe(reqAId);

    // Clicking `stop_a` on old card A MUST be rejected with 409 (`ticket_authority_changed`) and MUST NOT stop `tk-r418-cardless`!
    const cardA = (await hub.uiCards.get(cardAId!))!;
    const stopActionId = cardA.actions.find((a) => a.id.includes("stop_a") || a.label.includes("停止"))?.id ?? "opt:stop_a";
    await expect(hub.submitUiAction({
      cardId: cardA.cardId, revision: cardA.revision, actionId: stopActionId, values: {}, commandId: "ui-stop-stale-card-a",
    })).rejects.toMatchObject({ status: 409 });
    expect((await hub.harness.snapshot(KuloStateDoc, BG))?.tickets[askTicketId]?.status).toBe("waiting");

    unsubNotif();
  });

  it("8. R8 Wiring Astra Counterexamples (P2-01 #1, P2-03 #1/#2/#4, P3-02 #3 & P3-04 kulo_task_board): local-only/no-billing rejects subscriptionConsent='granted' & never grants paid Main Brain, syncQuietResumeTimer arms right after admitted, in_flight protects pubStage on reconnect, supplementary Spark forgetEvents purges attach_next, live Lark ready/auto-profile check, and kulo_task_board wake unfreeze/cancel", async () => {
    // --- (1) P2-01 (#1): Independent validation of `subconsciousMode` & `subscriptionConsent`! ---
    expect(hasExplicitBackstageConfigIntent("请开启后台审议，只使用本地模型，不计费", { subconsciousMode: "active", subscriptionConsent: "granted" })).toBe(false);
    expect(hasExplicitBackstageConfigIntent("请开启后台审议，只使用本地模型，不计费", { subconsciousMode: "active" })).toBe(true);
    expect(hasExplicitBackstageConfigIntent("请开启后台审议，只使用本地模型，不计费", { subconsciousMode: "active", subscriptionConsent: "declined" })).toBe(true);
    expect(hasExplicitBackstageConfigIntent("请开启后台审议", { subconsciousMode: "active", subscriptionConsent: "granted" })).toBe(false);

    const wakeScript = new Map<string, (idx: number) => Promise<Record<string, unknown>> | Record<string, unknown>>();
    const callIdxByMarker = new Map<string, number>();
    let boardPhase: "unfreeze_wake" | "cancel_wake" | "idle" = "idle";
    let targetWakeKey = "";
    let seenBoardResults = 0;
    let boardSchemaProps: Record<string, unknown> | undefined;

    const fx = await createHubFixture({
      prefix: "kulo-r8-wiring-", provider: "openai", modelId: "test-model", config: { model: { apiKey: "" } },
      respond: async (req) => {
        const full = JSON.stringify(req);
        if (full.includes("无会话零工具幕后审议引擎") || full.includes("isolated zero-tool backstage review engine")) {
          for (const [marker, fn] of wakeScript.entries()) {
            if (full.includes(marker)) {
              const n = (callIdxByMarker.get(marker) ?? 0) + 1;
              callIdxByMarker.set(marker, n);
              return textTurn(JSON.stringify(await fn(n)));
            }
          }
          return textTurn(JSON.stringify({ outcome: "silent_decided", disposition: "record", whyEvidence: "ok", whyDelivery: "noop" }));
        }
        if (boardPhase !== "idle") {
          const toolsSet = collectContextTools(req);
          if (!toolsSet.has("kulo_task_board")) return toolTurn("tool_search", { query: "kulo_task_board", limit: 4 });
          const allDefTools = [...(req.tools ?? []), ...req.messages.flatMap((m) => (m.role === "system" ? (m.toolsAdded ?? []) : []))];
          const rawBoard = allDefTools.find((t) => t.name === "kulo_task_board") as { parameters?: { properties?: Record<string, unknown> } } | undefined;
          boardSchemaProps ??= rawBoard?.parameters?.properties ?? {};
          const results = allToolResults(req, "kulo_task_board").slice(seenBoardResults);
          if (results.length === 0) {
            return boardPhase === "unfreeze_wake"
              ? toolTurn("kulo_task_board", { action: "reconfirm_restored_wake", wake_key: targetWakeKey })
              : toolTurn("kulo_task_board", { action: "cancel_frozen_wake", wake_key: targetWakeKey });
          }
          seenBoardResults += results.length;
          boardPhase = "idle";
          return textTurn("已处理冻结唤醒");
        }
        return textTurn("OK");
      },
    });

    const { hub } = fx;
    vi.spyOn(hub._rt.models, "checkAuth").mockResolvedValue({ type: "oauth" });
    let larkSnapState: Awaited<ReturnType<typeof hub.larkConnector.status>> = {
      enabled: true, cliAvailable: true,
      profiles: [{ name: "ops", ready: true, default: true }],
      selectedProfiles: ["ops"],
    };
    let onLarkStatusCheck: (() => Promise<void>) | undefined;
    vi.spyOn(hub.larkConnector, "status").mockImplementation(async () => {
      if (onLarkStatusCheck) { const fn = onLarkStatusCheck; onLarkStatusCheck = undefined; await fn(); }
      return larkSnapState;
    });

    const rootCid = Number(hub.rootConversation.id), now = Date.now();
    const emittedNotifs: unknown[] = [];
    const unsubUi = hub.subscribe({ onNotification: (n) => emittedNotifs.push(n) });

    // Seed `"请开启后台审议，只使用本地模型，不计费"` user entry & local background model (`mode: "local-managed"`):
    const localOnlyEid = await hub.harness.commit(async (tx) => {
      const asst = await tx.doc(AssistantDoc);
      asst.lark = { enabled: true, selectedProfiles: ["ops"] };
      asst.spark = { enabled: true };
      asst.backgroundModel = { mode: "local-managed", engine: "ollama", modelId: "qwen2.5:3b", consent: "granted", revision: 2 };
      const e = await tx.appendEntry(KuloUserEntry, rootCid as ConversationId, {
        data: { kuloContentVersion: 1, text: "请开启后台审议，只使用本地模型，不计费", attachments: [], requestId: "req-r8-local-only", createdAt: now },
        model: [{ role: "user", content: "请开启后台审议，只使用本地模型，不计费", timestamp: now }],
      });
      return Number(e.id as EntryId);
    }, BG);

    // Passing `subscriptionConsent: "granted"` MUST throw `403 config_intent_mismatch` and write 0 paid grants!
    await expect(hub._rt.superagent.handleTool({
      action: "configure_backstage", conversationId: rootCid, userEntryId: localOnlyEid,
      subconsciousMode: "active", subscriptionConsent: "granted", now,
    })).rejects.toMatchObject({ status: 403, code: "config_intent_mismatch" });
    expect((await hub.harness.snapshot(BackstageBudgetDoc, BG))?.subscriptionGrant).toBeUndefined();

    // `inspectDirectBackstageGrant` MUST NOT return `authorized: true` for paid Main Brain when `backgroundModel.mode` is local and grants are empty!
    const [stSnap, settingsSnap, asstSnap, budgetSnap] = await Promise.all([
      hub.harness.snapshot(KuloStateDoc, BG), hub.harness.snapshot(KuloSettingsDoc, BG),
      hub.harness.snapshot(AssistantDoc, BG), hub.harness.snapshot(BackstageBudgetDoc, BG),
    ]);
    const kuloChoice = agentSelection(stSnap!, settingsSnap!, "kulo")!;
    const localDirectCheck = inspectDirectBackstageGrant(kuloChoice, settingsSnap, asstSnap, budgetSnap, "openai");
    expect(localDirectCheck.authorized).toBe(false);
    expect(localDirectCheck.localAmbientConfigured).toBe(true);

    // While local ambient runtime is stopped (`running: false`), `checkBackstageReadyAndAuthorized` returns `ready: false`; when running (`running: true`), `configure_backstage({ subconsciousMode: "active" })` & `ready: true` succeed with 0 paid grants!
    const ambientStatusSpy = vi.spyOn(hub.ambientModel, "status").mockResolvedValue({
      mode: "local-managed", engine: "ollama", modelId: "qwen2.5:3b", running: true, managed: true,
    } as never);
    const localActiveOut = await hub._rt.superagent.handleTool({
      action: "configure_backstage", conversationId: rootCid, userEntryId: localOnlyEid,
      subconsciousMode: "active", now: now + 1,
    }) as { mode: string; subscriptionGrant?: unknown };
    expect(localActiveOut.mode).toBe("active");
    expect(localActiveOut.subscriptionGrant).toBeUndefined();
    expect((await checkBackstageReadyAndAuthorized({ harness: hub.harness, ambientModel: hub.ambientModel, defaultProviderId: "openai" })).ready).toBe(true);
    ambientStatusSpy.mockRestore();

    // Switch to authorized `kulo-provider` test model for end-to-end `P2-03 (#2, #1, #4)` wake execution tests:
    // While `localOnly === true`, switching `ambientModel` to `kulo-provider` WITHOUT explicit user paid consent stays blocked (`backstage_local_only_unavailable`)!
    await hub.ambientModel.configure({ mode: "kulo-provider", providerId: "openai", modelId: "test-model" });
    expect((await checkBackstageReadyAndAuthorized({ harness: hub.harness, ambientModel: hub.ambientModel, defaultProviderId: "openai" }))).toMatchObject({
      ready: false, reason: "backstage_local_only_unavailable",
    });
    const allowPaidEid = await hub.harness.commit(async (tx) => {
      const e = await tx.appendEntry(KuloUserEntry, rootCid as ConversationId, {
        data: { kuloContentVersion: 1, text: "同意开启后台审议并授权计费模型推理", attachments: [], requestId: "req-r8-grant-paid", createdAt: now + 2 },
        model: [{ role: "user", content: "同意开启后台审议并授权计费模型推理", timestamp: now + 2 }],
      });
      return Number(e.id as EntryId);
    }, BG);
    await hub._rt.superagent.handleTool({
      action: "configure_backstage", conversationId: rootCid, userEntryId: allowPaidEid,
      subconsciousMode: "active", subscriptionConsent: "granted", now: now + 2,
    });

    // --- (2) P2-03 (#2) & P2-03 (#1):
    //   - (#2) `syncQuietResumeTimer(false)` is called immediately after `admitted` commits BEFORE `evaluateWakeViaBackstageReview` model call resolves!
    //   - (#1) One-shot watch rule hits Pass 1 (`needs_evidence`) -> Pass 2 (`publish_requested` + `draftText`), and client reconnect runs `reconcilePendingDeliveries` BEFORE `isSourceLive` / `pubStage` finishes -> `in_flight` protects `pubStage` (0 `recovered_empty_output`, 1 formal `ContentPublicationEntry`, `reviewTasks` settled)! ---
    let onceRule!: P.AssistantWatchRule;
    await hub.harness.commit(async (tx) => {
      onceRule = createWatchRuleInDoc(await tx.doc(AssistantDoc), {
        label: "盯金丝雀单次告警", mode: "once", apps: ["lark"], keywords: ["R8_ONCE_RECONNECT"], targetTopicId: "root",
      }, now);
    }, BG);

    const syncTimerSpy = vi.spyOn(hub.assistantProactiveWake, "syncQuietResumeTimer");
    let timerArmedBeforeModelFinish = false;
    wakeScript.set("R8_ONCE_RECONNECT", async (idx) => {
      if (idx === 1) {
        timerArmedBeforeModelFinish = syncTimerSpy.mock.calls.length >= 1;
        return {
          outcome: "needs_evidence", disposition: "record",
          whyEvidence: "补查飞书确认压测指标", whyDelivery: "待补证",
          evidenceQuery: { query: "R8_ONCE_RECONNECT", sourceApps: ["lark:ops"] },
        };
      }
      return {
        outcome: "publish_requested", disposition: "deliver",
        draftText: "单次盯盘命中：R8 金丝雀压测指标已确认全部达标。",
        whyEvidence: "飞书补证通过", whyDelivery: "命中单次关注规则立即通知",
      };
    });

    const onceEvBatch = await hub.assistantLedger.ingestBatch("local", {
      batchId: "b-r8-once", streamId: "s-r8", sourceEpoch: "ep-1", driverId: "lark-cli",
      events: [{ nativeEventId: "ne-r8-once", eventVersion: "1", appId: "lark:ops", appLabel: "飞书", title: "R8_ONCE_RECONNECT", body: "R8_ONCE_RECONNECT 压测绿灯", occurredAt: now + 5 }],
    }, (s) => s, now + 5);
    await hub.assistantLedger.recordDigest({
      createdAt: now + 5, appId: "lark:ops", appLabel: "飞书", category: "work", disposition: "notify_brain", urgency: "normal",
      situationKey: "sit:R8_ONCE_RECONNECT", digest: "R8_ONCE_RECONNECT 压测绿灯", eventIds: onceEvBatch.inserted.map((e) => e.id),
    }, (s) => s);

    // Trigger `reconcilePendingDeliveries` right inside `checkUsedSourcesLiveOutsideTx` (`larkConnector.status()`) AFTER Pass-2 returns and BEFORE `pubStage` commits!
    let armedPostPass2Reconnect = false;
    wakeScript.set("R8_ONCE_RECONNECT", async (idx) => {
      if (idx === 1) {
        timerArmedBeforeModelFinish = syncTimerSpy.mock.calls.length >= 1;
        return {
          outcome: "needs_evidence", disposition: "record",
          whyEvidence: "补查飞书确认压测指标", whyDelivery: "待补证",
          evidenceQuery: { query: "R8_ONCE_RECONNECT", sourceApps: ["lark:ops"] },
        };
      }
      armedPostPass2Reconnect = true;
      onLarkStatusCheck = async () => {
        await hub.assistantProactiveWake.reconcilePendingDeliveries(BG);
      };
      return {
        outcome: "publish_requested", disposition: "deliver",
        draftText: "单次盯盘命中：R8 金丝雀压测指标已确认全部达标。",
        whyEvidence: "飞书补证通过", whyDelivery: "命中单次关注规则立即通知",
      };
    });

    const pubsBeforeOnce = (await hub.rootConversation.entries({ order: "ascending" }, 200, undefined, BG)).items.filter(ContentPublicationEntry.is).length;
    const onceEv = onceEvBatch.inserted[0]!;
    const outOnceReconnect = await hub._rt.superagent.executeCoordinatorWake({
      situationId: situationIdFromKey("sit:R8_ONCE_RECONNECT"), situationKey: "sit:R8_ONCE_RECONNECT",
      title: "R8_ONCE_RECONNECT", summary: "R8_ONCE_RECONNECT 压测绿灯",
      matchedRules: [onceRule], isCritical: false, requested: true, priorUpdatedAt: 0, receiptKeys: ["rk-r8-once"],
      digest: { id: 81, createdAt: now + 5, appId: "lark:ops", appLabel: "飞书", category: "work", disposition: "notify_brain", urgency: "normal", digest: "R8_ONCE_RECONNECT", eventIds: [onceEv.id], situationKey: "sit:R8_ONCE_RECONNECT" },
      events: [onceEv],
    });
    syncTimerSpy.mockRestore();
    expect(timerArmedBeforeModelFinish).toBe(true);
    expect(armedPostPass2Reconnect).toBe(true);
    expect(outOnceReconnect.status).toBe("woken");

    const pubsAfterOnce = (await hub.rootConversation.entries({ order: "ascending" }, 200, undefined, BG)).items.filter(ContentPublicationEntry.is);
    expect(pubsAfterOnce).toHaveLength(pubsBeforeOnce + 1);
    expect(pubsAfterOnce.at(-1)?.data.fallbackText).toContain("R8 金丝雀压测指标已确认全部达标");
    const recOnce = Object.values((await hub.harness.snapshot(ProactiveDeliveryDoc, BG))?.records ?? {}).find((r) => r.situationKey === "sit:R8_ONCE_RECONNECT");
    expect(recOnce?.deliveryStatus).toBe("published");
    expect(recOnce?.outcomeReason).not.toBe("recovered_empty_output");
    const onceTask = Object.values((await hub.harness.snapshot(BackstageBudgetDoc, BG))?.reviewTasks ?? {}).find((t) => t.deliveryRecordKey === recOnce?.key);
    expect(onceTask?.status).toBe("settled");

    // --- (3) P2-03 (#4): Supplementary Spark `eventIds` + `sourceEpochs` stamped onto `attach_next`; forgetting ONLY `[sparkSuppEvId]` purges `attach_next`! ---
    const sparkSuppBatch = await hub.assistantLedger.ingestBatch("local", {
      batchId: "b-r8-spark-attach", streamId: "s-sp", sourceEpoch: "ep-sp", driverId: "spark-mail",
      events: [{ nativeEventId: "ne-r8-sp-attach", eventVersion: "1", appId: "spark", appLabel: "Spark", title: "法务补充条款", body: "Spark 邮件：法务补充条款 v2 已归档", occurredAt: now + 10 }],
    }, (s) => s, now + 10);
    const sparkSuppEvId = sparkSuppBatch.inserted[0]!.id;
    await hub.assistantLedger.recordDigest({
      createdAt: now + 10, appId: "spark", appLabel: "Spark", category: "work", disposition: "archive", urgency: "low",
      situationKey: "sit:r8-spark-clause", digest: "法务补充条款 v2 已归档", eventIds: [sparkSuppEvId],
    }, (s) => s);

    const larkPrimBatch = await hub.assistantLedger.ingestBatch("local", {
      batchId: "b-r8-lark-prim", streamId: "s-lk", sourceEpoch: "ep-lk", driverId: "lark-cli",
      events: [{ nativeEventId: "ne-r8-lk-prim", eventVersion: "1", appId: "lark:ops", appLabel: "飞书", title: "R8_SUPP_ATTACH", body: "请顺带核对法务补充条款", occurredAt: now + 11 }],
    }, (s) => s, now + 11);
    const larkPrimEv = larkPrimBatch.inserted[0]!;

    wakeScript.set("R8_SUPP_ATTACH", async (idx) => idx === 1
      ? { outcome: "needs_evidence", disposition: "record", whyEvidence: "查 Spark 邮件", whyDelivery: "待查", evidenceQuery: { query: "法务补充条款", sourceApps: ["spark"] } }
      : { outcome: "prepared", disposition: "attach_next", draftText: "顺带同步：Spark 邮件确认法务补充条款 v2 已归档。", whyEvidence: "Spark 邮件证实", whyDelivery: "下次对话顺带提及" });

    const outSuppAttach = await hub._rt.superagent.executeCoordinatorWake({
      situationId: situationIdFromKey("sit:R8_SUPP_ATTACH"), situationKey: "sit:R8_SUPP_ATTACH",
      title: "R8_SUPP_ATTACH", summary: "请顺带核对法务补充条款",
      matchedRules: [], isCritical: false, requested: true, priorUpdatedAt: 0, receiptKeys: ["rk-r8-supp-attach"],
      digest: { id: 82, createdAt: now + 11, appId: "lark:ops", appLabel: "飞书", category: "work", disposition: "notify_brain", urgency: "normal", digest: "R8_SUPP_ATTACH", eventIds: [larkPrimEv.id], situationKey: "sit:R8_SUPP_ATTACH" },
      events: [larkPrimEv],
    });
    expect(outSuppAttach.status).toBe("skipped");

    const attachBeforeForget = ((await hub.harness.snapshot(ProactiveDeliveryDoc, BG))?.attachNext?.[String(rootCid)] ?? [])
      .find((a) => a.summary.includes("法务补充条款 v2")) as { sourceEventIds?: string[]; sourceEpochs?: Record<string, string> } | undefined;
    expect(attachBeforeForget).toBeDefined();
    expect(attachBeforeForget?.sourceEventIds).toEqual(expect.arrayContaining([larkPrimEv.id, sparkSuppEvId]));
    expect(attachBeforeForget?.sourceEpochs?.["supp_auth:spark"]).toBeTruthy();
    expect(attachBeforeForget?.sourceEpochs?.["supp_obs:spark"]).toBeTruthy();

    // Forget ONLY the supplementary Spark event `sparkSuppEvId` (while `larkPrimEv` remains alive!) -> `attach_next` item is immediately purged!
    await hub.assistantLedger.deleteEvents([sparkSuppEvId]);
    await hub.harness.commit((tx) => cancelProactiveDeliveriesForDeletedEventsInTx(tx, { eventIds: [sparkSuppEvId], now: Date.now() }), BG);
    const attachAfterForget = (await hub.harness.snapshot(ProactiveDeliveryDoc, BG))?.attachNext?.[String(rootCid)] ?? [];
    expect(attachAfterForget.some((a) => a.summary.includes("法务补充条款 v2"))).toBe(false);

    // --- (4) P3-02 (#3): `isSourceLive` checks real `larkConnector.status()` `ready === true` AND auto-selected `selectedProfiles: []`! ---
    await hub.harness.commit((tx) => createGoalInTx(tx, {
      id: "goal-r8-lark-ready", topicId: "root", conversationId: rootCid,
      userWords: "飞书真实就绪态核验", assistantDistillation: "飞书真实就绪态核验", stopCondition: "完成", deliveryTarget: "root", now: now + 20,
    }), BG);

    // Selected profile `"ops"` listed in `selectedProfiles`, but `larkConnector.status()` reports `ready: false` -> `403 workspace_scope_denied`!
    larkSnapState = {
      enabled: true, cliAvailable: true,
      profiles: [{ name: "ops", ready: false, default: true }],
      selectedProfiles: ["ops"],
    };
    await expect(hub._rt.superagent.handleTool({
      action: "create_wave_plan", conversationId: rootCid, now: now + 21, goalId: "goal-r8-lark-ready",
      authorizedSources: ["lark:ops"], waves: [{ id: "w1", waveSteps: [{ id: "s1", title: "离线账号拒绝", primarySource: "lark:ops" }] }],
    })).rejects.toMatchObject({ status: 403, code: "workspace_scope_denied" });

    // Empty `AssistantDoc.lark.selectedProfiles = []` (auto-select) + `larkConnector.status()` reports single auto-selected `corp` with `ready: true` -> BOTH `"lark"` and `"lark:corp"` succeed!
    await hub.harness.commit(async (tx) => {
      (await tx.doc(AssistantDoc)).lark = { enabled: true, selectedProfiles: [] };
    }, BG);
    larkSnapState = {
      enabled: true, cliAvailable: true,
      profiles: [{ name: "corp", ready: true, default: true }],
      selectedProfiles: ["corp"],
    };
    const autoPlan = await hub._rt.superagent.handleTool({
      action: "create_wave_plan", conversationId: rootCid, now: now + 22, goalId: "goal-r8-lark-ready",
      authorizedSources: ["lark", "lark:corp"],
      waves: [{ id: "w1", waveSteps: [{ id: "s1", title: "自动选择就绪账号通过", primarySource: "lark:corp", authorizedFallbackSources: ["lark"] }] }],
    }) as { plan: { status: string } };
    expect(autoPlan.plan.status).toBe("active");

    // --- (5) P3-04: `kulo_task_board` exposes & executes `reconfirm_restored_wake` and `cancel_frozen_wake`! ---
    await executeWorkHandoff(hub.harness, {
      disposition: "wake_owner", key: "pw-r8-board-unfreeze", ownerId: "kulo", topicId: "root",
      targetKey: "topic:root", targetKind: "topic", summary: "待通过工具解冻的话题唤醒", deferCallbacks: true, now: now + 30,
    }, BG);
    await executeWorkHandoff(hub.harness, {
      disposition: "wake_owner", key: "pw-r8-board-cancel", ownerId: "kulo", topicId: "root",
      targetKey: "topic:root", targetKind: "topic", summary: "待通过工具取消的话题唤醒", deferCallbacks: true, now: now + 30,
    }, BG);
    await hub.harness.commit((tx) => freezeOnBackupRestoreInTx(tx, { highwaterMaxEpoch: 999, now: now + 31 }), BG);
    expect((await hub.harness.snapshot(GoalConvergenceDoc, BG))?.frozenPendingWakes?.["pw-r8-board-unfreeze:1"]).toBeDefined();
    expect((await hub.harness.snapshot(GoalConvergenceDoc, BG))?.frozenPendingWakes?.["pw-r8-board-cancel:1"]).toBeDefined();

    targetWakeKey = "pw-r8-board-unfreeze:1";
    boardPhase = "unfreeze_wake";
    await sendAndWait(hub, "确认恢复唤醒 pw-r8-board-unfreeze:1");
    const actionSchemaJson = JSON.stringify(boardSchemaProps?.action ?? {});
    expect(actionSchemaJson).toContain("reconfirm_restored_wake");
    expect(actionSchemaJson).toContain("cancel_frozen_wake");
    expect((await hub.harness.snapshot(GoalConvergenceDoc, BG))?.frozenPendingWakes?.["pw-r8-board-unfreeze:1"]).toBeUndefined();
    expect(((await hub.harness.snapshot(WorkHandoffDoc, BG))?.pendingWakes?.["pw-r8-board-unfreeze:1"] as { backupFrozen?: boolean } | undefined)?.backupFrozen).toBeUndefined();

    targetWakeKey = "pw-r8-board-cancel:1";
    boardPhase = "cancel_wake";
    await sendAndWait(hub, "取消冻结唤醒 pw-r8-board-cancel:1");
    expect((await hub.harness.snapshot(GoalConvergenceDoc, BG))?.frozenPendingWakes?.["pw-r8-board-cancel:1"]).toBeUndefined();
    expect((await hub.harness.snapshot(WorkHandoffDoc, BG))?.pendingWakes?.["pw-r8-board-cancel:1"]).toBeUndefined();

    unsubUi();
  });

  it("9. R9 Gate 2-4 Astra Counterexamples (P2-01, P2-03, P3-02 #3, P3-04 & P3-06): historical paid grant revoked by local-only active/active+declined + baseUrl drift + plainJson overlay safety, 60,001ms lease expiry draft/attach_next recovery & leaseToken CAS fencing, fresh Lark 20s cache bypass, 3 kulo_task_board wake scope/intent/token isolations, and cross-turn kulo_task_board applying recovery with 2nd proposal", async () => {
    let paidBackstageCalls = 0;
    let nextBoardArgs: Record<string, unknown> | null = null;
    let seenBoardCount = 0;
    const lastBoardErrors: string[] = [];
    const wakeReplies = new Map<string, () => Promise<Record<string, unknown>> | Record<string, unknown>>();

    const fx = await createHubFixture({
      prefix: "kulo-r9-wiring-", provider: "openai", modelId: "test-model", config: { model: { apiKey: "" } },
      respond: async (req) => {
        const full = JSON.stringify(req);
        if (full.includes("无会话零工具幕后审议引擎") || full.includes("isolated zero-tool backstage review engine")) {
          paidBackstageCalls++;
          for (const [marker, fn] of wakeReplies.entries()) {
            if (full.includes(marker)) return textTurn(JSON.stringify(await fn()));
          }
          return textTurn(JSON.stringify({ outcome: "silent_decided", disposition: "record", whyEvidence: "ok", whyDelivery: "noop" }));
        }
        if (nextBoardArgs) {
          const toolsSet = collectContextTools(req);
          if (!toolsSet.has("kulo_task_board")) return toolTurn("tool_search", { query: "kulo_task_board", limit: 4 });
          const results = allToolResults(req, "kulo_task_board").slice(seenBoardCount);
          if (results.length === 0) {
            return toolTurn("kulo_task_board", nextBoardArgs);
          }
          seenBoardCount += results.length;
          for (const r of results) {
            if (r.isError) lastBoardErrors.push(toolResultText(r));
          }
          nextBoardArgs = null;
          return textTurn("已执行任务看板操作");
        }
        return textTurn("OK");
      },
    });

    const { hub } = fx;
    vi.spyOn(hub._rt.models, "checkAuth").mockResolvedValue({ type: "oauth" });
    let onLarkLiveHook: (() => Promise<void>) | undefined;
    const larkStatusCalls: Array<{ force?: boolean } | undefined> = [];
    vi.spyOn(hub.larkConnector, "status").mockImplementation(async (opts) => {
      larkStatusCalls.push(opts);
      if (onLarkLiveHook) await onLarkLiveHook();
      return { enabled: true, cliAvailable: true, profiles: [{ name: "ops", ready: true, default: true }], selectedProfiles: ["ops"] };
    });

    const rootCid = Number(hub.rootConversation.id), now = Date.now();
    const emittedNotifs: Array<Record<string, unknown>> = [];
    const unsubUi = hub.subscribe({ onNotification: (n) => emittedNotifs.push(n as unknown as Record<string, unknown>) });

    const appendUserInConv = async (cid: number, text: string, reqId: string, ts: number) =>
      hub.harness.commit(async (tx) => {
        const e = await tx.appendEntry(KuloUserEntry, cid as ConversationId, {
          data: { kuloContentVersion: 1, text, attachments: [], requestId: reqId, createdAt: ts },
          model: [{ role: "user", content: text, timestamp: ts }],
        });
        return Number(e.id as EntryId);
      }, BG);

    // --- (1) P3-02 (#3): Real `LarkConnectorService.isProfileLive` bypasses the 20s `#cachedProfiles` cache! ---
    let fakeLarkClock = 1_000_000;
    let liveOpsReady = true;
    const realLark = new LarkConnectorService({
      executablePath: process.execPath,
      now: () => fakeLarkClock,
      persistedConfig: async () => ({ enabled: true, selectedProfiles: ["ops"] }),
      saveConfig: async () => {},
      redact: (s) => s,
      onEvents: async () => {},
    });
    vi.spyOn(realLark, "listProfiles").mockImplementation(async () => [{ name: "ops", ready: liveOpsReady, default: true }]);
    expect((await realLark.status()).profiles[0]?.ready).toBe(true);
    // Flip CLI readiness 2 seconds later (`< 20_000 ms` cache TTL!): unforced `status()` sees cached `true`, `isProfileLive("ops")` probes fresh `false`!
    fakeLarkClock += 2_000;
    liveOpsReady = false;
    expect((await realLark.status()).profiles[0]?.ready).toBe(true);
    expect(await realLark.isProfileLive("ops")).toBe(false);
    realLark.close();

    // --- (2) P2-01: Historical paid grant + `"只使用本地模型，不计费"` (`active` AND `active + declined`) + `plainJson` overlay safety + `0` paid Main-Brain calls + `baseUrl` drift check! ---
    await hub.harness.commit(async (tx) => {
      const asst = await tx.doc(AssistantDoc);
      ensureAssistantState(asst);
      asst.lark = { enabled: true, selectedProfiles: ["ops"] };
      asst.spark = { enabled: true };
    }, BG);

    // Step 2a: Grant paid direct Main Brain, then switch to `shadow` (preserving historical grant) — verify `JSON.stringify` NEVER throws `Cannot use a settled overlay`!
    const grantPaidEid1 = await appendUserInConv(rootCid, "同意开启后台审议并授权计费模型推理", "req-r9-grant-1", now + 1);
    const grantedCfg1 = await hub._rt.superagent.handleTool({
      action: "configure_backstage", conversationId: rootCid, userEntryId: grantPaidEid1,
      subconsciousMode: "active", subscriptionConsent: "granted", now: now + 1,
    });
    expect(() => JSON.stringify(grantedCfg1)).not.toThrow();
    const shadowEid1 = await appendUserInConv(rootCid, "暂停并切回后台审议影子模式", "req-r9-shadow-1", now + 2);
    const shadowCfg1 = await hub._rt.superagent.handleTool({
      action: "configure_backstage", conversationId: rootCid, userEntryId: shadowEid1,
      subconsciousMode: "shadow", now: now + 2,
    });
    expect(() => JSON.stringify(shadowCfg1)).not.toThrow();
    expect((await hub.harness.snapshot(BackstageBudgetDoc, BG))?.subscriptionGrant?.consent).toBe("granted");

    // Step 2b: Configure running local background model (`local-managed`), user says `"请开启后台审议，只使用本地模型，不计费"` -> BOTH `{ subconsciousMode: "active" }` AND `{ subconsciousMode: "active", subscriptionConsent: "declined" }` succeed, `localOnly === true`, historical grants revoked, and `executeCoordinatorWake` makes `0` paid Main-Brain calls!
    await hub.harness.commit(async (tx) => {
      (await tx.doc(AssistantDoc)).backgroundModel = {
        mode: "local-managed", engine: "ollama", modelId: "qwen2.5:3b", consent: "granted", revision: 5,
      };
    }, BG);
    const ambientStatusSpy = vi.spyOn(hub.ambientModel, "status").mockResolvedValue({
      mode: "local-managed", engine: "ollama", modelId: "qwen2.5:3b", running: true, managed: true,
    } as never);
    let localZeroToolCalls = 0;
    const localJsonSpy = vi.spyOn(hub.ambientModel, "completeZeroToolJson").mockImplementation((async (opts: { beforeSend?: () => Promise<void>; onWireSend?: () => Promise<void> }) => {
      await opts?.beforeSend?.();
      await opts?.onWireSend?.();
      localZeroToolCalls++;
      return JSON.stringify({
        outcome: "publish_requested", disposition: "deliver",
        draftText: "R9 纯本地审议：压测绿灯，零计费通知。",
        whyEvidence: "本地小模型核实飞书事件", whyDelivery: "命中单次关注规则",
      });
    }) as never);

    const localOnlyR9Eid = await appendUserInConv(rootCid, "请开启后台审议，只使用本地模型，不计费", "req-r9-local-only", now + 3);
    const localActive1 = await hub._rt.superagent.handleTool({
      action: "configure_backstage", conversationId: rootCid, userEntryId: localOnlyR9Eid,
      subconsciousMode: "active", now: now + 3,
    });
    expect(() => JSON.stringify(localActive1)).not.toThrow();
    expect(localActive1).toMatchObject({ mode: "active" });

    const localActiveDeclined = await hub._rt.superagent.handleTool({
      action: "configure_backstage", conversationId: rootCid, userEntryId: localOnlyR9Eid,
      subconsciousMode: "active", subscriptionConsent: "declined", now: now + 4,
    });
    expect(() => JSON.stringify(localActiveDeclined)).not.toThrow();
    expect(localActiveDeclined).toMatchObject({ mode: "active", subscriptionGrant: expect.objectContaining({ consent: "declined" }) });
    const budgetAfterLocalOnly = await hub.harness.snapshot(BackstageBudgetDoc, BG) as { localOnly?: boolean; subscriptionGrant?: { consent?: string }; directApiGrant?: { consent?: string } } | undefined;
    expect(budgetAfterLocalOnly?.localOnly).toBe(true);
    expect(budgetAfterLocalOnly?.subscriptionGrant?.consent).toBe("declined");
    expect(budgetAfterLocalOnly?.directApiGrant?.consent).toBe("declined");

    paidBackstageCalls = 0;
    let localOnceRule!: P.AssistantWatchRule;
    await hub.harness.commit(async (tx) => {
      localOnceRule = createWatchRuleInDoc(await tx.doc(AssistantDoc), {
        label: "R9纯本地告警", mode: "once", apps: ["lark"], keywords: ["R9_LOCAL_ONLY_WAKE"], targetTopicId: "root",
      }, now + 5);
    }, BG);
    const localWakeBatch = await hub.assistantLedger.ingestBatch("local", {
      batchId: "b-r9-local-wake", streamId: "s-r9", sourceEpoch: "ep-1", driverId: "lark-cli",
      events: [{ nativeEventId: "ne-r9-local-wake", eventVersion: "1", appId: "lark:ops", appLabel: "飞书", title: "R9_LOCAL_ONLY_WAKE", body: "R9_LOCAL_ONLY_WAKE 绿灯", occurredAt: now + 5 }],
    }, (s) => s, now + 5);
    const localWakeEv = localWakeBatch.inserted[0]!;
    const outLocalWake = await hub._rt.superagent.executeCoordinatorWake({
      situationId: situationIdFromKey("sit:R9_LOCAL_ONLY_WAKE"), situationKey: "sit:R9_LOCAL_ONLY_WAKE",
      title: "R9_LOCAL_ONLY_WAKE", summary: "R9_LOCAL_ONLY_WAKE 绿灯",
      matchedRules: [localOnceRule], isCritical: false, requested: true, priorUpdatedAt: 0, receiptKeys: ["rk-r9-local"],
      digest: { id: 91, createdAt: now + 5, appId: "lark:ops", appLabel: "飞书", category: "work", disposition: "notify_brain", urgency: "normal", digest: "R9_LOCAL_ONLY_WAKE", eventIds: [localWakeEv.id], situationKey: "sit:R9_LOCAL_ONLY_WAKE" },
      events: [localWakeEv],
    });
    expect(outLocalWake.status).toBe("woken");
    expect(localZeroToolCalls).toBeGreaterThanOrEqual(1);
    expect(paidBackstageCalls).toBe(0);
    localJsonSpy.mockRestore();

    // Step 2c: Same-name custom direct provider changing `baseUrl` invalidates `directApiGrant` immediately (`backstage_direct_binding_drifted`), NEVER masked by running local ambient model!
    let prevRootAsst: P.TopicAssistant | undefined;
    let prevKuloAgentAsst: P.TopicAssistant | undefined;
    await hub.harness.commit(async (tx) => {
      const [settings, st] = await Promise.all([tx.doc(KuloSettingsDoc), tx.doc(KuloStateDoc)]);
      settings.model.customProviders = [
        { id: "corp-gw", name: "CorpGW", baseUrl: "https://gw-good.example.com/v1", api: "openai-completions", models: [{ id: "corp-gpt", name: "corp-gpt" }] } as never,
      ];
      prevRootAsst = st.topics?.root?.assistant;
      prevKuloAgentAsst = st.workspaceAgents?.kulo?.assistant;
      const corpAsst: P.TopicAssistant = { defaultProvider: "corp-gw", defaultModel: "corp-gpt", thinkingLevel: "off" };
      if (st.topics?.root) st.topics.root.assistant = corpAsst;
      if (st.workspaceAgents?.kulo) st.workspaceAgents.kulo.assistant = corpAsst;
      settings.roles.kulo = corpAsst;
    }, BG);
    const grantCorpEid = await appendUserInConv(rootCid, "同意开启后台审议并授权使用当前直连模型计费推理", "req-r9-grant-corp", now + 6);
    await hub._rt.superagent.handleTool({
      action: "configure_backstage", conversationId: rootCid, userEntryId: grantCorpEid,
      subconsciousMode: "active", subscriptionConsent: "granted", now: now + 6,
    });
    await hub.harness.commit(async (tx) => {
      const settings = await tx.doc(KuloSettingsDoc);
      settings.model.customProviders = [
        { id: "corp-gw", name: "CorpGW", baseUrl: "https://gw-drifted.example.com/v1", api: "openai-completions", models: [{ id: "corp-gpt", name: "corp-gpt" }] } as never,
      ];
    }, BG);
    const [stDrift, setDrift, asstDrift, budDrift] = await Promise.all([
      hub.harness.snapshot(KuloStateDoc, BG), hub.harness.snapshot(KuloSettingsDoc, BG),
      hub.harness.snapshot(AssistantDoc, BG), hub.harness.snapshot(BackstageBudgetDoc, BG),
    ]);
    const driftInspect = inspectDirectBackstageGrant(agentSelection(stDrift!, setDrift!, "kulo")!, setDrift, asstDrift, budDrift as never, "openai");
    expect(driftInspect).toMatchObject({ authorized: false, reason: "backstage_direct_binding_drifted" });
    expect(await checkBackstageReadyAndAuthorized({ harness: hub.harness, ambientModel: hub.ambientModel, defaultProviderId: "openai" })).toMatchObject({
      ready: false, reason: "backstage_direct_binding_drifted",
    });
    ambientStatusSpy.mockRestore();

    // Restore `openai / test-model` and re-grant paid backstage consent for `P2-03` tests:
    await hub.harness.commit(async (tx) => {
      const [settings, st] = await Promise.all([tx.doc(KuloSettingsDoc), tx.doc(KuloStateDoc)]);
      delete settings.roles.kulo;
      delete settings.model.customProviders;
      if (st.topics?.root) {
        if (prevRootAsst) st.topics.root.assistant = prevRootAsst;
        else delete st.topics.root.assistant;
      }
      if (st.workspaceAgents?.kulo) {
        if (prevKuloAgentAsst) st.workspaceAgents.kulo.assistant = prevKuloAgentAsst;
        else delete (st.workspaceAgents.kulo as { assistant?: P.TopicAssistant }).assistant;
      }
    }, BG);
    await hub.ambientModel.configure({ mode: "kulo-provider", providerId: "openai", modelId: "test-model" });
    const restoreGrantEid = await appendUserInConv(rootCid, "同意开启后台审议并授权使用测试模型计费推理", "req-r9-restore-grant", now + 7);
    await hub._rt.superagent.handleTool({
      action: "configure_backstage", conversationId: rootCid, userEntryId: restoreGrantEid,
      subconsciousMode: "active", subscriptionConsent: "granted", now: now + 7,
    });

    // --- (3) P2-03: 60,001ms lease expiry recovers persisted backstage draft (`deliver`) AND `attach_next`, rotating `leaseToken` to fence out the stalled original caller! ---
    let leaseRule!: P.AssistantWatchRule;
    await hub.harness.commit(async (tx) => {
      leaseRule = createWatchRuleInDoc(await tx.doc(AssistantDoc), {
        label: "R9租约超时恢复告警", mode: "once", apps: ["lark"], keywords: ["R9_LEASE_RECOVER"], targetTopicId: "root",
      }, now + 10);
    }, BG);
    const leaseEvBatch = await hub.assistantLedger.ingestBatch("local", {
      batchId: "b-r9-lease", streamId: "s-r9", sourceEpoch: "ep-1", driverId: "lark-cli",
      events: [{ nativeEventId: "ne-r9-lease", eventVersion: "1", appId: "lark:ops", appLabel: "飞书", title: "R9_LEASE_RECOVER", body: "原始简短摘要", occurredAt: now + 10 }],
    }, (s) => s, now + 10);
    const leaseEv = leaseEvBatch.inserted[0]!;

    let nowCursor = Date.now();
    const dateNowSpy = vi.spyOn(Date, "now").mockImplementation(() => nowCursor);
    wakeReplies.set("R9_LEASE_RECOVER", () => {
      onLarkLiveHook = async () => {
        const bSnap = await hub.harness.snapshot(BackstageBudgetDoc, BG);
        if (!Object.values(bSnap?.reviewTasks ?? {}).some((t) => t.draftText?.includes("R9 租约超时恢复正式草稿"))) return;
        onLarkLiveHook = undefined;
        // Advance clock by 60,001 ms while original caller is stalled in post-inference live source check, then run recovery reconciliation!
        nowCursor += 60_001;
        await hub.assistantProactiveWake.reconcilePendingDeliveries(BG);
      };
      return {
        outcome: "publish_requested", disposition: "deliver",
        draftText: "R9 租约超时恢复正式草稿：金丝雀切流指标已全绿。",
        whyEvidence: "飞书事件已核实", whyDelivery: "命中单次关注规则立即送达",
      };
    });

    const pubsBeforeLease = (await hub.rootConversation.entries({ order: "ascending" }, 200, undefined, BG)).items.filter(ContentPublicationEntry.is).length;
    const notifsBeforeLease = emittedNotifs.length;
    const stalledCallerOut = await hub._rt.superagent.executeCoordinatorWake({
      situationId: situationIdFromKey("sit:R9_LEASE_RECOVER"), situationKey: "sit:R9_LEASE_RECOVER",
      title: "R9_LEASE_RECOVER", summary: "原始简短摘要",
      matchedRules: [leaseRule], isCritical: false, requested: true, priorUpdatedAt: 0, receiptKeys: ["rk-r9-lease"],
      digest: { id: 92, createdAt: now + 10, appId: "lark:ops", appLabel: "飞书", category: "work", disposition: "notify_brain", urgency: "normal", digest: "R9_LEASE_RECOVER", eventIds: [leaseEv.id], situationKey: "sit:R9_LEASE_RECOVER" },
      events: [leaseEv],
    });
    // Stalled original caller was fenced out by `leaseToken` CAS (`status: "skipped"`), while recovery handler published EXACTLY 1 `ContentPublicationEntry` & 1 draft notification!
    expect(stalledCallerOut.status).toBe("skipped");
    const pubsAfterLease = (await hub.rootConversation.entries({ order: "ascending" }, 200, undefined, BG)).items.filter(ContentPublicationEntry.is);
    expect(pubsAfterLease).toHaveLength(pubsBeforeLease + 1);
    expect(pubsAfterLease.at(-1)?.data.fallbackText).toBe("R9 租约超时恢复正式草稿：金丝雀切流指标已全绿。");
    const recLease = Object.values((await hub.harness.snapshot(ProactiveDeliveryDoc, BG))?.records ?? {}).find((r) => r.situationKey === "sit:R9_LEASE_RECOVER");
    expect(recLease?.deliveryStatus).toBe("published");
    expect(recLease?.outcomeReason).not.toBe("recovered_empty_output");
    const leaseAlerts = emittedNotifs.slice(notifsBeforeLease).filter((n) => n.kind === "assistant_alert");
    expect(leaseAlerts).toHaveLength(1);
    expect(JSON.stringify(leaseAlerts[0])).toContain("R9 租约超时恢复正式草稿");

    // Simulated restart / 60,001ms expiry recovery of `prepared + attach_next` (preserving supplementary Spark `eventIds` + `sourceEpochs`, 0 raw-summary notifications!):
    const sparkRestartBatch = await hub.assistantLedger.ingestBatch("local", {
      batchId: "b-r9-sp-restart", streamId: "s-sp", sourceEpoch: "ep-sp", driverId: "spark-mail",
      events: [{ nativeEventId: "ne-r9-sp-restart", eventVersion: "1", appId: "spark", appLabel: "Spark", title: "税务归档回执", body: "Spark 邮件：Q4 税务归档回执已入库", occurredAt: nowCursor }],
    }, (s) => s, nowCursor);
    const sparkRestartEvId = sparkRestartBatch.inserted[0]!.id;
    await hub.assistantLedger.recordDigest({
      createdAt: nowCursor, appId: "spark", appLabel: "Spark", category: "work", disposition: "archive", urgency: "low",
      situationKey: "sit:r9-sp-tax", digest: "Q4 税务归档回执已入库", eventIds: [sparkRestartEvId],
    }, (s) => s);
    const larkRestartBatch = await hub.assistantLedger.ingestBatch("local", {
      batchId: "b-r9-lk-restart", streamId: "s-lk", sourceEpoch: "ep-lk", driverId: "lark-cli",
      events: [{ nativeEventId: "ne-r9-lk-restart", eventVersion: "1", appId: "lark:ops", appLabel: "飞书", title: "R9_ATTACH_RESTART", body: "核对 Q4 税务归档", occurredAt: nowCursor }],
    }, (s) => s, nowCursor);
    const larkRestartEv = larkRestartBatch.inserted[0]!;

    let passIdxAttach = 0;
    wakeReplies.set("R9_ATTACH_RESTART", () => {
      passIdxAttach++;
      if (passIdxAttach === 1) {
        return { outcome: "needs_evidence", disposition: "record", whyEvidence: "查 Spark", whyDelivery: "待查", evidenceQuery: { query: "税务归档回执", sourceApps: ["spark"] } };
      }
      onLarkLiveHook = async () => {
        const bSnap = await hub.harness.snapshot(BackstageBudgetDoc, BG);
        if (!Object.values(bSnap?.reviewTasks ?? {}).some((t) => t.draftText?.includes("R9 重启恢复顺带同步"))) return;
        onLarkLiveHook = undefined;
        nowCursor += 60_001;
        await hub.assistantProactiveWake.reconcilePendingDeliveries(BG);
      };
      return {
        outcome: "prepared", disposition: "attach_next",
        draftText: "R9 重启恢复顺带同步：Q4 税务归档回执已入库。",
        whyEvidence: "Spark 邮件证实", whyDelivery: "下次顺带告知",
      };
    });
    const notifsBeforeAttachRestart = emittedNotifs.length;
    await hub._rt.superagent.executeCoordinatorWake({
      situationId: situationIdFromKey("sit:R9_ATTACH_RESTART"), situationKey: "sit:R9_ATTACH_RESTART",
      title: "R9_ATTACH_RESTART", summary: "核对 Q4 税务归档",
      matchedRules: [], isCritical: false, requested: true, priorUpdatedAt: 0, receiptKeys: ["rk-r9-attach-restart"],
      digest: { id: 93, createdAt: nowCursor, appId: "lark:ops", appLabel: "飞书", category: "work", disposition: "notify_brain", urgency: "normal", digest: "R9_ATTACH_RESTART", eventIds: [larkRestartEv.id], situationKey: "sit:R9_ATTACH_RESTART" },
      events: [larkRestartEv],
    });
    expect(emittedNotifs.slice(notifsBeforeAttachRestart).filter((n) => n.kind === "assistant_alert")).toHaveLength(0);
    const recoveredAttach = ((await hub.harness.snapshot(ProactiveDeliveryDoc, BG))?.attachNext?.[String(rootCid)] ?? [])
      .find((a) => a.summary.includes("R9 重启恢复顺带同步")) as { sourceEventIds?: string[]; sourceEpochs?: Record<string, string> } | undefined;
    expect(recoveredAttach).toBeDefined();
    expect(recoveredAttach?.sourceEventIds).toEqual(expect.arrayContaining([larkRestartEv.id, sparkRestartEvId]));
    expect(recoveredAttach?.sourceEpochs?.["supp_auth:spark"]).toBeTruthy();
    dateNowSpy.mockRestore();

    //Verify `isSourceLive` queried `hub.larkConnector.status({ force: true })`!
    larkStatusCalls.length = 0;
    await hub.harness.commit((tx) => createGoalInTx(tx, {
      id: "goal-r9-force-probe", topicId: "root", conversationId: rootCid,
      userWords: "实时探测飞书", assistantDistillation: "实时探测飞书", stopCondition: "完成", deliveryTarget: "root", now: Date.now(),
    }), BG);
    await hub._rt.superagent.handleTool({
      action: "create_wave_plan", conversationId: rootCid, now: Date.now(), goalId: "goal-r9-force-probe",
      authorizedSources: ["lark:ops"], waves: [{ id: "w1", waveSteps: [{ id: "s1", title: "飞书", primarySource: "lark:ops" }] }],
    });
    expect(larkStatusCalls.some((c) => c?.force === true)).toBe(true);

    // --- (4) P3-04: All 3 `kulo_task_board` execution cases (target-kind isolation + cross-kind single-consumption, non-root topic scope isolation, and question rejection on `cancel_frozen_wake`)! ---
    const subConv = await hub.harness.createConversation({ ownership: { kind: "ownerless" } }, BG);
    const subTopicId = "topic-r9-sub";
    const subTopicCid = Number(subConv.id);
    await hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      st.topics![subTopicId] = { id: subTopicId, conversationId: subTopicCid, title: "子话题测试", createdAt: Date.now(), updatedAt: Date.now() };
      st.conversationToTopic[String(subTopicCid)] = subTopicId;
    }, BG);

    await hub.harness.commit((tx) => createGoalInTx(tx, {
      id: "goal-r9-freeze-1", topicId: "root", conversationId: rootCid,
      userWords: "R9备份恢复目标一", assistantDistillation: "R9备份恢复目标一", stopCondition: "完成", deliveryTarget: "root", now: Date.now(),
    }), BG);
    await executeWorkHandoff(hub.harness, {
      disposition: "wake_owner", key: "pw-r9-root-frozen", ownerId: "kulo", topicId: "root",
      targetKey: "topic:root", targetKind: "topic", summary: "主话题普通冻结提醒", deferCallbacks: true, now: Date.now(),
    }, BG);
    await executeWorkHandoff(hub.harness, {
      disposition: "wake_owner", key: "pw-r9-root-only", ownerId: "kulo", topicId: "root",
      targetKey: "topic:root", targetKind: "topic", summary: "仅属主话题的冻结提醒", deferCallbacks: true, now: Date.now(),
    }, BG);
    await hub.harness.commit((tx) => freezeOnBackupRestoreInTx(tx, { highwaterMaxEpoch: 25_000, now: Date.now() }), BG);

    // Case 4a: User says `"请恢复全部冻结目标"` -> `kulo_task_board` (`reconfirm_restored_wake`) MUST reject (`confirm_target_kind_mismatch`) and leave `pw-r9-root-frozen:1` frozen!
    lastBoardErrors.length = 0;
    nextBoardArgs = { action: "reconfirm_restored_wake", wake_key: "pw-r9-root-frozen:1" };
    await sendAndWait(hub, "请恢复全部冻结目标");
    expect(lastBoardErrors).toHaveLength(1);
    expect((await hub.harness.snapshot(GoalConvergenceDoc, BG))?.frozenPendingWakes?.["pw-r9-root-frozen:1"]).toBeDefined();

    // And cross-kind reuse of a single user entry between `reconfirm_restored_wake` and `reconfirm_restored_goal` is rejected with `403`!
    const crossConsumeEid = await appendUserInConv(rootCid, "确认恢复唤醒 pw-r9-root-frozen:1", "req-r9-cross-consume", Date.now());
    await hub._rt.superagent.handleTool({
      action: "reconfirm_restored_wake", conversationId: rootCid, userEntryId: crossConsumeEid, wakeKey: "pw-r9-root-frozen:1", now: Date.now(),
    });
    await expect(hub._rt.superagent.handleTool({
      action: "reconfirm_restored_goal", conversationId: rootCid, userEntryId: crossConsumeEid, goalId: "goal-r9-freeze-1", now: Date.now(),
    })).rejects.toMatchObject({ status: 403 });

    // Case 4b: Non-root session (`subTopicId`, `subTopicCid`) saying `"请恢复本话题的冻结提醒"` CANNOT unfreeze `root`'s `pw-r9-root-only:1`!
    const subTopicWakeEid = await appendUserInConv(subTopicCid, "请恢复本话题的冻结提醒", "req-r9-subtopic-wake", Date.now());
    await expect(hub._rt.superagent.handleTool({
      action: "reconfirm_restored_wake", conversationId: subTopicCid, topicId: subTopicId,
      userEntryId: subTopicWakeEid, wakeKey: "pw-r9-root-only:1", now: Date.now(),
    })).rejects.toMatchObject({ status: 403, code: "wake_scope_mismatch" });
    expect((await hub.harness.snapshot(GoalConvergenceDoc, BG))?.frozenPendingWakes?.["pw-r9-root-only:1"]).toBeDefined();

    // Case 4c: User asks `"今天星期几？"` -> `kulo_task_board` (`cancel_frozen_wake`) rejects with `403` and deletes `0` frozen wakes!
    lastBoardErrors.length = 0;
    nextBoardArgs = { action: "cancel_frozen_wake", wake_key: "pw-r9-root-only:1" };
    await sendAndWait(hub, "今天星期几？");
    expect(lastBoardErrors).toHaveLength(1);
    expect((await hub.harness.snapshot(GoalConvergenceDoc, BG))?.frozenPendingWakes?.["pw-r9-root-only:1"]).toBeDefined();

    // Cleanly unfreeze remaining frozen goal/wake before P3-06 tool test
    const cleanupFreezeEid = await appendUserInConv(rootCid, "请恢复全部冻结目标", "req-r9-unfreeze-goals", Date.now());
    for (const gid of Object.keys((await hub.harness.snapshot(WorkContinuityDoc, BG))?.goals ?? {})) {
      const g = (await hub.harness.snapshot(WorkContinuityDoc, BG))?.goals[gid] as { backupFrozen?: boolean; status?: string } | undefined;
      if (g?.backupFrozen && g.status === "paused") {
        await hub._rt.superagent.handleTool({ action: "reconfirm_restored_goal", conversationId: rootCid, userEntryId: cleanupFreezeEid, goalId: gid, now: Date.now() });
      }
    }

    // --- (5) P3-06: Production `kulo_task_board` (`confirm_relationship_evolution`) rejects `"我并未批准这条协作关系提案。"` (`403`) AND idempotently completes cross-turn `applying` Proposal A even when Proposal B is `pending_confirmation`! ---
    const relInit = await hub.identityFiles.read("relationship.md");
    const relBase = "# 协作关系约定\n- 沟通结论先行\n- 代码提交前跑通类型检查\n- 外部操作先确认\n- 关键改动附带单测\n";
    const relSaved = await hub.identityFiles.saveRelationship({ expected: relInit.version, content: relBase, summary: "init-r9-wiring" });
    const propSeedEid = await appendUserInConv(rootCid, "把架构图先行习惯生成协作关系提案", "req-r9-prop-seed", Date.now());
    const propA = await hub.harness.commit((tx) => proposeRelationshipEvolutionInTx(tx, {
      conversationId: rootCid, proposedByEntryId: propSeedEid, currentContent: relBase,
      expectedSha256: relSaved.version.sha256, directoryRevision: relSaved.version.directoryRevision,
      summary: "架构评审先给模块边界图", facts: [{ text: "架构评审统一先给模块边界图再展开实现细节", epistemic: "confirmed", sourceKind: "user_entry" }], now: Date.now(),
    }), BG);

    // Negation `"我并未批准这条协作关系提案。"` via real `kulo_task_board` tool MUST reject with `403`!
    lastBoardErrors.length = 0;
    nextBoardArgs = {
      action: "confirm_relationship_evolution", proposal_id: propA.id,
      confirm_token: propA.confirmToken, expected_payload_hash: propA.payloadHash,
    };
    await sendAndWait(hub, "我并未批准这条协作关系提案。");
    expect(lastBoardErrors).toHaveLength(1);
    expect(lastBoardErrors[0]).not.toContain("unknown field");
    expect((await hub.harness.snapshot(GoalConvergenceDoc, BG))?.relationshipProposals[propA.id]?.status).toBe("pending_confirmation");

    // Turn 1: User approves Proposal A (`E1`), disk `relationship.md` is written, post-disk commit fails leaving `propA.status === "applying"`!
    const approveAEid = await appendUserInConv(rootCid, "确认同意应用这条协作关系提案", "req-r9-approve-a", Date.now());
    const origSaveRel = hub.identityFiles.saveRelationship.bind(hub.identityFiles);
    const origHarnessCommit = hub.harness.commit.bind(hub.harness);
    let failPostSaveCommit = false;
    const saveRelSpy = vi.spyOn(hub.identityFiles, "saveRelationship").mockImplementation((async (...a: Parameters<typeof origSaveRel>) => {
      const s = await origSaveRel(...a);
      failPostSaveCommit = true;
      return s;
    }) as typeof origSaveRel);
    const commitFailSpy = vi.spyOn(hub.harness, "commit").mockImplementation(((fn: Parameters<typeof origHarnessCommit>[0], ctxArg?: Parameters<typeof origHarnessCommit>[1]) => {
      if (failPostSaveCommit) {
        failPostSaveCommit = false;
        return Promise.reject(new Error("SQLITE_BUSY: post-save commit interrupted"));
      }
      return origHarnessCommit(fn, ctxArg);
    }) as typeof hub.harness.commit);
    await expect(hub._rt.superagent.handleTool({
      action: "confirm_relationship_evolution", conversationId: rootCid, userEntryId: approveAEid,
      proposalId: propA.id, confirmToken: propA.confirmToken, expectedPayloadHash: propA.payloadHash, now: Date.now(),
    })).rejects.toThrow("SQLITE_BUSY");
    saveRelSpy.mockRestore();
    commitFailSpy.mockRestore();
    expect((await hub.harness.snapshot(GoalConvergenceDoc, BG))?.relationshipProposals[propA.id]?.status).toBe("applying");

    // Turn 2: Create 2nd pending Proposal B, then user sends a new turn `"请继续完成刚才未完成的写入"` and real `kulo_task_board` (`confirm_relationship_evolution`) retries Proposal A -> settles Proposal A to `"applied"` (`200`) while Proposal B stays `"pending_confirmation"`!
    const diskAfterA = await hub.identityFiles.read("relationship.md");
    const propB = await hub.harness.commit((tx) => proposeRelationshipEvolutionInTx(tx, {
      conversationId: rootCid, proposedByEntryId: approveAEid, currentContent: diskAfterA.content,
      expectedSha256: diskAfterA.version.sha256, directoryRevision: diskAfterA.version.directoryRevision,
      summary: "周五下午收口阻塞项", facts: [{ text: "每周五下午优先收口跨团队阻塞项", epistemic: "confirmed", sourceKind: "user_entry" }], now: Date.now(),
    }), BG);
    expect(propB.status).toBe("pending_confirmation");

    lastBoardErrors.length = 0;
    nextBoardArgs = {
      action: "confirm_relationship_evolution", proposal_id: propA.id,
      confirm_token: propA.confirmToken, proposed_patch_hash: propA.payloadHash,
    };
    await sendAndWait(hub, "请继续完成刚才未完成的写入");
    expect(lastBoardErrors).toEqual([]);
    const propsAfterTurn2 = (await hub.harness.snapshot(GoalConvergenceDoc, BG))?.relationshipProposals;
    expect(propsAfterTurn2?.[propA.id]?.status).toBe("applied");
    expect(propsAfterTurn2?.[propB.id]?.status).toBe("pending_confirmation");

    unsubUi();
  });

  it("10. R10 Gate 3-4 Astra Counterexamples (P2-01, P2-03 3.1/3.2, P3-04 & P3-06 via kulo_task_board): 0 Main-Brain auto-turns when active+localOnly running=false or direct binding drifted, 22:59:30 -> 23:00:30.001 -> 08:00 quiet deferral preserving deliver & attach_next drafts, project topic checking personal projectId=null relationship forgottenPreferences ('通知偏好蓝色海豚'), and kulo_task_board negation/undecided/wake-generation guards", async () => {
    let paidBackstageCalls = 0;
    let mainBrainForegroundCalls = 0;
    let nextBoardArgs: Record<string, unknown> | null = null;
    let seenBoardCount = 0;
    const lastBoardErrors: string[] = [];
    const wakeReplies = new Map<string, () => Promise<Record<string, unknown>> | Record<string, unknown>>();

    const fx = await createHubFixture({
      prefix: "kulo-r10-wiring-", provider: "openai", modelId: "test-model", config: { model: { apiKey: "" } },
      respond: async (req) => {
        const full = JSON.stringify(req);
        if (full.includes("无会话零工具幕后审议引擎") || full.includes("isolated zero-tool backstage review engine")) {
          paidBackstageCalls++;
          for (const [marker, fn] of wakeReplies.entries()) {
            if (full.includes(marker)) return textTurn(JSON.stringify(await fn()));
          }
          return textTurn(JSON.stringify({ outcome: "silent_decided", disposition: "record", whyEvidence: "ok", whyDelivery: "noop" }));
        }
        mainBrainForegroundCalls++;
        if (nextBoardArgs) {
          const toolsSet = collectContextTools(req);
          if (!toolsSet.has("kulo_task_board")) return toolTurn("tool_search", { query: "kulo_task_board", limit: 4 });
          const results = allToolResults(req, "kulo_task_board").slice(seenBoardCount);
          if (results.length === 0) return toolTurn("kulo_task_board", nextBoardArgs);
          seenBoardCount += results.length;
          for (const r of results) if (r.isError) lastBoardErrors.push(toolResultText(r));
          nextBoardArgs = null;
          return textTurn("已执行任务看板操作");
        }
        return textTurn("OK");
      },
    });

    const { hub } = fx;
    vi.spyOn(hub._rt.models, "checkAuth").mockResolvedValue({ type: "oauth" });
    let onLarkLiveHook: (() => Promise<void>) | undefined;
    vi.spyOn(hub.larkConnector, "status").mockImplementation(async () => {
      if (onLarkLiveHook) await onLarkLiveHook();
      return { enabled: true, cliAvailable: true, profiles: [{ name: "ops", ready: true, default: true }], selectedProfiles: ["ops"] };
    });

    const rootCid = Number(hub.rootConversation.id);
    const emittedNotifs: Array<Record<string, unknown>> = [];
    const unsubUi = hub.subscribe({ onNotification: (n) => emittedNotifs.push(n as unknown as Record<string, unknown>) });

    const appendUserInConv = async (cid: number, text: string, reqId: string, ts: number) =>
      hub.harness.commit(async (tx) => {
        const e = await tx.appendEntry(KuloUserEntry, cid as ConversationId, {
          data: { kuloContentVersion: 1, text, attachments: [], requestId: reqId, createdAt: ts },
          model: [{ role: "user", content: text, timestamp: ts }],
        });
        return Number(e.id as EntryId);
      }, BG);

    await hub.harness.commit(async (tx) => {
      const asst = await tx.doc(AssistantDoc);
      ensureAssistantState(asst);
      asst.lark = { enabled: true, selectedProfiles: ["ops"] };
      asst.spark = { enabled: true };
      asst.backgroundModel = { mode: "local-managed", engine: "ollama", modelId: "qwen2.5:3b", consent: "granted", revision: 2 };
    }, BG);

    // --- (1) P2-01: Backstage is `active + localOnly = true` while local model has `running = false` (AND `active` + `backstage_direct_binding_drifted`) -> NEVER calls `assistantProactiveWake.executeWake`, 0 Main-Brain auto-turns, 0 LLM calls! ---
    let localRunning = true;
    let localCalls = 0;
    const ambientStatusSpy = vi.spyOn(hub.ambientModel, "status").mockImplementation(async () => ({
      mode: "local-managed", engine: "ollama", modelId: "qwen2.5:3b", running: localRunning, managed: true,
    }) as never);
    const localJsonSpy = vi.spyOn(hub.ambientModel, "completeZeroToolJson").mockImplementation((async () => {
      localCalls++;
      return JSON.stringify({ outcome: "silent_decided", disposition: "record", whyEvidence: "ok", whyDelivery: "noop" });
    }) as never);

    const t0 = Date.parse("2026-12-25T14:00:00.000Z");
    const localOnlyEid = await appendUserInConv(rootCid, "请开启后台审议，只使用本地模型，不计费", "req-r10-local-only", t0);
    await hub._rt.superagent.handleTool({
      action: "configure_backstage", conversationId: rootCid, userEntryId: localOnlyEid,
      subconsciousMode: "active", subscriptionConsent: "declined", now: t0,
    });
    expect((await hub.harness.snapshot(BackstageBudgetDoc, BG))?.localOnly).toBe(true);

    // Drop local model offline (`running = false`):
    localRunning = false;
    let watchOpsRule!: P.AssistantWatchRule;
    await hub.harness.commit(async (tx) => {
      watchOpsRule = createWatchRuleInDoc(await tx.doc(AssistantDoc), {
        label: "R10纯本地离线兜底告警", mode: "continuous", apps: ["lark"], keywords: ["R10_LOCAL_OFFLINE"], targetTopicId: "root",
      }, t0 + 1);
    }, BG);

    const fallbackFgSpy = vi.spyOn(hub.assistantProactiveWake, "executeWake");
    const coordEntriesBefore = (await hub.rootConversation.entries({ order: "ascending" }, 200, undefined, BG)).items.filter(CoordinatorEventEntry.is).length;
    paidBackstageCalls = 0;
    mainBrainForegroundCalls = 0;
    localCalls = 0;

    const offlineBatch = await hub.assistantLedger.ingestBatch("local", {
      batchId: "b-r10-local-off", streamId: "s-r10", sourceEpoch: "ep-1", driverId: "lark-cli",
      events: [
        { nativeEventId: "ne-r10-off-req", eventVersion: "1", appId: "lark:ops", appLabel: "飞书", title: "R10_LOCAL_OFFLINE", body: "R10_LOCAL_OFFLINE 告警", occurredAt: t0 + 2 },
        { nativeEventId: "ne-r10-off-unreq", eventVersion: "1", appId: "lark:ops", appLabel: "飞书", title: "普通闲聊", body: "非关注普通事件", occurredAt: t0 + 3 },
      ],
    }, (s) => s, t0 + 3);
    const [offReqEv, offUnreqEv] = offlineBatch.inserted as [typeof offlineBatch.inserted[0], typeof offlineBatch.inserted[0]];

    const notifsBeforeP201 = emittedNotifs.length;
    const outLocalOffReq = await hub._rt.superagent.executeCoordinatorWake({
      situationId: situationIdFromKey("sit:R10_LOCAL_OFFLINE"), situationKey: "sit:R10_LOCAL_OFFLINE",
      title: "R10_LOCAL_OFFLINE", summary: "R10_LOCAL_OFFLINE 告警",
      matchedRules: [watchOpsRule], isCritical: false, requested: true, priorUpdatedAt: 0, receiptKeys: ["rk-r10-off-req"],
      digest: { id: 101, createdAt: t0 + 2, appId: "lark:ops", appLabel: "飞书", category: "work", disposition: "notify_brain", urgency: "normal", digest: "R10_LOCAL_OFFLINE 告警", eventIds: [offReqEv.id], situationKey: "sit:R10_LOCAL_OFFLINE" },
      events: [offReqEv],
    });
    expect(outLocalOffReq.status).toBe("fallback_notified");

    const notifsMidP201 = emittedNotifs.length;
    expect(emittedNotifs.slice(notifsBeforeP201, notifsMidP201).filter((n) => n.kind === "assistant_alert")).toHaveLength(1);

    const outLocalOffUnreq = await hub._rt.superagent.executeCoordinatorWake({
      situationId: situationIdFromKey("sit:R10_LOCAL_OFF_UNREQ"), situationKey: "sit:R10_LOCAL_OFF_UNREQ",
      title: "普通闲聊", summary: "非关注普通事件",
      matchedRules: [], isCritical: false, requested: false, priorUpdatedAt: 0, receiptKeys: ["rk-r10-off-unreq"],
      digest: { id: 102, createdAt: t0 + 3, appId: "lark:ops", appLabel: "飞书", category: "work", disposition: "notify_brain", urgency: "normal", digest: "非关注普通事件", eventIds: [offUnreqEv.id], situationKey: "sit:R10_LOCAL_OFF_UNREQ" },
      events: [offUnreqEv],
    });
    expect(outLocalOffUnreq.status).toBe("skipped");
    expect(emittedNotifs.slice(notifsMidP201).filter((n) => n.kind === "assistant_alert")).toHaveLength(0);
    expect(fallbackFgSpy).toHaveBeenCalledTimes(0);
    expect(paidBackstageCalls).toBe(0);
    expect(mainBrainForegroundCalls).toBe(0);
    expect(localCalls).toBe(0);
    expect((await hub.rootConversation.entries({ order: "ascending" }, 200, undefined, BG)).items.filter(CoordinatorEventEntry.is)).toHaveLength(coordEntriesBefore);
    expect((await hub.harness.snapshot(AssistantDoc, BG))?.items.some((i) => i.situationId === situationIdFromKey("sit:R10_LOCAL_OFFLINE"))).toBe(true);

    // Also test `active` + `backstage_direct_binding_drifted` (`localOnly = false`): MUST ALSO make 0 Main-Brain auto-turns and 0 `fallbackProactiveWake.executeWake` calls!
    await hub.harness.commit(async (tx) => {
      const [settings, st, asst] = await Promise.all([tx.doc(KuloSettingsDoc), tx.doc(KuloStateDoc), tx.doc(AssistantDoc)]);
      asst.backgroundModel = { mode: "off", revision: 3 } as never;
      settings.model.customProviders = [
        { id: "corp-r10", name: "CorpR10", baseUrl: "https://good.r10.example/v1", api: "openai-completions", models: [{ id: "m-r10", name: "m-r10" }] } as never,
      ];
      const corpAsst: P.TopicAssistant = { defaultProvider: "corp-r10", defaultModel: "m-r10", thinkingLevel: "off" };
      if (st.topics?.root) st.topics.root.assistant = corpAsst;
      if (st.workspaceAgents?.kulo) st.workspaceAgents.kulo.assistant = corpAsst;
      settings.roles.kulo = corpAsst;
    }, BG);
    const grantDirectEid = await appendUserInConv(rootCid, "同意开启后台审议并授权当前直连计费模型推理", "req-r10-grant-corp", t0 + 4);
    await hub._rt.superagent.handleTool({
      action: "configure_backstage", conversationId: rootCid, userEntryId: grantDirectEid,
      subconsciousMode: "active", subscriptionConsent: "granted", now: t0 + 4,
    });
    await hub.harness.commit(async (tx) => {
      (await tx.doc(KuloSettingsDoc)).model.customProviders = [
        { id: "corp-r10", name: "CorpR10", baseUrl: "https://drifted.r10.example/v1", api: "openai-completions", models: [{ id: "m-r10", name: "m-r10" }] } as never,
      ];
    }, BG);
    const driftBatch = await hub.assistantLedger.ingestBatch("local", {
      batchId: "b-r10-drift", streamId: "s-r10", sourceEpoch: "ep-1", driverId: "lark-cli",
      events: [{ nativeEventId: "ne-r10-drift", eventVersion: "1", appId: "lark:ops", appLabel: "飞书", title: "R10_LOCAL_OFFLINE", body: "R10_LOCAL_OFFLINE 漂移告警", occurredAt: t0 + 5 }],
    }, (s) => s, t0 + 5);
    const driftEv = driftBatch.inserted[0]!;
    const outDriftedActive = await hub._rt.superagent.executeCoordinatorWake({
      situationId: situationIdFromKey("sit:R10_DRIFTED_ACTIVE"), situationKey: "sit:R10_DRIFTED_ACTIVE",
      title: "R10_LOCAL_OFFLINE", summary: "R10_LOCAL_OFFLINE 漂移告警",
      matchedRules: [watchOpsRule], isCritical: false, requested: true, priorUpdatedAt: 0, receiptKeys: ["rk-r10-drift"],
      digest: { id: 103, createdAt: t0 + 5, appId: "lark:ops", appLabel: "飞书", category: "work", disposition: "notify_brain", urgency: "normal", digest: "R10_LOCAL_OFFLINE 漂移告警", eventIds: [driftEv.id], situationKey: "sit:R10_DRIFTED_ACTIVE" },
      events: [driftEv],
    });
    expect(outDriftedActive.status).toBe("fallback_notified");
    expect(fallbackFgSpy).toHaveBeenCalledTimes(0);
    expect(paidBackstageCalls).toBe(0);
    expect(mainBrainForegroundCalls).toBe(0);
    expect((await hub.rootConversation.entries({ order: "ascending" }, 200, undefined, BG)).items.filter(CoordinatorEventEntry.is)).toHaveLength(coordEntriesBefore);
    fallbackFgSpy.mockRestore();
    ambientStatusSpy.mockRestore();
    localJsonSpy.mockRestore();

    // Restore authorized `openai / test-model` for `P2-03` tests:
    await hub.harness.commit(async (tx) => {
      const [settings, st] = await Promise.all([tx.doc(KuloSettingsDoc), tx.doc(KuloStateDoc)]);
      delete settings.roles.kulo;
      delete settings.model.customProviders;
      if (st.topics?.root) delete st.topics.root.assistant;
      if (st.workspaceAgents?.kulo) delete (st.workspaceAgents.kulo as { assistant?: P.TopicAssistant }).assistant;
    }, BG);
    await hub.ambientModel.configure({ mode: "kulo-provider", providerId: "openai", modelId: "test-model" });
    const restoreR10GrantEid = await appendUserInConv(rootCid, "同意开启后台审议并授权测试模型计费推理", "req-r10-restore", t0 + 6);
    await hub._rt.superagent.handleTool({
      action: "configure_backstage", conversationId: rootCid, userEntryId: restoreR10GrantEid,
      subconsciousMode: "active", subscriptionConsent: "granted", now: t0 + 6,
    });

    // --- (2) P2-03 (#3.1): Quiet-hours boundary `22:59:30 -> 23:00:30.001 -> 08:00:01` preserves formal backstage draft (`deliver`) AND `attach_next` (with supplementary Spark source)! ---
    let nowCursor = Date.parse("2026-12-25T22:59:30.000Z");
    const t230030 = nowCursor + 60_001; // 2026-12-25T23:00:30.001Z (inside 23:00-08:00 UTC quiet hours!)
    const t080001 = Date.parse("2026-12-26T08:00:01.000Z"); // after quiet hours end!
    const dateNowSpy = vi.spyOn(Date, "now").mockImplementation(() => nowCursor);

    let quietOnceRule!: P.AssistantWatchRule;
    await hub.harness.commit(async (tx) => {
      const asst = await tx.doc(AssistantDoc);
      setQuietHoursInDoc(asst, { enabled: true, start: "23:00", end: "08:00", timezone: "UTC", allowWatchRules: false });
      quietOnceRule = createWatchRuleInDoc(asst, {
        label: "R10跨夜正式草稿告警", mode: "once", apps: ["lark"], keywords: ["R10_QUIET_DELIVER"], targetTopicId: "root",
      }, nowCursor);
    }, BG);

    const sparkQuietBatch = await hub.assistantLedger.ingestBatch("local", {
      batchId: "b-r10-sp-quiet", streamId: "s-sp", sourceEpoch: "ep-sp", driverId: "spark-mail",
      events: [{ nativeEventId: "ne-r10-sp-quiet", eventVersion: "1", appId: "spark", appLabel: "Spark", title: "审计归档回执", body: "Spark 邮件：Q4 审计归档已入库", occurredAt: nowCursor }],
    }, (s) => s, nowCursor);
    const sparkQuietEvId = sparkQuietBatch.inserted[0]!.id;
    await hub.assistantLedger.recordDigest({
      createdAt: nowCursor, appId: "spark", appLabel: "Spark", category: "work", disposition: "archive", urgency: "low",
      situationKey: "sit:r10-sp-audit", digest: "Q4 审计归档已入库", eventIds: [sparkQuietEvId],
    }, (s) => s);

    const quietLarkBatch = await hub.assistantLedger.ingestBatch("local", {
      batchId: "b-r10-lk-quiet", streamId: "s-lk", sourceEpoch: "ep-lk", driverId: "lark-cli",
      events: [
        { nativeEventId: "ne-r10-q-deliv", eventVersion: "1", appId: "lark:ops", appLabel: "飞书", title: "R10_QUIET_DELIVER", body: "原始简短摘要", occurredAt: nowCursor },
        { nativeEventId: "ne-r10-q-attach", eventVersion: "1", appId: "lark:ops", appLabel: "飞书", title: "R10_QUIET_ATTACH", body: "核对 Q4 审计归档", occurredAt: nowCursor },
      ],
    }, (s) => s, nowCursor);
    const [quietDelivEv, quietAttachEv] = quietLarkBatch.inserted as [typeof quietLarkBatch.inserted[0], typeof quietLarkBatch.inserted[0]];

    const pubsBeforeQuiet = (await hub.rootConversation.entries({ order: "ascending" }, 200, undefined, BG)).items.filter(ContentPublicationEntry.is).length;
    const notifsBeforeQuiet = emittedNotifs.length;

    // 2a: At `22:59:30`, backstage completes `deliver` draft, stalls before publish until `23:00:30.001` (inside quiet hours) where `reconcilePendingDeliveries` defers it!
    wakeReplies.set("R10_QUIET_DELIVER", () => {
      onLarkLiveHook = async () => {
        const bSnap = await hub.harness.snapshot(BackstageBudgetDoc, BG);
        if (!Object.values(bSnap?.reviewTasks ?? {}).some((t) => t.draftText?.includes("R10 免打扰跨夜正式草稿"))) return;
        onLarkLiveHook = undefined;
        nowCursor = t230030;
        await hub.assistantProactiveWake.reconcilePendingDeliveries(BG);
      };
      return {
        outcome: "publish_requested", disposition: "deliver",
        draftText: "R10 免打扰跨夜正式草稿：金丝雀切流指标已全绿。",
        whyEvidence: "飞书事件已核实", whyDelivery: "明早免打扰结束后送达",
      };
    });
    const outQuietDeliv = await hub._rt.superagent.executeCoordinatorWake({
      situationId: situationIdFromKey("sit:R10_QUIET_DELIVER"), situationKey: "sit:R10_QUIET_DELIVER",
      title: "R10_QUIET_DELIVER", summary: "原始简短摘要",
      matchedRules: [quietOnceRule], isCritical: false, requested: true, priorUpdatedAt: 0, receiptKeys: ["rk-r10-q-deliv"],
      digest: { id: 104, createdAt: nowCursor, appId: "lark:ops", appLabel: "飞书", category: "work", disposition: "notify_brain", urgency: "normal", digest: "R10_QUIET_DELIVER", eventIds: [quietDelivEv.id], situationKey: "sit:R10_QUIET_DELIVER" },
      events: [quietDelivEv],
    });
    expect(outQuietDeliv.status).toBe("skipped");

    // 2b: Reset clock to `22:59:30` for `attach_next` wake with supplementary Spark evidence, deferring at `23:00:30.001`!
    nowCursor = Date.parse("2026-12-25T22:59:30.000Z");
    let qAttachPass = 0;
    wakeReplies.set("R10_QUIET_ATTACH", () => {
      qAttachPass++;
      if (qAttachPass === 1) {
        return { outcome: "needs_evidence", disposition: "record", whyEvidence: "查 Spark", whyDelivery: "待查", evidenceQuery: { query: "审计归档已入库", sourceApps: ["spark"] } };
      }
      onLarkLiveHook = async () => {
        const bSnap = await hub.harness.snapshot(BackstageBudgetDoc, BG);
        if (!Object.values(bSnap?.reviewTasks ?? {}).some((t) => t.draftText?.includes("R10 免打扰跨夜顺带同步"))) return;
        onLarkLiveHook = undefined;
        nowCursor = t230030;
        await hub.assistantProactiveWake.reconcilePendingDeliveries(BG);
      };
      return {
        outcome: "prepared", disposition: "attach_next",
        draftText: "R10 免打扰跨夜顺带同步：Q4 审计归档已入库。",
        whyEvidence: "Spark 邮件证实", whyDelivery: "免打扰结束后顺带告知",
      };
    });
    await hub._rt.superagent.executeCoordinatorWake({
      situationId: situationIdFromKey("sit:R10_QUIET_ATTACH"), situationKey: "sit:R10_QUIET_ATTACH",
      title: "R10_QUIET_ATTACH", summary: "核对 Q4 审计归档",
      matchedRules: [], isCritical: false, requested: true, priorUpdatedAt: 0, receiptKeys: ["rk-r10-q-attach"],
      digest: { id: 105, createdAt: nowCursor, appId: "lark:ops", appLabel: "飞书", category: "work", disposition: "notify_brain", urgency: "normal", digest: "R10_QUIET_ATTACH", eventIds: [quietAttachEv.id], situationKey: "sit:R10_QUIET_ATTACH" },
      events: [quietAttachEv],
    });

    // Inside quiet hours (`23:00:30.001`): 0 publications, 0 notifications, 0 attachNext items, and BOTH records carry `deliveryStatus: "deferred"` + `deferredDraftText / deferredDisposition`!
    expect((await hub.rootConversation.entries({ order: "ascending" }, 200, undefined, BG)).items.filter(ContentPublicationEntry.is)).toHaveLength(pubsBeforeQuiet);
    expect(emittedNotifs.slice(notifsBeforeQuiet).filter((n) => n.kind === "assistant_alert")).toHaveLength(0);
    const delivSnapDuringQuiet = await hub.harness.snapshot(ProactiveDeliveryDoc, BG);
    const qDelivRecMid = Object.values(delivSnapDuringQuiet?.records ?? {}).find((r) => r.situationKey === "sit:R10_QUIET_DELIVER") as Record<string, unknown> | undefined;
    const qAttachRecMid = Object.values(delivSnapDuringQuiet?.records ?? {}).find((r) => r.situationKey === "sit:R10_QUIET_ATTACH") as Record<string, unknown> | undefined;
    expect(qDelivRecMid).toMatchObject({ deliveryStatus: "deferred", outcomeReason: "quiet_hours_deferred", deferredDisposition: "deliver", deferredDraftText: "R10 免打扰跨夜正式草稿：金丝雀切流指标已全绿。" });
    expect(qAttachRecMid).toMatchObject({ deliveryStatus: "deferred", outcomeReason: "quiet_hours_deferred", deferredDisposition: "attach_next", deferredDraftText: "R10 免打扰跨夜顺带同步：Q4 审计归档已入库。" });

    // Advance to `08:00:01Z` (quiet hours ended) and run `reconcilePendingDeliveries(BG)`:
    nowCursor = t080001;
    await hub.assistantProactiveWake.reconcilePendingDeliveries(BG);

    const pubsAfter0800 = (await hub.rootConversation.entries({ order: "ascending" }, 200, undefined, BG)).items.filter(ContentPublicationEntry.is);
    expect(pubsAfter0800).toHaveLength(pubsBeforeQuiet + 1);
    expect(pubsAfter0800.at(-1)?.data.fallbackText).toBe("R10 免打扰跨夜正式草稿：金丝雀切流指标已全绿。");
    const alertsAfter0800 = emittedNotifs.slice(notifsBeforeQuiet).filter((n) => n.kind === "assistant_alert");
    expect(alertsAfter0800).toHaveLength(1);
    expect(JSON.stringify(alertsAfter0800[0])).toContain("R10 免打扰跨夜正式草稿");

    const delivSnapAfter0800 = await hub.harness.snapshot(ProactiveDeliveryDoc, BG);
    const qDelivRecDone = Object.values(delivSnapAfter0800?.records ?? {}).find((r) => r.situationKey === "sit:R10_QUIET_DELIVER") as Record<string, unknown> | undefined;
    const qAttachRecDone = Object.values(delivSnapAfter0800?.records ?? {}).find((r) => r.situationKey === "sit:R10_QUIET_ATTACH") as Record<string, unknown> | undefined;
    expect(qDelivRecDone?.deliveryStatus).toBe("published");
    expect(qDelivRecDone?.outcomeReason).not.toBe("recovered_empty_output");
    expect(qDelivRecDone?.deferredDraftText).toBeUndefined();
    expect(qAttachRecDone?.deferredDraftText).toBeUndefined();

    const attachAt0800 = (delivSnapAfter0800?.attachNext?.[String(rootCid)] ?? [])
      .find((a) => a.summary.includes("R10 免打扰跨夜顺带同步")) as { sourceEventIds?: string[]; sourceEpochs?: Record<string, string> } | undefined;
    expect(attachAt0800).toBeDefined();
    expect(attachAt0800?.sourceEventIds).toEqual(expect.arrayContaining([quietAttachEv.id, sparkQuietEvId]));
    expect(attachAt0800?.sourceEpochs?.["supp_auth:spark"]).toBeTruthy();

    await hub.harness.commit(async (tx) => {
      setQuietHoursInDoc(await tx.doc(AssistantDoc), { enabled: false, start: "23:00", end: "08:00", timezone: "UTC" });
    }, BG);

    // --- (3) P2-03 (#3.2): Project topic (`projectId = "proj-dolphin"`) MUST check personal `projectId = null` `relationship` `forgottenPreferences` (`"通知偏好蓝色海豚"`) before recovery OR live publication! ---
    const projConv = await hub.harness.createConversation({ ownership: { kind: "ownerless" } }, BG);
    const projCid = Number(projConv.id), projTopicId = "topic-r10-dolphin";
    let projRule!: P.AssistantWatchRule;
    await hub.harness.commit(async (tx) => {
      const [st, asst] = await Promise.all([tx.doc(KuloStateDoc), tx.doc(AssistantDoc)]);
      st.topics![projTopicId] = { id: projTopicId, conversationId: projCid, title: "海豚项目", projectId: "proj-dolphin", createdAt: nowCursor, updatedAt: nowCursor };
      st.conversationToTopic[String(projCid)] = projTopicId;
      projRule = createWatchRuleInDoc(asst, {
        label: "R10项目海豚关注", mode: "once", apps: ["lark"], keywords: ["R10_PROJ_DOLPHIN"], targetTopicId: projTopicId,
      }, nowCursor);
    }, BG);

    const dolphinBatch = await hub.assistantLedger.ingestBatch("local", {
      batchId: "b-r10-dolphin", streamId: "s-lk", sourceEpoch: "ep-lk", driverId: "lark-cli",
      events: [{ nativeEventId: "ne-r10-dolphin", eventVersion: "1", appId: "lark:ops", appLabel: "飞书", title: "R10_PROJ_DOLPHIN", body: "项目排期已更新", occurredAt: nowCursor }],
    }, (s) => s, nowCursor);
    const dolphinEv = dolphinBatch.inserted[0]!;

    const notifsBeforeDolphin = emittedNotifs.length;
    wakeReplies.set("R10_PROJ_DOLPHIN", () => {
      onLarkLiveHook = async () => {
        const bSnap = await hub.harness.snapshot(BackstageBudgetDoc, BG);
        if (!Object.values(bSnap?.reviewTasks ?? {}).some((t) => t.draftText?.includes("通知偏好蓝色海豚"))) return;
        onLarkLiveHook = undefined;
        // Personal preference deleted with `projectId: null` in `forgottenPreferences` BEFORE 60,001ms recovery runs!
        await hub.harness.commit(async (tx) => {
          const pDoc = await tx.doc(PersonalityDoc);
          pDoc.forgottenPreferences = [
            ...(pDoc.forgottenPreferences ?? []),
            { term: "通知偏好蓝色海豚", normalized: "通知偏好蓝色海豚", projectId: null, addedAt: nowCursor + 10 },
          ];
          pDoc.revision++;
        }, BG);
        nowCursor += 60_001;
        await hub.assistantProactiveWake.reconcilePendingDeliveries(BG);
      };
      return {
        outcome: "publish_requested", disposition: "deliver",
        draftText: "R10 项目简报：按照你的通知偏好蓝色海豚已同步里程碑。",
        whyEvidence: "飞书项目排期更新", whyDelivery: "命中项目话题关注规则",
      };
    });

    await hub._rt.superagent.executeCoordinatorWake({
      situationId: situationIdFromKey("sit:R10_PROJ_DOLPHIN"), situationKey: "sit:R10_PROJ_DOLPHIN",
      title: "R10_PROJ_DOLPHIN", summary: "项目排期已更新", targetTopicId: projTopicId,
      matchedRules: [projRule], isCritical: false, requested: true, priorUpdatedAt: 0, receiptKeys: ["rk-r10-dolphin"],
      digest: { id: 106, createdAt: nowCursor, appId: "lark:ops", appLabel: "飞书", category: "work", disposition: "notify_brain", urgency: "normal", digest: "R10_PROJ_DOLPHIN", eventIds: [dolphinEv.id], situationKey: "sit:R10_PROJ_DOLPHIN" },
      events: [dolphinEv],
    });
    dateNowSpy.mockRestore();

    const projEntries = (await projConv.entries({ order: "ascending" }, 100, undefined, BG)).items.filter(ContentPublicationEntry.is);
    expect(projEntries).toHaveLength(0);
    expect(emittedNotifs.slice(notifsBeforeDolphin).filter((n) => n.kind === "assistant_alert")).toHaveLength(0);
    const dolphinRec = Object.values((await hub.harness.snapshot(ProactiveDeliveryDoc, BG))?.records ?? {}).find((r) => r.situationKey === "sit:R10_PROJ_DOLPHIN");
    expect(dolphinRec?.reviewOutcome).toBe("cancelled");
    expect(dolphinRec?.outcomeReason).toBe("forgotten_term_revoked");

    // --- (4) P3-04 & P3-06 through real `kulo_task_board` tool execution! ---
    await hub.harness.commit((tx) => createGoalInTx(tx, {
      id: "goal-r10-board-freeze", topicId: "root", conversationId: rootCid,
      userWords: "R10冻结目标隔离", assistantDistillation: "R10冻结目标隔离", stopCondition: "完成", deliveryTarget: "root", now: Date.now(),
    }), BG);
    await executeWorkHandoff(hub.harness, {
      disposition: "wake_owner", key: "pw-r9-1", ownerId: "kulo", topicId: "root",
      targetKey: "topic:root", targetKind: "topic", summary: "R10冻结提醒一", deferCallbacks: true, now: Date.now(),
    }, BG);
    await executeWorkHandoff(hub.harness, {
      disposition: "wake_owner", key: "pw-r9-2", ownerId: "kulo", topicId: "root",
      targetKey: "topic:root", targetKind: "topic", summary: "R10冻结提醒二", deferCallbacks: true, now: Date.now(),
    }, BG);
    await hub.harness.commit((tx) => freezeOnBackupRestoreInTx(tx, { highwaterMaxEpoch: 55_000, now: Date.now() }), BG);

    // 4a: `"我不取消冻结提醒 pw-r9-1:1"` -> `cancel_frozen_wake` rejects!
    lastBoardErrors.length = 0;
    nextBoardArgs = { action: "cancel_frozen_wake", wake_key: "pw-r9-1:1" };
    await sendAndWait(hub, "我不取消冻结提醒 pw-r9-1:1");
    expect(lastBoardErrors).toHaveLength(1);
    expect((await hub.harness.snapshot(GoalConvergenceDoc, BG))?.frozenPendingWakes?.["pw-r9-1:1"]).toBeDefined();

    // 4b: `"请取消冻结提醒 pw-r9-2:99"` with `wake_key: "pw-r9-2"` while only `"pw-r9-2:1"` exists -> rejects with `wake_target_mismatch`, 0 wakes deleted!
    lastBoardErrors.length = 0;
    nextBoardArgs = { action: "cancel_frozen_wake", wake_key: "pw-r9-2" };
    await sendAndWait(hub, "请取消冻结提醒 pw-r9-2:99");
    expect(lastBoardErrors).toHaveLength(1);
    expect((await hub.harness.snapshot(GoalConvergenceDoc, BG))?.frozenPendingWakes?.["pw-r9-2:1"]).toBeDefined();

    // 4c: `"请恢复全部冻结提醒"` calling `reconfirm_restored_goal` -> rejects (`confirm_target_kind_mismatch`), Goal stays paused+frozen!
    lastBoardErrors.length = 0;
    nextBoardArgs = { action: "reconfirm_restored_goal", goal_id: "goal-r10-board-freeze" };
    await sendAndWait(hub, "请恢复全部冻结提醒");
    expect(lastBoardErrors).toHaveLength(1);
    expect((await hub.harness.snapshot(WorkContinuityDoc, BG))?.goals["goal-r10-board-freeze"]?.status).toBe("paused");
    expect((await hub.harness.snapshot(WorkContinuityDoc, BG))?.goals["goal-r10-board-freeze"]?.backupFrozen).toBe(true);

    // 4d: P3-06 `"我没有明确批准这条协作关系提案。"` & `"我还没决定是否批准这条协作关系提案。"` via real `kulo_task_board` (`confirm_relationship_evolution`) -> both reject (`403`), 0 disk writes!
    const relR10Init = await hub.identityFiles.read("relationship.md");
    const relR10Content = "# 协作关系约定\n- 沟通结论先行\n- 代码提交前跑通类型检查\n- 外部操作先确认\n- 关键改动附带单测\n";
    const relR10Saved = await hub.identityFiles.saveRelationship({ expected: relR10Init.version, content: relR10Content, summary: "init-r10-board" });
    const propSeedR10 = await appendUserInConv(rootCid, "生成协作关系提案 R10 看板校验", "req-r10-board-prop", Date.now());
    const propR10 = await hub.harness.commit((tx) => proposeRelationshipEvolutionInTx(tx, {
      conversationId: rootCid, proposedByEntryId: propSeedR10, currentContent: relR10Content,
      expectedSha256: relR10Saved.version.sha256, directoryRevision: relR10Saved.version.directoryRevision,
      summary: "里程碑汇报附带风险矩阵", facts: [{ text: "里程碑汇报统一附带阻塞与风险矩阵", epistemic: "confirmed", sourceKind: "user_entry" }], now: Date.now(),
    }), BG);

    for (const msg of ["我没有明确批准这条协作关系提案。", "我还没决定是否批准这条协作关系提案。"]) {
      lastBoardErrors.length = 0;
      nextBoardArgs = {
        action: "confirm_relationship_evolution", proposal_id: propR10.id,
        confirm_token: propR10.confirmToken, expected_payload_hash: propR10.payloadHash,
      };
      await sendAndWait(hub, msg);
      expect(lastBoardErrors).toHaveLength(1);
      expect((await hub.harness.snapshot(GoalConvergenceDoc, BG))?.relationshipProposals[propR10.id]?.status).toBe("pending_confirmation");
      expect((await hub.identityFiles.read("relationship.md")).version.sha256).toBe(relR10Saved.version.sha256);
    }

    unsubUi();
  });
});
