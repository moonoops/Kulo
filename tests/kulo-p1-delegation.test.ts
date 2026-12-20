import fs from "node:fs";
import path from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import type * as P from "@kulo/protocol";
import { afterEach, expect, it, vi } from "vitest";
import { checkRunAdmission } from "../packages/env/src/external-agent-admission.js";
import { loadStoredReceipts, RunReceiptPersister, type StoredRun } from "../packages/env/src/external-agent-persist.js";
import { sha256 } from "../packages/env/src/external-agent-rpc.js";
import { applyStagedChanges, cloneStagedWorkspace, computeStagedDiff } from "../packages/env/src/staged-workspace.js";
import { visibleAssistantTickets } from "../packages/hub/src/assistant-ticket-access.js";
import { createMainBrainMcpDispatcher } from "../packages/hub/src/main-brain-wiring.js";
import { MainBrainStateDoc, bindingKey } from "../packages/hub/src/main-brain-state.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import {
  claimAutomaticRework, isWorkerRelayWakeCurrent, recordAssistantReview, relayAssistantForRequest, workerRelayKey,
} from "../packages/hub/src/scheduler-relay.js";
import { captureDelegation } from "../packages/hub/src/ticket-delegation.js";
import { ticketHandoff, projectHandoff } from "../packages/hub/src/ticket-handoff.js";
import { buildExternalAgentRunRequest } from "../packages/hub/src/prompts/external-agent.js";
import { createHubFixture } from "./helpers/hub-harness.js";
import { defaultMockExternalClient, defaultMockExternalRole, installMockExternalWorker } from "./helpers/mock-external-worker.js";
import { useTempDir, waitFor } from "./helpers/temp-env.js";

afterEach(() => vi.restoreAllMocks());

const args = {
  commandId: "same-command", role: "coder", title: "Inspect", goal: "Inspect code", scope: "Read README only", acceptance: "Report evidence",
};
const account = "c".repeat(64);
const assistant: P.TopicAssistant = {
  defaultModel: "", thinkingLevel: "medium",
  mainBrain: { provider: "acp:antigravity", clientId: "antigravity:local", modelId: "neon", thinkingLevel: "medium" },
};

async function fixture(advanced = false, hold = false) {
  const role = defaultMockExternalRole({ id: args.role, allowSubagents: advanced });
  const { hub } = await createHubFixture({ enableLocalEnv: true, config: { roles: { [role.id]: role } }, fallback: "ok" });
  const c = defaultMockExternalClient();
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
  const worker = installMockExternalWorker(hub, hold ? { onRun: () => {} } : {});
  const ticket = async (id: string) => (await hub.harness.snapshot(KuloStateDoc, ctx))!.tickets[id]!;
  const finished = async (id: string, epoch = 1) => waitFor(async () => {
    const t = await ticket(id);
    return t.runEpoch === epoch && t.finalRelay?.state === "submitted" ? t : undefined;
  });
  return { hub, worker, ticket, finished, cid: Number(hub.rootConversation.id), owner, c };
}

it("deduplicates one Hub admission, pins the grant, redacts internal evidence and keeps the real model unverified", async () => {
  const f = await fixture();
  const [a, b] = await Promise.all([f.hub.dispatchTicket(args), f.hub.dispatchTicket({ ...args })]);
  expect(a.id).toBe(b.id);
  const t = await f.finished(a.id);
  expect(f.worker.runs.size).toBe(1);
  expect(t.delegation).toMatchObject({
    rootTicketId: t.id, mode: "standard", reworkCount: 0,
    executor: { clientId: f.c.id, envId: "local", accountRef: account, role: "coder" },
    admission: { runId: t.externalExecution!.runId, runEpoch: 1, sentAt: expect.any(Number), acceptedAt: expect.any(Number) },
  });
  expect(t.delegation!.id).toMatch(/^[a-f0-9]{64}$/);
  expect(t.externalExecution!.modelId).toBe("mock-model-default");
  expect(a.externalModelId).toBeUndefined();
  const detail = await f.hub.inspectTicketDetail(a.id);
  expect(detail.ticket.handoff).toMatchObject({ stage: "delivered", evidence: "reported" });
  expect(detail.ticket.handoff?.confirmedModelId).toBeUndefined();
  expect(JSON.stringify([a, detail])).not.toContain(account);
  expect(detail.ticket).not.toHaveProperty("delegation");
  expect(detail.ticket).not.toHaveProperty("relayAssistant");
  for (const change of [{ scope: "*" }, { acceptance: "write files" }, { goal: "Change code" }]) {
    await expect(f.hub.dispatchTicket({ ...args, ...change })).rejects.toMatchObject({ code: "dispatch_command_conflict" });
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
  await expect(f.hub.dispatchTicket({ ...args, role: undefined })).rejects.toMatchObject({ code: "no_external_worker_available" });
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
  const { id } = await f.hub.dispatchTicket(args);
  const t = await f.finished(id);
  expect(t.delegation?.admission?.acceptedAt).toBeDefined();
  expect(t.latestReport?.state).toBe("ready");
  expect(f.worker.spy.mock.calls.filter(([, req]) => req.operation === "run")).toHaveLength(1);
  expect(f.worker.spy.mock.calls.some(([, req]) => req.operation === "inspect")).toBe(true);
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
  const { id } = await f.hub.dispatchTicket(args);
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
  const { id } = await f.hub.dispatchTicket(args);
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
  const next = await f.hub.dispatchTicket({ ...args, commandId: "replacement", supersedes: [{ ticketId: id, reason: "new attempt" }] });
  const replacement = await f.finished(next.id);
  expect(replacement.delegation).toMatchObject({ id: initial.delegation!.id, rootTicketId: id, reworkCount: 1 });
  await expect(f.hub.steerTicket({
    ...request, ticketId: next.id, commandId: "rework-replacement", reviewRequestId: `kulo:relay:${next.id}:1`,
  })).rejects.toMatchObject({ code: "rework_limit" });
  expect(f.worker.runs.size).toBe(4);
});

it("allows a clarification on a blocked task without granting the assistant a user decision or replaying a paused plan", async () => {
  const f = await fixture();
  const { id } = await f.hub.dispatchTicket(args);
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

it("keeps the original verified owner after an assistant change, rejects rotation and prevents nested delegation", async () => {
  const f = await fixture(true);
  const { id } = await f.hub.dispatchTicket(args);
  await f.finished(id);
  const rid = `kulo:relay:${id}:1`;
  await f.hub.harness.commit(async tx => {
    const state = await tx.doc(KuloStateDoc);
    const t = state.tickets[id]!;
    expect(t.delegation!.mode).toBe("advanced");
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
    expect(ticketHandoff(t)).toMatchObject({ stage: "delivered", evidence: "reviewed" });
    const projected = projectHandoff(JSON.parse(JSON.stringify(t)));
    expect(JSON.stringify(projected)).not.toContain(f.owner.accountRef!);
    const request = buildExternalAgentRunRequest({
      ticket: { ...t, externalExecution: { ...t.externalExecution!, allowSubagents: true } },
      runId: "r", runEpoch: 2, isResumingNativeSession: false, materialized: [], localEnvId: "local",
      hasConnections: false, memoryEnabled: false, enabledMcpTools: ["kulo_task_report", "kulo_agents", "kulo_request_collaboration"],
    });
    expect(request.allowSubagents).toBe(false);
    expect(request.enabledMcpTools).toEqual(["kulo_task_report"]);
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
  await expect(f.hub.dispatchTicket({ ...args, workspaceMode: "staged" })).rejects.toMatchObject({ code: "staging_unavailable" });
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
