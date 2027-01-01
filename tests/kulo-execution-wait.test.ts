import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { Harness, MemoryStorage, createRegistry, defineExtension, type TaskId } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { ExternalAgentRun, TicketRecord } from "@kulo/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createWorkerTicketTask } from "../packages/hub/src/scheduler.js";
import { KuloStateDoc, ensureDefaultRootTopic, executionWriteConflict, tryClaimSlot, type KuloDurableState } from "../packages/hub/src/state.js";
import { executionStartBlock, incompleteAssignment } from "../packages/hub/src/execution-wait.js";
import { executionRouteCurrent, isInternalAssignment, resumedDuringInlineWait } from "../packages/hub/src/execution-wait-guard.js";
import { isWorkerRelayOriginCurrent, recordTicketDeliveryInTx } from "../packages/hub/src/scheduler-relay.js";
import { amendExecution } from "../packages/hub/src/execution-amendment.js";
import { ContentPublicationEntry } from "../packages/hub/src/ui-cards.js";
import { readTicketDeliveryReceipt } from "../packages/hub/src/work-verification.js";
import { appendTicketOutwardAction } from "../packages/hub/src/task-recovery.js";
import { useTempDir } from "./helpers/temp-env.js";
import { captureDelegation } from "../packages/hub/src/ticket-delegation.js";
import { memberBindingBlock, memberGrantKey } from "../packages/hub/src/workspace-binding.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { admitTicketStopInTx, finalizeTicketStop, type FinalizeTicketStopDeps } from "../packages/hub/src/ticket-stop.js";
import { bindTicketUpload, requeueTicketRunInTx } from "../packages/hub/src/ticket-dispatch.js";
import { nativeMemoryScopeInTx } from "../packages/hub/src/native-memory-scope.js";
import * as Remote from "../packages/hub/src/remote-agents/service.js";
import { createHubRemoteAgentsService } from "../packages/hub/src/remote-agents/wiring.js";
import { mockChatClient } from "./helpers/mock-external-worker.js";

const open: Harness[] = [];
afterEach(async () => { for (const h of open.splice(0)) await h.close(ctx); });

async function fixture(parallel = false, dbPath?: string) {
  const connect = async () => {
    const registry = createRegistry();
    registry.install(defineExtension({name: "execution-publication", entries: [ContentPublicationEntry]}));
    const storage = dbPath ? await openNodeSqliteStorage(dbPath) : new MemoryStorage();
    const connection = await Harness.open(storage, { models: createModels(), registry }, ctx);
    open.push(connection);
    return connection;
  };
  let h = await connect();
  const reopen = async () => {
    if (!dbPath) throw new Error("Missing persistent storage");
    await h.close(ctx);
    open.splice(open.indexOf(h), 1);
    h = await connect();
  };
  const agent = { model: { provider: "openai", modelId: "test-model" } };
  const origin = await h.root(ctx, { agent });
  const parent = await h.createConversation({ ownership: { kind: "ownerless" }, agent }, ctx);
  const child = await h.createConversation({ ownership: { kind: "ownerless" }, agent }, ctx);
  const extra = parallel && await h.createConversation({ ownership: { kind: "ownerless" }, agent }, ctx);
  const cid = +origin.id;
  const member = (id: string): TicketRecord["memberExecution"] => ({
    version: 1, memberId: id, authorId: "kulo", name: id,
    assistant: { defaultProvider: "openai", defaultModel: "test-model", thinkingLevel: "medium" },
    instructions: "", mode: id === "kulo" ? "self" : "delegated", scope: "private", grantKey: id, sourceEntryId: 1,
  });
  const base: TicketRecord = {
    id: "P", commandId: "start", title: "test", goal: "test", scope: "test", role: "kulo",
    runEpoch: 1, activeTaskId: 16, workerConversationId: +parent.id, envId: "local", workspaceDir: "/parent",
    originTopicId: "root", originConversationId: cid, createdAt: 1, updatedAt: 1, status: "running",
    executionVersion: "member-v2", memberExecution: member("kulo"),
    executionRoute: { version: 1, kind: "own", sourceEntryIds: [1], revision: 1,
      requiredMemberIds: parallel ? ["neon", "astra"] : ["neon"], waitForMembers: true },
  };
  await h.commit(async (tx) => {
    const st = await tx.doc(KuloStateDoc);
    ensureDefaultRootTopic(st);
    const cfg = await tx.doc(KuloSettingsDoc);
    Object.assign(cfg.model, base.memberExecution!.assistant);
    st.tickets.P = base;
    st.tickets.C = {
      ...base, id: "C", role: "neon", commandId: "child", activeTaskId: 17,
      memberExecution: member("neon"),
      workerConversationId: +child.id, workspaceDir: "/child",
      executionRoute: { version: 1, kind: "assignment", parentId: "P", parentEpoch: 1, revision: 1 },
      latestReport: { state: "ready", summary: "internal result", at: 2 },
    };
    st.conversationToTicket[String(parent.id)] = "P";
    st.conversationToTicket[String(child.id)] = "C";
    if (extra) {
      st.tickets.D = { ...st.tickets.C!, executionRoute: {...st.tickets.C!.executionRoute!}, id: "D", activeTaskId: 18, commandId: "second", memberExecution: member("astra"),
        workerConversationId: +extra.id, workspaceDir: "/second", role: "astra" };
      st.conversationToTicket[String(extra.id)] = "D";
    }
    st.workspaceAgents = {};
    for (const t of Object.values(st.tickets)) {
      const m = t.memberExecution!;
      t.agentAssignment = {agentId: m.memberId, source: "manual"};
      m.grantKey = memberGrantKey(m.assistant, {}, cfg.model)!;
      if (m.memberId !== "kulo") {
        const id = m.memberId;
        st.workspaceAgents[id] = { id, name: id, revision: 1, topicId: id, instructions: "", memory: "", assistant: m.assistant };
        st.topics![id] = {id, title: id, createdAt: 1, updatedAt: 1, conversationId: +t.workerConversationId + 100};
      }
      await captureDelegation(tx, t, t.commandId);
    }
    st.slots.holders.push("P");
  }, ctx);
  const onOriginConversationRelayed = vi.fn(async () => {});
  const onInlineCandidateSettled = vi.fn();
  const online = vi.fn(() => true);
  const workerTask = createWorkerTicketTask({
    envManager: { getEnvDescriptor: () => ({online: online()}) } as never, uploads: {} as never,
    getMaxConcurrentWorkers: () => 1, onOriginConversationRelayed, onInlineCandidateSettled,
  });
  const run = async (ticketId = "C", id = 17, runEpoch = 1) => workerTask.definition.phases.deliver_report({
    id, input: {ticketId, runEpoch, promptOverride: null}, state: { checkpoint: { phase: "deliver_report" } },
  } as never, {
    snapshot: h.snapshot.bind(h), context: async () => ({entries: []}), now: () => 100,
    conversation: (id: typeof origin.id) => h.conversation(id, ctx), commit: h.commit.bind(h),
  } as never, ctx);
  const read = async () => (await h.snapshot(KuloStateDoc, ctx))!;
  const edit = async (fn: (st: KuloDurableState) => void) => h.commit(async tx => fn(await tx.doc(KuloStateDoc)), ctx);
  return { get h() { return h; }, reopen, run, onOriginConversationRelayed, onInlineCandidateSettled, origin, parent, read, edit, workerTask, online };
}

