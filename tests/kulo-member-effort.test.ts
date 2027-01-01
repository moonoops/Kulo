import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { afterEach, describe, expect, it, vi } from "vitest";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { currentDelegationOwner } from "../packages/hub/src/ticket-delegation.js";
import { resolveWorkspaceExecutor } from "../packages/hub/src/workspace-executor.js";
import { collectContextTools, createHubFixture, reportTurn, toolTurn, waitForTopicSettled, type HubFixture } from "./helpers/hub-harness.js";
import { assignmentWorker } from "./helpers/assignment-worker.js";
import { installMockExternalWorker, mockChatClient } from "./helpers/mock-external-worker.js";
import { createGate, waitFor } from "./helpers/temp-env.js";
import { mainMember, picked } from "./selected-mentions.js";

afterEach(() => vi.restoreAllMocks());

type Hub = HubFixture["hub"];
const models = [{ id: "test-model", reasoning: true }, { id: "coder-api", reasoning: true }];
const config = { roles: {}, externalClients: {}, model: { subscriptionModels: { openai: models } } };
const assistant = { defaultProvider: "openai", defaultModel: "coder-api", thinkingLevel: "medium" };
const request = { commandId: "check", title: "核对", goal: "比较两版设置页", scope: "给出检查结果" };
const dispatch = () => toolTurn("kulo_dispatch", {
  command_id: request.commandId, title: request.title, goal: request.goal, scope: request.scope, inline_wait_ms: 0,
});
const ticket = async (hub: Hub) => Object.values((await hub.harness.snapshot(KuloStateDoc, BG))!.tickets)[0];
const assignment = async (hub: Hub) => Object.values((await hub.harness.snapshot(KuloStateDoc, BG))!.tickets)
  .find(t => t.executionRoute?.kind === "assignment");
async function effort(hub: Hub, topicId: string, agentId: string, thinkingLevel: string | null) {
  const { revision } = await hub.collaboration.getEfforts(topicId);
  await hub.collaboration.saveEffort({ topicId, agentId, thinkingLevel, revision });
}

