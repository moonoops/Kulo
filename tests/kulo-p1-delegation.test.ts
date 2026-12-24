import fs from "node:fs";
import path from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import type * as P from "@kulo/protocol";
import { afterEach, expect, it, vi } from "vitest";
import { checkRunAdmission } from "../packages/env/src/external-agent-admission.js";
import { loadStoredReceipts, RunReceiptPersister, type StoredRun } from "../packages/env/src/external-agent-persist.js";
import { sha256 } from "../packages/env/src/external-agent-rpc.js";
import { applyStagedChanges, cloneStagedWorkspace, computeStagedDiff } from "../packages/env/src/staged-workspace.js";
import { matchesReportUpload, visibleAssistantTickets } from "../packages/hub/src/assistant-ticket-access.js";
import { spillOversizedReport } from "../packages/hub/src/report-overflow.js";
import { createMainBrainMcpDispatcher } from "../packages/hub/src/main-brain-wiring.js";
import { MainBrainStateDoc, bindingKey } from "../packages/hub/src/main-brain-state.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import {
  claimAutomaticRework, isWorkerRelayWakeCurrent, recordAssistantReview,
  recordTicketDeliveryInTx, relayAssistantForRequest, workerRelayKey,
} from "../packages/hub/src/scheduler-relay.js";
import { captureDelegation } from "../packages/hub/src/ticket-delegation.js";
import { ticketHandoff, projectHandoff } from "../packages/hub/src/ticket-handoff.js";
import { buildExternalAgentRunRequest } from "../packages/hub/src/prompts/external-agent.js";
import { formatWorkerRelayMessage } from "../packages/hub/src/prompts/events-and-jobs.js";
import { createHubFixture, reportTurn, toolTurn } from "./helpers/hub-harness.js";
import { defaultMockExternalClient, defaultMockExternalRole, installMockExternalWorker } from "./helpers/mock-external-worker.js";
import { useTempDir, waitFor } from "./helpers/temp-env.js";

afterEach(() => vi.restoreAllMocks());

const args = {
  commandId: "same-command", title: "Inspect", goal: "Inspect code", scope: "Read README only", acceptance: "Report evidence",
};
const account = "c".repeat(64);
const assistant: P.TopicAssistant = {
  defaultModel: "", thinkingLevel: "medium",
  mainBrain: { provider: "acp:antigravity", clientId: "antigravity:local", modelId: "neon", thinkingLevel: "medium" },
};

async function fixture(advanced = false, hold = false) {
  const role = defaultMockExternalRole({ id: "coder", allowSubagents: advanced });
  const { hub } = await createHubFixture({ enableLocalEnv: true, config: { roles: { [role.id]: role } }, fallback: "ok" });
  const c = defaultMockExternalClient({ kind: "opencode" });
  c.accountRef = account;
  const owner = defaultMockExternalClient({ kind: "antigravity" });
  owner.models = [{ id: "neon", name: "Neon" }];
  owner.accountRef = "d".repeat(64);
  await hub.harness.commit(async tx => {
    const cfg = await tx.doc(KuloSettingsDoc);
    cfg.roles = { [role.id]: role };
    cfg.externalClients = { [c.id]: c, [owner.id]: owner };
  }, ctx);
  await hub.refreshLiveSettings(ctx);
  const member = await hub.collaboration.saveAgent({
    name: "Coder", instructions: "Inspect only the requested files.", memory: "",
    assistant: { defaultModel: "", thinkingLevel: "medium", mainBrain: {
      provider: "acp:opencode", clientId: c.id, modelId: c.models[0]!.id, thinkingLevel: "medium",
    } },
  });
  const worker = installMockExternalWorker(hub, hold ? { onRun: () => {} } : {});
  const ticket = async (id: string) => (await hub.harness.snapshot(KuloStateDoc, ctx))!.tickets[id]!;
  const finished = async (id: string, epoch = 1) => waitFor(async () => {
    const t = await ticket(id);
    return t.runEpoch === epoch && t.finalRelay?.state === "submitted" ? t : undefined;
  });
  return { hub, worker, args: { ...args, memberId: member.id }, ticket, finished, cid: Number(hub.rootConversation.id), owner, c };
}

