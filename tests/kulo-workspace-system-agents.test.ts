import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { WorkspaceAgent } from "@kulo/protocol";
import { describe, expect, it, vi } from "vitest";
import { AssistantDoc } from "../packages/hub/src/assistant-state.js";
import { CoordinatorEventEntry, KuloStateDoc } from "../packages/hub/src/state.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { submitWakeOrContextOnly } from "../packages/hub/src/assistant-proactive.js";
import { submitAutomaticChatInput } from "../packages/hub/src/chat-control.js";
import { makeUiFormCard } from "./helpers/domain-fixtures.js";
import { workspaceCandidates } from "../packages/hub/src/workspace-executor.js";
import { collectContextTools, createHubFixture, extractSystemText, sendAndWait, waitForTopicSettled } from "./helpers/hub-harness.js";
import { legacyPlanTopic } from "./helpers/legacy-plan-topic.js";
import { createGate, waitFor } from "./helpers/temp-env.js";
import { mainMember, picked } from "./selected-mentions.js";

const draft = ({ id, name, revision }: WorkspaceAgent) => ({ id, name, revision });
const first = { defaultModel: "test-model", defaultProvider: "openai", thinkingLevel: "off" as const };
const second = { ...first, defaultModel: "other" };
const models = [{ id: first.defaultModel }, { id: second.defaultModel }];
const twoModels = { scripted: { models }, config: { model: { subscriptionModels: { openai: models } } } };

