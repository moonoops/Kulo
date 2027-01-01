import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { expect, it } from "vitest";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { allToolResults, allUserText, contentText, createHubFixture, reportTurn, sendAndWait, toolResultText, toolTurn, collectContextTools } from "./helpers/hub-harness.js";
import { createGate, waitFor } from "./helpers/temp-env.js";

const config = { roles: {}, externalClients: {}, executor: { maxConcurrentWorkers: 2 } };
it("keeps conversation and in-place tools free of work tickets and anchors reverse deliveries to the actual requests", async () => {
  const first = createGate(), returns: string[] = [];
  const launch = (id: string) => toolTurn("kulo_dispatch", { command_id: id, title: "导出文件", inline_wait_ms: 0 });
  const { hub } = await createHubFixture({ enableLocalEnv: true, config,
    orchestrator: ["你好", toolTurn("tool_search", {query: "kulo_history_search"}),
      toolTurn("kulo_history_search", {query: "果园"}), "找过了", launch("export1"), "第一份开始",
      launch("export2"), "第二份开始",
      ctx => { returns.push(contentText(ctx.messages.filter(m => m.role === "user").at(-1)?.content)); return "第二份好了"; },
      "聊点别的",
      ctx => { returns.push(contentText(ctx.messages.filter(m => m.role === "user").at(-1)?.content)); return "第一份好了"; }],
    worker: async ctx => {
      if (allUserText(ctx).includes("红色果园")) await first.promise;
      return reportTurn("文件内容已整理，已检查摘要。");
    },
  });
  const jobs = async () => Object.values((await hub.harness.snapshot(KuloStateDoc, BG))!.tickets);
  try {
    await sendAndWait(hub, "你好");
    await sendAndWait(hub, "找一下上回谈的果园");
    expect(await jobs()).toHaveLength(0);
    await sendAndWait(hub, "导出红色果园清单");
    await sendAndWait(hub, "另外导出蓝色海湾清单");
    await waitFor(() => returns.length === 1, { timeoutMs: 4500 });
    await sendAndWait(hub, "我们换个话题吧");
    first.resolve();
    await waitFor(() => returns.length === 2, { timeoutMs: 4500 });
    expect(returns[0]).toContain("蓝色海湾");
    expect(returns[0]).not.toContain("红色果园");
    expect(returns[1]).toContain("红色果园");
    expect(returns[1]).not.toContain("蓝色海湾");
    expect((await jobs()).map(t => t.executionRoute?.kind)).toEqual(["own", "own"]);
  } finally { first.resolve(); }
});

it("reuses an implicit handoff when the same user turn repeats it with a fresh tool id", async () => {
  const gate = createGate();
  const { hub, scripted } = await createHubFixture({ enableLocalEnv: true, config,
    orchestrator: [toolTurn("kulo_dispatch", {}, "first"), toolTurn("kulo_dispatch", { inline_wait_ms: 0 }, "second"), "已受理", "完成"],
    worker: async () => { await gate.promise; return reportTurn("已整理完整的表格。"); },
  });
  try {
    await sendAndWait(hub, "帮我生成一份表格");
    const tickets = Object.values((await hub.harness.snapshot(KuloStateDoc, BG))!.tickets);
    expect(tickets.map(t => t.id)).toHaveLength(1);
    const results = allToolResults(scripted!.calls.filter(c => c.role === "orchestrator").at(-1)!.ctx, "kulo_dispatch");
    expect(results.map(r => JSON.parse(toolResultText(r)).ticket_id)).toEqual([tickets[0]!.id, tickets[0]!.id]);
  } finally { gate.resolve(); }
});

it("gives the coordinator actionable evidence gaps on inspection without publishing them", async () => {
  let target = "", step = 0, id = "", details = "";
  const { hub, scripted } = await createHubFixture({ enableLocalEnv: true, config,
    orchestrator: [toolTurn("kulo_dispatch", {}), "开始", "还需要补充验证"],
    worker: ctx => {
      if (!collectContextTools(ctx).has("kulo_work")) return reportTurn("已完成 SVG 画面和动画，逐帧检查位移。");
      const last = toolResultText(allToolResults(ctx, "kulo_work").at(-1));
      switch (step++) {
        case 0: return toolTurn("kulo_work", {action:"delegate",member_id:target,goal:"完成动画",acceptance:"完成代码检查及关键帧校验后提交。"});
        case 1: id = JSON.parse(last).task_id; return toolTurn("kulo_work", {action:"wait"});
        case 2: return toolTurn("kulo_work", {action:"inspect",task_id:id});
        default: details = last; return toolTurn("kulo_task_report", {state:"blocked",summary:"还需要补充验证",question:"是否继续核实？"});
      }
    },
  });
  target = (await hub.collaboration.saveAgent({name:"Neon",memory:"",instructions:"制作动画",
    assistant:{defaultModel:"test-model", defaultProvider:"openai", thinkingLevel:"off"}})).id;
  await sendAndWait(hub, "请让 Neon 做个动画");
  await waitFor(() => details, {timeoutMs: 6000});
  expect(JSON.parse(details)).toMatchObject({verification: "unverifiable", verification_gaps: [
    {id:"acceptance:test_evidence", gap: expect.stringContaining("代码检查")},
  ]});
  expect(JSON.stringify(scripted!.calls.filter(c=>c.role==="orchestrator"))).not.toContain("acceptance:test_evidence");
});