async function stop(fx: Awaited<ReturnType<typeof fixture>>, ticketId: string) {
  const snap = await fx.read();
  const stale = {...snap, tickets: {...snap.tickets}};
  if (ticketId === "P") delete stale.tickets.C;
  const request = {ticketId, reason: "stop"};
  const admitted = await fx.h.commit(tx => admitTicketStopInTx(tx, request), ctx);
  const stopChildTicket = vi.fn(async () => ({cleanupPending: false}));
  const deps = {
    harness: fx.h, memberWake: {workerTask: fx.workerTask, online: () => true}, getRoles: () => ({}),
    clearComputerHandoff: vi.fn(), cancelConnectionRequests: vi.fn(), stopChildTicket, stopMediaJobs: vi.fn(),
    releaseTicketExecution: async () => ({cleanupPending: false}), untrackWorker: vi.fn(),
    actionConfirmations: {settlePendingForTicket: vi.fn()}, resumeIfReady: vi.fn(), broadcastTickets: vi.fn(),
  } as unknown as FinalizeTicketStopDeps;
  await finalizeTicketStop(deps, {...request, ...admitted, ticket: snap.tickets[ticketId]!, snapshot: stale}, ctx);
  return stopChildTicket;
}

async function settleAcpOwner(fx: Awaited<ReturnType<typeof fixture>>, result: "timeout" | "disconnect" | "completed") {
  const client = mockChatClient("antigravity");
  const modelId = client.models![0]!.id;
  const run: ExternalAgentRun = {
    id: "external-P", sessionId: "original", taskId: "P", kind: client.kind, runEpoch: 1, confirmedModelId: modelId,
    text: "", events: [], permissions: [], nextSequence: 1, quiescent: true,
    ...(result === "completed" ? {state: "completed"} : {state: "uncertain", uncertainReason: result}),
  };
  await fx.h.commit(async tx => {
    const st = await tx.doc(KuloStateDoc), cfg = await tx.doc(KuloSettingsDoc);
    const owner = st.tickets.P!, member = owner.memberExecution!;
    cfg.externalClients ??= {};
    cfg.externalClients[client.id] = client;
    member.assistant = {defaultModel: "", thinkingLevel: "medium", mainBrain: {
      clientId: client.id, provider: "acp:antigravity", modelId, thinkingLevel: "medium",
    }};
    member.grantKey = memberGrantKey(member.assistant, cfg.externalClients, cfg.model)!;
    const memoryScope = await nativeMemoryScopeInTx(tx);
    owner.externalExecution = {binding: {kind: client.kind, envId: owner.envId}, runId: run.id, sessionId: run.sessionId,
      modelId, clientId: client.id, ...(memoryScope && {memoryScope})};
    await captureDelegation(tx, owner, owner.commandId);
    expect(await isWorkerRelayOriginCurrent(tx, owner)).toBe(true);
  }, ctx);
  const requestExternalAgent = vi.fn(async () => ({type: "run", run}));
  const worker = createWorkerTicketTask({
    envManager: {getEnvDescriptor: () => ({online: true}), requestExternalAgent} as never,
    uploads: {} as never, getMaxConcurrentWorkers: () => 1,
  });
  await worker.definition.phases.external_wait({
    id: 16, input: {ticketId: "P", runEpoch: 1, promptOverride: null}, state: {checkpoint: {phase: "external_wait"}},
  } as never, {snapshot: fx.h.snapshot.bind(fx.h), commit: fx.h.commit.bind(fx.h), now: () => 99} as never, ctx);
  expect(requestExternalAgent).toHaveBeenCalledWith("local", expect.objectContaining({operation: "inspect", runId: run.id}));
  await fx.run("P", 16);
}

