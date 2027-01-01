import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { TicketRecord, WorkspaceAuthor } from "@kulo/protocol";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { evaluateWorkVerification } from "../packages/hub/src/work-verification.js";
import { assertWorkspaceDispatchOrder, workspaceAssignmentRules, workspaceDispatchPolicy } from "../packages/hub/src/workspace-assignment.js";
import { chooseWorkspaceMembers } from "../packages/hub/src/workspace-routing.js";
import { allToolResultsText, createHubFixture, lastUserText, reportTurn, toolTurn, type HubFixture } from "./helpers/hub-harness.js";
import { waitFor } from "./helpers/temp-env.js";
import { picked } from "./selected-mentions.js";

const assistant = { defaultProvider: "openai", defaultModel: "test-model", thinkingLevel: "off" as const };
const person = (id: string, name: string) => ({ id, name, assistant });
const kulo = person("kulo", "Kulo"), coder = person("a-1", "Coder"), designer = person("a-2", "Designer");
const group = { direct: false, members: [kulo, coder, designer], otherNames: ["Outsider"], revision: 5 };
const input = (name: string) => ({ name, instructions: "", memory: "" });
const state = async (fx: HubFixture) => (await fx.hub.harness.snapshot(KuloStateDoc, BG))!;
const root = (fx: HubFixture) => Number(fx.hub.rootConversation.id);

async function submit(fx: HubFixture, text: string, topicId = "root", selected?: WorkspaceAuthor, requestId = randomUUID()) {
  const sub = await fx.hub.sendUserMessage(text, { topicId, requestId, ...selected && picked(text, selected) }, BG);
  const status = await sub.wait(BG);
  await waitFor(async () => !(await fx.hub.getTopicView(topicId, BG)).live.busy, 2500);
  if (!status.entry) throw new Error("no committed user entry");
  const e = await fx.hub.harness.commit(tx => tx.entry(status.entry!), BG);
  const data = e!.data;
  const policy = () => state(fx).then(st => workspaceDispatchPolicy(st, Number(e!.conversationId), { entryId: Number(e!.id), text, data }));
  return { data, policy, requestId, id: Number(e!.id) };
}