it("deduplicates one Hub admission, pins the grant, redacts internal evidence and keeps the real model unverified", async () => {
  const f = await fixture();
  const [a, b] = await Promise.all([f.hub.dispatchTicket(f.args), f.hub.dispatchTicket({ ...f.args })]);
  expect(a.id).toBe(b.id);
  const t = await f.finished(a.id);
  expect(f.worker.runs.size).toBe(1);
  expect(t.delegation).toMatchObject({
    rootTicketId: t.id, mode: "standard", reworkCount: 0,
    executor: { clientId: f.c.id, envId: "local", accountRef: account, role: f.args.memberId },
    admission: { runId: t.externalExecution!.runId, runEpoch: 1, sentAt: expect.any(Number), acceptedAt: expect.any(Number) },
  });
  expect(t.delegation!.id).toMatch(/^[a-f0-9]{64}$/);
  expect(t.externalExecution!.modelId).toBe("mock-model-default");
  expect(a.externalModelId).toBeUndefined();
  const detail = await f.hub.inspectTicketDetail(a.id);
  expect(detail.ticket.handoff).toMatchObject({ stage: "reviewing", evidence: "reported", verificationVerdict: "accepted" });
  expect(detail.ticket.handoff?.confirmedModelId).toBeUndefined();
  expect(JSON.stringify([a, detail])).not.toContain(account);
  expect(detail.ticket).not.toHaveProperty("delegation");
  expect(detail.ticket).not.toHaveProperty("relayAssistant");
  for (const change of [{ scope: "*" }, { acceptance: "write files" }, { goal: "Change code" }]) {
    await expect(f.hub.dispatchTicket({ ...f.args, ...change })).rejects.toMatchObject({ code: "dispatch_command_conflict" });
  }
  expect(f.worker.runs.size).toBe(1);
});

it("does not self-dispatch through a native global default when this topic has chosen an API assistant", async () => {
  const f = await fixture();
  await f.hub.harness.commit(async tx => {
    const cfg = await tx.doc(KuloSettingsDoc);
    cfg.roles = {};
    cfg.externalClients = { [f.owner.id]: f.owner };
    cfg.model.mainBrain = { ...assistant.mainBrain!, posture: "isolated_brain" };
    const { topics } = await tx.doc(KuloStateDoc);
    topics!.root!.assistant = { defaultModel: cfg.model.defaultModel, defaultProvider: cfg.model.defaultProvider, thinkingLevel: "medium" };
  }, ctx);
  await f.hub.refreshLiveSettings(ctx);
  const own = await f.hub.dispatchTicket(args);
  const record = await f.ticket(own.id);
  expect(record.memberExecution).toMatchObject({ memberId: "kulo", mode: "self" });
  expect(record.externalExecution).toBeUndefined();
  expect(f.worker.runs.size).toBe(0);
});

it("reconciles a lost acknowledgment without resending the run", async () => {
  const f = await fixture();
  const send = f.worker.spy.getMockImplementation()!;
  f.worker.spy.mockImplementation(async (env, req) => {
    const res = await send(env, req);
    if (req.operation === "run") throw new Error("transport interrupted");
    return res;
  });
  const { id } = await f.hub.dispatchTicket(f.args);
  const t = await f.finished(id);
  expect(t.delegation?.admission?.acceptedAt).toBeDefined();
  expect(t.latestReport?.state).toBe("ready");
  expect(f.worker.spy.mock.calls.filter(([, req]) => req.operation === "run")).toHaveLength(1);
  expect(f.worker.spy.mock.calls.some(([, req]) => req.operation === "inspect")).toBe(true);
});

it.each(["disconnect", "timeout"] as const)("exposes a settled %s question without automatically repeating the worker's actions", async reason => {
  const f = await fixture(false, true);
  const { id } = await f.hub.dispatchTicket(f.args);
  const run = await waitFor(() => [...f.worker.runs.values()][0]);
  run.state = "uncertain";
  run.uncertainReason = reason;
  run.error = "Session closed after submission";
  run.quiescent = true;
  const t = await f.finished(id);
  expect(t).toMatchObject({
    status: "waiting", waiting: { reason: "user" }, latestReport: { state: "blocked" }, runEpoch: 1,
    externalExecution: { uncertainReason: reason },
  });
  expect(t.activeTaskId).toBeUndefined();
  expect(t.cleanupPending).toBeFalsy();
  expect(t.delegation?.admission?.acceptedAt).toBeDefined();
  expect(t.finalRelay?.runEpoch).toBe(1);
  if (reason === "timeout") {
    expect(t.latestReport?.summary).toContain("进度尚未核实");
    expect(t.waiting?.detail).not.toMatch(/已保留|继续加时/);
  }
  expect(ticketHandoff(t)?.stage).toBe("needs_input");
  const handoff = (await f.hub.inspectTicketDetail(id)).ticket.handoff;
  expect(handoff).toMatchObject({ stage: "needs_input", evidence: "unverified" });
  expect(handoff?.actions).toEqual(expect.arrayContaining(["inspect", "answer", "stop"]));
  expect(handoff?.actions).not.toContain("steer");
  await expect(f.hub.steerTicket({
    ticketId: id, commandId: "automatic-steer", text: "retry", originConversationId: f.cid, reviewRequestId: `kulo:relay:${id}:1`,
  })).rejects.toMatchObject({ code: "review_expired" });
  expect(f.worker.spy.mock.calls.filter(([, req]) => req.operation === "run")).toHaveLength(1);
  const parked = { ...t, runEpoch: t.runEpoch + 1, finalRelay: undefined };
  expect(ticketHandoff(parked)?.stage).toBe("needs_input");
  expect(ticketHandoff({ ...parked, cleanupPending: true })?.stage).toBe("verifying");
  for (const patch of [
    { activeTaskId: 8 }, { cleanupPending: true }, { finalRelay: undefined },
    { finalRelay: { ...t.finalRelay!, state: "pending" as const } },
    { finalRelay: { ...t.finalRelay!, runEpoch: t.runEpoch - 1 } },
    { waiting: { reason: "coordinator" as const, since: 1 } },
  ]) {
    const checking = ticketHandoff({ ...t, ...patch });
    expect(checking?.stage).toBe("verifying");
    expect(checking?.actions).not.toContain("answer");
  }
});