describe("execution receipt isolation", () => {
  it("keeps legacy tickets working alongside routed executions and withholds damaged or downgraded records", async () => {
    const { h, read, edit } = await fixture();
    const worker = await h.createConversation({ownership: {kind: "ownerless"}}, ctx);
    await h.commit(async tx => {
      const st = await tx.doc(KuloStateDoc);
      const legacy: TicketRecord = { ...st.tickets.C!, id: "legacy", commandId: "original", workerConversationId: +worker.id, executionVersion: "member-v1" };
      delete legacy.executionRoute;
      await captureDelegation(tx, legacy, legacy.commandId);
      st.tickets.legacy = legacy;
      st.conversationToTicket[worker.id] = legacy.id;
    }, ctx);
    const st = (await read())!;
    const legacy = st.tickets.legacy!, parent = st.tickets.P!, child = st.tickets.C!;
    const current = (t: TicketRecord) => h.commit(tx => isWorkerRelayOriginCurrent(tx, t), ctx);
    expect(executionStartBlock(st, legacy)).toBeUndefined();
    expect(isInternalAssignment(legacy)).toBe(false);
    expect(await current(legacy)).toBe(true);
    expect(await current(parent)).toBe(true);
    expect(await current(child)).toBe(true);
    for (const t of [child, parent]) {
      expect(memberBindingBlock(t, {})).toBeUndefined();
      expect(t.executionVersion).toBe("member-v2");
      for (const changed of [{ executionVersion: "member-v1" }, { executionRoute: undefined }, {executionVersion: undefined},
        {executionRoute: {...t.executionRoute, version: 3}}]) {
        const invalid = { ...t, ...changed } as TicketRecord;
        expect(memberBindingBlock(invalid, {})).toBeTruthy();
        expect(executionRouteCurrent(st, invalid)).toBe(false);
        expect(isInternalAssignment(invalid)).toBe(true);
        expect(executionStartBlock(st, invalid)).toBeTruthy();
      }
    }
    // A backed up v2 task cannot become a v1 public relay if its route goes missing.
    await edit(st => { delete st.tickets.C!.executionRoute; });
    const damaged = (await read()).tickets.C!;
    expect(await current(damaged)).toBe(false);
    const bindAttachments = vi.fn();
    for (const t of [damaged, legacy]) {
      bindAttachments.mockClear();
      bindTicketUpload({bindAttachments} as never, {id: "asset"} as never, t, "worker");
      expect(bindAttachments.mock.calls.map(c => c[1]).includes("conversation:" + t.originConversationId)).toBe(t === legacy);
    }
  });

  it("keeps a member result inside its parent execution before any chat submission", async () => {
    const { h, run, origin, onOriginConversationRelayed, onInlineCandidateSettled, read } = await fixture();
    await run();
    expect((await h.snapshot(KuloStateDoc, ctx))!.tickets.C!.finalRelay).toBeUndefined();
    expect(await h.commit(tx => tx.submissionByRequest(origin.id, "kulo:relay:C:1"), ctx)).toBeUndefined();
    expect(onOriginConversationRelayed).not.toHaveBeenCalled();
    expect(onInlineCandidateSettled).not.toHaveBeenCalled();
    expect((await read()).tickets.C!.executionRoute).toMatchObject({ receipt: { runEpoch: 1, receivedAt: 100 } });
  });
  it("blocks stale work before acquisition when the assigning conversation or allowed team changes", async () => {
    const { edit } = await fixture();
    await edit(st => {
      const p = st.tickets.P!, child = st.tickets.C!;
      const route = p.executionRoute!;
      if (route.kind !== "own") throw new Error("missing owner");
      expect(executionStartBlock(st, child)).toBeUndefined();
      st.conversationToTicket[p.workerConversationId] = "unrelated";
      expect(executionStartBlock(st, child)).toBeTruthy();
      st.conversationToTicket[p.workerConversationId] = p.id;
      route.requiredMemberIds = ["other"];
      expect(executionStartBlock(st, child)).toBeTruthy();
      route.requiredMemberIds = [];
      expect(executionStartBlock(st, child)).toBeUndefined();
      route.sourceEntryIds = [];
      expect(executionStartBlock(st, child)).toBeTruthy();
    });
  });
  it("parks without polling, releases the only slot and resumes the same parent once", async () => {
    const { run, read, edit, parent } = await fixture();
    await edit(st => {
      st.tickets.C!.status = "queued";
      st.tickets.P!.latestReport = {state: "ready", summary: "premature", at: 2};
    });
    await run("P", 16);
    const parked = await read();
    expect(parked.tickets.P).toMatchObject({status: "waiting", waiting: {reason: "members"}});
    expect(parked.tickets.P!.activeTaskId).toBeUndefined();
    expect(parked.tickets.P!.finalRelay).toBeUndefined();
    expect(parked.slots.holders).toEqual([]);
    await edit(st => {
      expect(tryClaimSlot(st, "C", 1)).toBe(true);
      st.tickets.C!.status = "running";
    });
    await run();
    const woke = await read();
    expect(woke.tickets.P).toMatchObject({status: "queued", runEpoch: 2, workerConversationId: +parent.id});
    expect(woke.tickets.C!.executionRoute).toMatchObject({parentEpoch: 2, receipt: {deliveredAt: 100}});
    await run();
    await run("P", 16);
    expect((await read()).tickets.P).toEqual(woke.tickets.P);
  });
  it("rechecks a receipt that arrived before parking and suppresses duplicate work", async () => {
    const { run, read } = await fixture();
    await run();
    await run();
    expect((await read()).tickets.P!.status).toBe("running");
    await run("P", 16);
    expect((await read()).tickets.P).toMatchObject({status: "queued", runEpoch: 2});
  });
  it.each(["timeout", "disconnect"] as const)("keeps an ACP %s awaiting confirmation even if a member replies", async result => {
    const fx = await fixture();
    // Cover both arrival orders, including an explicit wait already requested by the owner.
    if (result === "timeout") await fx.run();
    await settleAcpOwner(fx, result);
    if (result === "disconnect") await fx.run();
    const st = await fx.read();
    expect(st.tickets.P).toMatchObject({
      status: "waiting", waiting: {reason: "user"}, runEpoch: 1, latestReport: {state: "blocked"},
      externalExecution: {uncertainReason: result, sessionId: "original"},
    });
    expect(st.tickets.P!.activeTaskId).toBeUndefined();
    expect(st.tickets.P!.latestReport?.question).toMatch(/核查|检查/);
    expect(st.tickets.C!.executionRoute).toMatchObject({parentEpoch: 1, receipt: {runEpoch: 1}});
    expect(st.tickets.C!.executionRoute).not.toHaveProperty("receipt.deliveredAt");
  });
  it("resumes an ACP owner after a normal empty turn yielded by kulo_work wait", async () => {
    const fx = await fixture();
    await settleAcpOwner(fx, "completed");
    expect((await fx.read()).tickets.P).toMatchObject({status: "waiting", waiting: {reason: "members"}});
    await fx.run();
    expect((await fx.read()).tickets.P).toMatchObject({status: "queued", runEpoch: 2, externalExecution: {sessionId: "original"}});
  });
  it("keeps an empty ACP response unverified without an explicit yield", async () => {
    const fx = await fixture();
    await fx.edit(st => {
      const route = st.tickets.P!.executionRoute;
      if (route?.kind === "own") delete route.waitForMembers;
    });
    await settleAcpOwner(fx, "completed");
    await fx.run();
    expect((await fx.read()).tickets.P).toMatchObject({status: "waiting", waiting: {reason: "user"}, runEpoch: 1,
      latestReport: {state: "blocked", summary: expect.stringContaining("尚未核实")}});
  });
  it("does not resume an uncertain ACP run restored from an earlier members wait", async () => {
    const fx = await fixture();
    await settleAcpOwner(fx, "completed");
    await fx.edit(st => {st.tickets.P!.externalExecution!.uncertainReason = "env_restart";});
    await fx.run();
    expect((await fx.read()).tickets.P).toMatchObject({status: "waiting", waiting: {reason: "user"}, runEpoch: 1,
      latestReport: {state: "blocked", summary: expect.stringContaining("尚未核实")}});
  });
  it.each(["user", "coordinator"] as const)("preserves an explicit %s block when a member finishes", async reason => {
    const {edit, run, read} = await fixture();
    await edit(st => {
      st.tickets.P!.waiting = {reason, since: 5, detail: "需要确认"};
      st.tickets.P!.latestReport = {state: "blocked", summary: "需要确认", question: "需要确认", at: 5};
    });
    await run("P", 16);
    await run();
    expect((await read()).tickets.P).toMatchObject({status: "waiting", waiting: {reason}, runEpoch: 1,
      latestReport: {state: "blocked", question: "需要确认"}});
  });
  it.each([true, false])("interrupts the barrier only for a requested early review (%s)", async early => {
    const { run, read, edit } = await fixture(true);
    await edit(st => {
      const route = st.tickets.P!.executionRoute;
      if (route?.kind === "own") route.reviewIds = [early ? "C" : "D"];
    });
    await run("P", 16);
    await run();
    const first = await read();
    expect(first.tickets.P!.runEpoch).toBe(early ? 2 : 1);
    expect(first.tickets.P!.status).toBe(early ? "queued" : "waiting");
    await run("D", 18);
    expect((await read()).tickets.P!.runEpoch).toBe(2);
  });
  it("wakes once on a failure while another member continues, including duplicate deliveries", async () => {
    const { h, run, read, edit, onInlineCandidateSettled } = await fixture(true);
    await edit(st => {
      st.tickets.P!.deliveryClaim = "inline_waiting";
      st.tickets.D!.latestReport = {state: "failed", summary: "private detail", at: 5};
    });
    const source = (await read()).tickets.P!;
    await run("P", 16);
    await run("D", 18);
    await run("D", 18);
    const first = await read();
    expect(first.tickets.P).toMatchObject({ status: "queued", runEpoch: 2, deliveryClaim: "escalated" });
    expect(first.tickets.D!.status).toBe("failed");
    expect(first.tickets.D!.recovery).toBeUndefined();
    expect(first.tickets.D!.finalRelay).toBeUndefined();
    await run();
    const st = await read();
    const p = st.tickets.P!;
    expect(p).toMatchObject({ status: "queued", runEpoch: 2 });
    expect(resumedDuringInlineWait(st, source, p)).toBe(true);
    expect(resumedDuringInlineWait(st, source, { ...p, status: "stopped" })).toBe(false);
    expect(resumedDuringInlineWait(st, source, { ...p, executionRoute: { ...p.executionRoute!, revision: 2 }})).toBe(false);
    expect(resumedDuringInlineWait(st, source, { ...p, workerConversationId: 66 })).toBe(false);
    const task = await h.commit(tx => tx.task(p.activeTaskId as TaskId), ctx);
    const input = JSON.stringify(task!.input);
    expect(input).toMatch(/inspect/);
    expect(input).toMatch(/failed/);
    expect(input).toMatch(/pending/);
    expect(input).not.toMatch(/private detail|internal result/);
    expect(st.tickets.D!.executionRoute).toMatchObject({ parentEpoch: 2, receipt: { deliveredAt: 100 } });
    expect(st.tickets.C!.executionRoute).toMatchObject({ parentEpoch: 2, receipt: { receivedAt: 100 } });
    expect(st.tickets.C!.executionRoute).not.toHaveProperty("receipt.deliveredAt");
    expect(incompleteAssignment(st, p)).toContain("尚未通过验收");
    expect(onInlineCandidateSettled).toHaveBeenCalledTimes(1);
    expect(onInlineCandidateSettled).toHaveBeenCalledWith("P");
    await run("D", 18);
    expect((await read()).tickets.P).toEqual(p);
  });
  it("retains the parent's unapplied draft and rejects writer, shared browser or device conflicts", async () => {
    const { edit, read, run } = await fixture();
    await edit(st => {
      st.tickets.P!.workspaceStaging = {
        mode: "staged", stagedCwd: "/draft", stagedDiff: {hasChanges: true, added: ["a"], modified: [], deleted: [],
          conflictFiles: [], truncated: false, unifiedPreview: "draft"},
      };
      st.tickets.C!.status = "queued";
      st.tickets.C!.workspaceDir = "/parent/files";
    });
    await run("P", 16);
    expect((await read()).slots).toMatchObject({holders: [], writeHolders: ["P"]});
    await edit(st => {
      const p = st.tickets.P!, c = st.tickets.C!;
      expect(executionWriteConflict(st, p, c)).toBe(true);
      expect(executionStartBlock(st, c)).toContain("写入目录");
      expect(tryClaimSlot(st, c.id, 1)).toBe(false);
      c.workspaceDir = "/elsewhere";
      expect(executionStartBlock(st, c)).toBeUndefined();
      p.androidDeviceIds = ["device"];
      c.androidDeviceIds = ["device"];
      expect(executionWriteConflict(st, p, c)).toBe(true);
      c.androidDeviceIds = ["other"];
      expect(executionWriteConflict(st, p, c)).toBe(false);
      c.workspaceDir = "/parent";
      c.readOnly = true;
      expect(executionStartBlock(st, c)).toBeUndefined();
      expect(tryClaimSlot(st, c.id, 1)).toBe(true);
    });
    expect((await read()).slots).toMatchObject({ holders: ["C"], writeHolders: ["P"] });
  });
  it("blocks a parent if the member grant is revoked before wake", async () => {
    const { run, read, edit } = await fixture();
    await run("P", 16);
    await edit(st => { st.workspaceAgents!.neon!.enabled = false; });
    await run();
    const st = await read();
    expect(st.tickets.P).toMatchObject({ status: "waiting", waiting: {reason: "user"}, runEpoch: 1 });
    expect(st.tickets.P!.latestReport?.summary).toMatch(/权限/);
    expect(st.tickets.P!.activeTaskId).toBeUndefined();
    expect(st.tickets.C!.finalRelay).toBeUndefined();
  });
  it("persists a single review wake while the parent device is offline and resumes its original thread", async () => {
    const {h, run, read, online, workerTask, parent} = await fixture();
    await run("P", 16);
    online.mockReturnValue(false);
    await run();
    const parked = await read();
    expect(parked.tickets.P).toMatchObject({ status: "waiting", waiting: {reason: "env"}, wakePending: true, runEpoch: 1 });
    expect(parked.tickets.P!.resumePrompt).toContain("inspect");
    expect(parked.tickets.C!.executionRoute).toMatchObject({receipt: { deliveredAt: 100 }});
    await run();
    expect((await read()).tickets.P).toEqual(parked.tickets.P);
    online.mockReturnValue(true);
    await h.commit(async tx => {
      const st = await tx.doc(KuloStateDoc);
      const p = st.tickets.P!;
      await requeueTicketRunInTx(tx, st, p, {workerTask, devicesOnline: true, prompt: p.resumePrompt!,
        cleanupPending: false, summary: "ready", now: 300});
    }, ctx);
    const st = await read();
    expect(st.tickets.P).toMatchObject({ status: "queued", runEpoch: 2, workerConversationId: +parent.id });
    expect(st.tickets.C!.executionRoute).toMatchObject({parentEpoch: 2, receipt: { deliveredAt: 100 }});
  });
  it("routes a parked remote callback to the same execution only once, ignoring an obsolete run", async () => {
    const { h, run, read, edit, workerTask } = await fixture();
    await run("P", 16);
    await h.commit(async tx => {
      const st = await tx.doc(KuloStateDoc), cfg = await tx.doc(KuloSettingsDoc);
      const c = st.tickets.C!, m = c.memberExecution!;
      const client = mockChatClient("antigravity", c.envId);
      const modelId = client.models![0]!.id;
      cfg.externalClients ??= {};
      cfg.externalClients[client.id] = client;
      m.assistant = { defaultModel: "", thinkingLevel: "medium", mainBrain: {
        clientId: client.id, provider: "acp:antigravity", modelId, thinkingLevel: "medium",
      }};
      m.grantKey = memberGrantKey(m.assistant, cfg.externalClients, cfg.model)!;
      st.workspaceAgents!.neon!.assistant = m.assistant;
      c.status = "waiting";
      c.waiting = { reason: "user", since: 50 };
      delete c.latestReport;
      delete c.activeTaskId;
      const memoryScope = await nativeMemoryScopeInTx(tx);
      c.externalExecution = {binding: {kind: client.kind, envId: c.envId}, runId: "active", modelId, clientId: client.id,
        ...(memoryScope && {memoryScope})};
      await captureDelegation(tx, c, c.commandId);
      expect(memberBindingBlock(c, cfg.externalClients, cfg.model)).toBeUndefined();
      expect(await isWorkerRelayOriginCurrent(tx, c)).toBe(true);
    },ctx);
    const relay = vi.fn(), settled = vi.fn();
    // Capture the real Hub callback without starting a transport or opening any connections.
    const constructor = vi.spyOn(Remote, "RemoteAgentService");
    let notify: NonNullable<Remote.RemoteAgentServiceOptions["onParkedSettlement"]>;
    let stage: Remote.RemoteAgentServiceOptions["stageRunArtifacts"];
    try {
      createHubRemoteAgentsService({
        harness: h, memberWake: {workerTask, online: () => true}, connectionManager: {redact: (s: string) => s} as never,
        uploads: {} as never, providerManager: null, hubId: () => "fixture", broadcastTickets: vi.fn(),
        ensureTopicWatchedByConversation: vi.fn(), onAcpMainBrainRelay: relay, onTicketSettled: settled,
        resumeIfNotRecovering: vi.fn(),
      });
      notify = constructor.mock.calls[0]![0].onParkedSettlement!;
      stage = constructor.mock.calls[0]![0].stageRunArtifacts;
    } finally { constructor.mockRestore(); }
    const event = {runId: "active", taskId: "C", runEpoch: 1, state: "ready" as const, summary: "private", at: 60};
    const route = (await read()).tickets.C!.executionRoute;
    await edit(st => {delete st.tickets.C!.executionRoute;});
    const save = vi.fn(() => []);
    await stage({...event, kind: "antigravity"}, save);
    expect(save).not.toHaveBeenCalled();
    await edit(st => {st.tickets.C!.executionRoute = route;});
    await notify({...event, runId: "obsolete"});
    expect((await read()).tickets.P!.status).toBe("waiting");
    await notify(event);
    await notify(event);
    const st = await read();
    expect(st.tickets.C!.finalRelay).toBeUndefined();
    expect(st.tickets.C).toMatchObject({status: "ready", executionRoute: {receipt: {deliveredAt: 60}}});
    expect(st.tickets.P).toMatchObject({status: "queued", runEpoch: 2});
    expect(settled).toHaveBeenCalledTimes(1);
    expect(relay).not.toHaveBeenCalled();
  });
  it("rejects a premature owner success and withholds staged files before acceptance", async () => {
    const { run, read, edit } = await fixture();
    await run("P", 16);
    await run();
    const active = (await read()).tickets.P!;
    await edit(st => {
      const p = st.tickets.P!;
      p.status = "running";
      p.latestReport = {state: "ready", summary: "unreviewed claim", at: 99};
      st.workerArtifacts = {P: [{id: "internal", name: "private", kind: "file", size: 1, mimeType: "text/plain"}]};
    });
    await run("P", active.activeTaskId, active.runEpoch);
    const p = (await read()).tickets.P!;
    expect(p).toMatchObject({ status: "waiting", latestReport: {state: "blocked"} });
    expect(p.latestReport?.summary).toMatch(/验收/);
    expect(p.latestReport?.attachments).toBeUndefined();
  });
  it("does not trust a matching acceptance key after the child verification is lost", async () => {
    const { run, read, edit } = await fixture();
    await run("P", 16);
    await run();
    await edit(st => {
      const child = st.tickets.C!;
      const route = child.executionRoute!;
      if (route.kind !== "assignment" || !route.receipt) throw new Error("missing receipt");
      route.accepted = { key: route.receipt.key, runEpoch: child.runEpoch, at: 105, feedback: "checked" };
      expect(incompleteAssignment(st, st.tickets.P!)).toBeUndefined();
      delete child.verification;
    });
    const st = await read();
    expect(incompleteAssignment(st, st.tickets.P!)).toMatch(/验收/);
  });
  it("never wakes a cancelled parent or publishes a late result", async () => {
    const { h, run, read, origin } = await fixture();
    await run("P", 16);
    await h.commit(tx => admitTicketStopInTx(tx, {ticketId: "P", reason: "test"}), ctx);
    await run();
    expect((await read()).tickets.P!.status).toBe("stopped");
    expect((await read()).tickets.C!.finalRelay).toBeUndefined();
    expect(await h.commit(tx => tx.submissionByRequest(origin.id, "kulo:relay:C:1"), ctx)).toBeUndefined();
  });
  it("cascades cancellation to an assignment absent from a stale stop snapshot", async () => {
    const fx = await fixture();
    await fx.run("P", 16);
    const stopChildTicket = await stop(fx, "P");
    expect(stopChildTicket).toHaveBeenCalledTimes(1);
    expect(stopChildTicket).toHaveBeenCalledWith("C", "stop", ctx);
  });
  it("halts review on a directly stopped member without allowing late work to overwrite the reason", async () => {
    const fx = await fixture();
    await fx.run("P", 16);
    await fx.edit(st => {delete st.tickets.C!.activeTaskId;});
    await stop(fx, "C");
    await fx.run();
    const st = await fx.read();
    expect(st.tickets.P).toMatchObject({ status: "waiting", waiting: { reason: "user" }, runEpoch: 1 });
    expect(st.tickets.P!.waiting?.detail).toContain("停止");
    expect(st.tickets.C).toMatchObject({status: "stopped", executionRoute: {receipt: {runEpoch: 2}}});
    expect(st.tickets.C!.finalRelay).toBeUndefined();
    expect(incompleteAssignment(st, st.tickets.P!)).toMatch(/验收/);
    // An unread cancellation is a Hub signal. It must not revoke the user's
    // ability to amend the parent and choose a new direction.
    expect(await fx.h.commit(tx => isWorkerRelayOriginCurrent(tx, st.tickets.P!), ctx)).toBe(true);
  });
});

