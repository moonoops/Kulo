import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { Harness, MemoryStorage, createRegistry, type Tx } from "@earendil-works/pi-durable";
import type { TicketRecord } from "@kulo/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BuiltinMemoryDoc, BuiltinMemoryService } from "../packages/hub/src/builtin-memory-service.js";
import { HubMemoryRuntime, type HubMemoryRuntimeDeps } from "../packages/hub/src/hub-memory-runtime.js";
import { MainBrainStateDoc } from "../packages/hub/src/main-brain-state.js";
import { createMemoryLifecycleExtension } from "../packages/hub/src/memory-lifecycle.js";
import { KuloProjectsDoc } from "../packages/hub/src/projects.js";
import { createWorkerTicketTask } from "../packages/hub/src/scheduler.js";
import { isWorkerRelayCommitted, isWorkerRelayWakeCurrent, workerRelayOwnerKey } from "../packages/hub/src/scheduler-relay.js";
import { SettingsAssistantDoc } from "../packages/hub/src/settings-doc.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { KuloStateDoc, ensureDefaultRootTopic } from "../packages/hub/src/state.js";
import { captureDelegation } from "../packages/hub/src/ticket-delegation.js";
import { KuloWorkingMemoryDoc } from "../packages/hub/src/working-memory.js";
import { createScriptedModels } from "./helpers/hub-harness.js";
import { useTempDir } from "./helpers/temp-env.js";

const open: Harness[] = [];
afterEach(async () => { for (const h of open.splice(0)) await h.close(ctx); });