it("requires the user's decision on uncertain worker results for both relay paths", () => {
  for (const acpMainBrain of [false, true]) {
    const text = formatWorkerRelayMessage({
      ticketId: "T-1", role: "coder", title: "Update", acpMainBrain, uncertainReason: "disconnect",
      report: { state: "blocked", at: 1, summary: "Lost connection" },
    });
    expect(text).toContain("ask the user");
    expect(text).toContain("without calling tools");
    expect(text).not.toContain("steer");
    const timeout = formatWorkerRelayMessage({
      ticketId: "T-1", role: "coder", title: "Update", acpMainBrain, uncertainReason: "timeout", hasNativeSession: true,
      report: { state: "blocked", at: 1, summary: "Timed out" },
    });
    expect(timeout).toContain("ask the user");
    expect(timeout).not.toMatch(/steer|is preserved|reusing the same session/);
  }
});

it("keeps the write lock through a stale close receipt, then releases only on matching remote quiescence", async () => {
  const f = await fixture(false, true);
  const send = f.worker.spy.getMockImplementation()!;
  let stale = true;
  f.worker.spy.mockImplementation(async (env, req) => {
    const res = await send(env, req);
    if (stale && req.operation === "close" && res.type === "run") res.run.runEpoch++;
    return res;
  });
  const { id } = await f.hub.dispatchTicket(f.args);
  await waitFor(async () => (await f.ticket(id)).delegation?.admission?.acceptedAt);
  await f.hub.stopTicket(id, "stop");
  const paused = await f.ticket(id);
  expect(paused).toMatchObject({ status: "stopped", runEpoch: 2, cleanupPending: true });
  expect((await f.hub.inspectTicketDetail(id)).ticket.handoff?.stage).toBe("stopping");
  const holders = async () => (await f.hub.harness.snapshot(KuloStateDoc, ctx))!.slots.writeHolders!;
  expect(await holders()).toContain(id);
  stale = false;
  await f.hub.stopTicket(id, "retry cleanup");
  expect((await f.ticket(id)).cleanupPending).toBe(false);
  expect((await f.hub.inspectTicketDetail(id)).ticket.handoff?.stage).toBe("stopped");
  expect(await holders()).not.toContain(id);
  expect(f.worker.runs.size).toBe(1);
});

it("recovers Env acceptance before launch, drops transient proof and rejects changed payloads or another id in the same task epoch", () => {
  const cwd = useTempDir(), root = useTempDir();
  const run = { id: "run-1", taskId: "T-1", runEpoch: 2, kind: "codex" as const, state: "starting" as const, text: "", events: [], nextSequence: 1, permissions: [] };
  const request = {
    operation: "run" as const, requestId: run.id, taskId: run.taskId, runEpoch: run.runEpoch, cwd, prompt: "check",
    binding: { envId: "local", kind: run.kind }, readOnly: true, allowSubagents: false, timeoutMs: 60_000,
  };
  const persister = new RunReceiptPersister<StoredRun>(root, sha256, err => { throw err; });
  const fingerprint = checkRunAdmission(request, new Map(), cwd, "test-exe");
  persister.admit({ version: 1, executable: "test-exe", readOnly: true, cwd, run, fingerprint });
  const restored = new Map<string, StoredRun>();
  loadStoredReceipts(root, restored, new Map(), persister);
  expect(restored.get(run.id)?.run).toMatchObject({ state: "uncertain", uncertainReason: "env_restart", quiescent: false });
  expect(checkRunAdmission({ ...request, binding: { kind: run.kind, envId: "local" } }, restored, cwd, "test-exe")).toBe(fingerprint);
  expect(() => checkRunAdmission({ ...request, prompt: "write" }, restored, cwd, "test-exe")).toThrow(/different task/);
  expect(() => checkRunAdmission({ ...request, requestId: "other" }, restored, cwd, "test-exe")).toThrow(/epoch/);
  const main = { ...request, mainBrain: { mode: "main_brain" as const, agentName: "Kulo", conversationId: 1, turnToken: "x".repeat(32) } };
  const other = { ...main, mainBrain: { ...main.mainBrain, turnToken: "y".repeat(32) } };
  expect(checkRunAdmission(main, new Map(), cwd, "test-exe")).toBe(checkRunAdmission(other, new Map(), cwd, "test-exe"));
});

