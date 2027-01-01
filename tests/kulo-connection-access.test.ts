import { join } from "node:path";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { EnvManager, type MainBrainToolHandler } from "@kulo/env";
import type { MainBrainMcpToolName } from "@kulo/protocol";
import { describe, expect, it, vi } from "vitest";
import { KuloConnections } from "../packages/hub/src/connections.js";
import { connectionSpeaker, privateConnectionChat, privateConnectionExecutor } from "../packages/hub/src/connection-access.js";
import type { ConnectionExecutionBackend } from "../packages/hub/src/connection-execution.js";
import { reviewedMaterial } from "../packages/hub/src/recurring-handoff.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { SettingsAssistantDoc } from "../packages/hub/src/settings-doc.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { createTestVault } from "./helpers/domain-fixtures.js";
import { saveFixtureMember } from "./helpers/fixture-member.js";
import { allToolResultsText, allUserText, collectContextTools, createHubFixture, reportTurn, sendAndWait,
  toolResults, toolResultText, toolTurn, waitForTicketStatus, waitForTopicSettled } from "./helpers/hub-harness.js";
import { installMockExternalWorker, mockChatClient, type MockExternalRunHelpers } from "./helpers/mock-external-worker.js";
import { createGate, useTempDir, waitFor } from "./helpers/temp-env.js";

const assistant = { defaultProvider: "openai", defaultModel: "test-model", thinkingLevel: "off" as const };
const caller = (conversationId: number) => ({ kind: "orchestrator" as const, conversationId });
const op = (connectionId: string) => ({ connectionId, operation: { kind: "http" as const, path: "/items" } });
const toolCalls = (connectionId: string, ctx: TranscriptContext, worker: boolean) => {
  if (!toolResults(ctx, "kulo_connections").length) return toolTurn("kulo_connections");
  if (!toolResults(ctx, "kulo_connection_use").length) return toolTurn("kulo_connection_use", { connection_id: connectionId, operation: "http", path: "/items" });
  return worker ? reportTurn("读取完毕") : "已核对。";
};

async function fixture() {
  const stateDir = join(useTempDir("conn-scope-"), "state");
  const { vault } = createTestVault({ stateDir, seed: "81" });
  const execute = vi.fn<ConnectionExecutionBackend["execute"]>(async () => ({ kind: "http", status: 200, output: "payload-QR971" }));
  const manager = new KuloConnections({ stateDir, vault, executor: {
    execute, scan: async () => ({ fingerprint: "unused", lines: [] }), trust: async () => {},
  } });
  const fx = await createHubFixture({ prefix: "conn-", config: { stateDir, roles: {}, externalClients: {} },
    hubInit: { connectionManager: manager }, enableLocalEnv: true, fallback: "ok" });
  const { hub } = fx;
  const member = await hub.collaboration.saveAgent({ name: "Analyst", instructions: "Analyze", memory: "", assistant });
  const state = async () => (await hub.harness.snapshot(KuloStateDoc, BG))!;
  const actor = async (id: string) => {
    const st = await state();
    return caller(st.topics![st.workspaceAgents![id]!.topicId]!.conversationId);
  };
  const save = (suffix: string, shared?: boolean) => manager.save({ name: "Accounts", kind: "api-key", url: "https://" + suffix + ".example.test",
    allAgentsAvailable: shared, secrets: { apiKey: "unexposed-" + suffix } });
  const hidden = await save("private"), open = await save("shared", true);
  const list = async (id: string) => hub._rt.connectionsBridge.list(await actor(id), BG);
  return { ...fx, state, member, execute, hidden, open, manager, list, actor, bridge: hub._rt.connectionsBridge };
}

