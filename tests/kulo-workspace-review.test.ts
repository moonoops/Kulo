import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import { readConversationFact } from "../packages/hub/src/conversation-facts.js";
import { EvolverDoc } from "../packages/hub/src/evolver.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import {
  allToolResults, collectContextTools, createHubFixture, extractSystemText, reportTurn, toolResultText, toolTurn, type HubFixtureOptions,
} from "./helpers/hub-harness.js";
import { createGate, waitFor } from "./helpers/temp-env.js";

const both = "@Kulo @Evolver 各自说说";
const mentions = [
  { id: "kulo", name: "Kulo", start: 0, end: 5 },
  { id: "evolver", name: "Evolver", start: 6, end: 14 },
];
const evolve = "两次样本中只有一次更快，建议补测，额外成本约一轮。";
const kulo = "我反对现在应用。日常会多一次确认，先保留原版。";

type Speaker = "kulo" | "evolver";
async function topicFixture(answer: (id: Speaker, n: number) => ReturnType<NonNullable<HubFixtureOptions["respond"]>>) {
  const calls: { id: Speaker; system: string; tools: Set<string>; input: string }[] = [];
  const fx = await createHubFixture({ respond: q => {
    const system = extractSystemText(q);
    const id = system.includes("Your fixed role is Evolver") ? "evolver" : "kulo";
    calls.push({ id, system, tools: collectContextTools(q), input: JSON.stringify(q.messages) });
    return answer(id, calls.filter(c => c.id === id).length);
  } });
  const { hub } = fx;
  await hub.ambientModel.configure({ mode: "off" });
  const evolver = (await hub.collaboration.listAgents()).find(a => a.id === "evolver")!;
  await hub.collaboration.saveAgent({ ...evolver, enabled: true });
  const router = vi.spyOn(hub.ambientModel, "completeDedicatedBackgroundJson");
  const topic = await hub.collaboration.saveTopic({ title: "讨论方案", members: ["kulo", "evolver"] });
  const cid = topic.conversationId;
  const view = () => hub.getTopicView(topic.id, ctx), state = () => hub.harness.snapshot(KuloStateDoc, ctx);
  const send = (requestId: string) => hub.deliverClientMessage({
    type: "chat.send", content: both, topicId: topic.id, requestId, workspaceMentions: mentions,
    expectedWorkspaceRevision: topic.collaboration!.revision, expectedConversationId: cid,
  });
  const decisions = () => hub.harness.snapshot(EvolverDoc, ctx);
  const answers = async () => (await view()).messages.filter(m => m.role === "assistant");
  return { ...fx, calls, topic, cid, router, view, state, send, decisions, answers };
}

it("delivers independent Kulo and Evolver opinions with the background model off, then addresses a quoted follow-up", async () => {
  const gate = createGate();
  const fx = await topicFixture(async (id, n) => {
    if (id === "kulo") { await gate.promise; return kulo; }
    return n === 1 ? evolve : "应记录第二个样本等待首字的时长。";
  });
  const { hub, topic, calls, router, view, state, send, answers, decisions } = fx;
  const before = await decisions();
  try {
    const receipt = await send("one-question");
    expect(await send("one-question")).toMatchObject({ ...receipt, deduplicated: true });
    await waitFor(async () => (await answers()).some(m => m.author?.id === "evolver"));
    expect((await view()).live.workspaceTurns?.some(t => t.author.id === "kulo" && t.busy)).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls.every(c => !c.input.includes(kulo) && !c.input.includes(evolve))).toBe(true);
  } finally { gate.resolve(); }
  await waitFor(async () => (await answers()).length === 2 && !(await view()).live.busy);
  const original = (await view()).messages[0]!;
  const rows = await answers();
  expect(rows.map(m => [m.author?.id, m.text, m.workspaceSourceMessageId])).toEqual([
    ["evolver", evolve, original.id], ["kulo", kulo, original.id],
  ]);
  await hub.sendUserMessage("缺少什么证据？", {
    requestId: "quote", topicId: topic.id,
    replyTo: { role: "assistant", messageId: rows[0]!.id, text: evolve, authorName: "Kulo" },
  }, ctx);
  await waitFor(async () => (await answers()).length === 3 && !(await view()).live.busy);
  expect((await answers()).at(-1)?.author?.id).toBe("evolver");
  expect((await view()).messages.at(-2)?.replyTo?.authorName).toBe("Evolver");
  expect(calls.at(-1)?.input).toContain(evolve);
  expect(calls.at(-1)?.input).toContain(kulo);
  expect(calls).toHaveLength(3);
  expect(calls.every(c => !c.tools.has("kulo_evolve") && !c.tools.has("kulo_service"))).toBe(true);
  expect(calls.find(c => c.id === "evolver")!.tools.has("kulo_dispatch")).toBe(false);
  expect(router.mock.calls.filter(([p]) => p.diagnosticPurpose === "group_routing")).toHaveLength(0);
  expect((await state())?.tickets).toEqual({});
  expect(await decisions()).toEqual(before);
  expect(await hub.uiCards.snapshot(topic.conversationId)).toEqual([]);
  expect(calls.find(c => c.id === "kulo")!.system).toContain("everyday use");
  expect(calls.find(c => c.id === "evolver")!.system).toContain("evidence, uncertainty and cost");
});

