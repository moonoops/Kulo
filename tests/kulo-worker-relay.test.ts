import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { AssistantEntry, Harness, InboxDoc, LiveDoc, MemoryStorage, createRegistry, type Tx } from "@earendil-works/pi-durable";
import type { EnvNodeDescriptor, ExternalAgentRequest, TicketRecord } from "@kulo/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { prepareAttachmentPublication } from "../packages/hub/src/attachment-delivery.js";
import { historyAccess, historyView, updateHistoryBoundary } from "../packages/hub/src/authorized-history-access.js";
import { publicationWindow } from "../packages/hub/src/authorized-history-facts.js";
import { asRecord } from "../packages/hub/src/core/validation.js";
import { KuloUserEntry } from "../packages/hub/src/chat-submissions.js";
import { deliveryRelay, reviewSource } from "../packages/hub/src/delivery-observation.js";
import { sha256 } from "../packages/hub/src/capability-helpers.js";
import { KuloUploadStore } from "../packages/hub/src/uploads.js";
import { BuiltinMemoryDoc, BuiltinMemoryService } from "../packages/hub/src/builtin-memory-service.js";
import { HubMemoryRuntime, type HubMemoryRuntimeDeps } from "../packages/hub/src/hub-memory-runtime.js";
import { MainBrainAcpRunner } from "../packages/hub/src/main-brain-acp-runner.js";
import type { AcpMainBrainRelayDispatch } from "../packages/hub/src/chat-control.js";
import { MainBrainStateDoc } from "../packages/hub/src/main-brain-state.js";
import { createMemoryLifecycleExtension } from "../packages/hub/src/memory-lifecycle.js";
import { KuloProjectsDoc } from "../packages/hub/src/projects.js";
import { createWorkerTicketTask } from "../packages/hub/src/scheduler.js";
import { claimAutomaticRework, isWorkerRelayCommitted, isWorkerRelayWakeCurrent, workerRelayOwnerKey } from "../packages/hub/src/scheduler-relay.js";
import { SettingsAssistantDoc } from "../packages/hub/src/settings-doc.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { KuloStateDoc, ensureDefaultRootTopic } from "../packages/hub/src/state.js";
import { captureDelegation } from "../packages/hub/src/ticket-delegation.js";
import { KuloWorkingMemoryDoc } from "../packages/hub/src/working-memory.js";
import { createScriptedModels } from "./helpers/hub-harness.js";
import { createGate, useTempDir, waitFor } from "./helpers/temp-env.js";

const open: Harness[] = [];
afterEach(async () => { for (const h of open.splice(0)) await h.close(ctx); });

