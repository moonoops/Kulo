import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { ConversationId, SubmissionId } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { workerRelayGroup } from "../packages/hub/src/scheduler-relay.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { canAccessTicketInScope, resolveBoardCallerScope } from "../packages/hub/src/task-boards.js";
import { memberInScope, memberTicketInScope } from "../packages/hub/src/workspace-binding.js";
import { workspaceActor } from "../packages/hub/src/workspace-executor.js";
import { hasOpenWorkspaceWork } from "../packages/hub/src/workspace-ticket-source.js";
import { workspaceWatches } from "../packages/hub/src/workspace-watch.js";
import { assignmentWorker } from "./helpers/assignment-worker.js";
import { allToolResultsText, collectContextTools, createHubFixture, extractSystemText, lastUserText, reportTurn, toolTurn } from "./helpers/hub-harness.js";
import { restoreLegacyTicket } from "./helpers/legacy-ticket.js";
import { createGate, waitFor } from "./helpers/temp-env.js";
import { mainMember, picked } from "./selected-mentions.js";

describe("parallel group member work", () => {
  it("keeps the worker's owner, grant and final answer on B's request while A is still thinking", async () => {
    const started = createGate(), release = createGate();
    const fx = await createHubFixture({
      enableLocalEnv: true, config: { roles: {}, externalClients: {} },
      orchestrator: [
        async () => { started.resolve(); await release.promise; return "外出人数已核完"; },
        toolTurn("kulo_dispatch", {
          command_id: "parallel-check", title: "核对布局", goal: "比较两版布局", scope: "仅核对", inline_wait_ms: 0,
        }),
        "正在检查布局", "布局复核完毕",
      ],
      worker: [reportTurn("已确认两版布局一致")],
    });
    const { hub } = fx;
    const a = await hub.collaboration.saveAgent({ name: "Amia", memory: "", instructions: "alpha-member-duty" });
    const b = await hub.collaboration.saveAgent({ name: "Neon", memory: "", instructions: "neon-member-duty" });
    const topic = await hub.collaboration.saveTopic({ title: "工作", members: ["kulo", a.id, b.id] });
    const rows = async () => (await hub.getTopicView(topic.id, BG)).messages;
    const state = () => hub.harness.snapshot(KuloStateDoc, BG);
    const diagnostic = async () => ({
      tickets: Object.values((await state())!.tickets).map(t => [t.role, t.status, t.finalRelay?.state]),
      calls: fx.scripted!.calls.map(c => [c.role, allToolResultsText(c.ctx).slice(-250)]),
      answers: (await rows()).map(m => [m.author?.name, m.text]),
    });
    try {
      const count = "@Amia 核对外出人数", compare = "@Neon 核对两版布局";
      await hub.sendUserMessage(count, { topicId: topic.id, requestId: "count", ...picked(count, a) }, BG);
      await started.promise;
      await hub.sendUserMessage(compare, { topicId: topic.id, requestId: "compare", ...picked(compare, b) }, BG);
      const final = await waitFor(async () => (await rows()).find(m => m.text === "布局复核完毕"),
        { timeoutMs: 6000, diagnose: diagnostic });
      const groupSource = (await rows()).find(m => m.requestId === "compare")!;
      expect(final.author?.id).toBe(b.id);
      expect(final.workspaceSourceMessageId).toBe(groupSource.id);
      const snapshot = structuredClone((await state())!);
      const tickets = Object.values(snapshot.tickets);
      expect(tickets).toHaveLength(1);
      const ticket = tickets[0]!, lane = ticket.originConversationId!;
      expect(ticket.originTopicId).toBe(topic.id);
      expect(lane).not.toBe(topic.conversationId);
      expect(ticket.memberExecution).toMatchObject({ authorId: b.id, memberId: b.id });
      expect(workerRelayGroup({ ...ticket, memberExecution: { ...ticket.memberExecution!, sourceEntryId: ticket.memberExecution!.sourceEntryId! + 1 } }))
        .not.toBe(workerRelayGroup(ticket));
      expect(memberTicketInScope(snapshot, ticket)).toBe(true);
      const access = (cid: number) => canAccessTicketInScope(ticket, resolveBoardCallerScope(snapshot, undefined, undefined, cid), snapshot, undefined);
      expect(access(lane)).toBe(true);
      expect(access(topic.conversationId)).toBe(false);
      expect(memberInScope(snapshot, lane, "kulo", a.id)).toBe(false);
      expect(memberInScope(snapshot, lane, b.id, a.id)).toBe(false);
      expect(workspaceActor(snapshot, lane)).toBe(b.id);
      const review = fx.scripted!.calls.filter(c => c.role === "orchestrator").at(-1)!;
      expect(extractSystemText(review.ctx)).toContain("neon-member-duty");
      expect(extractSystemText(review.ctx)).not.toContain("alpha-member-duty");
      const open = (source: number, member: string) => hub.harness.commit(tx =>
        hasOpenWorkspaceWork(tx, snapshot, topic.conversationId, source, member), BG);
      expect(await open(groupSource.id, b.id)).toBe(false);
      ticket.finalRelayPending = true;
      ticket.finalRelay!.state = "pending";
      expect(await open(groupSource.id, b.id)).toBe(true);
      expect(await open(groupSource.id, a.id)).toBe(false);
      expect(await open(groupSource.id + 1, b.id)).toBe(false);
      snapshot.workspaceReplies![lane]!.author.id = "kulo";
      expect(await open(groupSource.id, b.id)).toBe(false);
      expect(memberTicketInScope(snapshot, ticket)).toBe(false);
      expect(access(lane)).toBe(false);
      expect(workspaceActor(snapshot, lane)).toBeUndefined();
      expect(memberInScope(snapshot, lane, "kulo", a.id)).toBe(false);
    } finally { release.resolve(); }
    await waitFor(async () => (await rows()).some(m => m.text === "外出人数已核完" && m.author?.id === a.id));
  });

  it("keeps a parallel assignment private through acceptance and returns only Kulo's answer on its original message", async () => {
    const started = createGate(), release = createGate();
    const progress = "内部横屏核对记录", result = "内部复核结论";
    let member = "", step = 0;
    const coordinate = assignmentWorker(() => member, "核对横屏布局", result);
    const fx = await createHubFixture({
      enableLocalEnv: true, config: { roles: {}, externalClients: {}, executor: { maxConcurrentWorkers: 1 } },
      orchestrator: [
        async () => { started.resolve(); await release.promise; return "名单齐全"; },
        toolTurn("kulo_dispatch", { command_id: "layout" }), "我来跟进", "横屏已核实",
      ],
      worker: (ctx, call) => !collectContextTools(ctx).has("kulo_work") && step++ === 0
        ? reportTurn(progress, { state: "progress" }) : coordinate(ctx, call),
    });
    const { hub } = fx;
    const a = await hub.collaboration.saveAgent({ name: "Amia", memory: "", instructions: "" });
    const c = await hub.collaboration.saveAgent({ name: "Coder", memory: "", instructions: "" });
    member = c.id;
    const topic = await hub.collaboration.saveTopic({ title: "工作", members: ["kulo", a.id, c.id] });
    const rows = async () => (await hub.getTopicView(topic.id, BG)).messages;
    try {
      const first = "@Amia 整理一下名单", second = "@Kulo 让 Coder 看一下布局，你跟进。";
      await hub.sendUserMessage(first, { topicId: topic.id, requestId: "first", ...picked(first, a) }, BG);
      await started.promise;
      await hub.sendUserMessage(second, { topicId: topic.id, requestId: "second", ...picked(second, mainMember) }, BG);
      const review = await waitFor(async () => (await rows()).find(m => m.text === "横屏已核实"), 6500);
      const messages = await rows(), jobs = Object.values((await hub.harness.snapshot(KuloStateDoc, BG))!.tickets);
      const [parent, child] = jobs;
      expect(jobs).toHaveLength(2);
      expect(parent).toMatchObject({ role: "kulo", executionRoute: { kind: "own", requiredMemberIds: [c.id] } });
      expect(parent!.originConversationId).not.toBe(topic.conversationId);
      expect(child).toMatchObject({ role: c.id, originConversationId: parent!.originConversationId, latestReport: { summary: result },
        executionRoute: { kind: "assignment", parentId: parent!.id, accepted: { runEpoch: 1 } } });
      expect(child!.finalRelay).toBeUndefined();
      expect(review).toMatchObject({ author: { id: "kulo" }, workspaceSourceMessageId: messages.find(m => m.requestId === "second")!.id });
      expect(messages.filter(m => m.text === review.text)).toHaveLength(1);
      expect(messages.some(m => m.author?.id === c.id)).toBe(false);
      const publicContext = JSON.stringify([messages, fx.scripted!.calls.filter(c => c.role === "orchestrator")]);
      for (const marker of [progress, result]) expect(publicContext).not.toContain(marker);
    } finally { release.resolve(); }
    await waitFor(async () => (await rows()).some(m => m.text === "名单齐全" && m.author?.id === a.id));
  });

  it("routes a pre-upgrade public question and its answer to the original delegated worker even as another member speaks", async () => {
    const started = createGate(), release = createGate();
    const question = "平板横屏改为上下排列吗？";
    const fx = await createHubFixture({
      enableLocalEnv: true, config: { roles: {}, externalClients: {} },
      orchestrator: [
        async () => { started.resolve(); await release.promise; return "已整理名单"; },
        "我来跟进", "横屏已核实",
      ],
      worker: [
        reportTurn("手机布局已确认", { state: "progress" }), reportTurn("还需确认横屏", { state: "blocked", question }),
        reportTurn("横屏已确定上下排列"),
      ],
    });
    const { hub } = fx;
    const a = await hub.collaboration.saveAgent({ name: "Amia", memory: "", instructions: "" });
    const c = await hub.collaboration.saveAgent({ name: "Coder", memory: "", instructions: "" });
    const topic = await hub.collaboration.saveTopic({ title: "工作", members: ["kulo", a.id, c.id] });
    const rows = async () => (await hub.getTopicView(topic.id, BG)).messages;
    const jobs = async () => Object.values((await hub.harness.snapshot(KuloStateDoc, BG))!.tickets);
    const diagnostic = async () => ({
      jobs: (await jobs()).map(t => [t.role, t.status, t.finalRelay?.state]),
      calls: fx.scripted!.calls.map(c => [c.role, allToolResultsText(c.ctx).slice(-250)]),
      answers: (await rows()).map(m => [m.author?.name, m.text]),
    });
    try {
      const first = "@Amia 整理一下名单", second = "@Kulo 让 Coder 看一下布局，你跟进。";
      await hub.sendUserMessage(first, { topicId: topic.id, requestId: "first", ...picked(first, a) }, BG);
      await started.promise;
      await hub.sendUserMessage(second, { topicId: topic.id, requestId: "second", ...picked(second, mainMember) }, BG);
      await waitFor(async () => (await rows()).some(m => m.text === "我来跟进"));
      const originTurn = await hub.harness.commit(async tx => {
        const st = await tx.doc(KuloStateDoc);
        const [cid] = Object.entries(st.workspaceLanes!).find(([, lane]) =>
          lane.groupCid === topic.conversationId && lane.memberId === "kulo")!;
        const source = st.workspaceReplies![cid]!.sourceSubmissionId as SubmissionId;
        return { conversationId: Number(cid), inputEntryIds: [Number((await tx.submission(source))!.entry)] };
      }, BG);
      await restoreLegacyTicket(fx, { commandId: "check", title: "横屏", goal: "确认布局", scope: "只读",
        memberId: c.id, originConversationId: originTurn.conversationId, originTurn });
      const ask = await waitFor(async () => (await rows()).find(m => m.author?.id === c.id && m.text.includes(question)),
        { timeoutMs: 6000, diagnose: diagnostic });
      const request = (await rows()).find(m => m.requestId === "second")!;
      expect(ask.workspaceSourceMessageId).toBe(request.id);
      expect((await rows()).filter(m => m.author?.id === c.id && m.text.includes("手机布局已确认"))).toHaveLength(1);
      const ticket = (await jobs())[0]!;
      expect(ticket.executionVersion).toBe("member-v1");
      expect(ticket.originConversationId).not.toBe(topic.conversationId);
      const replyTo = { role: "assistant" as const, messageId: ask.id, text: "伪造的改写", authorName: "Amia" };
      await hub.sendUserMessage("可以，横屏就上下排。", { topicId: topic.id, requestId: "reply", replyTo }, BG);
      const review = await waitFor(async () => (await rows()).find(m => m.text === "横屏已核实"),
        { timeoutMs: 6000, diagnose: diagnostic });
      expect(review.author?.id).toBe("kulo");
      expect(review.workspaceSourceMessageId).toBe(request.id);
      expect((await jobs()).map(t => t.id)).toEqual([ticket.id]);
      expect((await jobs())[0]!.runEpoch).toBeGreaterThan(ticket.runEpoch);
      expect(JSON.stringify(fx.scripted!.calls)).not.toContain("伪造的改写");
    } finally { release.resolve(); }
    await waitFor(async () => (await rows()).some(m => m.text === "已整理名单" && m.author?.id === a.id));
  });

  it.each(["complete", "cancel watch", "stop worker", "stop after removal"] as const)("follows an open worker after the foreground answer — %s", async action => {
    const release = createGate();
    const source = "@Amia 核对现场人数";
    const update = "现场有三十六人";
    const resumedText = action === "stop worker" ? "人数统计已停止，暂不安排车辆" : "共需三辆车";
    let observed: { member: string; request: string; ref: string; cursor: number; status: string } | undefined;
    const fx = await createHubFixture({
      enableLocalEnv: true, config: { roles: {}, externalClients: {} },
      orchestrator: [
        toolTurn("kulo_dispatch", { command_id: "count", title: "点名", goal: "统计", scope: "只读", inline_wait_ms: 0 }),
        "正在核对人数",
        ctx => {
          const line = [extractSystemText(ctx), lastUserText(ctx)].join("\n").split("\n").findLast(l => l.startsWith('{"recent":'));
          observed = line && JSON.parse(line).requests.find((r: { request: string }) => r.request === source);
          return toolTurn("kulo_watch", { action: "watch", ref: observed?.ref ?? "missing", after: observed?.cursor ?? 0 });
        },
        "先备好车辆",
        ...(action === "cancel watch" ? [
          () => toolTurn("kulo_watch", { action: "cancel", ref: observed!.ref }), "就按四辆车", update,
        ] : action === "stop worker" ? [resumedText] : [update, resumedText]),
      ],
      worker: async () => { await release.promise; return reportTurn("名单核对完毕", { deliverable: "三十六位到场" }); },
    });
    const { hub } = fx;
    const a = await hub.collaboration.saveAgent({ name: "Amia", memory: "", instructions: "" });
    const b = await hub.collaboration.saveAgent({ name: "Neon", memory: "", instructions: "" });
    const topic = await hub.collaboration.saveTopic({ title: "会议", members: [a.id, b.id] });
    const send = (text: string, target: typeof a, requestId: string) =>
      hub.sendUserMessage(text, { topicId: topic.id, requestId, ...picked(text, target) }, BG);
    const state = async () => (await hub.harness.snapshot(KuloStateDoc, BG))!;
    const rows = async () => (await hub.getTopicView(topic.id, BG)).messages;
    const diagnostic = async () => ({
      observed, jobs: Object.values((await state()).tickets).map(t => [t.role, t.status, t.finalRelay?.state]),
      calls: fx.scripted!.calls.map(c => [c.role, allToolResultsText(c.ctx).slice(-200)]),
      answers: (await rows()).map(m => [m.author?.name, m.text]),
    });
    const until = <T>(check: () => Promise<T>) => waitFor(check, { timeoutMs: 7000, diagnose: diagnostic });
    try {
      await send(source, a, "count");
      await until(async () => (await rows()).some(m => m.text === "正在核对人数") && !Object.keys((await state()).workspaceRuns ?? {}).length);
      await send("@Neon 要几辆十二座的车", b, "cars");
      await until(async () => (await rows()).some(m => m.text === "先备好车辆") && !Object.keys((await state()).workspaceRuns ?? {}).length);
      expect(observed).toMatchObject({ member: "Amia", request: source, status: "running", cursor: expect.any(Number) });
      expect(workspaceWatches(await state(), topic.conversationId)).toMatchObject([{ memberId: b.id, ref: observed!.ref }]);
      if (action === "cancel watch") {
        await send("@Neon 不用等人数了，先按四辆", b, "correction");
        await until(async () => (await rows()).some(m => m.text === "就按四辆车" && m.author?.id === b.id));
        expect(workspaceWatches(await state(), topic.conversationId)).toHaveLength(0);
      } else if (action === "stop worker" || action === "stop after removal") {
        const ticket = Object.values((await state()).tickets)[0]!;
        expect(ticket).toMatchObject({ executionVersion: "member-v2", executionRoute: { kind: "own" } });
        if (action === "stop after removal") await hub.harness.commit(async tx => {
          const st = await tx.doc(KuloStateDoc);
          st.topics![topic.id]!.collaboration!.members = [b.id];
          expect(memberTicketInScope(st, ticket)).toBe(false);
        }, BG);
        const stopping = hub.stopTicket(ticket.id, "private-stop-reason", BG);
        try { await until(async () => (await state()).tickets[ticket.id]?.status === "stopped"); } finally { release.resolve(); }
        await stopping;
      }
    } finally { release.resolve(); }
    if (action === "stop after removal") {
      const ended = await hub.harness.commit(async tx => (await tx.scanEntries({
        conversationId: topic.conversationId as ConversationId, order: "descending",
      }, 100)).items.filter(e => e.kind === "kulo.workspace.ended"), BG);
      expect(ended).toHaveLength(0);
      expect((await state()).workspaceWakes ?? []).toHaveLength(0);
      expect((await rows()).filter(m => m.author?.id === b.id).map(m => m.text)).toEqual(["先备好车辆"]);
      return;
    }
    if (action === "cancel watch") {
      await until(async () => (await rows()).some(m => m.text === update && m.author?.id === a.id) && !Object.keys((await state()).workspaceRuns ?? {}).length);
      expect((await state()).workspaceWakes ?? []).toHaveLength(0);
      expect((await rows()).filter(m => m.author?.id === b.id).map(m => m.text)).toEqual(["先备好车辆", "就按四辆车"]);
      return;
    }
    const resumed = await until(async () => (await rows()).find(m => m.text === resumedText));
    const messages = await rows();
    expect(resumed).toMatchObject({ author: { id: b.id }, workspaceSourceMessageId: messages.find(m => m.requestId === "cars")!.id });
    const prompt = lastUserText(fx.scripted!.calls.filter(c => c.role === "orchestrator").at(-1)!.ctx);
    if (action === "stop worker") {
      expect(prompt).toContain("已停止");
      expect(prompt).not.toContain("private-stop-reason");
      expect(messages.some(m => m.text === update)).toBe(false);
    } else {
      expect(messages.find(m => m.text === update)?.author?.id).toBe(a.id);
      expect(prompt).toContain(update);
    }
    expect(workspaceWatches(await state(), topic.conversationId)).toHaveLength(0);
  });
});
