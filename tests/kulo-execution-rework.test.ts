import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { expect, it } from "vitest";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { assignmentWorker } from "./helpers/assignment-worker.js";
import {
  allToolResults, allUserText, collectContextTools, createHubFixture, reportTurn, sendAndWait,
  toolResultText, toolTurn, type ScriptedFn,
} from "./helpers/hub-harness.js";
import { waitFor } from "./helpers/temp-env.js";

const config = { roles: {}, externalClients: {}, executor: { maxConcurrentWorkers: 1 } };
const assistant = { defaultModel: "test-model", defaultProvider: "openai", thinkingLevel: "off" as const };
const final = "检查完毕。";
const foreground = () => [toolTurn("kulo_dispatch", {}), "我来核对。", final];

async function exercise(names: string[], worker: (ids: string[]) => ScriptedFn, request: string) {
  const ids: string[] = [];
  const { hub, scripted } = await createHubFixture({
    enableLocalEnv: true, config, orchestrator: foreground(), worker: worker(ids),
  });
  for (const name of names) {
    ids.push((await hub.collaboration.saveAgent({ name, assistant, instructions: "", memory: "" })).id);
  }
  const jobs = async () => Object.values((await hub.harness.snapshot(KuloStateDoc, BG))!.tickets);
  await sendAndWait(hub, request);
  await waitFor(async () => {
    const view = await hub.getTopicView("root", BG);
    return !view.live.busy && view.messages.some(m => m.role === "assistant" && m.text === final);
  }, { timeoutMs: 12000, diagnose: async () => (await jobs()).map(t => [t.role, t.status, t.runEpoch, t.latestReport?.summary]) });
  const tickets = await jobs();
  const parent = tickets.find(t => t.executionRoute?.kind === "own");
  expect(parent).toMatchObject({ status: "ready", finalRelay: { state: "submitted" } });
  expect(tickets).toHaveLength(ids.length + 1);
  const children = ids.map(id => tickets.find(t => t.role === id)!);
  for (const child of children) {
    expect(child.executionRoute).toMatchObject({ kind: "assignment", parentId: parent!.id, accepted: { runEpoch: child.runEpoch } });
    expect(child.finalRelay).toBeUndefined();
  }
  const inputs = scripted!.calls.filter(c => c.role === "orchestrator").map(c => JSON.stringify(c.ctx));
  return { children, inputs };
}

it("keeps two corrections for one assignment independent of a second member's own revision", async () => {
  const fixes = [["内部复验：修复键盘焦点", "内部复验：窄屏换行"], ["内部复验：增强暗色对比度"]];
  const goals = ["核对菜单导航", "核对主题色"];
  const attempts: string[][] = [[], []];
  const { children, inputs } = await exercise(["Neon", "Astra"], ids => {
    let sent = 0;
    let next: "wait" | "status" | "select" | "inspect" = "wait";
    const work = (action: string, params = {}) => toolTurn("kulo_work", { action, ...params });
    return ctx => {
      if (!collectContextTools(ctx).has("kulo_work")) {
        const text = allUserText(ctx);
        const i = goals.findIndex(goal => text.includes(goal));
        const n = attempts[i]!.push(text);
        return reportTurn(`成员内部记录：${goals[i]} 第${n}版`);
      }
      const result = () => JSON.parse(toolResultText(allToolResults(ctx, "kulo_work").at(-1)));
      if (sent < ids.length) {
        const i = sent++;
        return work("delegate", { member_id: ids[i], goal: goals[i] });
      }
      if (next === "inspect") {
        const report = result(), i = ids.indexOf(report.member_id);
        const feedback = fixes[i]![report.run_epoch - 1];
        next = feedback ? "wait" : "status";
        return work(feedback ? "revise" : "accept", { task_id: report.task_id, feedback: feedback ?? "检查通过" });
      }
      if (next === "select") {
        const tasks = result().tasks as Array<{ task_id: string; received: boolean; accepted: boolean }>;
        const pending = tasks.find(t => !t.accepted);
        if (!pending) return reportTurn("导航和主题色已核对。");
        if (pending.received) {
          next = "inspect";
          return work("inspect", { task_id: pending.task_id });
        }
      }
      if (next === "status") {
        next = "select";
        return work("status");
      }
      next = "status";
      return work("wait");
    };
  }, "请安排两位成员分别核对导航和主题色，最后汇总。");
  expect(children.map(c => c.runEpoch)).toEqual([3, 2]);
  for (const [i, child] of children.entries()) {
    const route = child.executionRoute!;
    if (route.kind !== "assignment") throw new Error("expected assignment");
    const changes = route.history!.filter(h => h.outcome === "revise");
    expect(changes.map(h => h.feedback)).toEqual(fixes[i]);
    expect(new Set(changes.map(h => h.evidence)).size).toBe(fixes[i]!.length);
    expect(attempts[i]).toHaveLength(fixes[i]!.length + 1);
    fixes[i]!.forEach((feedback, index) => expect(attempts[i]![index + 1]).toContain(feedback));
    for (const other of fixes[1 - i]!) expect(attempts[i]!.join("")).not.toContain(other);
  }
  expect(inputs.join("")).not.toMatch(/成员内部记录|内部复验/);
});

it("keeps foreground model calls and their actual input bounded across a long review history", async () => {
  const measure = async (rounds: number) => {
    const revisions = Array.from({ length: rounds }, (_, i) => `内部复验第${i + 1}处：${"请验证控件边界。".repeat(100)}`);
    if (rounds) expect(Buffer.byteLength(revisions[0]!)).toBeGreaterThan(2048);
    let version = 0;
    const { children: [child], inputs } = await exercise(["Neon"], ids => {
      const coordinate = assignmentWorker(() => ids[0]!, "检查控件", "", revisions);
      return (ctx, call) => collectContextTools(ctx).has("kulo_work")
        ? coordinate(ctx, call) : reportTurn(`成员内部记录：已核对第${++version}处控件`);
    }, "让 Neon 检查控件。");
    const route = child!.executionRoute!;
    if (route.kind !== "assignment") throw new Error("expected assignment");
    expect(route.history!.filter(h => h.outcome === "revise").map(h => h.feedback)).toEqual(revisions);
    expect(version).toBe(rounds + 1);
    expect(inputs.join("")).not.toMatch(/成员内部记录|内部复验/);
    return inputs.map(text => Buffer.byteLength(text));
  };
  const short = await measure(0);
  const long = await measure(10);
  expect(short.length).toBeGreaterThanOrEqual(3);
  expect(long).toHaveLength(short.length);
  // Allow timestamps and varying IDs. One added review alone is over 2 KiB.
  long.forEach((bytes, i) => expect(bytes).toBeLessThanOrEqual(short[i]! + 256));
});

it("answers a plain blocker from known context and resumes the original assignment", async () => {
  const clarification = "按原要求使用昨天的公开数据。";
  const attempts: string[] = [];
  const { children } = await exercise(["Neon"], ids => {
    const coordinate = assignmentWorker(() => ids[0]!, "核对订单", "", [clarification]);
    return (ctx, call) => {
      if (collectContextTools(ctx).has("kulo_work")) return coordinate(ctx, call);
      attempts.push(allUserText(ctx));
      return attempts.length === 1
        ? reportTurn("缺少日期", { state: "blocked", question: "使用哪一天的数据？" })
        : reportTurn("已核对昨天的公开数据。");
    };
  }, "请让 Neon 根据昨天的公开数据核对订单。");
  expect(attempts).toHaveLength(2);
  expect(attempts[1]).toContain(clarification);
  expect(children[0]?.runEpoch).toBe(2);
});
