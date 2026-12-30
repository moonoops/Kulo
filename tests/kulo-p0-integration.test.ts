import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { EnvManager, type MainBrainToolHandler } from "@kulo/env";
import type { AssistantItemView, MainSessionNotificationEvent } from "@kulo/protocol";
import { startMainBrainMcp } from "../packages/env/src/loopback-mcp-server.js";
import { admitEventReceipts } from "../packages/hub/src/assistant-delivery.js";
import {
  AssistantDoc, computePendingActionPayloadHash as stateComputePayloadHash,
} from "../packages/hub/src/assistant-state.js";
import { submitAutomaticChatInputWithMeta } from "../packages/hub/src/chat-control.js";
import { clientDeliveryIntent, DeliveryReceiptDoc } from "../packages/hub/src/delivery-receipts.js";
import { admitProactiveDeliveryInTx, ProactiveDeliveryDoc, proactiveDeliveryKey } from "../packages/hub/src/proactive-delivery.js";
import { workerRelayKey, workerRelayOwnerKey } from "../packages/hub/src/scheduler-relay.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { ensureDefaultRootTopic, KuloStateDoc, WorkerRelayEntry } from "../packages/hub/src/state.js";
import { captureDelegation } from "../packages/hub/src/ticket-delegation.js";
import { ticketHandoff } from "../packages/hub/src/ticket-handoff.js";
import { evaluateWorkVerification, readTicketDeliveryReceipt } from "../packages/hub/src/work-verification.js";
import {
  buildBoundPendingAction, computePendingActionPayloadHash as toolsComputePayloadHash,
} from "../packages/hub/src/tools-assistant.js";
import { buildAssistantConfirmationReview } from "../packages/web/src/features/tasks/assistant-rail-section.js";
import { callMcpJsonRpc } from "./helpers/acp-harness.js";
import { createHubFixture, textTurn } from "./helpers/hub-harness.js";
import { installMockExternalWorker, mockChatClient, type MockExternalRunHelpers } from "./helpers/mock-external-worker.js";
import { registerCleanup, waitFor } from "./helpers/temp-env.js";

afterEach(() => vi.restoreAllMocks());

function mcpClient(url: string, auth: string) {
  let seq = 1;
  const call = async (name: string, args: unknown = {}) => {
    const res = await callMcpJsonRpc(url, auth, { jsonrpc: "2.0", id: seq++, method: "tools/call", params: { name, arguments: args } });
    const body = res.body as { result?: { isError?: boolean; content?: Array<{ text: string }> }; error?: { code: number; message: string } };
    const text = body.result?.content?.[0]?.text ?? "";
    let json: unknown;
    try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
    return { status: res.status, isError: Boolean(body.result?.isError), text, json: json as Record<string, any> };
  };
  return { call };
}

