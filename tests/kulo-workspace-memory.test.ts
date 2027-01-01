import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type * as P from "@kulo/protocol";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { BuiltinMemoryDoc } from "../packages/hub/src/summary-source-doc.js";
import { workspaceMemoryForExecution, workspaceMemoryGrantCurrent } from "../packages/hub/src/workspace-memory-grant.js";
import { allToolResultsText, createHubFixture, extractSystemText, lastUserText, sendAndWait, textTurn, toolTurn } from "./helpers/hub-harness.js";
import { makeEnvDescriptor } from "./helpers/domain-fixtures.js";
import { assignmentWorker } from "./helpers/assignment-worker.js";
import { waitFor } from "./helpers/temp-env.js";
import { picked } from "./selected-mentions.js";

const api = { defaultProvider: "openai", defaultModel: "test-model", thinkingLevel: "off" } satisfies P.TopicAssistant;
const other = { ...api, defaultModel: "second-model" };
const models = [{ id: api.defaultModel }, { id: other.defaultModel }];
const rule = "以后比较手机上的操作流程，都列一下改前、改后和省了几次点击。进首页那一下不算。";
const question = "比较一下两版设置里怎么关闭提醒。给我一份手机能打开的报告，别改代码。";

async function setup() {
  const prompts: string[] = [];
  const fx = await createHubFixture({
    scripted: { models },
    config: { model: { subscriptionModels: { openai: models } } },
    respond: ctx => {
      prompts.push(JSON.stringify(ctx.messages));
      return textTurn("回答" + prompts.length);
    },
  });
  const { hub } = fx;
  const coder = await hub.collaboration.saveAgent({ name: "Coder", instructions: "", memory: "私聊手填旧记录", assistant: api });
  const designer = await hub.collaboration.saveAgent({ name: "Designer", instructions: "", memory: "", assistant: api });
  const group = await hub.collaboration.saveTopic({ title: "产品", members: [coder.id, designer.id] });
  const current = async () => (await hub.collaboration.listAgents()).find(a => a.id === coder.id)!;
  const state = async () => (await hub.harness.snapshot(KuloStateDoc, BG))!;
  async function say(topicId: string, text: string, selected?: P.WorkspaceAuthor, requestId = randomUUID()) {
    const length = prompts.length;
    await sendAndWait(hub, text, { topicId, requestId, ...selected && picked(text, selected) });
    await waitFor(async () => prompts.length > length && !(await hub.getTopicView(topicId, BG)).live.busy, 6500);
    return prompts.at(-1)!;
  }
  return { ...fx, coder, designer, group, say, state, current };
}

