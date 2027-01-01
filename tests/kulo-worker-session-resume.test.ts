import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import * as P from "@kulo/protocol";
import { expect, it, vi } from "vitest";
import { connectAcp, externalCapabilities, type ExternalDriverContext } from "../packages/env/src/external-agent-drivers.js";
import { setWireHints } from "../packages/env/src/external-agent-evidence.js";
import { isExternalAgentResponse } from "../packages/env/src/external-agent-validation.js";
import { saveClientMember } from "./helpers/fixture-member.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { ticketHandoff } from "../packages/hub/src/ticket-handoff.js";
import { createFakeAcpPipe } from "./helpers/acp-harness.js";
import { createHubFixture, seedKuloTicket } from "./helpers/hub-harness.js";
import { mockChatClient, installMockExternalWorker } from "./helpers/mock-external-worker.js";
import { useTempDir, waitFor } from "./helpers/temp-env.js";

it.each([
  { name: "no resume declaration", caps: { sessionCapabilities: { systemPrompt: true } }, method: null },
  { name: "both disabled", caps: { loadSession: false, sessionCapabilities: { resume: false } }, method: null },
  { name: "load only", caps: { loadSession: true }, method: "session/load" },
  { name: "resume only", caps: { sessionCapabilities: { resume: {} } }, method: "session/resume" },
  { name: "both", caps: { loadSession: true, sessionCapabilities: { resume: {} } }, method: "session/resume" },
])("reports the same ACP resume capability that the driver uses ($name)", async ({ caps, method }) => {
  const fake = createFakeAcpPipe({
    handlers: { initialize: () => ({ protocolVersion: 1, agentCapabilities: caps }) },
  });
  const cwd = useTempDir("worker-session-");
  const driverCtx: ExternalDriverContext = {
    binding: { kind: "acp", envId: "local" }, executable: process.execPath, cwd, timeoutMs: 4000,
    prompt: "inspect", readOnly: true, controlRoot: join(cwd, "control"), servers: [],
    pipe: fake.pipeFactory, permission: async () => "deny", event: vi.fn(), session: vi.fn(), submitted: vi.fn(), complete: vi.fn(),
  };
  const probe = await connectAcp(driverCtx, true);
  probe.driver.close();
  const detection: P.ExternalAgentDetection = {
    kind: "acp", installed: true, authenticated: true, models: [], capabilities: externalCapabilities("acp"),
  };
  setWireHints(detection, probe.capabilityHints!);
  expect(isExternalAgentResponse({ type: "detection", detection })).toBe(true);
  const next = connectAcp({ ...driverCtx, sessionId: fake.latestSessionId }, true);
  if (method) (await next).driver.close();
  else await expect(next).rejects.toThrow("Agent does not support native session resume");
  expect(fake.sent.map(m => m.method).filter(m => /^session\/(new|resume|load)$/.test(m ?? "")))
    .toEqual(method ? ["session/new", method] : ["session/new"]);
  expect(detection.capabilities.resume).toBe(Boolean(method));
});

function resumeAcp(method: string, response: Record<string, unknown>) {
  const fake = createFakeAcpPipe({ resume: method === "session/resume", handlers: { [method]: () => response } });
  const cwd = useTempDir("worker-session-");
  const session = vi.fn(), submitted = vi.fn();
  const connection = connectAcp({
    binding: { kind: "acp", envId: "local" }, executable: process.execPath, cwd, timeoutMs: 4000,
    sessionId: "original", modelId: "test-model", prompt: "follow up", readOnly: true, controlRoot: join(cwd, "control"),
    servers: [], pipe: fake.pipeFactory, permission: async () => "deny", event: vi.fn(), session, submitted, complete: vi.fn(),
  });
  return { fake, session, submitted, connection };
}

