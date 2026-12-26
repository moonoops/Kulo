import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { AssistantEntry, type ConversationId } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { buildMainBrainAssistantMessage } from "../packages/hub/src/main-brain-delta-sync.js";
import { MainBrainStateDoc } from "../packages/hub/src/main-brain-state.js";
import { confirmPendingMainTool } from "../packages/hub/src/main-brain-routing.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { makeEnvDescriptor } from "./helpers/domain-fixtures.js";
import { createHubFixture, textTurn } from "./helpers/hub-harness.js";
import { saveFixtureMember } from "./helpers/fixture-member.js";
import { installMockExternalWorker } from "./helpers/mock-external-worker.js";
import { waitFor } from "./helpers/temp-env.js";

const capabilities: P.ExternalAgentCapabilities = {
  mainBrain: true, models: true, permissions: true, collaboration: true, resume: true, cancel: true, terminalEvidence: "native",
};
function app(kind: "antigravity" | "codex" | "pi", envId = "local"): P.ExternalClientConnection {
  return {
    id: kind + ":" + envId, envId, kind, version: "synthetic-1", verifiedAt: 10, updatedAt: 10, capabilities,
    accountRef: kind === "codex" ? "a".repeat(64) : "b".repeat(64),
    models: [{ id: kind === "codex" ? "astra" : kind === "pi" ? "demo/astra" : "neon", efforts: ["medium"], name: kind }],
  };
}
const agy = app("antigravity"), codex = app("codex"), remote = app("antigravity", "remote"), pi = app("pi");
const destination = (c: P.ExternalClientConnection): P.TopicAssistant => ({
  defaultModel: "", thinkingLevel: "medium",
  mainBrain: { clientId: c.id, provider: P.mainBrainProviderId(c.kind), modelId: c.models[0]!.id, thinkingLevel: "medium" },
});
const apiChoice: P.TopicAssistant = { defaultProvider: "openai", defaultModel: "test-model", thinkingLevel: "off" };
type Run = Extract<P.ExternalAgentRequest, { operation: "run" }>;
async function scenario() {
  const apiInputs: string[] = [];
  const fx = await createHubFixture({
    enableLocalEnv: false, respond: transcript => { apiInputs.push(JSON.stringify(transcript.messages)); return textTurn("api-answer"); },
  });
  const { hub } = fx;
  const { api } = await fx.startHttpServer();
  const envs = ["local", "remote"].map(id => makeEnvDescriptor({
    id, kind: id === "local" ? "local" : "reverse-ws", rootDir: fx.localEnvRoot, capabilities: [P.EXTERNAL_AGENT_CODEX_CHAT_CAPABILITY],
  }));
  const clients = [agy, codex, remote, pi].map(c => structuredClone(c));
  const provision = async () => hub.harness.commit(async tx => {
    const cfg = await tx.doc(KuloSettingsDoc);
    cfg.externalClients = Object.fromEntries(clients.map(c => [c.id, structuredClone(c)]));
  }, BG);
  await provision();
  const runs: Run[] = [], probes: string[] = [];
  const controls = { probeFailure: false, wrongModel: false, waiting: false };
  vi.spyOn(hub.envManager, "listEnvs").mockImplementation(() => envs);
  vi.spyOn(hub.envManager, "getEnvDescriptor").mockImplementation(id => envs.find(e => e.id === id));
  const snapshots = new Map<string, P.ExternalAgentRun>();
  vi.spyOn(hub.envManager, "requestExternalAgent").mockImplementation(async (id, req): Promise<P.ExternalAgentResponse> => {
    if (req.operation === "probe" || req.operation === "prewarm") {
      const c = clients.find(c => c.envId === id && c.kind === req.binding.kind)!;
      if (req.operation === "probe") probes.push(c.id);
      return { type: "detection", detection: { ...c, installed: true, authenticated: !controls.probeFailure, capabilities } };
    }
    if (req.operation === "run") {
      runs.push(req);
      const run: P.ExternalAgentRun = {
        id: req.requestId, taskId: req.taskId, runEpoch: req.runEpoch, kind: req.binding.kind,
        sessionId: req.sessionId ?? req.binding.kind + "-session-" + runs.length, state: controls.waiting ? "running" : "completed",
        confirmedModelId: controls.wrongModel ? "unknown-model" : req.modelId, quiescent: !controls.waiting,
        text: "answer-" + runs.length, events: [], permissions: [], nextSequence: 1,
      };
      snapshots.set(run.id, run);
      return { type: "run", run };
    }
    if ("runId" in req && snapshots.has(req.runId)) {
      const run = snapshots.get(req.runId)!;
      if (req.operation === "cancel") { run.state = "cancelled"; run.quiescent = true; }
      return { type: "run", run };
    }
    throw new Error("unexpected operation " + req.operation);
  });
  const choose = async (c: P.ExternalClientConnection) => {
    const b = hub.getSettingsView().blocks.model;
    await hub.updateSettingsBlock("model", b.revision, { ...b.value, mainBrain: destination(c).mainBrain }, BG);
  };
  const coder = async () => {
    const member = await hub.collaboration.saveAgent({ name: "Coder", instructions: "", memory: "", assistant: destination(codex) });
    return (await hub.listTopics()).find(t => t.id === member.topicId)!;
  };
  const send = async (t: P.TopicSummary, text: string, requestId = randomUUID()) => {
    const n = runs.length + 1;
    await hub.sendUserMessage(text, { topicId: t.id, requestId, expectedAssistantRevision: t.assistantRevision ?? 0 }, BG);
    await waitFor(async () => {
      const view = await hub.getTopicView(t.id, BG);
      return !view.live.busy && view.messages.some(m => m.text === "answer-" + n);
    }, 5000);
    return runs[n - 1]!;
  };
  const change = async (t: P.TopicSummary, assistant: P.TopicAssistant) => {
    const res = await api.patch<P.TopicSummary>("/api/topics/" + t.id,
      { assistant, expectedConversationId: t.conversationId, expectedAssistantRevision: t.assistantRevision ?? 0 });
    return res;
  };
  await choose(agy);
  return { hub, coder, clients, envs, controls, runs, probes, apiInputs, provision, choose, send, change };
}

