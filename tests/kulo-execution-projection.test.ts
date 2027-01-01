import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { Harness, MemoryStorage, createRegistry } from "@earendil-works/pi-durable";
import { applyTicketBoardDelta, type TicketRecord } from "@kulo/protocol";
import { afterEach, expect, it, vi } from "vitest";
import { handleExternalAgentPermission } from "../packages/hub/src/core/hub-confirmations.js";
import { KuloStateDoc, ensureDefaultRootTopic, type KuloDurableState } from "../packages/hub/src/state.js";
import { TicketBoardProjection, TicketInspectionService } from "../packages/hub/src/ticket-inspection.js";
import { assignmentWorker } from "./helpers/assignment-worker.js";
import { saveFixtureMember } from "./helpers/fixture-member.js";
import { createHubFixture, sendAndWait, toolTurn } from "./helpers/hub-harness.js";
import { installMockExternalWorker, type MockExternalRunHelpers } from "./helpers/mock-external-worker.js";
import { connectHubWs } from "./helpers/net-ws-harness.js";
import { waitFor } from "./helpers/temp-env.js";

const secret = "内部复验过程";
const clean = (value: unknown) => expect(JSON.stringify(value)).not.toContain(secret);
const handles: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of handles.splice(0)) await close(); });

async function fixture() {
  const h = await Harness.open(new MemoryStorage(), { models: createModels(), registry: createRegistry() }, BG);
  const board = new TicketBoardProjection();
  handles.push(async () => { board.close(); await h.close(BG); });
  const agent = { model: { provider: "openai", modelId: "test-model" } };
  const cid = +(await h.root(BG, { agent })).id;
  const conversation = async () => +(await h.createConversation({ ownership: { kind: "ownerless" }, agent }, BG)).id;
  const parent: TicketRecord = {
    id: "P", commandId: "parent", title: "核对记录", goal: "核对记录", scope: "只读", role: "kulo",
    originTopicId: "root", originConversationId: cid, workerConversationId: await conversation(),
    status: "running", runEpoch: 1, envId: "local", workspaceDir: "/parent", createdAt: 1, updatedAt: 1,
    executionVersion: "member-v2", executionRoute: { version: 1, kind: "own", sourceEntryIds: [1], revision: 1, requiredMemberIds: ["neon"] },
    memberExecution: {
      version: 1, memberId: "kulo", authorId: "kulo", name: "Kulo", sourceEntryId: 1, grantKey: "test",
      assistant: { defaultModel: "test-model", thinkingLevel: "off" }, instructions: secret, mode: "self", scope: "private",
    },
    resumePrompt: secret, latestReport: { state: "progress", summary: "已完成初步检查", at: 1 },
  };
  const child: TicketRecord = {
    ...parent, id: "C", commandId: "child", title: secret, goal: secret, role: "neon", status: "ready",
    workerConversationId: await conversation(), workspaceDir: "/" + secret, envId: "remote",
    executionRoute: { version: 1, kind: "assignment", parentId: "P", parentEpoch: 1, revision: 1 },
    memberExecution: { ...parent.memberExecution!, memberId: "neon", mode: "delegated", name: "Neon" },
    latestReport: { state: "ready", summary: secret, deliverable: secret, at: 2 },
  };
  const edit = (f: (st: KuloDurableState) => void) => h.commit(async tx => f(await tx.doc(KuloStateDoc)), BG);
  await edit(st => {
    ensureDefaultRootTopic(st);
    for (const t of [parent, child]) {
      st.tickets[t.id] = t;
      st.conversationToTicket[t.workerConversationId] = t.id;
    }
  });
  await board.open(h, () => {}, BG);
  const roles = {}, refresh = () => board.refresh(roles, 3, () => 0, s => s);
  const hydrate = vi.fn(async () => [{ id: 2, role: "system_note", text: secret }]);
  const inspect = new TicketInspectionService({
    harness: h, hydrateMessages: hydrate, connectionManager: { redact: (s: string) => s },
    watchdog: { getLastActivityAt: () => 0 },
  } as never);
  return { board, refresh, inspect, cid, edit, hydrate };
}

it("protects the unscoped snapshot, subscribed deltas and voice hooks before and after a child finishes", async () => {
  const { board, refresh, cid, edit } = await fixture();
  const first = refresh();
  clean(first.delta);
  clean(board.snapshot());
  expect(first.voiceChanges.has("C")).toBe(false);
  expect(board.snapshot().tickets.map(t => t.id)).toEqual(["P"]);
  expect(board.snapshot(cid).tickets.map(t => t.id)).toEqual(["P"]);
  await edit(st => {
    const child = st.tickets.C!;
    child.status = "running";
    child.latestReport = { state: "progress", summary: secret, at: 3 };
  });
  const running = refresh();
  clean(running.delta);
  const before = board.snapshot().tickets;
  expect(before.find(t => t.id === "C")).toMatchObject({ envId: "remote", status: "running" });
  expect(board.snapshot(cid).tickets.map(t => t.id)).toEqual(["P"]);
  await edit(st => {
    const child = st.tickets.C!;
    child.status = "ready";
    child.latestReport = { state: "ready", summary: secret, at: 4 };
  });
  const done = refresh();
  clean(done.delta);
  expect(done.delta?.removed).toContain("C");
  expect(applyTicketBoardDelta(before, done.delta!)).toEqual(board.snapshot().tickets);
  expect(board.snapshot().tickets.map(t => t.id)).toEqual(["P"]);
});