describe("workspace memory", () => {
  it("uses the assigned member's relevant habit in the actual task request after a model change", async () => {
    let target: string;
    const { hub, scripted } = await createHubFixture({
      config: { roles: {}, model: { subscriptionModels: { openai: models } } },
      scripted: { models }, enableLocalEnv: true,
      worker: assignmentWorker(() => target, "核对两版设置的操作流程", "检查完成"),
      orchestrator: ctx => lastUserText(ctx).includes(question) && !allToolResultsText(ctx, "kulo_dispatch")
        ? toolTurn("kulo_dispatch", {
          command_id: "compare", title: "对比", goal: "核对两版设置的操作流程", scope: "只读",
          inline_wait_ms: 0,
        }) : textTurn("收到"),
    });
    const coder = await hub.collaboration.saveAgent({ name: "Coder", assistant: api, instructions: "", memory: "手填私聊信息" });
    target = coder.id;
    await sendAndWait(hub, rule, { topicId: coder.topicId });
    await sendAndWait(hub, "请记住，我的画室代号是木星灯塔。", { topicId: coder.topicId });
    await waitFor(async () => !(await hub.getTopicView(coder.topicId, BG)).live.busy, 6500);
    const updated = (await hub.collaboration.listAgents()).find(a => a.id === target)!;
    await hub.collaboration.saveAgent({ ...updated, assistant: other });
    await sendAndWait(hub, question, { topicId: "root" });
    const job = await waitFor(async () => {
      const [owner, child] = Object.values((await hub.harness.snapshot(KuloStateDoc, BG))!.tickets);
      return owner?.finalRelay?.state === "submitted" && child;
    }, { timeoutMs: 5000, diagnose: async () => ({
      requests: scripted!.calls.map(c => [c.modelId, c.role, allToolResultsText(c.ctx).slice(-200)]),
      jobs: Object.values((await hub.harness.snapshot(KuloStateDoc, BG))!.tickets).map(t => [t.status, t.latestReport?.summary]),
    }) });
    expect(job.memberExecution).toMatchObject({ memberId: target, mode: "delegated" });
    expect(job.memberExecution?.memoryGrant?.records).toHaveLength(1);
    expect(job.executionRoute).toMatchObject({ kind: "assignment", accepted: { runEpoch: job.runEpoch } });
    expect(job.finalRelay).toBeUndefined();
    const run = scripted!.calls.find(c => c.role === "worker" && c.modelId === other.defaultModel)!;
    expect(run.modelId).toBe(other.defaultModel);
    expect(extractSystemText(run.ctx)).toContain("按约定口径从原件复算");
    expect(job.memberExecution?.previewOnly).toBeUndefined();
    expect(extractSystemText(run.ctx)).not.toContain("只在回复中展示完整文本预览");
    expect(extractSystemText(run.ctx)).toContain("需要交付文件时");
    expect(extractSystemText(run.ctx)).toContain("进首页那一下不算");
    expect(JSON.stringify(run)).not.toMatch(/木星灯塔|手填私聊信息|以后比较手机/);
    expect(job.goal).not.toContain("点击");
  });

  it.each(["root", "direct"])("uses only Coder's relevant work habits learned via %s", async source => {
    const { hub, coder, designer, group, say, state, current, scripted } = await setup();
    const id = source === "root" ? "root" : coder.topicId;
    const receipt = await say(id, (source === "root" ? "告诉 Coder，" : "") + rule);
    expect(receipt).toContain("Committed for this user message");
    const snapshot = await state();
    expect(snapshot.workspaceMemory?.entries).toMatchObject([{ owner: coder.id, kind: "work" }]);
    expect(Object.keys(snapshot.tickets)).toEqual([]);
    expect((await current()).memory).toContain("进首页那一下不算");
    expect((await hub.collaboration.getPreferences()).text).toBe("");
    const unrelated = await say(id, "私事标记-西瓜灯笼");
    expect(unrelated).not.toContain("Committed for this user message");
    await hub.collaboration.saveAgent({ ...await current(), assistant: other });
    const groupPrompt = await say(group.id, "@Coder " + question, coder);
    expect(scripted!.calls.at(-1)?.modelId).toBe(other.defaultModel);
    expect(groupPrompt).toContain("进首页那一下不算");
    expect(groupPrompt).not.toContain("私聊手填旧记录");
    expect(groupPrompt).not.toContain("私事标记-西瓜灯笼");
    const item = await hub.collaboration.saveTopic({ title: "开关", parentId: group.id });
    expect(await say(item.id, "@Designer " + question, designer)).not.toContain("进首页那一下不算");
    expect(await say(item.id, "@Coder 讲个故事", coder)).not.toContain("进首页那一下不算");
    expect(await say(item.id, "@Coder " + question, coder)).toContain("进首页那一下不算");
    const projected = workspaceMemoryForExecution(await state(), coder.id, question, true);
    expect(projected.text).toContain("进首页那一下不算");
    expect(projected.text).not.toMatch(/私事标记|私聊手填|告诉 Coder/);
    expect((await hub.harness.snapshot(BuiltinMemoryDoc, BG))?.preferences?.entries ?? []).toEqual([]);
  });

  it("deduplicates admission, rejects stale edits and masks a forgotten input but preserves visible history", async () => {
    const { hub, coder, say, current, state } = await setup();
    const requestId = randomUUID();
    await say(coder.topicId, "以后写报告用中文；以后比较流程把节省的点击数写在标题里。", undefined, requestId);
    await sendAndWait(hub, "以后写报告用中文；以后比较流程把节省的点击数写在标题里。", { topicId: coder.topicId, requestId });
    const saved = await current();
    expect(saved.memory).toContain("中文");
    expect(saved.memory).toContain("点击数写在标题里");
    expect((await state()).workspaceMemory?.entries).toHaveLength(2);
    await expect(hub.collaboration.saveAgent({ ...coder, memory: "遗留草稿" })).rejects.toMatchObject({ code: "collaboration_changed" });
    const old = workspaceMemoryForExecution(await state(), coder.id, question, true);
    await say(coder.topicId, "以后写报告改用英文。");
    expect((await current()).memory).not.toContain("中文");
    expect((await current()).memory).toContain("英文");
    const after = await say(coder.topicId, "忘掉比较流程标题的约定。");
    expect(after).toContain("forgotten");
    const doc = (await hub.harness.snapshot(BuiltinMemoryDoc, BG))!;
    expect(Object.keys(doc.preferences?.revokedSources ?? {})).toHaveLength(1);
    expect(workspaceMemoryGrantCurrent(await state(), { memberId: coder.id, memoryGrant: old.grant }, doc)).toBe(false);
    expect((await current()).memory).not.toContain("点击数写在标题里");
    const next = await say(coder.topicId, question);
    expect(next).not.toContain("点击数写在标题里");
    expect(next).toContain("英文");
    expect((await hub.getTopicView(coder.topicId, BG)).messages.some(m => m.text?.includes("点击数写在标题里"))).toBe(true);
    const live = await current();
    await hub.collaboration.saveAgent({ ...live, memory: live.memory.replace("英文", "日文") });
    expect((await current()).memory).toContain("日文");
    expect(workspaceMemoryForExecution(await state(), coder.id, question, true).text).not.toMatch(/英文|日文/);
  });

  it("masks repeated sources in both chats without invalidating a task on a matching reminder", async () => {
    const { hub, coder, say, state } = await setup();
    await say(coder.topicId, "以后写报告用英文。");
    const bound = workspaceMemoryForExecution(await state(), coder.id, "写报告", true);
    expect((await say("root", "告诉 Coder，以后写报告用英文。"))).toContain("unchanged");
    const before = await state();
    expect(before.workspaceMemory?.entries).toHaveLength(1);
    expect(workspaceMemoryGrantCurrent(before, { memberId: coder.id, memoryGrant: bound.grant },
      (await hub.harness.snapshot(BuiltinMemoryDoc, BG))!)).toBe(true);
    const receipt = await say("root", "请删除 Coder 的写报告用英文的偏好。");
    expect(receipt).toContain("forgotten");
    const memory = await hub.harness.snapshot(BuiltinMemoryDoc, BG);
    expect(Object.keys(memory!.preferences!.revokedSources!)).toHaveLength(2);
    expect(await say(coder.topicId, "写报告")).not.toContain("用英文");
    expect((await hub.getTopicView(coder.topicId, BG)).messages.some(m => m.text?.includes("用英文"))).toBe(true);
  });

  it("clears learned notes in every recipient without removing the chat transcript", async () => {
    const { hub, coder, group, say, current, state } = await setup();
    const memory = hub.memoryRuntime.builtinMemory;
    await say(coder.topicId, rule);
    await say(group.id, "@Coder " + question, coder);
    expect((await state()).workspaceMemory?.recipients).toContain(group.conversationId);
    await memory.setEnabled(false, (await memory.getStateView()).revision);
    expect(await say(group.id, "@Coder " + question, coder)).not.toContain("进首页那一下不算");
    await say(coder.topicId, "以后写报告只用法文。");
    expect((await current()).memory).not.toContain("法文");
    await memory.setEnabled(true, (await memory.getStateView()).revision);
    expect(await say(group.id, "@Coder " + question, coder)).toContain("进首页那一下不算");
    await memory.clearAll({ confirm: true, expectedEpoch: memory.getCurrentEpochs().clearTargetEpoch, operationId: randomUUID() });
    expect((await state()).workspaceMemory).toBeUndefined();
    expect((await current()).memory).toEqual("");
    expect(await say(group.id, "@Coder " + question, coder)).not.toContain("进首页那一下不算");
    expect((await hub.getTopicView(coder.topicId, BG)).messages.some(m => m.text?.includes("进首页那一下不算"))).toBe(true);
  });

  it("commits a native message before its ACP prompt is assembled, then applies its habit to an API task", async () => {
    const { hub, localEnvRoot, coder, group, current, say } = await setup();
    const env = makeEnvDescriptor({ id: "local", kind: "local", rootDir: localEnvRoot });
    vi.spyOn(hub.envManager, "listEnvs").mockReturnValue([env]);
    vi.spyOn(hub.envManager, "getEnvDescriptor").mockImplementation(id => id === env.id ? env : undefined);
    const client: P.ExternalClientConnection = {
      id: "antigravity:local", envId: env.id, kind: "antigravity", version: "synthetic-1", verifiedAt: 10, updatedAt: 10,
      capabilities: { mainBrain: true, models: true, permissions: true, collaboration: true, resume: true, cancel: true, terminalEvidence: "native" },
      models: [{ id: "neon", efforts: ["medium"], name: "Neon" }],
    };
    const assistant: P.TopicAssistant = { defaultModel: "", thinkingLevel: "medium", mainBrain: {
      provider: "acp:antigravity", clientId: client.id, modelId: "neon", thinkingLevel: "medium",
    } };
    await hub.harness.commit(async tx => {
      (await tx.doc(KuloSettingsDoc)).externalClients = { [client.id]: client };
    }, BG);
    const runs: Array<Extract<P.ExternalAgentRequest, { operation: "run" }>> = [];
    const snapshots = new Map<string, P.ExternalAgentRun>();
    vi.spyOn(hub.envManager, "requestExternalAgent").mockImplementation(async (_, req): Promise<P.ExternalAgentResponse> => {
      if (req.operation === "probe" || req.operation === "prewarm") return { type: "detection", detection: { ...client, installed: true, authenticated: true } };
      if (req.operation === "run") {
        runs.push(req);
        const run: P.ExternalAgentRun = {
          id: req.requestId, taskId: req.taskId, runEpoch: req.runEpoch, kind: req.binding.kind,
          sessionId: req.sessionId ?? "session-" + runs.length, state: "completed", quiescent: true, confirmedModelId: req.modelId,
          text: "native answer " + runs.length, events: [], permissions: [], nextSequence: 1,
        };
        snapshots.set(run.id, run);
        return { type: "run", run };
      }
      if ("runId" in req && snapshots.has(req.runId)) return { type: "run", run: snapshots.get(req.runId)! };
      throw new Error("unexpected request " + req.operation);
    });
    const model = hub.getSettingsView().blocks.model;
    await hub.updateSettingsBlock("model", model.revision, { ...model.value, mainBrain: assistant.mainBrain }, BG);
    await hub.collaboration.saveAgent({ ...coder, assistant });
    const native = async (topicId: string, text: string, selected?: P.WorkspaceAuthor) => {
      const index = runs.length;
      await hub.sendUserMessage(text, { topicId, requestId: randomUUID(), ...selected && picked(text, selected) }, BG);
      await waitFor(async () => {
        const view = await hub.getTopicView(topicId, BG);
        return !view.live.busy && view.messages.some(m => m.text === "native answer " + (index + 1));
      }, 6500);
      return runs[index]!;
    };
    expect((await native(coder.topicId, rule)).mainBrain?.sessionSeed).toContain("Committed for this user message");
    await native(coder.topicId, "请记住，我的画室代号是木星灯塔。");
    const shared = await native(group.id, "@Coder " + question, coder);
    expect(shared.mainBrain?.sessionSeed).toContain("进首页那一下不算");
    expect(JSON.stringify(shared)).not.toMatch(/私聊手填|木星灯塔/);
    await hub.collaboration.saveAgent({ ...await current(), assistant: api });
    expect(await say(group.id, "@Coder " + question, coder)).toContain("进首页那一下不算");
  });
});