const checkpoints = ["dispatch", "parked", "review", "staged", "published"] as const;
async function atCheckpoint(checkpoint: typeof checkpoints[number]) {
  const fx = await fixture(false, useTempDir("execution-restart") + "/state.sqlite");
  await fx.edit(st => {
    appendTicketOutwardAction(st.tickets.C!, { label: "device acknowledged", runEpoch: 1, at: 20, kind: "host_action" });
  });
  if (checkpoint === "dispatch") return fx;
  await fx.run("P", 16);
  expect((await fx.read()).tickets.P?.waiting?.reason).toBe("members");
  if (checkpoint === "parked") return fx;
  await fx.run();
  await fx.edit(st => {
    const p = st.tickets.P!, child = st.tickets.C!, assignment = child.executionRoute!;
    expect(p.runEpoch).toBe(2);
    p.status = "running";
    if (checkpoint === "review") return;
    if (assignment.kind !== "assignment" || !assignment.receipt) throw new Error("missing member receipt");
    assignment.accepted = {key: assignment.receipt.key, runEpoch: child.runEpoch, at: 106, feedback: "checked"};
    expect(incompleteAssignment(st, p)).toBeUndefined();
    st.workerArtifacts = {P: [{id: "approved", name: "draft.txt", kind: "file", size: 1, mimeType: "text/plain"}]};
    p.latestReport = {state: "ready", at: 107, summary: "已检查完成的文件。"};
  });
  if (checkpoint !== "published") return fx;
  const p = (await fx.read()).tickets.P!;
  await fx.run("P", p.activeTaskId, p.runEpoch);
  expect((await fx.read()).tickets.P!.finalRelay?.state).toBe("submitted");
  await fx.h.commit(async tx => {
    const publication = await tx.appendEntry(ContentPublicationEntry, fx.origin.id, {
      data: {parts: [{partId: "draft", type: "markdown", text: "已交付文件"}], fallbackText: "已交付文件", createdAt: 108},
    });
    const ref = `pub:${fx.origin.id}:${publication.id}`;
    expect(await recordTicketDeliveryInTx(tx, +fx.origin.id, "P", ref)).toMatchObject({ publicationRef: ref });
  }, ctx);
  return fx;
}

