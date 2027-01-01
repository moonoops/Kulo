import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { WorkspaceReceived } from "../packages/hub/src/chat-submissions.js";
import { executionDeliveryHeld } from "../packages/hub/src/execution-hold.js";
import { publishAssignment } from "../packages/hub/src/assignment-publication.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { workspaceReplyAuthor } from "../packages/hub/src/workspace-context.js";
import { workspacePublicScope } from "../packages/hub/src/workspace-public-scope.js";
import { publicWorkspaceMessages } from "../packages/hub/src/workspace-publication.js";
import { allToolResults, allToolResultsText, allUserText, collectContextTools, createHubFixture, reportTurn, toolResultText, toolTurn, waitForTopicSettled } from "./helpers/hub-harness.js";
import { createGate, waitFor } from "./helpers/temp-env.js";
import { mainMember, picked } from "./selected-mentions.js";

const config = { roles: {}, externalClients: {}, executor: { maxConcurrentWorkers: 2 } };
const privateNote = "仅供内部复核的账本";
const body = "本期合计 6 件。";
const csv = "item,count\nA,4\nB,2\n";

it.each([
  ["on_ready", false, false], ["on_ready", true, false], ["on_accept", false, false], ["on_accept", true, false], ["on_ready", true, true],
] as const)(
  "posts a verified member selection once in its actual group (%s, transient failure %s, hold %s)", async (delivery, failOnce, hold) => {
  const review = createGate(), resultFile = hold ? "items.dat" : "items.csv";
  let restore: (() => void) | undefined;
  let member = "", task = "", step = 0, inspect = "", done = "", returned = "", retry = "", countAtRetry = 0;
  const { hub, scripted, api } = await createHubFixture({
    enableLocalEnv: true, http: true, config, orchestrator: [
      toolTurn("kulo_dispatch", { inline_wait_ms: 0 }), "已安排。", ctx => {
        returned = JSON.stringify(ctx.messages);
        return "我核对了原件，本次共六件。";
      },
    ],
    worker: async ctx => {
      if (!collectContextTools(ctx).has("kulo_work")) {
        const count = allToolResults(ctx, "write").length;
        if (!count) return toolTurn("write", { path: resultFile, content: csv });
        if (count === 1) return toolTurn("write", { path: "notes.txt", content: privateNote });
        if (failOnce && delivery === "on_ready") {
          const read = hub.uploads.readUploadBytes.bind(hub.uploads);
          const spy = vi.spyOn(hub.uploads, "readUploadBytes").mockImplementation(file => {
            if (file.record.name === resultFile) throw Object.assign(new Error("Unavailable"), { code: "ENOENT" });
            return read(file);
          });
          restore = () => spy.mockRestore();
        }
        return reportTurn(privateNote, { public_text: body, files: [
          { path: resultFile, public: true, caption: "分类清单" }, { path: "notes.txt" },
        ] });
      }
      const last = toolResultText(allToolResults(ctx, "kulo_work").at(-1));
      const work = (action: string, params: Record<string, unknown> = {}) => toolTurn("kulo_work", { action, task_id: task, ...params });
      switch (step++) {
        case 0: return toolTurn("kulo_work", { action: "delegate", member_id: member, goal: "汇总分类清单", delivery });
        case 1: task = JSON.parse(last).task_id; return toolTurn("kulo_work", { action: "wait" });
        case 2: await review.promise; return work("inspect");
        case 3: inspect = last; return work("inspect", { asset_id: JSON.parse(last).report.publicSubmission.files[0].id });
        case 4:
          if (JSON.parse(last).text !== csv) return reportTurn("结果不符", { state: "failed" });
          if (failOnce && delivery === "on_accept") vi.spyOn(hub.uploads, "readUploadBytes").mockImplementationOnce(() => {
            throw Object.assign(new Error("Unavailable"), { code: "ENOENT" });
          });
          return work("accept", { feedback: "复核原件总计为六件" });
        case 5:
          done = last;
          countAtRetry = (await rows()).filter(m => m.author?.id === member).length;
          return work("deliver");
        case 6: retry = last; return work("deliver");
        default: return reportTurn("已逐项核对，共六件。");
      }
    },
  });
  const c = await hub.collaboration.saveAgent({ name: "Carbon", memory: "", instructions: "" });
  member = c.id;
  const group = await hub.collaboration.saveTopic({ title: "汇总", members: ["kulo", c.id] });
  const text = "@Kulo 请让 Carbon 汇总后自己把清单和附件发到这里，你再核对。";
  const rows = async () => (await hub.getTopicView(group.id, BG)).messages;
  const state = async () => (await hub.harness.snapshot(KuloStateDoc, BG))!;
  const diagnose = async () => ({ step, task, done, rows: (await rows()).map(x => [x.author?.name, x.text]),
    tools: scripted!.calls.slice(-4).map(c => allToolResultsText(c.ctx).slice(-340)),
    jobs: Object.values((await state()).tickets).map(t => [t.id, t.status, t.executionRoute, t.verification?.verdict, t.latestReport?.publicSubmission]),
  });
  try {
    await hub.sendUserMessage(text, { topicId: group.id, requestId: randomUUID(), ...picked(text, mainMember) }, BG);
    await waitFor(() => step >= 3, { timeoutMs: 5000, diagnose });
    if (delivery === "on_ready" && failOnce) {
      restore?.();
      expect((await rows()).some(m => m.author?.id === member)).toBe(false);
      if (hold) {
        // A user can halt publication before the group router has issued a steer.
        const cid = group.conversationId as ConversationId;
        await hub.harness.commit(async tx => {
          const st = await tx.doc(KuloStateDoc), child = st.tickets[task]!, r = child.executionRoute;
          if (r?.kind !== "assignment") throw new Error("Missing assignment");
          const file = child.latestReport!.attachments!.find(a => a.name === resultFile)!;
          expect(file.mimeType).not.toMatch(/^text\//);
          expect(await publishAssignment(tx, st, st.tickets[r.parentId]!, child, hub.uploads, Date.now(), undefined, ["item,count"])).toContain("敏感");
          expect(r.publication).toBeUndefined();
        }, BG);
        const held = (purpose: "delivery" | "notice") => hub.harness.commit(async tx => {
          const st = await tx.doc(KuloStateDoc), child = st.tickets[task]!, r = child.executionRoute;
          if (r?.kind !== "assignment" || !r.destination) throw new Error("Missing destination");
          return executionDeliveryHeld(tx, st, st.tickets[r.parentId]!, cid, r.destination.sourceEntryId, purpose, child);
        }, BG);
        await hub.harness.commit(async tx => {
          const other = await tx.appendEntry(WorkspaceReceived, cid, {
            data: { kuloContentVersion: 1, text: "“先别发”用英语怎么说", attachments: [] },
          });
          await tx.appendEntry(WorkspaceReceived, cid, {
            data: { kuloContentVersion: 1, text: "先别发", attachments: [], replyTo: { role: "user", messageId: +other.id, text: "译一下" } },
          });
          await tx.appendEntry(WorkspaceReceived, cid, {
            data: { kuloContentVersion: 1, text: "@Other 先别发", attachments: [], workspaceGroup: true,
              workspaceAssignment: { mentions: [{ id: "other", name: "Other", start: 0, end: 6 }] } },
          });
        }, BG);
        expect(await held("delivery")).toBe(false);
        const receive = (text: string) => hub.harness.commit(tx => tx.appendEntry(WorkspaceReceived, cid, {
          data: { kuloContentVersion: 1, text, attachments: [] },
        }), BG);
        await receive("不要再发进度");
        expect(await held("notice")).toBe(true);
        expect(await held("delivery")).toBe(false);
        await receive("先别发");
        await hub.harness.commit(async tx => {
          const st = await tx.doc(KuloStateDoc), child = st.tickets[task]!, r = child.executionRoute;
          if (r?.kind !== "assignment") throw new Error("Missing assignment");
          expect(await publishAssignment(tx, st, st.tickets[r.parentId]!, child, hub.uploads, Date.now())).toContain("权限");
          expect(r.publication).toBeUndefined();
        }, BG);
        expect((await rows()).some(m => m.author?.id === member)).toBe(false);
        return;
      }
      // Another receipt may have requeued the owner before a member posts.
      // A changed audience still blocks delivery, even while queued.
      await hub.harness.commit(async tx => {
        const st = await tx.doc(KuloStateDoc), child = st.tickets[task]!, r = child.executionRoute;
        if (r?.kind !== "assignment") throw new Error("Missing assignment");
        const owner = st.tickets[r.parentId]!, before = owner.status;
        const members = st.topics[group.id]!.collaboration!.members;
        owner.status = "queued";
        members.push("new-audience");
        expect(await publishAssignment(tx, st, owner, child, hub.uploads, Date.now())).toContain("权限");
        expect(r.publication).toBeUndefined();
        members.pop();
        expect(await publishAssignment(tx, st, owner, child, hub.uploads, Date.now())).toBeUndefined();
        owner.status = before;
      }, BG);
    }
    expect((await rows()).filter(row => row.author?.id === member), JSON.stringify(await diagnose())).toHaveLength(delivery === "on_ready" ? 1 : 0);
    const report = (await state()).tickets[task]!.latestReport!;
    const asset = report.attachments!.find(a => a.name === "items.csv")!;
    const notes = report.attachments!.find(a => a.name === "notes.txt")!;
    const res = await api!.get(asset.url);
    if (delivery === "on_ready") expect(res.text).toBe(csv);
    else expect(res.status).not.toBe(200);
    expect((await api!.get(notes.url)).status).not.toBe(200);
    review.resolve();
    await waitFor(async () => (await rows()).some(row => row.text.includes("本次共六件")), { timeoutMs: 5500, diagnose });
    const messages = await rows(), posts = messages.filter(m => m.author?.id === member);
    expect(posts).toHaveLength(1);
    const post = posts[0]!;
    expect(post.workspaceSourceMessageId).toBe(messages.find(m => m.role === "user")!.id);
    expect(post.parts).toMatchObject([{ type: "markdown", text: body }, { type: "file", asset: { name: "items.csv" }, caption: "分类清单" }]);
    expect(JSON.parse(inspect)).toMatchObject({ report: { summary: privateNote } });
    const pending = failOnce && delivery === "on_accept";
    expect(countAtRetry).toBe(pending ? 0 : 1);
    expect(JSON.parse(done)).toMatchObject(pending
      ? { accepted: true, delivery_error: expect.stringContaining("公开文件不可用") }
      : { accepted: true, published_at: expect.any(Number) });
    expect(JSON.parse(retry)).toMatchObject({ accepted: true, published_at: expect.any(Number) });
    expect(JSON.parse(retry)).not.toHaveProperty("delivery_error");
    expect(JSON.stringify([messages, returned])).not.toMatch(/仅供内部复核|notes\.txt/);
    expect(returned).toContain("Member delivery in the original group");
    expect((await api!.get(asset.url)).text).toBe(csv);
    expect((await api!.get(notes.url)).status).not.toBe(200);
    const check = await hub.harness.commit(async tx => {
      const scope = await workspacePublicScope(tx, await tx.doc(KuloStateDoc), group.conversationId, "kulo");
      return {
        author: await workspaceReplyAuthor(tx, group.conversationId as ConversationId,
          { role: "assistant", messageId: post.id, text: "edited quote" }),
        messages: scope && await publicWorkspaceMessages(scope),
      };
    }, BG);
    expect(check.author?.id).toBe(member);
    expect(check.messages?.find(m => m.id === post.id)).toMatchObject({ authorId: member, text: expect.stringContaining(body) });
  } finally { restore?.(); review.resolve(); }
});

it("lets a verified distribution-only task finish without a second speaker or a leaked silent marker", async () => {
  let member = "", task = "", step = 0, relay = "";
  const work = (action: string, args = {}) => toolTurn("kulo_work", { action, ...args });
  const { hub } = await createHubFixture({
    enableLocalEnv: true, config, orchestrator: [
      toolTurn("kulo_dispatch", { inline_wait_ms: 0 }), "已安排。", ctx => {
        relay = allUserText(ctx);
        return "[COORDINATOR_OK]";
      },
    ],
    worker: ctx => {
      if (!collectContextTools(ctx).has("kulo_work")) return reportTurn(privateNote, { public_text: body });
      switch (step++) {
        case 0: return work("delegate", { member_id: member, goal: "公布清单合计", delivery: "on_ready" });
        case 1:
          task = JSON.parse(toolResultText(allToolResults(ctx, "kulo_work").at(-1))).task_id;
          return work("wait");
        case 2: return work("inspect", { task_id: task });
        case 3: return work("accept", { task_id: task, feedback: "合计无误" });
        default: return reportTurn("成员已按要求公布合计。");
      }
    },
  });
  member = (await hub.collaboration.saveAgent({ name: "Carbon", memory: "", instructions: "" })).id;
  const group = await hub.collaboration.saveTopic({ title: "分发", members: ["kulo", member] });
  const text = "@Kulo 只需 Carbon 把清单的合计发到群里，无需总结。";
  await hub.sendUserMessage(text, { topicId: group.id, requestId: randomUUID(), ...picked(text, mainMember) }, BG);
  const view = await waitForTopicSettled(hub, group.id, () => !!relay, 8000);
  expect(relay).toContain("only these independent submissions");
  expect(view.live.runFailure).toBeFalsy();
  expect(view.messages.filter(m => m.author?.id === member).map(m => m.text)).toEqual([body]);
  expect(view.messages.filter(m => m.role === "assistant" && m.author?.id !== member).map(m => m.text)).toEqual(["已安排。"]);
  const jobs = Object.values((await hub.harness.snapshot(KuloStateDoc, BG))!.tickets);
  expect(jobs.find(t => t.executionRoute?.kind === "own")).toMatchObject({ status: "ready", verification: { verdict: "accepted" } });
});

it("shows the first member while another is still running, replaces a rejected draft and keeps the internal file private", async () => {
  const gate = createGate(), members: string[] = [];
  const goals = ["提交原始清单", "说明计算口径", "内部测试数据"];
  const modes = ["on_ready", "on_accept", "internal"];
  const work = (action: string, args = {}) => toolTurn("kulo_work", { action, ...args });
  let submitted = 0, round = 0, returned = "", waiting = false;
  let next: "wait" | "status" | "select" | "inspect" = "wait";
  const { hub, scripted } = await createHubFixture({
    enableLocalEnv: true, config, orchestrator: [
      toolTurn("kulo_dispatch", { inline_wait_ms: 0 }), "已安排。", ctx => {
        returned = JSON.stringify(ctx.messages);
        return "复核完毕。";
      },
    ],
    worker: async ctx => {
      if (!collectContextTools(ctx).has("kulo_work")) {
        const text = allUserText(ctx), i = goals.findIndex(goal => text.includes(goal));
        if (i === 0) {
          if (!allToolResults(ctx, "write").length) return toolTurn("write", { path: "data.csv", content: csv });
          return reportTurn(privateNote, { files: [{ path: "data.csv", public: true }] });
        }
        if (i === 1) return reportTurn(privateNote, { public_text: ++round === 1 ? "初稿少算了一项" : "已计入两类" });
        waiting = true;
        await gate.promise;
        if (!allToolResults(ctx, "write").length) return toolTurn("write", { path: "evidence.csv", content: csv });
        return reportTurn(privateNote, { files: [{ path: "evidence.csv" }] });
      }
      if (submitted < goals.length) {
        const i = submitted++;
        return work("delegate", { member_id: members[i], goal: goals[i], delivery: modes[i] });
      }
      const result = () => JSON.parse(toolResultText(allToolResults(ctx, "kulo_work").at(-1)));
      if (next === "inspect") {
        const receipt = result();
        const revise = receipt.report.publicSubmission?.text === "初稿少算了一项";
        next = revise ? "wait" : "status";
        return work(revise ? "revise" : "accept", { task_id: receipt.task_id, feedback: revise ? "请把第二种也计入" : "复核通过" });
      }
      if (next === "select") {
        const pending = result().tasks.find((t: { accepted: boolean }) => !t.accepted);
        if (!pending) return reportTurn("已复核所有分类");
        if (pending.received) {
          next = "inspect";
          return work("inspect", { task_id: pending.task_id });
        }
      }
      if (next === "status") { next = "select"; return work("status"); }
      next = "status";
      return work("wait");
    },
  });
  for (const name of ["Carbon", "Helium", "Astra"]) {
    members.push((await hub.collaboration.saveAgent({ name, memory: "", instructions: "" })).id);
  }
  const group = await hub.collaboration.saveTopic({ title: "汇总", members: ["kulo", ...members] });
  const text = "@Kulo 请安排三位成员分别负责清单、口径和校验。第一位先发分类原件，第二位核对后发口径，第三位只做内部校验。最后给我汇总。";
  const rows = async () => (await hub.getTopicView(group.id, BG)).messages;
  const diagnose = async () => ({ round, waiting, submitted, next, rows: (await rows()).map(m => [m.author?.name, m.text]),
    tools: scripted!.calls.slice(-5).map(c => allToolResultsText(c.ctx).slice(-310)) });
  try {
    await hub.sendUserMessage(text, { topicId: group.id, requestId: randomUUID(), ...picked(text, mainMember) }, BG);
    await waitFor(async () => waiting && (await rows()).some(m => m.author?.id === members[0]), { timeoutMs: 5500, diagnose });
    const posts = (await rows()).filter(m => m.author && members.includes(m.author.id));
    expect(posts).toHaveLength(1);
    expect(posts[0]?.parts).toMatchObject([{ type: "file", asset: { name: "data.csv" } }]);
    gate.resolve();
    await waitFor(async () => (await rows()).some(m => m.text === "复核完毕。"), { timeoutMs: 8000, diagnose });
    const finished = await rows();
    expect(finished.filter(m => m.author?.id === members[1])).toMatchObject([{ text: "已计入两类" }]);
    expect(finished.filter(m => m.author?.id === members[2])).toHaveLength(0);
    expect(JSON.stringify([finished, returned])).not.toMatch(/初稿少算|仅供内部复核|evidence\.csv/);
    expect(round).toBe(2);
  } finally { gate.resolve(); }
}, 16_000);