it("derives the same delegation key across tool retries, isolates another call and limits detached review to its own ticket", async () => {
  const captured: string[] = [];
  let relayRequestId: string | undefined;
  const dispatch = createMainBrainMcpDispatcher({
    authorizeToolCall: () => ({
      conversationId: 1, envId: "local", inputEntryIds: [7], topicId: "root", markPrivateHealth: () => {},
      assistant, relayRequestId, detached: Boolean(relayRequestId),
    }),
    dispatchTicketForModel: async input => {
      captured.push(input.commandId);
      expect(input.ownerAssistant).toEqual(assistant);
      return { ticket: { id: "T-1", status: "queued" } as P.TicketCardView };
    },
    inspectWorker: async () => ({ id: "T-1" }), listTickets: async () => [], stopTicket: async () => { throw Error(); },
    memoryRetain: async () => ({}), memoryRecall: async () => ({}), historySearch: async () => ({}), redact: x => x,
  });
  const invoke = (callId: string, turnToken: string, name = "kulo_dispatch", args: Record<string, unknown> = { goal: "inspect" }) =>
    dispatch({ callId, turnToken, name, scopeKind: "main", envId: "local", conversationId: 1, args } as Parameters<typeof dispatch>[0]);
  await invoke("one", "a");
  await invoke("one", "b");
  await invoke("two", "b");
  expect(captured[0]).toBe(captured[1]);
  expect(captured[0]).not.toBe(captured[2]);
  relayRequestId = "kulo:relay:T-1:1";
  await expect(invoke("three", "b")).rejects.toMatchObject({ code: "review_scope_denied" });
  await expect(invoke("four", "b", "kulo_tasks", { action: "inspect", task_id: "T-2" })).rejects.toMatchObject({ code: "review_scope_denied" });
  await expect(invoke("five", "b", "kulo_tasks", { action: "inspect", task_id: "T-1" })).resolves.toMatchObject({ id: "T-1" });
});

it("reworks the original task once, keeps that limit after reassignment and allows a later explicit user follow-up", async () => {
  const f = await fixture();
  const { id } = await f.hub.dispatchTicket(f.args);
  const initial = await f.finished(id);
  const request = {
    commandId: "rework", ticketId: id, text: "check the missing edge case", reviewRequestId: `kulo:relay:${id}:1`, originConversationId: f.cid,
  };
  await f.hub.steerTicket(request);
  const revised = await f.finished(id, 2);
  expect(revised.delegation).toMatchObject({ id: initial.delegation!.id, reworkCount: 1 });
  expect([...f.worker.runs.values()][1]?.sessionId).toBe([...f.worker.runs.values()][0]?.sessionId);
  await expect(f.hub.steerTicket({ ...request, commandId: "wrong-epoch" })).rejects.toMatchObject({ code: "review_expired" });
  await expect(f.hub.steerTicket({ ...request, commandId: "rework-again", reviewRequestId: `kulo:relay:${id}:2` })).rejects.toMatchObject({ code: "rework_limit" });
  await f.hub.steerTicket({ commandId: "user", ticketId: id, text: "also check the introduction" });
  await f.finished(id, 3);
  const next = await f.hub.dispatchTicket({ ...f.args, commandId: "replacement", supersedes: [{ ticketId: id, reason: "new attempt" }] });
  const replacement = await f.finished(next.id);
  expect(replacement.delegation).toMatchObject({ id: initial.delegation!.id, rootTicketId: id, reworkCount: 1 });
  await expect(f.hub.steerTicket({
    ...request, ticketId: next.id, commandId: "rework-replacement", reviewRequestId: `kulo:relay:${next.id}:1`,
  })).rejects.toMatchObject({ code: "rework_limit" });
  expect(f.worker.runs.size).toBe(4);
});

