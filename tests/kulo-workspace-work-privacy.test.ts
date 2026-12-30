import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { EnvManager, type MainBrainToolHandler } from "@kulo/env";
import type { TicketRecord } from "@kulo/protocol";
import { describe, expect, it, vi } from "vitest";
import { createMemoryLifecycleExtension } from "../packages/hub/src/memory-lifecycle.js";
import { KuloProjectsDoc } from "../packages/hub/src/projects.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { KuloStateDoc, type KuloDurableState } from "../packages/hub/src/state.js";
import { BuiltinMemoryDoc } from "../packages/hub/src/summary-source-doc.js";
import { createBuiltinMemoryTools } from "../packages/hub/src/tools-memory.js";
import {
  attachDispatchedTicketToBoardInTx, buildRecentWorkSnapshot, canAccessTicketInScope, readTaskBoard,
  resolveBoardCallerScope, searchTaskBoards, workerBoardContext, writeTaskBoardInTx,
} from "../packages/hub/src/task-boards.js";
import {
  buildTicketOutcomeRecord, buildWorkingMemorySnapshot, KuloWorkingMemoryDoc, recordTicketOutcomeToWorkingMemory,
} from "../packages/hub/src/working-memory.js";
import {
  allToolResults, createHubFixture, reportTurn, sendAndWait, toolResultText, toolTurn,
} from "./helpers/hub-harness.js";
import { mainMember, picked } from "./selected-mentions.js";
import { waitFor } from "./helpers/temp-env.js";
import { installMockExternalWorker, mockChatClient, type MockExternalRunHelpers } from "./helpers/mock-external-worker.js";

const redact = (v: string) => v;
const assistant = { defaultProvider: "openai", defaultModel: "test-model", thinkingLevel: "off" as const };
const marker = "光栅航线样本";
function fixture() {
  const state: KuloDurableState = KuloStateDoc.definition.initial(), projects = KuloProjectsDoc.definition.initial();
  const project = { id: "p", name: "测试项目", deviceId: "local", directoryId: "dir", workspaceDir: "/project",
    revision: 1, grantRevision: 1, createdAt: 1, updatedAt: 1, notes: "" };
  projects.projects.p = project;
  state.workspaceAgents = {};
  for (const [conversationId, id] of [[1, "root"], [2, "coder"], [3, "designer"], [4, "group"], [5, "item"], [6, "old"], [7, "older"]] as const) {
    state.topics![id] = { id, title: id, conversationId, projectId: project.id, createdAt: 1, updatedAt: 1 };
    state.conversationToTopic![String(conversationId)] = id;
    if (id === "coder" || id === "designer") {
      state.workspaceAgents[id] = { id, name: id, topicId: id, instructions: "", memory: "", revision: 1, assistant };
      state.topics![id]!.collaboration = { kind: "direct", members: [id], revision: 1 };
    } else if (id === "group" || id === "item") {
      state.topics![id]!.collaboration = { kind: id === "group" ? "topic" : "item", members: ["kulo", "coder", "designer"], revision: 1 };
    }
  }
  const ticket: TicketRecord = {
    id: "T1", title: marker, commandId: "test", role: "coder", goal: marker, scope: "read", status: "running", runEpoch: 1,
    memberExecution: { version: 1, memberId: "coder", authorId: "coder", name: "Coder", mode: "self", scope: "private",
      instructions: "", grantKey: "original", assistant },
    originConversationId: 2, originTopicId: "coder", originProjectId: "p", workerConversationId: 8, createdAt: 1, updatedAt: 1,
    projectId: "p", directoryId: "dir", workspaceDir: "/project", grantRevision: 1, envId: "local",
    latestReport: { state: "ready", summary: marker, at: 2 }, stoppedReason: marker,
  };
  state.tickets[ticket.id] = ticket;
  state.conversationToTicket["8"] = ticket.id;
  const recent = (conversationId: number) => buildRecentWorkSnapshot({ state, projects, conversationId }).content;
  const scope = (cid: number) => resolveBoardCallerScope(state, projects, undefined, cid);
  const can = (cid: number) => canAccessTicketInScope(ticket, scope(cid), state, projects);
  const write = (conversationId: number, ticketId?: string) => writeTaskBoardInTx(state, projects, undefined, {
    conversationId, commandId: "write-" + conversationId, boardTitle: marker, note: marker, now: 5, ticketId,
  }, redact).board;
  return { state, projects, ticket, recent, can, write };
}