describe("P0 cross-slice integration seams (P0-A ↔ P0-B ↔ P0-C)", () => {
  it("1. unifies payloadHash across P0-A & P0-C through matterIdentity enrichment, Web full-body review, live outgoing recheck, and confirmed Lark execution", async () => {
    expect(toolsComputePayloadHash).toBe(stateComputePayloadHash);

    const { hub } = await createHubFixture({ enableLocalEnv: false, respond: () => textTurn("ok") });
    await hub.harness.commit(async (tx) => {
      const doc = await tx.doc(AssistantDoc);
      doc.lark = { enabled: true, selectedProfiles: ["work"] };
    }, BG);

    const sentReplies: Array<Record<string, unknown>> = [];
    (hub.larkConnector as unknown as {
      executeConfirmedReply: (input: Record<string, unknown>) => Promise<{ ok: boolean; preDispatch?: boolean; error?: string }>;
      getSelfSenderAliases: (profile: string) => string[];
    }).executeConfirmedReply = async (input) => {
      sentReplies.push(input);
      return { ok: true };
    };
    (hub.larkConnector as unknown as { getSelfSenderAliases: (profile: string) => string[] }).getSelfSenderAliases = () => ["ou_me"];

    const longReply = `${"合同修订要点与逐条核对说明：".repeat(260)}[END-OF-FULL-REPLY]`;
    expect(longReply.length).toBeGreaterThan(3_000);

    // P0-A builds bound pending action without matter; P0-C proposeDecisionCard enriches binding.matter and keeps payloadHash valid!
    const paReplied = buildBoundPendingAction({
      pfx: "lark-reply",
      kind: "lark_send_reply",
      label: "确认发送",
      targetLabel: "oc_group_contract",
      fullBody: longReply,
      driverId: "lark-cli",
      operation: "im.messages.send",
      params: { profile: "work", chatId: "oc_group_contract", threadId: "omt_01", replyToMessageId: "om_orig_1", text: longReply },
      binding: {
        driverId: "lark-cli", profile: "work", accountId: "cli_app:ou_me",
        chatId: "oc_group_contract", threadId: "omt_01", replyToMessageId: "om_orig_1",
      },
    });
    const matterReplied = {
      accountKey: "lark:work", chatId: "oc_group_contract", threadId: "omt_01",
      messageId: "om_orig_1", replyToMessageId: "om_orig_1", matterKey: "lark:work:oc_group_contract:omt_01",
    };
    const cardReplied: AssistantItemView = await hub.assistantCoordinator.proposeDecisionCard({
      situationKey: "lark:work:oc_group_contract:omt_01",
      sourceApp: "lark:work",
      sourceLabel: "飞书 (work)",
      title: "合同群回复待确认",
      summary: "已预拟完整回复，确认后发送。",
      matterIdentity: matterReplied,
      pendingAction: paReplied,
      suppressAlertNotification: true,
    });

    // Verify enriched binding.matter still matches unified computePendingActionPayloadHash and Web full-body view
    expect(cardReplied.pendingAction?.binding?.matter).toMatchObject(matterReplied);
    expect(cardReplied.pendingAction?.payloadHash).toBe(toolsComputePayloadHash(cardReplied.pendingAction!));
    expect(buildAssistantConfirmationReview(cardReplied)?.fullBody).toBe(longReply);

    // User replies in Lark before clicking confirm -> Stage-3 live outgoing recheck MUST block duplicate send with 409!
    await hub.assistantLedger.ingestBatch("hub", {
      driverId: "lark-cli",
      batchId: "b-out-1",
      streamId: "lark:work",
      sourceEpoch: "ep-1",
      cursorAfter: "c1",
      events: [{
        nativeEventId: "om_user_sent_1",
        eventVersion: "1",
        appId: "lark:work",
        appLabel: "飞书",
        sender: "ou_me",
        title: "合同群",
        body: "已发最终修订版，没问题了。",
        occurredAt: Date.now() + 1_000,
        fidelity: "structured",
        direction: "outgoing",
        messageMeta: { chatId: "oc_group_contract", chatType: "group", messageId: "om_user_sent_1", threadId: "omt_01", replyToMessageId: "om_orig_1" },
      }],
    }, (t) => t);

    await expect(hub.assistantCoordinator.performItemAction({
      itemId: cardReplied.id,
      expectedRevision: cardReplied.revision,
      action: "confirm_action",
      intent: clientDeliveryIntent({
        type: "assistant.item_action", itemId: cardReplied.id, expectedRevision: cardReplied.revision,
        action: "confirm_action", commandId: "cfm-already-replied",
      }),
    })).rejects.toMatchObject({ status: 409, code: "assistant_matter_already_replied" });
    expect(sentReplies).toHaveLength(0);

    // Un-replied thread -> passes Stage-3 recheck, unified payloadHash check, executes via P0-A connector, and settles via P0-C!
    const paFresh = buildBoundPendingAction({
      pfx: "lark-reply",
      kind: "lark_send_reply",
      label: "确认发送",
      targetLabel: "oc_group_fresh",
      fullBody: longReply,
      driverId: "lark-cli",
      operation: "im.messages.send",
      params: { profile: "work", chatId: "oc_group_fresh", threadId: "omt_02", replyToMessageId: "om_orig_2", text: longReply },
      binding: {
        driverId: "lark-cli", profile: "work", accountId: "cli_app:ou_me",
        chatId: "oc_group_fresh", threadId: "omt_02", replyToMessageId: "om_orig_2",
      },
    });
    const cardFresh = await hub.assistantCoordinator.proposeDecisionCard({
      situationKey: "lark:work:oc_group_fresh:omt_02",
      sourceApp: "lark:work",
      sourceLabel: "飞书 (work)",
      title: "新群回复待确认",
      summary: "已预拟完整回复，确认后发送。",
      matterIdentity: { accountKey: "lark:work", chatId: "oc_group_fresh", threadId: "omt_02", messageId: "om_orig_2" },
      pendingAction: paFresh,
      suppressAlertNotification: true,
    });
    const confirmed = await hub.assistantCoordinator.performItemAction({
      itemId: cardFresh.id,
      expectedRevision: cardFresh.revision,
      action: "confirm_action",
      intent: clientDeliveryIntent({
        type: "assistant.item_action", itemId: cardFresh.id, expectedRevision: cardFresh.revision,
        action: "confirm_action", commandId: "cfm-fresh-ok",
      }),
    });
    expect(confirmed.ack.delivery).toBe("accepted");
    expect(sentReplies).toHaveLength(1);
    expect(sentReplies[0]).toMatchObject({ profile: "work", chatId: "oc_group_fresh", text: longReply });
    expect((await hub.getAssistantItemsSnapshot()).items.some((i) => i.id === cardFresh.id)).toBe(false);
  });

  it("2. blocks both kulo_schedule(plan_*) and kulo_dispatch during a live external ACP [KULO_WORKER_RELAY] turn via real MCP dispatcher", async () => {
    const capture = vi.spyOn(EnvManager.prototype, "setMainBrainToolHandler");
    const { hub } = await createHubFixture({ enableLocalEnv: true, respond: () => textTurn("ok") });
    const mbHandler = capture.mock.calls.map(([h]) => h).find((h): h is MainBrainToolHandler => typeof h === "function")!;
    expect(mbHandler).toBeDefined();

    const client = mockChatClient("antigravity");
    await hub.harness.commit(async (tx) => {
      const cfg = await tx.doc(KuloSettingsDoc);
      cfg.externalClients = { [client.id]: client };
      cfg.model.mainBrain = { provider: "acp:antigravity", modelId: client.models[0]!.id, clientId: client.id, thinkingLevel: "medium" };
    }, BG);
    await hub.refreshLiveSettings();

    let relayRun: MockExternalRunHelpers | undefined;
    installMockExternalWorker(hub, { kind: "antigravity", onRun: (r) => { relayRun = r; } });

    const rootCid = Number(hub.rootConversation.id);
    const ticketId = "T-INT-RELAY-1";
    const relayReqId = `kulo:relay:${ticketId}:1`;
    const acpRelay = await hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      ensureDefaultRootTopic(st);
      const ownerKey = await workerRelayOwnerKey(tx, rootCid);
      const ticket = {
        id: ticketId, commandId: "cmd-rel-1", title: "Worker 任务", goal: "核查代码", scope: "只读",
        role: "coder", status: "ready" as const, envId: "local", workspaceDir: ".", workerConversationId: rootCid + 99,
        runEpoch: 1, createdAt: Date.now(), updatedAt: Date.now(),
        originTopicId: "root", originConversationId: rootCid,
        relayOwnerKey: ownerKey,
        latestReport: { state: "ready" as const, summary: "已完成检查", at: Date.now() },
      };
      st.tickets[ticketId] = {
        ...ticket,
        finalRelay: { runEpoch: 1, taskId: 1, key: workerRelayKey(ticket), state: "submitted" },
      };
      const meta = await submitAutomaticChatInputWithMeta(tx, hub.rootConversation, {
        requestId: relayReqId,
        content: `[KULO_WORKER_RELAY] ticket=${ticketId} 请验收结果`,
        entry: { kind: WorkerRelayEntry.kind, data: { ticketId, runEpoch: 1, requestId: relayReqId, at: Date.now() } },
      });
      return meta.acpRelay;
    }, BG);
    expect(acpRelay).toBeDefined();
    const enq = await hub._rt.mainBrain.runner.enqueueRelay(acpRelay!, BG);
    expect(enq).toBeDefined();

    const run = await waitFor(() => relayRun, 5_000);
    const mcp = await startMainBrainMcp({
      runId: run.req.requestId,
      taskId: run.req.taskId,
      runEpoch: run.req.runEpoch,
      cwd: ".",
      conversationId: run.req.mainBrain!.conversationId,
      turnToken: run.req.mainBrain!.turnToken,
      handler: (inv) => mbHandler({ ...inv, envId: client.envId }),
    });
    registerCleanup(() => mcp.close());
    const cli = mcpClient(mcp.server.url, mcp.server.headers[0]!.value);

    const planAttempt = await cli.call("kulo_schedule", { action: "plan_list" });
    expect(planAttempt.isError).toBe(true);
    expect(planAttempt.text).toMatch(/主会话的当前用户请求|workspace_scope_denied|当前验收回合/);

    const dispatchAttempt = await cli.call("kulo_dispatch", { goal: "私自再派一个任务" });
    expect(dispatchAttempt.isError).toBe(true);

    run.emitText("已核验完成。");
    run.finish("completed");
    await waitFor(() => !hub._rt.mainBrain.runner.isBusy(rootCid), 5_000);
  }, 20_000);

  it("3. reconciles active rule deliveries idempotently on hub.assistantCoordinator.start() and revokes deleted rules without leaking notifications or stuck receipts", async () => {
    const { hub } = await createHubFixture({ quietHours: false, enableLocalEnv: false, respond: () => textTurn("ok") });
    const notifications: MainSessionNotificationEvent[] = [];
    hub.subscribe({ onNotification: (ev) => notifications.push(ev) });

    const now = Date.now();
    const wakeActive = "wake-boot-reconcile-1";
    const wakeRevoked = "wake-boot-revoked-1";
    const rootCid = Number(hub.rootConversation.id);
    await hub.harness.commit(async (tx) => {
      const asst = await tx.doc(AssistantDoc);
      asst.lark = { enabled: true, selectedProfiles: ["work"] };
      asst.watchRules = [{
        id: "rule-boot-1",
        label: "合同提醒",
        mode: "persistent",
        status: "active",
        apps: ["lark:work"],
        targetTopicId: "root",
        createdAt: now - 10_000,
        updatedAt: now - 10_000,
      }];
      ensureDefaultRootTopic(await tx.doc(KuloStateDoc));
      expect(await admitEventReceipts(tx, ["rcpt-boot-1"], now, {
        wakeId: wakeActive, target: "root", generation: 1, ruleIds: ["rule-boot-1"],
      })).toBe(true);
      await admitProactiveDeliveryInTx(tx, {
        wakeId: wakeActive, target: "root", conversationId: rootCid, generation: 1, track: "requested",
        situationId: "sit_boot_rec", situationKey: "lark:work:sit_boot_rec", sourceApp: "lark:work", sourceLabel: "飞书",
        title: "启动恢复验证", summary: "Hub 重启后自动补发崩溃前未完成的必达提醒", ruleIds: ["rule-boot-1"],
        receiptKeys: ["rcpt-boot-1"], requestId: `kulo:assistant-wake:${wakeActive}`, createdAt: now, updatedAt: now,
      });

      // Second pending delivery whose rule was deleted before restart -> MUST revoke cleanly, never notify!
      expect(await admitEventReceipts(tx, ["rcpt-boot-revoked"], now, {
        wakeId: wakeRevoked, target: "root", generation: 1, ruleIds: ["rule-boot-deleted"],
      })).toBe(true);
      await admitProactiveDeliveryInTx(tx, {
        wakeId: wakeRevoked, target: "root", conversationId: rootCid, generation: 1, track: "requested",
        situationId: "sit_boot_revoked", situationKey: "lark:work:sit_boot_revoked", sourceApp: "lark:work", sourceLabel: "飞书",
        title: "已删规则越权补发拦截", summary: "规则已删除，启动恢复绝不应补发", ruleIds: ["rule-boot-deleted"],
        receiptKeys: ["rcpt-boot-revoked"], requestId: `kulo:assistant-wake:${wakeRevoked}`, createdAt: now, updatedAt: now,
      });
    }, BG);

    await hub.assistantCoordinator.start(BG);

    const deliverySnap = await hub.harness.snapshot(ProactiveDeliveryDoc, BG);
    const activeRec = deliverySnap?.records?.[proactiveDeliveryKey(wakeActive, "root", 1)];
    expect(activeRec).toMatchObject({ deliveryStatus: "published" });
    expect(Boolean(activeRec?.notificationPending)).toBe(false);
    expect(activeRec?.notifiedAt).toBeTypeOf("number");
    expect((await hub.harness.snapshot(DeliveryReceiptDoc, "rcpt-boot-1", BG))?.phase).toBe("complete");

    const revokedRec = deliverySnap?.records?.[proactiveDeliveryKey(wakeRevoked, "root", 1)];
    expect(revokedRec).toMatchObject({
      reviewOutcome: "cancelled",
      deliveryStatus: "none",
      outcomeReason: "compensation_revoked",
    });
    expect(Boolean(revokedRec?.notificationPending)).toBe(false);
    expect((await hub.harness.snapshot(DeliveryReceiptDoc, "rcpt-boot-revoked", BG))?.phase).toBe("complete");

    expect(notifications).toHaveLength(1);
    expect(notifications[0]?.summary).toContain("启动恢复验证");
    const cards = (await hub.getAssistantItemsSnapshot()).items;
    expect(cards.some((c) => c.situationId === "sit_boot_revoked")).toBe(false);

    // Re-running startup hook MUST NOT duplicate notification
    await hub.assistantCoordinator.start(BG);
    expect(notifications).toHaveLength(1);
  });

  it("4. settles real ACP Main Brain deliveryReceipt deterministically on non-deferred visible reply while keeping deferred review in reviewing", async () => {
    const { hub } = await createHubFixture({ enableLocalEnv: true, respond: () => textTurn("ok") });
    const client = mockChatClient("antigravity");
    await hub.harness.commit(async (tx) => {
      const cfg = await tx.doc(KuloSettingsDoc);
      cfg.externalClients = { [client.id]: client };
      cfg.model.mainBrain = { provider: "acp:antigravity", modelId: client.models[0]!.id, clientId: client.id, thinkingLevel: "medium" };
    }, BG);
    await hub.refreshLiveSettings();

    const runs: MockExternalRunHelpers[] = [];
    installMockExternalWorker(hub, { kind: "antigravity", onRun: (r) => { runs.push(r); } });

    const rootCid = Number(hub.rootConversation.id);
    const ticketId = "T-ACP-DELIVER-1";
    const relayReqId = `kulo:relay:${ticketId}:1`;
    const now = Date.now();
    const acpRelay = await hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      ensureDefaultRootTopic(st);
      const ownerKey = await workerRelayOwnerKey(tx, rootCid);
      const ticket = {
        id: ticketId, commandId: "cmd-acp-del-1", title: "ACP 交付验收测试", goal: "核查代码并输出结论", scope: "只读",
        role: "coder", status: "ready" as const, envId: "local", workspaceDir: ".", workerConversationId: rootCid + 101,
        runEpoch: 1, createdAt: now, updatedAt: now,
        originTopicId: "root", originConversationId: rootCid,
        relayOwnerKey: ownerKey,
        latestReport: { state: "ready" as const, summary: "已完整核查并生成最终报告", deliverable: "最终结论：所有模块检查通过。", at: now },
      } as import("@kulo/protocol").TicketRecord;
      await captureDelegation(tx, ticket, "fp-acp-1");
      const verification = evaluateWorkVerification({ ticket, report: ticket.latestReport, authorizationCurrent: true, now });
      expect(verification.verdict).toBe("accepted");
      ticket.verification = verification;
      ticket.finalRelay = { runEpoch: 1, taskId: 1, key: workerRelayKey(ticket), state: "submitted" };
      st.tickets[ticketId] = ticket;
      const meta = await submitAutomaticChatInputWithMeta(tx, hub.rootConversation, {
        requestId: relayReqId,
        content: `[KULO_WORKER_RELAY] ticket=${ticketId} 请验收结果`,
        entry: { kind: WorkerRelayEntry.kind, data: { ticketId, runEpoch: 1, requestId: relayReqId, at: now } },
      });
      return meta.acpRelay;
    }, BG);
    expect(acpRelay).toBeDefined();

    // Step 1: ACP relay turn replies with deferred text ("稍后再看") -> viewed only, MUST stay reviewing (NOT delivered)
    await hub._rt.mainBrain.runner.enqueueRelay(acpRelay!, BG);
    const run1 = await waitFor(() => runs[0], 5_000);
    run1.emitText("稍后再看");
    run1.finish("completed");
    await waitFor(() => !hub._rt.mainBrain.runner.isBusy(rootCid), 5_000);

    const afterDefer = (await hub.harness.snapshot(KuloStateDoc, BG))!.tickets[ticketId]!;
    expect(afterDefer.delegation?.review?.runEpoch).toBe(1);
    expect(readTicketDeliveryReceipt(afterDefer)).toBeUndefined();
    expect(ticketHandoff(afterDefer)).toMatchObject({ stage: "reviewing", evidence: "reviewed", verificationVerdict: "accepted" });

    // Step 2: Follow-up real user-visible ACP reply -> deterministically commits deliveryReceipt and promotes stage to delivered!
    await hub.sendUserMessage("请把刚才的核查结论发给我", {}, BG);
    const run2 = await waitFor(() => runs[1], 5_000);
    run2.emitText("核查已完成，最终结论：所有模块检查通过。");
    run2.finish("completed");
    await waitFor(() => !hub._rt.mainBrain.runner.isBusy(rootCid), 5_000);

    const afterDeliver = (await hub.harness.snapshot(KuloStateDoc, BG))!.tickets[ticketId]!;
    expect(readTicketDeliveryReceipt(afterDeliver)?.publicationRef).toMatch(new RegExp(`^entry:${rootCid}:\\d+$`));
    expect(ticketHandoff(afterDeliver)).toMatchObject({ stage: "delivered", evidence: "reviewed", verificationVerdict: "accepted" });
  }, 20_000);
});