it("prompts for a mention on failed routing, and retries only the failed opinion on the same public request", async () => {
  const { hub, topic, cid, view, state, send, answers, calls } = await topicFixture((id, n) =>
    id === "kulo" ? kulo : n > 1 ? evolve : fauxAssistantMessage([], { stopReason: "error", errorMessage: "403: unavailable" }));
  await hub.deliverClientMessage({ type: "chat.send", content: "有人愿意帮我看吗？", topicId: topic.id, requestId: "unaddressed" });
  const notice = await waitFor(async () => (await view()).messages.find(m => m.role === "system_note"));
  expect(notice.text).toContain("@ 点名");
  expect(calls).toHaveLength(0);
  await send("opinions");
  const failed = await waitFor(async () => (await view()).live.workspaceTurns?.find(t => t.author.id === "evolver" && t.runFailure));
  await waitFor(async () => (await answers()).some(m => m.author?.id === "kulo"));
  await waitFor(async () => Object.values((await state())?.workspaceRuns ?? {}).some(r => r.failed && r.memberId === "evolver"));
  const source = (await view()).messages.find(m => m.role === "user" && m.text === both)!;
  const fact = () => hub.harness.commit(tx => readConversationFact(tx, cid, source.id), ctx);
  expect((await fact())?.status).toBe("partial");
  const retry = { type: "chat.retry" as const, requestId: "resume-one", topicId: topic.id,
    expectedConversationId: cid, expectedWorkspaceTurnId: failed.workspaceTurnId };
  const receipt = await hub.deliverClientMessage(retry);
  expect(await hub.deliverClientMessage(retry)).toMatchObject({ ...receipt, deduplicated: true });
  await waitFor(async () => (await answers()).some(m => m.text === evolve));
  await expect(hub.deliverClientMessage({ ...retry, requestId: randomUUID() })).rejects.toMatchObject({ code: "workspace_turn_changed" });
  const result = await fact();
  expect(result?.attempts.filter(a => a.authorId === "evolver").map(a => a.status)).toEqual(["failed", "published"]);
  expect(result?.status).toBe("published");
  expect(calls.filter(c => c.id === "kulo")).toHaveLength(1);
  expect(calls.filter(c => c.id === "evolver")).toHaveLength(2);
  expect((await answers()).map(m => m.workspaceSourceMessageId)).toEqual([source.id, source.id]);
  expect((await view()).messages.filter(m => m.text === both)).toHaveLength(1);
  expect((await state())?.tickets).toEqual({});
});

it("does not turn consensus or a fabricated group tool call into permission to experiment", async () => {
  const { hub, cid, calls, state, send, answers, decisions } = await topicFixture((_id, n) =>
    n === 1 ? toolTurn("kulo_evolve", { action: "observe", days: 1 }) : "我同意这个方向。");
  const before = await decisions();
  await send("agree");
  await waitFor(async () => (await answers()).filter(m => m.text === "我同意这个方向。").length === 2);
  expect(calls).toHaveLength(4);
  expect(calls.every(c => !c.tools.has("kulo_evolve"))).toBe(true);
  expect(await hub.uiCards.snapshot(cid)).toEqual([]);
  expect(await decisions()).toEqual(before);
  expect((await state())?.tickets).toEqual({});
});

