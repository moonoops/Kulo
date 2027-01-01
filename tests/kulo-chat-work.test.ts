import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { applyTicketBoardDelta, type TicketRecord } from "@kulo/protocol";
import { expect, it } from "vitest";
import { AssistantDoc } from "../packages/hub/src/assistant-state.js";
import { chatWorkForTicket } from "../packages/hub/src/chat-work.js";
import { ensureDefaultRootTopic, KuloStateDoc, type KuloDurableState } from "../packages/hub/src/state.js";
import { setSubconsciousRuntimeModeInTx } from "../packages/hub/src/subconscious-tending.js";
import { TicketBoardProjection } from "../packages/hub/src/ticket-inspection.js";
import { assignmentWorker } from "./helpers/assignment-worker.js";
import { collectContextTools, configureFauxBackground, createHubFixture, reportTurn, toolTurn } from "./helpers/hub-harness.js";
import { connectHubWs } from "./helpers/net-ws-harness.js";
import { autoCleanup, createGate, waitFor } from "./helpers/temp-env.js";
import { mainMember, picked } from "./selected-mentions.js";

const assistant = { defaultModel: "test-model", thinkingLevel: "off" } as const;
const privateText = "仅执行会话可见";

function setup(st: KuloDurableState) {
  const root = ensureDefaultRootTopic(st);
  st.workspaceAgents = { a: { id: "a", name: "Neon", topicId: "dm", instructions: "", memory: "", revision: 1 } };
  st.topics!.dm = { id: "dm", conversationId: 2, title: "Neon", createdAt: 1, updatedAt: 1,
    collaboration: { kind: "direct", members: ["a"], revision: 1 } };
  st.topics!.group = { id: "group", conversationId: 3, title: "Group", createdAt: 1, updatedAt: 1,
    collaboration: { kind: "topic", members: ["kulo", "a"], revision: 1 } };
  Object.assign(st.conversationToTopic!, { 2: "dm", 3: "group", 4: "group" });
  st.workspaceLanes = { 4: { topicId: "group", groupCid: 3, revision: 0, memberId: "kulo", assistant } };
  st.workspaceReplies = { 4: { author: { id: "kulo", name: "Kulo" }, remaining: [], cursor: 0, sourceSubmissionId: 1, revision: 1 } };

  function run(id: string, worker: number, role: string, origin: number, parent?: string) {
    const originTopicId = st.conversationToTopic![origin]!;
    const t: TicketRecord = {
      id, role, commandId: id, title: privateText, scope: privateText, goal: privateText,
      originTopicId, originConversationId: origin, workerConversationId: worker, envId: "local", workspaceDir: privateText,
      status: "running", runEpoch: 2, activeTaskId: worker + 10, createdAt: 1, updatedAt: 5, startedRunningAt: 4,
      firstStartedAt: 2, accumulatedRunningMs: 1, deliveryClaim: "escalated",
      agentAssignment: { agentId: role, source: "orchestrator", sourceEntryId: 1 },
      executionVersion: "member-v2",
      executionRoute: parent ? { version: 1, kind: "assignment", parentId: parent, parentEpoch: 2, revision: 1 }
        : { version: 1, kind: "own", sourceEntryIds: [1], revision: 1, requiredMemberIds: [] },
      memberExecution: { version: 1, memberId: role, authorId: parent ? "kulo" : role, assistant, name: role, sourceEntryId: 1,
        grantKey: "test", instructions: privateText, mode: parent ? "delegated" : "self", scope: originTopicId === "group" ? "topic" : "private" },
    };
    st.tickets[id] = t;
    st.slots.holders.push(id);
    st.conversationToTicket[worker] = id;
  }
  run("R", 10, "kulo", root.conversationId);
  run("D", 11, "a", 2);
  run("P", 12, "kulo", 4);
  run("C", 13, "a", 4, "P");
  run("K", 14, "a", root.conversationId, "R");
}

async function fixture() {
  const h = await Harness.open(new MemoryStorage(), { models: createModels(), registry: createRegistry() }, BG);
  const board = new TicketBoardProjection();
  autoCleanup(async () => { board.close(); await h.close(BG); });
  const edit = (f: (st: KuloDurableState) => void) => h.commit(async tx => f(await tx.doc(KuloStateDoc)), BG);
  await edit(setup);
  await board.open(h, () => {}, BG);
  const roles = {};
  const refresh = () => board.refresh(roles, 5, () => 0, s => s).delta;
  const card = (id: string) => board.snapshot().tickets.find(t => t.id === id);
  refresh();
  return { board, edit, refresh, card };
}

