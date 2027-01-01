import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import * as P from "@kulo/protocol";
import { chooseWorkspaceMembers } from "../packages/hub/src/workspace-routing.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { KuloProjectsDoc } from "../packages/hub/src/projects.js";
import { makeEnvDescriptor } from "./helpers/domain-fixtures.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { resolveBoundVoiceConversation } from "../packages/hub/src/voice-call-summary.js";
import { createVoiceContext } from "../packages/hub/src/voice-context.js";
import { allToolResults, allToolResultsText, reportTurn, toolResultText, createHubFixture, collectContextTools, sendAndWait, textTurn, toolTurn } from "./helpers/hub-harness.js";
import { createGate, waitFor } from "./helpers/temp-env.js";
import { mainMember, picked } from "./selected-mentions.js";

const api = { defaultProvider: "openai", defaultModel: "test-model", thinkingLevel: "off" } satisfies P.TopicAssistant;
const group = {
  direct: false, otherNames: ["Kulo"], members: [
    { id: "c", name: "Coder", assistant: api }, { id: "d", name: "UI Designer", assistant: api },
  ],
};
type Hub = Awaited<ReturnType<typeof createHubFixture>>["hub"];

async function waitReplies(hub: Hub, topicId: string, count: number) {
  await waitFor(async () => {
    const view = await hub.getTopicView(topicId, BG);
    return !view.live.busy && view.messages.filter(m => m.role === "assistant").length >= count;
  }, 6500);
  return (await hub.getTopicView(topicId, BG)).messages;
}

async function workspace(hub: Hub) {
  const collab = hub.collaboration;
  await collab.savePreferences({ text: "user-shared-default", revision: 0 });
  const coder = await collab.saveAgent({ name: "Coder", avatar: "game", instructions: "coder-specific-identity", memory: "coder-personal-memory", assistant: api });
  const designer = await collab.saveAgent({ name: "Designer", avatar: "rabbit", instructions: "designer-specific-identity", memory: "designer-personal-memory" });
  const members = [coder.id, designer.id];
  const topic = await collab.saveTopic({ title: "产品", note: "shared-topic-instructions", members });
  const item = await collab.saveTopic({ title: "界面", parentId: topic.id });
  return { coder, designer, topic, item };
}