it.each([
  ["session/resume", "other"], ["session/load", "other"], ["session/load", null], ["session/resume", ""],
] as const)("blocks %s before sending work to a changed or invalid session (%s)", async (method, sessionId) => {
  const { fake, session, submitted, connection } = resumeAcp(method, { sessionId });
  const error = await connection.then(({ driver }) => driver.close(), (err: Error) => err.message);
  expect(fake.sent.filter(m => m.method?.startsWith("session/")).map(m => [m.method, m.params?.sessionId]))
    .toEqual([[method, "original"]]);
  expect(error).toMatch(/native session ID/i);
  expect(session).not.toHaveBeenCalled();
  expect(submitted).not.toHaveBeenCalled();
});

it.each(["session/resume", "session/load"])("keeps the requested session when %s omits the optional ID", async method => {
  const { fake, session, connection } = resumeAcp(method, {});
  const { driver } = await connection;
  driver.close();
  expect(session).toHaveBeenCalledWith("original");
  expect(fake.sent.filter(m => m.method === "session/prompt").map(m => m.params?.sessionId)).toEqual(["original"]);
});

type Outcome = "hold" | "admitting" | "permission" | "complete" | P.ExternalAgentUncertainReason;
const unsupported = { status: 409, code: "worker_session_resume_unsupported", message: expect.stringContaining("原会话") };

async function workerFixture(resume: boolean | undefined, outcome: Outcome = "complete") {
  const client = mockChatClient("acp");
  if (resume === undefined) delete client.capabilities;
  else client.capabilities!.resume = resume;
  const { hub } = await createHubFixture({ enableLocalEnv: true, config: { roles: {} }, fallback: "ok" });
  const member = await saveClientMember(hub, "Coder", client);
  const resumed: boolean[] = [];
  let finishActive: () => void;
  const worker = installMockExternalWorker(hub, {
    confirmSelectedModel: true,
    onRun: ({ req, run, emitText, finish, requestPermission }) => {
      resumed.push(Boolean(req.sessionId));
      emitText(`Report from run ${run.runEpoch}`);
      if (outcome === "complete" || run.runEpoch > 1) finish();
      else if (outcome === "hold" || outcome === "admitting" || outcome === "permission") {
        finishActive = finish;
        if (outcome === "permission") requestPermission("ask", "Permission required");
      } else {
        run.uncertainReason = outcome;
        finish("uncertain");
      }
    },
  });
  if (outcome === "admitting") {
    const dispatch = worker.spy.getMockImplementation()!;
    worker.spy.mockImplementation(async (...args) => {
      const response = await dispatch(...args);
      if (response.type === "run") delete response.run.sessionId;
      return response;
    });
  }
  const { id } = await hub.dispatchTicket({
    commandId: "dispatch", memberId: member.id, title: "Inspect", goal: "Inspect code", scope: "Read README only", acceptance: "Report evidence",
  });
  const ticket = async () => (await hub.harness.snapshot(KuloStateDoc, ctx))!.tickets[id]!;
  expect((await ticket()).memberExecution).toMatchObject({ memberId: member.id, mode: "delegated" });
  const finished = (epoch: number) => waitFor(async () => {
    const t = await ticket();
    return t.runEpoch === epoch && t.finalRelay?.state === "submitted" ? t : undefined;
  });
  const review = { ticketId: id, text: "Check the missing case", originConversationId: Number(hub.rootConversation.id), reviewRequestId: `kulo:relay:${id}:1` };
  return { id, hub, ticket, finished, review, resumed, worker, finishActive: () => finishActive() };
}

