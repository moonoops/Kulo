import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { EnvManager, type MainBrainToolHandler } from "@kulo/env";
import {
  MAIN_BRAIN_MCP_TOOL_NAMES, MAIN_BRAIN_TOOL_SURFACE_VERSION,
  type AssistantItemView, type ConnectorCallRequest, type EnvNodeDescriptor,
} from "@kulo/protocol";
import { SparkMailConnector, verifySparkThreadOwnership } from "../packages/env/src/connectors/spark-mail.js";
import {
  MAIN_BRAIN_MCP_TOOLS, startMainBrainMcp, validateMainBrainToolArguments,
} from "../packages/env/src/loopback-mcp-server.js";
import { LarkConnectorService, type LarkExecResult } from "../packages/hub/src/connectors/lark-connector.js";
import { SparkMailService } from "../packages/hub/src/connectors/spark-mail-service.js";
import { executeAssistantPendingAction } from "../packages/hub/src/core/hub-confirmations.js";
import { clientDeliveryIntent } from "../packages/hub/src/delivery-receipts.js";
import { KULO_IDENTITY_TEMPLATES, KULO_IDENTITY_TEMPLATES_ZH } from "../packages/hub/src/prompts/identity-templates.js";
import { buildMainBrainStaticPrompt } from "../packages/hub/src/prompts/main-brain-acp.js";
import { buildPhilosophyPrompt } from "../packages/hub/src/prompts/orchestrator.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { approveService } from "../packages/hub/src/specialist-execution.js";
import { attachScheduleDecisionAuthEpoch, computeScheduleTargetAuthEpoch } from "../packages/hub/src/schedule-authority.js";
import { classifyToolAction, finalizeToolActionMeta } from "../packages/hub/src/tool-surface.js";
import { computePendingActionPayloadHash } from "../packages/hub/src/tools-assistant.js";
import { externalChatTools } from "../packages/hub/src/workspace-context.js";
import { isSidebarVisibleWorkspaceAgent } from "../packages/hub/src/workspace-system-agents.js";
import { buildAssistantConfirmationReview } from "../packages/web/src/features/tasks/assistant-rail-section.js";
import { callMcpJsonRpc } from "./helpers/acp-harness.js";
import { makeEnvDescriptor } from "./helpers/domain-fixtures.js";
import { createHubFixture, sendAndWait, textTurn } from "./helpers/hub-harness.js";
import { installMockExternalWorker, mockChatClient, type MockExternalRunHelpers } from "./helpers/mock-external-worker.js";
import { registerCleanup, useTempDir, waitFor } from "./helpers/temp-env.js";

afterEach(() => vi.restoreAllMocks());

function makeExecutable(dir: string, name: string): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  return file;
}

function mcpClient(url: string, auth: string) {
  let seq = 1;
  const rpc = (method: string, params?: unknown) =>
    callMcpJsonRpc(url, auth, { jsonrpc: "2.0", id: seq++, method, ...(params ? { params } : {}) });
  const call = async (name: string, args: unknown = {}) => {
    const res = await rpc("tools/call", { name, arguments: args });
    const body = res.body as { result?: { isError?: boolean; content?: Array<{ text: string }> }; error?: { code: number; message: string } };
    const text = body.result?.content?.[0]?.text ?? "";
    let json: unknown;
    try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
    return { status: res.status, body, result: body.result, error: body.error, isError: Boolean(body.result?.isError), text, json: json as Record<string, any> };
  };
  return { rpc, call };
}