it("allows a clarification on a blocked task without granting the assistant a user decision or replaying a paused plan", async () => {
  const f = await fixture();
  const { id } = await f.hub.dispatchTicket(f.args);
  await f.finished(id);
  const rid = `kulo:relay:${id}:1`;
  await f.hub.harness.commit(async tx => {
    const t = (await tx.doc(KuloStateDoc)).tickets[id]!;
    t.status = "waiting";
    t.latestReport = { state: "blocked", summary: "missing context", question: "Which file?", at: 1 };
    t.finalRelay!.key = workerRelayKey(t);
    t.waiting = { reason: "coordinator", since: 1 };
    await claimAutomaticRework(tx, t, rid, f.cid);
    expect(t.delegation?.reworkCount).toBe(0);
    t.waiting = { reason: "user", since: 1 };
    await expect(claimAutomaticRework(tx, t, rid, f.cid)).rejects.toMatchObject({ code: "review_expired" });
    t.schedule = { nextRunAt: null, executeAt: 1, plan: { revision: 2, pauseReason: "paused" } };
    expect(await isWorkerRelayWakeCurrent(tx, rid, f.cid)).toBe(false);
  }, ctx);
});

it("pages only the current submitted worker report for its verified ACP owner, without permitting publication", async () => {
  const f = await fixture();
  const { id } = await f.hub.dispatchTicket(f.args);
  await f.finished(id);
  const setup = await f.hub.harness.commit(async tx => {
    const state = await tx.doc(KuloStateDoc);
    const t = state.tickets[id]!;
    const topicId = t.originTopicId!;
    state.topics![topicId]!.assistant = assistant;
    await captureDelegation(tx, t, "fp", assistant);
    t.latestReport = spillOversizedReport({
      uploads: f.hub.uploads, ticketId: id, runEpoch: t.runEpoch, version: 1, originConversationId: f.cid,
      ownerConversationId: t.workerConversationId, report: { state: "ready", summary: "counts", at: 3, deliverable: "a".repeat(9000) + "evidence" },
    });
    const message = formatWorkerRelayMessage({ ticketId: id, title: t.title, role: t.role, report: t.latestReport, acpMainBrain: true });
    expect(message).not.toContain("kulo_inspect_asset");
    expect(message).toContain('kulo_present(action="inspect_asset"');
    expect(message).toMatch(/offset=0, limit=\d+/);
    expect(message).toContain("nextOffset");
    t.finalRelay!.key = workerRelayKey(t);
    return { topicId, asset: t.latestReport.overflowAsset!.id, worker: t.workerConversationId };
  }, ctx);
  const { mainBrainCapabilities: caps, capabilityKernel: kernel } = f.hub._rt.capAssembly!;
  const source = {
    conversationId: f.cid, topicId: setup.topicId, envId: "local", inputEntryIds: [1], callId: "inspect", markPrivateHealth: () => {},
    relayRequestId: `kulo:relay:${id}:1`, assistant,
  };
  const page = { action: "inspect_asset", asset_id: setup.asset, offset: 9000, limit: 8 };
  const denial = { code: "capability_forbidden" };
  const read = () => caps.present!(source, page);
  const first = await read();
  expect(first).toMatchObject({ text: "evidence" });
  expect(first).not.toHaveProperty("asset");
  await expect(read()).resolves.toMatchObject({ text: "evidence" });
  await expect(caps.present!(source, { ...page, offset: 8997, limit: 3 })).resolves.toMatchObject({ text: "aaa" });
  const bytes = vi.spyOn(f.hub.uploads, "readUploadBytes");
  const bind = vi.spyOn(f.hub.uploads, "bindAttachments");
  const wrongOwner = { ...assistant, mainBrain: { ...assistant.mainBrain!, modelId: "changed" } };
  for (const changed of [{ conversationId: f.cid + 1 }, { topicId: "other" }, { assistant: wrongOwner },
    { assistant: undefined }, { relayRequestId: undefined }, { relayRequestId: `kulo:relay:${id}:2` },
    { relayRequestId: "kulo:relay:other:1" }]) {
    await expect(caps.present!({ ...source, ...changed }, page)).rejects.toMatchObject(denial);
  }
  await expect(kernel.present({ scope: "main", conversationId: f.cid }, { ...page, ...source })).rejects.toMatchObject(denial);
  await expect(kernel.present({ scope: "worker", ticketId: id, conversationId: setup.worker }, page)).rejects.toMatchObject(denial);
  await expect(caps.present!(source, { action: "publish_asset", asset_id: setup.asset })).rejects.toMatchObject(denial);
  const record = f.hub.uploads.getUpload(setup.asset)!.record;
  const t = await f.ticket(id);
  expect(matchesReportUpload(t, record)).toBe(true);
  expect(matchesReportUpload(t, { ...record, internalKind: "tool-overflow" })).toBe(false);
  expect(matchesReportUpload(t, { ...record, ownerId: "agent:other" })).toBe(false);
  for (const missing of [`ticket:${id}`, `conversation:${f.cid}`, `conversation:${setup.worker}`]) {
    expect(matchesReportUpload(t, { ...record, referenceScopes: record.referenceScopes!.filter(ref => ref !== missing) })).toBe(false);
  }
  await f.hub.harness.commit(async tx => { (await tx.doc(KuloStateDoc)).tickets[id]!.finalRelay!.state = "withheld"; }, ctx);
  await expect(read()).rejects.toMatchObject(denial);
  await f.hub.harness.commit(async tx => { (await tx.doc(KuloStateDoc)).tickets[id]!.finalRelay!.state = "submitted"; }, ctx);
  await f.hub.harness.commit(async tx => { delete (await tx.doc(KuloStateDoc)).conversationToTicket[String(setup.worker)]; }, ctx);
  await expect(read()).rejects.toMatchObject(denial);
  await f.hub.harness.commit(async tx => { (await tx.doc(KuloStateDoc)).conversationToTicket[String(setup.worker)] = id; }, ctx);
  await expect(read()).resolves.toMatchObject({ text: "evidence" });
  expect(bytes).toHaveBeenCalledTimes(1);
  bytes.mockClear();
  await f.hub.harness.commit(async tx => { (await tx.doc(KuloSettingsDoc)).externalClients![f.owner.id]!.accountRef = "e".repeat(64); }, ctx);
  await expect(read()).rejects.toMatchObject(denial);
  expect(bytes).not.toHaveBeenCalled();
  expect(bind).not.toHaveBeenCalled();
});