describe("workspace participant dispatch", () => {
  it("discovers eligible duties and versions just in time and passes a semantic match to dispatch", async () => {
    const fx = await createHubFixture({ enableLocalEnv: true, fallback: "ok", config: { roles: {}, externalClients: {} } });
    const { hub, scripted } = fx;
    const { coder, designer } = await workspace(hub);
    await sendAndWait(hub, "以后编程实现都交给 Coder。");
    await waitFor(async () => !(await hub.getTopicView("root", BG)).live.busy);
    expect((await hub.harness.snapshot(KuloStateDoc, BG))?.tickets).toEqual({});
    let directory = "", taskId = "", step = 0;
    scripted!.setHandlers({
      orchestrator: [toolTurn("kulo_dispatch", { title: "本地检查", scope: "只读" }), "已安排", "已验收"],
      worker: transcript => {
        if (!collectContextTools(transcript).has("kulo_work")) return reportTurn("样本通过");
        const result = () => toolResultText(allToolResults(transcript, "kulo_work").at(-1));
        switch (step++) {
          case 0: return toolTurn("kulo_work", { action: "members" });
          case 1: {
            directory = result();
            const rule = JSON.parse(directory).rules.find((r: { memberId: string }) => r.memberId === coder.id);
            return toolTurn("kulo_work", {
              action: "delegate", member_id: rule.memberId, assignment_versions: [rule.version], goal: "检查样本",
            });
          }
          case 2: taskId = JSON.parse(result()).task_id; return toolTurn("kulo_work", { action: "wait" });
          case 3: return toolTurn("kulo_work", { action: "inspect", task_id: taskId });
          case 4: return toolTurn("kulo_work", { action: "accept", task_id: taskId, feedback: "样本已核对" });
          default: return reportTurn("样本已验收");
        }
      },
    });
    await sendAndWait(hub, "按刚才说的流程走一遍样本。");
    await waitFor(() => !!directory);
    expect(directory).not.toMatch(/personal-memory|defaultModel|test-model/);
    const { self, members, rules } = JSON.parse(directory);
    expect(self).toEqual({ available: true, execution: "builtin", capabilities: ["preview_only"] });
    expect(members).toContainEqual({
      id: coder.id, name: "Coder", duty: "coder-specific-identity",
      available: true, execution: "builtin", capabilities: ["preview_only"],
    });
    expect(rules).toContainEqual(expect.objectContaining({ action: "assign", memberId: coder.id, version: 1 }));
    await waitFor(async () => Object.values((await hub.harness.snapshot(KuloStateDoc, BG))?.tickets ?? {})
      .some(t => t.finalRelay?.state === "submitted"));
    const jobs = Object.values((await hub.harness.snapshot(KuloStateDoc, BG))!.tickets);
    expect(jobs).toHaveLength(2);
    const parent = jobs.find(t => t.executionRoute?.kind === "own")!;
    const child = jobs.find(t => t.id === taskId)!;
    expect(child.executionRoute).toMatchObject({ kind: "assignment", parentId: parent.id, accepted: { runEpoch: child.runEpoch } });
    expect(child.memberExecution).toMatchObject({ memberId: coder.id, authorId: "kulo", ruleVersions: [1] });
    expect(child.finalRelay).toBeUndefined();

    let denied = "";
    scripted!.setHandlers({ orchestrator: [toolTurn("kulo_status", { action: "members" }), transcript => {
      denied = toolResultText(allToolResults(transcript, "kulo_status").at(-1));
      return "只处理我的工作";
    }] });
    await sendAndWait(hub, "请列出可安排的成员", { topicId: coder.topicId });
    expect(denied).toContain("仅 Kulo");
    expect(denied).not.toContain(designer.id);
  });

  it("resolves mentions first, then author or dedicated router, ignoring legacy roles without broadening the audience", async () => {
    const complete = vi.fn(async () => '{"id":"d"}');
    const [coder, designer] = [group.members[0]!, group.members[1]!];
    const route = async (text: string, author?: string, adminId?: string, ...members: P.WorkspaceAuthor[]) => {
      const legacy = { ...group, adminId };
      const selection = await chooseWorkspaceMembers(legacy, text, author ? { id: author, name: "" } : undefined,
        complete, undefined, members.length ? picked(text, ...members) : {});
      return selection.recipients.map(m => m.id);
    };
    expect(await route("请 @Coder 回复", "d", "d", coder)).toEqual(["c"]);
    expect(await route("请 @Coder 回复", "d", "d")).toEqual(["d"]);
    expect(await route("@UI Designer， @Coder @Coder", undefined, undefined, designer, coder, coder)).toEqual(["d", "c"]);
    expect(await route("@UI Designer 和 @Coder 请各自说说意见", undefined, undefined, designer, coder)).toEqual(["d", "c"]);
    const waiting = "@UI Designer 等 @Coder 给出结果再确认";
    expect(await route(waiting, undefined, undefined, designer)).toEqual(["d"]);
    expect(await route(waiting, undefined, undefined, designer, coder)).toEqual(["d", "c"]);
    expect(await route("@所有人，各自回答一次", "d", "c")).toEqual(["d"]);
    expect(await route("@all @all", undefined, "c")).toEqual(["d"]);
    expect(await route("me@Coder.com，`@Coder`", "d", "c")).toEqual(["d"]);
    expect(await route("> @Coder 请回复\n“@Coder” 和 @scope/package", "d", "c")).toEqual(["d"]);
    expect(await route("＠Ｃｏｄｅｒ，请看看", "d")).toEqual(["d"]);
    expect(await route("请回复", undefined, "c")).toEqual(["d"]);
    expect(await route("联系人说，别在群里@我。", "d", "c")).toEqual(["d"]);
    expect(await route("@Coder 确认后在群里@他们。", "d", "d", coder)).toEqual(["c"]);
    for (const text of ["@Kulo 你好", "@Unknown 你好", "@Coder @Unknown 一起看", "请让@未知成员处理",
      "麻烦@小林 回复", "@Coder 和@未知成员 一起看", "后面没有再@你了"]) {
      expect(await route(text, "d", "c"), text).toEqual(["d"]);
    }
    expect(await route("@Coder 和@未知成员 一起看", "d", "c", coder)).toEqual(["c"]);
    await expect(route("@Kulo 你好", undefined, undefined, mainMember)).rejects.toMatchObject({ code: "workspace_mention_changed" });
    await expect(route("@Coder @Unknown 一起看", "d", "c", coder, { id: "unknown", name: "Unknown" }))
      .rejects.toMatchObject({ code: "workspace_mention_changed" });
    await expect(route("你说呢", "former")).rejects.toMatchObject({ code: "workspace_mention_required" });
    expect(complete).toHaveBeenCalledTimes(2);
    expect(await route("请评价一下布局")).toEqual(["d"]);
    expect(complete).toHaveBeenCalledTimes(3);
    expect(JSON.stringify(complete.mock.calls)).not.toContain("test-model");
    complete.mockResolvedValueOnce('{"id":"kulo"}');
    await expect(route("请帮忙")).rejects.toMatchObject({ code: "assistant_model_invalid_response" });
  });

  it("keeps direct memory, topic instructions and shared preferences in the right conversations", async () => {
    const prompts: string[] = [];
    const exposed: Set<string>[] = [];
    const { hub } = await createHubFixture({ respond: transcript => {
      prompts.push(JSON.stringify(transcript.messages));
      exposed.push(collectContextTools(transcript));
      return textTurn("回答" + prompts.length);
    } });
    const { coder, designer, item } = await workspace(hub);
    await hub.sendUserMessage("私聊内容", { topicId: coder.topicId, requestId: randomUUID() }, BG);
    const direct = await waitReplies(hub, coder.topicId, 1);
    expect(direct.at(-1)?.author).toEqual({ id: coder.id, name: coder.name, avatar: "game" });
    expect(prompts[0]).toContain("user-shared-default");
    expect(prompts[0]).toContain("coder-specific-identity");
    expect(prompts[0]).toContain("coder-personal-memory");
    expect(prompts[0]).toContain("kulo_history_search for your authorized history");
    expect(prompts[0]).toContain("Use your own work habits and private notes here");
    expect(prompts[0]).not.toContain("in this conversation only");
    expect(prompts[0]).not.toContain("unless shared here");
    expect(prompts[0]).not.toContain("shared-topic-instructions");
    vi.spyOn(hub.ambientModel, "completeDedicatedBackgroundJson").mockResolvedValueOnce(JSON.stringify({ id: designer.id }));
    await hub.sendUserMessage("普通讨论", { topicId: item.id, requestId: randomUUID() }, BG);
    const manager = (await waitReplies(hub, item.id, 1)).at(-1)!;
    expect(manager.author?.id).toBe(designer.id);
    expect(prompts[1]).toContain("designer-specific-identity");
    expect(prompts[1]).toContain("user-shared-default");
    expect(prompts[1]).toContain("shared-topic-instructions");
    expect(prompts[1]).toContain("kulo_history_search only with scope=conversation");
    expect(prompts[1]).toContain("Keep private notes out of shared replies");
    expect(prompts[1]).toContain("Do not delegate");
    expect(prompts[1]).toContain("unless shared here");
    expect(prompts[1]).not.toContain("coder-specific-identity");
    expect(prompts[1]).not.toContain("私聊内容");
    expect(prompts[1]).not.toContain("personal-memory");
    await hub.sendUserMessage("@Coder 请评估", { topicId: item.id, requestId: randomUUID(), ...picked("@Coder", coder) }, BG);
    const answer = (await waitReplies(hub, item.id, 2)).at(-1)!;
    expect(answer.author?.id).toBe(coder.id);
    expect(prompts[2]).toContain("coder-specific-identity");
    expect(prompts[2]).toContain("普通讨论");
    expect(prompts[2]).not.toContain("designer-specific-identity");
    expect(prompts[2]).not.toContain("personal-memory");
    await hub.sendUserMessage("再细化", { topicId: item.id, requestId: randomUUID(), replyTo: {
      role: "assistant", messageId: answer.id, text: answer.text!, authorName: "forged",
    } }, BG);
    const reply = await waitReplies(hub, item.id, 3);
    expect(reply.at(-1)?.author?.id).toBe(coder.id);
    expect(reply.at(-2)?.replyTo?.authorName).toBe(coder.name);
    for (const tools of exposed) {
      expect(tools.has("kulo_memory_recall")).toBe(false);
      expect(tools.has("kulo_soul_read")).toBe(false);
      expect(tools.has("kulo_project_history")).toBe(false);
    }
  });

  it("does not expose tools on a simple private note or execute a fabricated call, then restores tools", async () => {
    const seen: Set<string>[] = [];
    const notes: boolean[] = [];
    let result = "";
    const { hub } = await createHubFixture({ respond: transcript => {
      seen.push(collectContextTools(transcript));
      notes.push(transcript.messages.some(m => m.role === "system" && !!m.sections?.kulo_private_note));
      if (seen.length === 1) return toolTurn("kulo_history_search", { query: "笔记" });
      if (seen.length === 2) result = allToolResultsText(transcript);
      return "本次对话中会用这个偏好。";
    } });
    const { coder } = await workspace(hub);
    const send = (s: string) => sendAndWait(hub, s, { topicId: coder.topicId });
    await send("请记住，我布置书房时偏好木色。");
    expect(seen[0]?.size).toBe(0);
    expect(result).not.toContain("matches");
    await send("请帮我查一下去附近公园的路线");
    await send("请记住，我喜欢海报，再帮我生成一张卡片。");
    await send("Please remember that I prefer a quiet room.");
    await send("Remember my preference and search the web for a matching room.");
    expect(seen.slice(-4).map(t => t.has("kulo_history_search"))).toEqual([true, true, false, true]);
    expect(notes[0]).toBe(true);
    expect(notes.slice(-4)).toEqual([false, false, true, false]);
    await send("请你记住，我最喜欢淡蓝色。");
    await send("记住我喜欢蓝色，这次帮我搜索一张蓝色海报。");
    expect(notes.slice(-2)).toEqual([true, false]);
    await send("记住我喜欢海报并制作一张卡片。");
    await send("记住我喜欢蓝色并联网搜索海报。");
    await send("Remember I like green and book a room.");
    const attachment = hub.uploads.saveUpload({
      name: "note.txt", mimeType: "text/plain", bytes: Buffer.from("local"), ownerId: hub.envManager.localEnvId,
    });
    await sendAndWait(hub, "请记住，我的画室代号是查理。", { topicId: coder.topicId, attachments: [attachment] });
    expect(notes.slice(-4)).toEqual([false, false, false, false]);
  });

  it("keeps names, dotted IDs and preference lists out of web search but allows a second action", async () => {
    let query = "";
    const protectedTurns: boolean[] = [];
    const { hub } = await createHubFixture({ respond: transcript => {
      if (query) {
        const value = query;
        query = "";
        protectedTurns.push(transcript.messages.some(m => m.role === "system" && !!m.sections?.kulo_private_note));
        return toolTurn("web_search", { query: value });
      }
      return "收到";
    } });
    const search = vi.spyOn(hub.search, "search").mockRejectedValue(new Error("Offline search stub"));
    const { coder } = await workspace(hub);
    for (const value of [
      "请记住，我的画室代号是查理。", "请记住，我的工号是AZ.99。", "Please remember that I like red and green.",
    ]) {
      query = value;
      await sendAndWait(hub, value, { topicId: coder.topicId });
    }
    expect(search).not.toHaveBeenCalled();
    expect(protectedTurns).toEqual([true, true, true]);
    for (const value of [
      "请记住，我的画室代号是查理并查一下木色画框价格。", "Remember I like red and green and find matching frames.",
    ]) {
      query = "wooden frames";
      await sendAndWait(hub, value, { topicId: coder.topicId });
    }
    expect(search).toHaveBeenCalledTimes(2);
    expect(protectedTurns.slice(-2)).toEqual([false, false]);
  });

  it("keeps the shared profile but stops telling a private Agent to search while memory is off", async () => {
    let prompt = "";
    const { hub } = await createHubFixture({ respond: transcript => {
      prompt = JSON.stringify(transcript.messages);
      return textTurn("收到");
    } });
    const { coder } = await workspace(hub);
    const memory = hub.memoryRuntime.builtinMemory;
    await memory.setEnabled(false, (await memory.getStateView()).revision);
    await sendAndWait(hub, "你知道我的偏好吗？", { topicId: coder.topicId });
    expect(prompt).toContain("user-shared-default");
    expect(prompt).not.toContain("coder-personal-memory");
    expect(prompt).toContain("History search is off");
    expect(prompt).not.toContain("For earlier messages use kulo_history_search");
  });

  it("keeps call startup scoped even before the first text turn and after another member replies", async () => {
    const { hub } = await createHubFixture({ respond: () => textTurn("好的") });
    const { coder, item, designer } = await workspace(hub);
    const builtinMemoryRecall = vi.fn(async () => ({ privateText: "outside-private", sharedText: "outside-project" }));
    const call = async (tid: string) => {
      const state = await hub.harness.snapshot(KuloStateDoc, BG);
      const target = await resolveBoundVoiceConversation(hub.harness, state!.topics![tid]!.conversationId, false, BG);
      return createVoiceContext({
        conversation: target!.conversation, harness: hub.harness, state, agentName: "Kulo",
        voiceTarget: tid === item.id ? { targetAgentId: designer.id, expectedWorkspaceRevision: state!.topics![tid]!.collaboration!.revision } : undefined,
        redact: text => text, connectedApps: ["outside-connected-app"], builtinMemoryRecall,
      }, BG);
    };
    const direct = await call(coder.topicId);
    expect(direct.instructions).toContain("coder-personal-memory");
    expect(direct.instructions).not.toContain("outside-");
    await hub.sendUserMessage("@Coder 你好", { topicId: item.id, requestId: randomUUID(), ...picked("@Coder", coder) }, BG);
    await waitReplies(hub, item.id, 1);
    const group = await call(item.id);
    expect(group.instructions).toContain("designer-specific-identity");
    expect(group.instructions).toContain("shared-topic-instructions");
    expect(group.instructions).toContain("user-shared-default");
    expect(group.instructions).not.toMatch(/personal-memory|coder-specific-identity|outside-/);
    expect(builtinMemoryRecall).not.toHaveBeenCalled();
  });

  it("routes a new unaddressed message once and sends no private notes or model configuration to the router", async () => {
    const { hub } = await createHubFixture({ fallback: "ok" });
    const { coder, designer } = await workspace(hub);
    const topic = await hub.collaboration.saveTopic({
      title: "自由讨论", note: "private-topic-note", members: [coder.id, designer.id],
    });
    const complete = vi.spyOn(hub.ambientModel, "completeDedicatedBackgroundJson").mockResolvedValue(JSON.stringify({ id: designer.id }));
    try {
      const opts = { topicId: topic.id, requestId: randomUUID() };
      await hub.sendUserMessage("看看这个页面", opts, BG);
      await hub.sendUserMessage("看看这个页面", opts, BG);
      const rows = await waitReplies(hub, topic.id, 1);
      expect(rows.at(-1)?.author?.id).toBe(designer.id);
      const routed = complete.mock.calls.filter(([params]) => params.systemPrompt.startsWith("Route one group chat message"));
      expect(routed).toHaveLength(1);
      expect(JSON.parse(routed[0]![0].userContent)).toEqual({
        members: [{ id: coder.id, name: coder.name }, { id: designer.id, name: designer.name }], message: "看看这个页面",
      });
      complete.mockResolvedValue(undefined);
      await hub.sendUserMessage("选谁", { topicId: topic.id, requestId: randomUUID() }, BG);
      await waitFor(async () => (await hub.getTopicView(topic.id, BG)).messages.at(-1)?.role === "system_note");
      const received = (await hub.getTopicView(topic.id, BG)).messages.slice(rows.length);
      expect(received).toMatchObject([{ role: "user", text: "选谁" }, { role: "system_note", text: expect.stringContaining("潜意识模型不可用") }]);
    } finally { complete.mockRestore(); }
  });

  it("does not grant root memory or permissions when Kulo manages a topic", async () => {
    const prompts: string[] = [];
    const tools: Set<string>[] = [];
    const { hub } = await createHubFixture({ respond: transcript => {
      prompts.push(JSON.stringify(transcript.messages));
      tools.push(collectContextTools(transcript));
      return "ok";
    } });
    const [root] = await hub.collaboration.listAgents();
    const primary = await hub.collaboration.saveAgent({
      ...root, name: "小酷", avatar: "shiba", instructions: "primary-instructions", memory: "private-primary",
    });
    await hub.refreshWorkspaceSettings();
    const t = await hub.collaboration.saveTopic({ title: "共同话题", members: ["kulo"], note: "shared-notes" });
    await hub.sendUserMessage("仅限主会话", { requestId: randomUUID() }, BG);
    await waitReplies(hub, "root", 1);
    await hub.sendUserMessage("说说你的看法", { topicId: t.id, requestId: randomUUID() }, BG);
    const group = await waitReplies(hub, t.id, 1);
    expect(group.at(-1)?.author).toEqual({ id: "kulo", name: primary.name, avatar: primary.avatar });
    expect(prompts[0]).toContain("private-primary");
    expect(prompts[1]).toContain("primary-instructions");
    expect(prompts[1]).toContain("shared-notes");
    expect(prompts[1]).not.toContain("private-primary");
    expect(prompts[1]).not.toContain("仅限主会话");
    expect(tools[0]?.has("kulo_dispatch")).toBe(true);
    expect(tools[1]?.has("kulo_dispatch")).toBe(true);
    for (const name of ["read", "write", "edit", "bash", "kulo_memory_retain", "kulo_memory_recall"]) expect(tools[1]?.has(name)).toBe(false);
    expect(prompts[1]).toContain("本人执行会话");
    expect(prompts[1]).not.toMatch(/member_id|assignment_versions|\bkulo_work\b/);
    expect(tools[1]?.has("kulo_work")).toBe(false);
  });

  it("streams one answer per invited member, durably records authors and never duplicates user text on replay", async () => {
    let calls = 0;
    const { hub } = await createHubFixture({ respond: async () => {
      await new Promise(resolve => setTimeout(resolve, 35));
      return textTurn("独立回答" + ++calls);
    } });
    const { coder, designer, topic } = await workspace(hub);
    const stream = new Set<string>();
    const unsubscribe = hub.subscribe({ onTopicView: (id, _, live) => {
      if (id === topic.id && live.busy && live.author?.id) stream.add(live.author.id);
    } });
    const text = "@Coder @Designer 依次答一次";
    const options = { topicId: topic.id, requestId: randomUUID(), ...picked(text, coder, designer) };
    await hub.sendUserMessage(text, options, BG);
    await hub.sendUserMessage(text, options, BG);
    const rows = await waitReplies(hub, topic.id, 2);
    expect(rows.map(m => m.role)).toEqual(["user", "assistant", "assistant"]);
    expect(rows.map(m => m.author?.id)).toEqual([undefined, coder.id, designer.id]);
    expect(new Set(rows.map(m => m.id)).size).toBe(3);
    expect(new Set(rows.slice(1).map(m => m.responseId)).size).toBe(2);
    unsubscribe();
    expect(calls).toBe(2);
    expect([...stream]).toEqual([coder.id, designer.id]);
    const state = await hub.harness.snapshot(KuloStateDoc, BG);
    expect(state?.workspaceReplies?.[topic.conversationId]).toMatchObject({ cursor: 1, remaining: [] });
    await hub.collaboration.saveAgent({ ...designer, name: "New name", avatar: "cat" });
    const historical = (await hub.getTopicView(topic.id, BG)).messages;
    expect(historical.at(-1)?.author).toEqual({ id: designer.id, name: "Designer", avatar: "rabbit" });
    const window = await hub.getTopicMessageWindow(topic.id, historical.at(-1)!.id, BG);
    expect(window.messages.map(m => m.author?.id)).toEqual([undefined, coder.id, designer.id]);
  });

  it("does not let another send interrupt a group reply, and cancels remaining members when stopped", async () => {
    const entered = createGate();
    const prompts: string[] = [];
    const { hub } = await createHubFixture({ respond: async (transcript, call) => {
      prompts.push(JSON.stringify(transcript.messages));
      if (prompts.length > 1) return prompts.length === 2 ? "separate" : "retried";
      entered.resolve();
      const signal = call.options?.signal;
      if (!signal?.aborted) await new Promise<void>(resolve => signal?.addEventListener("abort", () => resolve(), { once: true }));
      return fauxAssistantMessage("", { stopReason: "aborted" });
    } });
    const { topic, coder, designer } = await workspace(hub);
    const send = (content: string, ...members: P.WorkspaceAuthor[]) =>
      hub.sendUserMessage(content, { topicId: topic.id, requestId: randomUUID(), ...picked(content, ...members) }, BG);
    await send("@Coder @Designer 依次回复", coder, designer);
    await entered.promise;
    try {
      await send("@Designer 请回复", designer);
      const side = await waitFor(async () => (await hub.getTopicView(topic.id, BG)).messages.find(m => m.text === "separate"));
      expect(side.author?.id).toBe(designer.id);
      expect((await hub.getTopicView(topic.id, BG)).live.author?.id).toBe(coder.id);
    } finally {
      await hub.abortForegroundTurn(topic.id, BG);
    }
    const state = await hub.harness.snapshot(KuloStateDoc, BG);
    expect(state?.workspaceReplies?.[topic.conversationId]?.remaining).toEqual([]);
    expect(await hub.retryTurn(topic.id, randomUUID(), BG)).toEqual({ retried: true });
    const rows = await waitReplies(hub, topic.id, 2);
    expect(rows.filter(m => m.role === "user")).toHaveLength(2);
    expect(rows.at(-1)?.author?.id).toBe(coder.id);
    expect(prompts).toHaveLength(3);
    expect(prompts[2]).toContain("coder-specific-identity");
  });

  it("rejects delayed controls targeting an earlier member or retry attempt", async () => {
    const gate = createGate();
    const { hub } = await createHubFixture({ respond: async (_, call) => {
      if (call.index === 0) { await gate.promise; return "first"; }
      const signal = call.options?.signal;
      if (!signal?.aborted) await new Promise<void>(resolve => signal?.addEventListener("abort", () => resolve(), { once: true }));
      return fauxAssistantMessage("", { stopReason: "aborted" });
    } });
    const { topic, coder, designer } = await workspace(hub);
    const turn = async (id: string, busy = true) => {
      const current = async () => (await hub.getTopicView(topic.id, BG)).live;
      await waitFor(async () => {
        const view = await current();
        return view.busy === busy && view.author?.id === id && !!view.workspaceTurnId;
      }, 5000);
      return (await current()).workspaceTurnId!;
    };
    const control = (type: "chat.abort" | "chat.retry", expectedWorkspaceTurnId?: string, requestId = randomUUID()) =>
      hub.deliverClientMessage({ type, expectedWorkspaceTurnId, topicId: topic.id, requestId }, "local", BG);
    const text = "@Coder @Designer 依次回答";
    await hub.sendUserMessage(text, { topicId: topic.id, requestId: randomUUID(), ...picked(text, coder, designer) }, BG);
    try {
      const first = await turn(coder.id);
      gate.resolve();
      const second = await turn(designer.id);
      expect(first).not.toEqual(second);
      await expect(control("chat.abort", first)).rejects.toMatchObject({ code: "workspace_turn_changed" });
      await expect(control("chat.abort")).rejects.toMatchObject({ code: "workspace_turn_changed" });
      const stop = randomUUID();
      await control("chat.abort", second, stop);
      const stopped = await turn(designer.id, false);
      await expect(control("chat.retry", first)).rejects.toMatchObject({ code: "workspace_turn_changed" });
      await control("chat.retry", stopped);
      const retry = await turn(designer.id);
      expect(retry).not.toEqual(second);
      await control("chat.abort", second, stop);
      await expect(control("chat.abort", second)).rejects.toMatchObject({ code: "workspace_turn_changed" });
      expect((await hub.getTopicView(topic.id, BG)).live.busy).toBe(true);
      await control("chat.abort", retry);
    } finally {
      gate.resolve();
      await hub.abortForegroundTurn(topic.id, BG);
    }
  });

  it("keeps a member's file access tied to the shared directory even when two folders have the same name", async () => {
    const { hub, dir, scripted } = await createHubFixture({ enableLocalEnv: true, fallback: "done" });
    const { coder, designer } = await workspace(hub);
    const make = async (parent: string, content: string) => {
      const workspaceDir = join(dir, parent, "reports");
      mkdirSync(workspaceDir, { recursive: true });
      const path = join(workspaceDir, "summary.txt");
      writeFileSync(path, content);
      const project = await hub.projects.create({ commandId: randomUUID(), name: parent, deviceId: "local", workspaceDir });
      return { path, ref: { projectId: project.id, grantRevision: project.grantRevision } };
    };
    const shared = await make("mobile", "approved-result"), sibling = await make("desktop", "outside-grant");
    const topic = await hub.collaboration.saveTopic({
      title: "手机报告", members: [coder.id], directories: [shared.ref],
    });
    const unrelated = await hub.collaboration.saveTopic({ title: "其他讨论", members: [designer.id] });
    const read = (path: string) => toolTurn("read", { path });
    const receipts: { denied: boolean; value: string }[] = [];
    const capture = (ctx: Parameters<typeof allToolResults>[0]) => {
      const msg = allToolResults(ctx).at(-1)!;
      receipts.push({ denied: msg?.isError, value: toolResultText(msg) });
      return "已核对。";
    };
    scripted!.setHandlers({ orchestrator: [read(shared.path), capture, read(sibling.path), capture, read(shared.path), capture] });
    for (const [id, member, count] of [[topic.id, coder, 1], [topic.id, coder, 2], [unrelated.id, designer, 1]] as const) {
      const text = "@" + member.name + " 核对这份报告";
      await hub.sendUserMessage(text, { topicId: id, requestId: randomUUID(), ...picked(text, member) }, BG);
      await waitReplies(hub, id, count);
    }
    expect(receipts[0]).toMatchObject({ denied: false, value: expect.stringContaining("approved-result") });
    expect(receipts.slice(1).map(r => r.denied)).toEqual([true, true]);
    expect(JSON.stringify(receipts.slice(1))).not.toMatch(/approved-result|outside-grant/);
    expect((await hub.harness.snapshot(KuloStateDoc, BG))?.tickets).toEqual({});
  });

  it("checks each linked directory again on send and retry after a grant changes", async () => {
    const { hub, localEnvRoot } = await createHubFixture({ fallback: "ok" });
    const { coder } = await workspace(hub);
    await hub.harness.commit(async tx => {
      const projects = (await tx.doc(KuloProjectsDoc)).projects;
      for (const id of ["a", "b"]) projects[id] = {
        id, name: id, directoryId: id, workspaceDir: localEnvRoot + "/" + id, deviceId: "mac",
        grantRevision: 3, revision: 5, createdAt: 1, updatedAt: 1, notes: "",
      };
    }, BG);
    const topic = await hub.collaboration.saveTopic({
      title: "项目协作", members: [coder.id], directories: ["a", "b"].map(projectId => ({ projectId, grantRevision: 3 })),
    });
    const send = (requestId: string) => hub.sendUserMessage("准备", { topicId: topic.id, requestId }, BG);
    const id = randomUUID();
    await send(id);
    await waitReplies(hub, topic.id, 1);
    await hub.harness.commit(async tx => { (await tx.doc(KuloProjectsDoc)).projects.b!.grantRevision++; }, BG);
    await send(id);
    await expect(send(randomUUID())).rejects.toMatchObject({ code: "project_binding_changed" });
    await expect(hub.retryTurn(topic.id, randomUUID())).rejects.toMatchObject({ code: "project_binding_changed" });
  });

  it("reports a revoked grant between members and releases the group for repair", async () => {
    const gate = createGate();
    const entered = createGate();
    const { hub, localEnvRoot } = await createHubFixture({ respond: async () => {
      entered.resolve();
      await gate.promise;
      return "done";
    } });
    const { coder, designer } = await workspace(hub);
    await hub.harness.commit(async tx => {
      (await tx.doc(KuloProjectsDoc)).projects.p = {
        id: "p", name: "p", directoryId: "p", workspaceDir: localEnvRoot, deviceId: "mac",
        grantRevision: 1, revision: 1, createdAt: 1, updatedAt: 1, notes: "",
      };
    }, BG);
    const topic = await hub.collaboration.saveTopic({
      title: "项目协作", members: [coder.id, designer.id], directories: [{ projectId: "p", grantRevision: 1 }],
    });
    const text = "@Coder @Designer 评估";
    await hub.sendUserMessage(text, { topicId: topic.id, requestId: randomUUID(), ...picked(text, coder, designer) }, BG);
    try {
      await entered.promise;
      await hub.harness.commit(async tx => { (await tx.doc(KuloProjectsDoc)).projects.p!.grantRevision++; }, BG);
    } finally {
      gate.resolve();
    }
    await waitFor(async () => (await hub.getTopicView(topic.id, BG)).messages.some(m => m.role === "system_note" && m.text?.includes("Designer")), 5000);
    const state = await hub.harness.snapshot(KuloStateDoc, BG);
    expect(state?.workspaceReplies?.[topic.conversationId]?.remaining).toEqual([]);
    // The reply arrived after the grant was revoked, so even the first member's answer is discarded.
    expect((await hub.getTopicView(topic.id, BG)).messages.filter(m => m.role === "assistant")).toHaveLength(0);
    await hub.collaboration.saveAgent({ ...designer, name: "UI" });
  });

  it("keeps model selection, group-only context and speaker identity across ACP ↔ API turns", async () => {
    const prompts: string[] = [];
    const { hub, localEnvRoot } = await createHubFixture({
      enableLocalEnv: false, respond: transcript => { prompts.push(JSON.stringify(transcript.messages)); return "API contribution"; },
    });
    const { coder } = await workspace(hub);
    const env = makeEnvDescriptor({ id: "local", kind: "local", rootDir: localEnvRoot });
    vi.spyOn(hub.envManager, "listEnvs").mockReturnValue([env]);
    vi.spyOn(hub.envManager, "getEnvDescriptor").mockImplementation(id => id === env.id ? env : undefined);
    const client: P.ExternalClientConnection = {
      id: "antigravity:local", envId: env.id, kind: "antigravity", version: "synthetic-1", verifiedAt: 10, updatedAt: 10,
      capabilities: { mainBrain: true, models: true, permissions: true, collaboration: true, resume: true, cancel: true, terminalEvidence: "native" },
      models: [{ id: "neon", efforts: ["medium", "high"], name: "Neon" }],
    };
    const assistant: P.TopicAssistant = {
      defaultModel: "", thinkingLevel: "medium", mainBrain: {
        provider: P.mainBrainProviderId(client.kind), clientId: client.id, modelId: "neon", thinkingLevel: "medium",
      },
    };
    await hub.harness.commit(async tx => {
      const cfg = await tx.doc(KuloSettingsDoc);
      cfg.externalClients = { [client.id]: client };
    }, BG);
    type Run = Extract<P.ExternalAgentRequest, { operation: "run" }>;
    const runs: Run[] = [];
    const snapshots = new Map<string, P.ExternalAgentRun>();
    vi.spyOn(hub.envManager, "requestExternalAgent").mockImplementation(async (_, req): Promise<P.ExternalAgentResponse> => {
      if (req.operation === "probe" || req.operation === "prewarm") {
        return { type: "detection", detection: { ...client, installed: true, authenticated: true } };
      }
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
    const a = await hub.collaboration.saveAgent({ name: "A", assistant, instructions: "role-A", memory: "A-private" });
    const b = await hub.collaboration.saveAgent({ name: "B", assistant, instructions: "role-B", memory: "B-private" });
    await hub.collaboration.saveAgent({ ...b, assistant: {
      ...assistant, thinkingLevel: "high", mainBrain: { ...assistant.mainBrain!, thinkingLevel: "high" },
    } });
    const t = await hub.collaboration.saveTopic({ title: "讨论", members: [a.id, coder.id, b.id], note: "notes-for-the-team" });
    const text = "@A @Coder @B 请依次回答";
    await hub.sendUserMessage(text, { topicId: t.id, requestId: randomUUID(), ...picked(text, a, coder, b) }, BG);
    const messages = await waitReplies(hub, t.id, 3);
    expect(messages.map(m => m.author?.id)).toEqual([undefined, a.id, coder.id, b.id]);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("native answer 1");
    expect(runs).toHaveLength(2);
    expect(runs.map(run => run.thinkingLevel)).toEqual(["medium", "high"]);
    expect(runs.map(run => run.mainBrain?.memberId)).toEqual([a.id, b.id]);
    expect(runs.map(run => run.mainBrain?.agentName)).toEqual(["member", "member"]);
    expect(runs[0]?.mainBrain?.staticPrompt).toContain("role-A");
    expect(runs[1]?.mainBrain?.staticPrompt).toContain("role-B");
    expect(runs[1]?.mainBrain?.staticPrompt).not.toContain("role-A");
    expect(runs[1]?.sessionId).toBeUndefined();
    expect(runs[1]?.prompt).toContain("API contribution");
    for (const run of runs) {
      expect(run.modelId).toBe("neon");
      expect(run.mainBrain?.enabledMcpTools).toContain("kulo_memory");
      expect(run.mainBrain?.staticPrompt).toContain("scope=conversation");
      expect(run.mainBrain?.staticPrompt).not.toContain('kulo_tasks(action="members")');
      expect(run.mainBrain?.staticPrompt).toContain("notes-for-the-team");
      expect(run.mainBrain?.sessionSeed).toContain("user-shared-default");
      expect(JSON.stringify(run)).not.toContain("-private");
    }
  });
});
