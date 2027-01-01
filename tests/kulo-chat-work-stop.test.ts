import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { ChatWork } from "@kulo/protocol";
import { describe, expect, it, vi } from "vitest";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import {
  allToolResults, allToolResultsText, createHubFixture, lastUserText, reportTurn, toolResultText, toolTurn,
  type HubFixture, type HubFixtureOptions,
} from "./helpers/hub-harness.js";
import { connectHubWs } from "./helpers/net-ws-harness.js";
import { createGate, waitFor } from "./helpers/temp-env.js";
import { connector, hasWatchTestConnector, pairWatchClients } from "./helpers/watch-hub.js";
import { mainMember, picked } from "./selected-mentions.js";

const names = ["Helium", "Carbon", "Astra"] as const;
type Member = typeof names[number];
const models = [{ id: "test-model" }, ...names.map(id => ({ id }))];
const state = async (fx: HubFixture) => (await fx.hub.harness.snapshot(KuloStateDoc, BG))!;
const jobs = async (fx: HubFixture) => Object.values((await state(fx)).tickets);
type Stop = { type: "ticket.stop"; ticketId: string; commandId: string; chatWork: ChatWork };

async function connect(fx: HubFixture) {
  const socket = await connectHubWs(fx.server!.clientWsUrl);
  const snapshot = await socket.waitType("hub.snapshot");
  const send = (request: Stop) => {
    const after = socket.mark();
    socket.send(request);
    return socket.waitForJson(m => (m.type === "hub.ack" || m.type === "hub.error") && m.commandId === request.commandId, { after });
  };
  return { socket, snapshot, send };
}

