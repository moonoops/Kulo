import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { EnvManager, type MainBrainToolHandler } from "@kulo/env";
import { MAIN_BRAIN_MCP_TOOL_NAMES, type MainBrainMcpToolName } from "@kulo/protocol";
import { describe, expect, it, vi } from "vitest";
import { validateMainBrainToolArguments } from "../packages/env/src/loopback-mcp-server.js";
import { externalChatTools } from "../packages/hub/src/workspace-context.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { EvolverDoc } from "../packages/hub/src/evolver.js";
import { MainBrainStateDoc } from "../packages/hub/src/main-brain-state.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { configureFauxBackground, createHubFixture, waitForTopicSettled } from "./helpers/hub-harness.js";
import { makeConnectorBatch, makeConnectorEvent } from "./helpers/domain-fixtures.js";
import { installMockExternalWorker, mockChatClient, type MockExternalRunHelpers } from "./helpers/mock-external-worker.js";
import { waitFor } from "./helpers/temp-env.js";

async function fixture() {
  const capture = vi.spyOn(EnvManager.prototype, "setMainBrainToolHandler");
  const { hub } = await createHubFixture({
    enableLocalEnv: true, config: { roles: {}, externalClients: {} },
    respond: () => JSON.stringify({ title: "会议", digest: "会议", category: "schedule", situationKey: "calendar",
      urgency: "normal", disposition: "archive", matchedRuleIds: [] }),
  });
  const main = capture.mock.calls.find(([h]) => h)?.[0] as MainBrainToolHandler;
  capture.mockRestore();
  const client = mockChatClient("pi");
  const modelId = "local-demo/test";
  client.models[0]!.id = modelId;
  await hub.harness.commit(async tx => {
    (await tx.doc(KuloSettingsDoc)).externalClients = { [client.id]: client };
  }, BG);
  await hub.refreshLiveSettings();
  const ws = hub.collaboration;
  const assistant = { defaultModel: "", thinkingLevel: "high" as const, mainBrain: {
    provider: "acp:pi" as const, clientId: client.id, modelId, thinkingLevel: "high" as const,
  } };
  const pin = async (id: string) => {
    const agent = (await ws.listAgents()).find(a => a.id === id)!;
    return ws.saveAgent({ ...agent, assistant });
  };
  const plan = await pin("orchestrator"), review = await pin("evolver");
  let current: MockExternalRunHelpers | undefined;
  installMockExternalWorker(hub, { kind: "pi", confirmSelectedModel: true, onRun: run => { current = run; } });
  const ask = async (topicId: string, text: string) => {
    current = undefined;
    await hub.sendUserMessage(text, { topicId });
    const active = await waitFor(() => current, 4000);
    const { taskId, requestId, mainBrain, runEpoch } = active.req;
    const { conversationId, turnToken } = mainBrain!;
    const call = (name: MainBrainMcpToolName, args: Record<string, unknown>) => main({
      name, args, envId: client.envId, conversationId, turnToken, runId: requestId, runEpoch, taskId,
      cwd: ".", scopeKind: "main", allowSubagents: false,
    });
    const finish = async () => {
      active.emitText("检查完毕");
      active.finish();
      return waitForTopicSettled(hub, topicId);
    };
    return { call, finish, active, tools: mainBrain!.enabledMcpTools!, prompt: mainBrain!.staticPrompt!, conversationId };
  };
  return { hub, ws, pin, plan, review, ask };
}