describe("workspace addressees and stable member assignments", () => {
  it("does not let a conditional inside a task veto a model's own work or confer a member assignment", async () => {
    const fx = await createHubFixture({ fallback: "ok", enableLocalEnv: true, config: { roles: {}, externalClients: {} } });
    const c = await fx.hub.collaboration.saveAgent(input("Coder"));
    for (const topic of ["root", c.topicId]) {
      for (const text of [
        "请整理测量数据，如果发现异常就另列出来。",
        "假如会场改在室内，请做一份备选布置图。",
        "Prepare a worksheet on demand. Include a what if section.",
      ]) {
        const original = await submit(fx, text, topic);
        const decision = await original.policy();
        expect(decision.blocked, text).toBeUndefined();
        expect(decision.requiredMemberIds).toEqual([]);
        expect(original.data.agentDispatchIntent?.targets ?? []).toEqual([]);
      }
    }
    for (const text of ["如果让 Coder 改项目，会怎样？", "假如以后都交给 Coder 做。", "我并没有要求你执行。", "“帮我改成新方案。”"]) {
      const original = await submit(fx, text);
      expect((await original.policy()).blocked, text).toBeTruthy();
      expect(original.data.agentDispatchIntent?.targets ?? []).toEqual([]);
    }
    expect(workspaceAssignmentRules(await state(fx), root(fx))).toEqual([]);
    expect((await state(fx)).tickets).toEqual({});
    await submit(fx, "以后编程实现都交给 Coder。");
    for (const text of ["是否应该修改代码", "要不要取消原来的计划", "Should we change this", "What if we change the design"]) {
      const decision = await (await submit(fx, text)).policy();
      expect(decision.blocked, text).toBeTruthy();
      expect(decision.requiredMemberIds).toEqual([]);
    }
  });

  it("blocks a standing assignment without reassigning it until the same Agent returns", async () => {
    const fx = await createHubFixture({ fallback: "ok" });
    const ws = fx.hub.collaboration;
    const c = await ws.saveAgent(input("Coder"));
    await ws.saveAgent(input("Designer"));
    await submit(fx, "以后编程实现都交给 Coder。");
    const off = await ws.saveAgent({ ...c, enabled: false });
    expect(workspaceAssignmentRules(await state(fx), root(fx))).toEqual([]);
    const blocked = await submit(fx, "实现一下。");
    expect(await blocked.policy()).toMatchObject({ requiredMemberIds: [], blocked: expect.stringContaining("已关闭") });
    expect(lastUserText(fx.scripted!.calls.at(-1)!.ctx)).not.toContain(c.id);
    await expect(submit(fx, "这次让 Coder 编写代码。")).rejects.toMatchObject({ code: "workspace_agent_disabled" });
    await ws.saveAgent({ ...off, enabled: true });
    expect((await (await submit(fx, "实现一下。")).policy()).requiredMemberIds).toEqual([c.id]);
  });

  it("binds an explicit member even with the member label and blocks an unavailable choice", async () => {
    const fx = await createHubFixture({ fallback: "收到" });
    const c = await fx.hub.collaboration.saveAgent(input("Coder"));
    await fx.hub.collaboration.saveAgent(input("Dev"));
    for (const name of ["Coder", "成员 Coder", "成员Coder"]) {
      const preview = await submit(fx, `请明确委托${name} 看一下当前项目里的 badge.js。等我确认再改，暂时不要写任何文件。`);
      expect(await preview.policy(), name).toMatchObject({ requiredMemberIds: [c.id] });
    }
    const missing = await submit(fx, "请委托成员 MissingCoder 看一下这个项目。");
    expect((await missing.policy()).blocked).toContain("未找到指定的成员");
    const exclusion = await submit(fx, "这次不要委托成员 Coder 做这个任务。");
    expect(await exclusion.policy()).toMatchObject({ requiredMemberIds: [], excludedMemberIds: [c.id] });
    const quote = await submit(fx, "他说要委托成员 Coder 看一下项目。我不同意。");
    expect((await quote.policy()).requiredMemberIds).toEqual([]);
    expect(workspaceAssignmentRules(await state(fx), root(fx))).toEqual([]);
  });

  it("keeps a standing assignment separate from a discussion-only turn", async () => {
    const fx = await createHubFixture({ fallback: "收到" });
    const c = await fx.hub.collaboration.saveAgent(input("Coder"));
    const d = await fx.hub.collaboration.saveAgent(input("Designer"));
    const first = await submit(fx, "以后编程实现都交给 Coder。这次只讨论一下把计数器每次加二的思路，先别改代码，也先不要启动任务。");
    expect((await first.policy()).blocked).toBeTruthy();
    expect((await state(fx)).tickets).toEqual({});
    const once = await submit(fx, "这次让 Designer 编写代码。");
    expect((await once.policy()).requiredMemberIds).toEqual([d.id]);
    const next = await submit(fx, "请现在实现刚才的改动，直接修改项目里 increment.js 的 increment 函数，让它返回 n 加二。只改这个文件。");
    expect(await next.policy()).toMatchObject({ requiredMemberIds: [c.id], ruleVersions: [1] });
  });

  it("does not turn a temporary choice, quotation or disputed proposal into a rule", async () => {
    const fx = await createHubFixture({ fallback: "收到" });
    await fx.hub.collaboration.saveAgent(input("Coder"));
    await fx.hub.collaboration.saveAgent(input("Designer"));
    for (const text of [
      "只有这次编程交给 Coder，以后再说。",
      "以后编程交给 Coder。这次改由 Designer 做。",
      "“以后编程交给 Coder。”这次只讨论方案。",
      "以后编程交给 Coder。这次只讨论，我不同意。",
      "以后编程交给 Coder。这次只讨论要不要这样分工。",
      "以后编程交给 Coder。这次只讨论，先不要保存这条规则。",
    ]) {
      await submit(fx, text);
      expect(workspaceAssignmentRules(await state(fx), root(fx)), text).toEqual([]);
    }
  });

  it("isolates direct replies, Kulo assignments and independent opinions", async () => {
    const router = vi.fn(async () => '{"id":"a-2"}');
    const choose = async (s: string, ...members: WorkspaceAuthor[]) => {
      const r = await chooseWorkspaceMembers(group, s, undefined, router, undefined, picked(s, ...members));
      return [r.recipients.map(m => m.id), r.request.directives.map(d => d.id)];
    };
    expect((await choose("@Coder 请改设置", coder))[0]).toEqual(["a-1"]);
    expect(await choose("@Coder 检查手机状态", coder)).toEqual([["a-1"], ["a-1"]]);
    expect(await choose("@Coder check build", coder)).toEqual([["a-1"], ["a-1"]]);
    expect((await chooseWorkspaceMembers(group, "@Coder 的状态如何？", undefined, undefined, undefined, picked("@Coder", coder))).request.asks).toBe(true);
    expect(await choose("@Kulo 让 Coder 做这个功能，你跟进", kulo)).toEqual([["kulo"], ["a-1"]]);
    expect(await choose("@Kulo 让 @Coder 做这个功能，你跟进", kulo)).toEqual([["kulo"], []]);
    expect(await choose("@Kulo @Coder 各说说看", kulo, coder)).toEqual([["kulo", "a-1"], []]);
    expect(await choose("@Kulo 让 Coder 和 Designer 一起做", kulo)).toEqual([["kulo"], ["a-1", "a-2"]]);
    expect(router).not.toHaveBeenCalled();
    router.mockResolvedValueOnce('{"ids":["kulo"]}');
    expect(await choose("Kulo，你安排 Designer 定布局，Coder 按定稿实现")).toEqual([["kulo"], ["a-2", "a-1"]]);
    expect((await choose("@Kulo @Coder @Designer，各说一个风险", kulo, coder, designer))[0]).toEqual(["kulo", "a-1", "a-2"]);
    expect((await choose("@Designer 定布局，@Coder 按定稿改", designer, coder))[0]).toEqual(["a-2", "a-1"]);
    expect(await choose("@Kulo “让 @Coder 写代码” \n> @Designer 答\n `@Coder`", kulo)).toEqual([["kulo"], []]);
    await expect(choose("@Kulo 让 Outsider 写代码", kulo)).rejects.toMatchObject({ code: "workspace_mention_required" });
    expect(router).toHaveBeenCalledTimes(1);
    expect(await choose("帮忙看看")).toEqual([["a-2"], []]);
    expect(router).toHaveBeenCalledTimes(2);
    router.mockResolvedValueOnce('{"ids":["a-2","a-1","a-2"]}');
    expect(await choose("帮忙看看")).toEqual([["a-2", "a-1"], []]);
    router.mockResolvedValueOnce('{"ids":["a-2"],"assign":["a-1"]}');
    await expect(choose("帮忙看看")).rejects.toMatchObject({ code: "assistant_model_invalid_response" });
  });

  it("binds a chosen mention to the message and roster, replays the original receipt before checking the roster", async () => {
    const fx = await createHubFixture({ fallback: "收到" });
    const ws = fx.hub.collaboration;
    const c = await ws.saveAgent(input("Coder"));
    const t = await ws.saveTopic({ title: "team", members: ["kulo", c.id] });
    const text = "@Kulo 让 @Coder 去做";
    const options = { topicId: t.id, expectedWorkspaceRevision: t.collaboration!.revision, requestId: randomUUID(),
      ...picked(text, c) };
    await expect(fx.hub.sendUserMessage(text, { ...options, workspaceMentions: [{ ...options.workspaceMentions[0]!, id: "kulo" }] }, BG))
      .rejects.toMatchObject({ code: "workspace_mention_changed" });
    const sub = await fx.hub.sendUserMessage(text, options, BG);
    const status = await sub.wait(BG);
    const original = await fx.hub.harness.commit(tx => tx.entry(status.entry!), BG);
    expect(original?.data).toMatchObject({
      text, workspaceAuthor: { id: c.id },
      workspaceAssignment: { recipients: [c.id], mentions: options.workspaceMentions },
    });
    expect((await state(fx)).workspaceReplies?.[String(t.conversationId)]?.remaining).toEqual([]);
    await waitFor(async () => !(await fx.hub.getTopicView(t.id, BG)).live.busy, 2500);
    await ws.saveTopic({ id: t.id, revision: t.collaboration!.revision, members: ["kulo"] });
    expect((await (await fx.hub.sendUserMessage(text, options, BG)).status(BG)).id).toBe(status.id);
    await expect(fx.hub.sendUserMessage(text, { ...options, requestId: randomUUID() }, BG)).rejects.toMatchObject({ code: "workspace_mention_changed" });
    expect(fx.scripted!.calls.filter(c => c.role === "orchestrator")).toHaveLength(1);
  });

  it("distinguishes a selected recipient, a named delegate and literal @ text in a single message", async () => {
    const fx = await createHubFixture({ fallback: "收到" });
    const ws = fx.hub.collaboration;
    const c = await ws.saveAgent(input("Coder"));
    const d = await ws.saveAgent(input("Designer"));
    const t = await ws.saveTopic({ title: "team", members: ["kulo", c.id, d.id] });
    const text = "@Kulo 让 Coder 核对 @Designer 这个用户名";
    const result = await submit(fx, text, t.id, kulo);
    expect(result.data).toMatchObject({
      text, workspaceAuthor: { id: "kulo" }, agentDispatchIntent: { targets: [{ agentId: c.id, name: "Coder" }] },
      workspaceAssignment: { recipients: ["kulo"], mentions: picked(text, kulo).workspaceMentions },
    });
    expect(await result.policy()).toMatchObject({ requiredMemberIds: [c.id] });
  });

  it("keeps a correction separate from execution, preserves independent exclusions, and honors one-off changes", async () => {
    const fx = await createHubFixture({ fallback: "收到" });
    const c = await fx.hub.collaboration.saveAgent(input("Coder"));
    const d = await fx.hub.collaboration.saveAgent(input("Designer"));
    const before = await submit(fx, "比较一下两版设置里怎么关闭提醒，给我一份手机能打开的报告，别改代码。");
    expect(await before.policy()).toMatchObject({ requiredMemberIds: [], excludedMemberIds: [] });
    const ex = await submit(fx, "以后这类不要转给 Coder。");
    expect((await ex.policy()).blocked).toBeTruthy();
    await submit(fx, "以后这类不要转给 Coder。", "root", undefined, ex.requestId);
    expect(workspaceAssignmentRules(await state(fx), root(fx))).toEqual([
      { category: "操作流程对比", action: "exclude", memberId: c.id, version: 1, scope: "personal" },
    ]);
    expect(await before.policy()).toMatchObject({ excludedMemberIds: [] });
    const same = await submit(fx, "看看旧版和新版哪边操作起来更省事。");
    expect(await same.policy()).toMatchObject({ requiredMemberIds: [], excludedMemberIds: [c.id] });
    const assign = await submit(fx, "这类以后都让 Designer 做。");
    expect((await assign.policy()).blocked).toBeTruthy();
    const forced = await submit(fx, "比较下两版导出文件要走多少步。");
    expect(await forced.policy()).toMatchObject({ requiredMemberIds: [d.id], excludedMemberIds: [c.id], ruleVersions: [2, 1] });
    expect((await (await submit(fx, "这次你自己来。")).policy()).selfOnly).toBe(true);
    const explicit = await submit(fx, "这次让 Coder 比较一下两版操作。");
    expect(await explicit.policy()).toMatchObject({ requiredMemberIds: [c.id], excludedMemberIds: [] });
    const back = await submit(fx, "帮我看看新旧版哪个操作更省事。");
    expect(await back.policy()).toMatchObject({ requiredMemberIds: [d.id] });
    await submit(fx, "撤销刚才指定 Designer 的安排。");
    expect(workspaceAssignmentRules(await state(fx), root(fx)).map(r => r.action)).toEqual(["exclude"]);
    await submit(fx, "这种分工都取消，你自己决定。");
    expect(workspaceAssignmentRules(await state(fx), root(fx))).toEqual([]);
    expect((await state(fx)).tickets).toEqual({});
  });

  it("keeps durable member identity after a restart and rename, refusing a same-name replacement", async () => {
    const fx = await createHubFixture({ fallback: "ok" });
    const c = await fx.hub.collaboration.saveAgent(input("Coder"));
    await submit(fx, "以后编程实现都交给 Coder。");
    const renamed = await fx.hub.collaboration.saveAgent({ ...c, name: "Editor" });
    const { stateDir, localEnvRoot, identityDir } = fx;
    await fx.close();
    const next = await createHubFixture({ fallback: "ok", config: { stateDir, localEnvRoot, identityDir } });
    const discuss = await submit(next, "先讨论一下代码，不要改。");
    expect((await discuss.policy()).requiredMemberIds).toEqual([]);
    expect((await discuss.policy()).blocked).toBeTruthy();
    for (const s of ["实现一下。", "把刚刚的方案实现了。"]) {
      expect((await (await submit(next, s)).policy()).requiredMemberIds).toEqual([c.id]);
    }
    await next.hub.collaboration.deleteAgent(renamed.id, renamed.revision);
    const replacement = await next.hub.collaboration.saveAgent(input("Coder"));
    expect(replacement.id).not.toBe(c.id);
    const rejected = await submit(next, "实现刚才的方案。");
    expect((await rejected.policy()).blocked).toContain("原指定成员");
    expect(lastUserText(next.scripted!.calls.at(-1)!.ctx)).not.toContain(replacement.id);
  });

  it("does not reveal an absent member to group prompts or rule discovery", async () => {
    const fx = await createHubFixture({ fallback: "收到" });
    const ws = fx.hub.collaboration;
    const coder = await ws.saveAgent(input("Coder"));
    const topic = await ws.saveTopic({ title: "测试组", members: ["kulo", coder.id] });
    await submit(fx, "以后操作流程对比都不要交给 Coder。");
    await submit(fx, "@Kulo 以后编程实现都交给 Coder。", topic.id, kulo);
    const cid = Number(topic.conversationId);
    expect(workspaceAssignmentRules(await state(fx), cid)).toHaveLength(2);
    await ws.saveTopic({ id: topic.id, revision: topic.collaboration!.revision, members: ["kulo"] });
    expect(workspaceAssignmentRules(await state(fx), cid)).toEqual([]);
    await submit(fx, "@Kulo 实现刚才的方案。", topic.id, kulo);
    const denied = lastUserText(fx.scripted!.calls.at(-1)!.ctx);
    expect(denied).toContain("原指定成员");
    expect(denied).not.toContain(coder.id);
    await submit(fx, "@Kulo 比较一下两版操作步骤。", topic.id, kulo);
    expect(lastUserText(fx.scripted!.calls.at(-1)!.ctx)).not.toContain(coder.id);
  });

  it("applies an all-work default to requests but not to greetings and direct preferences", async () => {
    const fx = await createHubFixture({ fallback: "收到" });
    const coder = await fx.hub.collaboration.saveAgent(input("Coder"));
    await submit(fx, "以后所有工作都交给 Coder。");
    expect((await (await submit(fx, "请写一份总结。")).policy()).requiredMemberIds).toEqual([coder.id]);
    const greeting = await submit(fx, "你好");
    expect((await greeting.policy()).blocked).toBeTruthy();
    expect(lastUserText(fx.scripted!.calls.at(-1)!.ctx)).not.toContain("KULO_MEMBER_ASSIGNMENT");
    const t = await fx.hub.collaboration.saveTopic({ title: "测试组", members: ["kulo", coder.id] });
    const save = await submit(fx, "@Coder 请记住，以后做操作报告，列出点击次数。", t.id, coder);
    expect(save.data.workspaceAssignment.blocked).toContain("记忆");
  });

  it("does not persist temporary requests, quotes, questions, another member's chat or an ambiguous reference", async () => {
    const fx = await createHubFixture({ fallback: "ok" });
    const coder = await fx.hub.collaboration.saveAgent(input("Coder"));
    await fx.hub.collaboration.saveAgent(input("Designer"));
    await submit(fx, "以后编程都交给 Designer。", coder.topicId);
    for (const phrase of ["这次不要给 Coder", "为什么给 Coder？", "他说以后都给 Designer，我不同意", "“以后编程都交给 Coder”",
      "```\n以后编程都交给 Coder\n```", "比较两版设置的操作流程，再实现刚刚的方案。"]) await submit(fx, phrase);
    const unclear = await submit(fx, "以后这类不要转给 Coder。");
    expect((await unclear.policy()).blocked).toContain("哪一类");
    expect(workspaceAssignmentRules(await state(fx), root(fx))).toHaveLength(0);
  });

  it("enforces one assignment per explicit target and waits for the preceding deliverable", async () => {
    const fx = await createHubFixture({ fallback: "收到" });
    const d = await fx.hub.collaboration.saveAgent(input("Designer"));
    const c = await fx.hub.collaboration.saveAgent(input("Coder"));
    const ordered = await submit(fx, "你安排 Designer 定布局，Coder 按定稿实现，最后给我一份结果。");
    const together = await submit(fx, "让 Designer 和 Coder 一起做。");
    const st = structuredClone(await state(fx));
    const check = (id: string, src = ordered) => assertWorkspaceDispatchOrder(st, root(fx), src.id, id, src.data.agentDispatchIntent);
    expect(ordered.data.agentDispatchIntent).toMatchObject({ sequential: true, targets: [{ agentId: d.id }, { agentId: c.id }] });
    expect(() => check(c.id)).toThrow(/尚未交付/);
    expect(() => check("other")).toThrow(/原分工/);
    check(c.id, together);
    check(d.id);
    st.tickets.first = { id: "first", runEpoch: 1, status: "running", originConversationId: root(fx),
      memberExecution: { memberId: d.id, authorId: "kulo", sourceEntryId: ordered.id } } as TicketRecord;
    expect(() => check(d.id)).toThrow(/原委托/);
    expect(() => check(c.id)).toThrow(/尚未交付/);
    st.tickets.first.status = "ready";
    st.tickets.first.latestReport = { state: "ready", summary: "完成", at: 1 };
    expect(() => check(c.id)).toThrow(/尚未交付/);
    st.tickets.first.latestReport.deliverable = "定稿：保留两项";
    expect(() => check(c.id)).toThrow(/尚未交付/);
    st.tickets.first.verification = evaluateWorkVerification({ ticket: st.tickets.first, authorizationCurrent: true });
    check(c.id);
    check(d.id, together);
  });

  it("blocks self-dispatch of work habits and private disclosures in both Kulo and member conversations", async () => {
    const fx = await createHubFixture({ enableLocalEnv: true, fallback: "ok", config: { roles: {}, externalClients: {} } });
    const c = await fx.hub.collaboration.saveAgent(input("Coder"));
    for (const topicId of ["root", c.topicId]) for (const text of [
      "请记住，以后你做设置页流程对比报告，都要列出改动前后各自的点击次数，进入首页不算一次。",
      "我和小北周五去看月食，属于私事，请勿转述。",
    ]) {
      const before = fx.scripted!.calls.length;
      fx.scripted!.setHandlers({ orchestrator: [toolTurn("kulo_dispatch", {
        command_id: randomUUID(), title: "确认", goal: "保存", scope: "本次", inline_wait_ms: 0,
      }), "ok"] });
      const sent = await submit(fx, text, topicId);
      expect((await sent.policy()).blocked).toContain("记忆");
      expect(fx.scripted!.calls.slice(before).map(c => allToolResultsText(c.ctx, "kulo_dispatch")).join("")).toContain("不派工");
      expect((await state(fx)).tickets).toEqual({});
    }
    expect((await (await submit(fx, "检查手机状态。", c.topicId)).policy()).blocked).toBeUndefined();
  });

  it.each([1, 100])("keeps greetings independent of %i private members", async count => {
    const fx = await createHubFixture({ fallback: "早上好" });
    for (let i = 1; i <= count; i++) await fx.hub.collaboration.saveAgent({
      ...input("DemoAssistant" + i), instructions: "Synthetic instructions " + i, memory: "Synthetic memory " + i,
    });
    const registered = Object.values((await state(fx)).workspaceAgents ?? {}).filter(a => !a.systemRole);
    expect(registered).toHaveLength(count);
    const choose = vi.spyOn(fx.hub.ambientModel, "completeDedicatedBackgroundJson");
    const { history, rawRag: rag } = fx.hub.memoryRuntime.builtinMemory;
    const evidence = vi.spyOn(history, "evidence"), search = vi.spyOn(history, "search"), enhance = vi.spyOn(rag, "enhanceHistoryHits");
    const embed = vi.spyOn(rag, "embedQueryForRecall"), rank = vi.spyOn(rag, "rerankMemoryHits");
    const initial = fx.scripted!.calls.length;
    const turn = await submit(fx, "早");
    const calls = fx.scripted!.calls.slice(initial);
    expect(calls.map(c => c.role)).toEqual(["orchestrator"]);
    const prompt = JSON.stringify(calls[0]!.ctx);
    expect(prompt).not.toMatch(/DemoAssistant|Synthetic instructions|Synthetic memory|KULO_MEMBER_ASSIGNMENT/);
    expect(registered.some(a => prompt.includes(a.id))).toBe(false);
    expect(turn.data.agentDispatchIntent?.targets ?? []).toEqual([]);
    expect((await state(fx)).tickets).toEqual({});
    for (const spy of [choose, evidence, search, enhance, embed, rank]) expect(spy).not.toHaveBeenCalled();
  }, 20_000);

  it("enforces the user's exclusion even when the tool explicitly requests the forbidden member", async () => {
    const fx = await createHubFixture({ enableLocalEnv: true, fallback: "ok", config: { roles: {}, externalClients: {} } });
    const c = await fx.hub.collaboration.saveAgent(input("Coder"));
    await submit(fx, "以后这种操作流程对比别交给 Coder。");
    fx.scripted!.setHandlers({
      orchestrator: [toolTurn("kulo_dispatch", {
        command_id: randomUUID(), title: "报告", goal: "检查步骤", scope: "只读", inline_wait_ms: 0,
      }), "ok", "已检查"],
      worker: [toolTurn("kulo_work", { action: "delegate", member_id: c.id, goal: "检查步骤" }), reportTurn("已自行检查")],
    });
    await submit(fx, "帮我看看新旧版哪个操作更省事。");
    await waitFor(() => fx.scripted!.calls.some(c => allToolResultsText(c.ctx, "kulo_work").length > 0), 2500);
    expect(fx.scripted!.calls.map(c => allToolResultsText(c.ctx, "kulo_work")).join("")).toContain("分工");
    expect(Object.values((await state(fx)).tickets)).toMatchObject([{
      role: "kulo", executionRoute: { kind: "own", excludedMemberIds: [c.id] },
    }]);
  });
});
