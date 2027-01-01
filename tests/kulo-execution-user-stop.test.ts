import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { TicketRecord } from "@kulo/protocol";
import { describe, expect, it, vi } from "vitest";
import { chatWorkForTicket } from "../packages/hub/src/chat-work.js";
import { inlineStopNotice } from "../packages/hub/src/execution-inline-stop.js";
import { assignmentWork, executionRouteCurrent, userStoppedAssignment } from "../packages/hub/src/execution-wait-guard.js";
import {
  incompleteAssignment, onUserStoppedAssignment, parkForMembers, receiveMemberReport, shouldParkForMembers, type MemberWake,
} from "../packages/hub/src/execution-wait.js";
import { InlineDispatchWaiters } from "../packages/hub/src/hub-kernel-ports.js";
import { KuloProjectsDoc, type KuloProjectsState } from "../packages/hub/src/projects.js";
import { KuloStateDoc, type KuloDurableState } from "../packages/hub/src/state.js";
import { matchesWorkerProjectGrant, retainsStoppedProjectGrant } from "../packages/hub/src/worker-project-scope.js";
import { allToolResultsText, createHubFixture, reportTurn, toolTurn } from "./helpers/hub-harness.js";
import { createGate, waitFor } from "./helpers/temp-env.js";
import { mainMember, picked } from "./selected-mentions.js";

function fixture(roles: string[]) {
  const parent = {
    id: "P", role: "kulo", runEpoch: 1, status: "running", activeTaskId: 123, workerConversationId: 2,
    originConversationId: 1, originTopicId: "root", executionVersion: "member-v2",
    memberExecution: { version: 1, memberId: "kulo", authorId: "kulo", mode: "self", scope: "private" },
    executionRoute: { version: 1, kind: "own", sourceEntryIds: [1], revision: 1, requiredMemberIds: [...new Set(roles)] },
  } as TicketRecord;
  const state = {
    tickets: { P: parent }, slots: { holders: ["P"], writeHolders: ["P"] }, subagents: {},
    conversationToTicket: { "2": "P" },
  } as unknown as KuloDurableState;
  const children = roles.map((role, index) => {
    const id = "C" + index;
    const t: TicketRecord = {
      ...parent, role, id, workerConversationId: 3 + index, activeTaskId: 124 + index,
      memberExecution: { ...parent.memberExecution!, memberId: role, mode: "delegated" },
      executionRoute: { version: 1, kind: "assignment", parentId: "P", parentEpoch: 1, revision: 1 },
    };
    state.tickets[id] = t;
    state.conversationToTicket[t.workerConversationId] = id;
    return t;
  });
  const stop = (t: TicketRecord) => {
    t.status = "stopped";
    delete t.activeTaskId;
    t.userStop = { actor: "user", reason: "user_requested", at: 5, runEpoch: t.runEpoch };
    t.runEpoch++;
  };
  const park = () => parkForMembers({} as never, state, parent, {} as MemberWake, 10);
  return { parent, state, children, stop, park };
}