it("keeps the original verified owner after an assistant change, rejects rotation and prevents nested delegation", async () => {
  const f = await fixture(true);
  const { id } = await f.hub.dispatchTicket(f.args);
  await f.finished(id);
  const rid = `kulo:relay:${id}:1`;
  await f.hub.harness.commit(async tx => {
    const state = await tx.doc(KuloStateDoc);
    const t = state.tickets[id]!;
    expect(t.delegation!.mode).toBe("standard");
    expect(t.memberExecution?.memberId).toBe(f.args.memberId);
    const topic = state.topics![t.originTopicId!]!;
    topic.assistant = assistant;
    const main = await tx.doc(MainBrainStateDoc);
    const binding = { assistant, clientId: f.owner.id, sessionId: "original", envId: "local" };
    main.sessions[String(f.cid)] = binding;
    await captureDelegation(tx, t, "fp", assistant);
    t.finalRelay!.key = workerRelayKey(t);
    expect(t.delegation!.mode).toBe("standard");
    expect(t.externalExecution!.allowSubagents).toBe(false);
    main.byAssistant = { [bindingKey(f.cid, assistant)]: binding };
    delete main.sessions[String(f.cid)];
    topic.assistant = { defaultModel: "other", defaultProvider: "test", thinkingLevel: "medium" };
    expect(await relayAssistantForRequest(tx, f.cid, rid)).toEqual(assistant);
    expect(await visibleAssistantTickets(tx, f.cid, id, assistant)).toHaveLength(1);
    expect(await visibleAssistantTickets(tx, f.cid + 1, id, assistant)).toHaveLength(0);
    expect(await visibleAssistantTickets(tx, f.cid, undefined, topic.assistant)).toHaveLength(0);
    expect(await visibleAssistantTickets(tx, f.cid, id, topic.assistant)).toHaveLength(0);
    expect(await relayAssistantForRequest(tx, f.cid, rid + ":wrong")).toBeUndefined();
    expect(await relayAssistantForRequest(tx, f.cid + 1, rid)).toBeUndefined();
    expect(ticketHandoff(t)?.evidence).toBe("reported");
    await recordAssistantReview(tx, f.cid, rid, "reviewed results");
    // Viewing alone advances evidence to "reviewed" while keeping stage at "reviewing" until a bound user-visible delivery receipt commits.
    expect(ticketHandoff(t)).toMatchObject({ stage: "reviewing", evidence: "reviewed" });
    // Deferral reply ("稍后再看") MUST NOT produce a delivery receipt or advance stage to "delivered".
    expect(await recordTicketDeliveryInTx(tx, f.cid, id, "entry:1:98", "稍后再看")).toBeUndefined();
    expect(ticketHandoff(t)).toMatchObject({ stage: "reviewing", evidence: "reviewed" });
    // Committing a real user-visible reply bound to { ticketId, runEpoch, deliverableRevision } advances stage to "delivered".
    const deliv = await recordTicketDeliveryInTx(tx, f.cid, id, "entry:1:99", "已核对检查结果，README 摘要如下。");
    expect(deliv).toMatchObject({ ticketId: id, runEpoch: t.runEpoch, publicationRef: "entry:1:99" });
    expect(ticketHandoff(t)).toMatchObject({ stage: "delivered", evidence: "reviewed" });
    const projected = projectHandoff(JSON.parse(JSON.stringify(t)));
    expect(projected).not.toHaveProperty("deliveryReceipt");
    expect(projected).not.toHaveProperty("frozenAcceptance");
    expect(JSON.stringify(projected)).not.toContain(f.owner.accountRef!);
    const request = buildExternalAgentRunRequest({
      ticket: { ...t, externalExecution: { ...t.externalExecution!, allowSubagents: true } },
      runId: "r", runEpoch: 2, isResumingNativeSession: false, materialized: [], localEnvId: "local",
      hasConnections: false, memoryEnabled: true, livingSummary: "private-summary", recalledMemory: "private-memory",
      enabledMcpTools: ["kulo_task_report", "kulo_agents", "kulo_request_collaboration", "kulo_memory_recall", "kulo_living_summary"],
    });
    expect(request.allowSubagents).toBe(false);
    expect(request.enabledMcpTools).toEqual(["kulo_task_report"]);
    expect(request.memoryEnabled).toBeUndefined();
    expect(request.prompt).not.toMatch(/private-summary|private-memory/);
    t.status = "waiting";
    t.waiting = { reason: "coordinator", since: 1, waitToken: "host-action-req:H", requestId: "H" };
    expect(await relayAssistantForRequest(tx, f.cid, "kulo:host-action-request:H")).toEqual(assistant);
    expect(await relayAssistantForRequest(tx, f.cid, "kulo:task-manual:H:answer")).toEqual(assistant);
    expect(await isWorkerRelayWakeCurrent(tx, "kulo:host-action-request:old", f.cid)).toBe(false);
    t.waiting = { reason: "connection", since: 2, waitToken: "C" };
    expect(await isWorkerRelayWakeCurrent(tx, "kulo:host-action-request:H", f.cid)).toBe(false);
    expect(await relayAssistantForRequest(tx, f.cid, "kulo:connection-request:C")).toEqual(assistant);
    t.waiting = { reason: "user", since: 3 };
    expect(await isWorkerRelayWakeCurrent(tx, "kulo:connection-request:C", f.cid)).toBe(false);
    expect(await relayAssistantForRequest(tx, f.cid, `kulo:wait-user:${id}:1`)).toEqual(assistant);
    expect(await isWorkerRelayWakeCurrent(tx, `kulo:wait-user:${id}:2`, f.cid)).toBe(false);
    t.status = "ready";
    delete t.waiting;
    (await tx.doc(KuloSettingsDoc)).externalClients![f.owner.id]!.accountRef = "e".repeat(64);
    expect(await relayAssistantForRequest(tx, f.cid, rid)).toBeUndefined();
    expect(await isWorkerRelayWakeCurrent(tx, rid, f.cid)).toBe(false);
    expect(await visibleAssistantTickets(tx, f.cid, id, assistant)).toHaveLength(0);
    await expect(claimAutomaticRework(tx, t, rid, f.cid)).rejects.toMatchObject({ code: "review_expired" });
  }, ctx);
  const user = (await f.hub.inspectTicketDetail(id)).ticket;
  expect(user.latestReport?.state).toBe("ready");
  expect(user.handoff?.evidence).toBe("reviewed");
});

