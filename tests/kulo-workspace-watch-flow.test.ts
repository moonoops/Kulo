import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { WorkspaceSessions } from "../packages/hub/src/workspace-sessions.js";
import { WORKSPACE_WATCH_SILENT, workspaceWatchCursor, workspaceWatches, workspaceWatchRef } from "../packages/hub/src/workspace-watch.js";
import {
  allToolResults, collectContextTools, createHubFixture, extractSystemText, lastUserText, toolResultText, toolTurn,
  type HubFixture, type ScriptedReply,
} from "./helpers/hub-harness.js";
import { createGate, waitFor } from "./helpers/temp-env.js";
import { picked } from "./selected-mentions.js";

const count = "@Amia 核实到场人数";
const budget = "@Neon 按到场人数算午餐费，每份 38 元，另加配送费 18 元。预算 1500 元。";
const result = "现场共 36 人，住宿也要核实吗？";
const partial = "预算最多够 39 份。";
const final = "36 份共 1386 元，剩 114 元。";
const note = "用现场人数核算，记得配送费";
const tool = "kulo_watch";
const receipt = (ctx: TranscriptContext) => toolResultText(allToolResults(ctx, tool).at(-1));

type SharedContext = {
  requests: { member: string; ref: string; cursor: number; request: string; status: string }[];
  watching: { watch_id: string; ref: string; request: string }[];
  change?: { ref: string; cursor: number; update: string; note: string };
};

// Use only what was actually supplied to the model when choosing a reference.
function shared(ctx: TranscriptContext): SharedContext {
  const text = [extractSystemText(ctx), lastUserText(ctx)].join("\n");
  const json = text.split("\n").findLast(line => line.startsWith('{"recent":'));
  return json ? JSON.parse(json) : { requests: [], watching: [] };
}

function probe(fx: HubFixture, topic: { id: string; conversationId: number }) {
  const state = async () => (await fx.hub.harness.snapshot(KuloStateDoc, BG))!;
  const view = () => fx.hub.getTopicView(topic.id, BG);
  const rows = async () => (await view()).messages;
  const send = (content: string, target: { id: string; name: string }, requestId = randomUUID()) =>
    fx.hub.deliverClientMessage({ type: "chat.send", content, requestId, topicId: topic.id, whenBusy: "steer", ...picked(content, target) });
  const watches = async () => workspaceWatches(await state(), topic.conversationId);
  const calls = () => fx.scripted!.calls.map(c => c.ctx);
  const diagnose = async () => {
    const s = await state();
    return {
      messages: (await rows()).map(row => [row.author?.name, row.text]), calls: calls().map(c => [shared(c), receipt(c)]),
      runs: s.workspaceRuns, wakes: s.workspaceWakes, watches: await watches(),
    };
  };
  const until = <T>(fn: () => Promise<T>) => waitFor(fn, { diagnose, timeoutMs: 6000 });
  const answer = (text: string) => until(async () => (await rows()).find(m => m.role === "assistant" && m.text === text));
  const settled = () => until(async () => {
    const s = await state();
    return !s.workspaceWakes?.length && !Object.keys(s.workspaceRuns ?? {}).length && !(await view()).live.busy;
  });
  return { state, view, rows, send, calls, watches, until, answer, settled };
}

async function start(steps: ((ctx: TranscriptContext) => ScriptedReply | Promise<ScriptedReply>)[],
    { beforeWatch, third }: { beforeWatch?: Promise<void>; third?: boolean } = {}) {
  const first = createGate(), release = createGate();
  const fx = await createHubFixture({ orchestrator: [
    async () => { first.resolve(); await release.promise; return result; },
    async ctx => {
      const request = shared(ctx).requests.find(r => r.member === "Amia" && r.request === count);
      await beforeWatch;
      return toolTurn(tool, { action: "watch", ref: request?.ref ?? "missing-visible-ref", note });
    },
    ...steps,
  ], fallback: "意外的额外回复" });
  const a = await fx.hub.collaboration.saveAgent({ name: "Amia", instructions: "alpha-duty", memory: "alpha-private" });
  const b = await fx.hub.collaboration.saveAgent({ name: "Neon", instructions: "beta-duty", memory: "beta-private" });
  const c = third ? await fx.hub.collaboration.saveAgent({ name: "Cora", instructions: "gamma-duty", memory: "gamma-private" }) : undefined;
  const topic = await fx.hub.collaboration.saveTopic({ title: "报名", members: [a.id, b.id, ...(c ? [c.id] : [])] });
  const p = probe(fx, topic);
  await p.send(count, a);
  await first.promise;
  const requestId = randomUUID();
  await p.send(budget, b, requestId);
  return { ...p, fx, topic, requestId, a, b, c, release };
}