// Run all four workers through the durable scheduler. Hold real model calls so
// that the tests choose which report or user command reaches the Hub first.
async function setup(survivors: Member[] = ["Carbon", "Astra"], mode?: "beforeWait" | "revise" | "mobile") {
  const controls = new Map(names.map(name => [name, createGate()]));
  const allowWait = createGate();
  const revision = createGate();
  const reviewStart = mode === "revise" ? 7 : 4;
  const ids = new Map<Member, string>();
  const children = new Map<Member, string>();
  const work = (action: string, args = {}) => toolTurn("kulo_work", { action, ...args });
  let index = 0;
  const options: HubFixtureOptions = {
    enableLocalEnv: true, quietHours: false,
    http: mode === "mobile" ? {
      mobileConnector: { binaryPath: connector, listen: "127.0.0.1:0", enableTailscale: false, systemTailscaleOrigins: [] },
    } : true,
    config: { roles: {}, externalClients: {}, executor: { maxConcurrentWorkers: 4 }, model: { subscriptionModels: { openai: models } } },
    scripted: { models }, orchestrator: [toolTurn("kulo_dispatch", { command_id: "work", inline_wait_ms: 0 }), "我来跟进。", "已核对剩余成果。"],
    worker: async (ctx, call) => {
      if (call.model.id !== "test-model") {
        const gate = mode === "revise" && index > 5 && call.model.id === "Helium"
          ? revision : controls.get(call.model.id as Member)!;
        const signal = call.options?.signal;
        const onAbort = () => gate.resolve();
        signal?.addEventListener("abort", onAbort, { once: true });
        try { if (!signal?.aborted) await gate.promise; } finally { signal?.removeEventListener("abort", onAbort); }
        // Even an aborted model returns a result here. It must never be accepted.
        return reportTurn(call.model.id + " 的结果");
      }
      const n = index++;
      if (n && n <= names.length) {
        const receipt = JSON.parse(toolResultText(allToolResults(ctx, "kulo_work").at(-1)));
        children.set(names[n - 1]!, receipt.task_id);
      }
      if (n < names.length) return work("delegate", { member_id: ids.get(names[n]!), goal: "独立检查 " + names[n] + " 的图案" });
      if (n === names.length) {
        if (mode === "beforeWait") await allowWait.promise;
        return work("wait");
      }
      if (n < reviewStart) {
        const task_id = children.get("Helium");
        if (n === 4) return work("inspect", { task_id });
        if (n === 5) return work("revise", { task_id, feedback: "补充猫的图案细节。" });
        return work("wait");
      }
      // Deliberately try to undo the user's choice with a fresh delegation.
      if (n === reviewStart) return work("delegate", { member_id: ids.get("Helium"), goal: "请重新检查猫的图案" });
      const action = n - reviewStart - 1;
      const member = survivors[Math.floor(action / 2)];
      if (!member) return reportTurn("已核对剩余成果。");
      const task_id = children.get(member);
      return action % 2 === 0 ? work("inspect", { task_id }) : work("accept", { task_id, feedback: "成果已核对。" });
    },
  };
  const fx = await createHubFixture(options);
  for (const name of names) {
    ids.set(name, (await fx.hub.collaboration.saveAgent({
      name, memory: "", instructions: "负责 " + name + " 图案。",
      assistant: { defaultProvider: "openai", defaultModel: name, thinkingLevel: "off" },
    })).id);
  }
  const topic = await fx.hub.collaboration.saveTopic({ title: "设计", members: ["kulo", ...ids.values()] });
  const text = "@Kulo 你安排 Helium 检查猫的图案，Carbon 检查狗的图案，Astra 检查鸟的图案，最后一起交付。";
  const wait = (done: () => Promise<boolean>) => waitFor(done, { timeoutMs: 10_000, diagnose: async () => ({
    calls: fx.scripted!.calls.map(c => c.modelId),
    lastResult: fx.scripted!.calls.length && allToolResultsText(fx.scripted!.calls.at(-1)!.ctx).slice(-200),
    tasks: (await jobs(fx)).map(t => [t.status, t.memberExecution?.name, t.latestReport?.summary, t.finalRelay?.state]),
  }) });
  const release = (name: Member) => controls.get(name)!.resolve();
  const releaseAll = () => { allowWait.resolve(); revision.resolve(); names.forEach(release); };
  try {
    await fx.hub.sendUserMessage(text, { topicId: topic.id, requestId: "joint", ...picked(text, mainMember) }, BG);
    await wait(async () => {
      const [parent, ...members] = await jobs(fx);
      // The owner may occupy the last slot until it calls wait.
      const active = mode === "beforeWait" ? names.slice(0, 2) : names;
      return (mode === "beforeWait" ? children.size === 3 : parent?.waiting?.reason === "members") && members.length === 3 &&
        active.every(name => members.some(t => t.role === ids.get(name) && t.status === "running")
          && fx.scripted!.calls.some(c => c.modelId === name));
    });
    const { socket, snapshot, send } = await connect(fx);
    const stop = (name: Member): Stop => {
      const ticketId = children.get(name)!;
      const target = snapshot.tickets.find(t => t.id === ticketId)!.chatWork;
      expect(target).toEqual({
        topicId: topic.id, conversationId: topic.conversationId, memberId: ids.get(name), runEpoch: 1, startedAt: expect.any(Number),
      });
      return { type: "ticket.stop", commandId: "stop-" + name, ticketId, chatWork: target! };
    };
    const restart = async () => {
      const { stateDir, identityDir, localEnvRoot } = fx;
      await socket.close();
      await fx.close();
      return createHubFixture({ ...options, config: { ...options.config, stateDir, identityDir, localEnvRoot } });
    };
    return { fx, ids, topic, snapshot, stop, send, wait, release, releaseAll, restart, allowWait, survivors, reviewStart, mode };
  } catch (error) {
    releaseAll();
    throw error;
  }
}

async function expectReview({ fx, wait, topic, survivors, reviewStart, mode }: Awaited<ReturnType<typeof setup>>) {
  await wait(async () => (await jobs(fx))[0]?.finalRelay?.state === "submitted" &&
    (await fx.hub.getTopicView(topic.id, BG)).messages.some(m => m.text === "已核对剩余成果。"));
  const tasks = await jobs(fx);
  expect(tasks).toHaveLength(4);
  expect(tasks[0]).toMatchObject({ runEpoch: mode === "revise" ? 3 : 2, status: "ready" });
  const worker = fx.scripted!.calls.filter(c => c.role === "worker" && c.modelId === "test-model");
  const main = fx.scripted!.calls.filter(c => c.role === "orchestrator" && lastUserText(c.ctx).includes("[KULO_WORKER_RELAY]"));
  expect(main).toHaveLength(1);
  const afterRetry = allToolResults(worker[reviewStart + 1]!.ctx, "kulo_work").at(-1);
  expect(toolResultText(afterRetry)).toContain("停止");
  const review = lastUserText(worker[reviewStart]!.ctx);
  expect(review).toMatch(/用户.*停止/);
  const relay = lastUserText(main[0]!.ctx);
  const stopped = relay.split("\n").find(line => /user stopped/i.test(line));
  for (const name of names) {
    const t = tasks.find(t => t.memberExecution?.name === name)!;
    expect(t.finalRelay).toBeUndefined();
    expect(relay).not.toContain(name + " 的结果");
    if (survivors.includes(name)) {
      expect(t.executionRoute).toMatchObject({ accepted: { runEpoch: 1 } });
      expect(allToolResultsText(worker.at(-1)!.ctx)).toContain(name + " 的结果");
    } else {
      const epoch = mode === "revise" ? 2 : 1;
      expect(t).toMatchObject({ status: "stopped", runEpoch: epoch + 1, userStop: { actor: "user", reason: "user_requested", runEpoch: epoch } });
      expect(t.latestReport).toBeUndefined();
      expect(fx.scripted!.calls.filter(c => c.modelId === name)).toHaveLength(epoch);
      expect(review).toContain(name);
      expect(stopped).toContain(name);
    }
  }
}