describe("member effort in a delegated request", () => {
  it("uses a group setting only for work in that group, excluding schedules and private work", async () => {
    const { hub } = await createHubFixture({ config, scripted: { models } });
    const ws = hub.collaboration;
    const coder = await ws.saveAgent({ name: "Coder", assistant, memory: "", instructions: "" });
    const group = await ws.saveTopic({ title: "开发", members: ["kulo", coder.id] });
    const sibling = await ws.saveTopic({ title: "文档", members: ["kulo", coder.id] });
    await effort(hub, group.id, coder.id, "high");
    const state = structuredClone((await hub.harness.snapshot(KuloStateDoc, BG))!);
    const cfg = (await hub.harness.snapshot(KuloSettingsDoc, BG))!;
    for (const topic of [group, sibling]) {
      (state.workspaceReplies ??= {})[topic.conversationId] = {
        author: { id: "kulo", name: "Kulo" }, remaining: [], revision: 0, sourceSubmissionId: 1, cursor: 0,
      };
    }
    const resolve = (cid: number, executeAt?: string) => resolveWorkspaceExecutor(state, cid, cfg,
      { ...request, memberId: coder.id, executeAt }, {}, false).memberExecution;
    expect(resolve(group.conversationId).assistant.thinkingLevel).toBe("high");
    expect(resolve(group.conversationId, "2040-01-01T00:00:00Z").assistant).toEqual(assistant);
    expect(resolve(sibling.conversationId).assistant).toEqual(assistant);
    expect(resolve(state.topics![coder.topicId]!.conversationId).assistant).toEqual(assistant);

    const reply = state.workspaceReplies![group.conversationId]!;
    reply.remaining = [coder.id];
    reply.remainingEfforts = [{ id: coder.id, thinkingLevel: "low", thinkingLevelOverride: "low" }];
    state.topics![group.id]!.assistant = { ...assistant, defaultModel: "test-model" };
    const turn = { conversationId: group.conversationId, inputEntryIds: [1] };
    const current = resolveWorkspaceExecutor(state, group.conversationId, cfg, { ...request, memberId: coder.id, originTurn: turn }, {}, false);
    expect(current.memberExecution).toMatchObject({ thinkingLevelOverride: "low", assistant: { thinkingLevel: "low" } });
    expect(resolve(group.conversationId).assistant.thinkingLevel).toBe("high");
  });

  it("keeps the group's separate sender and executor efforts through delivery in an item", async () => {
    const gate = createGate();
    const calls: Array<[string, string | undefined]> = [];
    const coordinator: (string | undefined)[] = [];
    let member = "";
    const worker = assignmentWorker(() => member, request.goal, "已检查");
    const { hub } = await createHubFixture({
      enableLocalEnv: true, config, scripted: { models },
      orchestrator: [dispatch, "正在比较。", (_, { options }) => {
        calls.push(["relay", options?.reasoning]); return "核对完毕";
      }],
      worker: async (ctx, call) => {
        if (collectContextTools(ctx).has("kulo_work")) coordinator.push(call.options?.reasoning);
        else {
          calls.push(["executor", call.options?.reasoning]);
          await gate.promise;
        }
        return worker(ctx, call);
      },
    });
    const ws = hub.collaboration;
    const coder = await ws.saveAgent({ name: "Coder", assistant, memory: "", instructions: "" });
    member = coder.id;
    const group = await ws.saveTopic({ title: "开发", members: ["kulo", coder.id] });
    const item = await ws.saveTopic({ title: "界面", parentId: group.id });
    await effort(hub, group.id, coder.id, "high");
    await effort(hub, group.id, "kulo", "low");
    try {
      const text = "@Kulo 让 Coder 比较两版设置页，写一份报告";
      await (await hub.sendUserMessage(text, { topicId: item.id, requestId: "check", ...picked(text, mainMember) }, BG)).wait(BG);
      await waitFor(() => calls.length > 0);
      const t = (await assignment(hub))!;
      expect(t.executionRoute).toMatchObject({ parentId: (await ticket(hub))!.id });
      expect(calls[0]).toEqual(["executor", "high"]);
      expect(t.memberExecution).toMatchObject({
        memberId: coder.id, mode: "delegated", scope: "item", assistant: { thinkingLevel: "high" },
        thinkingLevelOverride: "high", authorThinkingLevelOverride: "low",
      });
      expect(t.relayAssistant?.thinkingLevel).toBe("low");
      await effort(hub, group.id, coder.id, null);
      await effort(hub, group.id, "kulo", "high");
      expect(await hub.harness.commit(tx => currentDelegationOwner(tx, t), BG)).toBe(t.relayOwnerKey);
      const state = (await hub.harness.snapshot(KuloStateDoc, BG))!;
      const cfg = (await hub.harness.snapshot(KuloSettingsDoc, BG))!;
      const params = { ...request, memberId: coder.id };
      const recover = () => resolveWorkspaceExecutor(state, item.conversationId, cfg, params, {}, false, "", t).memberExecution;
      expect(recover()).toMatchObject({ grantKey: t.memberExecution!.grantKey, thinkingLevelOverride: "high" });
      expect(resolveWorkspaceExecutor(state, item.conversationId, cfg, params, {}, false).memberExecution.assistant).toEqual(assistant);
      const replaced = structuredClone(state);
      replaced.workspaceAgents![coder.id]!.assistant!.defaultModel = "test-model";
      expect(() => resolveWorkspaceExecutor(replaced, item.conversationId, cfg, params, {}, false, "", t)).toThrow(/连接已改变/);
    } finally { gate.resolve(); }
    const { messages } = await waitForTopicSettled(hub, item.id, v => v.messages.some(m => m.text === "核对完毕"));
    expect(coordinator.length).toBeGreaterThan(2);
    expect(new Set(coordinator)).toEqual(new Set(["low"]));
    expect(calls.at(-1)).toEqual(["relay", "low"]);
    expect(messages.find(m => m.text === "核对完毕")?.author).toMatchObject({ id: "kulo", thinkingLevelOverride: "low" });
    const t = (await assignment(hub))!;
    expect(t.executionRoute).toMatchObject({ accepted: { runEpoch: t.runEpoch } });
    expect(t.finalRelay).toBeUndefined();
    await hub.harness.commit(async tx => {
      (await tx.doc(KuloStateDoc)).workspaceAgents!.kulo!.assistant = assistant;
    }, BG);
    expect(await hub.harness.commit(tx => currentDelegationOwner(tx, t), BG)).toBeUndefined();
  });

  it("keeps the speaker's original effort on self-execution after a mid-turn change", async () => {
    const gate = createGate();
    const calls: (string | undefined)[] = [];
    const { hub } = await createHubFixture({
      enableLocalEnv: true, config, scripted: { models },
      orchestrator: [async (_, { options }) => {
        calls.push(options?.reasoning); await gate.promise; return dispatch();
      }, "正在比较。", "核对完毕"],
      worker: (_, { options }) => { calls.push(options?.reasoning); return reportTurn("已检查"); },
    });
    const ws = hub.collaboration;
    const coder = await ws.saveAgent({ name: "Coder", assistant, memory: "", instructions: "" });
    const group = await ws.saveTopic({ title: "开发", members: ["kulo", coder.id] });
    await effort(hub, group.id, coder.id, "low");
    try {
      await hub.sendUserMessage("@Coder 比较两版设置页", { topicId: group.id, requestId: "check", ...picked("@Coder", coder) }, BG);
      await waitFor(() => calls.length > 0);
      await effort(hub, group.id, coder.id, "high");
    } finally { gate.resolve(); }
    await waitFor(async () => (await ticket(hub))?.finalRelay?.state === "submitted");
    const t = (await ticket(hub))!;
    expect(calls).toEqual(["low", "low"]);
    expect(t.relayAssistant?.thinkingLevel).toBe("low");
    expect(t.memberExecution).toMatchObject({ mode: "self", thinkingLevelOverride: "low", authorThinkingLevelOverride: "low" });
  });

  it("keeps a private task's effort until delivery when its default changes while waiting", async () => {
    const gate = createGate();
    const calls: (string | undefined)[] = [];
    const { hub } = await createHubFixture({
      enableLocalEnv: true, config, scripted: { models },
      orchestrator: [dispatch, "正在比较。", (_, { options }) => {
        calls.push(options?.reasoning); return "核对完毕";
      }, (_, { options }) => { calls.push(options?.reasoning); return "你好"; }],
      worker: async (_, { options }) => {
        calls.push(options?.reasoning); await gate.promise; return reportTurn("已检查");
      },
    });
    const coder = await hub.collaboration.saveAgent({ name: "Coder", assistant, memory: "", instructions: "" });
    try {
      await (await hub.sendUserMessage("比较两版设置页", { topicId: coder.topicId, requestId: "check" }, BG)).wait(BG);
      await waitFor(() => calls.length > 0);
      await waitForTopicSettled(hub, coder.topicId, v => v.messages.some(m => m.text === "正在比较。"));
      await effort(hub, coder.topicId, coder.id, "high");
    } finally { gate.resolve(); }
    await waitForTopicSettled(hub, coder.topicId, v => v.messages.some(m => m.text === "核对完毕"));
    await hub.sendUserMessage("谢谢", { topicId: coder.topicId, requestId: "next" }, BG);
    await waitForTopicSettled(hub, coder.topicId, v => v.messages.some(m => m.text === "你好"));
    expect(calls).toEqual(["medium", "medium", "high"]);
  });

  it("forwards the nested native effort to the selected client, preserving account checks", async () => {
    let member = "";
    const { hub } = await createHubFixture({
      enableLocalEnv: true, config, scripted: { models }, orchestrator: [dispatch, "处理中", "核对完毕"],
      worker: assignmentWorker(() => member, request.goal, "已检查"),
    });
    const client = { ...mockChatClient("opencode"), accountRef: "a".repeat(64) };
    await hub.harness.commit(async tx => { (await tx.doc(KuloSettingsDoc)).externalClients = { [client.id]: client }; }, BG);
    await hub.refreshLiveSettings(BG);
    const worker = installMockExternalWorker(hub);
    const ws = hub.collaboration;
    const coder = await ws.saveAgent({ name: "Coder", memory: "", instructions: "", assistant: {
      defaultModel: "", thinkingLevel: "medium", mainBrain: {
        provider: "acp:opencode", clientId: client.id, modelId: client.models[0]!.id, thinkingLevel: "medium",
      },
    } });
    member = coder.id;
    const group = await ws.saveTopic({ title: "开发", members: ["kulo", coder.id] });
    await effort(hub, group.id, coder.id, "low");
    const text = "@Kulo 让 Coder 核对两版设置页";
    await hub.sendUserMessage(text, { topicId: group.id, requestId: "check", ...picked(text, mainMember) }, BG);
    const t = await waitFor(async () => {
      const current = await ticket(hub);
      return current?.finalRelay?.state === "submitted" && await assignment(hub);
    });
    expect(t.executionRoute).toMatchObject({ kind: "assignment", parentId: (await ticket(hub))!.id, accepted: { runEpoch: t.runEpoch } });
    expect(t.finalRelay).toBeUndefined();
    expect(t.memberExecution?.assistant).toMatchObject({ thinkingLevel: "low", mainBrain: { thinkingLevel: "low" } });
    expect(worker.spy.mock.calls.find(([, req]) => req.operation === "run")?.[1]).toMatchObject({ thinkingLevel: "low" });
    expect(await hub.harness.commit(tx => currentDelegationOwner(tx, t), BG)).toBe(t.relayOwnerKey);
    await hub.harness.commit(async tx => {
      (await tx.doc(KuloSettingsDoc)).externalClients![client.id]!.accountRef = "b".repeat(64);
    }, BG);
    expect(await hub.harness.commit(tx => currentDelegationOwner(tx, t), BG)).toBeUndefined();
  });
});