it("projects private owners and group assignees on their public chats, with only the current run's start", async () => {
  const { card } = await fixture();
  const root = { topicId: "root", conversationId: 1, memberId: "kulo", runEpoch: 2, startedAt: 4 };
  expect(card("R")?.chatWork).toEqual(root);
  expect(card("K")?.chatWork).toEqual(root);
  expect(card("D")?.chatWork).toEqual({ ...root, topicId: "dm", conversationId: 2, memberId: "a" });
  expect(card("P")?.chatWork).toEqual({ ...root, topicId: "group", conversationId: 3, stopBlocked: "delegating" });
  expect(card("C")?.chatWork).toEqual({ ...root, topicId: "group", conversationId: 3, memberId: "a" });
  expect(JSON.stringify([card("C"), card("K")])).not.toContain(privateText);
});

it("withdraws the coordinator's stop action only while a group stop would also stop a child", async () => {
  const { card, edit, refresh } = await fixture();
  expect(card("P")?.chatWork?.stopBlocked).toBe("delegating");
  expect(card("R")?.chatWork?.stopBlocked).toBeUndefined();
  expect(card("C")?.chatWork?.stopBlocked).toBeUndefined();
  await edit(st => { st.tickets.C!.status = "ready"; });
  expect(refresh()?.upsert.find(t => t.id === "P")?.chatWork?.stopBlocked).toBeUndefined();
  expect(card("P")?.chatWork).toBeDefined();
  expect(card("P")?.chatWork?.stopBlocked).toBeUndefined();
  await edit(st => { st.tickets.C!.cleanupPending = true; });
  expect(refresh()?.upsert.find(t => t.id === "P")?.chatWork?.stopBlocked).toBe("delegating");
  await edit(st => { delete st.tickets.C; });
  refresh();
  expect(card("P")?.chatWork?.stopBlocked).toBeUndefined();
  await edit(st => {
    st.tickets.legacy = { ...st.tickets.D!, id: "legacy", parentTicketId: "P", status: "queued" };
  });
  refresh();
  expect(card("P")?.chatWork?.stopBlocked).toBe("delegating");
  await edit(st => { st.tickets.legacy!.parentTicketId = "R"; });
  refresh();
  expect(card("P")?.chatWork?.stopBlocked).toBeUndefined();
});

it("withdraws cached activity when membership, ownership or lane binding changes without touching the child", async () => {
  const { board, card, edit, refresh } = await fixture();
  const before = board.snapshot().tickets;
  await edit(st => { st.topics!.group!.collaboration!.members = ["kulo"]; });
  const revoked = refresh();
  expect(revoked?.upsert.map(t => t.id)).toEqual(["C"]);
  expect(applyTicketBoardDelta(before, revoked!)).toEqual(board.snapshot().tickets);
  expect(card("C")?.chatWork).toBeUndefined();
  expect(card("P")?.chatWork).toBeDefined();
  expect(card("D")?.chatWork).toBeDefined();
  await edit(st => { st.topics!.group!.collaboration!.members.push("a"); });
  refresh();
  expect(card("C")?.chatWork).toBeDefined();
  await edit(st => { st.workspaceAgents!.a!.enabled = false; });
  refresh();
  for (const id of ["D", "C", "K"]) expect(card(id)?.chatWork).toBeUndefined();
  await edit(st => { st.workspaceAgents!.a!.enabled = true; st.tickets.P!.runEpoch++; });
  refresh();
  expect(card("C")?.chatWork).toBeUndefined();
  expect(card("P")?.chatWork?.runEpoch).toBe(3);
  await edit(st => { st.workspaceReplies![4]!.author.id = "a"; });
  refresh();
  expect(card("P")?.chatWork).toBeUndefined();
  expect(card("R")?.chatWork).toBeDefined();
});

it("does not mistake a permission prompt, a released slot or an old generation for an active worker", async () => {
  const { card, edit, refresh } = await fixture();
  await edit(st => {
    st.tickets.C!.externalExecution = {
      binding: { kind: "codex", envId: "local", verifiedAt: 1 },
      pendingPermissions: [{ id: "approval", title: privateText, command: privateText, choices: [{ id: "allow", label: "允许" }] }],
    };
  });
  refresh();
  expect(card("C")?.pendingExternalPermission).toEqual({ count: 1 });
  expect(card("C")?.chatWork).toBeUndefined();
  expect(JSON.stringify(card("C"))).not.toContain(privateText);
  await edit(st => { delete st.tickets.C!.externalExecution!.pendingPermissions; });
  refresh();
  expect(card("C")?.chatWork).toBeDefined();
  await edit(st => { st.slots.holders = st.slots.holders.filter(id => id !== "C"); });
  refresh();
  expect(card("C")?.chatWork).toBeUndefined();
  await edit(st => {
    st.slots.holders.push("C");
    const t = st.tickets.C!;
    t.runEpoch++;
    t.startedRunningAt = 55;
    delete t.deliveryClaim;
  });
  refresh();
  expect(card("C")?.chatWork).toMatchObject({ runEpoch: 3, startedAt: 55 });
});