describe("Pi specialist private tools", () => {
  it("accepts a bounded proposal but never a decision, and keeps the legacy primary surface unchanged", () => {
    const valid = (args: unknown) => validateMainBrainToolArguments("kulo_evolve", args);
    expect(valid({ action: "schedule", app_id: "calendar", schedule_kind: "daily", hour: 8, minute: 0, max_calls: 4 })).toBe(true);
    expect(valid({ action: "experiment", max_calls: 35 })).toBe(false);
    expect(valid({ action: "authorize" })).toBe(false);
    expect(valid({ action: "feedback", approve: true })).toBe(false);
    const main = externalChatTools(MAIN_BRAIN_MCP_TOOL_NAMES, false, false);
    expect(main).not.toContain("kulo_evolve");
    expect(main).not.toContain("kulo_service");
    expect(main).toContain("kulo_schedule");
  });

  it("runs the bound private role tool through the active Hub turn, excluding groups, ordinary chats and stale calls", async () => {
    const { plan, review, ask, ws, pin } = await fixture();
    const o = await ask(plan.topicId, "帮我管理订阅");
    expect(o.tools).toContain("kulo_schedule");
    expect(o.tools).not.toContain("kulo_evolve");
    expect(o.tools).not.toContain("kulo_dispatch");
    expect(o.prompt).toContain("Your fixed role is Orchestrator");
    expect(o.prompt).not.toContain("kulo_assistant_watch");
    await expect(o.call("kulo_service", { service: "orchestrator", action: "list" })).resolves.toEqual({ tasks: [] });
    await expect(o.call("kulo_schedule", { action: "checkin_list" })).resolves.toEqual({ checkins: [] });
    await expect(o.call("kulo_schedule", { action: "watch_list" })).resolves.toMatchObject({ rules: [] });
    const { checkin } = await o.call("kulo_schedule", { action: "checkin_create", title: "晨会",
      instruction: "整理进展", schedule_kind: "daily", hour: 9, minute: 30, enabled: false }) as { checkin: { id: string } };
    await expect(o.call("kulo_schedule", { action: "checkin_delete", checkin_id: checkin.id })).resolves.toMatchObject({ deleted: true });
    const { rule } = await o.call("kulo_schedule", { action: "watch_create", label: "重要消息",
      mode: "continuous", keywords: ["urgent"] }) as { rule: { id: string } };
    await expect(o.call("kulo_schedule", { action: "watch_delete", rule_id: rule.id })).resolves.toMatchObject({ deleted: true });
    await expect(o.call("kulo_evolve", { action: "diagnose" })).rejects.toMatchObject({ code: "workspace_scope_denied" });
    await o.finish();
    const e = await ask(review.topicId, "帮我检查分拣记录");
    expect(e.tools).toContain("kulo_evolve");
    expect(e.tools).not.toContain("kulo_schedule");
    expect(e.tools).not.toContain("kulo_dispatch");
    expect(e.prompt).toContain("Your fixed role is Evolver");
    await expect(e.call("kulo_service", { service: "evolver", action: "cases" })).resolves.toEqual({ cases: [] });
    await expect(e.call("kulo_service", { service: "orchestrator", action: "list" })).rejects.toMatchObject({ code: "specialist_denied" });
    await expect(e.call("kulo_evolve", { action: "status" })).resolves.toEqual({ enabled: true, runs: [] });
    await expect(e.call("kulo_evolve", { action: "adopt" })).rejects.toThrow();
    await expect(e.call("kulo_evolve", { action: "status", sourceEntryId: 1 })).rejects.toThrow();
    await expect(e.call("kulo_schedule", { action: "watch_list" })).rejects.toMatchObject({ code: "workspace_scope_denied" });
    await e.finish();
    await expect(e.call("kulo_evolve", { action: "status" })).rejects.toThrow();
    const group = await ws.saveTopic({ title: "复盘讨论", members: [plan.id, review.id] });
    const g = await ask(group.id, "@Evolver 帮我检查分拣记录");
    expect(g.tools).not.toContain("kulo_evolve");
    expect(g.tools).not.toContain("kulo_service");
    await expect(g.call("kulo_evolve", { action: "status" })).rejects.toMatchObject({ code: "workspace_scope_denied" });
    await g.finish();
    const ordinary = await ws.saveAgent({ name: "Dev", assistant: plan.assistant, instructions: "", memory: "" });
    const d = await ask(ordinary.topicId, "看看状态");
    expect(d.tools).toContain("kulo_service");
    expect(d.tools).not.toContain("kulo_evolve");
    expect(d.tools).not.toContain("kulo_schedule");
    await expect(d.call("kulo_service", { service: "evolver", action: "cases" })).rejects.toMatchObject({ code: "specialist_denied" });
    await expect(d.call("kulo_evolve", { action: "status" })).rejects.toMatchObject({ code: "workspace_scope_denied" });
    await d.finish();
    const root = await pin("kulo");
    const k = await ask(root.topicId, "看看状态");
    expect(k.tools).not.toContain("kulo_evolve");
    expect(k.tools).not.toContain("kulo_service");
    await expect(k.call("kulo_evolve", { action: "status" })).rejects.toMatchObject({ code: "workspace_scope_denied" });
    await expect(k.call("kulo_service", { service: "directory", action: "list" })).rejects.toMatchObject({ code: "workspace_scope_denied" });
    await k.finish();
  }, 20_000);

  it("requires approval in the originating Pi conversation and rejects model-supplied decisions", async () => {
    const { hub, review, ask } = await fixture();
    await configureFauxBackground(hub);
    await hub.configureAssistantNotifications({ enabled: true });
    const { inserted } = await hub.assistantLedger.ingestBatch("local", makeConnectorBatch({
      events: [makeConnectorEvent({ appId: "calendar", appLabel: "日程", body: "会议改期" })],
    }), s => s);
    hub.assistantSorter.enqueue(inserted);
    await hub.assistantSorter.flushAll();
    const [row] = await hub.assistantLedger.sorterHistory({ eventIds: [inserted[0]!.id] });
    const e = await ask(review.topicId, "这条改期应该提醒");
    const proposed = await e.call("kulo_evolve", { action: "feedback", digest_ids: [row!.digest.id],
      expected_rule_ids: [], expected_notify: true });
    expect(proposed).toMatchObject({ phase: "authorization" });
    const card = (await hub.uiCards.snapshot(e.conversationId)).find(c => c.actions.some(a => a.label === "授权"));
    expect(card?.originConversationId).toBe(e.conversationId);
    expect((await hub.uiCards.snapshot(hub.rootConversation.id)).some(c => c.cardId === card!.cardId)).toBe(false);
    await expect(e.call("kulo_evolve", { action: "authorize" })).rejects.toThrow();
    expect((await hub.harness.snapshot(EvolverDoc, BG))?.labels).toEqual({});
    await e.finish();
  });

  it("withholds stale output and tool access when the pinned role is revoked during generation", async () => {
    const { hub, review, ask } = await fixture();
    const e = await ask(review.topicId, "请检查");
    // Simulate a delayed cancellation reaching the native runner after the durable change.
    await hub.harness.commit(async tx => {
      const st = await tx.doc(KuloStateDoc);
      st.workspaceAgents!.evolver!.enabled = false;
      st.topics![review.topicId]!.collaboration!.enabled = false;
    }, BG);
    await expect(e.call("kulo_evolve", { action: "status" })).rejects.toThrow();
    e.active.emitText("迟到的回复");
    e.active.finish();
    await waitFor(() => !hub._rt.mainBrain.runner.isBusy(e.conversationId), 4000);
    const view = await hub.getTopicView(review.topicId);
    expect(JSON.stringify([view.messages, view.live])).not.toContain("迟到的回复");
    expect((await hub.harness.snapshot(MainBrainStateDoc, BG))?.sessions[String(e.conversationId)]).toBeUndefined();
  });
});