it("projects an actual intervention without a child report, private prompt or permission command", async () => {
  const { board, refresh, edit, cid } = await fixture();
  refresh();
  await edit(st => {
    const t = st.tickets.C!;
    t.status = "running";
    t.externalExecution = {
      binding: { kind: "codex", envId: "remote", verifiedAt: 1 },
      sessionId: secret, recentEvents: [{ sequence: 1, at: 2, type: "tool", text: secret }],
      pendingPermissions: [{ id: "approval", title: secret, command: secret, choices: [{ id: "allow", label: "允许" }] }],
      userPromptedPermissions: ["approval"],
    };
  });
  const { delta, voiceChanges } = refresh();
  for (const tickets of [delta!.upsert, board.snapshot().tickets, board.snapshot(cid).tickets]) {
    clean(tickets);
    expect(tickets.find(t => t.id === "C")?.pendingExternalPermission).toEqual({ count: 1, awaitingUser: true });
  }
  expect(voiceChanges.has("C")).toBe(false);
  // A parent-only change also revokes cached child actions.
  await edit(st => { st.tickets.P!.runEpoch++; });
  const revoked = refresh();
  clean(revoked.delta);
  expect(board.snapshot().tickets.find(t => t.id === "C")?.pendingExternalPermission).toBeUndefined();
  expect(board.snapshot(cid).tickets.some(t => t.id === "C")).toBe(false);
});

it("keeps the user question and actions on authorized detail only and withdraws them on origin revocation", async () => {
  const { board, refresh, edit, inspect, cid } = await fixture();
  const detail = "确认下一步吗？", options = [{ id: "continue", label: "继续" }];
  await edit(st => {
    const t = st.tickets.C!;
    t.status = "waiting";
    t.waiting = { reason: "user", since: 3, waitToken: secret, detail, options };
  });
  const { delta } = refresh();
  for (const tickets of [delta!.upsert, board.snapshot().tickets, board.snapshot(cid).tickets]) {
    clean(tickets);
    expect(tickets.find(t => t.id === "C")?.waiting).toEqual({ reason: "user", since: 3 });
  }
  const prompt = await inspect.inspectTicketDetail("C");
  clean(prompt);
  expect(prompt.ticket.waiting).toEqual({ reason: "user", since: 3, detail, options });
  await edit(st => { st.tickets.C!.originProjectId = "revoked"; });
  refresh();
  expect(board.snapshot(cid).tickets.some(t => t.id === "C")).toBe(false);
  expect((await inspect.inspectTicketDetail("C")).ticket.waiting).toBeUndefined();
});

it("does not hydrate internal transcripts and preserves the owner's public progress and final result", async () => {
  const { inspect, edit, hydrate } = await fixture();
  const child = await inspect.inspectTicketDetail("C");
  clean(child);
  expect(child.transcript).toEqual([]);
  const parent = await inspect.inspectTicketDetail("P");
  clean(parent);
  expect(parent.ticket.latestReport?.summary).toBe("已完成初步检查");
  await edit(st => {
    st.tickets.P!.status = "ready";
    st.tickets.P!.latestReport = { state: "ready", summary: "检查完成", deliverable: "核对结论", at: 5 };
  });
  const done = await inspect.inspectTicketDetail("P");
  clean(done);
  expect(done.ticket.latestReport?.deliverable).toBe("核对结论");
  expect(hydrate).not.toHaveBeenCalled();
  await expect(inspect.listTicketDeliverables("C")).rejects.toMatchObject({ status: 403 });
});

it("never interprets damaged v2 routing as a legacy public job, including on direct reads", async () => {
  const { board, refresh, edit, inspect, cid } = await fixture();
  await edit(st => { delete st.tickets.C!.executionRoute; });
  clean(refresh().delta);
  clean(board.snapshot());
  expect(board.snapshot(cid).tickets.some(t => t.id === "C")).toBe(false);
  clean(await inspect.inspectTicketDetail("C"));
  await expect(inspect.inspectWorker("C", BG, cid)).rejects.toMatchObject({ code: "ticket_scope_denied" });
});

