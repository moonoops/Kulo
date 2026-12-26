import { describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { MainBrainAcpRunner, MainBrainStateDoc } from "../packages/hub/src/main-brain-acp-runner.js";
import { MainBrainLiveUpdates } from "../packages/hub/src/main-brain-live.js";
import { projectScopeKey } from "../packages/hub/src/main-brain-scope.js";
import { authorityEpoch, contextAuthorityStamp, contextAuthorityStampInTx } from "../packages/hub/src/native-memory-scope.js";
import { KuloCapabilitiesDoc } from "../packages/hub/src/capabilities.js";
import { PersonalityDoc } from "../packages/hub/src/personality.js";
import { BuiltinMemoryDoc } from "../packages/hub/src/summary-source-doc.js";
import { KuloProjectsDoc } from "../packages/hub/src/projects.js";
import { prepareWorkspaceMemoryInTx } from "../packages/hub/src/workspace-memory.js";
import { workerRelayKey, workerRelayOwnerKey } from "../packages/hub/src/scheduler-relay.js";
import { CoordinatorEventEntry, KuloStateDoc, WorkerRelayEntry } from "../packages/hub/src/state.js";
import { canAnnounceTicketUpdate } from "../packages/hub/src/voice-call-summary.js";
import { makeEnvDescriptor } from "./helpers/domain-fixtures.js";
import { createScriptedModels } from "./helpers/hub-harness.js";

const project = (): P.ProjectView => ({
  id: "a", name: "Alpha", deviceId: "project-mac", deviceName: "Mac", workspaceDir: "/projects/a",
  directoryId: "dir-a", revision: 1, grantRevision: 1, notes: "", createdAt: 1, updatedAt: 1, availability: "ready",
});

async function fixture(cleanup: (fn: () => Promise<void>) => void, kind: "pi" | "antigravity" = "antigravity") {
  const scripted = createScriptedModels({ provider: "test-api", modelId: "test-model" });
  const harness = await Harness.open(new MemoryStorage(), { models: scripted.models, registry: createRegistry() }, BG);
  const conv = await harness.root(BG, { agent: { model: { provider: "test-api", modelId: "test-model" } } });
  const cid = Number(conv.id);
  const local = makeEnvDescriptor({ id: "local", name: "Hub", kind: "local", rootDir: "/home/hub", capabilities: [] });
  const mac = makeEnvDescriptor({ id: "project-mac", rootDir: "/home/user", capabilities: [P.EXTERNAL_AGENT_PROJECT_BRAIN_CAPABILITY] });
  const envs = [local, mac];
  const clients = envs.map((e): P.ExternalClientConnection => ({
    id: kind + ":" + e.id, envId: e.id, kind, models: [{ id: "test/model", name: "Test" }, { id: "test/new", name: "New" }], verifiedAt: 1, updatedAt: 1,
  }));
  const config = {
    project: project(), topic: { projectId: "a", conversationId: cid } as Partial<P.TopicSummary> | undefined,
    reply: "done", preferences: "", modelId: "test/model", onRun: undefined as (() => Promise<void>) | undefined,
  };
  const runs: Extract<P.ExternalAgentRequest, { operation: "run" }>[] = [];
  const read = vi.fn(async (id?: string) => id ? "summary-" + id : "personal-summary");
  const write = vi.fn(async () => {});
  const prep = vi.fn(async (): Promise<P.ExternalAgentInputAttachment[]> => []);
  const recall = vi.fn(async () => "context");
  const runner = new MainBrainAcpRunner({
    harness, onLiveChange: () => {}, getTopicMeta: async () => config.topic,
    listProjects: async () => [config.project],
    getLivingSummary: read, getPreferences: async () => config.preferences || undefined, updateLivingSummary: write, materializeImageAttachments: prep, getTurnContext: recall,
    envManager: {
      localEnvId: "local", getEnvDescriptor: (id) => envs.find((e) => e.id === id), listEnvs: () => envs,
      requestExternalAgent: async (_id, req) => {
        if (req.operation !== "run") throw new Error("unexpected operation");
        runs.push(req);
        await config.onRun?.();
        return { type: "run", run: {
          id: req.requestId, kind, taskId: req.taskId, runEpoch: req.runEpoch, state: "completed",
          sessionId: req.sessionId ?? "new-" + runs.length, text: config.reply, permissions: [], events: [], nextSequence: 1,
        } };
      },
    },
    getSettings: () => ({
      model: {
        defaultProvider: "test-api", defaultModel: "test-model",
        mainBrain: { provider: P.mainBrainProviderId(kind), clientId: kind + ":project-mac", modelId: config.modelId, thinkingLevel: "medium", posture: "federated_os", postureExplicit: true },
      },
      externalClients: Object.fromEntries(clients.map((c) => [c.id, c])),
    }),
  });
  cleanup(async () => { await runner.close(); await harness.close(BG); });
  const send = (text = "hello") => runner.enqueueTurn({
    topicId: "topic", conversationId: cid, promptText: text, attachmentIds: ["image"],
  }).done;
  return { config, harness, runner, conv, cid, runs, read, write, prep, recall, send, mac };
}

describe("P0 native conversation scope", () => {
  it.for(["antigravity", "pi"] as const)("sends ordinary changes as deltas and rotates on revocation (%s)", async (kind, { onTestFinished }) => {
    const { config, harness, cid, runs, send, read } = await fixture(onTestFinished, kind);
    const current = async () => (await harness.snapshot(MainBrainStateDoc, BG))!.sessions[cid]!.instructionState!;
    await send();
    const first = await current();
    expect(runs[0]?.mainBrain?.sessionSeed).toContain("summary-a");
    read.mockResolvedValue("summary-a + progress");
    await send();
    const second = await current();
    expect(runs[1]).toMatchObject({ sessionId: "new-1", mainBrain: { reanchorInstructions: false } });
    expect(runs[1]?.mainBrain?.sessionSeed).toBeUndefined();
    expect(runs[1]?.mainBrain?.contextDelta).toContain("progress");
    expect(first.contentRevision).toBeTruthy();
    expect(first.authorityEpoch).toBeTruthy();
    expect(first.runtimeBinding).toBeTruthy();
    expect(second.contentRevision).not.toBe(first.contentRevision);
    expect(second.authorityEpoch).toBe(first.authorityEpoch);
    expect(second.runtimeBinding).toBe(first.runtimeBinding);

    config.preferences = "以后简报用英文";
    await harness.commit(async tx => { (await tx.doc(BuiltinMemoryDoc)).summaryRevision = 1; }, BG);
    await send();
    expect(runs[2]?.mainBrain?.contextDelta).toContain(config.preferences);
    expect(runs[2]?.mainBrain?.contextDelta).not.toContain("progress");
    expect((await current()).contentRevision).not.toBe(second.contentRevision);
    expect(JSON.stringify(await current())).not.toMatch(/简报|progress/);
    await send();
    expect(runs[3]?.mainBrain?.contextDelta).toBeUndefined();
    config.preferences = "";
    await send();
    expect(runs[4]?.mainBrain?.contextDelta).toMatch(/偏好.*清空/);
    for (const r of runs.slice(1)) {
      expect(r.sessionId).toBe("new-1");
      expect(r.mainBrain?.reanchorInstructions).toBe(false);
      expect(r.mainBrain?.sessionSeed).toBeUndefined();
      expect(r.mainBrain?.staticPrompt).toBe(runs[0]?.mainBrain?.staticPrompt);
    }

    let baseline = await current();
    for (const revoke of ["forgottenTerms", "clearTargetEpoch", "directory"]) {
      if (revoke === "directory") config.project.grantRevision++;
      else await harness.commit(async tx => {
        if (revoke === "clearTargetEpoch") (await tx.doc(BuiltinMemoryDoc)).clearTargetEpoch++;
        else (await tx.doc(PersonalityDoc)).forgottenTerms = [{ term: "secret", normalized: "secret", addedAt: 1 }];
      }, BG);
      await send();
      const next = await current();
      expect(runs.at(-1)?.sessionId).toBeUndefined();
      expect(runs.at(-1)?.mainBrain?.reanchorInstructions).toBe(true);
      expect(next.authorityEpoch).not.toBe(baseline.authorityEpoch);
      expect(next.runtimeBinding).toBe(baseline.runtimeBinding);
      baseline = next;
    }
    config.modelId = "test/new";
    await send();
    expect(runs.at(-1)?.sessionId).toBeUndefined();
    expect((await current()).runtimeBinding).not.toBe(baseline.runtimeBinding);
    expect((await current()).authorityEpoch).toBe(baseline.authorityEpoch);
  });

  it.for(["antigravity", "pi"] as const)("keeps changing habits out of the runtime binding (%s)", async (kind, { onTestFinished }) => {
    const { config, harness, cid, send, runs } = await fixture(onTestFinished, kind);
    const topic: P.TopicSummary = {
      id: "topic", conversationId: cid, title: "Team", createdAt: 1, updatedAt: 1, lastMessagePreview: "写报告",
      collaboration: { kind: "direct", members: ["writer"], revision: 1 },
    };
    config.topic = topic;
    await harness.commit(async tx => {
      const st = await tx.doc(KuloStateDoc);
      st.topics = { topic };
      st.conversationToTopic = { [cid]: "topic" };
      st.workspaceAgents = { writer: { id: "writer", name: "Writer", topicId: "topic", revision: 1, instructions: "Write", memory: "" } };
    }, BG);
    await send("写报告");
    await harness.commit(async tx => {
      const st = await tx.doc(KuloStateDoc);
      st.workspaceAgents!.writer!.revision++;
      st.workspaceMemory = { receipts: {}, entries: [{
        id: "habit", owner: "writer", kind: "work", text: "写报告时先列结论", subject: "report", previous: [],
        source: { cid, submissionId: 22, at: 1, authorId: "writer", speaker: "user", version: 1 },
      }] };
    }, BG);
    await send("写报告");
    expect(runs[1]?.mainBrain?.contextDelta).toContain("写报告时先列结论");
    expect(runs[1]?.mainBrain?.staticPrompt).toEqual(runs[0]?.mainBrain?.staticPrompt);
    expect(runs[1]?.sessionId).toBe("new-1");
    await harness.commit(async tx => { (await tx.doc(KuloStateDoc)).topics!.topic!.lastMessagePreview = "讲个故事"; }, BG);
    await send("讲个故事");
    expect(runs[2]?.sessionId).toBe("new-1");
    expect(runs[2]?.mainBrain?.contextDelta).toContain("清空");
    await harness.commit(async tx => { (await tx.doc(KuloStateDoc)).workspaceAgents!.writer!.instructions = "Review"; }, BG);
    await send();
    expect(runs[3]?.sessionId).toBeUndefined();
    expect(runs[3]?.mainBrain?.staticPrompt).toContain("Review");
    // A deleted or unfinished original submission cannot produce a replay
    // mask. Removing its habit must still invalidate every recipient.
    await harness.commit(async tx => {
      const st = await tx.doc(KuloStateDoc);
      const admit = await prepareWorkspaceMemoryInTx(tx, st, {
        cid, authorId: "writer", text: "忘掉写报告时先列结论。", excluded: false, redact: text => text,
      });
      admit(23);
      expect(st.workspaceMemory?.entries).toHaveLength(0);
    }, BG);
    await send();
    expect(runs[4]?.sessionId).toBeUndefined();
    expect(JSON.stringify(runs[4])).not.toContain("先列结论");
  });

  it("tracks grants and revocation receipts independently of ordinary content revisions", async ({ onTestFinished }) => {
    const { harness, cid } = await fixture(onTestFinished);
    const current = async () => authorityEpoch(await contextAuthorityStamp(harness, BG, cid));
    const before = await current();
    await harness.commit(async tx => {
      (await tx.doc(KuloProjectsDoc)).projects.a = project();
      (await tx.doc(BuiltinMemoryDoc)).summaryRevision = 2;
      (await tx.doc(KuloStateDoc)).workspacePreferences = { text: "写报告用英文", revision: 4 };
    }, BG);
    expect(await current()).toBe(before);
    let prior = before;
    for (const revoke of ["directory", "history", "preference", "computer", "replica"]) {
      const inTx = await harness.commit(async tx => {
        const memory = await tx.doc(BuiltinMemoryDoc);
        if (revoke === "directory") (await tx.doc(KuloProjectsDoc)).projects.a!.grantRevision++;
        if (revoke === "history") memory.historyConsent = { revision: 0, grants: {}, generation: 1 };
        if (revoke === "preference") (await tx.doc(PersonalityDoc)).forgottenPreferences = [
          { projectId: "a", term: "sentinel", normalized: "sentinel", addedAt: 1 },
        ];
        if (revoke === "computer") (await tx.doc(KuloCapabilitiesDoc)).computerUse = { browserEnabled: false, desktopEnabled: true };
        if (revoke === "replica") memory.unverifiedReplica = "unverified";
        return authorityEpoch(await contextAuthorityStampInTx(tx, cid));
      }, BG);
      expect(inTx).not.toEqual(prior);
      expect(await current()).toEqual(inTx);
      prior = inTx;
    }
  });

  it("validates streamed content before it is visible and ignores checks completed after a stop", async () => {
    const notify = vi.fn();
    const live = new MainBrainLiveUpdates(notify);
    const overlay = {
      busy: true, streamingText: "stale message", streamingThinking: "stale thought",
      activeTools: [{ id: "tool", name: "stale action", status: "running" }],
    };
    const gate = Promise.withResolvers<void>();
    live.publish(1, { topic: "root", overlay, check: () => gate.promise }, true);
    expect(live.get(1)).toBeUndefined();
    live.publish(1, { topic: "root" }, true);
    gate.resolve();
    await gate.promise;
    expect(live.get(1)).toBeUndefined();
    expect(notify).toHaveBeenCalledOnce();
    live.publish(1, { topic: "root", overlay, check: async () => { throw new Error("revoked"); } }, true);
    await Promise.resolve();
    expect(live.get(1)).toEqual({ busy: true, streamingText: "", streamingThinking: "", activeTools: [] });
    live.publish(1, { topic: "root", overlay, check: async () => {} }, true);
    await Promise.resolve();
    expect(live.get(1)).toBe(overlay);
    live.close();
  });

  for (const op of ["clear", "forget", "source", "disable"]) it("rotates on " + op + " and filters raw replay after another reset", async ({ onTestFinished }) => {
    const { config, harness, cid, runs, send } = await fixture(onTestFinished);
    config.reply = "SENTINEL-OLD-REPLY";
    await send();
    await send();
    expect(runs[1]?.sessionId).toBe("new-1");
    await harness.commit(async (tx) => {
      const doc = await tx.doc(BuiltinMemoryDoc);
      if (op === "clear") doc.clearTargetEpoch++;
      if (op === "source") doc.sourceRevocationRevision = 1;
      if (op === "disable") { doc.enabled = false; doc.engineEpoch++; }
      if (op === "forget") (await tx.doc(PersonalityDoc)).forgottenTerms = [
        { term: "SENTINEL", normalized: "sentinel", addedAt: 1 },
      ];
    }, BG);
    config.reply = "new-scope-answer";
    await send("new question");
    expect(runs[2]?.sessionId).toBeUndefined();
    await send();
    expect(runs[3]?.sessionId).toBe("new-3");
    await harness.commit(async (tx) => { (await tx.doc(MainBrainStateDoc)).sessions[String(cid)]!.toolSurfaceVersion = 1; }, BG);
    await send();
    expect(runs).toHaveLength(5);
    expect(runs[4]?.prompt).toContain("new-scope-answer");
    expect(JSON.stringify(runs.slice(2))).not.toContain("SENTINEL");
  });

  it("rejects an active response and rotates when memory was cleared during inference", async ({ onTestFinished }) => {
    const { config, harness, conv, runs, send, write } = await fixture(onTestFinished);
    await send();
    config.reply = "stale-response";
    config.onRun = () => harness.commit(async (tx) => { (await tx.doc(BuiltinMemoryDoc)).clearTargetEpoch++; }, BG);
    await send();
    expect(write).toHaveBeenCalledOnce();
    expect(JSON.stringify((await conv.entries({ order: "descending" }, 5, undefined, BG)).items)).not.toContain("stale-response");
    config.reply = "updated";
    config.onRun = undefined;
    await send();
    expect(runs[2]?.sessionId).toBeUndefined();
    expect(runs).toHaveLength(3);
  });

  it("pins OS execution to the exact project grant and rotates old, reauthorized and detached native sessions", async ({ onTestFinished }) => {
    const { config, harness, cid, runs, send } = await fixture(onTestFinished);
    await harness.commit(async (tx) => {
      (await tx.doc(MainBrainStateDoc)).sessions[String(cid)] = {
        clientId: "antigravity:project-mac", envId: "project-mac", sessionId: "mixed", toolSurfaceVersion: 4,
      };
    }, BG);
    await send();
    expect(runs[0]).toMatchObject({ binding: { envId: "project-mac" }, projectId: "a", cwd: "/projects/a", directoryId: "dir-a", grantRevision: 1 });
    expect(runs[0]?.sessionId).toBeUndefined();
    expect(runs[0]?.mainBrain?.sessionSeed).toContain("summary-a");
    await send();
    expect(runs[1]?.sessionId).toBe("new-1");
    config.project.grantRevision++;
    await send();
    expect(runs[2]?.sessionId).toBeUndefined();
    expect(runs[2]?.grantRevision).toBe(2);
    config.topic = { conversationId: cid };
    await send();
    expect(runs[3]?.sessionId).toBeUndefined();
    expect(runs[3]?.projectId).toBeUndefined();
    expect(runs[3]?.mainBrain?.sessionSeed).toContain("personal-summary");
  });

  for (const name of ["missing topic", "wrong conversation", "archive", "missing project", "revoked", "offline", "conflict", "old Env", "bad directory"]) {
    it("blocks " + name + " before recall or attachment delivery", async ({ onTestFinished }) => {
      const { config, cid, mac, runner, runs, read, write, prep, recall, send } = await fixture(onTestFinished);
      if (name === "missing topic") config.topic = undefined;
      if (name === "wrong conversation") config.topic!.conversationId = cid + 1;
      if (name === "archive") config.topic!.archived = true;
      if (name === "missing project") config.topic!.projectId = "gone";
      if (name === "revoked") config.project.availability = "unavailable";
      if (name === "offline") mac.online = false;
      if (name === "conflict") config.topic!.targetDeviceId = "local";
      if (name === "old Env") mac.capabilities = [];
      if (name === "bad directory") config.project.workspaceDir = "../outside";
      await send();
      expect([runs.length, read.mock.calls.length, write.mock.calls.length, prep.mock.calls.length, recall.mock.calls.length]).toEqual([0, 0, 0, 0, 0]);
      expect(runner.getLiveOverlay(cid)?.runFailure?.message).toBeTruthy();
    });
  }

  it("rejects a change of destination between admission and dispatch, even with a valid replacement grant", async ({ onTestFinished }) => {
    const { runner, cid, runs, config, read, prep } = await fixture(onTestFinished);
    const expectedProjectScope = projectScopeKey(config.project);
    config.project.grantRevision++;
    await runner.enqueueTurn({ topicId: "topic", conversationId: cid, expectedProjectScope, promptText: "sensitive", attachmentIds: ["img"] }).done;
    expect([runs.length, prep.mock.calls.length, read.mock.calls.length]).toEqual([0, 0, 0]);
  });

  it("rechecks the grant after slow context preparation", async ({ onTestFinished }) => {
    const { config, runs, read, write, send } = await fixture(onTestFinished);
    read.mockImplementationOnce(async () => { config.project.grantRevision++; return "outdated"; });
    await send();
    expect(runs).toHaveLength(0);
    expect(write).not.toHaveBeenCalled();
  });

  it("keeps prior project replies out of a fresh session after detaching and then resetting", async ({ onTestFinished }) => {
    const { config, runs, cid, send, harness } = await fixture(onTestFinished);
    config.reply = "alpha-project-confidential";
    await send("project");
    config.topic = { conversationId: cid };
    config.reply = "personal-answer";
    await send("personal");
    await harness.commit(async (tx) => {
      (await tx.doc(MainBrainStateDoc)).sessions[String(cid)]!.toolSurfaceVersion = 1;
    }, BG);
    await send("after reset");
    expect(runs).toHaveLength(3);
    expect(runs[2]?.sessionId).toBeUndefined();
    expect(runs[2]?.prompt).toContain("personal-answer");
    expect(JSON.stringify(runs.slice(1))).not.toContain("alpha-project-confidential");
  });
});

async function relayFixture(cleanup: (fn: () => Promise<void>) => void) {
  const f = await fixture(cleanup);
  const { harness, cid, conv } = f;
  const ticket: P.TicketRecord = {
    id: "T1", commandId: "one", title: "review", goal: "review", scope: "**", role: "reader", status: "ready",
    envId: "project-mac", workerConversationId: 50, originTopicId: "topic", originConversationId: cid,
    workspaceDir: "/projects/a", projectId: "a", directoryId: "dir-a", grantRevision: 1, runEpoch: 2,
    latestReport: { state: "ready", summary: "private result", at: 2 }, createdAt: 1, updatedAt: 2,
  };
  await harness.commit(async (tx) => {
    const st = await tx.doc(KuloStateDoc);
    st.topics ??= {};
    st.conversationToTopic ??= {};
    st.topics.topic = { id: "topic", title: "test", conversationId: cid, projectId: "a", createdAt: 1, updatedAt: 1 };
    st.conversationToTopic[String(cid)] = "topic";
    (await tx.doc(KuloProjectsDoc)).projects.a = project();
    ticket.relayOwnerKey = await workerRelayOwnerKey(tx, cid);
    ticket.finalRelay = { key: workerRelayKey(ticket), state: "submitted", runEpoch: 2, taskId: 30 };
    st.tickets.T1 = ticket;
  }, BG);
  const requestId = "kulo:relay:T1:2", promptText = "[KULO_WORKER_RELAY] private result";
  const sub = await conv.submit({
    type: "write", requestId, entry: {
      kind: CoordinatorEventEntry.kind, data: { sourceEntryKind: WorkerRelayEntry.kind, ticketId: "T1", requestId },
      model: [{ role: "user", content: promptText, timestamp: 2 }],
    },
  }, BG);
  const relay = { topicId: "topic", conversationId: cid, submissionId: Number(sub.id), requestId, promptText, receivedAt: 2 };
  const stop = () => harness.commit(async (tx) => { (await tx.doc(KuloStateDoc)).tickets.T1!.status = "stopped"; }, BG);
  return { ...f, ticket, relay, stop };
}

describe("P0 worker results across delivery channels", () => {
  it("does not let an earlier worker response reenter a fresh session, including through voice", async ({ onTestFinished }) => {
    const { relay, runner, runs, harness, send } = await relayFixture(onTestFinished);
    await harness.commit(async (tx) => {
      const t = (await tx.doc(KuloStateDoc)).tickets.T1!;
      t.externalExecution = { binding: { kind: "codex", envId: t.envId }, runId: "r", sessionScope: "scoped", workspaceMode: "read_only" };
      t.finalRelay!.key = workerRelayKey(t);
    }, BG);
    const ticket = (await harness.snapshot(KuloStateDoc, BG))!.tickets.T1!;
    expect(await canAnnounceTicketUpdate(harness, ticket)).toBe(true);
    await harness.commit(async (tx) => { (await tx.doc(BuiltinMemoryDoc)).clearTargetEpoch++; }, BG);
    expect(await canAnnounceTicketUpdate(harness, ticket)).toBe(false);
    expect(await runner.enqueueRelay(relay)).toBeUndefined();
    await send("only this question");
    expect(runs).toHaveLength(1);
    expect(runs[0]?.prompt).not.toContain("private result");
  });

  it("keeps an incoming user question queued when the active wake expires", async ({ onTestFinished }) => {
    const { stop, relay, runner, runs, read, send } = await relayFixture(onTestFinished);
    const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    read.mockImplementationOnce(async () => {
      entered.resolve();
      await resume.promise;
      return "unused";
    });
    const turn = await runner.enqueueRelay(relay);
    await entered.promise;
    const question = send("still here");
    await stop();
    resume.resolve();
    await Promise.all([turn!.done, question]);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.prompt).toContain("still here");
    expect(runs[0]?.prompt).not.toContain("private result");
  });

  it("does not commit the response when cancellation wins during inference", async ({ onTestFinished }) => {
    const { config, stop, relay, runner, runs, write, conv } = await relayFixture(onTestFinished);
    config.onRun = stop;
    config.reply = "obsolete-worker-reply";
    await (await runner.enqueueRelay(relay))!.done;
    expect(runs).toHaveLength(1);
    expect(write).not.toHaveBeenCalled();
    const entries = await conv.entries({ order: "descending" }, 10, undefined, BG);
    expect(JSON.stringify(entries.items)).not.toContain("obsolete-worker-reply");
  });
  it("does not reintroduce stale results through a retry or the next user turn", async ({ onTestFinished }) => {
    const { stop, relay, runner, runs, cid, send } = await relayFixture(onTestFinished);
    await stop();
    expect(await runner.enqueueRelay(relay)).toBeUndefined();
    expect(await runner.retryConversation("topic", cid)).toBe(false);
    await send("new question");
    expect(runs).toHaveLength(1);
    expect(runs[0]!.prompt).not.toContain("private result");
  });

  it("cancels a valid wake if the task is stopped while preparing context", async ({ onTestFinished }) => {
    const { stop, relay, runner, runs, read, write } = await relayFixture(onTestFinished);
    read.mockImplementationOnce(async () => { await stop(); return "old"; });
    const turn = await runner.enqueueRelay(relay);
    expect(turn).toBeDefined();
    await turn!.done;
    expect(read).toHaveBeenCalledOnce();
    expect(runs).toHaveLength(0);
    expect(write).not.toHaveBeenCalled();
  });

  it("delivers one current report without learning internal messages as user preferences", async ({ onTestFinished }) => {
    const { relay, runner, runs, write, send } = await relayFixture(onTestFinished);
    const turn = await runner.enqueueRelay(relay);
    await turn!.done;
    expect(runs).toHaveLength(1);
    expect(runs[0]!.prompt).toContain("private result");
    expect(write).not.toHaveBeenCalled();
    await send("remember the new date");
    expect(runs[1]?.prompt).not.toContain("private result");
    expect(write).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ userText: "remember the new date", projectId: "a" }));
  });

  it("speaks only the committed asynchronous result while the recipient and grant are current", async ({ onTestFinished }) => {
    const { ticket, harness } = await relayFixture(onTestFinished);
    expect(await canAnnounceTicketUpdate(harness, ticket)).toBe(true);
    for (const state of ["pending", "inline", "withheld"] as const) {
      expect(await canAnnounceTicketUpdate(harness, { ...ticket, finalRelay: { ...ticket.finalRelay!, state } })).toBe(false);
    }
    await harness.commit(async (tx) => { (await tx.doc(KuloProjectsDoc)).projects.a!.grantRevision++; }, BG);
    expect(await canAnnounceTicketUpdate(harness, ticket)).toBe(false);
  });
});