it("rejects a new run before consuming rework or overwriting delivery when the worker cannot resume", async () => {
  const f = await workerFixture(false);
  const first = await f.finished(1);
  expect(first.status).toBe("ready");
  expect(first.externalExecution?.binding.capabilities?.resume).toBe(false);
  expect(first.externalExecution?.sessionId).toBeTruthy();
  expect((await f.hub.inspectTicketDetail(f.id)).ticket.handoff?.actions).not.toContain("steer");
  for (const commandId of ["review", "review-again"]) {
    await expect(f.hub.steerTicket({ ...f.review, commandId })).rejects.toMatchObject(unsupported);
  }
  await expect(f.hub.retryTicket(f.id, ctx, "retry")).rejects.toMatchObject(unsupported);
  const after = await f.ticket();
  expect(after.status).toBe("ready");
  expect(after.runEpoch).toBe(1);
  expect(after.delegation?.reworkCount).toBe(0);
  expect(after.latestReport).toEqual(first.latestReport);
  expect(after.finalRelay).toEqual(first.finalRelay);
  expect(after.externalExecution).toEqual(first.externalExecution);
  expect(after.resumePrompt).toBeUndefined();
  expect(after.wakePending).toBeFalsy();
  expect(f.worker.runs.size).toBe(1);
  expect(f.resumed).toEqual([false]);
  expect((await f.hub.inspectTicketDetail(f.id)).ticket.handoff?.stage).toBe("reviewing");
});

it.each([true, false, undefined])("offers changes before apply only for a reachable staged worker (resume=%s)", async resume => {
  const f = await workerFixture(resume);
  const t = await f.finished(1);
  const handoff = ticketHandoff({
    ...t, externalExecution: {
      ...t.externalExecution!, workspaceMode: "staged",
      stagedDiff: { hasChanges: true, added: ["first.txt"], modified: [], deleted: [], conflictFiles: [], unifiedPreview: "", truncated: false },
    },
  });
  expect(handoff?.stage).toBe("staged");
  expect(handoff?.actions).toEqual(expect.arrayContaining(["diff", "apply", "discard"]));
  expect(handoff?.actions.includes("steer")).toBe(resume !== false);
});

it.each([true, undefined])("keeps the original worker session for supported or legacy bindings (resume=%s)", async resume => {
  const f = await workerFixture(resume);
  await f.finished(1);
  expect((await f.hub.inspectTicketDetail(f.id)).ticket.handoff?.actions).toContain("steer");
  await f.hub.steerTicket({ ...f.review, commandId: "review" });
  const revised = await f.finished(2);
  expect(revised.delegation?.reworkCount).toBe(1);
  expect(f.resumed).toEqual([false, true]);
});

it.each(["hold", "admitting"] as const)("rejects undeliverable steering before interrupting or scheduling a fresh session (%s)", async phase => {
  const f = await workerFixture(false, phase);
  const initial = await waitFor(async () => {
    const t = await f.ticket();
    return t.status === "running" && t.externalExecution?.runId && f.resumed.length === 1 ? t : undefined;
  });
  expect(Boolean(initial.externalExecution?.sessionId)).toBe(phase === "hold");
  expect((await f.hub.inspectTicketDetail(f.id)).ticket.handoff?.actions).not.toContain("steer");
  for (const interrupt of [false, true]) {
    await expect(f.hub.steerTicket({ ticketId: f.id, commandId: `active-${interrupt}`, text: "Check this detail", interrupt }))
      .rejects.toMatchObject(unsupported);
  }
  const active = await f.ticket();
  expect(active.resumePrompt).toBeUndefined();
  expect(active.wakePending).toBeFalsy();
  expect(active.externalExecution?.interruptPending).toBeFalsy();
  expect(f.worker.spy.mock.calls.some(([, req]) => req.operation === "cancel")).toBe(false);
  f.finishActive();
  const settled = await f.finished(1);
  expect(settled.status).toBe("ready");
  expect(f.resumed).toEqual([false]);
});

it("still delivers an active worker's supplemental instructions to its resumable session", async () => {
  const f = await workerFixture(true, "hold");
  await waitFor(async () => {
    const t = await f.ticket();
    return t.status === "running" && t.externalExecution?.sessionId;
  });
  await f.hub.steerTicket({ ticketId: f.id, commandId: "active", text: "Check this detail" });
  const t = await f.ticket();
  expect(t.resumePrompt).toContain("Check this detail");
  expect(t.runEpoch).toBe(1);
  expect(f.worker.runs.size).toBe(1);
  f.finishActive();
  await f.finished(2);
  expect(f.resumed).toEqual([false, true]);
});