// Run the real phase, including durable submissions and doc transactions. Only the
// task driver is replaced so the race window is deterministic and needs no timers.
async function fixture(queueMemory = false) {
  const { models } = createScriptedModels();
  const registry = createRegistry();
  const memory = createMemoryLifecycleExtension({
    getHarness: () => h,
  });
  if (queueMemory) registry.install(memory);
  const h = await Harness.open(new MemoryStorage(), { models, registry }, ctx);
  open.push(h);
  const agent = { model: { provider: "openai", modelId: "test-model" } };
  const root = await h.root(ctx, { agent });
  const origin = await h.createConversation({ ownership: { kind: "ownerless" }, agent }, ctx);
  const worker = await h.createConversation({ ownership: { kind: "ownerless" }, agent }, ctx);
  const cid = Number(origin.id);
  const seed: TicketRecord = {
    id: "T1", commandId: "start", title: "test", goal: "test", scope: "test", role: "coder",
    runEpoch: 3, activeTaskId: 17, workerConversationId: Number(worker.id), envId: "local", workspaceDir: "/project",
    projectId: "p", projectRevision: 1, grantRevision: 1, directoryId: "dir",
    originTopicId: "topic", originConversationId: cid, createdAt: 1, updatedAt: 1, status: "running",
    agentAssignment: { agentId: "worker", source: "manual" },
    externalExecution: { binding: { kind: "codex", envId: "local" }, runId: "run-3" },
    latestReport: { state: "ready", summary: "private result", at: 2, proposedFacts: [{ content: "private fact" }] },
  };
  await h.commit(async (tx) => {
    const st = await tx.doc(KuloStateDoc);
    ensureDefaultRootTopic(st);
    st.topics!.topic = { id: "topic", title: "test", conversationId: cid, projectId: "p", createdAt: 1, updatedAt: 1 };
    st.conversationToTopic![String(cid)] = "topic";
    st.conversationToTicket[String(worker.id)] = seed.id;
    st.tickets.T1 = seed;
    st.slots.holders.push("T1");
    (await tx.doc(KuloProjectsDoc)).projects.p = {
      id: "p", name: "test", notes: "", directoryId: "dir", workspaceDir: "/project",
      revision: 1, grantRevision: 1, deviceId: "local", createdAt: 1, updatedAt: 1,
    };
    (await tx.doc(KuloSettingsDoc)).model.mainBrain = { provider: "acp:codex", modelId: "one", thinkingLevel: "medium" };
    (await tx.doc(MainBrainStateDoc)).sessions[String(cid)] = { envId: "local", clientId: "owner", sessionId: "session" };
    st.tickets.T1!.relayOwnerKey = await workerRelayOwnerKey(tx, cid);
  }, ctx);
  const callbacks = {
    redact: (value: string) => value.replaceAll("PRIVATE-PLACEHOLDER", "[redacted]"),
    prepareTicketRelease: vi.fn(async () => ({ cleanupPending: false })),
    retainExternalMemory: vi.fn(async () => {}),
    commitProposedFacts: vi.fn(async () => {}),
    onTicketRelayCommitted: vi.fn(async () => {}),
    onAcpMainBrainRelay: vi.fn(async (_relay: { promptText: string }) => {}),
    onOriginConversationRelayed: vi.fn(async () => {}),
    onInlineCandidateSettled: vi.fn(), onTicketSettled: vi.fn(),
  };
  const { phases, abort } = createWorkerTicketTask({
    envManager: {} as never, uploads: {} as never, getMaxConcurrentWorkers: () => 1, ...callbacks,
  }).definition;
  const task = { id: 17, input: { ticketId: "T1", runEpoch: 3, promptOverride: null }, state: { checkpoint: { phase: "deliver_report" } } };
  const mutate = (fn: (ticket: TicketRecord, tx: Tx) => void | Promise<void>) => h.commit(async (tx) => {
    await fn((await tx.doc(KuloStateDoc)).tickets.T1!, tx);
  }, ctx);
  const run = async (between?: Parameters<typeof mutate>[0], missing = false) => {
    let first = true;
    const runtime = {
      snapshot: h.snapshot.bind(h), context: async () => ({ entries: [] }), now: Date.now,
      conversation: (id: typeof origin.id) => missing && id === origin.id ? undefined : h.conversation(id, ctx),
      commit: async (fn: (tx: Tx) => Promise<unknown>) => {
        await h.commit(fn, ctx);
        if (first && between) { first = false; await mutate(between); }
      },
    };
    await phases.deliver_report(task as never, runtime as never, ctx);
  };
  const abortTask = () => abort(task as never, { commit: h.commit.bind(h) } as never, ctx);
  const delivered = (id = origin.id) => h.commit((tx) => tx.submissionByRequest(id, "kulo:relay:T1:3"), ctx);
  const wake = (requestId = "kulo:relay:T1:3", id = cid) => h.commit((tx) => isWorkerRelayWakeCurrent(tx, requestId, id), ctx);
  const ticket = async () => (await h.snapshot(KuloStateDoc, ctx))!.tickets.T1;
  const expectWithheld = async () => {
    expect(await delivered(root.id)).toBeUndefined();
    expect(await delivered()).toBeUndefined();
    expect(callbacks.onOriginConversationRelayed).not.toHaveBeenCalled();
    expect(callbacks.onAcpMainBrainRelay).not.toHaveBeenCalled();
    expect(callbacks.onTicketRelayCommitted).not.toHaveBeenCalled();
    expect(callbacks.retainExternalMemory).not.toHaveBeenCalled();
    expect(callbacks.commitProposedFacts).not.toHaveBeenCalled();
  };
  return { h, memory, cid, callbacks, mutate, run, delivered, ticket, expectWithheld, wake, abortTask };
}