describe("topic-local assistant routing", () => {
  it("requires an exact live native receipt for a tool call before the first poll", async () => {
    const scope = { conversationId: 1, runEpoch: 7, envId: "local", runId: "test-run", assistant: destination(codex), assertScope: vi.fn(async () => {}) };
    const expected: P.ExternalAgentRun = {
      kind: "codex", id: scope.runId, taskId: "main-brain-conv-1", runEpoch: 7, confirmedModelId: "astra",
      state: "running", text: "", nextSequence: 1, permissions: [], events: [],
    };
    const inspect = vi.fn(async (): Promise<P.ExternalAgentResponse> => ({ type: "run", run: expected }));
    const verify = () => confirmPendingMainTool({ requestExternalAgent: inspect }, scope);
    expect(await verify()).toBe(true);
    expect(inspect).toHaveBeenCalledWith("local", { operation: "inspect", runId: "test-run", compact: true });
    for (const patch of [{ runEpoch: 8 }, { taskId: "main-brain-conv-2" }, { id: "other" }, { confirmedModelId: "wrong" }]) {
      inspect.mockResolvedValueOnce({ type: "run", run: { ...expected, ...patch } });
      await expect(verify()).rejects.toThrow("Codex");
    }
    inspect.mockResolvedValueOnce({ type: "run", run: { ...expected, state: "cancelled" } });
    expect(await verify()).toBe(false);
    scope.assertScope.mockRejectedValueOnce(new Error("revoked"));
    await expect(verify()).rejects.toThrow("revoked");
    expect(inspect).toHaveBeenCalledTimes(6);
  });

  it("pins new topics, probes without sending and resumes each native binding after a return switch", async () => {
    const f = await scenario();
    const first = await f.hub.createTopic("travel");
    const id = randomUUID();
    const one = await f.send(first, "itinerary", id);
    expect(one.binding.kind).toBe("antigravity");
    await expect(f.hub.compactTopic(first.id)).rejects.toMatchObject({ code: "topic_assistant_native" });
    await f.choose(pi);
    const second = await f.hub.createTopic("development");
    expect(second.assistant?.mainBrain?.clientId).toBe(pi.id);
    expect((await f.send(first, "old topic")).sessionId).toBe("antigravity-session-1");
    const dev = await f.send(second, "independent development");
    expect(dev).toMatchObject({ binding: { kind: "pi", envId: pi.envId }, modelId: "demo/astra" });
    expect(dev.prompt).not.toContain("itinerary");
    expect((await f.change(first, destination(codex))).status).toBe(400);
    const target = await f.change(first, destination(pi));
    expect(target.status).toBe(200);
    expect(target.data.assistantRevision).toBe(1);
    expect(f.probes).toEqual([pi.id]);
    expect(f.runs).toHaveLength(3);
    expect((await f.change(first, destination(remote))).status).toBe(409);
    expect(f.probes).toHaveLength(1);
    await expect(f.hub.sendUserMessage("stale draft", { topicId: first.id, expectedAssistantRevision: 0, requestId: randomUUID() }, BG))
      .rejects.toMatchObject({ code: "topic_assistant_changed" });
    await expect(f.hub.retryTurn(first.id, randomUUID())).rejects.toMatchObject({ code: "topic_assistant_changed" });
    await f.hub.sendUserMessage("itinerary", { topicId: first.id, expectedAssistantRevision: 0, requestId: id }, BG);
    const switched = await f.send(target.data, "continue trip");
    expect(switched.prompt).toContain("itinerary");
    expect(switched.prompt).not.toContain("independent development");
    expect(switched.sessionId).toBeUndefined();
    const back = await f.change(target.data, destination(agy));
    expect(back.status).toBe(200);
    const resumed = await f.send(back.data, "back again");
    expect(resumed.sessionId).toBe("antigravity-session-1");
    expect(resumed.prompt).toContain("continue trip");
    expect(resumed.prompt).not.toContain("itinerary");
    expect(f.runs).toHaveLength(5);
    expect(f.hub.getSettingsView().blocks.model.value.mainBrain?.clientId).toBe(pi.id);
    expect(f.apiInputs).toEqual([]);
  });

  it("pins a legacy session's known device and sole verified model when the new default is different", async () => {
    const f = await scenario();
    const first = await f.hub.createTopic("existing");
    await f.send(first, "legacy user");
    await f.choose(pi);
    await f.hub.harness.commit(async tx => {
      const state = await tx.doc(KuloStateDoc);
      const bindings = await tx.doc(MainBrainStateDoc);
      delete state.topics![first.id]!.assistant;
      const prior = bindings.sessions[String(first.conversationId)]!;
      delete prior.assistant;
      delete prior.fingerprint;
      delete bindings.byAssistant;
    }, BG);
    const next = await f.send(first, "legacy followup");
    expect(next.binding.kind).toBe("antigravity");
    expect(next.sessionId).toBeUndefined();
    expect(next.prompt).toContain("legacy user");
    const state = await f.hub.harness.snapshot(KuloStateDoc, BG);
    expect(state?.topics?.[first.id]?.assistant?.mainBrain).toMatchObject({ clientId: agy.id, modelId: "neon" });
  });

  it("preserves a working binding on failed probes, busy turns, wrong conversation and worker-only device", async () => {
    const f = await scenario();
    const t = await f.hub.createTopic("project plan");
    await f.send(t, "visible");
    const forged = destination(agy);
    forged.mainBrain!.posture = "federated_os";
    expect((await f.change(t, forged)).status).toBe(400);
    expect(f.probes).toHaveLength(0);
    f.controls.probeFailure = true;
    expect((await f.change(t, destination(pi))).status).toBe(409);
    f.controls.probeFailure = false;
    expect((await f.change({ ...t, conversationId: 777 }, destination(codex))).status).toBe(409);
    f.envs[0]!.capabilities = [];
    const member = await f.coder();
    await expect(f.hub.sendUserMessage("worker-only", { topicId: member.id })).rejects.toMatchObject({ code: "topic_assistant_unavailable" });
    expect((await f.send(t, "stays with agy")).sessionId).toBe("antigravity-session-1");
    f.controls.waiting = true;
    await f.hub.sendUserMessage("busy", { topicId: t.id }, BG);
    await waitFor(async () => f.runs.length === 3, 3000);
    expect((await f.change(t, destination(remote))).status).toBe(409);
    expect(f.probes).toEqual([pi.id]);
    await f.hub.abortForegroundTurn(t.id);
    f.controls.waiting = false;
    expect((await f.change(t, destination(remote))).status).toBe(200);
    expect(f.runs).toHaveLength(3);
  });

  it("passes only visible text between native and API providers and leaves conversation history readable", async () => {
    const f = await scenario();
    const t = await f.hub.createTopic("handover");
    await f.send(t, "first public goal");
    const cid = t.conversationId as ConversationId;
    await f.hub.harness.commit(async tx => {
      const answer = buildMainBrainAssistantMessage("VISIBLE_MARKER", "neon", Date.now());
      answer.content.push({ type: "thinking", thinking: "CLIENT_THOUGHTS" });
      await tx.appendEntry(cid, { kind: AssistantEntry.kind, model: [answer] });
      await tx.appendEntry(cid, { kind: "kulo.internal", data: {}, model: [{ role: "user", content: "INTERNAL_LOG", timestamp: Date.now() }] });
    }, BG);
    const pick = await f.change(t, apiChoice);
    expect(pick.status).toBe(200);
    await f.hub.sendUserMessage("API followup", { topicId: t.id, requestId: randomUUID(), expectedAssistantRevision: 1 }, BG);
    await waitFor(async () => (await f.hub.getTopicView(t.id)).messages.some(m => m.text === "api-answer"), 4000);
    const payload = f.apiInputs.at(-1)!;
    expect(payload).toContain("API followup");
    expect(payload).toContain("VISIBLE_MARKER");
    expect(payload).not.toMatch(/CLIENT_THOUGHTS|INTERNAL_LOG/);
    expect((await f.hub.getTopicView(t.id)).messages.some(m => m.text === "first public goal")).toBe(true);
    const next = await f.change(pick.data, destination(pi));
    expect(next.status).toBe(200);
    const actual = await f.send(next.data, "native followup");
    expect(actual.prompt).toContain("api-answer");
    expect(actual.prompt).not.toMatch(/CLIENT_THOUGHTS|INTERNAL_LOG/);
  });

  it("returns a worker report to its original native session without passing later API messages in either direction", async () => {
    const f = await scenario();
    const { hub } = f;
    const member = await saveFixtureMember(hub);
    const current = vi.mocked(hub.envManager.requestExternalAgent).getMockImplementation()!;
    let complete: (() => void) | undefined;
    const worker = installMockExternalWorker(hub, {
      kind: "opencode", confirmSelectedModel: true,
      onRun(run) { complete = () => { run.emitText("ORIGINAL_TASK_EVIDENCE"); run.finish("completed"); }; },
    });
    const work = worker.spy.getMockImplementation()!;
    worker.spy.mockImplementation(async (envId, req) => {
      if (req.operation === "run" ? !req.mainBrain : "runId" in req && worker.runs.has(req.runId)) return work(envId, req);
      return current(envId, req);
    });
    const topic = await hub.createTopic("review");
    await f.send(topic, "original user request");
    const ticket = await hub.dispatchTicket({
      commandId: randomUUID(), title: "Inspect", goal: "Inspect one file", acceptance: "Provide evidence",
      scope: "read-only", envId: "local", memberId: member.id, workspaceMode: "read_only", originConversationId: topic.conversationId,
    }, BG);
    await waitFor(async () => Boolean(complete), 4000);
    expect((await f.change(topic, apiChoice)).status).toBe(200);
    await hub.sendUserMessage("PRIVATE_NEW_OWNER", { topicId: topic.id, requestId: randomUUID() }, BG);
    await waitFor(async () => (await hub.getTopicView(topic.id)).messages.some(m => m.text === "api-answer"), 4000);
    complete!();
    const ticketRecord = async () => (await hub.harness.snapshot(KuloStateDoc, BG))!.tickets[ticket.id]!;
    await waitFor(async () => (await ticketRecord()).delegation?.review, 7000);
    expect(f.runs).toHaveLength(2);
    expect(f.runs[1]).toMatchObject({ sessionId: "antigravity-session-1", binding: { kind: "antigravity" } });
    expect(f.runs[1]!.prompt).toContain("ORIGINAL_TASK_EVIDENCE");
    expect(f.runs[1]!.prompt).not.toContain("PRIVATE_NEW_OWNER");
    expect((await ticketRecord()).delegation!.review?.runEpoch).toBe(1);
    await hub.sendUserMessage("Continue as API", { topicId: topic.id, requestId: randomUUID() }, BG);
    await waitFor(async () => f.apiInputs.length === 2, 4000);
    expect(f.apiInputs[1]).not.toMatch(/ORIGINAL_TASK_EVIDENCE|answer-2/);
  });

  it("starts a clean session after a verified account changes and rejects a mismatched Codex receipt", async () => {
    const f = await scenario();
    const t = await f.hub.createTopic("reset");
    await f.send(t, "first turn");
    f.clients[0]!.accountRef = "e".repeat(64);
    await f.provision();
    await f.choose(agy);
    expect((await f.send(t, "new account")).sessionId).toBeUndefined();
    const member = await f.coder();
    const run = await f.send(member, "independent member");
    expect(run.modelRequirement).toEqual({ modelId: "astra", accountRef: codex.accountRef, version: codex.version });
    f.controls.wrongModel = true;
    await f.hub.sendUserMessage("guarded", { topicId: member.id, requestId: randomUUID() }, BG);
    await waitFor(async () => (await f.hub.getTopicView(member.id)).live.runFailure?.detail?.includes("所选型号"), 4000);
    expect((await f.hub.getTopicView(member.id)).messages.some(m => m.text === "answer-4")).toBe(false);
    expect((await f.hub.harness.snapshot(MainBrainStateDoc, BG))?.sessions[String(t.conversationId)]?.clientId).toBe(agy.id);
    expect((await f.hub.harness.snapshot(KuloStateDoc, BG))?.topics?.[member.id]?.assistant?.mainBrain?.clientId).toBe(codex.id);
  });
});