it("keeps an express assignment with Kulo and its invited worker, without asking Evolver for an opinion", async () => {
  let memberId = "", taskId = "", step = 0;
  const { hub, scripted } = await createHubFixture({
    enableLocalEnv: true, config: { roles: {}, externalClients: {} },
    orchestrator: [toolTurn("kulo_dispatch", {
      command_id: "verify", title: "核对样本", goal: "核对两份记录", scope: "只读", inline_wait_ms: 0,
    }), "我来跟进。", "两份记录核对完毕。"],
    worker: transcript => {
      if (!collectContextTools(transcript).has("kulo_work")) {
        return reportTurn("核对完毕", { deliverable: "已比对两份记录" });
      }
      const result = () => JSON.parse(toolResultText(allToolResults(transcript, "kulo_work").at(-1)));
      switch (step++) {
        case 0: return toolTurn("kulo_work", { action: "delegate", member_id: memberId, goal: "核对两份记录" });
        case 1: taskId = result().task_id; return toolTurn("kulo_work", { action: "wait" });
        case 2: return toolTurn("kulo_work", { action: "inspect", task_id: taskId });
        case 3: return toolTurn("kulo_work", { action: "accept", task_id: taskId, feedback: result().report.deliverable });
        default: return reportTurn("两份记录核对完毕。");
      }
    },
  });
  await hub.ambientModel.configure({ mode: "off" });
  const evolver = (await hub.collaboration.listAgents()).find(a => a.id === "evolver")!;
  await hub.collaboration.saveAgent({ ...evolver, enabled: true });
  const worker = await hub.collaboration.saveAgent({ name: "Coder", instructions: "", memory: "" });
  memberId = worker.id;
  const topic = await hub.collaboration.saveTopic({ title: "共同话题", members: ["kulo", "evolver", worker.id] });
  const text = "@Kulo 让 Coder 核对两份记录，你跟进。";
  const opts = { topicId: topic.id, requestId: "delegate", expectedWorkspaceRevision: topic.collaboration!.revision,
    workspaceMentions: [mentions[0]!] };
  const status = await (await hub.sendUserMessage(text, opts, ctx)).wait(ctx);
  const input = await hub.harness.commit(tx => tx.entry(status.entry!), ctx);
  expect(input?.data).toMatchObject({
    workspaceAuthor: { id: "kulo" }, workspaceAssignment: { recipients: ["kulo"], mentions: opts.workspaceMentions },
    agentDispatchIntent: { targets: [{ agentId: worker.id }] },
  });
  const tickets = async () => Object.values((await hub.harness.snapshot(KuloStateDoc, ctx))!.tickets);
  await waitFor(async () => (await tickets()).some(t => t.finalRelay?.state === "submitted" && !t.finalRelayPending), 5000);
  const jobs = await tickets();
  expect(jobs).toHaveLength(2);
  const parent = jobs.find(t => t.executionRoute?.kind === "own")!;
  const child = jobs.find(t => t.id === taskId)!;
  expect(parent).toMatchObject({
    memberExecution: { memberId: "kulo", authorId: "kulo", sourceEntryId: +status.entry! },
    executionRoute: { requiredMemberIds: [worker.id] }, latestReport: { state: "ready" },
  });
  expect(child).toMatchObject({
    memberExecution: { memberId: worker.id, authorId: "kulo", sourceEntryId: +status.entry! },
    executionRoute: { kind: "assignment", parentId: parent.id, accepted: { feedback: "已比对两份记录" } },
  });
  expect(child.finalRelay).toBeUndefined();
  await waitFor(async () => (await hub.getTopicView(topic.id)).messages
    .some(m => m.author?.id === "kulo" && m.text === "两份记录核对完毕。"), 5000);
  expect(scripted!.calls.some(c => extractSystemText(c.ctx).includes("Your fixed role is Evolver"))).toBe(false);
  const messages = (await hub.getTopicView(topic.id)).messages;
  expect(messages.some(m => m.author?.id === "evolver" || m.author?.id === worker.id)).toBe(false);
  expect(messages.some(m => m.text.includes("已比对两份记录"))).toBe(false);
});