it("requires a user-backed, live chat execution, including on a root without collaboration metadata", () => {
  const st = KuloStateDoc.definition.initial();
  setup(st);
  const root = st.tickets.R!;
  const blocked: Partial<TicketRecord>[] = [
    { status: "waiting" }, { status: "queued" }, { status: "pausing" }, { status: "ready" }, { status: "stopped" },
    { activeTaskId: undefined }, { startedRunningAt: undefined }, { runEpoch: 0 }, { cleanupPending: true },
    { memberExecution: undefined }, { agentAssignment: undefined }, { workerConversationId: 11 },
    { waiting: { reason: "user", since: 3 } }, { schedule: { executeAt: 1, nextRunAt: null } },
    { deliveryClaim: "inline_waiting" }, { deliveryClaim: "claimed_inline" }, { finalRelayPending: true },
    { latestReport: { state: "ready", summary: privateText, at: 7 } },
    { executionRoute: { version: 1, kind: "own", revision: 1, sourceEntryIds: [], requiredMemberIds: [] } },
    { executionVersion: "member-v1", executionRoute: undefined, memberExecution: { ...root.memberExecution!, sourceEntryId: undefined } },
  ];
  for (const patch of blocked) expect(chatWorkForTicket(st, { ...root, ...patch }), JSON.stringify(patch)).toBeUndefined();
  expect(chatWorkForTicket(st, root)?.memberId).toBe("kulo");
  const group = st.topics!.group!.collaboration!;
  group.kind = "item";
  expect(chatWorkForTicket(st, st.tickets.P!)).toBeUndefined();
  st.tickets.P!.memberExecution!.scope = "item";
  st.tickets.C!.memberExecution!.scope = "item";
  expect(chatWorkForTicket(st, st.tickets.C!)?.memberId).toBe("a");
});

it.each(["root", "direct", "topic", "lane"])("shows real %s work after the foreground reply, until the run settles", async kind => {
  const release = createGate(), started = createGate(), first = createGate();
  const group = kind === "topic" || kind === "lane";
  const { hub } = await createHubFixture({
    enableLocalEnv: true, config: { roles: {}, externalClients: {} },
    orchestrator: [
      ...(kind === "lane" ? [async () => { started.resolve(); await first.promise; return "清单已检查"; }] : []),
      toolTurn("kulo_dispatch", { command_id: "compare", inline_wait_ms: 0 }), "正在核对", "已核对",
    ],
    worker: async () => { await release.promise; return reportTurn("已确认结果"); },
  });
  const member = await hub.collaboration.saveAgent({ name: "Neon", memory: "", instructions: "" });
  const topicId = group ? (await hub.collaboration.saveTopic({ title: "试验", members: ["kulo", member.id] })).id
    : kind === "root" ? "root" : member.topicId;
  const text = (group ? "@Neon " : "") + "检查两版布局";
  const state = () => hub.harness.snapshot(KuloStateDoc, BG);
  const rows = async () => (await hub.getTopicView(topicId, BG)).messages;
  const work = async () => (await hub.getBoardSnapshot(BG)).tickets.map(t => t.chatWork).filter(Boolean);
  try {
    if (kind === "lane") {
      const initial = "@Kulo 检查清单";
      await hub.sendUserMessage(initial, { topicId, requestId: "list", ...picked(initial, mainMember) }, BG);
      await started.promise;
    }
    await hub.sendUserMessage(text, { topicId, requestId: "compare", ...(group && picked(text, member)) }, BG);
    await waitFor(async () => (await rows()).some(m => m.text === "正在核对") &&
      Object.values((await state())!.tickets).some(t => t.status === "running"), 5000);
    const st = (await state())!, ticket = Object.values(st.tickets)[0]!;
    const conversationId = st.topics![topicId]!.conversationId;
    if (kind === "lane") expect(ticket.originConversationId).not.toBe(conversationId);
    expect(await work()).toEqual([{ topicId, conversationId, memberId: kind === "root" ? "kulo" : member.id,
      runEpoch: ticket.runEpoch, startedAt: ticket.startedRunningAt }]);
    if (!group) {
      const chatWork = (await work())[0]!;
      await expect(hub.deliverClientMessage({ type: "ticket.stop", ticketId: ticket.id, commandId: "not-a-group", chatWork }))
        .rejects.toMatchObject({ code: "ticket_authority_changed" });
    }
    release.resolve();
    await waitFor(async () => (await rows()).some(m => m.text === "已核对"), 5000);
    expect(await work()).toEqual([]);
  } finally { release.resolve(); first.resolve(); }
  if (kind === "lane") await waitFor(async () => (await rows()).some(m => m.text === "清单已检查"), 5000);
});