describe("built-in workspace agents", () => {
  it("uses independent efforts on the same model in direct and shared chats while following Kulo", async () => {
    const calls: (string | undefined)[] = [];
    const catalog = [{ id: first.defaultModel, reasoning: true }, { id: second.defaultModel, reasoning: false }];
    const { hub } = await createHubFixture({
      scripted: { models: catalog }, config: { model: { subscriptionModels: { openai: models } } },
      respond: (_, { options, role }) => { if (role !== "ambient") calls.push(options?.reasoning); return "ok"; },
    });
    const ws = hub.collaboration;
    const [k, o, e] = await ws.listAgents();
    const main = await ws.saveAgent({ ...k, assistant: { ...first, thinkingLevel: "medium" } });
    const planner = await ws.saveAgent({ ...draft((await ws.listAgents())[1]!), thinkingLevelOverride: "low" });
    const reviewer = await ws.saveAgent({ ...draft((await ws.listAgents())[2]!), enabled: true, thinkingLevelOverride: "high" });
    const custom = await ws.saveAgent({ name: "Helper", instructions: "", memory: "", assistant: { ...first, thinkingLevel: "minimal" } });
    const group = await legacyPlanTopic(hub, "Review", [planner.id, reviewer.id]);
    for (const a of [main, planner, reviewer, custom]) await sendAndWait(hub, "Hi", { topicId: a.topicId });
    await sendAndWait(hub, "@Evolver Hello", { topicId: group.id, ...picked("@Evolver", reviewer) });
    await waitForTopicSettled(hub, group.id);
    expect(calls).toEqual(["medium", "low", "high", "minimal", "high"]);
    expect((await ws.listAgents()).slice(1, 3)).toMatchObject([
      { id: o!.id, thinkingLevelOverride: "low" }, { id: e!.id, thinkingLevelOverride: "high" },
    ]);
    expect(reviewer.assistant).toBeUndefined();
    const renamed = await ws.saveAgent({ ...draft(reviewer), name: "复盘员" });
    expect(renamed.thinkingLevelOverride).toBe("high");
    const reset = await ws.saveAgent({ ...draft(renamed), thinkingLevelOverride: null });
    expect(reset.thinkingLevelOverride).toBeUndefined();
    await sendAndWait(hub, "Hi again", { topicId: reset.topicId });
    await waitForTopicSettled(hub, reset.topicId);
    expect(calls.at(-1)).toBe("medium");
    await ws.saveAgent({ ...main, assistant: second });
    const next = (await ws.listAgents())[1]!;
    expect(next.thinkingLevelOverride).toBeUndefined();
    expect((await hub.listTopics()).find(t => t.id === next.topicId)?.assistant).toEqual(second);
    for (const invalid of ["high", "made-up", 1, {}]) {
      await expect(ws.saveAgent({ ...draft(next), thinkingLevelOverride: invalid })).rejects.toMatchObject({ status: 400 });
    }
    await expect(ws.saveAgent({ ...custom, thinkingLevelOverride: "low" })).rejects.toMatchObject({ status: 400 });
  });

  it("keeps background consent and live requests on effort changes only", async () => {
    const catalog = models.map(m => ({ ...m, reasoning: true }));
    const { hub } = await createHubFixture({ scripted: { models: catalog }, config: { model: { subscriptionModels: { openai: catalog } } } });
    vi.spyOn(hub._rt.models, "checkAuth").mockResolvedValue({ type: "oauth" });
    const ws = hub.collaboration;
    const [k, o] = await ws.listAgents();
    const grant = { allowBackgroundInference: true, expectedModelRevision: hub.getSettingsView().blocks.model.revision };
    const status = () => hub.ambientModel.status();
    await ws.saveAgent({ ...draft(o!), ...grant });
    const before = await status();
    expect(before.running).toBe(true);
    const rebind = vi.spyOn(hub.ambientModel, "bindingChanged");
    const main = await ws.saveAgent({ ...k, assistant: { ...first, thinkingLevel: "high" } });
    const next = await ws.saveAgent({ ...draft((await ws.listAgents())[1]!), thinkingLevelOverride: "low" });
    expect(await status()).toMatchObject({ revision: before.revision, running: true });
    expect(rebind).not.toHaveBeenCalled();
    await ws.saveAgent({ ...main, assistant: second });
    expect((await status()).running).toBe(false);
    const pinned = await ws.saveAgent({ ...draft((await ws.listAgents())[1]!), assistant: first, ...grant });
    expect(pinned.thinkingLevelOverride).toBeUndefined();
    expect(pinned.revision).toBeGreaterThan(next.revision);
    const pinnedStatus = await status();
    rebind.mockClear();
    const changed = await ws.saveAgent({ ...draft(pinned), assistant: { ...first, thinkingLevel: "high" } });
    expect(changed.assistant?.thinkingLevel).toBe("high");
    expect(await status()).toMatchObject({ revision: pinnedStatus.revision, running: true });
    expect(rebind).not.toHaveBeenCalled();
    await ws.saveAgent({ ...draft(changed), assistant: second });
    expect((await status()).running).toBe(false);
  });

  it("keeps a compatible effort through a followed model switch and restart, and clears it when pinning", async () => {
    const scripted = { models: models.map(m => ({ ...m, reasoning: true })) };
    const fx = await createHubFixture({ scripted, config: twoModels.config });
    const { hub, stateDir, localEnvRoot, identityDir } = fx;
    const [k, , e] = await hub.collaboration.listAgents();
    await hub.collaboration.saveAgent({ ...draft(e!), thinkingLevelOverride: "high" });
    await hub.collaboration.saveAgent({ ...k, assistant: { ...second, thinkingLevel: "low" } });
    await fx.close();
    const next = await createHubFixture({ scripted, config: { ...twoModels.config, stateDir, localEnvRoot, identityDir } });
    const ws = next.hub.collaboration;
    const reviewer = (await ws.listAgents())[2]!;
    expect(reviewer.thinkingLevelOverride).toBe("high");
    expect(reviewer.assistant).toBeUndefined();
    expect((await next.hub.listTopics()).find(t => t.id === reviewer.topicId)?.assistant).toEqual({ ...second, thinkingLevel: "high" });
    const pinned = await ws.saveAgent({ ...draft(reviewer), assistant: first });
    expect(pinned.thinkingLevelOverride).toBeUndefined();
    expect(pinned.assistant).toEqual(first);
  });
  it("guards system fields, consent, legacy topic operations and generic dispatch on the Hub", async () => {
    const fx = await createHubFixture(twoModels);
    const { hub } = fx, { api } = await fx.startHttpServer();
    const base = "/api/collaboration/agents";
    const [, o, rawEvolver] = await hub.collaboration.listAgents();
    const e = await hub.collaboration.saveAgent({ ...draft(rawEvolver!), enabled: true });
    for (const a of [o!, e]) {
      const t = (await hub.listTopics()).find(t => t.id === a.topicId)!;
      for (const injected of [{ instructions: "change role" }, { memory: "new rules" }, { systemRole: "kulo" },
        { assistant: { ...second, mainBrain: { clientId: "external" } } }]) {
        expect((await api.post(base, { ...draft(a), ...injected })).status).toBe(400);
      }
      expect((await api.del(base + "/" + a.id, { revision: a.revision })).data).toMatchObject({ code: "system_agent" });
      const path = "/api/topics/" + t.id;
      expect((await api.patch(path, { archived: true })).status).toBe(409);
      expect((await api.patch(path, { assistant: second, expectedConversationId: t.conversationId,
        expectedAssistantRevision: t.assistantRevision ?? 0 })).data).toMatchObject({ code: "workspace_agent_managed" });
      await expect(hub.deleteTopic(t.id)).rejects.toMatchObject({ code: "workspace_direct_managed" });
      await expect(hub.dispatchTicket({ commandId: randomUUID(), title: "Task", goal: "Check one file", scope: "File",
        memberId: a.id })).rejects.toMatchObject({ code: "system_agent_not_worker" });
    }
    const modelRevision = hub.getSettingsView().blocks.model.revision;
    const consent = { ...draft(o!), allowBackgroundInference: true, assistant: second };
    expect((await api.post(base, consent)).data).toMatchObject({ code: "collaboration_changed" });
    expect((await api.post(base, { ...consent, expectedModelRevision: modelRevision + 1 })).data)
      .toMatchObject({ code: "collaboration_changed" });
    expect((await api.post(base, { ...draft(e!), allowBackgroundInference: false })).status).toBe(400);
    expect((await api.post(base, { ...draft(o!), allowBackgroundInference: false })).status).toBe(400);
    expect((await api.post(base, { ...draft(o!), enabled: false })).status).toBe(400);
    expect((await api.post(base, { name: "Custom", instructions: "", memory: "", enabled: true })).status).toBe(400);
    expect((await hub.collaboration.listAgents()).slice(1)).toEqual([o, e]);
    const saved = await api.post<WorkspaceAgent>(base, { ...consent, expectedModelRevision: modelRevision });
    expect(saved.data).toMatchObject({ id: o!.id, assistant: second, bindingRevision: 2 });
  });

  it("separates presentation, pinned model, inherited model and historical speaker identity", async () => {
    const { hub, scripted } = await createHubFixture(twoModels);
    const ws = hub.collaboration;
    const [k, planner, rawEvolver] = await ws.listAgents();
    const e = await ws.saveAgent({ ...draft(rawEvolver!), enabled: true });
    const topic = async (a: WorkspaceAgent) => (await hub.listTopics()).find(t => t.id === a.topicId)!;
    await sendAndWait(hub, "旧消息", { topicId: e.topicId });
    const before = await topic(e);
    const named = await ws.saveAgent({ ...draft(e), name: "复盘助手", avatar: "cat" });
    expect(named).toMatchObject({ id: "evolver", revision: 3, bindingRevision: 2, topicId: before.id });
    expect((await topic(named)).assistantRevision).toEqual(before.assistantRevision);
    const pinned = await ws.saveAgent({ ...draft(planner!), assistant: first });
    expect(pinned).toMatchObject({ assistant: first, bindingRevision: 2 });
    await ws.saveAgent({ ...k, assistant: second });
    const [, stillPinned, follower] = await ws.listAgents();
    expect(stillPinned).toEqual(pinned);
    expect(follower).toMatchObject({ bindingRevision: 3, revision: 4, topicId: before.id });
    expect(follower!.assistant).toBeUndefined();
    expect((await topic(follower!)).assistant).toEqual(second);
    expect((await topic(pinned)).assistant).toEqual(first);
    await sendAndWait(hub, "新消息", { topicId: e!.topicId });
    const rows = (await hub.getTopicView(before.id)).messages.filter(m => m.role === "assistant");
    expect(rows.map(m => m.author)).toEqual([
      { id: "evolver", name: e!.name, avatar: e!.avatar }, { id: "evolver", name: "复盘助手", avatar: "cat" },
    ]);
    expect(scripted!.calls.map(c => c.modelId)).toEqual(["test-model", "other"]);
    const reset = await ws.saveAgent({ ...draft(pinned), assistant: null });
    expect(reset.assistant).toBeUndefined();
    expect((await topic(reset)).assistant).toEqual(second);
    expect(reset.bindingRevision).toBe(3);
  });

  it.each(["evolver", "custom"])("stops in-flight and queued work for %s on disable and preserves the direct transcript on re-enable", async kind => {
    const entered = createGate();
    let calls = 0;
    const { hub } = await createHubFixture({ respond: async (_, call) => {
      if (++calls !== 2) return "正常答复";
      entered.resolve();
      const signal = call.options?.signal;
      if (!signal?.aborted) await new Promise<void>(resolve => signal?.addEventListener("abort", () => resolve(), { once: true }));
      return fauxAssistantMessage("", { stopReason: "aborted" });
    } });
    const ws = hub.collaboration;
    const e = kind === "custom" ? await ws.saveAgent({ name: "Neon", instructions: "", memory: "" })
      : await ws.saveAgent({ ...draft((await ws.listAgents())[2]!), enabled: true });
    const topicId = e.topicId;
    const send = (text: string) => hub.sendUserMessage(text, { topicId, requestId: randomUUID() });
    await sendAndWait(hub, "历史问题", { topicId });
    await send("正在执行");
    await entered.promise;
    await send("等待执行");
    const off = await ws.saveAgent({ ...draft(e), enabled: false });
    expect(off).toMatchObject({ enabled: false, topicId });
    if (kind === "evolver") expect(off.bindingRevision).toBe(3);
    await waitFor(async () => !(await hub.getTopicView(topicId)).live.busy, 5000);
    expect((await hub.getTopicView(topicId)).messages.some(m => m.text === "正常答复")).toBe(true);
    expect((await hub.listTopics()).find(t => t.id === topicId)?.collaboration?.enabled).toBe(false);
    await expect(send("不能发送")).rejects.toMatchObject({ code: "workspace_agent_disabled" });
    await expect(hub.retryTurn(topicId, randomUUID())).rejects.toMatchObject({ code: "workspace_agent_disabled" });
    await expect(hub.patchTopic(topicId, { pinned: true })).rejects.toMatchObject({ code: "workspace_agent_disabled" });
    const on = await ws.saveAgent({ ...draft(off), enabled: true });
    expect(on).toMatchObject({ enabled: true, topicId });
    if (kind === "evolver") expect(on.bindingRevision).toBe(4);
    await expect(hub.retryTurn(topicId, randomUUID())).rejects.toMatchObject({ code: "topic_assistant_changed" });
    await sendAndWait(hub, "恢复后主动提问", { topicId });
    expect(calls).toBe(3);
    expect((await hub.getTopicView(topicId)).messages.filter(m => m.text === "正常答复")).toHaveLength(2);
  });

  it("rejects stale forms and automatic wake-ups before queuing input for a disabled Agent", async () => {
    const { hub, scripted } = await createHubFixture();
    const a = await hub.collaboration.saveAgent({ name: "Neon", instructions: "", memory: "" });
    const { conversationId } = await hub.getTopicView(a.topicId);
    const conv = (await hub.harness.conversation(conversationId as ConversationId, BG))!;
    const card = await hub.uiCards.show(makeUiFormCard(), { conversationId, callId: "form" });
    await hub.collaboration.saveAgent({ ...draft(a), enabled: false });
    await expect(hub.uiCards.submit({ commandId: "send", cardId: card.cardId, revision: card.revision, actionId: card.actions[0]!.id,
      values: { name: "Example" } }, { conversationId })).rejects.toMatchObject({ code: "workspace_agent_disabled" });
    await hub.harness.commit(async tx => {
      const state = await tx.doc(KuloStateDoc);
      const data = { eventKind: "assistant_proactive_wake" };
      expect(await submitAutomaticChatInput(tx, conv, { type: "input", content: "wake",
        entry: { kind: CoordinatorEventEntry.kind, data } }, { independentPlan: true })).toBeUndefined();
      const result = await submitWakeOrContextOnly(tx, conv, state, { requestId: "test-wake", content: "wake", entryData: data });
      expect(result.submissionId).toBeUndefined();
      expect(result.acpRelay).toBeUndefined();
    }, BG);
    expect(scripted!.calls).toHaveLength(0);
  });

  it("removes only the disabled participants from a queued group, preserving later speakers' efforts", async () => {
    const entered = createGate(), release = createGate();
    const { hub } = await createHubFixture({ respond: async () => {
      entered.resolve();
      await release.promise;
      return "完成";
    } });
    const ws = hub.collaboration;
    const neon = await ws.saveAgent({ name: "Neon", instructions: "", memory: "" });
    const writer = await ws.saveAgent({ name: "Writer", instructions: "", memory: "" });
    const last = await ws.saveAgent({ name: "Reader", instructions: "", memory: "" });
    const members = ["kulo", neon.id, writer.id, last.id];
    const group = await ws.saveTopic({ title: "讨论", members, adminId: neon.id });
    const topicId = group.id;
    const text = "@Kulo @Neon @Writer @Reader 依次答一次";
    await hub.sendUserMessage(text, { topicId, requestId: randomUUID(), ...picked(text, mainMember, neon, writer, last) });
    await entered.promise;
    try {
      for (const a of [neon, writer]) await ws.saveAgent({ ...draft(a), enabled: false });
    } finally { release.resolve(); }
    const view = await waitForTopicSettled(hub, topicId);
    expect(view.messages.filter(m => m.role === "assistant").map(m => m.author?.id)).toEqual(["kulo", last.id]);
    expect((await ws.getEfforts(topicId)).members.map(m => m.id)).toEqual(["kulo", last.id]);
    for (const a of [neon, writer]) {
      const content = "@" + a.name + " 帮忙";
      await expect(hub.sendUserMessage(content, { topicId, ...picked(content, a) })).rejects.toMatchObject({ code: "workspace_agent_disabled" });
    }
    await sendAndWait(hub, "@Kulo @Reader 再说一次", { topicId, ...picked("@Kulo @Reader", mainMember, last) });
    const after = await waitForTopicSettled(hub, topicId);
    expect(after.messages.filter(m => m.role === "assistant").map(m => m.author?.id)).toEqual(["kulo", last.id, "kulo", last.id]);
  });

  it("closes existing side questions and calls and blocks new ones while disabled", async () => {
    const { hub } = await createHubFixture();
    const e = await hub.collaboration.saveAgent({ ...draft((await hub.collaboration.listAgents())[2]!), enabled: true });
    const topicId = e.topicId;
    const side = await hub.sideQuestions.createSideQuestion(topicId);
    await hub.voice.configure({
      expectedRevision: (await hub.voice.snapshot()).revision,
      call: { enabled: true, provider: "openai", modelId: "gpt-live-1.1", voice: "marin", apiKey: "fixture-voice" },
    });
    const call = () => hub.voiceCalls.create({ topicId, clientId: "web", principalId: "local", commandId: randomUUID() });
    await call();
    expect(hub.voiceCalls.hasActiveOrPendingCallForTopic(topicId)).toBe(true);
    const off = await hub.collaboration.saveAgent({ ...draft(e), enabled: false });
    expect.soft(await hub.sideQuestions.getActiveSideQuestion(topicId)).toBeNull();
    expect.soft(hub.voiceCalls.hasActiveOrPendingCallForTopic(topicId)).toBe(false);
    await expect(hub.sideQuestions.createSideQuestion(topicId)).rejects.toMatchObject({ code: "workspace_agent_disabled" });
    await expect(call()).rejects.toMatchObject({ code: "workspace_agent_disabled" });
    await hub.collaboration.saveAgent({ ...draft(off), enabled: true });
    await expect(hub.sideQuestions.sendMessage(side.record.id, { question: "旧支线" })).rejects.toMatchObject({ code: "side_question_closed" });
  });

  it("does not contact the model for a late durable submission after shutdown", async () => {
    const { hub, scripted } = await createHubFixture();
    const e = await hub.collaboration.saveAgent({ ...draft((await hub.collaboration.listAgents())[2]!), enabled: true });
    const direct = (await hub.listTopics()).find(t => t.id === e.topicId)!;
    const conv = (await hub.harness.conversation(direct.conversationId as ConversationId, BG))!;
    await hub.collaboration.saveAgent({ ...draft(e), enabled: false });
    await conv.submit({ type: "input", content: "已在旧客户端排队的任务" }, BG);
    await conv.waitForIdle(BG);
    expect(scripted!.calls).toHaveLength(0);
  });

  it("keeps conversational preferences separate from the specialist editor and protects them while disabled", async () => {
    const { hub } = await createHubFixture();
    const ws = hub.collaboration;
    const current = async () => (await ws.listAgents())[2]!;
    await ws.saveAgent({ ...draft(await current()), enabled: true });
    const topicId = (await current()).topicId;
    const preferences = async () => (await hub.harness.snapshot(KuloStateDoc, BG))?.workspaceMemory?.entries
      .filter(e => e.owner === "evolver").map(e => e.text);
    await sendAndWait(hub, "以后写报告用中文。", { topicId });
    const remembered = await preferences();
    expect(remembered?.[0]).toContain("写报告用中文");
    const e = await current();
    expect(e).toMatchObject({ memory: "", instructions: "", bindingRevision: 2 });
    const off = await ws.saveAgent({ ...draft(e), enabled: false });
    expect(await preferences()).toEqual(remembered);
    await expect(sendAndWait(hub, "告诉 Evolver，以后写报告改用英文。", { topicId: "root" }))
      .rejects.toMatchObject({ code: "workspace_agent_disabled" });
    expect(await preferences()).toEqual(remembered);
    const on = await ws.saveAgent({ ...draft(off), enabled: true, name: "复盘助手" });
    expect(await preferences()).toEqual(remembered);
    await ws.saveAgent({ ...draft(on), enabled: false });
    await sendAndWait(hub, "请删除复盘助手的写报告用中文的偏好。", { topicId: "root" });
    expect(await preferences()).toEqual([]);
  });

  it("skips a disabled member queued behind another speaker without interrupting the group", async () => {
    const entered = createGate(), release = createGate();
    const { hub } = await createHubFixture({ respond: async () => {
      entered.resolve();
      await release.promise;
      return "完成";
    } });
    const ws = hub.collaboration;
    const [main, , rawEvolver] = await ws.listAgents();
    const e = await ws.saveAgent({ ...draft(rawEvolver!), enabled: true });
    const members = [main!.id, e.id];
    const group = await ws.saveTopic({ title: "群聊", members, adminId: e.id });
    const topicId = group.id;
    const text = "@Kulo @Evolver 依次答一次";
    await hub.sendUserMessage(text, { topicId, requestId: randomUUID(), ...picked(text, main!, e) });
    await entered.promise;
    const off = await ws.saveAgent({ ...draft(e), enabled: false });
    release.resolve();
    const groupView = await waitForTopicSettled(hub, topicId);
    expect(groupView.messages.filter(m => m.role === "assistant").map(m => m.author?.id)).toEqual([main!.id]);
    const st = (await hub.harness.snapshot(KuloStateDoc, BG))!;
    expect(st.workspaceReplies?.[group.conversationId]?.remaining).toEqual([]);
    expect(st.topics![topicId]?.collaboration?.members).toEqual(members);
    await expect(ws.saveTopic({ title: "新群", members })).rejects.toMatchObject({ code: "workspace_agent_disabled" });
    const options = { topicId, ...picked("@Evolver", e!) };
    await expect(hub.sendUserMessage("@Evolver 帮忙", options)).rejects.toMatchObject({ code: "workspace_agent_disabled" });
    const item = await ws.saveTopic({ title: "新事项", parentId: group.id });
    expect(item.collaboration?.members).toEqual([main!.id]);
    expect(item.collaboration?.adminId).toBeUndefined();
    await ws.saveAgent({ ...draft(off), enabled: true });
    await sendAndWait(hub, "@Evolver 帮忙", options);
    expect((await hub.getTopicView(topicId)).messages.at(-1)?.author?.id).toBe(e!.id);
  });
  it("shows each speaker only its current tools and fixed instructions in live model requests", async () => {
    const { hub, scripted } = await createHubFixture();
    const ws = hub.collaboration;
    const [, planner, rawEvolver] = await ws.listAgents();
    const evolver = await ws.saveAgent({ ...draft(rawEvolver!), enabled: true });
    const custom = await ws.saveAgent({ name: "Helper", instructions: "custom-direct", memory: "" });
    const group = await legacyPlanTopic(hub, "Project", [custom.id, planner!.id, evolver!.id]);
    const ask = async (topicId: string, text = "你好", selected?: WorkspaceAgent) => {
      await sendAndWait(hub, text, { topicId, ...selected && picked(text, selected) });
      await waitForTopicSettled(hub, topicId);
      const ctx = scripted!.calls.at(-1)!.ctx;
      return { tools: [...collectContextTools(ctx)], system: extractSystemText(ctx) };
    };
    const plan = await ask(planner!.topicId);
    const run = await ask(evolver!.topicId);
    const ordinary = await ask(custom.topicId);
    const shared = await ask(group.id, "@Evolver 帮我看看", evolver!);
    expect.soft(plan.system).toContain("Kulo's built-in plan management service");
    expect.soft(run.system).toContain("Your fixed role is Evolver");
    expect.soft(ordinary.system).toContain("custom-direct");
    expect.soft(shared.system).toContain("This is a shared discussion");
    expect.soft(plan.tools).toEqual(expect.arrayContaining(["kulo_service", "kulo_main_checkin", "kulo_assistant_watch"]));
    expect.soft(run.tools).toEqual(expect.arrayContaining(["kulo_service", "kulo_evolve"]));
    expect.soft(ordinary.tools).toEqual(expect.arrayContaining(["kulo_service", "kulo_dispatch"]));
    const controls = ["kulo_evolve", "kulo_main_checkin", "kulo_assistant_watch", "kulo_schedule"];
    expect.soft(ordinary.tools.filter(t => controls.includes(t))).toEqual([]);
    expect.soft(shared.tools.filter(t => [...controls, "kulo_service", "kulo_dispatch"].includes(t))).toEqual([]);
    expect.soft(plan.tools.some(t => ["kulo_dispatch", "kulo_evolve"].includes(t))).toBe(false);
    expect.soft(run.tools.some(t => ["kulo_dispatch", "kulo_assistant_watch"].includes(t))).toBe(false);
  });

  it("upgrades twice without claiming names, losing history or replacing existing model bindings", async () => {
    const legacy = await createHubFixture(twoModels);
    const { stateDir, identityDir, localEnvRoot } = legacy;
    const restart = () => createHubFixture({ ...twoModels, config: { ...twoModels.config, stateDir, identityDir, localEnvRoot } });
    // Model an existing database with only custom workspace records and a
    // separate provider selection for its former background chat engine.
    await legacy.hub.harness.commit(async tx => {
      const st = await tx.doc(KuloStateDoc);
      delete st.workspaceModelsMigrated;
      (await tx.doc(AssistantDoc)).backgroundModel = {
        mode: "kulo-provider", providerId: second.defaultProvider, modelId: second.defaultModel, revision: 3,
      };
      for (const id of ["orchestrator", "evolver", "kulo"]) {
        const a = st.workspaceAgents?.[id];
        if (!a) continue;
        if (a.topicId !== "root") {
          const topic = st.topics![a.topicId]!;
          delete st.conversationToTopic![String(topic.conversationId)];
          delete st.topics![a.topicId];
        }
        delete st.workspaceAgents![id];
      }
    }, BG);
    const people: WorkspaceAgent[] = [];
    for (const name of ["ORCHESTRATOR", "Orchestrator 2", "Ｅｖｏｌｖｅｒ"]) {
      people.push(await legacy.hub.collaboration.saveAgent({ name, instructions: "custom", memory: "private" }));
    }
    await sendAndWait(legacy.hub, "旧成员历史消息", { topicId: people[0]!.topicId });
    await legacy.close();
    const upgraded = await restart();
    const { hub } = upgraded;
    const ws = hub.collaboration;
    await ws.ensureSystemAgents(BG, first);
    const list = await ws.listAgents();
    expect(list.slice(3)).toEqual(people);
    expect(list[1]).toMatchObject({ id: "orchestrator", name: "Orchestrator 3", assistant: second });
    expect(list[2]).toMatchObject({ id: "evolver", name: "Evolver 2", avatar: "programmer", enabled: false });
    const st = (await hub.harness.snapshot(KuloStateDoc, BG))!;
    const cfg = (await hub.harness.snapshot(KuloSettingsDoc, BG))!;
    expect(st.topics![list[1]!.topicId]?.assistant).toEqual(second);
    expect(st.topics![list[2]!.topicId]?.assistant).toEqual(list[0]!.assistant);
    expect(workspaceCandidates(st, st.topics!.root!.conversationId, cfg).map(a => a.id)).toEqual(people.map(a => a.id));
    expect(Object.values(st.topics!).filter(t => t.collaboration?.kind === "direct")).toHaveLength(5);
    const renamed = await ws.saveAgent({ ...draft(list[1]!), name: "计划", avatar: "cat" });
    const enabledEvolver = await ws.saveAgent({ ...draft(list[2]!), enabled: true });
    await upgraded.close();
    const next = await restart();
    expect(await next.hub.collaboration.listAgents()).toEqual([list[0], renamed, enabledEvolver, ...people]);
    expect((await next.hub.listTopics()).filter(t => t.collaboration?.kind === "direct")).toHaveLength(5);
    const history = (await next.hub.getTopicView(people[0]!.topicId)).messages;
    expect(history.some(m => m.text === "旧成员历史消息")).toBe(true);
    expect(history.at(-1)?.author?.id).toBe(people[0]!.id);
  });

  it("persists one primary identity and two direct conversations without allocating twice on restart", async () => {
    const fx = await createHubFixture();
    const { hub, stateDir, identityDir, localEnvRoot } = fx;
    const agents = await hub.collaboration.listAgents();
    expect(agents.map(a => a.id)).toEqual(["kulo", "orchestrator", "evolver"]);
    expect(agents.map(a => a.systemRole)).toEqual(agents.map(a => a.id));
    const state = (await hub.harness.snapshot(KuloStateDoc, BG))!;
    for (const a of agents) {
      expect(state.workspaceAgents?.[a.id]).toMatchObject({
        id: a.id, systemRole: a.id, enabled: a.id !== "evolver", topicId: a.topicId,
        ...(a.id === "evolver" ? { avatar: "programmer" } : {}),
      });
      if (a.id === "kulo") continue;
      expect(a.assistant).toBeUndefined();
      expect(state.topics![a.topicId]?.collaboration).toMatchObject({
        kind: "direct", members: [a.id], enabled: a.id !== "evolver",
        ...(a.id === "evolver" ? { avatar: "programmer" } : {}),
      });
    }
    const topics = await hub.listTopics();
    await hub.collaboration.ensureSystemAgents();
    expect(await hub.listTopics()).toEqual(topics);
    await fx.close();
    const next = await createHubFixture({ config: { stateDir, identityDir, localEnvRoot } });
    expect(await next.hub.collaboration.listAgents()).toEqual(agents);
    expect(await next.hub.listTopics()).toEqual(topics);
    // Existing installations keep their Evolver enabled state and avatar across restarts.
    const existing = await next.hub.collaboration.saveAgent({ ...draft(agents[2]!), enabled: true, avatar: "mini-astro" });
    await next.close();
    const reopened = await createHubFixture({ config: { stateDir, identityDir, localEnvRoot } });
    expect((await reopened.hub.collaboration.listAgents())[2]).toEqual(existing);
  });
});