describe("P0-A B2 Confirmation Full-Text & Strict Connector Binding", () => {
  it("1. preserves 5,000+ char fullBody without 400-char loss, computes deterministic payloadHash & monotonic actionRevision, blocks offline device fallback and account switches", async () => {
    const desktopA = makeEnvDescriptor({ id: "desktop-a", name: "Office Mac Studio", platform: "darwin", online: true });
    const laptopB = makeEnvDescriptor({ id: "laptop-b", name: "Travel MacBook", kind: "reverse-ws", platform: "darwin", online: true });
    let onlineEnvs: EnvNodeDescriptor[] = [desktopA, laptopB];
    const accountsByEnv: Record<string, Array<{ email: string; access: string }>> = {
      "desktop-a": [{ email: "alice@kulo.dev", access: "triage" }],
      "laptop-b": [{ email: "alice@kulo.dev", access: "triage" }],
    };
    const cliDraftCalls: Array<{ envId: string; args: string[] }> = [];
    const connectorCallsByEnv: Array<{ envId: string; action: string }> = [];
    let simulateTimeoutOnDraft = false;
    let threadAccountOverride: string | null = null;
    let missingThreads = new Set<string>();

    const makeEnvConnector = (envId: string) => new SparkMailConnector({
      executablePath: "spark",
      runner: async (_exe, args) => {
        if (args[0] === "accounts") {
          return { ok: true, stdout: JSON.stringify({ accounts: accountsByEnv[envId] ?? [] }), stderr: "" };
        }
        if (args[0] === "thread" && args[1] === "--json") {
          const tid = args[2] ?? "";
          if (missingThreads.has(tid)) return { ok: false, stdout: "", stderr: "thread not found", code: "1" };
          const ownerEmail = threadAccountOverride ?? accountsByEnv[envId]?.[0]?.email ?? "";
          return {
            ok: true,
            stdout: JSON.stringify({
              id: tid,
              account: ownerEmail,
              messages: [{ id: "msg-1", thread_id: tid, from: "board@client.example", to: [ownerEmail] }],
            }),
            stderr: "",
          };
        }
        if (args[0] === "draft" && args[1] === "create") {
          if (simulateTimeoutOnDraft) return { ok: false, stdout: "", stderr: "timed out waiting for Spark IPC", code: "timeout" };
          cliDraftCalls.push({ envId, args });
          return { ok: true, stdout: JSON.stringify({ draft_id: `dr-${cliDraftCalls.length}` }), stderr: "" };
        }
        return { ok: false, stdout: "", stderr: "unexpected command", code: "invalid_params" };
      },
    });
    const envConnectors: Record<string, SparkMailConnector> = {
      "desktop-a": makeEnvConnector("desktop-a"),
      "laptop-b": makeEnvConnector("laptop-b"),
    };

    const sparkService = new SparkMailService({
      listOnlineEnvs: () => onlineEnvs,
      isEnabled: async () => true,
      redact: (t) => t,
      callConnector: async (envId: string, request: ConnectorCallRequest) => {
        connectorCallsByEnv.push({ envId, action: request.action });
        return envConnectors[envId]!.invoke(request);
      },
    });

    const capture = vi.spyOn(EnvManager.prototype, "setMainBrainToolHandler");
    const { hub } = await createHubFixture({ enableLocalEnv: true, respond: () => textTurn("ok") });
    const mbHandler = capture.mock.calls.find(([h]) => h)?.[0] as MainBrainToolHandler;
    capture.mockRestore();

    // Delegate Hub's wired SparkMailService instance directly to our dual-desktop real SparkMailService + SparkMailConnector pair
    vi.spyOn(hub.sparkMail, "status").mockImplementation((...args) => sparkService.status(...args));
    vi.spyOn(hub.sparkMail, "executeConfirmedDraft").mockImplementation((...args) => sparkService.executeConfirmedDraft(...args));
    vi.spyOn(hub.sparkMail, "invalidateCache").mockImplementation(() => sparkService.invalidateCache());

    const client = mockChatClient("antigravity");
    await hub.harness.commit(async (tx) => {
      const s = await tx.doc(KuloSettingsDoc);
      s.externalClients = { [client.id]: client };
      s.model.mainBrain = { provider: "acp:antigravity", clientId: client.id, modelId: client.models[0]!.id, thinkingLevel: "medium" };
    }, BG);
    await hub.refreshLiveSettings();

    let activeRun: MockExternalRunHelpers | undefined;
    installMockExternalWorker(hub, { kind: "antigravity", onRun: (run) => { activeRun = run; } });

    const longBody = [
      "Dear Enterprise Architecture Board,",
      ...Array.from({ length: 48 }, (_, idx) =>
        `Section ${idx + 1}: Full SLA commitment, disaster-recovery RPO/RTO verification matrix, and line-item pricing schedule #${idx + 1001}.`),
      "Best regards,\nAlice",
    ].join("\n");
    expect(longBody.length).toBeGreaterThan(5_000);
    expect(longBody.length).toBeLessThan(8_000);

    const turnPromise = hub.sendUserMessage("请帮我在 desktop-a 上起草这封 5000 字正式报价长信");
    const run = await waitFor(() => activeRun, 5_000);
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

    const proposed1 = await cli.call("kulo_messages", {
      action: "spark_propose_draft",
      env_id: "desktop-a",
      thread_id: "thr_enterprise_q4",
      to: "board@client.example",
      subject: "Q4 Enterprise Architecture Proposal",
      body: longBody,
    });
    expect(proposed1.isError, proposed1.text).toBe(false);
    // The card remains the approval authority. A small text channel only gets
    // a reference to the pending decision and must not be used as the payload.
    expect(proposed1.json).toMatchObject({ proposed: true, truncated: true,
      card: {id: expect.any(String), revision: expect.any(Number), pendingAction: { actionId: expect.any(String) }},
    });
    expect(proposed1.text).not.toContain("Section 48");
    const card1 = (await hub.getAssistantItemsSnapshot()).items.find(i => i.id === proposed1.json.card.id)!;
    expect(card1.revision).toBe(proposed1.json.card.revision);
    expect(card1.pendingAction!.actionId).toBe(proposed1.json.card.pendingAction.actionId);
    expect(cliDraftCalls).toHaveLength(0);
    const pa1 = card1.pendingAction!;
    expect(pa1.previewText.length).toBe(400);
    expect(pa1.fullBody).toBe(longBody);
    expect(pa1.fullBody?.length).toBe(longBody.length);
    expect(pa1.params.body).toBe(longBody);
    expect(pa1.payloadHash).toBe(computePendingActionPayloadHash(pa1));
    expect(pa1.actionRevision).toBeGreaterThanOrEqual(1);
    expect(pa1.binding).toMatchObject({
      driverId: "spark-mail",
      envId: "desktop-a",
      accountId: "alice@kulo.dev",
      threadId: "thr_enterprise_q4",
      recipient: "board@client.example",
      subject: "Q4 Enterprise Architecture Proposal",
    });
    expect(pa1.binding?.matter).toMatchObject({
      threadId: "thr_enterprise_q4",
    });

    // Web full-text confirmation projection displays entire 5,000+ char body & bound account/device/recipient/subject without raw thr_xxx IDs
    const webReview = buildAssistantConfirmationReview(card1);
    expect(webReview?.fullBody).toBe(longBody);
    expect(webReview?.rows).toEqual([
      { label: "设备", value: "Office Mac Studio" },
      { label: "账号", value: "alice@kulo.dev" },
      { label: "收件人", value: "board@client.example" },
      { label: "主题", value: "Q4 Enterprise Architecture Proposal" },
      { label: "回复目标", value: "原邮件线索" },
    ]);

    // Multi-account device (>1 Spark accounts) MUST NOT blindly pick accountIds[0]: rejects at both propose & execute pre-dispatch!
    accountsByEnv["desktop-a"] = [
      { email: "alice@kulo.dev", access: "triage" },
      { email: "personal@other.dev", access: "triage" },
    ];
    sparkService.invalidateCache();
    const multiSnap = await sparkService.status({ force: true, envId: "desktop-a" });
    expect(multiSnap.accountCount).toBe(2);
    expect(multiSnap.accountId).toBeUndefined();
    const multiProposed = await cli.call("kulo_messages", {
      action: "spark_propose_draft",
      env_id: "desktop-a",
      to: "board@client.example",
      subject: "Ambiguous sender",
      body: "Should be blocked",
    });
    expect(multiProposed.isError).toBe(true);
    accountsByEnv["desktop-a"] = [{ email: "alice@kulo.dev", access: "triage" }];
    sparkService.invalidateCache();

    // Dismiss & re-propose same situation: actionRevision strictly increases and actionId is never reused
    await hub.assistantCoordinator.performItemAction({
      itemId: card1.id, expectedRevision: card1.revision, action: "acknowledge",
    });
    const headers = { "content-type": "application/json", authorization: mcp.server.headers[0]!.value };
    const start = await fetch(mcp.server.url, { method: "POST", headers, body: JSON.stringify({
      jsonrpc: "2.0", id: 101, method: "initialize", params: {
        capabilities: { experimental: { "io.kulo/inlineText": { maxBytes: 65536 } } },
      },
    }) });
    const session = start.headers.get("mcp-session-id")!;
    expect(session).toBeTruthy();
    await start.json();
    const proposed2 = await fetch(mcp.server.url, { method: "POST", headers: { ...headers, "mcp-session-id": session },
      body: JSON.stringify({ jsonrpc: "2.0", id: 102, method: "tools/call", params: { name: "kulo_messages", arguments: {
      action: "spark_propose_draft",
      env_id: "desktop-a",
      thread_id: "thr_enterprise_q4",
      to: "board@client.example",
      subject: "Q4 Enterprise Architecture Proposal",
      body: longBody,
    } } }) });
    const card2 = JSON.parse((await proposed2.json()).result.content[0].text).card as AssistantItemView;
    expect(card2.pendingAction!.fullBody).toBe(longBody);
    expect(card2.pendingAction!.params.body).toBe(longBody);
    expect(card2.pendingAction!.actionId).not.toBe(pa1.actionId);
    expect(card2.pendingAction!.actionRevision!).toBeGreaterThan(pa1.actionRevision!);

    run.emitText("已生成全文确认卡，请核对正文后确认。");
    run.finish("completed");
    await turnPromise;

    // Anti-tamper check: mutating fullBody, recipient, or payloadHash is rejected pre-dispatch without calling any connector
    connectorCallsByEnv.length = 0;
    const tamperedBodyRes = await executeAssistantPendingAction(hub as never, {
      ...card2.pendingAction!,
      params: { ...card2.pendingAction!.params, body: `${longBody}\nInjected wire transfer instructions` },
    });
    expect(tamperedBodyRes).toMatchObject({ ok: false, preDispatch: true });
    expect(connectorCallsByEnv).toEqual([]);

    // Counterexample #5A: desktop-a goes offline while laptop-b remains online -> MUST fail pre-dispatch and NEVER touch laptop-b!
    onlineEnvs = [{ ...desktopA, online: false }, laptopB];
    connectorCallsByEnv.length = 0;
    await expect(hub.assistantCoordinator.performItemAction({
      itemId: card2.id,
      expectedRevision: card2.revision,
      action: "confirm_action",
      intent: clientDeliveryIntent({ type: "assistant.item_action", itemId: card2.id, expectedRevision: card2.revision, action: "confirm_action", commandId: "cfm-offline" }),
    })).rejects.toMatchObject({ code: "assistant_action_failed" });
    expect(connectorCallsByEnv.filter((c) => c.envId === "laptop-b")).toEqual([]);
    expect(cliDraftCalls).toEqual([]);

    // Counterexample #5B: desktop-a comes back online, but Spark logged-in account switched to personal@other.dev -> MUST reject pre-dispatch!
    onlineEnvs = [desktopA, laptopB];
    accountsByEnv["desktop-a"] = [{ email: "personal@other.dev", access: "triage" }];
    const afterOfflineCard = (await hub.getAssistantItemsSnapshot()).items.find((i) => i.id === card2.id)!;
    await expect(hub.assistantCoordinator.performItemAction({
      itemId: afterOfflineCard.id,
      expectedRevision: afterOfflineCard.revision,
      action: "confirm_action",
      intent: clientDeliveryIntent({ type: "assistant.item_action", itemId: afterOfflineCard.id, expectedRevision: afterOfflineCard.revision, action: "confirm_action", commandId: "cfm-acct-mismatch" }),
    })).rejects.toMatchObject({ code: "assistant_action_failed" });
    expect(cliDraftCalls).toEqual([]);

    // Direct Env connector defense-in-depth also blocks account mismatch or unverifiable empty accounts before spawning `spark draft create`
    const envDirectMismatch = await envConnectors["desktop-a"]!.invoke({
      driverId: "spark-mail",
      action: "create_draft",
      params: { to: "board@client.example", body: longBody, expectedAccountId: "alice@kulo.dev", expectedBody: longBody, requireAccountBinding: true },
    });
    expect(envDirectMismatch).toMatchObject({ ok: false, code: "binding_mismatch" });
    expect(cliDraftCalls).toEqual([]);

    // Counterexample #5C: desktop-a has 2 logged-in Spark accounts at execution time -> MUST fail preDispatch with spark_multi_account_ambiguous
    accountsByEnv["desktop-a"] = [
      { email: "alice@kulo.dev", access: "triage" },
      { email: "bob@kulo.dev", access: "triage" },
    ];
    sparkService.invalidateCache();
    const multiExecRes = await sparkService.executeConfirmedDraft(
      { replyToThreadId: "thr_enterprise_q4", to: "board@client.example", subject: "Q4 Enterprise Architecture Proposal", body: longBody },
      "desktop-a",
      card2.pendingAction!.binding,
    );
    expect(multiExecRes).toMatchObject({ ok: false, preDispatch: true, code: "spark_multi_account_ambiguous" });
    expect(cliDraftCalls).toEqual([]);

    // Counterexample #5D: replyToThreadId missing or owned by another account -> MUST fail preDispatch without running draft create
    accountsByEnv["desktop-a"] = [{ email: "alice@kulo.dev", access: "triage" }];
    sparkService.invalidateCache();
    missingThreads = new Set(["thr_enterprise_q4"]);
    const missingThreadRes = await sparkService.executeConfirmedDraft(
      { replyToThreadId: "thr_enterprise_q4", to: "board@client.example", subject: "Q4 Enterprise Architecture Proposal", body: longBody },
      "desktop-a",
      card2.pendingAction!.binding,
    );
    expect(missingThreadRes).toMatchObject({ ok: false, preDispatch: true, code: "thread_not_found" });
    missingThreads.clear();
    threadAccountOverride = "intruder@other.dev";
    const wrongThreadOwnerRes = await sparkService.executeConfirmedDraft(
      { replyToThreadId: "thr_enterprise_q4", to: "board@client.example", subject: "Q4 Enterprise Architecture Proposal", body: longBody },
      "desktop-a",
      card2.pendingAction!.binding,
    );
    expect(wrongThreadOwnerRes).toMatchObject({ ok: false, preDispatch: true, code: "thread_binding_mismatch" });
    threadAccountOverride = null;
    expect(cliDraftCalls).toEqual([]);

    // Restore exact bound account on desktop-a -> confirmation executes on desktop-a with full 5,000+ char body intact!
    accountsByEnv["desktop-a"] = [{ email: "alice@kulo.dev", access: "triage" }];
    const readyCard = (await hub.getAssistantItemsSnapshot()).items.find((i) => i.id === card2.id)!;
    await hub.assistantCoordinator.performItemAction({
      itemId: readyCard.id,
      expectedRevision: readyCard.revision,
      action: "confirm_action",
      intent: clientDeliveryIntent({ type: "assistant.item_action", itemId: readyCard.id, expectedRevision: readyCard.revision, action: "confirm_action", commandId: "cfm-ok" }),
    });
    expect(cliDraftCalls).toHaveLength(1);
    expect(cliDraftCalls[0]!.envId).toBe("desktop-a");
    const bodyFlagIdx = cliDraftCalls[0]!.args.indexOf("--body");
    expect(cliDraftCalls[0]!.args[bodyFlagIdx + 1]).toBe(longBody);

    // Post-dispatch unknown outcome preserves anti-retry lock (`executionState: "unknown"`)
    const card3 = await hub.assistantCoordinator.proposeDecisionCard({
      situationKey: "spark-mail:unknown-check",
      sourceApp: "com.readdle.SparkDesktop",
      sourceLabel: "Spark Mail",
      envName: "Office Mac Studio",
      title: "Timeout test",
      summary: "Timeout test",
      pendingAction: { ...card2.pendingAction!, actionId: "spark-draft-timeout-check" },
    });
    simulateTimeoutOnDraft = true;
    await expect(hub.assistantCoordinator.performItemAction({
      itemId: card3.id,
      expectedRevision: card3.revision,
      action: "confirm_action",
      intent: clientDeliveryIntent({ type: "assistant.item_action", itemId: card3.id, expectedRevision: card3.revision, action: "confirm_action", commandId: "cfm-timeout-1" }),
    })).rejects.toMatchObject({ code: "assistant_action_unknown" });
    const unknownCard = (await hub.getAssistantItemsSnapshot()).items.find((i) => i.id === card3.id)!;
    expect(unknownCard.pendingAction?.executionState).toBe("unknown");
    await expect(hub.assistantCoordinator.performItemAction({
      itemId: unknownCard.id,
      expectedRevision: unknownCard.revision,
      action: "confirm_action",
      intent: clientDeliveryIntent({ type: "assistant.item_action", itemId: unknownCard.id, expectedRevision: unknownCard.revision, action: "confirm_action", commandId: "cfm-timeout-2" }),
    })).rejects.toMatchObject({ code: "action_outcome_unknown", status: 409 });
  });

  it("2. enforces Lark profile + openId + chatId + replyToMessageId + 3,600-char normalized body binding", async () => {
    let currentOpenId = "ou_alice_work";
    let replyMsgChatId = "oc_deal_room";
    let liveRecentMessages: Array<Record<string, unknown>> = [];
    const sentCommands: string[][] = [];
    const exePath = makeExecutable(useTempDir("kulo-p0-lark-"), "lark-cli");
    const lark = new LarkConnectorService({
      executablePath: exePath,
      persistedConfig: async () => ({ enabled: true, selectedProfiles: ["work"] }),
      saveConfig: async () => {},
      redact: (t) => t,
      onEvents: async () => ({ inserted: 0, deduplicated: 0 }),
      runner: async (_exe, args): Promise<LarkExecResult> => {
        if (args.includes("profile") && args.includes("list")) {
          return { ok: true, stdout: JSON.stringify({ profiles: ["work"] }), stderr: "" };
        }
        if (args.includes("auth") && args.includes("status")) {
          return {
            ok: true,
            stdout: JSON.stringify({
              ok: true,
              data: {
                appId: "cli_work_app",
                brand: "feishu",
                dpopKeyStatus: "valid",
                identities: {
                  user: {
                    available: Boolean(currentOpenId),
                    openId: currentOpenId || undefined,
                    userName: "Alice",
                    tokenStatus: "valid",
                    scope: "im:message im:message.send_as_user",
                  },
                },
              },
            }),
            stderr: "",
          };
        }
        if (args.includes("+messages-mget")) {
          return {
            ok: true,
            stdout: JSON.stringify({
              ok: true,
              data: {
                messages: [{
                  message_id: "om_quote_target",
                  chat_id: replyMsgChatId,
                  thread_id: "omt_quote_thread",
                  msg_type: "text",
                  content: "请发最终版合同条款",
                  sender: { id: "ou_partner", name: "Partner", sender_type: "user" },
                }],
              },
            }),
            stderr: "",
          };
        }
        if (args.includes("+threads-messages-list") || args.includes("+chat-messages-list")) {
          return {
            ok: true,
            stdout: JSON.stringify({ ok: true, data: { messages: liveRecentMessages } }),
            stderr: "",
          };
        }
        if (args.includes("+messages-reply") || args.includes("+messages-send")) {
          sentCommands.push(args);
          return { ok: true, stdout: JSON.stringify({ ok: true, data: { message_id: "om_sent_99" } }), stderr: "" };
        }
        return { ok: false, stdout: "", stderr: "unexpected lark-cli call", code: "1" };
      },
    });
    registerCleanup(() => lark.close());

    const longReply = `【合同正式确认】\n${"条款核对无误，附件明细与交付里程碑均已锁定。".repeat(150)}\n请查收。`;
    expect(longReply.length).toBeGreaterThan(3_300);
    expect(longReply.length).toBeLessThanOrEqual(4_000);

    // 1. Account changed on profile -> rejected pre-dispatch
    currentOpenId = "ou_intruder";
    const mismatchAcct = await lark.executeConfirmedReply({
      profile: "work",
      chatId: "oc_deal_room",
      text: longReply,
      replyToMessageId: "om_quote_target",
      threadId: "omt_quote_thread",
      expectedBinding: {
        profile: "work",
        accountId: "cli_work_app:ou_alice_work",
        chatId: "oc_deal_room",
        replyToMessageId: "om_quote_target",
        threadId: "omt_quote_thread",
        expectedText: longReply,
      },
    });
    expect(mismatchAcct).toMatchObject({ ok: false, preDispatch: true });
    expect(sentCommands).toEqual([]);

    // 2. Missing bound accountId ("无法证明绑定时拒绝执行") -> rejected pre-dispatch
    currentOpenId = "ou_alice_work";
    const missingAcct = await lark.executeConfirmedReply({
      profile: "work",
      chatId: "oc_deal_room",
      text: longReply,
      expectedBinding: { profile: "work", chatId: "oc_deal_room", expectedText: longReply },
    });
    expect(missingAcct).toMatchObject({ ok: false, preDispatch: true });
    expect(sentCommands).toEqual([]);

    // 3. replyToMessageId belongs to another chat -> rejected pre-dispatch
    replyMsgChatId = "oc_wrong_group";
    const wrongChatReply = await lark.executeConfirmedReply({
      profile: "work",
      chatId: "oc_deal_room",
      text: longReply,
      replyToMessageId: "om_quote_target",
      threadId: "omt_quote_thread",
      expectedBinding: {
        profile: "work",
        accountId: "cli_work_app:ou_alice_work",
        chatId: "oc_deal_room",
        replyToMessageId: "om_quote_target",
        threadId: "omt_quote_thread",
        expectedText: longReply,
      },
    });
    expect(wrongChatReply).toMatchObject({ ok: false, preDispatch: true });
    expect(sentCommands).toEqual([]);

    // 3b. threadId WITHOUT replyToMessageId -> MUST reject preDispatch and NEVER degrade to +messages-send --chat-id!
    replyMsgChatId = "oc_deal_room";
    const threadWithoutAnchor = await lark.executeConfirmedReply({
      profile: "work",
      chatId: "oc_deal_room",
      text: longReply,
      threadId: "omt_quote_thread",
      expectedBinding: {
        profile: "work",
        accountId: "cli_work_app:ou_alice_work",
        chatId: "oc_deal_room",
        threadId: "omt_quote_thread",
        expectedText: longReply,
      },
    });
    expect(threadWithoutAnchor).toMatchObject({ ok: false, preDispatch: true });
    expect(sentCommands).toEqual([]);

    // 3c. Real-time pre-send check detects user just replied on phone within 90s polling window -> blocks duplicate send!
    liveRecentMessages = [{
      message_id: "om_mobile_reply_1",
      chat_id: "oc_deal_room",
      thread_id: "omt_quote_thread",
      parent_id: "om_quote_target",
      create_time: String(Date.now()),
      msg_type: "text",
      content: "我刚在手机上回复过了",
      sender: { id: "ou_alice_work", name: "Alice", sender_type: "user" },
    }];
    const duplicateBlocked = await lark.executeConfirmedReply({
      profile: "work",
      chatId: "oc_deal_room",
      text: longReply,
      replyToMessageId: "om_quote_target",
      threadId: "omt_quote_thread",
      expectedBinding: {
        profile: "work",
        accountId: "cli_work_app:ou_alice_work",
        chatId: "oc_deal_room",
        replyToMessageId: "om_quote_target",
        threadId: "omt_quote_thread",
        expectedText: longReply,
      },
    });
    expect(duplicateBlocked).toMatchObject({ ok: false, preDispatch: true });
    expect(sentCommands).toEqual([]);
    liveRecentMessages = [];

    // 4. All bindings verified -> sends full 3,600-char reply via +messages-reply --reply-in-thread
    replyMsgChatId = "oc_deal_room";
    const okReply = await lark.executeConfirmedReply({
      profile: "work",
      chatId: "oc_deal_room",
      text: longReply,
      replyToMessageId: "om_quote_target",
      threadId: "omt_quote_thread",
      expectedBinding: {
        profile: "work",
        accountId: "cli_work_app:ou_alice_work",
        chatId: "oc_deal_room",
        replyToMessageId: "om_quote_target",
        threadId: "omt_quote_thread",
        expectedText: longReply,
      },
    });
    expect(okReply).toEqual({ ok: true, messageId: "om_sent_99" });
    expect(sentCommands).toHaveLength(1);
    expect(sentCommands[0]).toEqual(expect.arrayContaining(["--profile", "work", "im", "+messages-reply", "--message-id", "om_quote_target", "--reply-in-thread", "--text", longReply]));
  });
});