describe("public group updates resume the original request", () => {
  it("lets B report progress, answer another message, then resume once with the public answer and original terms", async () => {
    const other = "请出示报名码。";
    const f = await start([() => partial + WORKSPACE_WATCH_SILENT, () => other, () => final]);
    try {
      const initial = await f.answer(partial);
      const question = (await f.rows()).find(row => row.text === budget)!;
      expect(initial.author?.id).toBe(f.b.id);
      expect(initial.workspaceSourceMessageId).toBe(question.id);
      expect(collectContextTools(f.calls()[1]!)).toContain(tool);
      expect(JSON.parse(receipt(f.calls()[2]!))).toMatchObject({ status: "watching", silent: WORKSPACE_WATCH_SILENT });
      expect(await f.watches()).toMatchObject([{ memberId: f.b.id, sourceEntryId: question.id, note }]);
      await f.send("@Neon 写签到提示", f.b);
      const reply = await f.answer(other);
      expect(reply.workspaceSourceMessageId).toBe((await f.rows()).find(row => row.text === "@Neon 写签到提示")?.id);
      expect(shared(f.calls()[3]!).watching).toMatchObject([{ request: budget }]);
      expect(f.calls()).toHaveLength(4);
    } finally { f.release.resolve(); }
    const completed = await f.answer(final);
    await f.settled();
    const rows = await f.rows();
    expect(rows.map(row => row.text)).toEqual([count, budget, partial, "@Neon 写签到提示", other, result, final]);
    expect(completed.author?.id).toBe(f.b.id);
    expect(completed.workspaceSourceMessageId).toBe(rows[1]!.id);
    expect(f.calls()).toHaveLength(5);
    const resumed = f.calls()[4]!;
    expect(shared(resumed).change).toMatchObject({ ref: workspaceWatchRef(rows[0]!.id, f.a.id), update: result, note });
    expect(lastUserText(resumed)).toContain(budget);
    expect(JSON.stringify(resumed)).not.toMatch(/alpha-duty|alpha-private|beta-private/);
    expect(await f.watches()).toHaveLength(0);
    expect((await f.state()).tickets).toEqual({});
  });

  it("keeps a silent wait out of chat and lets B cancel it on a later user message without stopping A", async () => {
    const done = "改按 40 份计算，共 1538 元。";
    const f = await start([
      () => WORKSPACE_WATCH_SILENT,
      ctx => toolTurn(tool, { action: "cancel", ref: shared(ctx).watching[0]?.watch_id ?? "missing-watch-id" }),
      () => done,
    ]);
    try {
      await f.until(async () => (await f.watches()).length === 1
        && !Object.values((await f.state()).workspaceRuns ?? {}).some(r => r.memberId === f.b.id));
      expect((await f.rows()).map(m => m.text)).toEqual([count, budget]);
      await f.send("@Neon 改按 40 份，不用随实际人数再算。", f.b);
      await f.answer(done);
      expect(JSON.parse(receipt(f.calls()[4]!))).toMatchObject({ status: "cancelled" });
      expect(await f.watches()).toHaveLength(0);
    } finally { f.release.resolve(); }
    expect((await f.answer(result)).author?.id).toBe(f.a.id);
    await f.settled();
    expect(f.calls()).toHaveLength(5);
    expect((await f.rows()).filter(r => r.role === "assistant").map(m => m.text)).toEqual([done, result]);
  });

  it("returns A's answer directly when it was published while B was deciding to watch", async () => {
    const register = createGate();
    const f = await start([() => final], { beforeWatch: register.promise });
    try {
      await f.until(async () => f.calls().length === 2);
      const ref = shared(f.calls()[1]!).requests[0]!.ref;
      f.release.resolve();
      await f.until(async () => workspaceWatchCursor(await f.state(), f.topic.conversationId, ref) > 0);
    } finally { f.release.resolve(); register.resolve(); }
    await f.answer(final);
    await f.settled();
    expect(JSON.parse(receipt(f.calls()[2]!))).toMatchObject({ status: "changed", excerpt: result, terminal: true });
    expect(f.calls()).toHaveLength(3);
    expect(await f.watches()).toHaveLength(0);
  });

  it("resumes two of B's separate questions on one update without discarding the second", async () => {
    const transport = "@Neon 再按人数算 12 座车的数量";
    const decide = (ctx: TranscriptContext) => lastUserText(ctx).trim().endsWith(transport) ? "3 辆" : final;
    const f = await start([
      () => WORKSPACE_WATCH_SILENT,
      ctx => toolTurn(tool, { action: "watch", ref: shared(ctx).requests.find(r => r.member === "Amia")!.ref }),
      () => WORKSPACE_WATCH_SILENT,
      decide, decide,
    ]);
    const waiting = (n: number) => f.until(async () => (await f.watches()).length === n &&
      !Object.values((await f.state()).workspaceRuns ?? {}).some(r => r.memberId === f.b.id));
    try {
      await waiting(1);
      await f.send(transport, f.b);
      await waiting(2);
    } finally { f.release.resolve(); }
    await f.settled();
    const rows = await f.rows();
    expect(rows.filter(m => m.author?.id === f.b.id).map(m => [m.text, m.workspaceSourceMessageId])).toEqual([
      [final, rows.find(m => m.text === budget)?.id], ["3 辆", rows.find(m => m.text === transport)?.id],
    ]);
  });

  it("informs C once when B cancels its last wait without interfering with A", async () => {
    const question = "@Cora 根据 Neon 的预算决定是否加餐";
    const received = "预算核算已取消，暂不加餐。";
    const answer = (ctx: TranscriptContext) => shared(ctx).change ? received : "好的，不再核算。";
    const f = await start([
      () => partial,
      ctx => {
        const b = shared(ctx).requests.find(r => r.member === "Neon" && r.request === budget);
        return toolTurn(tool, { action: "watch", ref: b?.ref ?? "missing-ref", after: b?.cursor ?? 0 });
      },
      () => WORKSPACE_WATCH_SILENT,
      ctx => toolTurn(tool, { action: "cancel", ref: shared(ctx).watching[0]?.watch_id ?? "missing-watch-id" }),
      answer, answer,
    ], { third: true });
    try {
      await f.answer(partial);
      await f.until(async () => !Object.values((await f.state()).workspaceRuns ?? {}).some(r => r.memberId === f.b.id));
      await f.send(question, f.c!);
      await f.until(async () => (await f.watches()).length === 2
        && Object.values((await f.state()).workspaceRuns ?? {}).every(r => r.memberId === f.a.id));
      const b = shared(f.calls()[3]!).requests.find(r => r.member === "Neon");
      expect(b).toMatchObject({ request: budget, status: "waiting" });
      expect(JSON.stringify(shared(f.calls()[3]!))).not.toContain(note);
      await f.send("@Neon 菜单定好了，不用再等人数算预算了。", f.b);
      const response = await f.answer(received);
      expect(response.author?.name).toBe("Cora");
      expect(response.workspaceSourceMessageId).toBe((await f.rows()).find(r => r.text === question)?.id);
      expect(f.calls().flatMap(c => shared(c).change ?? [])).toMatchObject([{ ref: b!.ref, update: "已取消等待" }]);
      expect(await f.watches()).toEqual([]);
    } finally { f.release.resolve(); }
    await f.answer(result);
    await f.settled();
    expect(f.calls()).toHaveLength(8);
  });

  it("can still cancel B's queued follow-up when A publishes during B's response to changed terms", async () => {
    const cancelNow = createGate();
    const revised = "按新的 40 份处理，费用为 1538 元。";
    const f = await start([() => partial, async ctx => {
      const ref = shared(ctx).watching[0]!.watch_id;
      await cancelNow.promise;
      return toolTurn(tool, { action: "cancel", ref });
    }, () => revised]);
    try {
      await f.answer(partial);
      await f.send("@Neon 改为 40 份，其余条件不变。", f.b);
      await f.until(async () => f.calls().length === 4);
      f.release.resolve();
      await f.until(async () => (await f.state()).workspaceWakes?.some(w => w.memberId === f.b.id));
    } finally { f.release.resolve(); cancelNow.resolve(); }
    await f.answer(revised);
    await f.settled();
    expect(JSON.parse(receipt(f.calls()[4]!))).toMatchObject({ status: "cancelled" });
    expect(f.calls()).toHaveLength(5);
    expect((await f.rows()).filter(row => row.role === "assistant").map(row => row.text)).toEqual([partial, result, revised]);
  });

  it("recovers a committed wake after restart, even when the original sender retries the same message", async () => {
    const f = await start([() => WORKSPACE_WATCH_SILENT]);
    const original = WorkspaceSessions.prototype.submit;
    // Interrupt only the boundary between committing A's update and admitting
    // B's continuation. Both the watch and the queued wake are real Hub writes.
    const stop = vi.spyOn(WorkspaceSessions.prototype, "submit").mockImplementation(async function(this: WorkspaceSessions, ...args) {
      if (!args[5]) return original.apply(this, args);
      await this.close();
      throw new Error("simulated shutdown before continuation admission");
    });
    try {
      await f.until(async () => (await f.watches()).length === 1
        && !Object.values((await f.state()).workspaceRuns ?? {}).some(r => r.memberId === f.b.id));
      f.release.resolve();
      await f.until(async () => stop.mock.calls.some(args => args[5]?.memberId === f.b.id));
      expect((await f.state()).workspaceWakes).toMatchObject([{ memberId: f.b.id, note }]);
      expect((await f.rows()).map(m => m.text)).toEqual([count, budget, result]);
      await f.fx.close();
    } finally { f.release.resolve(); stop.mockRestore(); }
    const { stateDir, identityDir, localEnvRoot } = f.fx;
    const restored = await createHubFixture({ config: { stateDir, identityDir, localEnvRoot }, fallback: final });
    const next = probe(restored, f.topic);
    await expect(next.send(budget, f.b, f.requestId)).resolves.toMatchObject({ deduplicated: true });
    await next.answer(final);
    await next.settled();
    expect(next.calls()).toHaveLength(1);
    expect(shared(next.calls()[0]!).change).toMatchObject({ note, update: result });
    const rows = await next.rows();
    expect(rows.map(m => m.text)).toEqual([count, budget, result, final]);
    expect(rows.at(-1)).toMatchObject({ author: { id: f.b.id }, workspaceSourceMessageId: rows[1]!.id });
  });
});
