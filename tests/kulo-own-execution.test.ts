import { describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { allToolResults, toolResultText, allUserText, createHubFixture, reportTurn, sendAndWait, toolTurn, collectContextTools } from "./helpers/hub-harness.js";
import { waitFor } from "./helpers/temp-env.js";

const launch = (notice?: string) => toolTurn("kulo_dispatch", { ...(notice && { notice }), command_id: "self", title: "动画", goal: "偏好绿色", scope: "只写成品", inline_wait_ms: 0 });
const task = "来！画一个鹈鹕骑自行车的html动画";

describe("a user's own execution", () => {
  it("preserves user words verbatim and only gives the Kulo execution its coordination tool", async () => {
    let seen = "", names: string[] = [];
    const { hub } = await createHubFixture({ enableLocalEnv: true, config: { roles: {}, externalClients: {} },
      orchestrator: [launch(), "开始制作", "刚才的动画做好了"],
      worker: [ctx => { seen = allUserText(ctx); names = [...collectContextTools(ctx)]; return reportTurn("已验证"); }, "已完成"],
    });
    await sendAndWait(hub, task);
    await waitFor(() => seen);
    expect(seen).toContain(task);
    expect(seen).toContain("偏好绿色");
    expect(names).toContain("kulo_work");
    const t = Object.values((await hub.harness.snapshot(KuloStateDoc, BG))!.tickets)[0]!;
    expect(t.executionRoute).toMatchObject({ kind: "own", version: 1 });
    expect(t.memberExecution?.mode).toBe("self");
  });
  it("runs one private round trip through the original Kulo execution and accepts a child's work", async () => {
    let parentSteps = 0, childSteps = 0, target = "", taskId = "";
    const observations: string[] = [];
    const { hub, scripted } = await createHubFixture({ enableLocalEnv: true,
      config: { roles: {}, externalClients: {}, executor: { maxConcurrentWorkers: 1 } },
      orchestrator: [launch("我先安排分工，稍后核对结果。"), "正在做", "刚才的动画做好了"],
      worker: ctx => {
        const names = collectContextTools(ctx);
        if (!names.has("kulo_work")) {
          childSteps++;
          return reportTurn("子任务私有检查，画面和交互均符合约定，已完成。");
        }
        observations.push(toolResultText(allToolResults(ctx, "kulo_work").at(-1)));
        switch (parentSteps++) {
          case 0: return toolTurn("kulo_work", { action: "delegate", member_id: target, goal: "画动画" });
          case 1:
            taskId = JSON.parse(observations.at(-1) || "{}").task_id;
            return toolTurn("kulo_work", { action: "delegate", goal: " 画动画 ", member_id: target });
          case 2: return toolTurn("kulo_work", { action: "wait", review_ids: [taskId] });
          case 3: return toolTurn("kulo_work", { action: "accept", task_id: taskId, feedback: "未查验" });
          case 4: return toolTurn("kulo_work", { action: "inspect", task_id: taskId, notice: "我会核对交互细节，再整理结果。" });
          case 5: return toolTurn("kulo_work", { action: "accept", task_id: taskId, feedback: "已核对交互结果" });
          default: return reportTurn("动画完成，已核对画面和交互");
        }
      },
    });
    target = (await hub.collaboration.saveAgent({ name: "Neon", memory: "", instructions: "制作动画",
      assistant: { defaultModel: "test-model", defaultProvider: "openai", thinkingLevel: "off" } })).id;
    const jobs = async () => Object.values((await hub.harness.snapshot(KuloStateDoc, BG))!.tickets);
    await sendAndWait(hub, "请交给 Neon 制作一份 HTML 动画。");
    await waitFor(async () => (await jobs()).some(t => t.finalRelay?.state === "submitted"), {
      timeoutMs: 6500, label: "one private round trip", diagnose: async () => ({ results: scripted!.calls.flatMap(c => allToolResults(c.ctx, "kulo_dispatch").map(toolResultText)), parentSteps, childSteps, observations,
        tickets: (await jobs()).map(t => [t.status,t.executionRoute,t.latestReport?.summary,t.waiting]) }),
    });
    const [root,child] = await jobs();
    expect(parentSteps, JSON.stringify(observations)).toBe(7);
    expect(JSON.parse(observations[2]!).task_id).toBe(taskId);
    expect(await jobs()).toHaveLength(2);
    expect(observations[4]).toContain("请先检查");
    expect(observations[5]).toContain("子任务私有检查");
    expect(childSteps).toBe(1);
    expect(JSON.parse(observations[5]!)).toMatchObject({ notice: "published", created_at: expect.any(Number),
      submitted_at: expect.any(Number), received_at: expect.any(Number), verified_at: expect.any(Number) });
    expect(root?.executionRoute).toMatchObject({ notices: { dispatch: { revision: 1 }, review: { revision: 1 } } });
    const progress = (await hub.getTopicView("root", BG)).messages.filter(m => m.speech?.kind === "progress");
    expect(progress.map(m => m.text)).toEqual(["我先安排分工，稍后核对结果。", "我会核对交互细节，再整理结果。"]);
    expect(child?.executionRoute).toMatchObject({ kind: "assignment", parentId: root!.id, accepted: { runEpoch: 1 } });
    expect(child?.finalRelay).toBeUndefined();
    expect(root?.latestReport?.state).toBe("ready");
    expect(JSON.stringify(scripted!.calls.filter(c=>c.role==="orchestrator"))).not.toContain("子任务私有检查");
  });
  it("does not turn a member request in the Kulo chat into direct dispatch", async () => {
    const { hub } = await createHubFixture({ enableLocalEnv: true, config: { roles: {}, externalClients: {} },
      orchestrator: [launch(), "开始", "收到"], worker: ["完成"] });
    const neon = await hub.collaboration.saveAgent({ name: "Neon", memory: "", instructions: "制作动画",
      assistant: { defaultModel: "test-model", defaultProvider: "openai", thinkingLevel: "off" } });
    await sendAndWait(hub, "请交给 Neon 制作一份 HTML 动画。");
    const t = Object.values((await hub.harness.snapshot(KuloStateDoc, BG))!.tickets)[0]!;
    expect(t?.memberExecution?.memberId).toBe("kulo");
    expect(t.executionRoute).toMatchObject({ kind: "own", requiredMemberIds: [neon.id] });
  });
});
