import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { expect, it } from "vitest";
import { publishExecutionNotice } from "../packages/hub/src/execution-notice.js";
import { bindDispatchIdentity } from "../packages/hub/src/execution-handoff.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { allToolResults, collectContextTools, createHubFixture, reportTurn, toolResultText, toolTurn } from "./helpers/hub-harness.js";
import { waitFor } from "./helpers/temp-env.js";
import { picked, mainMember } from "./selected-mentions.js";

const acceptance = "我先安排资料整理，之后统一核对。";
const review = "我会核对原始数据，再给你结论。";

it("does not change a dispatch identity or create a second task for revised announcement wording", () => {
  const request = { title: "核对", goal: "复算", scope: "只看原件", implicitCommand: true, commandId: "1", originConversationId: 7 };
  expect(bindDispatchIdentity({ ...request, notice: acceptance }, [], [3])).toBe(bindDispatchIdentity(request, [], [3]));
});

it.each([false, true])("uses existing group calls for one announcement per phase, honoring silence (%s)", async silent => {
  let id = "", member = "", turn = 0;
  const notices: string[] = [];
  const work = (action: string, extra: object = {}) => toolTurn("kulo_work", { action, ...extra });
  const { hub } = await createHubFixture({
    enableLocalEnv: true, config: { roles: {}, externalClients: {}, executor: { maxConcurrentWorkers: 1 } },
    orchestrator: [toolTurn("kulo_dispatch", { notice: acceptance, inline_wait_ms: 0 }), "已安排。", "复核完成。"],
    worker: ctx => {
      if (!collectContextTools(ctx).has("kulo_work")) return reportTurn("内部证据不公开", { public_text: "合计六件。" });
      const last = () => JSON.parse(toolResultText(allToolResults(ctx, "kulo_work").at(-1)));
      switch (turn++) {
        case 0: return work("delegate", { member_id: member, goal: "汇总订单", delivery: "on_ready" });
        case 1: id = last().task_id; return work("wait", { review_ids: [id] });
        case 2: return work("status", { notice: "我会核对。\n内部证据不公开" });
        case 3: notices.push(last().notice); return work("inspect", { task_id: id, notice: review });
        case 4: notices.push(last().notice); return work("status", { task_id: id, notice: "我再检查一遍。" });
        case 5: notices.push(last().notice); return work("accept", { task_id: id, feedback: "已核对" });
        default: return reportTurn("订单复核结束。");
      }
    },
  });
  member = (await hub.collaboration.saveAgent({ name: "Carbon", memory: "", instructions: "" })).id;
  const topic = await hub.collaboration.saveTopic({ title: "订单", members: ["kulo", member] });
  const text = "@Kulo 请让 Carbon 汇总并自己发群里，你再复核。" + (silent ? "不用汇报进度，静默处理。" : "");
  await hub.sendUserMessage(text, { topicId: topic.id, requestId: randomUUID(), ...picked(text, mainMember) }, BG);
  const rows = async () => (await hub.getTopicView(topic.id, BG)).messages;
  await waitFor(async () => (await rows()).some(m => m.text.includes("复核完成")), {
    timeoutMs: 8000, diagnose: async () => ({ turn, notices, jobs: Object.values((await hub.harness.snapshot(KuloStateDoc, BG))!.tickets)
      .map(t => [t.status, t.executionRoute, t.waiting?.reason]), rows: (await rows()).map(m => m.text) }),
  });
  const messages = await rows();
  const progress = messages.filter(m => m.speech?.kind === "progress");
  expect(notices).toEqual(silent ? ["suppressed", "suppressed", "suppressed"] : ["suppressed", "published", "duplicate"]);
  expect(progress.map(m => m.text)).toEqual(silent ? [] : [acceptance, review]);
  if (!silent) {
    const duplicate = await hub.harness.commit(async tx => {
      const st = await tx.doc(KuloStateDoc);
      const original = Object.values(st.tickets).find(c => c.executionRoute?.kind === "own")!;
      if (original.executionRoute?.kind !== "own") throw new Error("missing owner");
      return publishExecutionNotice(tx, { ...original, id: "different-owner-task", workerConversationId: 0,
        status: "queued", executionRoute: { ...original.executionRoute, notices: undefined } },
        "dispatch", "我会换一个说法。", s => s);
    }, BG);
    expect(duplicate).toBe("duplicate");
    const post = messages.findIndex(m => m.author?.id === member);
    expect(post).toBeGreaterThan(messages.indexOf(progress[0]!));
    expect(post).toBeLessThan(messages.indexOf(progress[1]!));
    for (const note of progress) expect(note).toMatchObject({ author: { id: "kulo" }, workspaceSourceMessageId: messages[0]!.id });
  }
  expect(JSON.stringify(messages)).not.toContain("内部证据");
});