describe("member work is not project-wide memory", () => {
  it("permits a board inside the group that granted a directory, independent of sibling grants", () => {
    const { state, projects, ticket, write } = fixture();
    for (const id of ["group", "item"]) {
      const topic = state.topics![id]!;
      delete topic.projectId;
      topic.collaboration!.directories = [{ projectId: "p", grantRevision: 1 }];
    }
    ticket.originTopicId = "group";
    ticket.originConversationId = 4;
    ticket.originProjectId = null;
    ticket.memberExecution!.scope = "topic";
    const board = write(4, ticket.id);
    const read = (cid: number) => readTaskBoard(state, projects, undefined, cid, board.id, redact);
    expect(read(4).title).toBe(marker);
    expect(() => read(5)).toThrow();
    state.topics!.group!.collaboration!.directories = [];
    expect(() => read(4)).toThrow();
    expect(workerBoardContext(state, projects, ticket, redact)).toBeUndefined();
  });

  it("isolates direct, group and item work even with the same project, while retaining historical project sharing", () => {
    const { state, projects, ticket, recent, can, write } = fixture();
    const board = write(2, ticket.id);
    const search = (cid: number) => searchTaskBoards(state, projects, undefined, cid, marker);
    const read = (cid: number) => readTaskBoard(state, projects, undefined, cid, board.id, redact);
    expect(read(2).title).toBe(marker);
    expect(recent(2)).toContain(marker);
    expect(can(2)).toBe(true);
    for (const cid of [1, 3, 4, 5, 6, 7]) {
      expect.soft(search(cid), String(cid)).toEqual([]);
      expect.soft(() => read(cid), String(cid)).toThrow();
      expect.soft(can(cid), String(cid)).toBe(false);
      expect.soft(recent(cid), String(cid)).not.toContain(marker);
    }
    expect(workerBoardContext(state, projects, ticket, redact)).toContain(marker);
    expect(workerBoardContext(state, projects, { ...ticket, originConversationId: 4, originTopicId: "group" }, redact)).toBeUndefined();
    expect(() => write(3, ticket.id)).toThrow();
    expect(() => attachDispatchedTicketToBoardInTx(state, projects, undefined, {
      ticketId: "T2", ticketTitle: "next", ticketGoal: "goal", ticketProjectId: "p",
      originConversationId: 4, originTopicId: "group", requestedBoardId: board.id, now: 6,
    }, redact)).toThrow();
    const old = write(6);
    expect(search(7).map(b => b.id)).toEqual([old.id]);
    expect(search(2).map(b => b.id)).toEqual([board.id]);
    expect(search(4)).toEqual([]);
    state.boards![old.id]!.ticketIds.push(ticket.id);
    expect(search(7)).toEqual([]);
    for (const status of ["ready", "stopped", "closed"] as const) {
      ticket.status = status;
      for (const id of [1, 3, 4, 5, 6]) expect(recent(id)).not.toContain(marker);
    }
  });

  it("never projects stale member records or others' personal notes through the working-memory ledger", () => {
    const { state, projects, ticket } = fixture();
    const doc = KuloWorkingMemoryDoc.definition.initial();
    const old = buildTicketOutcomeRecord(ticket, "ticket_stopped");
    doc.buckets[old.bucketId] = [old];
    const snap = (conversationId: number) => buildWorkingMemorySnapshot({ doc, state, projects, settings: undefined, conversationId });
    for (const id of [1, 3, 4, 5, 6]) expect.soft(snap(id).recordCount).toBe(0);
    delete state.tickets[ticket.id];
    expect(snap(1).recordCount).toBe(0);
    doc.buckets.global = [{ ...old, bucketId: "global", provenance: { conversationId: 1, topicId: "root" } }];
    expect(snap(1).recordCount).toBe(1);
    expect(snap(3).recordCount).toBe(0);
    expect(snap(4).recordCount).toBe(0);
  });

  it("guards automatic worklog retention, recall and forged legacy tool calls for member executions", async () => {
    const { hub } = await createHubFixture({ fallback: "ok" });
    const { state, ticket } = fixture();
    const port = {
      isSharedEffectiveActive: () => true, getCurrentEpochs: () => ({ clearTargetEpoch: 1, engineEpoch: 1 }),
      recallForWorkerTicket: vi.fn(async () => []), retainWorkerOrExternalReport: vi.fn(async () => true),
      isEffectiveActive: () => true, retainFromTool: vi.fn(), recallForTool: vi.fn(async () => []),
    };
    const ext = createMemoryLifecycleExtension({ getHarness: () => hub.harness, getBuiltinMemory: () => port });
    await ext.recallTicketMemory(ticket, BG);
    await ext.retainExternalTicketReport(ticket, ticket.latestReport!, BG);
    expect.soft(port.recallForWorkerTicket).not.toHaveBeenCalled();
    expect.soft(port.retainWorkerOrExternalReport).not.toHaveBeenCalled();
    const api = { conversationId: 8, callId: "forged", snapshot: async (d: unknown) => d === KuloStateDoc ? state : undefined } as never;
    for (const tool of createBuiltinMemoryTools({ port, defaultBank: "shared" })) {
      expect.soft((await tool.execute({ content: marker, query: marker } as never, api, BG)).isError).toBe(true);
    }
    expect.soft(port.retainFromTool).not.toHaveBeenCalled();
    expect.soft(port.recallForTool).not.toHaveBeenCalled();
    for (const kind of ["ticket_applied", "ticket_obsolete", "ticket_stopped"] as const) {
      expect.soft(await recordTicketOutcomeToWorkingMemory(hub.harness, redact, ticket, kind, { detail: marker })).toBe(false);
    }
    expect(JSON.stringify(await hub.harness.snapshot(KuloWorkingMemoryDoc, BG) ?? {})).not.toContain(marker);
    const bm = hub.memoryRuntime.builtinMemory;
    expect(await bm.retainWorkerOrExternalReport({ ticket, sourceId: "old", source: "worklog", content: marker })).toBe(false);
    expect(await bm.recallForWorkerTicket(ticket, marker)).toEqual([]);
    expect(JSON.stringify(await hub.harness.snapshot(BuiltinMemoryDoc, BG) ?? {})).not.toContain(marker);
  });
});