it("preserves permission responses on the active run without granting a retry", async () => {
  const f = await workerFixture(false, "permission");
  await waitFor(async () => (await f.ticket()).externalExecution?.pendingPermissions?.length);
  await f.hub.respondExternalAgentPermission(f.id, "ask", "deny", 1);
  const responses = f.worker.spy.mock.calls.flatMap(([, req]) => req.operation === "respond" ? [req.choiceId] : []);
  expect(responses).toEqual(["deny"]);
  f.finishActive();
  expect((await f.finished(1)).status).toBe("ready");
  expect(f.resumed).toEqual([false]);
});

it("keeps active legacy remote steering on its original run without creating a member", async () => {
  const { hub } = await createHubFixture({ config: { roles: {} }, fallback: "ok" });
  // Jules is a legacy execution-only client. Seed an in-flight record exactly
  // as it would be read from the older database, not a second dispatch route.
  const id = "old-remote", envId = P.HUB_REMOTE_ENV_ID, runId = "legacy-run";
  const workerConversationId = await hub.harness.commit(async tx => Number((await tx.createConversation({ ownership: { kind: "ownerless" } })).id), ctx);
  const externalExecution = {
    binding: { kind: "google-jules", envId, capabilities: { ...externalCapabilities("google-jules"), resume: false } },
    sessionId: "legacy-session", runId,
  } satisfies P.ExternalTicketExecution;
  await seedKuloTicket(hub, envId, id, { status: "running", workerConversationId, externalExecution, originTopicId: "root", originConversationId: 1 });
  const request = vi.spyOn(hub.remoteAgents, "request").mockImplementation(async req => {
    if (req.operation !== "steer" || req.runId !== runId) throw new Error("Unexpected remote run");
    return { type: "run", run: { id: runId, taskId: id, runEpoch: 1, kind: "google-jules", sessionId: "legacy-session",
      state: "running", text: "", events: [], permissions: [], nextSequence: 1 } };
  });
  await hub.steerTicket({ ticketId: id, commandId: "remote-steer", text: "Check this detail" });
  expect(request.mock.calls.map(([req]) => req)).toEqual([{ operation: "steer", runId, prompt: "Check this detail" }]);
  const live = (await hub.harness.snapshot(KuloStateDoc, ctx))!.tickets[id]!;
  expect(live.runEpoch).toBe(1);
  expect(live.memberExecution).toBeUndefined();
  expect(live.externalExecution?.runId).toBe(runId);
});

it.each(["timeout", "disconnect", "env_restart", "closed"] as const)("does not relaunch a non-resumable worker after terminal uncertainty (%s)", async reason => {
  const f = await workerFixture(false, reason);
  const first = await f.finished(1);
  expect(first.status).toBe("waiting");
  expect(first.waiting?.reason).toBe("user");
  expect(first.activeTaskId).toBeUndefined();
  expect(first.externalExecution?.uncertainReason).toBe(reason);
  expect(first.externalExecution?.sessionId).toBeTruthy();
  const actions = (await f.hub.inspectTicketDetail(f.id)).ticket.handoff?.actions;
  expect(actions).toContain("stop");
  expect(actions).not.toContain("answer");
  expect(actions).not.toContain("steer");
  expect(first.waiting?.detail).toContain("不支持恢复");
  await expect(f.hub.steerTicket({ ticketId: f.id, commandId: "continue", text: "继续" })).rejects.toMatchObject(unsupported);
  await expect(f.hub.retryTicket(f.id, ctx, "retry")).rejects.toMatchObject(unsupported);
  const after = await f.ticket();
  expect(after.runEpoch).toBe(1);
  expect(after.waiting).toEqual(first.waiting);
  expect(after.latestReport).toEqual(first.latestReport);
  expect(after.wakePending).toBeFalsy();
  expect(f.resumed).toEqual([false]);
});