it("rejects staged fallback and binds approval to all changed bytes, including beyond the truncated preview", async () => {
  const f = await fixture();
  await expect(f.hub.dispatchTicket({ ...f.args, workspaceMode: "staged" })).rejects.toMatchObject({ code: "staging_unavailable" });
  expect(f.worker.runs.size).toBe(0);
  const sourceDir = useTempDir(), stagedDir = path.join(useTempDir(), "staged");
  fs.writeFileSync(path.join(sourceDir, "a"), "old");
  const baseline = cloneStagedWorkspace(sourceDir, stagedDir);
  const opts = { sourceDir, stagedDir, baseline };
  fs.writeFileSync(path.join(stagedDir, "a"), "changed");
  fs.writeFileSync(path.join(stagedDir, "z"), "draft 1");
  const diff = computeStagedDiff({ ...opts, filePath: "a", maxPreviewBytes: 4 });
  expect(diff.digest).toMatch(/^[a-f0-9]{64}$/);
  expect(diff.digest).toBe(computeStagedDiff(opts).digest);
  fs.writeFileSync(path.join(stagedDir, "z"), "draft 2");
  expect(() => applyStagedChanges({ ...opts, expectedDigest: diff.digest })).toThrow(/已变化/);
  expect(fs.readFileSync(path.join(sourceDir, "a"), "utf8")).toBe("old");
  const current = computeStagedDiff(opts);
  fs.writeFileSync(path.join(sourceDir, "a"), "someone else");
  expect(() => applyStagedChanges({ ...opts, expectedDigest: current.digest, allowConflicts: true })).toThrow(/已变化/);
  fs.writeFileSync(path.join(sourceDir, "a"), "old");
  expect(applyStagedChanges({ ...opts, expectedDigest: current.digest }).cleanedUp).toBe(true);
  expect(fs.readFileSync(path.join(sourceDir, "z"), "utf8")).toBe("draft 2");
});