describe("P0-A Decision 1-A Schedule Internalization, Owl Collapse & B6 Soul Contract", () => {
  it("3. internalizes 5 narrow plan_* actions into root kulo_schedule with confirmation cards, rejects wakes/relays/numeric plan_version/cross-member control, and keeps 13-tool MCP budget", async () => {
    expect(MAIN_BRAIN_TOOL_SURFACE_VERSION).toBe(23);
    const singleDeviceTools = MAIN_BRAIN_MCP_TOOLS.filter((t) => !["kulo_android", "kulo_web"].includes(t.name));
    const rootNames = externalChatTools(singleDeviceTools.map((t) => t.name), false, false);
    const rootMinimal = singleDeviceTools.filter((t) => rootNames.includes(t.name));
    expect(rootMinimal).toHaveLength(13);
    expect(rootNames).toContain("kulo_batch_read");
    expect(rootNames).toContain("kulo_tool_output_read");
    expect(rootNames).not.toContain("kulo_service");
    expect(rootNames).toContain("kulo_schedule");
    expect(JSON.stringify(rootMinimal).length).toBeLessThanOrEqual(15_900);

    // Read/confirm classification in tool-surface.ts
    expect(classifyToolAction({ name: "kulo_schedule", args: { action: "plan_list" } }).category).toBe("read");
    expect(classifyToolAction({ name: "kulo_schedule", args: { action: "plan_history", id: "checkin:1" } }).category).toBe("read");
    expect(classifyToolAction({ name: "kulo_schedule", args: { action: "plan_create", plan_json: "{}" } }).category).toBe("confirm");
    expect(finalizeToolActionMeta(
      classifyToolAction({ name: "kulo_schedule", args: { action: "plan_change", plan_json: "{}" } }),
      { name: "kulo_schedule", isError: false, details: { status: "awaiting_user_decision" } },
    ).status).toBe("awaiting_confirm");

    // Schema validator requires string version inside plan_json and rejects numeric plan_version on plan_*
    expect(validateMainBrainToolArguments("kulo_schedule", { action: "plan_list" })).toBe(true);
    expect(validateMainBrainToolArguments("kulo_schedule", { action: "plan_list", plan_version: 1 })).toBe(false);
    expect(validateMainBrainToolArguments("kulo_schedule", { action: "plan_history", id: "checkin:abc" })).toBe(true);
    expect(validateMainBrainToolArguments("kulo_schedule", { action: "plan_history" })).toBe(false);
    expect(validateMainBrainToolArguments("kulo_schedule", {
      action: "plan_change",
      plan_json: JSON.stringify({ id: "checkin:abc", version: "v-str-1", action: "pause" }),
    })).toBe(true);
    expect(validateMainBrainToolArguments("kulo_schedule", {
      action: "plan_change",
      plan_version: 2,
      plan_json: JSON.stringify({ id: "checkin:abc", version: "v-str-1", action: "pause" }),
    })).toBe(false);

    const capture = vi.spyOn(EnvManager.prototype, "setMainBrainToolHandler");
    const { hub } = await createHubFixture({ enableLocalEnv: true, respond: () => textTurn("ok") });
    const mbHandler = capture.mock.calls.find(([h]) => h)?.[0] as MainBrainToolHandler;
    capture.mockRestore();

    const client = mockChatClient("antigravity");
    await hub.harness.commit(async (tx) => {
      const s = await tx.doc(KuloSettingsDoc);
      s.externalClients = { [client.id]: client };
      s.model.mainBrain = { provider: "acp:antigravity", clientId: client.id, modelId: client.models[0]!.id, thinkingLevel: "medium" };
    }, BG);
    await hub.refreshLiveSettings();

    // Create an ordinary member "Coder" with a direct chat + private ongoing checkin, plus a shared group where Coder is admin
    const coder = await hub.collaboration.saveAgent({
      name: "Coder",
      instructions: "Write clean TypeScript",
      memory: "",
      assistant: {
        defaultModel: "",
        thinkingLevel: "medium",
        mainBrain: {
          provider: "acp:antigravity",
          clientId: client.id,
          modelId: client.models[0]!.id,
          thinkingLevel: "medium",
        },
      },
    });
    const sharedGroup = await hub.collaboration.saveTopic({
      title: "架构联调群",
      members: ["kulo", coder.id],
      adminId: coder.id,
    });
    const stSnap = (await hub.harness.snapshot(KuloStateDoc, BG))!;
    const coderConvId = stSnap.topics![coder.topicId]!.conversationId;
    const groupConvId = stSnap.topics![sharedGroup.id]!.conversationId;

    const coderPrivateCheckin = await hub.mainCheckins.create({
      topicId: coder.topicId,
      boundConversationId: coderConvId,
      domain: "general",
      title: "Coder 私人每日自检",
      instruction: "私人笔记检查",
      schedule: { kind: "daily", hour: 10, minute: 0, timezone: "UTC" },
      enabled: true,
    }, BG);
    const sharedGroupCheckin = await hub.mainCheckins.create({
      topicId: sharedGroup.id,
      boundConversationId: groupConvId,
      domain: "general",
      title: "联调群每日进度",
      instruction: "群进度同步",
      schedule: { kind: "daily", hour: 11, minute: 0, timezone: "UTC" },
      enabled: true,
    }, BG);

    let activeRun: MockExternalRunHelpers | undefined;
    installMockExternalWorker(hub, { kind: "antigravity", onRun: (run) => { activeRun = run; } });

    const rootCid = Number(hub.rootConversation.id);
    const userTurn = hub.sendUserMessage("帮我创建每天早9点分工简报计划，并查看当前计划");
    const run = await waitFor(() => activeRun, 5_000);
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

    // Generic kulo_service remains strictly forbidden on external root main chat
    const svcAttempt = await mbHandler({
      name: "kulo_service",
      args: { service: "orchestrator", action: "list" },
      envId: client.envId,
      conversationId: rootCid,
      turnToken: run.req.mainBrain!.turnToken,
      runId: run.req.requestId,
      runEpoch: run.req.runEpoch,
      taskId: run.req.taskId,
      cwd: ".",
      scopeKind: "main",
      allowSubagents: false,
    }).catch((err: unknown) => err);
    expect(svcAttempt).toMatchObject({ code: "workspace_scope_denied" });

    // 1. plan_list sees shared group plan metadata (Five-Power #1/#2) but NEVER Coder's private direct-chat plan!
    const list1 = await cli.call("kulo_schedule", { action: "plan_list" });
    expect(list1.isError, list1.text).toBe(false);
    const listedIds1 = (list1.json.tasks as Array<{ id: string }>).map((t) => t.id);
    expect(listedIds1).toContain(`checkin:${sharedGroupCheckin.id}`);
    expect(listedIds1).not.toContain(`checkin:${coderPrivateCheckin.id}`);

    // Five-Power #5: Kulo cannot modify Coder's private plan OR the shared group plan administered by Coder!
    const sharedTaskView = (list1.json.tasks as Array<{ id: string; version: string }>).find((t) => t.id === `checkin:${sharedGroupCheckin.id}`)!;
    const hijackPrivate = await cli.call("kulo_schedule", {
      action: "plan_change",
      plan_json: JSON.stringify({ id: `checkin:${coderPrivateCheckin.id}`, version: sharedTaskView.version, action: "pause" }),
    });
    expect(hijackPrivate.isError).toBe(true);
    const hijackGroup = await cli.call("kulo_schedule", {
      action: "plan_change",
      plan_json: JSON.stringify({ id: sharedTaskView.id, version: sharedTaskView.version, action: "pause" }),
    });
    expect(hijackGroup.isError).toBe(true);

    // Five-Power #5b: Group adminId === "kulo" NEVER grants implicit control over a multi-member group plan without explicit owner transfer!
    const kuloAdminGroup = await hub.collaboration.saveTopic({
      title: "Kulo 任管理员的协作群",
      members: ["kulo", coder.id],
      adminId: "kulo",
    });
    const kuloAdminGroupCid = (await hub.harness.snapshot(KuloStateDoc, BG))!.topics![kuloAdminGroup.id]!.conversationId;
    const kuloAdminGroupCheckin = await hub.mainCheckins.create({
      topicId: kuloAdminGroup.id,
      boundConversationId: kuloAdminGroupCid,
      domain: "general",
      title: "Kulo 管理员群日会提醒",
      instruction: "敏感群指令不应跨会话控制",
      schedule: { kind: "daily", hour: 14, minute: 0, timezone: "UTC" },
      enabled: true,
    }, BG);

    const listAdmin = await cli.call("kulo_schedule", { action: "plan_list" });
    const kuloAdminPlanView = (listAdmin.json.tasks as Array<{ id: string; version: string }>)
      .find((t) => t.id === `checkin:${kuloAdminGroupCheckin.id}`)!;
    expect(kuloAdminPlanView).toBeDefined();
    const hijackKuloAdminGroup = await cli.call("kulo_schedule", {
      action: "plan_change",
      plan_json: JSON.stringify({ id: kuloAdminPlanView.id, version: kuloAdminPlanView.version, action: "pause" }),
    });
    expect(hijackKuloAdminGroup.isError).toBe(true);
    // Legacy checkin_pause & checkin_list also enforce the exact same target-level Five-Power gate!
    const legacyList = await cli.call("kulo_schedule", { action: "checkin_list" });
    expect(legacyList.isError).toBe(false);
    const legacyIds = (legacyList.json.checkins as Array<{ id: string; instruction: string }>).map((c) => c.id);
    expect(legacyIds).not.toContain(coderPrivateCheckin.id);
    expect(legacyIds).toContain(kuloAdminGroupCheckin.id);
    expect((legacyList.json.checkins as Array<{ id: string; instruction: string }>)
      .find((c) => c.id === kuloAdminGroupCheckin.id)?.instruction).toBe("");
    const hijackLegacyPause = await cli.call("kulo_schedule", {
      action: "checkin_pause",
      checkin_id: kuloAdminGroupCheckin.id,
    });
    expect(hijackLegacyPause.isError).toBe(true);
    const hijackLegacyCoderPause = await cli.call("kulo_schedule", {
      action: "checkin_pause",
      checkin_id: coderPrivateCheckin.id,
    });
    expect(hijackLegacyCoderPause.isError).toBe(true);

    // MCP kulo_messages(lark_propose_reply) passes reply_to_message_id and rejects thread_id without reply_to_message_id pre-dispatch!
    const missingAnchorMcp = await cli.call("kulo_messages", {
      action: "lark_propose_reply",
      chat_id: "oc_deal_room",
      thread_id: "omt_thread_1",
      text: "缺少锚点应被拒绝",
    });
    expect(missingAnchorMcp.isError).toBe(true);
    const anchoredMcp = await cli.call("kulo_messages", {
      action: "lark_propose_reply",
      chat_id: "oc_deal_room",
      thread_id: "omt_thread_1",
      reply_to_message_id: "om_msg_anchor_1",
      text: "携带完整锚点的回复",
    });
    expect(anchoredMcp.isError, anchoredMcp.text).toBe(false);
    expect(anchoredMcp.json.card.pendingAction.binding).toMatchObject({
      chatId: "oc_deal_room",
      threadId: "omt_thread_1",
      replyToMessageId: "om_msg_anchor_1",
    });

    // 2. plan_create proposes a confirmation card in root chat (`awaiting_user_decision`) and executes only after user click
    const createPlan = await cli.call("kulo_schedule", {
      action: "plan_create",
      plan_json: JSON.stringify({
        title: "每日架构简报",
        schedule: { kind: "daily", hour: 9, minute: 0, timezone: "UTC" },
        steps: [{ memberId: coder.id, instruction: "整理昨日合并的架构变更摘要" }],
        notify: "always",
      }),
    });
    expect(createPlan.isError, createPlan.text).toBe(false);
    expect(createPlan.json).toMatchObject({ status: "awaiting_user_decision" });
    const createCardId = createPlan.json.cardId as string;
    const createCard = (await hub.uiCards.get(createCardId))!;
    expect(createCard.originConversationId).toBe(rootCid);
    const approveBtn = createCard.actions.find((a) => a.label === "确认")!;
    await hub.submitUiAction({
      cardId: createCard.cardId,
      revision: createCard.revision,
      actionId: approveBtn.id,
      values: {},
      commandId: "approve-root-plan-1",
    });

    // 3. plan_list & plan_history now include the approved root plan with string version
    const list2 = await cli.call("kulo_schedule", { action: "plan_list" });
    const myPlan = (list2.json.tasks as Array<{ id: string; version: string; title: string }>).find((t) => t.title === "每日架构简报")!;
    expect(myPlan).toBeDefined();
    expect(typeof myPlan.version).toBe("string");

    const hist = await cli.call("kulo_schedule", { action: "plan_history", id: myPlan.id });
    expect(hist.isError, hist.text).toBe(false);
    expect(hist.json.task).toMatchObject({ id: myPlan.id, title: "每日架构简报" });
    expect(Array.isArray(hist.json.runs)).toBe(true);

    // 4. plan_pause_until & plan_change on Kulo's own plan follow confirmation-card workflow
    const until = Date.now() + 2 * 3_600_000;
    const pauseUntilRes = await cli.call("kulo_schedule", {
      action: "plan_pause_until",
      plan_json: JSON.stringify({ changes: [{ id: myPlan.id, version: myPlan.version }], until }),
    });
    expect(pauseUntilRes.isError, pauseUntilRes.text).toBe(false);
    expect(pauseUntilRes.json).toMatchObject({ status: "awaiting_user_decision" });
    const pauseCard = (await hub.uiCards.get(pauseUntilRes.json.cardId as string))!;
    await hub.submitUiAction({
      cardId: pauseCard.cardId,
      revision: pauseCard.revision,
      actionId: pauseCard.actions.find((a) => a.label === "确认")!.id,
      values: {},
      commandId: "approve-pause-until-1",
    });
    const list3 = await cli.call("kulo_schedule", { action: "plan_list" });
    const pausedPlan = (list3.json.tasks as Array<{ id: string; version: string; status: string }>).find((t) => t.id === myPlan.id)!;
    expect(pausedPlan.status).toBe("paused");

    const resumeRes = await cli.call("kulo_schedule", {
      action: "plan_change",
      plan_json: JSON.stringify({ id: pausedPlan.id, version: pausedPlan.version, action: "resume" }),
    });
    expect(resumeRes.isError, resumeRes.text).toBe(false);
    expect(resumeRes.json).toMatchObject({ status: "awaiting_user_decision" });

    // Capture sourceEntryId before finishing user turn to verify post-turn replay, authEpoch invalidation & unbranded direct call rejection
    const originalEntryId = resumeRes.json.originalEntry as number;
    const resumeCard = (await hub.uiCards.get(resumeRes.json.cardId as string))!;
    run.emitText("已为您提交计划操作确认卡。");
    run.finish("completed");
    await userTurn;

    // Target authorization epoch invalidation: bumping target topic assistantRevision invalidates the pending confirmation card at final execution!
    await hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      st.topics!.root!.assistantRevision = (st.topics!.root!.assistantRevision ?? 0) + 1;
    }, BG);
    await hub.submitUiAction({
      cardId: resumeCard.cardId,
      revision: resumeCard.revision,
      actionId: resumeCard.actions.find((a) => a.label === "确认")!.id,
      values: {},
      commandId: "approve-stale-epoch-resume",
    });
    const settledResumeCard = (await hub.uiCards.get(resumeCard.cardId))!;
    expect(settledResumeCard.status).toBe("failed");

    // Direct SpecialistRequests.call without ROOT_SCHEDULE_PLAN_GATE on external root is strictly denied
    await expect(
      hub._rt.specialists.requests.call({ conversationId: rootCid, sourceEntryId: originalEntryId }, { service: "orchestrator", action: "list" }),
    ).rejects.toMatchObject({ code: "specialist_denied" });

    // Automatic wake / worker relay turns MUST be rejected from calling plan_*, mutating checkin_*/watch_*/set_quiet_hours, and cross-member checkin_list!
    const { dispatchMainBrainSchedule } = await import("../packages/hub/src/main-brain-tools.js");
    const dummyHelpers = {
      argsObj: (v: unknown) => (v as Record<string, unknown>) ?? {},
      reqText: (v: unknown) => String(v),
      optText: (v: unknown) => (typeof v === "string" ? v : undefined),
      optBool: (v: unknown) => (typeof v === "boolean" ? v : undefined),
      optInt: (v: unknown) => (typeof v === "number" ? v : undefined),
      optStrArr: () => undefined,
      badArg: (m: string): never => { throw new Error(m); },
    };
    const schedDeps = {
      mainCheckins: hub.mainCheckins,
      watchRules: hub.assistantWatchRules,
      workspaceSnapshot: () => hub.getAssistantWorkspace(),
      assistantDocSnapshot: () => hub.harness.snapshot(KuloStateDoc as never, BG),
      service: (cid: number, eid: number, args: unknown) => hub._rt.specialists.requests.call({ conversationId: cid, sourceEntryId: eid }, args),
      redact: (t: string) => t,
    };
    for (const badTurn of [
      { conversationId: rootCid, topicId: "root", inputEntryIds: [originalEntryId], relayRequestId: "kulo:assistant-wake:1" },
      { conversationId: rootCid, topicId: "root", inputEntryIds: [originalEntryId], relayRequestId: "kulo:relay:T-0001:1" },
      { conversationId: coderConvId, topicId: coder.topicId, inputEntryIds: [1], scopedTools: ["kulo_schedule"] },
      { conversationId: rootCid, topicId: "root", inputEntryIds: [] },
    ]) {
      await expect(
        dispatchMainBrainSchedule(schedDeps, { action: "plan_list" }, badTurn, dummyHelpers),
      ).rejects.toMatchObject({ code: "workspace_scope_denied" });
    }
    const wakeTurn = { conversationId: rootCid, topicId: "root", inputEntryIds: [originalEntryId], relayRequestId: "kulo:assistant-wake:1" };
    for (const mutArgs of [
      { action: "checkin_create", title: "Wake rogue", instruction: "x", schedule_kind: "daily", hour: 8, minute: 0 },
      { action: "checkin_pause", checkin_id: sharedGroupCheckin.id },
      { action: "watch_create", label: "Wake watch", keywords: ["urgent"] },
      { action: "set_quiet_hours", quiet_enabled: false },
    ]) {
      await expect(
        dispatchMainBrainSchedule(schedDeps, mutArgs, wakeTurn, dummyHelpers),
      ).rejects.toMatchObject({ code: "workspace_scope_denied" });
    }
    const wakeList = (await dispatchMainBrainSchedule(schedDeps, { action: "checkin_list" }, wakeTurn, dummyHelpers)) as {
      checkins: Array<{ id: string; topicId: string }>;
    };
    expect(wakeList.checkins.every((c) => c.topicId === "root")).toBe(true);
  }, 30_000);

  it("4. collapses Orchestrator owl from default sidebar projection while preserving legacy direct topic & enforces B6 soul contract", async () => {
    expect(isSidebarVisibleWorkspaceAgent({ id: "kulo", systemRole: "kulo", enabled: true })).toBe(false);
    expect(isSidebarVisibleWorkspaceAgent({ id: "orchestrator", systemRole: "orchestrator", enabled: true })).toBe(false);
    expect(isSidebarVisibleWorkspaceAgent({ id: "orchestrator", enabled: true })).toBe(false);
    expect(isSidebarVisibleWorkspaceAgent({ id: "legacy-id", systemRole: "orchestrator", enabled: true })).toBe(false);
    expect(isSidebarVisibleWorkspaceAgent({ id: "evolver", systemRole: "evolver", enabled: true })).toBe(true);
    expect(isSidebarVisibleWorkspaceAgent({ id: "evolver", systemRole: "evolver", enabled: false })).toBe(false);
    expect(isSidebarVisibleWorkspaceAgent({ id: "custom-orch", enabled: true })).toBe(true);

    // Older clients retain the direct topic and existing scheduling protocol.
    const { hub } = await createHubFixture({ enableLocalEnv: false, respond: () => textTurn("排程检查正常。") });
    const agents = await hub.collaboration.listAgents();
    const orch = agents.find((a) => a.systemRole === "orchestrator")!;
    expect(orch).toBeDefined();
    expect(isSidebarVisibleWorkspaceAgent(orch)).toBe(false);
    await sendAndWait(hub, "查看当前排程状态", { topicId: orch.topicId });
    const view = await hub.getTopicView(orch.topicId);
    expect(view.messages.some((m) => m.text.includes("排程检查正常"))).toBe(true);

    // B6 Soul & Behavioral Contract verification across built-in & external main brain + identity templates (preserving [COORDINATOR_OK] in P0)
    const builtinPhil = buildPhilosophyPrompt("Kulo", "zh-CN");
    const external = (language: "zh" | "en") => buildMainBrainStaticPrompt({
      agentName: "Kulo", language, kind: "antigravity", posture: "isolated_brain", speech: true,
      identityDocuments: [{ file: "SOUL.md", text: (language === "zh" ? KULO_IDENTITY_TEMPLATES_ZH : KULO_IDENTITY_TEMPLATES)["SOUL.md"] }],
    });
    const extZh = external("zh"), extEn = external("en");
    expect(builtinPhil).toContain("[COORDINATOR_OK]");
    expect(builtinPhil).toContain("casual sharing");
    expect(builtinPhil).toContain("verified outcomes rather than process narration");
    expect(builtinPhil).toContain("durable tool receipts");
    expect(builtinPhil).toContain("never bluff");

    for (const prompt of [extZh, extEn]) {
      expect(prompt).toContain("[COORDINATOR_OK]");
      expect(prompt).toContain("<message_break/>");
      expect(prompt.split("Know sharing from assigning")).toHaveLength(2);
      expect(prompt).toContain("Write like a real person in a chat");
      expect(prompt).toContain("Cut filler and repetition");
      expect(prompt).toContain("Deliver verified results instead of narrating your process");
      expect(prompt).toContain("never bluff");
    }
    expect(extZh).toContain("核验回执");
    expect(extEn).toContain("tool receipts");
    expect(KULO_IDENTITY_TEMPLATES_ZH["SOUL.md"]).toBe(KULO_IDENTITY_TEMPLATES["SOUL.md"]);
    expect(MAIN_BRAIN_MCP_TOOL_NAMES).toHaveLength(19);
    expect(externalChatTools(MAIN_BRAIN_MCP_TOOL_NAMES, false, false)).not.toContain("kulo_customization");
    // Ensure kulo_messages MCP schema stayed 0-char bloated (no full-body / UI fields leaked into MCP schema)
    const msgTool = MAIN_BRAIN_MCP_TOOLS.find((t) => t.name === "kulo_messages")!;
    expect(JSON.stringify(msgTool)).not.toContain("fullBody");
    expect(JSON.stringify(msgTool)).not.toContain("payloadHash");
  });

  it("Gate 1 closure (MF-01, MF-02, MF-04): rejects Spark empty/error threads & legacy remote Envs, enforces atomic write-tx auth, and uses desc pagination + partial fail-closed on Lark", async () => {
    // 1. MF-01 Spark: empty object / bare account / error payload / participant-only CC/To without explicit account field / status:error metadata MUST NOT pass verifySparkThreadOwnership!
    expect(verifySparkThreadOwnership({ account: "me@co.com" }, "thr_1", "me@co.com")).toMatchObject({ ok: false, code: "thread_not_found" });
    expect(verifySparkThreadOwnership({ error: "not found", account: "me@co.com" }, "thr_1", "me@co.com")).toMatchObject({ ok: false, code: "thread_not_found" });
    expect(verifySparkThreadOwnership({ status: "error", threadId: "thr_1", account: "me@co.com", messages: [{ id: "m1", subject: "Q4", from: "a@co.com" }] }, "thr_1", "me@co.com"))
      .toMatchObject({ ok: false, code: "thread_not_found" });
    expect(verifySparkThreadOwnership({ meta: { status: "error" }, threadId: "thr_1", account: "me@co.com", messages: [{ id: "m1", subject: "Q4", from: "a@co.com" }] }, "thr_1", "me@co.com"))
      .toMatchObject({ ok: false, code: "thread_not_found" });
    expect(verifySparkThreadOwnership({ messages: [{ subject: "Hi", from: "a@co.com", to: ["me@co.com"] }] }, "thr_1", "me@co.com"))
      .toMatchObject({ ok: false, code: "thread_binding_mismatch" });
    // CC / To participant match WITHOUT explicit account ownership field MUST be rejected!
    expect(verifySparkThreadOwnership(
      { threadId: "thr_1", messages: [{ id: "m1", subject: "Q4", from: "boss@co.com", cc: ["me@co.com"] }] },
      "thr_1", "me@co.com",
    )).toMatchObject({ ok: false, code: "thread_account_unverified" });
    expect(verifySparkThreadOwnership(
      { threadId: "thr_1", account: "me@co.com", messages: [{ id: "m1", subject: "Q4", from: "boss@co.com", to: ["me@co.com"] }] },
      "thr_1", "me@co.com",
    )).toEqual({ ok: true });

    // 2. MF-01 Spark remote Env without SPARK_VERIFIED_BINDING_CAPABILITY MUST be rejected preDispatch!
    const oldRemoteEnv = makeEnvDescriptor({
      id: "env-old-mac", name: "Old Mac", kind: "reverse-ws", platform: "darwin", online: true,
      capabilities: ["fs", "bash", "connectors-v1"],
    });
    const callSpy = vi.fn(async () => ({ ok: true, data: { available: true, accountCount: 1, accountIds: ["me@co.com"] } }));
    const sparkSvc = new SparkMailService({
      listOnlineEnvs: () => [oldRemoteEnv],
      callConnector: callSpy,
      isEnabled: async () => true,
      redact: (t) => t,
    });
    const legacyReject = await sparkSvc.executeConfirmedDraft(
      { to: "partner@co.com", subject: "Quote", body: "Full quote body" },
      "env-old-mac",
      { driverId: "spark-mail", envId: "env-old-mac", accountId: "me@co.com", recipient: "partner@co.com", subject: "Quote" },
    );
    expect(legacyReject).toMatchObject({ ok: false, preDispatch: true, code: "spark_binding_unsupported" });
    expect(callSpy).not.toHaveBeenCalled();

    // 3. MF-04 Lark: desc reverse pagination catches 21st self-reply in a long thread AND partial response fails closed!
    const binDir = useTempDir("kulo-lark-mf04-");
    const fakeLark = makeExecutable(binDir, "lark-cli");
    const seenOrders: string[] = [];
    let partialMode = false;
    const lark = new LarkConnectorService({
      executablePath: fakeLark,
      persistedConfig: async () => ({ enabled: true, selectedProfiles: ["default"] }),
      saveConfig: async () => {},
      redact: (t) => t,
      onEvents: async () => ({ inserted: 0, deduplicated: 0 }),
      runner: async (_exe, args): Promise<LarkExecResult> => {
        if (args.includes("status")) {
          return {
            ok: true,
            stdout: JSON.stringify({
              ok: true,
              data: {
                appId: "cli_app",
                brand: "feishu",
                dpopKeyStatus: "valid",
                identities: {
                  user: {
                    available: true,
                    openId: "ou_me",
                    userName: "Me",
                    tokenStatus: "valid",
                    scope: "im:message im:message.send_as_user",
                  },
                },
              },
            }),
            stderr: "",
          };
        }
        if (args.includes("+chat-list")) {
          return {
            ok: true,
            stdout: JSON.stringify({
              ok: true,
              data: {
                items: [
                  { chat_id: "oc_contract", name: "合同评审群", chat_mode: "group" },
                  { chat_id: "oc_unnamed_dm_1", name: "", chat_mode: "p2p" },
                  { chat_id: "oc_unnamed_dm_2", name: "", chat_mode: "p2p" },
                ],
              },
            }),
            stderr: "",
          };
        }
        if (args.includes("+chats-list")) {
          throw new Error("unexpected_inconsistent_chats_list_command");
        }
        if (args.includes("+messages-mget")) {
          return {
            ok: true,
            stdout: JSON.stringify({
              ok: true,
              data: {
                items: [{
                  message_id: "om_q1", chat_id: "oc_contract", thread_id: "omt_long",
                  sender: { id: "ou_boss", name: "张总" }, create_time: "1700000000000",
                  body: { content: JSON.stringify({ text: "明天发最终报价" }) }, msg_type: "text",
                }],
              },
            }),
            stderr: "",
          };
        }
        if (args.includes("+threads-messages-list")) {
          const orderIdx = args.indexOf("--order");
          if (orderIdx >= 0) seenOrders.push(args[orderIdx + 1]!);
          if (partialMode) {
            return { ok: true, stdout: JSON.stringify({ ok: true, data: { items: [], partial: true, truncated: true } }), stderr: "" };
          }
          // Newest page (`desc`) returns the 21st message: a self-reply from mobile AFTER `om_q1`!
          return {
            ok: true,
            stdout: JSON.stringify({
              ok: true,
              data: {
                has_more: false,
                items: [{
                  message_id: "om_self_21", chat_id: "oc_contract", thread_id: "omt_long",
                  sender: { id: "ou_me", name: "Me" }, create_time: "1700000099000",
                  body: { content: JSON.stringify({ text: "刚用手机回复过了" }) }, msg_type: "text",
                }],
              },
            }),
            stderr: "",
          };
        }
        return { ok: true, stdout: JSON.stringify({ ok: true, data: { message_id: "om_sent" } }), stderr: "" };
      },
    });
    registerCleanup(() => lark.close());

    // MF-01 Lark display resolution fetches trusted chat name, sender, and excerpt via +chat-list (and distinguishes two unnamed p2p chats with (#XXXX) != (#YYYY))!
    const display = await lark.resolveReplyTargetDisplay({ profile: "default", chatId: "oc_contract", threadId: "omt_long", replyToMessageId: "om_q1" });
    expect(display).toEqual({ chatName: "合同评审群", replyTargetSender: "张总", replyTargetPreview: "明天发最终报价" });
    const dmDisp1 = await lark.resolveReplyTargetDisplay({ profile: "default", chatId: "oc_unnamed_dm_1" });
    const dmDisp2 = await lark.resolveReplyTargetDisplay({ profile: "default", chatId: "oc_unnamed_dm_2" });
    expect(dmDisp1.chatName).toMatch(/^私聊 \(#[A-Z0-9]{4}\)$/);
    expect(dmDisp2.chatName).toMatch(/^私聊 \(#[A-Z0-9]{4}\)$/);
    expect(dmDisp1.chatName).not.toBe(dmDisp2.chatName);

    const { buildAssistantConfirmationReview } = await import("../packages/web/src/features/tasks/assistant-rail-section.js");
    const mkPlaceholderCard = (chatId: string, chatName: string) => ({
      id: `asst-${chatId}`, revision: 1, situationId: `sit-${chatId}`, kind: "decision" as const,
      sourceApp: "lark:default", sourceLabel: "飞书", title: "确认发送", summary: "待发",
      createdAt: 1, updatedAt: 1,
      pendingAction: {
        actionId: `act-${chatId}`, kind: "lark_send_reply" as const, label: "发送",
        previewText: "你好", fullBody: "你好", driverId: "lark-cli" as const, operation: "send_reply",
        binding: { driverId: "lark-cli" as const, profile: "default", chatId, chatName },
      },
    });
    const rev1 = buildAssistantConfirmationReview(mkPlaceholderCard("oc_unnamed_dm_1", "私聊"), (zh) => zh)!;
    const rev2 = buildAssistantConfirmationReview(mkPlaceholderCard("oc_unnamed_dm_2", "私聊"), (zh) => zh)!;
    const grpRev = buildAssistantConfirmationReview(mkPlaceholderCard("oc_unnamed_grp_1", "群聊"), (zh) => zh)!;
    const r1Val = rev1.rows.find((r) => r.label === "目标会话")?.value;
    const r2Val = rev2.rows.find((r) => r.label === "目标会话")?.value;
    const grpVal = grpRev.rows.find((r) => r.label === "目标会话")?.value;
    expect(r1Val).toMatch(/^私聊 \(#[A-Z0-9]{4}\)$/);
    expect(r2Val).toMatch(/^私聊 \(#[A-Z0-9]{4}\)$/);
    expect(grpVal).toMatch(/^群聊 \(#[A-Z0-9]{4}\)$/);
    expect(r1Val).not.toBe(r2Val);

    // MF-04 anchor priority & missing sender fail-closed:
    // 1) Explicit later self-reply to a DIFFERENT anchor `om_other_B !== om_q1` MUST NOT block `om_q1`!
    const { verifyNoRecentSelfReplyBeforeSend } = await import("../packages/hub/src/connectors/lark-cli-parsers.js");
    const allowDifferentAnchor = await verifyNoRecentSelfReplyBeforeSend({
      runCli: async () => ({
        ok: true,
        data: {
          has_more: false,
          items: [
            {
              message_id: "om_self_to_B", chat_id: "oc_contract",
              sender: { id: "ou_me", name: "Me" }, reply_to: "om_other_B",
              create_time: "1700000099000", body: { content: "回的是 B" }, msg_type: "text",
            },
            {
              message_id: "om_q1", chat_id: "oc_contract",
              sender: { id: "ou_boss", name: "张总" },
              create_time: "1700000000000", body: { content: "问题 A" }, msg_type: "text",
            },
          ],
        },
      }),
      profile: "default", chatId: "oc_contract", replyTo: "om_q1",
      targetMsg: { messageId: "om_q1", chatId: "oc_contract", occurredAt: 1700000000000, msgType: "text", content: "问题 A", deleted: false, updated: false, mentions: [] },
      selfOpenId: "ou_me", sentMessageIds: new Set(), pollIntervalMs: 90_000, nowMs: 1700000100000,
    });
    expect(allowDifferentAnchor).toEqual({ ok: true });

    // 2) Candidate reply to `om_q1` missing `sender` identity MUST fail closed (`preDispatch: true`)!
    const rejectMissingSender = await verifyNoRecentSelfReplyBeforeSend({
      runCli: async () => ({
        ok: true,
        data: {
          has_more: false,
          items: [
            {
              message_id: "om_unknown_reply", chat_id: "oc_contract",
              reply_to: "om_q1", create_time: "1700000050000",
              body: { content: "缺失 sender 的目标回复" }, msg_type: "text",
            },
            {
              message_id: "om_q1", chat_id: "oc_contract",
              sender: { id: "ou_boss", name: "张总" },
              create_time: "1700000000000", body: { content: "问题 A" }, msg_type: "text",
            },
          ],
        },
      }),
      profile: "default", chatId: "oc_contract", replyTo: "om_q1",
      targetMsg: { messageId: "om_q1", chatId: "oc_contract", occurredAt: 1700000000000, msgType: "text", content: "问题 A", deleted: false, updated: false, mentions: [] },
      selfOpenId: "ou_me", sentMessageIds: new Set(), pollIntervalMs: 90_000, nowMs: 1700000100000,
    });
    expect(rejectMissingSender).toMatchObject({ ok: false, preDispatch: true, error: expect.stringContaining("缺少发送者") });

    // MF-01 Spark end-to-end connector guard: CC-only thread without account & metadata status:error MUST never invoke `draft create`!
    let sparkDraftInvoked = 0;
    const strictSparkConn = new SparkMailConnector({
      executablePath: "spark",
      runner: async (_exe, args) => {
        if (args[0] === "accounts") return { ok: true, stdout: JSON.stringify({ accounts: [{ email: "me@co.com" }] }), stderr: "" };
        if (args[0] === "thread") {
          return {
            ok: true,
            stdout: JSON.stringify({
              id: args[2],
              messages: [{ id: "m1", thread_id: args[2], subject: "Deal", from: "ext@co.com", cc: ["me@co.com"] }],
            }),
            stderr: "",
          };
        }
        if (args[0] === "draft") sparkDraftInvoked++;
        return { ok: true, stdout: "{}", stderr: "" };
      },
    });
    const ccOnlyDraftRes = await strictSparkConn.invoke({
      driverId: "spark-mail",
      action: "create_draft",
      params: { replyToThreadId: "thr_cc_only", body: "Draft body", expectedBody: "Draft body", expectedAccountId: "me@co.com", requireAccountBinding: true },
    });
    expect(ccOnlyDraftRes).toMatchObject({ ok: false, code: "thread_account_unverified" });
    expect(sparkDraftInvoked).toBe(0);

    // MF-04 desc pagination blocks 21st self-reply!
    const dupBlock = await lark.executeConfirmedReply({
      profile: "default", chatId: "oc_contract", threadId: "omt_long", replyToMessageId: "om_q1", text: "补发回复",
      expectedBinding: { profile: "default", accountId: "cli_app:ou_me", chatId: "oc_contract", threadId: "omt_long", replyToMessageId: "om_q1", expectedText: "补发回复" },
    });
    expect(dupBlock).toMatchObject({ ok: false, preDispatch: true, error: expect.stringContaining("拦截重复外发") });
    expect(seenOrders).toEqual(["desc"]);

    // MF-04 partial response fails closed!
    partialMode = true;
    const partialBlock = await lark.executeConfirmedReply({
      profile: "default", chatId: "oc_contract", threadId: "omt_long", replyToMessageId: "om_q1", text: "补发回复",
      expectedBinding: { profile: "default", accountId: "cli_app:ou_me", chatId: "oc_contract", threadId: "omt_long", replyToMessageId: "om_q1", expectedText: "补发回复" },
    });
    expect(partialBlock).toMatchObject({ ok: false, preDispatch: true, error: expect.stringContaining("不完整") });

    // 4. MF-02 atomic final write-tx auth re-verification: rotating caller bindingRevision inside commit rejects pause!
    const { hub } = await createHubFixture({ enableLocalEnv: false, respond: () => textTurn("ok") });
    const rootCid = Number(hub.rootConversation.id);
    const createdCheckin = await hub.mainCheckins.create({
      topicId: "root", boundConversationId: rootCid, domain: "general", title: "早报计划", instruction: "汇总早报",
      schedule: { kind: "interval", everySeconds: 3600 }, enabled: true,
    }, BG);
    const listBefore = await hub.ongoingTasks.list();
    const row = listBefore.tasks.find((t) => t.id === `checkin:${createdCheckin.id}`)!;
    const expectedEpoch = await hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      st.workspaceAgents ??= {};
      st.workspaceAgents.kulo = {
        id: "kulo", name: "Kulo", topicId: "root", enabled: true, revision: 1, bindingRevision: 1,
        memory: "", instructions: "", createdAt: 1, updatedAt: 1,
      };
      return computeScheduleTargetAuthEpoch(st, undefined, { topicId: "root", callerId: "kulo" }, ["root"]);
    }, BG);
    // Rotate caller bindingRevision BEFORE approveService final write-tx executes -> MUST throw & keep plan active!
    await hub.harness.commit(async (tx) => {
      (await tx.doc(KuloStateDoc)).workspaceAgents!.kulo!.bindingRevision = 2;
    }, BG);
    await expect(approveService(
      hub,
      attachScheduleDecisionAuthEpoch(
        { kind: "pause", origin: "root", caller: "kulo", changes: [{ id: row.id, version: row.version }], until: Date.now() + 7_200_000 },
        expectedEpoch,
      ),
      rootCid,
    )).rejects.toThrow(/代次已变化/);
    const rowAfter = (await hub.ongoingTasks.list()).tasks.find((t) => t.id === row.id)!;
    expect(rowAfter.status).toBe("active");
  });
});