describe("controlled connection access", () => {
  it("keeps group voice and its delegated work unprivileged even when only Kulo remains", async () => {
    const { hub, bridge, hidden, open } = await fixture();
    const t = await hub.collaboration.saveTopic({ title: "Call", members: ["kulo"] });
    const list = async () => (await bridge.list(caller(t.conversationId), BG)).connections.map(c => c.id);
    const opts = { topicId: t.id };
    expect(await list()).toContain(hidden.id);
    await sendAndWait(hub, "检查一下", { ...opts, requestId: "voice:test:1", voiceDelegation: true, voiceRawText: "检查一下",
      voiceTarget: { targetAgentId: "kulo", expectedWorkspaceRevision: t.collaboration!.revision },
      voiceReply: { callId: "test", delegationId: "1", delivery: "chat" } });
    expect(await list()).toEqual([open.id]);
    await expect(bridge.use(caller(t.conversationId), op(hidden.id), BG)).rejects.toMatchObject({ code: "connection_not_found" });
    await waitForTopicSettled(hub, t.id);
    await sendAndWait(hub, "改用文字", opts);
    await waitForTopicSettled(hub, t.id, v => v.messages.filter(m => m.role === "assistant").length === 2);
    expect(await list()).toContain(hidden.id);
    expect(privateConnectionExecutor({ version: 1, mode: "self", memberId: "kulo", authorId: "kulo", groupVoice: true,
      assistant, instructions: "", name: "Kulo", scope: "topic", grantKey: "test" })).toBe(false);
  });

  it("separates ordinary chat and time queries, receipt-only projections and hidden connector turns", async () => {
    const { hub, scripted, hidden, execute } = await fixture();
    let report = "", page = "", connectorRead = false, saved = false;
    const statusKinds: boolean[] = [];
    const status = (answer: string) => (ctx: TranscriptContext) => {
      const value = JSON.parse(toolResultText(toolResults(ctx, "kulo_status").at(-1)));
      statusKinds.push(Object.hasOwn(value, "member_work"));
      return answer;
    };
    scripted!.setHandlers({ orchestrator: [
      "公开回复甲",
      toolTurn("kulo_status"), status("公开回复乙"),
      toolTurn("kulo_status"), status("成员进度回显"),
      toolTurn("kulo_memory_retain", { content: "整理旅程时先列出交通方式", scope: "global" }),
      ctx => { saved = allToolResultsText(ctx, "kulo_memory_retain").includes("saved"); return "记忆回显丙"; },
      toolTurn("kulo_history_read", { recent: 2 }), "历史回显丁",
      toolTurn("tool_search", { query: "kulo_connections", limit: 3 }), toolTurn("kulo_connections"),
      toolTurn("kulo_connection_use", { connection_id: hidden.id, operation: "http", path: "/items" }),
      ctx => { connectorRead = allToolResultsText(ctx, "kulo_connection_use").includes("payload-QR971"); return "私密回显戊"; },
      toolTurn("kulo_status", { action: "conversation", limit: 10 }),
      ctx => {
        report = toolResultText(toolResults(ctx, "kulo_status").at(-1));
        return toolTurn("kulo_history_read", { recent: 15 });
      },
      ctx => { page = toolResultText(toolResults(ctx, "kulo_history_read").at(-1)); return "核对完毕"; },
    ] });
    for (const text of ["介绍路线", "看看时间。", "看一下运行状态", "整理旅程时先列出交通方式", "核对前文", "读取私密连接戊"]) {
      await sendAndWait(hub, text);
    }
    expect(statusKinds).toEqual([false, true]);
    expect(execute).toHaveBeenCalledOnce();
    expect(connectorRead).toBe(true);
    expect(saved).toBe(true);
    await waitForTopicSettled(hub);
    await hub.memoryRuntime.builtinMemory.history.drain();
    await sendAndWait(hub, "核对刚才的发表和引用情况");
    for (const result of [report, page]) {
      expect(result).not.toMatch(/私密连接戊|私密回显戊|payload-QR971|记忆回显丙|历史回显丁|成员进度回显/);
      expect(result).not.toContain(hidden.id);
      expect(JSON.parse(result).conversation_facts).toMatchObject([true, true, false, false, false].map(readable => ({
        status: "published", attempts: [{ publications: [{ kind: "text", readable }] }],
      })));
    }
    expect(report).not.toMatch(/公开回复|介绍路线/);
    expect(page).toContain("公开回复甲");
    expect(page).toContain("公开回复乙");
  });

  it("delivers only the material Kulo chose for a DSH task after a private Feishu read", async () => {
    const { hub, scripted } = await createHubFixture({ enableLocalEnv: true, fallback: "已完成", config: { roles: {}, externalClients: {} } });
    const member = await saveFixtureMember(hub, "DSH", "dsh"), cm = hub.connectionManager;
    const data = { sender: "nameMarkerC31", text: "rawMarkerN82 需求 XQ73 离线查找", attachment: "attachmentMarkerB16" };
    const read = vi.spyOn(hub.deviceConnections, "execute").mockResolvedValue({ kind: "app", output: JSON.stringify(data) });
    const conn = await cm.registerDevice({ driverId: "lark-cli", profile: "test-account-AC72", accountFingerprint: "b".repeat(64),
      deviceId: "local", accountLabel: "hidden-org-RS78" });
    let wire = "", readByKulo = false;
    installMockExternalWorker(hub, { kind: "dsh", confirmSelectedModel: true, onRun: async run => {
      wire = JSON.stringify(run.req);
      run.emitText("可行。"); run.finish();
    } });
    scripted!.setHandlers({ orchestrator: [
      toolTurn("tool_search", { query: "kulo_connections", limit: 3 }), toolTurn("kulo_connections"),
      toolTurn("kulo_connection_use", { connection_id: conn.id, operation: "app", action: "lark_read", params_json: JSON.stringify({ chatId: "oc_test" }) }),
      ctx => {
        readByKulo = allToolResultsText(ctx, "kulo_connection_use").includes("rawMarkerN82");
        return toolTurn("kulo_dispatch", { command_id: "deliver-safe",
          context_summary: "XQ73 需支持离线查找。", inline_wait_ms: 0 });
      }, "已交接", "已完成",
    ], worker: [
      ctx => {
        const input = allUserText(ctx);
        expect(input).toContain("XQ73");
        expect(input).not.toMatch(/rawMarkerN82|nameMarkerC31|attachmentMarkerB16|test-account-AC72|hidden-org-RS78/);
        return toolTurn("kulo_work", { action: "delegate", member_id: member.id, goal: "评估 XQ73 离线查找",
          scope: "仅分析可行性", context_summary: "需支持离线查找。" });
      },
      toolTurn("kulo_work", { action: "wait" }), reportTurn("已核对可行性。"),
    ] });
    await sendAndWait(hub, "读取飞书上的需求并交给 DSH 做可行性分析。");
    expect(read).toHaveBeenCalledOnce();
    expect(readByKulo).toBe(true);
    await waitFor(() => !!wire, 10_000);
    expect(wire).toContain("XQ73");
    expect(wire).toContain("需支持离线查找");
    expect(wire).not.toMatch(/rawMarkerN82|nameMarkerC31|attachmentMarkerB16|test-account-AC72|hidden-org-RS78/);
    expect(wire).not.toContain(conn.id);
    expect(JSON.parse(wire).enabledMcpTools).not.toContain("kulo_connections");
    expect(cm.listConnectionRequests()).toEqual([]);
    expect(cm.getConnectionRecord(conn.id)?.allAgentsAvailable).toBe(false);
  });
  it("identifies the stored speaker independently of labels, specialist-like prompts, chat mode and transport", async () => {
    const f = await fixture();
    const evolver = (await f.hub.collaboration.listAgents()).find(a => a.id === "evolver")!;
    await f.hub.collaboration.saveAgent({ ...evolver, enabled: true });
    const dsh = await saveFixtureMember(f.hub, "Delegate", "dsh");
    for (const id of ["kulo", "orchestrator"]) {
      expect((await f.list(id)).connections.map(r => r.id)).toContain(f.hidden.id);
      expect(await f.bridge.use(await f.actor(id), op(f.hidden.id), BG)).toMatchObject({ output: "payload-QR971" });
    }
    for (const id of ["evolver", f.member.id, dsh.id]) {
      const c = await f.actor(id);
      const projection = await f.list(id);
      expect(projection.connections.map(r => r.id)).toEqual([f.open.id]);
      expect(JSON.stringify(projection)).not.toMatch(/private\.example|unexposed|apiKey.*value/);
      await expect(f.bridge.use(c, op(f.hidden.id), BG)).rejects.toMatchObject({ code: "connection_not_found" });
      await expect(f.bridge.describe(c, { id: f.hidden.id, name: "not allowed", expectedRevision: f.hidden.revision }, BG)).rejects.toThrow();
      expect(await f.bridge.use(c, op(f.open.id), BG)).toMatchObject({ output: "payload-QR971" });
    }
    const group = await f.hub.collaboration.saveTopic({ title: "Orchestrator", members: ["kulo", f.member.id] });
    const st = structuredClone(await f.state());
    const talk = st.topics![group.id]!.conversationId;
    st.workspaceReplies = { [talk]: { author: { id: f.member.id, name: "Orchestrator" }, remaining: [], revision: 1, sourceSubmissionId: 10, cursor: 0 } };
    expect(connectionSpeaker(st, talk)).toBe(f.member.id);
    expect(privateConnectionChat(st, talk)).toBe(false);
    expect(privateConnectionChat(st, talk, true)).toBe(false);
    expect(connectionSpeaker(st, talk, true)).toBeUndefined();
    expect(connectionSpeaker(st, talk, true, "kulo")).toBe("kulo");
    expect(connectionSpeaker(st, talk, true, f.member.id)).toBe(f.member.id);
    expect(privateConnectionChat(st, talk, true, "kulo")).toBe(false);
    st.topics![group.id]!.collaboration!.members = ["kulo"];
    expect(connectionSpeaker(st, talk, true)).toBeUndefined();
    expect(connectionSpeaker(st, talk, true, f.member.id)).toBeUndefined();
    expect(privateConnectionChat(st, talk, true, "kulo")).toBe(false);
    st.workspaceAgents![f.member.id]!.systemRole = "orchestrator";
    expect(privateConnectionChat(st, (await f.actor(f.member.id)).conversationId)).toBe(false);
    await f.hub.harness.commit(async tx => { (await tx.doc(SettingsAssistantDoc)).conversationId = 98765; }, BG);
    expect((await f.bridge.list(caller(98765), BG)).connections).toEqual([]);
    await expect(f.bridge.describe(caller(98765), { id: f.hidden.id, expectedRevision: 1, name: "hidden" }, BG)).rejects.toThrow("设置助手");
    await expect(f.bridge.use(caller(98765), op(f.open.id), BG)).rejects.toThrow("设置助手");
  });

  it("supports a real ordinary member tool turn, removes old raw output from the next model request, and denies late output", async () => {
    const f = await fixture();
    const memberCaller = await f.actor(f.member.id);
    f.scripted!.setHandlers({ respond: ctx => allUserText(ctx).includes("follow-up") ? "done" : toolCalls(f.open.id, ctx, false) });
    await sendAndWait(f.hub, "Read the shared account", { topicId: f.member.topicId });
    const calls = f.scripted!.calls.map(c => c.ctx);
    expect(collectContextTools(calls[0]!).has("kulo_connections")).toBe(true);
    expect(collectContextTools(calls[0]!).has("kulo_connection_grant")).toBe(false);
    expect(allToolResultsText(calls.at(-1)!)).toContain("payload-QR971");
    expect(JSON.stringify(calls)).not.toContain(f.hidden.id);
    const started = createGate(), finish = createGate();
    f.execute.mockImplementationOnce(async () => { started.resolve(); await finish.promise; return { kind: "http", output: "late-XL01", status: 200 }; });
    const late = f.bridge.use(memberCaller, op(f.open.id), BG);
    const rejected = expect(late).rejects.toThrow();
    await started.promise;
    await f.bridge.updateAccess(f.open.id, { expectedRevision: f.open.revision, allAgentsAvailable: false });
    finish.resolve();
    await rejected;
    expect((await f.list(f.member.id)).connections).toEqual([]);
    await expect(f.bridge.use(memberCaller, op(f.open.id), BG)).rejects.toThrow();
    await sendAndWait(f.hub, "follow-up", { topicId: f.member.topicId });
    const request = JSON.stringify(f.scripted!.calls.at(-1)!.ctx);
    expect(request).not.toContain("payload-QR971");
    expect(request).not.toContain(f.open.id);
    expect(await f.bridge.use(await f.actor("kulo"), op(f.open.id), BG)).toMatchObject({ output: "payload-QR971" });
  });

  it("grants an explicitly selected shared connection to a built-in worker and keeps self authority exclusive to the bound primary", async () => {
    const f = await fixture();
    const task = { title: "read", goal: "read from account", scope: "query", workspaceMode: "read_only" as const };
    await expect(f.hub.dispatchTicket({ ...task, memberId: f.member.id, commandId: "denied", connectionIds: [f.hidden.id] })).rejects.toThrow();
    let id = f.open.id;
    f.scripted!.setHandlers({ respond: ctx => collectContextTools(ctx).has("kulo_report") ? toolCalls(id, ctx, true) : "ok" });
    for (const [memberId, record] of [[f.member.id, f.open], ["kulo", f.hidden]] as const) {
      id = record.id;
      const ticket = await f.hub.dispatchTicket({ ...task, memberId, commandId: "native-" + memberId, connectionIds: [id] });
      await waitForTicketStatus(f.hub, ticket.id, "ready");
      expect(f.execute.mock.calls.at(-1)?.[0].id).toBe(record.id);
    }
    expect(f.execute).toHaveBeenCalledTimes(2);
    expect(f.scripted!.calls.filter(call => allToolResultsText(call.ctx).includes("payload-QR971")).length).toBeGreaterThanOrEqual(2);
  });

  it("refuses a private known ID before emitting an approval and releases an old pending request when sharing is withdrawn", async () => {
    const f = await fixture();
    const actor = await saveFixtureMember(f.hub);
    const ready = createGate();
    let runs = 0;
    const seen: string[] = [];
    installMockExternalWorker(f.hub, { onRun: async run => {
      if (!runs++) {
        const t = (await f.state()).tickets[run.run.taskId]!;
        const source = { kind: "worker" as const, ticketId: t.id, runEpoch: t.runEpoch, conversationId: t.workerConversationId, isSubagent: false, readOnly: false };
        await expect(f.bridge.request(source, { connectionId: f.hidden.id, reason: "test", requestId: "private" }, BG)).rejects.toThrow();
        await expect(f.bridge.use(source, op(f.open.id), BG)).rejects.toThrow();
        await expect(f.bridge.grant(await f.actor("kulo"), { ticketId: t.id, connectionIds: [f.hidden.id] }, BG)).rejects.toThrow();
        expect(f.manager.listConnectionRequests()).toHaveLength(0);
        await f.bridge.request(source, { connectionId: f.open.id, reason: "read", requestId: "shared" }, BG);
        run.finish("completed");
        return;
      }
      seen.push(run.req.prompt);
      await run.callHubTool(f.hub, "kulo_task_report", { state: "ready", summary: "done" });
      run.finish("completed");
    } });
    f.scripted!.setHandlers({ respond: async ctx => {
      if (allUserText(ctx).includes("KULO_CONNECTION_REQUEST")) await ready.promise;
      return "ok";
    } });
    const ticket = await f.hub.dispatchTicket({ commandId: "request", title: "test", goal: "test", scope: "test", memberId: actor.id });
    await waitForTicketStatus(f.hub, ticket.id, "waiting");
    const request = f.manager.listConnectionRequests()[0]!;
    expect(request.status).toBe("pending");
    await f.bridge.updateAccess(f.open.id, { expectedRevision: f.open.revision, allAgentsAvailable: false });
    ready.resolve();
    await waitForTicketStatus(f.hub, ticket.id, "ready");
    expect(f.manager.getRequest(request.id)?.status).toBe("revoked");
    expect(f.manager.hasGrant(ticket.id, request.runEpoch, f.open.id)).toBe(false);
    expect(seen).toHaveLength(1);
    expect(seen[0]).not.toContain(f.open.id);
  });

  it("distinguishes primary and independent Pi using the same client and never resumes a retired native session", async () => {
    const capture = vi.spyOn(EnvManager.prototype, "setMainBrainToolHandler");
    const f = await fixture();
    const handler = capture.mock.calls.find(([h]) => h)?.[0] as MainBrainToolHandler;
    capture.mockRestore();
    const { hub } = f, client = mockChatClient("pi");
    client.models[0]!.id = "catalog/model";
    await hub.harness.commit(async tx => { (await tx.doc(KuloSettingsDoc)).externalClients = { [client.id]: client }; }, BG);
    await hub.refreshLiveSettings();
    const selected = { defaultModel: "", thinkingLevel: "high" as const, mainBrain: {
      provider: "acp:pi" as const, clientId: client.id, modelId: "catalog/model", thinkingLevel: "high" as const,
    } };
    await hub.collaboration.saveAgent({ ...(await hub.collaboration.listAgents()).find(a => a.id === "kulo")!, assistant: selected });
    const member = await hub.collaboration.saveAgent({ name: "Independent Pi", instructions: "", memory: "", assistant: selected });
    let current: MockExternalRunHelpers | undefined;
    installMockExternalWorker(hub, { kind: "pi", confirmSelectedModel: true, onRun: r => { current = r; } });
    const ask = async (topicId: string) => {
      current = undefined;
      await hub.sendUserMessage("Check available accounts", { topicId });
      const r = await waitFor(() => current, 5000);
      const { taskId, requestId, mainBrain, runEpoch } = r.req;
      const { conversationId, turnToken } = mainBrain!;
      const call = (name: MainBrainMcpToolName, args: Record<string, unknown>) => handler({
        name, args, conversationId, turnToken, runId: requestId, taskId, runEpoch, envId: client.envId,
        cwd: ".", scopeKind: "main", allowSubagents: false,
      });
      expect(mainBrain!.mode).toBe("main_brain");
      expect(mainBrain!.enabledMcpTools).toContain("kulo_connections");
      return { call, r, async finish(text: string) {
        r.emitText(text); r.finish();
        await waitFor(() => !hub._rt.mainBrain.runner.isBusy(conversationId), 5000);
      } };
    };
    const primary = await ask("root");
    expect(JSON.stringify(await primary.call("kulo_connections", { action: "list" }))).toContain(f.hidden.id);
    await primary.finish("Kulo verified these records");
    const ordinary = await ask(member.topicId);
    const listed = JSON.stringify(await ordinary.call("kulo_connections", { action: "list" }));
    expect(listed).not.toContain(f.hidden.id);
    expect(listed).toContain(f.open.id);
    await expect(ordinary.call("kulo_connections", { action: "use", operation: "http", connection_id: f.hidden.id, path: "/items" })).rejects.toThrow();
    await expect(ordinary.call("kulo_connections", { action: "grant", ticket_id: "T-1", connection_ids: [f.open.id] })).rejects.toThrow();
    await expect(ordinary.call("kulo_messages", { action: "digests" })).rejects.toThrow();
    await expect(ordinary.call("kulo_life", { action: "health_status" })).rejects.toThrow();
    expect(await ordinary.call("kulo_connections", { action: "use", operation: "http", connection_id: f.open.id, path: "/items" }))
      .toMatchObject({ output: "payload-QR971" });
    await ordinary.finish("Read payload-QR971");
    const same = await ask(member.topicId);
    expect(same.r.req.sessionId).toBe(ordinary.r.run.sessionId);
    await same.finish("finished");
    await f.bridge.updateAccess(f.open.id, { expectedRevision: f.open.revision, allAgentsAvailable: false });
    const fresh = await ask(member.topicId);
    expect(fresh.r.req.sessionId).toBeUndefined();
    expect(JSON.stringify(fresh.r.req)).not.toContain("payload-QR971");
    expect(JSON.stringify(await fresh.call("kulo_connections", { action: "list" }))).not.toContain(f.open.id);
    await fresh.finish("finished");
  }, 25_000);

  it("rejects malformed handoff decisions, echoed messages, unrelated links and secrets", () => {
    const raw = "Unrelated conversation and all user identifiers should stay private even if the model echoes them";
    expect(() => reviewedMaterial("invalid", [raw], s => s)).toThrow();
    for (const output of ["", null, raw, "Authorization: bearer fake", "see https://example.test", "附件：private.pdf"]) {
      expect(() => reviewedMaterial(JSON.stringify({ material: output }), [raw], s => s)).toThrow();
    }
    expect(reviewedMaterial('{"material":"需求 XQ73"}', [raw], s => s)).toBe("需求 XQ73");
  });
});