describe("explicit work status across conversations", () => {
  it.each(["api", "acp"])("permits a named status check via %s without reassigning, waking, or exposing the rest of the private chat", async engine => {
    const capture = vi.spyOn(EnvManager.prototype, "setMainBrainToolHandler");
    const { hub, scripted } = await createHubFixture({ enableLocalEnv: true, config: { roles: {}, externalClients: {} },
      fallback: "收到", worker: [reportTurn(marker), "完成"], orchestrator: [
        toolTurn("kulo_dispatch", { command_id: "privacy", title: "报告", goal: "核对版本", scope: "只读", inline_wait_ms: 0 }),
        "已安排", "已交付",
      ] });
    const main = capture.mock.calls.find(([h]) => h)?.[0] as MainBrainToolHandler;
    capture.mockRestore();
    const coder = await hub.collaboration.saveAgent({ name: "Coder", assistant, instructions: "", memory: "私人日记样本" });
    const designer = await hub.collaboration.saveAgent({ name: "Designer", assistant, instructions: "", memory: "" });
    const group = await hub.collaboration.saveTopic({ title: "同事", members: ["kulo", coder.id, designer.id] });
    await sendAndWait(hub, "比较版本并出一份报告。", { topicId: coder.topicId });
    const tickets = async () => Object.values((await hub.harness.snapshot(KuloStateDoc, BG))!.tickets);
    const job = await waitFor(async () => {
      const t = (await tickets())[0];
      return t?.finalRelay?.state === "submitted" && !(await hub.getTopicView(coder.topicId, BG)).live.busy && t;
    });
    expect(job.memberExecution?.memberId).toBe(coder.id);
    const workerCallCount = () => scripted!.calls.filter(c => c.role === "worker").length;
    const before = workerCallCount();
    const api = async (text: string, topicId = "root", target?: typeof mainMember) => {
      let result = "";
      scripted!.setHandlers({ orchestrator: [toolTurn("kulo_status", { action: "status" }), ctx => {
        result = toolResultText(allToolResults(ctx, "kulo_status").at(-1));
        return "收到";
      }] });
      await sendAndWait(hub, text, { topicId, ...(target && picked(text, target)) });
      await waitFor(async () => !!result && !(await hub.getTopicView(topicId, BG)).live.busy);
      return result;
    };
    const question = "Coder 昨天为什么这么设计，做完了吗？";
    expect(await api(question, designer.topicId)).not.toContain(marker);
    expect(await api("@Kulo " + question, group.id, mainMember)).not.toContain(marker);
    let active: MockExternalRunHelpers | undefined;
    if (engine === "acp") {
      const client = mockChatClient("antigravity");
      await hub.harness.commit(async tx => {
        (await tx.doc(KuloSettingsDoc)).externalClients = { [client.id]: client };
      }, BG);
      installMockExternalWorker(hub, { kind: client.kind, confirmSelectedModel: true, onRun: run => { active = run; } });
      const model = hub.getSettingsView().blocks.model;
      await hub.updateSettingsBlock("model", model.revision, { ...model.value, mainBrain: {
        provider: "acp:antigravity", clientId: client.id, modelId: client.models![0]!.id, thinkingLevel: "medium",
      } }, BG);
    }
    const native = async (text: string) => {
      active = undefined;
      const turn = hub.sendUserMessage(text, { topicId: "root" }, BG);
      const run = await waitFor(() => active, 6500);
      const { requestId, taskId, runEpoch, mainBrain } = run.req;
      const { conversationId, turnToken } = mainBrain!;
      const invoke = (args: Record<string, unknown>) => main({ envId: "local", runId: requestId, taskId, runEpoch,
        cwd: ".", conversationId, turnToken, scopeKind: "main", allowSubagents: false, name: "kulo_tasks", args });
      try {
        const status = await invoke({ action: "status" });
        await expect(invoke({ action: "steer", task_id: job.id, text: "再跑一次" })).rejects.toMatchObject({ code: "ticket_scope_denied" });
        return JSON.stringify(status);
      } finally {
        run.emitText("已回复");
        run.finish();
        await turn;
        await waitFor(async () => !(await hub.getTopicView("root", BG)).live.busy);
      }
    };
    const ask = engine === "acp" ? native : api;
    expect(await ask("看看时间。")).not.toContain(marker);
    expect(await ask("举个例子「Coder 做完了吗？」")).not.toContain(marker);
    expect(await ask("Designer 做完了吗？")).not.toContain(marker);
    const result = await ask(question);
    expect(JSON.parse(result).member_work).toContainEqual(expect.objectContaining({ member: "Coder", status: "ready", summary: marker }));
    expect(result).not.toMatch(/私人日记样本|核对版本|workspaceDir|instructions|grantKey/);
    expect(workerCallCount()).toBe(before);
    expect(await tickets()).toHaveLength(1);
    expect(JSON.stringify(await hub.harness.snapshot(KuloWorkingMemoryDoc, BG) ?? {})).not.toContain(marker);
    await expect(hub.inspectWorker(job.id, BG, Number(hub.rootConversation.id))).rejects.toMatchObject({ code: "ticket_scope_denied" });
    await hub.harness.commit(async tx => {
      const st = await tx.doc(KuloStateDoc);
      st.tickets[job.id]!.finalRelay!.state = "withheld";
    }, BG);
    expect(await ask(question)).not.toContain(marker);
    if (engine === "api") {
      const current = scripted!.calls.filter(call => call.role === "orchestrator").at(-1)!;
      expect(JSON.stringify(current.ctx.messages)).not.toContain(marker);
    }
  });
});
