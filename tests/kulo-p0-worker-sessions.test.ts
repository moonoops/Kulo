import { describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import type { ExternalAgentRequest, TicketRecord } from "@kulo/protocol";
import { KuloProjectsDoc } from "../packages/hub/src/projects.js";
import type { WorkerTicketTaskDependencies } from "../packages/hub/src/scheduler.js";
import { pollExternalWorkerRun, startExternalWorkerRun } from "../packages/hub/src/scheduler-external-settle.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { BuiltinMemoryDoc } from "../packages/hub/src/summary-source-doc.js";
import { TicketExternalRuntime } from "../packages/hub/src/ticket-reconciler.js";
import { createScriptedModels } from "./helpers/hub-harness.js";

type Run = Extract<ExternalAgentRequest, { operation: "run" }>;
async function fixture(cleanup: (fn: () => Promise<void>) => void, project = true) {
  const { models } = createScriptedModels();
  const h = await Harness.open(new MemoryStorage(), { models, registry: createRegistry() }, ctx);
  cleanup(() => h.close(ctx));
  const calls: Run[] = [];
  const summary = vi.fn(async () => "scoped summary");
  const materialize = vi.fn(async () => []);
  const deps = {
    envManager: {
      localEnvId: "mac", getEnvDescriptor: () => ({ capabilities: [], rootDir: "/root" }),
      requestExternalAgent: async (_env: string, req: Run) => {
        calls.push(req);
        return { type: "run", run: {
          id: req.requestId, taskId: req.taskId, runEpoch: req.runEpoch, kind: req.binding.kind,
          sessionId: req.sessionId ?? "clean-" + req.runEpoch, state: "running", events: [], permissions: [], text: "", nextSequence: 1,
        } };
      },
    },
    getLivingSummary: summary, materializeExternalAttachments: materialize,
  };
  const ticket: TicketRecord = {
    id: "T1", commandId: "one", title: "review", goal: "read the checklist", scope: "read only", role: "reader",
    status: "running", readOnly: true, envId: "mac", workerConversationId: 20, workspaceDir: "/data",
    ...(project && { projectId: "p", projectRevision: 1, grantRevision: 1, directoryId: "grant" }),
    externalExecution: { binding: { kind: "codex", envId: "mac" }, sessionId: "pre-upgrade", workspaceMode: "read_only" },
    runEpoch: 2, createdAt: 1, updatedAt: 1,
  };
  await h.commit(async (tx) => {
    (await tx.doc(KuloStateDoc)).tickets.T1 = ticket;
    (await tx.doc(KuloProjectsDoc)).projects.p = {
      id: "p", name: "p", notes: "", deviceId: "mac", directoryId: "grant", workspaceDir: "/data",
      revision: 1, grantRevision: 1, createdAt: 1, updatedAt: 1,
    };
  }, ctx);
  const runtime = { now: Date.now, snapshot: h.snapshot.bind(h), commit: h.commit.bind(h) };
  const launch = async (epoch: number, hooks?: Pick<WorkerTicketTaskDependencies, "resolveEnabledMcpTools" | "outputBoundary">) => {
    await h.commit(async (tx) => {
      (await tx.doc(KuloStateDoc)).tickets.T1!.runEpoch = epoch;
    }, ctx);
    const live = (await h.snapshot(KuloStateDoc, ctx))!.tickets.T1!;
    await startExternalWorkerRun({ ...deps, ...hooks } as never, live, {
      ticketId: "T1", runEpoch: epoch, attachmentIds: ["attachment"], promptOverride: "check the result",
    }, runtime as never, ctx);
  };
  const revoke = () => h.commit(async (tx) => { (await tx.doc(KuloProjectsDoc)).needsAuthorization.p = true; }, ctx);
  return { calls, summary, materialize, launch, revoke, h };
}

describe("P0 worker session grants", () => {
  it("rechecks a custom member disabled after admission but before the external run leaves the Hub", async ({ onTestFinished }) => {
    const { calls, launch, h } = await fixture(onTestFinished, false);
    await h.commit(async tx => {
      const st = await tx.doc(KuloStateDoc);
      st.workspaceAgents = { reader: { id: "reader", name: "Reader", topicId: "direct", revision: 1, instructions: "", memory: "" } };
      st.topics = {
        root: { id: "root", conversationId: 1, title: "Kulo", createdAt: 1, updatedAt: 1 },
        direct: { id: "direct", conversationId: 2, title: "Reader", createdAt: 1, updatedAt: 1,
          collaboration: { kind: "direct", members: ["reader"], revision: 1 } },
      };
      st.conversationToTopic = { 1: "root", 2: "direct" };
      const ticket = st.tickets.T1!;
      ticket.originTopicId = "root";
      ticket.originConversationId = 1;
      ticket.memberExecution = { version: 1, memberId: "reader", authorId: "kulo", name: "Reader", mode: "delegated",
        scope: "private", grantKey: "reader", instructions: "", assistant: { defaultModel: "", thinkingLevel: "off" } };
    }, ctx);
    const boundary = vi.fn(async (_ticket, phase) => {
      if (phase === "begin") await h.commit(async tx => { (await tx.doc(KuloStateDoc)).workspaceAgents!.reader!.enabled = false; }, ctx);
    });
    await launch(2, { resolveEnabledMcpTools: async () => ["kulo_tool_output_read"], outputBoundary: boundary });
    expect(boundary.mock.calls.map(([, phase]) => phase)).toEqual(["begin", "discard"]);
    expect(calls).toHaveLength(0);
    const ticket = (await h.snapshot(KuloStateDoc, ctx))!.tickets.T1!;
    expect(ticket.externalExecution?.runId).toBeUndefined();
    expect(ticket).toMatchObject({
      latestReport: { state: "blocked" }, waiting: { reason: "user" },
    });
  });

  it("does not resume a worker after a memory clear and rejects obsolete prepared context", async ({ onTestFinished }) => {
    const { h, calls, launch, summary } = await fixture(onTestFinished);
    await launch(2);
    const clear = () => h.commit(async (tx) => { (await tx.doc(BuiltinMemoryDoc)).clearTargetEpoch++; }, ctx);
    await clear();
    await launch(3);
    expect(calls[1]?.sessionId).toBeUndefined();
    await launch(4);
    expect(calls[2]?.sessionId).toBe("clean-3");
    summary.mockImplementationOnce(async () => { await clear(); return "obsolete"; });
    await launch(5);
    expect(calls).toHaveLength(3);
    expect((await h.snapshot(KuloStateDoc, ctx))?.tickets.T1?.latestReport?.state).toBe("blocked");
  });

  it("does not save or acknowledge an offline report if the directory is revoked during the file read", async ({ onTestFinished }) => {
    const { h, launch, revoke } = await fixture(onTestFinished);
    await launch(2);
    const t = (await h.snapshot(KuloStateDoc, ctx))!.tickets.T1!;
    const saveUpload = vi.fn();
    const requestExternalAgent = vi.fn(async () => { await revoke(); return { type: "report_file", offset: 0, data: "YWJj" }; });
    const external = new TicketExternalRuntime({
      harness: h, uploads: { saveUpload }, envManager: { requestExternalAgent },
    } as never);
    const report = {
      reportId: "offline", state: "ready" as const, summary: "obsolete", at: 1,
      files: [{ originalPath: "/data/a", snapshotPath: "/snapshots/a", size: 3,
        sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad" }],
    };
    await expect(external.consumePendingReports(t, [report], ctx)).rejects.toThrow("权限已变更");
    expect(await external.consumePendingReports(t, [report], ctx)).toEqual([]);
    expect(requestExternalAgent).toHaveBeenCalledOnce();
    expect(requestExternalAgent).toHaveBeenCalledWith("mac", {
      operation: "read_report_file", runId: t.externalExecution!.runId, taskId: t.id, runEpoch: t.runEpoch,
      reportId: "offline", fileIndex: 0, offset: 0,
    }, ctx.abortSignal);
    expect(saveUpload).not.toHaveBeenCalled();
    const live = (await h.snapshot(KuloStateDoc, ctx))!.tickets.T1!;
    expect(live.externalExecution?.consumedPendingReportIds).toBeUndefined();
    expect(live.latestReport).toBeUndefined();
  });

  for (const change of ["revoke", "replace", "reject"]) it("checks the live grant and run after inspect (" + change + ")", async ({ onTestFinished }) => {
    const { h, revoke, launch, calls } = await fixture(onTestFinished);
    await launch(2);
    const runId = calls[0]!.requestId;
    const consume = vi.fn(async () => []);
    const requests: string[] = [];
    const deps = {
      consumeExternalPendingReports: consume,
      envManager: {
        localEnvId: "mac", getEnvDescriptor: () => ({ online: true, capabilities: [] }),
        requestExternalAgent: async (_id: string, req: ExternalAgentRequest) => {
          requests.push(req.operation);
          if (change === "replace") await h.commit(async (tx) => {
            (await tx.doc(KuloStateDoc)).tickets.T1!.externalExecution!.runId = "replacement";
          }, ctx);
          else await revoke();
          if (change === "reject") throw new Error("obsolete-worker-error");
          return { type: "run", run: {
            id: runId, kind: "codex", taskId: "T1", runEpoch: 2, sessionId: "obsolete-worker-session", state: "waiting",
            events: [], pendingReports: [{ reportId: "old" }], text: "obsolete-worker-text", nextSequence: 2,
            permissions: [{ id: "p", title: "think", toolKind: "think", choices: [{ id: "yes", kind: "allow_once" }] }],
          } };
        },
      },
    };
    await pollExternalWorkerRun(deps as never, { ticketId: "T1", runEpoch: 2, promptOverride: null }, 0, {
      now: Date.now, snapshot: h.snapshot.bind(h), commit: h.commit.bind(h),
    } as never, ctx);
    expect(consume).not.toHaveBeenCalled();
    expect(requests).toEqual(["inspect"]);
    const ticket = (await h.snapshot(KuloStateDoc, ctx))!.tickets.T1!;
    expect(JSON.stringify(ticket)).not.toContain("obsolete-worker-");
    if (change !== "replace") expect(ticket.latestReport?.state).toBe("blocked");
  });

  it("starts fresh for legacy sessions, resumes the scoped one and rotates on reauthorization", async ({ onTestFinished }) => {
    const { calls, launch, h } = await fixture(onTestFinished);
    await launch(2);
    expect(calls[0]?.sessionId).toBeUndefined();
    expect(calls[0]?.prompt).toContain("check the result");
    expect(calls[0]?.prompt).toContain("scoped summary");
    await launch(3);
    expect(calls[1]?.sessionId).toBe("clean-2");
    expect(calls[1]?.livingSummary).toBe("scoped summary");
    await h.commit(async (tx) => {
      (await tx.doc(KuloProjectsDoc)).projects.p!.grantRevision++;
      (await tx.doc(KuloStateDoc)).tickets.T1!.grantRevision = 2;
    }, ctx);
    await launch(4);
    expect(calls).toHaveLength(3);
    expect(calls[2]?.sessionId).toBeUndefined();
  });

  it("never reads global memory when starting or resuming an unbound worker", async ({ onTestFinished }) => {
    const { calls, launch, summary } = await fixture(onTestFinished, false);
    await launch(2);
    await launch(3);
    expect(summary).not.toHaveBeenCalled();
    expect(calls[1]?.sessionId).toBe("clean-2");
    expect(JSON.stringify(calls)).not.toContain("scoped summary");
  });

  it("rejects a revoked grant before any attachment or memory read", async ({ onTestFinished }) => {
    const { calls, revoke, launch, materialize, summary } = await fixture(onTestFinished);
    await revoke();
    await launch(2);
    expect(materialize).not.toHaveBeenCalled();
    expect(summary).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });

  it("checks for revocation while preparing the worker prompt", async ({ onTestFinished }) => {
    const { calls, revoke, launch, summary } = await fixture(onTestFinished);
    summary.mockImplementationOnce(async () => { await revoke(); return "obsolete"; });
    await launch(2);
    expect(summary).toHaveBeenCalledOnce();
    expect(calls).toHaveLength(0);
  });
});