it("only subscribes to the selected authorized external session and drops it on a restricted inspection", async () => {
  const { hub, startHttpServer } = await createHubFixture();
  const { server } = await startHttpServer();
  const cid = +hub.rootConversation.id;
  await hub.harness.commit(async tx => {
    const st = await tx.doc(KuloStateDoc);
    const legacy: TicketRecord = {
      id: "L", commandId: "normal", title: "正常任务", goal: "核对", scope: "只读", role: "reviewer",
      originTopicId: "root", originConversationId: cid, workerConversationId: 4001,
      externalExecution: { binding: { kind: "codex", envId: "remote" }, sessionId: "public" },
      status: "running", runEpoch: 1, envId: "remote", workspaceDir: "/work", createdAt: 1, updatedAt: 1,
    };
    st.tickets.L = legacy;
    st.tickets.C = { ...legacy, id: "C", commandId: "restricted", executionVersion: "member-v2", workerConversationId: 4002,
      title: secret, externalExecution: { binding: { kind: "codex", envId: "remote" }, sessionId: secret } };
  }, BG);
  const ws = await connectHubWs(server.clientWsUrl);
  clean(await ws.waitType("hub.snapshot"));
  const inspect = async (ticketId: string) => {
    const after = ws.mark();
    ws.send({ type: "ticket.inspect", ticketId });
    await ws.waitForJson(m => m.type === "hub.ticket_detail" && m.ticket.id === ticketId, { after });
  };
  const emit = (ticketId: string, runEpoch: number, sessionId: string, activeSessionMode: string) =>
    hub._onExternalTelemetry({ ticketId, runEpoch, sessionId, envId: "remote", activeSessionMode });
  await inspect("L");
  emit("L", 1, "public", "planning");
  await ws.waitType("hub.ticket_telemetry", m => m.ticketId === "L" && m.sessionId === "public");
  const mark = ws.mark();
  await inspect("C");
  emit("C", 1, secret, "planning");
  emit("L", 1, "public", "review");
  await inspect("L");
  await hub.harness.commit(async tx => { (await tx.doc(KuloStateDoc)).tickets.L!.originProjectId = "revoked"; }, BG);
  await hub._broadcastTickets(BG);
  emit("L", 1, "public", "blocked");
  await hub.harness.commit(async tx => { delete (await tx.doc(KuloStateDoc)).tickets.L!.originProjectId; }, BG);
  await hub._broadcastTickets(BG);
  await inspect("L");
  emit("L", 2, secret, "planning");
  // A following detail frame is an ordered barrier for previous WS writes.
  await inspect("C");
  const frames = ws.messages.slice(mark);
  clean(frames);
  expect(frames.some(m => m.type === "hub.ticket_telemetry")).toBe(false);
});

it("keeps a real assigned worker's permission card actionable without exposing the session transcript", async () => {
  let memberId = "";
  const { hub } = await createHubFixture({
    enableLocalEnv: true, config: { roles: {}, externalClients: {} },
    orchestrator: [toolTurn("kulo_dispatch", {}), "我会跟进。", "已处理。"],
    worker: assignmentWorker(() => memberId, "检查示例", "不应走本地工作分支"),
  });
  memberId = (await saveFixtureMember(hub, "Neon")).id;
  const answers: string[] = [];
  let worker: MockExternalRunHelpers | undefined;
  installMockExternalWorker(hub, {
    onRun(x) {
      worker = x;
      x.emitEvent("tool", secret);
      x.requestPermission("read", "读取示例文档", [{ id: "yes", label: "允许" }, { id: "no", label: "拒绝" }]);
    },
    onRespond(_run, _permission, choice) { answers.push(choice); },
  });
  const conversationId = +hub.rootConversation.id;
  const jobs = async () => Object.values((await hub.harness.snapshot(KuloStateDoc, BG))!.tickets);
  await sendAndWait(hub, "让 Neon 检查示例。");
  const t = await waitFor(async () => (await jobs()).find(t =>
    t.executionRoute?.kind === "assignment" && t.externalExecution?.pendingPermissions?.length),
  { timeoutMs: 5000, diagnose: async () => (await jobs()).map(t => [t.role, t.status, t.latestReport?.summary]) });
  const base = { ticketId: t.id, runEpoch: t.runEpoch, permissionId: "read" };
  const ask = await handleExternalAgentPermission(hub, { ...base, mode: "ask_user" }, { conversationId, callId: "ask" });
  expect(ask).toMatchObject({ status: "awaiting_user_confirmation", cardId: expect.any(String) });
  const board = await hub.getBoardSnapshot(BG, conversationId);
  expect(board.tickets.find(c => c.id === t.id)?.pendingExternalPermission).toEqual({ count: 1, awaitingUser: true });
  expect(JSON.stringify(await hub.uiCards.snapshot(conversationId))).toContain("读取示例文档");
  clean([board, await hub.inspectTicketDetail(t.id)]);
  const result = await handleExternalAgentPermission(hub, { ...base, mode: "decide", choiceId: "no" }, { conversationId, callId: "deny" });
  clean(result);
  expect(answers).toEqual(["no"]);
  expect((await hub.getBoardSnapshot(BG, conversationId)).tickets.some(c => c.id === t.id)).toBe(false);
  worker!.emitText("已尊重用户决定。");
  worker!.finish();
  await waitFor(async () => (await jobs()).some(t => t.finalRelay?.state === "submitted"), 5000);
});