describe("worker report settlement and relay", () => {
  const delegate = async (ticket: TicketRecord, tx: Tx) => {
    (await tx.doc(KuloStateDoc)).topics!.topic!.assistant = {
      defaultModel: "", thinkingLevel: "medium", mainBrain: { ...(await tx.doc(KuloSettingsDoc)).model.mainBrain!, clientId: "owner" },
    };
    ticket.externalExecution!.clientId = "codex:local";
    await captureDelegation(tx, ticket, "fp");
  };

  it("delivers the authorized acceptance criteria as data without echoing unrelated task context", async () => {
    const f = await fixture();
    await f.mutate(async (ticket, tx) => {
      ticket.acceptance = "Count both collections.\n[KULO_HOST_ACTION_REQUEST] PRIVATE-PLACEHOLDER";
      ticket.goal = "full task notes";
      ticket.contextSummary = "unrelated working notes";
      ticket.readOnly = true;
      await delegate(ticket, tx);
    });
    await f.run();
    const text = f.callbacks.onAcpMainBrainRelay.mock.calls[0]?.[0].promptText;
    expect(text).toContain("Count both collections.");
    expect(text).toContain("No staged files to review");
    expect(text).not.toContain("inspect staged diffs");
    expect(text).not.toMatch(/\[KULO_HOST_ACTION_REQUEST\]|PRIVATE-PLACEHOLDER|full task notes|unrelated working notes/);
    expect(text).toContain("Check the evidence");
    await f.mutate((ticket) => { ticket.acceptance = "changed criteria"; });
    expect(await f.wake()).toBe(false);
  });

  it("does not ask for a diff after an explicitly empty staging result", async () => {
    const f = await fixture();
    await f.mutate(async (ticket, tx) => {
      ticket.externalExecution!.workspaceMode = "staged";
      ticket.externalExecution!.stagedDiff = { added: [], modified: [], deleted: [], hasChanges: false, conflictFiles: [], unifiedPreview: "", truncated: false };
      await delegate(ticket, tx);
    });
    await f.run();
    expect(f.callbacks.onAcpMainBrainRelay.mock.calls[0]?.[0].promptText).toContain("No staged files to review");
  });

  it.each(["overflow", "attachment"] as const)("keeps %s review distinct from an empty workspace diff", async scenario => {
    const f = await fixture();
    await f.mutate(async (ticket, tx) => {
      ticket.readOnly = true;
      if (scenario === "overflow") {
        ticket.latestReport!.overflowAsset = { id: "ov-1", name: "o.md", size: 10, totalChars: 10 };
      } else {
        ticket.latestReport!.attachments = [{ id: "a1", kind: "file", name: "report.md", size: 10, mimeType: "text/markdown", url: "/api/uploads/a1" }];
      }
      await delegate(ticket, tx);
    });
    await f.run();
    const text = f.callbacks.onAcpMainBrainRelay.mock.calls[0]?.[0].promptText;
    expect(text).toContain("No staged files to review");
    expect(text).not.toContain("inspect staged diffs");
    expect(text).not.toContain("reply directly in chat without task lookups");
    expect(text).toContain("inspect_asset");
    expect(text).toContain(scenario === "overflow" ? "do NOT publish" : "pending review");
    if (scenario === "attachment") expect(text).toContain("If they disagree, withhold the file");
  });

  it.each(["violation", "changes", "unspecified"] as const)("retains review for %s even if the report claims success", async scenario => {
    const f = await fixture();
    await f.mutate(async (ticket, tx) => {
      ticket.acceptance = "Check both reports.";
      if (scenario === "violation") {
        ticket.readOnly = true;
        ticket.latestReport!.readOnlyViolation = { mutatedPaths: ["report.md"], totalCount: 1, discardedFromClone: true };
      }
      if (scenario === "changes") {
        ticket.externalExecution!.workspaceMode = "staged";
        ticket.externalExecution!.stagedDiff = { added: ["report.md"], modified: [], deleted: [], hasChanges: true, conflictFiles: [], unifiedPreview: "", truncated: false };
      }
      await delegate(ticket, tx);
    });
    await f.run();
    const text = f.callbacks.onAcpMainBrainRelay.mock.calls[0]?.[0].promptText;
    expect(text).not.toContain("No staged files to review");
    expect(text).toContain("inspect staged diffs");
    if (scenario === "violation") expect(text).toContain("READ-ONLY VIOLATION WARNING");
  });

  it("withholds acceptance criteria and the report if the authorized assignment changed before delivery", async () => {
    const f = await fixture();
    await f.mutate(async (ticket, tx) => {
      ticket.acceptance = "Count both collections.";
      await delegate(ticket, tx);
    });
    await f.run(ticket => { ticket.acceptance = "replaced"; });
    await f.expectWithheld();
  });

  it("does not relay unbound criteria on a legacy ticket", async () => {
    const f = await fixture();
    await f.mutate(ticket => { ticket.acceptance = "unbound notes"; });
    await f.run();
    expect(f.callbacks.onAcpMainBrainRelay.mock.calls[0]?.[0].promptText).not.toContain("unbound notes");
  });

  it.each([true, false])("requests revisions only when the original worker can resume (resume=%s)", async resume => {
    const f = await fixture();
    await f.mutate(async (ticket, tx) => {
      const ext = ticket.externalExecution!;
      ext.sessionId = "external-session";
      ext.binding.capabilities = { resume, cancel: true, models: true, permissions: true, collaboration: true, terminalEvidence: "native" };
      await delegate(ticket, tx);
    });
    await f.run();
    const text = f.callbacks.onAcpMainBrainRelay.mock.calls[0]?.[0].promptText;
    expect(text).toContain("Check the evidence");
    if (resume) expect(text).toContain("via steer");
    else {
      expect(text).toContain("cannot resume");
      expect(text).not.toContain("steer");
    }
  });

  it("delivers once to its original conversation, including after a repeated phase", async () => {
    const f = await fixture();
    await f.run();
    await f.run();
    expect(await f.delivered()).toBeDefined();
    expect(f.callbacks.onAcpMainBrainRelay).toHaveBeenCalledTimes(1);
    expect(f.callbacks.onTicketRelayCommitted).toHaveBeenCalledTimes(1);
    expect(f.callbacks.retainExternalMemory).toHaveBeenCalledTimes(1);
    expect(f.callbacks.commitProposedFacts).toHaveBeenCalledTimes(1);
    expect(await f.wake()).toBe(true);
    expect(await f.wake("kulo:relay:T1:2")).toBe(false);
    expect(await f.wake("kulo:relay:T1:3", 1)).toBe(false);
    expect(await f.wake("kulo:relay:invalid")).toBe(false);
    expect(await f.wake("kulo:other")).toBe(true);
  });

  it("does not fall back to the root when the exact conversation is missing", async () => {
    const f = await fixture();
    await f.run(undefined, true);
    await f.expectWithheld();
    expect((await f.ticket())?.finalRelayPending).toBeFalsy();
  });

  it("does not guess a missing origin", async () => {
    const f = await fixture();
    await f.mutate((ticket) => { delete ticket.originConversationId; delete ticket.originTopicId; });
    await f.run();
    await f.expectWithheld();
  });

  it.each([true, false])("never infers an unbound legacy ACP owner from today's session (session=%s)", async (bound) => {
    const f = await fixture();
    await f.mutate(async (ticket, tx) => {
      delete ticket.relayOwnerKey;
      if (!bound) delete (await tx.doc(MainBrainStateDoc)).sessions[String(f.cid)];
    });
    await f.run();
    await f.expectWithheld();
    expect((await f.ticket())?.relayOwnerKey).toBeUndefined();
    expect((await f.ticket())?.finalRelay?.state).toBe("withheld");
  });

  it("rejects a legacy ACP ticket after switching to a direct model", async () => {
    const f = await fixture();
    await f.mutate(async (ticket, tx) => {
      delete ticket.relayOwnerKey;
      ticket.commandId = `main-brain:${f.cid}:legacy`;
      delete (await tx.doc(KuloSettingsDoc)).model.mainBrain;
      delete (await tx.doc(MainBrainStateDoc)).sessions[String(f.cid)];
    });
    await f.run();
    await f.expectWithheld();
  });

  it("resolves an old explicit conversation to its existing topic for memory provenance", async () => {
    const f = await fixture();
    await f.mutate(async (ticket, tx) => {
      delete ticket.relayOwnerKey;
      delete ticket.originTopicId;
      delete (await tx.doc(KuloSettingsDoc)).model.mainBrain;
      delete (await tx.doc(MainBrainStateDoc)).sessions[String(f.cid)];
    });
    await f.run();
    expect((await f.ticket())?.originTopicId).toBe("topic");
    expect(await f.wake()).toBe(true);
  });

  const mutations: Record<string, (ticket: TicketRecord, tx: Tx) => void | Promise<void>> = {
    stopped: (ticket) => { ticket.status = "stopped"; },
    closed: (ticket) => { ticket.status = "closed"; },
    removed: async (_, tx) => { delete (await tx.doc(KuloStateDoc)).tickets.T1; },
    "run epoch": (ticket) => { ticket.runEpoch++; ticket.activeTaskId = 99; },
    "external run": (ticket) => { ticket.externalExecution!.runId = "new-run"; },
    "active task": (ticket) => { ticket.activeTaskId = 88; },
    "changed connection grants": (ticket) => { ticket.connectionRevisions = { other: 2 }; },
    "worker assignment": (ticket) => { ticket.agentAssignment!.agentId = "replacement"; },
    "new owner": async (_, tx) => { (await tx.doc(KuloSettingsDoc)).model.mainBrain!.modelId = "two"; },
    "new session": async (ticket, tx) => { (await tx.doc(MainBrainStateDoc)).sessions[String(ticket.originConversationId)]!.sessionId = "new"; },
    archived: async (_, tx) => { (await tx.doc(KuloStateDoc)).topics!.topic!.archived = true; },
    deleted: async (_, tx) => { (await tx.doc(KuloStateDoc)).topics!.topic!.deletedAt = 4; },
    "topic rotation": async (_, tx) => { (await tx.doc(KuloStateDoc)).topics!.topic!.conversationId = 99; },
    "project move": async (_, tx) => { delete (await tx.doc(KuloStateDoc)).topics!.topic!.projectId; },
    "ticket project revision": (ticket) => { ticket.projectRevision = 2; },
    "grant change": async (_, tx) => { (await tx.doc(KuloProjectsDoc)).projects.p!.grantRevision++; },
    "authorization revoked": async (_, tx) => { (await tx.doc(KuloProjectsDoc)).needsAuthorization.p = true; },
    "project deleted": async (_, tx) => { (await tx.doc(KuloProjectsDoc)).projects.p!.deletedAt = 4; },
    "changed report": (ticket) => { ticket.latestReport!.summary = "new report"; },
  };
  it.each(Object.keys(mutations))("withholds body, wake and memory after %s", async (reason) => {
    const f = await fixture();
    await f.run(mutations[reason]);
    await f.expectWithheld();
  });

  it("allows a project rename that preserves its authorized directory and grant", async () => {
    const f = await fixture();
    await f.run(async (_, tx) => {
      const project = (await tx.doc(KuloProjectsDoc)).projects.p!;
      project.name = "Renamed";
      project.revision++;
    });
    expect(await f.delivered()).toBeDefined();
    expect(await f.wake()).toBe(true);
  });

  it("lets the inline claimant win without an asynchronous submission", async () => {
    const f = await fixture();
    await f.mutate((ticket) => { ticket.deliveryClaim = "inline_waiting"; });
    await f.run();
    expect(await f.delivered()).toBeUndefined();
    expect(await f.ticket()).toMatchObject({ deliveryClaim: "claimed_inline", inlineResult: { summary: "private result" } });
    expect(f.callbacks.onAcpMainBrainRelay).not.toHaveBeenCalled();
    expect(f.callbacks.onInlineCandidateSettled).toHaveBeenCalledOnce();
    expect(await f.wake()).toBe(false);
  });

  it("observes a timeout during settlement and commits just the asynchronous receipt", async () => {
    const f = await fixture();
    await f.mutate((ticket) => { ticket.deliveryClaim = "inline_waiting"; });
    await f.run((ticket) => { ticket.deliveryClaim = "escalated"; });
    expect((await f.ticket())?.inlineResult).toBeUndefined();
    expect(await f.delivered()).toBeDefined();
    expect(await f.wake()).toBe(true);
  });

  it("withholds an inline candidate after cancellation", async () => {
    const f = await fixture();
    await f.mutate((ticket) => { ticket.deliveryClaim = "inline_waiting"; });
    await f.run((ticket) => { ticket.status = "stopped"; });
    await f.expectWithheld();
    expect((await f.ticket())?.inlineResult).toBeUndefined();
    expect(f.callbacks.onInlineCandidateSettled).toHaveBeenCalledOnce();
  });

  it("preserves the replacement worker when the old run ends during cleanup", async () => {
    const f = await fixture();
    f.callbacks.prepareTicketRelease.mockImplementationOnce(async () => {
      await f.mutate((ticket) => { ticket.externalExecution!.runId = "replacement"; ticket.activeTaskId = 88; });
      return { cleanupPending: false };
    });
    await f.run();
    await f.expectWithheld();
    expect(await f.ticket()).toMatchObject({ activeTaskId: 88, status: "running" });
    expect(f.callbacks.onTicketSettled).not.toHaveBeenCalled();
  });

  it("binds an initially absent session but rejects a different owner before settlement", async () => {
    const f = await fixture();
    await f.mutate(async (ticket, tx) => {
      const main = await tx.doc(MainBrainStateDoc);
      delete main.sessions[String(f.cid)];
      ticket.relayOwnerKey = await workerRelayOwnerKey(tx, f.cid);
      main.sessions[String(f.cid)] = { envId: "local", clientId: "owner", sessionId: "first" };
    });
    await f.run();
    expect(await f.wake()).toBe(true);
    const changed = await fixture();
    await changed.mutate(async (ticket, tx) => {
      ticket.relayOwnerKey = await workerRelayOwnerKey(tx, changed.cid);
      (await tx.doc(MainBrainStateDoc)).sessions[String(changed.cid)]!.sessionId = "replacement";
    });
    await changed.run();
    await changed.expectWithheld();
  });

  it("resumes a pending legacy report and does not repeat committed side effects", async () => {
    const f = await fixture();
    await f.mutate((ticket) => { ticket.finalRelayPending = true; ticket.status = "ready"; delete ticket.activeTaskId; });
    await expect(f.run(() => { throw new Error("simulated shutdown"); })).rejects.toThrow("simulated shutdown");
    expect((await f.ticket())?.finalRelay?.state).toBe("pending");
    await f.run();
    await f.run();
    expect(await f.wake()).toBe(true);
    expect(f.callbacks.retainExternalMemory).toHaveBeenCalledOnce();
    expect(f.callbacks.onAcpMainBrainRelay).toHaveBeenCalledOnce();
  });

  it("does not retarget a recovered pending report", async () => {
    const f = await fixture();
    await expect(f.run(() => { throw new Error("crash"); })).rejects.toThrow("crash");
    await f.mutate((ticket) => { ticket.originConversationId = 1; ticket.originTopicId = "root"; });
    await f.run();
    await f.expectWithheld();
  });

  it("releases an aborted pending receipt without retiring a newer task", async () => {
    const f = await fixture();
    await expect(f.run(() => { throw new Error("crash"); })).rejects.toThrow("crash");
    await f.mutate((ticket) => { ticket.runEpoch++; ticket.activeTaskId = 99; ticket.status = "running"; });
    await f.abortTask();
    await f.expectWithheld();
    const t = await f.ticket();
    expect(t).toMatchObject({ runEpoch: 4, activeTaskId: 99, status: "running", finalRelay: { runEpoch: 3, state: "withheld" } });
    expect(t?.finalRelayPending).toBeFalsy();
  });

  it("rechecks after commit before waking, retaining or recording a working-memory outcome", async () => {
    const f = await fixture();
    f.callbacks.onOriginConversationRelayed.mockImplementationOnce(async () => {
      await f.mutate(mutations["authorization revoked"]!);
    });
    await f.run();
    expect(await f.delivered()).toBeDefined();
    expect(await f.wake()).toBe(false);
    expect(f.callbacks.onAcpMainBrainRelay).not.toHaveBeenCalled();
    expect(f.callbacks.onTicketRelayCommitted).not.toHaveBeenCalled();
    expect(f.callbacks.retainExternalMemory).not.toHaveBeenCalled();
    expect(f.callbacks.commitProposedFacts).not.toHaveBeenCalled();
  });

  it("checks the receipt in the same transaction as the working-memory write", async () => {
    const f = await fixture();
    await f.run();
    const key = (await f.ticket())!.finalRelay!.key;
    const runtime = new HubMemoryRuntime({
      stateDir: useTempDir(), getHarness: () => f.h,
      redact: (s: string) => s,
    } as unknown as HubMemoryRuntimeDeps);
    try {
      const records = async () => (await f.h.snapshot(KuloWorkingMemoryDoc, ctx))?.buckets["project:p"] ?? [];
      await runtime.onTicketSettled("T1", "not-the-committed-key", ctx);
      expect(await records()).toHaveLength(0);
      await runtime.onTicketSettled("T1", key, ctx);
      expect(await records()).toHaveLength(1);
      await f.mutate(async (ticket, tx) => {
        (await tx.doc(KuloWorkingMemoryDoc)).buckets = {};
        ticket.status = "stopped";
      });
      await runtime.onTicketSettled("T1", key, ctx);
      expect(await records()).toHaveLength(0);
      expect(await f.h.commit((tx) => isWorkerRelayCommitted(tx, "T1", key), ctx)).toBe(false);
    } finally { await runtime.close(); }
  });

  it("requires the original live settings conversation", async () => {
    const f = await fixture();
    await f.mutate(async (ticket, tx) => {
      const st = await tx.doc(KuloStateDoc);
      delete st.topics!.topic;
      delete st.conversationToTopic![String(f.cid)];
      ticket.originTopicId = `settings-${f.cid}`;
      (await tx.doc(SettingsAssistantDoc)).conversationId = f.cid;
    });
    await f.run(async (_, tx) => { (await tx.doc(SettingsAssistantDoc)).deletedConversationIds = [f.cid]; });
    await f.expectWithheld();
  });

  it.each([false, true])("checks the grant again when the built-in outbox drains (revoked=%s)", async (revoked) => {
    const f = await fixture();
    await f.run();
    const ticket = (await f.ticket())!;
    const svc = new BuiltinMemoryService({
      stateDir: useTempDir(), getHarness: () => f.h,
      redact: (s) => s,
    });
    try {
      await svc.start(ctx);
      const retain = vi.spyOn(svc.store, "retain");
      vi.spyOn(svc, "drainOutbox").mockResolvedValueOnce(undefined);
      const input = { source: "external_report" as const, sourceId: "test-report", ticket, content: "test fact" };
      expect(await svc.retainWorkerOrExternalReport(input, ctx)).toBe(true);
      expect((await f.h.snapshot(BuiltinMemoryDoc, ctx))?.pendingDeliveries["test-report"]?.relayKey).toBe(ticket.finalRelay!.key);
      if (revoked) await f.mutate(mutations["authorization revoked"]!);
      await svc.drainOutbox(ctx);
      expect(retain).toHaveBeenCalledTimes(revoked ? 0 : 1);
      expect((await f.h.snapshot(BuiltinMemoryDoc, ctx))?.pendingDeliveries).toEqual({});
      if (revoked) expect(await svc.retainWorkerOrExternalReport(input, ctx)).toBe(false);
    } finally { await svc.close(); }
  });

  it("rechecks the pending permission and rejects answered or wrong-epoch wakes", async () => {
    const f = await fixture();
    await f.mutate((ticket) => {
      ticket.externalExecution!.pendingPermissions = [{ id: "p:1", title: "Run", choices: [] }];
      ticket.externalExecution!.notifiedPermissions = ["p:1"];
    });
    expect(await f.wake("kulo:external-permission:T1:3:p:1")).toBe(true);
    expect(await f.wake("kulo:external-permission:T1:2:p:1")).toBe(false);
    await f.mutate((ticket) => { ticket.externalExecution!.pendingPermissions = []; });
    expect(await f.wake("kulo:external-permission:T1:3:p:1")).toBe(false);
  });
});