describe("user stop in a live group", () => {
  it.skipIf(!hasWatchTestConnector)("accepts an iPhone HTTP stop and an Android WS stop while the third member continues", async () => {
    const scenario = await setup(["Astra"], "mobile");
    const { fx, stop, release } = scenario;
    try {
      const { phone, request, pairAndroid, origin } = await pairWatchClients(fx.server!.url);
      const android = await pairAndroid();
      const ws = await connectHubWs(origin + "/ws/client", android.clientToken, android.spkiSHA256);
      await ws.waitType("hub.snapshot");
      const a = { ...stop("Helium"), reason: "用户主动停止本次任务" };
      const b = { ...stop("Carbon"), reason: a.reason };
      ws.send(b);
      const reply = await request("/api/client/commands", "POST", a, phone.clientToken);
      expect(JSON.parse(reply.data)).toMatchObject({ ok: true, ack: { type: "hub.ack", action: a.type, commandId: a.commandId, ticketId: a.ticketId } });
      expect(await ws.waitType("hub.ack")).toMatchObject({ action: b.type, commandId: b.commandId, ticketId: b.ticketId });
      await ws.close();
      expect((await jobs(fx)).map(t => t.status)).toEqual(["waiting", "stopped", "stopped", "running"]);
      release("Astra");
      await expectReview(scenario);
    } finally { scenario.releaseAll(); }
  });

  it.skipIf(!hasWatchTestConnector)("limits paired mobile stops to the live member and deduplicates Watch relay and direct delivery", async () => {
    const scenario = await setup(undefined, "mobile");
    const { fx, stop, release } = scenario;
    try {
      const { phone, watch, request, pairAndroid } = await pairWatchClients(fx.server!.url);
      const android = await pairAndroid();
      const target = { ...stop("Helium"), reason: "用户主动停止本次任务" };
      const post = (body: unknown, token?: string) => request("/api/client/commands", "POST", body, token);
      expect((await post({ ...target, chatWork: undefined }, phone.clientToken)).status).toBe(400);
      expect((await post({ ...target, chatWork: { ...target.chatWork, runEpoch: 2 } }, android.clientToken)).status).toBe(409);
      expect((await post({ ...target, originDeviceId: watch.deviceId }, android.clientToken)).status).toBe(403);
      expect((await jobs(fx))[1]!.status).toBe("running");
      const ack = { type: "hub.ack", action: target.type, commandId: target.commandId, ticketId: target.ticketId };
      const relayed = await post({ ...target, originDeviceId: watch.deviceId }, phone.clientToken);
      expect(JSON.parse(relayed.data)).toMatchObject({ ok: true, ack });
      expect(JSON.parse((await post(target)).data)).toMatchObject({ ok: true, ack: { ...ack, deduplicated: true } });
      expect((await jobs(fx)).map(t => t.status)).toEqual(["waiting", "stopped", "running", "running"]);
      release("Carbon");
      release("Astra");
      await expectReview(scenario);
    } finally { scenario.releaseAll(); }
  });

  it("keeps waiting for B and C, rejects reassignment of A and reviews both surviving results exactly once", async () => {
    const scenario = await setup();
    const { fx, ids, stop, send, wait, release } = scenario;
    try {
      expect((await jobs(fx))[0]!.executionRoute).toMatchObject({ requiredMemberIds: [...ids.values()] });
      const request = stop("Helium");
      const peer = await connect(fx);
      const replies = await Promise.all([send(request), peer.send(request)]);
      for (const r of replies) expect(r).toMatchObject({ type: "hub.ack", ticketId: request.ticketId });
      expect(replies.filter(r => r.type === "hub.ack" && r.deduplicated)).toHaveLength(1);
      const [parent, first, second, third] = await jobs(fx);
      expect(parent).toMatchObject({ status: "waiting", waiting: { reason: "members" } });
      expect(first).toMatchObject({ status: "stopped", runEpoch: 2, userStop: {
        actor: "user", reason: "user_requested", runEpoch: 1, commandId: request.commandId, at: expect.any(Number),
      } });
      expect(second?.status).toBe("running");
      expect(third?.status).toBe("running");
      expect(await send({ ...request, commandId: "already-stopped" })).toMatchObject({ type: "hub.error", code: "ticket_stopped" });
      expect(await send({ ...stop("Carbon"), commandId: request.commandId })).toMatchObject({ type: "hub.error", code: "request_intent_conflict" });
      release("Carbon");
      await wait(async () => (await jobs(fx))[2]!.status === "ready");
      expect((await jobs(fx))[0]?.waiting?.reason).toBe("members");
      release("Astra");
      await expectReview(scenario);
    } finally { scenario.releaseAll(); }
  });

  it("prevents a cascading stop, honors two concurrent member stops before Kulo parks and accepts the remaining work", async () => {
    const scenario = await setup(["Astra"], "beforeWait");
    const { fx, snapshot, stop, send, wait, release, allowWait } = scenario;
    try {
      const owner = snapshot.tickets.find(t => t.chatWork?.memberId === "kulo")!;
      const { stopBlocked, ...beforeDelegation } = owner.chatWork!;
      expect(stopBlocked).toBe("delegating");
      expect(await send({ type: "ticket.stop", commandId: "stale-owner", ticketId: owner.id, chatWork: beforeDelegation }))
        .toMatchObject({ type: "hub.error", code: "ticket_authority_changed" });
      const replies = await Promise.all([send(stop("Helium")), send(stop("Carbon"))]);
      expect(replies.map(r => r.type)).toEqual(["hub.ack", "hub.ack"]);
      expect((await jobs(fx))[0]?.status).toBe("running");
      allowWait.resolve();
      await wait(async () => (await jobs(fx))[0]?.waiting?.reason === "members");
      release("Astra");
      await expectReview(scenario);
    } finally { scenario.releaseAll(); }
  });

  it("rejects stale or mixed targets and late stops after delivery, then wakes when the last outstanding member is stopped", async () => {
    const scenario = await setup();
    const { fx, stop, send, wait, release } = scenario;
    try {
      const request = stop("Helium");
      const target = request.chatWork;
      for (const mismatch of [
        { memberId: stop("Carbon").chatWork.memberId }, { topicId: "root" }, { conversationId: target.conversationId + 1 },
        { runEpoch: target.runEpoch + 1 }, { startedAt: target.startedAt + 1 },
      ]) {
        const response = await send({ ...request, commandId: "wrong-" + Object.keys(mismatch)[0], chatWork: { ...target, ...mismatch } });
        expect(response).toMatchObject({ type: "hub.error", code: "ticket_authority_changed" });
      }
      expect(await send({ ...request, commandId: "bad-epoch", chatWork: { ...target, runEpoch: 0 } }))
        .toMatchObject({ type: "hub.error", code: "invalid_message" });
      // Simulate a grant revocation after the card was sent. All five fields
      // still match the original request; admission must read live membership.
      const changeMembership = (enabled: boolean) => fx.hub.harness.commit(async tx => {
        const st = await tx.doc(KuloStateDoc);
        const group = st.topics![target.topicId]!.collaboration!;
        group.members = enabled ? ["kulo", ...scenario.ids.values()] : group.members.filter(id => id !== target.memberId);
      }, BG);
      await changeMembership(false);
      try {
        expect(await send({ ...request, commandId: "revoked" })).toMatchObject({
          type: "hub.error", code: expect.stringMatching(/^ticket_(scope_denied|authority_changed)$/),
        });
      } finally { await changeMembership(true); }
      expect((await jobs(fx)).slice(1).map(t => t.status)).toEqual(["running", "running", "running"]);
      release("Carbon");
      release("Astra");
      await wait(async () => (await jobs(fx)).slice(2).every(t => t.status === "ready"));
      expect(await send(stop("Carbon"))).toMatchObject({ type: "hub.error" });
      expect(await send(request)).toMatchObject({ type: "hub.ack" });
      await expectReview(scenario);
    } finally { scenario.releaseAll(); }
  });

  it("never lets a stale stop cancel a revision of the same ticket", async () => {
    const scenario = await setup(["Carbon", "Astra"], "revise");
    const { fx, stop, send, wait, release } = scenario;
    try {
      const original = stop("Helium");
      names.forEach(release);
      await wait(async () => {
        const [parent, member] = await jobs(fx);
        return parent?.waiting?.reason === "members" && member?.status === "running" && member.runEpoch === 2
          && fx.scripted!.calls.filter(c => c.modelId === "Helium").length === 2;
      });
      const client = await connect(fx);
      const current = client.snapshot.tickets.find(t => t.id === original.ticketId)!.chatWork;
      expect(current).toMatchObject({ ...original.chatWork, runEpoch: 2, startedAt: expect.any(Number) });
      expect(await send(original)).toMatchObject({ type: "hub.error", code: "ticket_authority_changed" });
      expect((await jobs(fx))[1]).toMatchObject({ status: "running", runEpoch: 2 });
      expect(await client.send({ ...original, commandId: "stop-revision", chatWork: current! }))
        .toMatchObject({ type: "hub.ack", ticketId: original.ticketId });
      await expectReview(scenario);
    } finally { scenario.releaseAll(); }
  });

  it("settles an entirely cancelled group without a result, preserving the decision and deduplicating replay after restart", async () => {
    const scenario = await setup([]);
    const { fx, stop, send, wait, restart } = scenario;
    try {
      const requests = names.map(stop);
      const replies = await Promise.all(requests.map(send));
      expect(replies.map(r => r.type)).toEqual(["hub.ack", "hub.ack", "hub.ack"]);
      await wait(async () => (await jobs(fx)).every(t => t.status === "stopped" && !t.cleanupPending));
      const ended = await jobs(fx);
      expect(ended).toHaveLength(4);
      for (const t of ended) {
        expect(t.waiting).toBeUndefined();
        expect(t.activeTaskId).toBeUndefined();
        expect(t.latestReport).toBeUndefined();
        expect(t.finalRelay).toBeUndefined();
      }
      for (const request of requests) {
        expect(ended.find(t => t.id === request.ticketId)?.userStop).toMatchObject({
          actor: "user", reason: "user_requested", at: expect.any(Number), runEpoch: 1, commandId: request.commandId,
        });
      }
      expect((await state(fx)).slots.holders).toEqual([]);
      const reopened = await restart();
      const client = await connect(reopened);
      expect(client.snapshot.tickets.some(t => t.chatWork)).toBe(false);
      for (const request of requests) {
        expect(await client.send(request)).toMatchObject({ type: "hub.ack", deduplicated: true, ticketId: request.ticketId });
      }
      const decisions = (tasks: typeof ended) => tasks.map(t => [t.id, t.status, t.runEpoch, t.userStop, t.finalRelay]);
      expect(decisions(await jobs(reopened))).toEqual(decisions(ended));
      expect(reopened.scripted!.calls.some(c => c.role === "worker")).toBe(false);
    } finally { scenario.releaseAll(); }
  });

  it("finishes parent cleanup on replay if the last cancellation was committed but execution cleanup failed", async () => {
    const scenario = await setup([]);
    const { fx, stop, send, wait } = scenario;
    try {
      for (const member of ["Helium", "Carbon"] as const) {
        expect(await send(stop(member))).toMatchObject({ type: "hub.ack" });
      }
      const request = stop("Astra");
      const interrupted = vi.spyOn(fx.hub.mediaJobs, "list")
        .mockRejectedValueOnce(Object.assign(new Error("interrupted cleanup"), { status: 503 }));
      try {
        expect(await send(request)).toMatchObject({ type: "hub.error", retryable: true });
      } finally { interrupted.mockRestore(); }
      const committed = await jobs(fx);
      expect(committed.map(t => t.status)).toEqual(["stopped", "stopped", "stopped", "stopped"]);
      expect(committed[3]!.userStop).toMatchObject({ actor: "user", commandId: request.commandId, runEpoch: 1 });
      expect(await send(request)).toMatchObject({ type: "hub.ack" });
      await wait(async () => (await jobs(fx)).every(t => !t.cleanupPending));
      expect((await jobs(fx))[3]!.userStop).toEqual(committed[3]!.userStop);
      expect((await state(fx)).slots.holders).toEqual([]);
    } finally { scenario.releaseAll(); }
  });
});