describe("member work stopped by user", () => {
  it("still waits for the other assignments when stopped before the owner parks", async () => {
    const { parent, children, park, stop } = fixture(["a", "b"]);
    stop(children[0]!);
    await park();
    expect(parent.waiting?.reason).toBe("members");
  });

  it("keeps a different task by the same member required even after the stopped one is archived", async () => {
    const { parent, state, children, park, stop } = fixture(["a", "a"]);
    const child = children[0]!;
    stop(child);
    child.status = "closed";
    expect(executionRouteCurrent(state, child)).toBe(false);
    expect(assignmentWork(state, parent)).toMatchObject({ required: ["a"], remaining: [{ id: "C1" }] });
    expect(incompleteAssignment(state, parent)).toContain("尚未通过验收");
    await park();
    await receiveMemberReport({} as never, state, child, {} as MemberWake, 11);
    expect(parent.waiting?.reason).toBe("members");
    expect(child.executionRoute).not.toHaveProperty("receipt");
  });

  it("keeps the next sequential assignee required and consumes a stop notification only once", () => {
    const { parent, state, children, stop } = fixture(["a", "b"]);
    Object.assign(parent.executionRoute!, { sequential: true });
    delete state.tickets.C1; // b is named but has not been dispatched yet
    stop(children[0]!);
    expect(assignmentWork(state, parent)).toMatchObject({ required: ["b"], remaining: [] });
    expect(incompleteAssignment(state, parent)).toContain("指定成员");
    expect(shouldParkForMembers(state, parent)).toBe(true);
    children[0]!.userStop!.ownerNotifiedAt = 10;
    expect(shouldParkForMembers(state, parent)).toBe(false);
    expect(parent.executionRoute).toMatchObject({ requiredMemberIds: ["a", "b"] });
  });

  it.each(["wrong epoch", "different conversation", "missing stop", "old revision", "old parent epoch", "lost binding"])(
    "rejects a cancellation with %s", async fault => {
      const { parent, state, children, stop } = fixture(["a"]);
      const child = children[0]!;
      stop(child);
      child.stoppedReason = "用户已停止";
      if (fault === "wrong epoch") child.userStop!.runEpoch++;
      if (fault === "different conversation") child.originConversationId = 9;
      if (fault === "missing stop") delete child.userStop;
      if (fault === "old revision") parent.executionRoute!.revision++;
      if (fault === "old parent epoch") parent.runEpoch++;
      if (fault === "lost binding") delete state.conversationToTicket[child.workerConversationId];
      expect(userStoppedAssignment(state, child)).toBe(false);
      expect(assignmentWork(state, parent).required).toEqual(["a"]);
      expect(incompleteAssignment(state, parent)).toBeTruthy();
      expect(await onUserStoppedAssignment({} as never, state, child, {} as MemberWake, 11)).toBeUndefined();
      expect(parent.status).toBe("running");
    });

  it("preserves unresolved staged changes and the original write lock", async () => {
    const { parent, state, children, park, stop } = fixture(["a"]);
    stop(children[0]!);
    parent.workspaceStaging = { mode: "staged", stagedDiff: { hasChanges: true } } as TicketRecord["workspaceStaging"];
    expect(shouldParkForMembers(state, parent)).toBe(true);
    await park();
    expect(parent.waiting).toMatchObject({ reason: "user", detail: expect.stringContaining("待确认") });
    expect(state.slots.writeHolders).toContain("P");
    expect(parent.workspaceStaging?.stagedDiff?.hasChanges).toBe(true);
  });

  it("retains already-inspected context through the stop cleanup but still enforces revoked grants", () => {
    const { children, stop } = fixture(["a"]);
    const child = children[0]!;
    stop(child);
    const scope = { directoryId: "d", grantRevision: 2, workspaceDir: "/a" };
    Object.assign(child, scope, { projectId: "p", envId: "e", stoppedAt: child.userStop!.at });
    const projects = {
      projects: { p: { ...scope, id: "p", deviceId: "e" } },
      cancellations: { C0: { projectId: "p", requestedAt: 5, reason: "stop" } },
      cleanup: {}, bindings: {}, needsAuthorization: {}, errors: {},
    } as unknown as KuloProjectsState;
    expect(matchesWorkerProjectGrant(projects, child)).toBe(false);
    expect(retainsStoppedProjectGrant(projects, child)).toBe(true);
    projects.cancellations.C0!.cancellationId = "directory-revoked";
    expect(retainsStoppedProjectGrant(projects, child)).toBe(false);
    delete projects.cancellations.C0;
    projects.projects.p!.grantRevision++;
    expect(retainsStoppedProjectGrant(projects, child)).toBe(false);
  });

  it("retires the whole handoff when the last member stops before park and the main conversation is waiting inline", async () => {
    const models = [{ id: "test-model" }, { id: "worker" }];
    const waiter = createGate(), coordinator = createGate(), member = createGate();
    let id = "", step = 0;
    const fx = await createHubFixture({
      enableLocalEnv: true, quietHours: false, scripted: { models },
      config: { roles: {}, externalClients: {}, executor: { maxConcurrentWorkers: 3 }, model: { subscriptionModels: { openai: models } } },
      orchestrator: [toolTurn("kulo_dispatch", { command_id: "inline", inline_wait_ms: 5000 }), "已停止。"],
      worker: async (_ctx, call) => {
        if (call.model.id === "worker") {
          const signal = call.options?.signal;
          signal?.addEventListener("abort", () => member.resolve(), { once: true });
          if (!signal?.aborted) await member.promise;
          return reportTurn("private-late-result");
        }
        if (step++ === 0) return toolTurn("kulo_work", { action: "delegate", member_id: id, goal: "检查图案" });
        await coordinator.promise;
        return toolTurn("kulo_work", { action: "wait" });
      },
    });
    const saved = await fx.hub.collaboration.saveAgent({ name: "Neon", memory: "", instructions: "检查图案",
      assistant: { defaultProvider: "openai", defaultModel: "worker", thinkingLevel: "off" } });
    id = saved.id;
    const topic = await fx.hub.collaboration.saveTopic({ title: "设计", members: ["kulo", id] });
    const pause = vi.spyOn(InlineDispatchWaiters.prototype, "wait").mockImplementationOnce(() => waiter.promise);
    const state = async () => (await fx.hub.harness.snapshot(KuloStateDoc, BG))!;
    try {
      const text = "@Kulo 你安排 Neon 负责检查图案。";
      await fx.hub.sendUserMessage(text, { topicId: topic.id, requestId: "inline", ...picked(text, mainMember) }, BG);
      await waitFor(async () => step === 2 && fx.scripted!.calls.some(c => c.modelId === "worker"));
      const live = await state();
      const child = Object.values(live.tickets).find(c => c.role === id)!;
      const work = chatWorkForTicket(live, child);
      expect(work).toBeDefined();
      expect(pause).toHaveBeenCalledOnce();
      await fx.hub.stopTicket(child.id, undefined, BG, "stop-neon", { client: { chatWork: work! } });
      coordinator.resolve();
      await waitFor(async () => Object.values((await state()).tickets).every(t => t.status === "stopped" && !t.cleanupPending));
      const done = await state();
      expect(done.slots.holders).toEqual([]);
      expect((await fx.hub.harness.snapshot(KuloProjectsDoc, BG))?.cancellations).toEqual({});
      const owner = Object.values(done.tickets).find(c => c.role === "kulo")!;
      const start = live.tickets[owner.id]!;
      expect(owner).toMatchObject({ ownerStoppedByMembers: { runEpoch: 1 }, runEpoch: 2 });
      expect(owner.latestReport).toBeUndefined();
      expect(owner.userStop).toBeUndefined();
      waiter.resolve();
      const main = () => fx.scripted!.calls.filter(c => c.role === "orchestrator");
      await waitFor(async () => main().length >= 2);
      const result = allToolResultsText(main().at(-1)!.ctx);
      expect(result).not.toMatch(/已失效|ticket_relay_expired|private-late-result/);
      expect(result).toContain("用户已停止");
      await fx.hub.harness.commit(async tx => {
        const st = await tx.doc(KuloStateDoc), end = st.tickets[owner.id]!;
        const read = () => inlineStopNotice(tx, start, end, start.originConversationId!);
        expect(await read()).toMatchObject({ status: "stopped", envId: "", workspaceDir: "" });
        end.ownerStoppedByMembers!.runEpoch++;
        expect(await read()).toBeUndefined();
        end.ownerStoppedByMembers!.runEpoch--;
        st.topics![topic.id]!.archived = true;
        expect(await read()).toBeUndefined();
      }, BG);
    } finally {
      pause.mockRestore(); waiter.resolve(); coordinator.resolve(); member.resolve();
    }
  });
});