describe.each(checkpoints)("durable interruption during %s", checkpoint => {
  it.each(["stop", "amend", "resume"] as const)("handles %s and two delayed receipts across a restart", async action => {
    const fx = await atCheckpoint(checkpoint);
    const before = await fx.read(), original = before.tickets.P!;
    if (action === "stop") {
      // Lose the process after durable admission, before out-of-process cancellation.
      await fx.h.commit(tx => admitTicketStopInTx(tx, {ticketId: "P", reason: "stop"}), ctx);
    } else if (action === "amend") {
      await fx.h.commit(async tx => {
        const st = await tx.doc(KuloStateDoc), owner = st.tickets.P!;
        await amendExecution(tx, st, owner);
        owner.resumePrompt = "use blue";
        owner.wakePending = true;
        if (owner.status !== "running") {
          await requeueTicketRunInTx(tx, st, owner, {workerTask: fx.workerTask, devicesOnline: true,
            prompt: owner.resumePrompt, cleanupPending: false, summary: "updated", now: 110});
        }
      }, ctx);
    }
    // A lost transaction must not consume a wake or hide the prior receipt.
    await expect(fx.h.commit(async tx => {
      const st = await tx.doc(KuloStateDoc);
      delete st.tickets.C;
      throw new Error("lost transaction");
    }, ctx)).rejects.toThrow("lost transaction");
    const committed = await fx.read();
    await fx.reopen();
    expect((await fx.read()).tickets).toEqual(committed.tickets);
    fx.onOriginConversationRelayed.mockClear();
    await fx.run();
    if (checkpoint === "published" || action === "stop") {
      await fx.run("P", original.finalRelay?.taskId ?? original.activeTaskId ?? 16, original.runEpoch);
    }
    const first = await fx.read();
    await fx.run();
    const state = await fx.read(), p = state.tickets.P!, c = state.tickets.C!;
    expect(state.tickets).toEqual(first.tickets);
    expect(c.outwardActions).toEqual(before.tickets.C!.outwardActions);
    expect(c.finalRelay).toBeUndefined();
    expect(fx.onOriginConversationRelayed).not.toHaveBeenCalled();
    if (action === "stop") {
      expect(p).toMatchObject({status: "stopped", runEpoch: original.runEpoch + 1});
    } else if (action === "amend") {
      expect(p.executionRoute?.revision).toBe(2);
      expect(executionRouteCurrent(state, c)).toBe(false);
      expect(state.workerArtifacts?.P).toBeUndefined();
      expect(p).toEqual(committed.tickets.P);
    } else if (checkpoint === "parked") {
      expect(p).toMatchObject({status: "queued", runEpoch: 2});
      expect(c.executionRoute).toMatchObject({receipt:{deliveredAt: 100}});
    } else {
      expect(p).toEqual(original);
      if (checkpoint === "staged") expect(state.workerArtifacts?.P).toEqual(before.workerArtifacts!.P);
    }
    const source = await fx.h.conversation(fx.origin.id, ctx);
    const entries = (await source!.entries({}, 100, undefined, ctx)).items;
    expect(entries.filter(entry => entry.kind === "kulo.content_publication")).toHaveLength(checkpoint === "published" ? 1 : 0);
    expect(readTicketDeliveryReceipt(p)).toEqual(readTicketDeliveryReceipt(original));
  });
});