// Run the real phase, including durable submissions and doc transactions. Only the
// task driver is replaced so the race window is deterministic and needs no timers.
async function fixture(queueMemory = false, onRoot = false) {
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
  const origin = onRoot ? root : await h.createConversation({ ownership: { kind: "ownerless" }, agent }, ctx);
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
  if (onRoot) {
    seed.originTopicId = "root";
    delete seed.projectId;
    delete seed.directoryId;
    delete seed.projectRevision;
    delete seed.grantRevision;
  }
  await h.commit(async (tx) => {
    const st = await tx.doc(KuloStateDoc);
    ensureDefaultRootTopic(st);
    if (onRoot) await updateHistoryBoundary(tx, await tx.doc(BuiltinMemoryDoc), true);
    else {
      st.topics!.topic = { id: "topic", title: "test", conversationId: cid, projectId: "p", createdAt: 1, updatedAt: 1 };
      st.conversationToTopic![String(cid)] = "topic";
    }
    st.conversationToTicket[String(worker.id)] = seed.id;
    st.tickets.T1 = seed;
    st.slots.holders.push("T1");
    (await tx.doc(KuloProjectsDoc)).projects.p = {
      id: "p", name: "test", notes: "", directoryId: "dir", workspaceDir: "/project",
      revision: 1, grantRevision: 1, deviceId: "local", createdAt: 1, updatedAt: 1,
    };
    (await tx.doc(KuloSettingsDoc)).model.mainBrain = { provider: "acp:antigravity", modelId: "one", thinkingLevel: "medium" };
    (await tx.doc(MainBrainStateDoc)).sessions[String(cid)] = { envId: "local", clientId: "owner", sessionId: "session" };
    st.tickets.T1!.relayOwnerKey = await workerRelayOwnerKey(tx, cid);
  }, ctx);
  const callbacks = {
    redact: (value: string) => value.replaceAll("PRIVATE-PLACEHOLDER", "[redacted]"),
    prepareTicketRelease: vi.fn(async () => ({ cleanupPending: false })),
    retainExternalMemory: vi.fn(async () => {}),
    commitProposedFacts: vi.fn(async () => {}),
    onTicketRelayCommitted: vi.fn(async () => {}),
    onAcpMainBrainRelay: vi.fn(async (_relay: AcpMainBrainRelayDispatch) => {}),
    onOriginConversationRelayed: vi.fn(async () => {}),
    canReceiveInline: vi.fn(() => false),
    onInlineCandidateSettled: vi.fn(), onTicketSettled: vi.fn(),
  };
  const { phases, abort } = createWorkerTicketTask({
    envManager: {} as never, uploads: {} as never, getMaxConcurrentWorkers: () => 1, ...callbacks,
  }).definition;
  const task = { id: 17, input: { ticketId: "T1", runEpoch: 3, promptOverride: null }, state: { checkpoint: { phase: "deliver_report" } } };
  const mutate = (fn: (ticket: TicketRecord, tx: Tx) => void | Promise<void>) => h.commit(async (tx) => {
    await fn((await tx.doc(KuloStateDoc)).tickets.T1!, tx);
  }, ctx);
  const add = async (id: string, index: number, changes: Partial<TicketRecord> = {}) => {
    const worker = await h.createConversation({ ownership: { kind: "ownerless" }, agent }, ctx);
    await mutate(async (_, tx) => {
      const st = await tx.doc(KuloStateDoc);
      st.tickets[id] = { ...structuredClone(seed), id, commandId: id, activeTaskId: 17 + index,
        relayOwnerKey: await workerRelayOwnerKey(tx, cid), workerConversationId: Number(worker.id),
        latestReport: { state: "ready", summary: "result-" + id, at: 1 }, ...changes };
      st.conversationToTicket[String(worker.id)] = id;
    });
  };
  const workerEntries: Record<string, unknown[]> = {};
  const run = async (between?: Parameters<typeof mutate>[0], missing = false, id = "T1", index = 0, now = Date.now()) => {
    let first = true;
    let sleepUntil: number | undefined;
    const runtime = {
      snapshot: h.snapshot.bind(h), context: async () => ({ entries: workerEntries[id] ?? [] }), now: () => now,
      conversation: (id: typeof origin.id) => missing && id === origin.id ? undefined : h.conversation(id, ctx),
      commit: async (fn: (tx: Tx) => Promise<unknown>) => {
        const result = await h.commit(fn, ctx) as { status?: string; until?: number } | undefined;
        if (result?.status === "sleeping") sleepUntil = result.until;
        if (first && between) { first = false; await mutate(between); }
      },
    };
    await phases.deliver_report({ ...task, id: 17 + index, input: { ...task.input, ticketId: id } } as never, runtime as never, ctx);
    return sleepUntil;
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
  const at = (index: number, now: number) => run(undefined, false, "T" + (index + 1), index, now);
  return { h, memory, cid, root, callbacks, mutate, run, delivered, ticket, expectWithheld, wake, abortTask, add, at, origin, workerEntries };
}

describe("worker relay arrival boundaries", () => {
  it("admits built-in reports only as follow-ups without disturbing the active API generation", async () => {
    const f = await fixture();
    await f.mutate(async (ticket, tx) => {
      delete (await tx.doc(KuloSettingsDoc)).model.mainBrain;
      ticket.relayOwnerKey = await workerRelayOwnerKey(tx, f.cid);
      await f.origin.admit(tx, { type: "input", requestId: "foreground", content: "foreground" });
    });
    const run = (await f.h.snapshot(LiveDoc, f.origin.id, ctx))?.run;
    expect(run).toBeDefined();
    await f.at(0, 100);
    expect((await f.h.snapshot(LiveDoc, f.origin.id, ctx))?.run).toEqual(run);
    expect((await f.h.snapshot(InboxDoc, f.origin.id, ctx))?.items).toMatchObject([
      { mode: "followUp", entry: { kind: "kulo.worker_relay" } },
    ]);
    expect(f.callbacks.onAcpMainBrainRelay).not.toHaveBeenCalled();
  });

  it.each([["antigravity", false], ["pi", false], ["pi", true]] as const)("queues a real %s runner relay behind a streaming turn (root %s)", async (kind, onRoot) => {
    const f = await fixture(false, onRoot);
    if (onRoot) {
      const request = await f.origin.submit({ type: "write", entry: {
        kind: KuloUserEntry.kind, data: { kuloContentVersion: 1, text: "检查报告", attachments: [], projectScope: null, createdAt: 100 },
      } }, ctx);
      const source = (await request.status(ctx)).entry!;
      await f.mutate(t => {
        t.agentAssignment!.sourceEntryId = +source;
        t.latestReport!.attachments = [new KuloUploadStore(useTempDir()).saveUpload({
          name: "report.csv", mimeType: "text/csv", bytes: Buffer.from("x,1"), ownerId: `agent:${f.cid}`,
        })];
      });
    }
    const provider = `acp:${kind}` as const, modelId = kind === "pi" ? "test/model" : "model";
    const mainBrain = { provider, modelId, thinkingLevel: "medium" as const };
    await f.mutate(async (ticket, tx) => {
      (await tx.doc(KuloSettingsDoc)).model.mainBrain = mainBrain;
      delete (await tx.doc(MainBrainStateDoc)).sessions[String(f.cid)];
      ticket.relayOwnerKey = await workerRelayOwnerKey(tx, f.cid);
    });
    const env: EnvNodeDescriptor = { id: "local", name: "test", kind: "local", executionKind: "pi-env",
      online: true, connectedAt: 1, lastSeenAt: 1,
      platform: process.platform, arch: process.arch, rootDir: "/tmp", capabilities: ["external-agents"] };
    const gate = createGate(), prompts: string[] = [], interruptions: string[] = [];
    let active: Extract<ExternalAgentRequest, { operation: "run" }> | undefined;
    const runner = new MainBrainAcpRunner({
      harness: f.h, pollIntervalMs: 5, onLiveChange: () => {},
      envManager: {
        localEnvId: env.id, getEnvDescriptor: () => env, listEnvs: () => [env],
        requestExternalAgent: async (_, r) => {
          if (r.operation === "run") { active = r; prompts.push(r.prompt); }
          else if (r.operation === "inspect") await gate.promise;
          else interruptions.push(r.operation);
          const running = r.operation === "run" && prompts.length === 1;
          return { type: "run", run: { kind, taskId: active!.taskId, runEpoch: active!.runEpoch,
            id: active!.requestId, state: running ? "running" : "completed", text: running ? "partial" : "done",
            events: [], permissions: [], nextSequence: running ? 1 : 2 } };
        },
      },
      getSettings: () => ({
        model: { mainBrain, defaultModel: "" },
        externalClients: { test: { id: "test", kind, envId: env.id, executable: process.execPath,
          verifiedAt: 1, updatedAt: 1, models: [{ id: modelId, name: modelId, isDefault: true }] } },
      }),
    });
    let followUp: Promise<void> | undefined;
    f.callbacks.onAcpMainBrainRelay.mockImplementation(async relay => { followUp = (await runner.enqueueRelay(relay))?.done; });
    try {
      const turn = runner.enqueueTurn({ topicId: onRoot ? "root" : "topic", conversationId: f.cid, promptText: "foreground" });
      await waitFor(() => runner.getLiveOverlay(f.cid)?.streamingText === "partial", 2000);
      await f.at(0, 100);
      expect(runner.isRelayPending(f.cid, "kulo:relay:T1:3")).toBe(true);
      expect(runner.getLiveOverlay(f.cid)).toMatchObject({ streamingText: "partial", queuedCount: 1, responseId: turn.turnId });
      expect(prompts).toHaveLength(1);
      gate.resolve();
      await turn.done;
      await followUp;
      expect(interruptions).toEqual([]);
      expect(prompts).toEqual([expect.stringContaining("foreground"), expect.stringContaining("private result")]);
      if (onRoot) {
        const entries = (await f.origin.entries({}, 50, undefined, ctx)).items;
        const reply = entries.find(e => AssistantEntry.is(e) && asRecord(e.data)?.wakeRequestId === "kulo:relay:T1:3");
        expect(reply?.data).toMatchObject({ relayReceipt: {
          input: sha256(prompts[1]!), model: { provider, model: modelId }, tools: expect.any(String),
        } });
        expect(JSON.stringify(reply?.data)).not.toMatch(/private result|report\.csv|inspection/);
        const page = await f.h.commit(async tx => {
          const access = await historyAccess(tx, { active: () => true, shared: () => true, redact: text => text });
          const root = historyView(access, f.cid, "conversation", "search").here;
          return publicationWindow(tx, access, root, Number.MAX_SAFE_INTEGER, 16);
        }, ctx);
        expect(page.conversation_facts).toMatchObject([{ deliveries: [
          { path: "acp", epoch: 3, adapterInput: "unverified", inspection: "unknown", decision: "unknown", publication: "unverified" },
        ] }]);
        expect(JSON.stringify(page)).not.toMatch(/private result|report\.csv|test\/model|relayReceipt/);
      }
    } finally { gate.resolve(); await runner.close(); }
  });

  it("holds one fixed window across re-entry and leaves a running sibling for a later delivery", async () => {
    const f = await fixture();
    await f.add("T2", 1);
    await f.add("T3", 2);
    expect(await f.at(0, 100)).toBe(2100);
    expect(await f.at(1, 2099)).toBe(2100);
    expect(await f.at(0, 2099)).toBe(2100);
    expect(await f.delivered()).toBeUndefined();
    expect(await f.at(0, 2100)).toBeUndefined();
    await f.at(1, 2100);
    const { tickets } = (await f.h.snapshot(KuloStateDoc, ctx))!;
    expect(tickets.T1?.finalRelay).toMatchObject({ state: "submitted", combined: [
      { ticketId: "T2", runEpoch: 3, key: tickets.T2?.finalRelay?.key, deliverableRevision: expect.any(String) },
    ] });
    expect(tickets.T2?.finalRelay).toMatchObject({ state: "submitted", combinedPrimary: { ticketId: "T1", requestId: "kulo:relay:T1:3" } });
    expect(tickets.T2?.verification?.ticketId).toBe("T2");
    expect(tickets.T2?.finalRelayPending).toBeFalsy();
    expect(f.callbacks.onTicketRelayCommitted).toHaveBeenCalledTimes(2);
    expect(f.callbacks.onAcpMainBrainRelay).toHaveBeenCalledOnce();
    expect(f.callbacks.onAcpMainBrainRelay.mock.calls[0]![0].promptText).toContain("result-T2");
    expect(await f.wake()).toBe(true);
    await f.at(2, 2101);
    expect(f.callbacks.onAcpMainBrainRelay).toHaveBeenCalledTimes(2);
  });

  it("persists overflow until exactly 60 s after admission, while failure and blocked messages bypass both gates", async () => {
    const f = await fixture();
    await f.at(0, 100);
    expect((await f.h.snapshot(KuloStateDoc, ctx))!.workerRelayAdmissions?.[f.cid]).toEqual([100]);
    for (let i = 1; i < 4; i++) {
      await f.add("T" + (i + 1), i);
      expect(await f.at(i, 100 + i)).toBe(i === 3 ? 60_100 : undefined);
    }
    const before = (await f.h.snapshot(KuloStateDoc, ctx))!.tickets.T4!;
    expect(before).toMatchObject({ status: "ready", finalRelayPending: true, finalRelay: { state: "pending" } });
    expect(f.callbacks.onAcpMainBrainRelay).toHaveBeenCalledTimes(3);
    await f.add("T5", 4, { latestReport: { state: "failed", summary: "failure", at: 1 } });
    await f.add("T6", 5, { latestReport: { state: "blocked", summary: "blocked", question: "help", at: 1 } });
    await f.at(4, 105);
    await f.at(5, 106);
    expect(f.callbacks.onAcpMainBrainRelay).toHaveBeenCalledTimes(5);
    expect(await f.at(3, 60_099)).toBe(60_100);
    await f.at(3, 60_100);
    expect(f.callbacks.onAcpMainBrainRelay).toHaveBeenCalledTimes(6);
    const after = (await f.h.snapshot(KuloStateDoc, ctx))!.tickets.T4!;
    expect(after.finalRelay).toMatchObject({ state: "submitted", key: before.finalRelay!.key });
    expect(after.verification).toEqual(before.verification);
    expect(f.callbacks.prepareTicketRelease).toHaveBeenCalledTimes(6);
  });

  it("does not delay or combine another sender's or agent's result", async () => {
    const f = await fixture();
    await f.add("T2", 1, { senderSource: { deviceId: "other", name: "other" } });
    await f.add("T3", 2, { agentAssignment: { agentId: "other", source: "manual" } });
    for (let i = 0; i < 3; i++) expect(await f.at(i, 100 + i)).toBeUndefined();
    expect(f.callbacks.onAcpMainBrainRelay).toHaveBeenCalledTimes(3);
  });

  it("admits immediately when a sibling is only queued behind the active worker", async () => {
    const f = await fixture();
    await f.add("T2", 1, { status: "queued" });
    expect(await f.at(0, 100)).toBeUndefined();
    expect((await f.ticket())?.finalRelay).toMatchObject({ state: "submitted" });
    expect(f.callbacks.onAcpMainBrainRelay).toHaveBeenCalledOnce();
  });

  it("uses the owner when no explicit agent is assigned, even for workers with different roles", async () => {
    const f = await fixture();
    await f.add("T2", 1, { role: "reviewer" });
    await f.mutate(async (ticket, tx) => {
      delete ticket.agentAssignment;
      delete (await tx.doc(KuloStateDoc)).tickets.T2!.agentAssignment;
    });
    expect(await f.at(0, 100)).toBe(2100);
    expect(await f.at(1, 1100)).toBe(2100);
    await f.at(0, 2100);
    expect(f.callbacks.onAcpMainBrainRelay).toHaveBeenCalledOnce();
    expect((await f.ticket())?.finalRelay?.combined).toMatchObject([{ ticketId: "T2" }]);
  });

  it("keeps both paused receipts through task re-entry and invalidates the draft if a member changes", async () => {
    const f = await fixture();
    await f.mutate(async (ticket, tx) => {
      delete (await tx.doc(KuloSettingsDoc)).model.mainBrain;
      ticket.relayOwnerKey = await workerRelayOwnerKey(tx, f.cid);
      (await tx.doc(KuloStateDoc)).pausedChats = { [f.cid]: [] };
    });
    await f.add("T2", 1);
    expect(await f.at(0, 100)).toBe(2100);
    expect(await f.at(1, 200)).toBe(2100);
    await f.at(0, 2100);
    await f.at(1, 2100);
    await f.at(0, 2101);
    const st = (await f.h.snapshot(KuloStateDoc, ctx))!;
    expect(st.pausedChats?.[f.cid]).toHaveLength(1);
    expect(st.workerRelayAdmissions?.[f.cid]).toBeUndefined();
    expect(Object.values(st.tickets).map(t => t.finalRelay?.state)).toEqual(["pending", "pending"]);
    expect(await f.wake()).toBe(true);
    await f.mutate(async (_, tx) => { (await tx.doc(KuloStateDoc)).tickets.T2!.runEpoch++; });
    expect(await f.wake()).toBe(false);
    expect(await f.delivered()).toBeUndefined();
  });
});

describe("worker report settlement and relay", () => {
  it("preserves each batched file's owner and rejects a receipt under a sibling ticket", async () => {
    const f = await fixture();
    const uploads = new KuloUploadStore(useTempDir());
    const save = (s: string) => uploads.saveUpload({
      name: "report.csv", mimeType: "text/csv", bytes: Buffer.from(s), ownerId: `agent:${f.cid}`,
    });
    const a = save("a,1"), b = save("b,2");
    const request = await f.origin.submit({ type: "write", entry: {
      kind: KuloUserEntry.kind, data: { kuloContentVersion: 1, text: "请把两份报告作为附件发给我。", attachments: [] },
    } }, ctx);
    const sourceEntryId = Number((await request.status(ctx)).entry);
    await f.add("T2", 1);
    await f.mutate(async (first, tx) => {
      const second = (await tx.doc(KuloStateDoc)).tickets.T2!;
      for (const [t, file] of [[first, a], [second, b]] as const) {
        t.agentAssignment!.sourceEntryId = sourceEntryId;
        t.latestReport!.attachments = [file];
      }
    });
    await f.at(0, 100);
    await f.at(1, 200);
    await f.at(0, 2100);
    const relay = (await f.delivered())!.entry!;
    await f.mutate(async (_, tx) => {
      const prepare = (ticketId?: string) => prepareAttachmentPublication(
        tx, uploads, f.cid, b, { path: "", assetId: b.id, ticketId }, +relay,
      );
      expect((await prepare())?.receipt).toMatchObject({ sourceEntryId, ticketId: "T2", runEpoch: 3 });
      await expect(prepare("T1")).rejects.toMatchObject({ code: "attachment_delivery_failed" });
      const entry = (await tx.entry(relay))!;
      expect(entry.data).toMatchObject({
        pendingAssets: [a.id, b.id], combinedMembers: [
          { ticketId: "T1", memberId: "worker", sourceEntryId, runEpoch: 3, pendingAssets: [a.id] },
          { ticketId: "T2", memberId: "worker", sourceEntryId, runEpoch: 3, pendingAssets: [b.id] },
        ],
      });
      expect(deliveryRelay(entry)).toMatchObject({ external: true, files: [
        { id: a.id, ticketId: "T1" }, { id: b.id, ticketId: "T2" },
      ] });
      expect(reviewSource(entry, [], 42)).toBeUndefined();
    });
  });

  const delegate = async (ticket: TicketRecord, tx: Tx) => {
    (await tx.doc(KuloStateDoc)).topics!.topic!.assistant = {
      defaultModel: "", thinkingLevel: "medium", mainBrain: { ...(await tx.doc(KuloSettingsDoc)).model.mainBrain!, clientId: "owner" },
    };
    ticket.externalExecution!.clientId = "codex:local";
    await captureDelegation(tx, ticket, "fp");
  };

  it("binds peer evidence and rework to the exact shared prompt without coupling submitted receipts", async () => {
    const f = await fixture();
    const source = { id: "source", url: "https://example.org/data", title: "Peer data" };
    f.workerEntries.T2 = [{ model: [{ role: "assistant", kuloSearchSources: [source], kuloSearchSuggestions: ["follow"] }] }];
    await f.add("T2", 1, { readOnly: true, acceptance: "check data",
      latestReport: { state: "ready", at: 1, summary: `[link](${source.url})` } });
    await f.mutate(async (ticket, tx) => {
      await delegate(ticket, tx);
      await delegate((await tx.doc(KuloStateDoc)).tickets.T2!, tx);
    });
    expect(await f.at(0, 100)).toBe(2100);
    expect(await f.at(1, 200)).toBe(2100);
    await f.at(0, 2100);
    const text = f.callbacks.onAcpMainBrainRelay.mock.calls[0]?.[0].promptText;
    expect(text).toContain("check data");
    expect(text).toContain("No staged files to review");
    expect(text).toContain("[Peer data](https://example.org/data)");
    const submitted = await f.delivered();
    await f.mutate(async (ticket, tx) => {
      const entry = await tx.entry(submitted!.entry!);
      expect(entry?.data).toMatchObject({ sources: [source], searchSuggestions: ["follow"] });
      const peer = (await tx.doc(KuloStateDoc)).tickets.T2!;
      await expect(claimAutomaticRework(tx, peer, "kulo:relay:T2:3", f.cid)).rejects.toMatchObject({ code: "review_expired" });
      await claimAutomaticRework(tx, peer, "kulo:relay:T1:3", f.cid);
      expect(peer.delegation!.reworkCount).toBe(1);
      expect(ticket.delegation!.reworkCount).toBe(0);
      peer.runEpoch++;
      expect(await isWorkerRelayCommitted(tx, ticket.id, ticket.finalRelay!.key)).toBe(true);
      expect(await isWorkerRelayWakeCurrent(tx, "kulo:relay:T1:3", f.cid)).toBe(false);
    });
  });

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
    if (scenario === "changes") expect(text).toContain("inspect staged diffs");
    else expect(text).not.toContain("inspect staged diffs");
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

  const fallbackMutations: Record<string, (ticket: TicketRecord, tx: Tx) => void | Promise<void>> = {
    "new owner": async (_, tx) => { (await tx.doc(KuloSettingsDoc)).model.mainBrain!.modelId = "two"; },
    "new session": async (ticket, tx) => { (await tx.doc(MainBrainStateDoc)).sessions[String(ticket.originConversationId)]!.sessionId = "new"; },
    archived: async (_, tx) => { (await tx.doc(KuloStateDoc)).topics!.topic!.archived = true; },
  };
  it.each(Object.keys(fallbackMutations))("relays to Kulo main conversation without mutating origin memory after %s", async (reason) => {
    const f = await fixture();
    await f.run(fallbackMutations[reason]);
    expect(await f.delivered()).toBeUndefined();
    expect(await f.delivered(f.root.id)).toBeDefined();
    expect(await f.ticket()).toMatchObject({
      finalRelay: { state: "submitted", fallbackConversationId: Number(f.root.id) },
    });
    expect(f.callbacks.onOriginConversationRelayed).toHaveBeenCalledWith(Number(f.root.id), ctx);
    expect(f.callbacks.onAcpMainBrainRelay).toHaveBeenCalledWith(
      expect.objectContaining({ topicId: "root", conversationId: Number(f.root.id), requestId: "kulo:relay:T1:3" }),
      ctx,
    );
    expect(f.callbacks.onAcpMainBrainRelay.mock.calls[0]?.[0].promptText).toContain("Routed to Kulo main conversation");
    expect(f.callbacks.onTicketRelayCommitted).not.toHaveBeenCalled();
    expect(f.callbacks.retainExternalMemory).not.toHaveBeenCalled();
    expect(f.callbacks.commitProposedFacts).not.toHaveBeenCalled();
    expect(await f.wake("kulo:relay:T1:3", Number(f.root.id))).toBe(true);
    expect(await f.wake("kulo:relay:T1:3", f.cid)).toBe(false);
    // Revoking directory permission immediately revokes wake access to the fallback relay.
    await f.mutate(mutations["authorization revoked"]!);
    expect(await f.wake("kulo:relay:T1:3", Number(f.root.id))).toBe(false);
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
    f.callbacks.canReceiveInline.mockReturnValue(true);
    await f.mutate((ticket) => { ticket.deliveryClaim = "inline_waiting"; });
    await f.run();
    expect(await f.delivered()).toBeUndefined();
    expect(await f.ticket()).toMatchObject({ deliveryClaim: "claimed_inline", inlineResult: { summary: "private result" } });
    expect(f.callbacks.onAcpMainBrainRelay).not.toHaveBeenCalled();
    expect(f.callbacks.onInlineCandidateSettled).toHaveBeenCalledOnce();
    expect(await f.wake()).toBe(false);
  });

  it("falls back to the original asynchronous route when an ACP inline receiver has gone away", async () => {
    const f = await fixture();
    await f.mutate((ticket) => { ticket.deliveryClaim = "inline_waiting"; });
    await f.run();
    expect(f.callbacks.canReceiveInline).toHaveBeenCalledOnce();
    expect(await f.ticket()).toMatchObject({ deliveryClaim: "escalated", finalRelay: { state: "submitted" } });
    expect((await f.ticket())?.inlineResult).toBeUndefined();
    expect(await f.delivered()).toBeDefined();
    expect(await f.wake()).toBe(true);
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

  it("binds an initially absent session and routes a switched session to Kulo main conversation", async () => {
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
    expect(await changed.delivered()).toBeUndefined();
    expect(await changed.delivered(changed.root.id)).toBeDefined();
    expect(await changed.ticket()).toMatchObject({
      finalRelay: { state: "submitted", fallbackConversationId: Number(changed.root.id) },
    });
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

  it("routes an archived settings conversation to Kulo main conversation while withholding a deleted one", async () => {
    const archived = await fixture();
    await archived.mutate(async (ticket, tx) => {
      const st = await tx.doc(KuloStateDoc);
      delete st.topics!.topic;
      delete st.conversationToTopic![String(archived.cid)];
      ticket.originTopicId = `settings-${archived.cid}`;
      (await tx.doc(SettingsAssistantDoc)).conversationId = archived.cid;
    });
    await archived.run(async (_, tx) => {
      const settings = await tx.doc(SettingsAssistantDoc);
      settings.conversationId = null;
      settings.archivedConversationIds = [archived.cid];
    });
    expect(await archived.delivered()).toBeUndefined();
    expect(await archived.delivered(archived.root.id)).toBeDefined();
    expect(await archived.ticket()).toMatchObject({
      finalRelay: { state: "submitted", fallbackConversationId: Number(archived.root.id) },
    });

    const deleted = await fixture();
    await deleted.mutate(async (ticket, tx) => {
      const st = await tx.doc(KuloStateDoc);
      delete st.topics!.topic;
      delete st.conversationToTopic![String(deleted.cid)];
      ticket.originTopicId = `settings-${deleted.cid}`;
      (await tx.doc(SettingsAssistantDoc)).conversationId = deleted.cid;
    });
    await deleted.run(async (_, tx) => { (await tx.doc(SettingsAssistantDoc)).deletedConversationIds = [deleted.cid]; });
    await deleted.expectWithheld();
  });

  it("never falls back to Kulo main conversation when an archived topic also loses directory authorization", async () => {
    const f = await fixture();
    await f.run(async (_, tx) => {
      (await tx.doc(KuloStateDoc)).topics!.topic!.archived = true;
      (await tx.doc(KuloProjectsDoc)).needsAuthorization.p = true;
    });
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