it("streams only the delegated member's public work identity, including through a new subscription", async () => {
  let memberId = "";
  const release = createGate(), coordinate = assignmentWorker(() => memberId, privateText, "核对完毕");
  const { hub, server } = await createHubFixture({
    http: true, enableLocalEnv: true, config: { roles: {}, externalClients: {}, executor: { maxConcurrentWorkers: 1 } },
    orchestrator: [toolTurn("kulo_dispatch", { command_id: "work", inline_wait_ms: 0 }), "我来跟进", "已核对"],
    worker: async (ctx, call) => {
      if (!collectContextTools(ctx).has("kulo_work")) await release.promise;
      return coordinate(ctx, call);
    },
  });
  memberId = (await hub.collaboration.saveAgent({ name: "Neon", memory: "", instructions: privateText })).id;
  const topic = await hub.collaboration.saveTopic({ title: "工作", members: ["kulo", memberId] });
  const url = new URL(server!.clientWsUrl);
  url.searchParams.set("ticketDeltas", "1");
  const socket = await connectHubWs(url.href);
  await socket.waitType("hub.snapshot");
  const text = "@Kulo 让 Neon 看一下布局，你跟进。";
  try {
    await hub.sendUserMessage(text, { topicId: topic.id, requestId: "group", ...picked(text, mainMember) }, BG);
    const delta = await socket.waitType("hub.ticket_delta", m => m.upsert.some(t => t.chatWork?.memberId === memberId), 5000);
    const child = delta.upsert.find(t => t.chatWork?.memberId === memberId)!;
    expect(child.chatWork).toEqual({ topicId: topic.id, conversationId: topic.conversationId, memberId,
      startedAt: expect.any(Number), runEpoch: 1 });
    expect(child.role).toBe("");
    expect(JSON.stringify(child)).not.toContain(privateText);
    const second = await connectHubWs(url.href);
    const snapshot = await second.waitType("hub.snapshot");
    expect(snapshot.tickets.filter(t => t.chatWork)).toEqual([child]);
    release.resolve();
    await second.waitType("hub.ticket_delta", m => m.removed.includes(child.id), 5000);
    await waitFor(async () => (await hub.getTopicView(topic.id, BG)).messages.some(m => m.text === "已核对"), 5000);
    expect((await hub.getBoardSnapshot(BG)).tickets.some(t => t.chatWork)).toBe(false);
  } finally { release.resolve(); }
});

it("keeps Kulo idle throughout an actual subconscious pass", async () => {
  const entered = createGate(), release = createGate();
  const { hub } = await createHubFixture({
    quietHours: false, config: { model: { apiKey: "" } },
    respond: async () => {
      entered.resolve();
      await release.promise;
      return JSON.stringify({ extractedFacts: [], partialProposals: [], candidates: [] });
    },
  });
  await configureFauxBackground(hub);
  await hub.harness.commit(async tx => {
    (await tx.doc(AssistantDoc)).enabled = true;
    await setSubconsciousRuntimeModeInTx(tx, "active");
  }, BG);
  await hub.assistantLedger.recordDigest({
    createdAt: Date.now(), appId: "sample.calendar", appLabel: "日历", category: "work",
    disposition: "archive", urgency: "normal", digest: "材料待验收", eventIds: ["e"], situationKey: "sample",
  }, s => s);
  const pass = hub._rt.superagent.runQuietSubconsciousPass({ topicId: "root", minQuietGapMs: 0 });
  try {
    expect(await Promise.race([entered.promise.then(() => "running"), pass.then(r => r?.status)])).toBe("running");
    expect((await hub.getBoardSnapshot(BG)).tickets.some(t => t.chatWork)).toBe(false);
  } finally { release.resolve(); }
  expect(await pass).toMatchObject({ status: "completed", llmCalls: 1 });
  expect((await hub.getBoardSnapshot(BG)).tickets.some(t => t.chatWork)).toBe(false);
});