it("advances built-in main brain and claimed_inline tickets to stage=delivered only after a real user-visible non-deferred reply", async () => {
  const models = [{ id: "test-model" }, { id: "worker-api" }];
  let replyText = "稍后再看";
  let inlineMode = false;
  let workerMemberId = "";
  const fx = await createHubFixture({
    enableLocalEnv: true,
    inlineDispatchWaitMs: 4_000,
    config: { roles: {}, externalClients: {}, model: { subscriptionModels: { openai: models } } },
    scripted: { models },
    orchestrator: (turnCtx) => {
      const last = turnCtx.messages.at(-1);
      const justRanTool = last?.role === "toolResult";
      const lastText = JSON.stringify(last ?? "");
      if (lastText.includes("[KULO_WORKER_RELAY]")) return replyText;
      if (justRanTool) return inlineMode ? "内联结果已整理交付给您。" : "已派发后台检查任务。";
      if (!inlineMode && JSON.stringify(turnCtx.messages).includes("把刚才的结果发给我吧")) return replyText;
      return toolTurn("kulo_dispatch", {
        command_id: inlineMode ? "cmd-inline-deliv" : "cmd-relay-deliv",
        title: "检查配置",
        goal: "检查配置文件",
        scope: "config/",
        ...(inlineMode ? { inline_wait_ms: 4_000 } : { member_id: workerMemberId, inline_wait_ms: 0 }),
      });
    },
    worker: async () => reportTurn("配置检查完成", { deliverable: "配置文件 3 项字段全部合规，测试通过。" }),
  });
  const member = await fx.hub.collaboration.saveAgent({
    name: "Inspector",
    memory: "",
    instructions: "Inspect configs.",
    assistant: { defaultProvider: "openai", defaultModel: "worker-api", thinkingLevel: "off" },
  });
  workerMemberId = member.id;

  // 1. Relay review replies "稍后再看" -> viewed (evidence: "reviewed") ONLY, stage MUST remain "reviewing"
  await fx.hub.sendUserMessage("让 Inspector 帮我检查配置", { topicId: "root", requestId: "req-defer-1" }, ctx);
  await waitFor(async () =>
    (await fx.hub.getTopicView("root", ctx)).messages.some((m) => m.text.includes("稍后再看")),
  );
  const st1 = (await fx.hub.harness.snapshot(KuloStateDoc, ctx))!;
  const relayTicket = Object.values(st1.tickets).find((t) => t.commandId === "cmd-relay-deliv")!;
  expect((await fx.hub.inspectTicketDetail(relayTicket.id)).ticket.handoff).toMatchObject({
    stage: "reviewing",
    evidence: "reviewed",
    verificationVerdict: "accepted",
  });

  // 2. Real substantive user-visible reply -> settles durable deliveryReceipt and advances stage to "delivered"
  replyText = "配置检查结果已核实：3 项字段全部合规。";
  await fx.hub.sendUserMessage("好的，现在把刚才的结果发给我吧", { topicId: "root", requestId: "req-deliver-1" }, ctx);
  await waitFor(async () =>
    (await fx.hub.inspectTicketDetail(relayTicket.id)).ticket.handoff?.stage === "delivered",
  );
  expect((await fx.hub.inspectTicketDetail(relayTicket.id)).ticket.handoff).toMatchObject({
    stage: "delivered",
    evidence: "reviewed",
    verificationVerdict: "accepted",
  });

  // 3. Self-executed claimed_inline ticket also reaches stage="delivered" after user-visible assistant reply commits
  inlineMode = true;
  await fx.hub.sendUserMessage("顺便快速内联核对一下默认配置", { topicId: "root", requestId: "req-inline-1" }, ctx);
  const inlineTicket = await waitFor(async () => {
    const st = (await fx.hub.harness.snapshot(KuloStateDoc, ctx))!;
    const found = Object.values(st.tickets).find((t) => t.commandId === "cmd-inline-deliv");
    return found && (await fx.hub.inspectTicketDetail(found.id)).ticket.handoff?.stage === "delivered" ? found : undefined;
  });
  expect(inlineTicket.deliveryClaim).toBe("claimed_inline");
  expect((await fx.hub.inspectTicketDetail(inlineTicket.id)).ticket.handoff).toMatchObject({
    stage: "delivered",
    evidence: "reviewed",
  });
});
