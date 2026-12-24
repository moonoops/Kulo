import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import * as P from "@kulo/protocol";
import { describe, expect, it, vi } from "vitest";
import { augmentedNativePath, resolveExternalExecutable } from "../packages/env/src/external-agent-drivers.js";
import { readExternalVersion } from "../packages/env/src/external-agent-rpc.js";
import { AssistantDoc } from "../packages/hub/src/assistant-state.js";
import { applyExternalClientUpdate, KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { SpecialistModels } from "../packages/hub/src/specialist-models.js";
import { ZERO_TOOL_THINKING_HEADROOM_TOKENS } from "../packages/hub/src/zero-tool-thinking.js";
import { createHubFixture, waitForTopicSettled } from "./helpers/hub-harness.js";
import { makeConnectorBatch, makeConnectorEvent, makeEnvDescriptor } from "./helpers/domain-fixtures.js";
import { createMockHttpServer } from "./helpers/net-ws-harness.js";
import { stubEnv, useTempDir, waitFor, writeJson } from "./helpers/temp-env.js";

type Run = Extract<P.ExternalAgentRequest, { operation: "run" }>;
type Call = Extract<P.ExternalAgentRequest, { operation: "model_complete" }>;
function client(kind: "pi" | "antigravity", envId = "local"): P.ExternalClientConnection {
  return {
    id: kind + ":" + envId, envId, kind, verifiedAt: 10, updatedAt: 10, version: "1.0.0",
    models: [{ id: kind === "pi" ? "catalog/model/a" : "neon", name: "Test", efforts: ["low", "medium", "high"] }],
    capabilities: { mainBrain: true, cancel: true, resume: true, models: true, permissions: true, collaboration: false, terminalEvidence: "native" },
  };
}
const pi = client("pi"), other = client("pi", "paired"), agy = client("antigravity");
function choice(c: P.ExternalClientConnection, thinkingLevel = "medium"): P.TopicAssistant {
  return { defaultModel: "", thinkingLevel, mainBrain: {
    clientId: c.id, provider: P.mainBrainProviderId(c.kind), modelId: c.models[0]!.id, thinkingLevel,
  } };
}
const query = { systemPrompt: "classify", userContent: "sample", maxTokens: 400 };
async function fixture(reply = (_: Call) => "reply") {
  const fx = await createHubFixture({ enableLocalEnv: true, fallback: "unexpected direct model" });
  const { hub, localEnvRoot } = fx;
  const envs = [pi, other].map(c => makeEnvDescriptor({
    id: c.envId, rootDir: localEnvRoot, capabilities: ["external-agents", P.EXTERNAL_AGENT_COMPLETION_CAPABILITY],
  }));
  vi.spyOn(hub.envManager, "listEnvs").mockReturnValue(envs);
  vi.spyOn(hub.envManager, "getEnvDescriptor").mockImplementation(id => envs.find(e => e.id === id));
  const runs: Run[] = [], calls: Call[] = [];
  const snapshots = new Map<string, P.ExternalAgentRun>();
  const send = vi.spyOn(hub.envManager, "requestExternalAgent").mockImplementation(async (env, req): Promise<P.ExternalAgentResponse> => {
    if (req.operation === "probe" || req.operation === "prewarm") {
      return { type: "detection", detection: { ...client(req.binding.kind === "pi" ? "pi" : "antigravity", env), installed: true, authenticated: true } };
    }
    if (req.operation === "model_complete") {
      expect(env).toBe(req.binding.envId);
      calls.push(req);
      return { type: "model_completion", text: reply(req), modelId: req.modelId, tokens: 29, costUSD: 0 };
    }
    if (req.operation === "run") {
      runs.push(req);
      const run: P.ExternalAgentRun = {
        id: req.requestId, taskId: req.taskId, runEpoch: req.runEpoch, kind: req.binding.kind,
        sessionId: req.sessionId ?? "session-" + runs.length, state: "completed", quiescent: true, confirmedModelId: req.modelId,
        text: "native answer " + runs.length, events: [], permissions: [], nextSequence: 1,
      };
      snapshots.set(run.id, run);
      return { type: "run", run };
    }
    if ("runId" in req && snapshots.has(req.runId)) return { type: "run", run: snapshots.get(req.runId)! };
    throw new Error("unexpected request " + req.operation);
  });
  async function connect(...clients: P.ExternalClientConnection[]) {
    await hub.harness.commit(async tx => {
      const cfg = await tx.doc(KuloSettingsDoc);
      for (const c of clients) applyExternalClientUpdate(cfg, cfg.revisions.roles, c.id, c, "test");
    }, BG);
    await hub.refreshLiveSettings();
  }
  await connect(pi, other, agy);
  const agent = async (id: string) => (await hub.collaboration.listAgents()).find(a => a.id === id)!;
  const grant = () => {
    const { model, roles } = hub.getSettingsView().blocks;
    return { allowBackgroundInference: true, expectedModelRevision: model.revision, expectedRolesRevision: roles.revision };
  };
  const save = async (id: string, assistant: P.TopicAssistant | null, allow = false) =>
    hub.collaboration.saveAgent({ ...await agent(id), assistant, ...allow && grant() });
  async function ask(id: string, text = "你好") {
    const topicId = (await agent(id))?.topicId ?? id;
    const n = runs.length;
    await hub.sendUserMessage(text, { topicId, requestId: randomUUID() }, BG);
    await waitFor(async () => {
      const view = await hub.getTopicView(topicId, BG);
      return !view.live.busy && view.messages.some(m => m.text === "native answer " + (n + 1));
    }, 6500);
    return runs[n]!;
  }
  const review = new SpecialistModels(hub.harness, hub.ambientModel);
  return { ...fx, grant, runs, calls, send, connect, envs, agent, save, ask, review };
}

describe("installed Agent routing", () => {
  const executable = resolveExternalExecutable("pi");
  it.skipIf(!executable)("sends the saved roles through the local Hub and installed Pi after restart", async () => {
    const source = useTempDir("kulo-pi-account-");
    stubEnv({ PI_CODING_AGENT_DIR: source });
    const provider = await createMockHttpServer(() => {
      const chunk = (delta: object, stop = false) => "data: " + JSON.stringify({
        id: "test-response", object: "chat.completion.chunk", created: 1, model: "demo",
        choices: [{ index: 0, delta, finish_reason: stop ? "stop" : null }],
        ...(stop && { usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } }),
      }) + "\n\n";
      return { headers: { "content-type": "text/event-stream" }, body:
        chunk({ role: "assistant", content: "fixture answer" }) + chunk({}, true) + "data: [DONE]\n\n" };
    });
    writeJson(join(source, "models.json"), { providers: { fixture: {
      api: "openai-completions", apiKey: "test", baseUrl: provider.origin + "/v1",
      models: [{ id: "demo", input: ["text"], reasoning: true }],
    } } });
    const modelConfig = { defaultModel: "", defaultProvider: "", gatewayDisabled: true };
    const fx = await createHubFixture({ enableLocalEnv: true, config: { model: modelConfig } });
    const { hub, stateDir, localEnvRoot, identityDir } = fx;
    const c: P.ExternalClientConnection = { ...pi, envId: hub.envManager.localEnvId, executable,
      version: await readExternalVersion(executable!, augmentedNativePath()),
      models: [{ id: "fixture/demo", name: "Demo", efforts: ["low", "medium", "high"] }] };
    await hub.harness.commit(async tx => {
      const cfg = await tx.doc(KuloSettingsDoc);
      applyExternalClientUpdate(cfg, cfg.revisions.roles, c.id, c, "test");
    }, BG);
    await hub.refreshLiveSettings();
    const { api } = await fx.startHttpServer();
    const efforts = { kulo: "high", orchestrator: "low", evolver: "medium" };
    for (const [id, effort] of Object.entries(efforts)) {
      const { revision, name } = (await hub.collaboration.listAgents()).find(a => a.id === id)!;
      const { model, roles } = hub.getSettingsView().blocks;
      const result = await api.post("/api/collaboration/agents", {
        id, name, revision, instructions: "", memory: "", assistant: choice(c, effort), expectedRolesRevision: roles.revision,
        expectedModelRevision: model.revision, ...(id === "orchestrator" && { allowBackgroundInference: true }),
      });
      expect(result.status, id + ": " + JSON.stringify(result.data)).toBe(200);
    }
    const group = await hub.collaboration.saveTopic({ title: "Private test group", members: ["kulo"] });
    const path = "/api/collaboration/efforts";
    const view = await api.get<P.WorkspaceEffortView>(path + "?topicId=" + group.id);
    expect(view.status).toBe(200);
    expect(view.data.members[0]?.options.map(o => o.id)).toEqual(["low", "medium", "high"]);
    const pin = { agentId: "kulo", topicId: group.id, revision: view.data.revision, thinkingLevel: "low" };
    expect((await api.post(path, pin)).status).toBe(200);
    await fx.close();
    const next = await createHubFixture({ enableLocalEnv: true, config: { stateDir, localEnvRoot, identityDir, model: modelConfig } });
    const review = new SpecialistModels(next.hub.harness, next.hub.ambientModel);
    const models = await review.resolveModels();
    for (const role of ["evolver", "orchestrator", "kulo"] as const) {
      const result = await review.complete({ ...query, role, model: models[role], bindingKey: models.bindingKey,
        signal: AbortSignal.timeout(12000) });
      expect(result).toMatchObject({ text: "fixture answer", model: "acp:pi/fixture/demo", tokens: 14 });
    }
    const requests = provider.requests.map(req => JSON.parse(req.text));
    expect(requests.map(r => r.reasoning_effort)).toEqual(["medium", "low", "high"]);
    for (const r of requests) {
      expect(r.tools).toBeUndefined();
      expect(r.messages).toEqual([{ role: "system", content: query.systemPrompt }, { role: "user", content: query.userContent }]);
    }
    const agents = await next.hub.collaboration.listAgents();
    for (const [id, effort] of Object.entries(efforts)) {
      const { topicId } = agents.find(a => a.id === id)!;
      const text = "Private chat test " + randomUUID();
      await next.hub.sendUserMessage(text, { topicId, requestId: randomUUID() }, BG);
      const view = await waitForTopicSettled(next.hub, topicId);
      expect(view.messages.some(m => m.role === "assistant" && m.text === "fixture answer")).toBe(true);
      const chat = provider.requests.map(r => JSON.parse(r.text)).find(r => JSON.stringify(r.messages).includes(text));
      expect(chat).toMatchObject({ model: "demo", reasoning_effort: effort });
      const tools = chat.tools?.map((t: { function: { name: string } }) => t.function.name);
      if (id !== "kulo") expect(tools).toContainEqual(expect.stringContaining(id === "evolver" ? "kulo_evolve" : "kulo_schedule"));
      if (id !== "evolver") expect(tools).not.toContainEqual(expect.stringContaining("kulo_evolve"));
    }
    const text = "Group chat test " + randomUUID();
    await next.hub.sendUserMessage(text, { topicId: group.id, requestId: randomUUID() }, BG);
    await waitForTopicSettled(next.hub, group.id);
    const groupChat = provider.requests.map(r => JSON.parse(r.text)).find(r => JSON.stringify(r.messages).includes(text));
    expect(groupChat).toMatchObject({ model: "demo", reasoning_effort: "low" });
  }, 45_000);

  it("updates both the Agent default and its external client effort without changing the selected client or consent", async () => {
    const { save, ask, hub, agent } = await fixture();
    for (const [id, model] of [["kulo", agy], ["orchestrator", pi]] as const) {
      const { topicId } = await save(id, choice(model, "high"), id === "orchestrator");
      const ws = hub.collaboration;
      const { revision } = await ws.getEfforts(topicId);
      await ws.saveEffort({ topicId, revision, agentId: id, thinkingLevel: "low" });
      expect((await agent(id)).assistant).toMatchObject(choice(model, "low"));
      expect(await ask(id)).toMatchObject({ binding: { kind: model.kind, envId: model.envId }, thinkingLevel: "low" });
    }
    expect(await hub.ambientModel.status()).toMatchObject({ running: true, clientId: pi.id });
  });
  it("uses the installed Pi or agy selected for Kulo without changing a following specialist to an external account", async () => {
    const { save, ask, hub, agent, connect } = await fixture();
    for (const c of [pi, agy]) {
      await save("kulo", choice(c, "high"));
      const req = await ask("kulo");
      expect(req).toMatchObject({ binding: { envId: c.envId, kind: c.kind }, thinkingLevel: "high", modelId: c.models[0]!.id });
      expect(req.sessionId).toBeUndefined();
      const planner = await agent("orchestrator");
      expect((await hub.listTopics()).find(t => t.id === planner.topicId)?.assistant?.mainBrain).toBeUndefined();
    }
    await connect({ ...pi, models: [{ id: pi.models[0]!.id, name: "Unknown effort" }] });
    await expect(save("kulo", choice(pi, "unrecognized"))).rejects.toMatchObject({ status: 400 });
  });

  it("allows only verified Pi for the two specialist chats and keeps groups scoped to the speaker", async () => {
    const { save, ask, hub } = await fixture();
    for (const id of ["orchestrator", "evolver"]) {
      await expect(save(id, choice(agy))).rejects.toMatchObject({ status: 400 });
      await expect(save(id, { defaultProvider: "acp:pi", defaultModel: "test-model", thinkingLevel: "off" }))
        .rejects.toMatchObject({ status: 400 });
      await expect(save(id, choice({ ...pi, id: "unknown" }))).rejects.toMatchObject({ status: 400 });
      await expect(save(id, choice(pi, "max"))).rejects.toMatchObject({ status: 400 });
      const c = id === "orchestrator" ? pi : other;
      await save(id, choice(c, "low"));
      const req = await ask(id);
      expect(req).toMatchObject({ binding: { kind: "pi", envId: c.envId }, modelId: "catalog/model/a",
        thinkingLevel: "low", mainBrain: { posture: "isolated_brain" } });
      expect(req.mainBrain?.staticPrompt).toContain("Your fixed role is " + (id === "orchestrator" ? "Orchestrator" : "Evolver"));
      expect(req.mainBrain?.enabledMcpTools).not.toContain("kulo_dispatch");
    }
    const group = await hub.collaboration.saveTopic({ title: "Team", members: ["orchestrator", "evolver"] });
    const req = await ask(group.id, "@Evolver 你好");
    expect(req.binding.envId).toBe(other.envId);
    for (const name of ["kulo_dispatch", "kulo_service", "kulo_schedule", "kulo_evolve"]) {
      expect(req.mainBrain?.enabledMcpTools).not.toContain(name);
    }
  });

  it("checks both settings revisions at consent and never sends local-only or chat-only input to Pi", async () => {
    const { hub, save, calls, startHttpServer, grant, connect } = await fixture();
    const planner = await save("orchestrator", choice(pi));
    const { api } = await startHttpServer();
    const body = () => ({ id: planner.id, revision: planner.revision, name: planner.name, ...grant() });
    const path = "/api/collaboration/agents";
    await expect(hub.ambientModel.completeZeroToolJson(query)).rejects.toThrow();
    const stale = body();
    await connect({ ...pi, verifiedAt: 11 });
    expect((await api.post(path, stale)).status).toBe(409);
    expect((await api.post(path, { ...body(), expectedRolesRevision: undefined })).status).toBe(409);
    expect((await api.post(path, body())).status).toBe(200);
    expect(await hub.ambientModel.status()).toMatchObject({ running: true, clientId: pi.id, providerId: "acp:pi" });
    await expect(hub.ambientModel.completeZeroToolJson({ ...query, localOnly: true })).rejects.toThrow();
    await expect(hub.ambientModel.completeZeroToolJson({ ...query, allowCloudFallback: false })).rejects.toThrow();
    expect(calls).toHaveLength(0);
    expect(await hub.ambientModel.completeZeroToolJson(query)).toBe("reply");
    expect(calls[0]).toMatchObject({ ...query, maxTokens: query.maxTokens + ZERO_TOOL_THINKING_HEADROOM_TOKENS,
      binding: { kind: "pi", verifiedAt: 11 }, thinkingLevel: "medium" });
    const revision = (await hub.ambientModel.status()).revision;
    await save("orchestrator", choice(pi, "high"));
    expect((await hub.ambientModel.status()).revision).toBe(revision);
    expect(await hub.ambientModel.completeZeroToolJson(query)).toBe("reply");
    expect(calls.at(-1)?.thinkingLevel).toBe("high");
    await save("orchestrator", choice(other, "high"));
    expect((await hub.ambientModel.status()).running).toBe(false);
    await expect(hub.ambientModel.completeZeroToolJson(query)).rejects.toThrow();
    expect(calls).toHaveLength(2);
  });

  it("revokes the background grant on client verification or explicit pause and rejects offline devices", async () => {
    const { hub, save, calls, connect, envs, send, agent } = await fixture();
    await save("orchestrator", choice(pi), true);
    expect(await hub.ambientModel.willUseCloudModel()).toBe(true);
    const persisted = () => hub.harness.snapshot(AssistantDoc, BG).then(d => d!.backgroundModel);
    const original = await persisted();
    expect(original).toMatchObject({ consent: "granted", clientId: pi.id, modelId: pi.models[0]!.id, bindingKey: expect.any(String) });
    envs[0]!.online = false;
    expect(await hub.ambientModel.status()).toMatchObject({ running: false, error: expect.stringContaining("Pi") });
    await expect(hub.ambientModel.completeZeroToolJson(query)).rejects.toThrow();
    envs[0]!.online = true;
    expect((await hub.ambientModel.status()).running).toBe(true);
    await connect({ ...pi, verifiedAt: 42 });
    expect((await persisted()).mode).toBe("off");
    await expect(hub.ambientModel.completeZeroToolJson(query)).rejects.toThrow();
    expect(calls).toHaveLength(0);
    await save("orchestrator", choice(pi), true);
    expect((await persisted()).bindingKey).not.toBe(original.bindingKey);
    let inflight: AbortSignal | undefined;
    send.mockImplementationOnce(async (_, __, signal) => {
      inflight = signal;
      return new Promise((_, reject) => signal!.addEventListener("abort", () => reject(signal!.reason)));
    });
    const blocked = expect(hub.ambientModel.completeZeroToolJson(query)).rejects.toThrow();
    await waitFor(() => !!inflight, 1000);
    await hub.collaboration.saveAgent({ ...await agent("orchestrator"), allowBackgroundInference: false });
    await blocked;
    expect(inflight?.aborted).toBe(true);
    expect(await persisted()).toMatchObject({ mode: "off", consent: "declined" });
  });

  it("does not silently reroute an approved comparison after changing device, model or verification", async () => {
    const { save, review, calls, connect, send } = await fixture();
    await save("kulo", choice(pi, "high"));
    await save("orchestrator", choice(other, "low"), true);
    await save("evolver", choice(pi, "medium"));
    const models = await review.resolveModels();
    const step = (role: "kulo" | "evolver" | "orchestrator") =>
      review.complete({ ...query, role, signal: AbortSignal.timeout(3000), model: models[role], bindingKey: models.bindingKey });
    for (const role of ["kulo", "orchestrator", "evolver"] as const) {
      expect(await step(role)).toMatchObject({ model: "acp:pi/catalog/model/a", tokens: 29, costUSD: 0 });
    }
    expect(calls.map(q => [q.binding.envId, q.thinkingLevel])).toEqual([["local", "high"], ["paired", "low"], ["local", "medium"]]);
    send.mockResolvedValueOnce({ type: "model_completion", modelId: "other/model", text: "wrong" });
    await expect(step("evolver")).rejects.toThrow();
    await connect({ ...pi, verifiedAt: 999 });
    await expect(step("evolver")).rejects.toMatchObject({ code: "specialist_binding_changed" });
    await save("evolver", choice(other));
    await expect(step("kulo")).rejects.toMatchObject({ code: "specialist_binding_changed" });
    expect(calls).toHaveLength(3);
  });

  it("runs a consented eight-call comparison with agy as Kulo and two Pi specialists without sharing raw events with agy", async () => {
    const guidance = "日程时间发生变动时提醒用户。";
    const appId = "example.calendar";
    const { hub, save, calls } = await fixture(({ systemPrompt: system, userContent: user }) => {
      if (system.includes("Improve only the short semantic guidance")) return JSON.stringify({ instructions: guidance });
      if (system.includes("评议一次提醒分拣对照")) return JSON.stringify({ advice: "样本少，先观察。" });
      if (!system.includes("Kulo event sorter")) throw new Error("unexpected prompt");
      const notify = system.includes(guidance) && user.includes("changed");
      return JSON.stringify({ title: "日程", digest: "会议时间", category: "schedule", situationKey: "calendar",
        urgency: "normal", disposition: notify ? "notify_brain" : "archive", matchedRuleIds: [] });
    });
    await save("kulo", choice(agy, "high"));
    await save("orchestrator", choice(pi, "low"), true);
    const reviewer = await save("evolver", choice(other));
    await hub.configureAssistantNotifications({ enabled: true });
    const service = hub._rt.specialists.evolver;
    const cid = (await hub.listTopics()).find(t => t.id === reviewer.topicId)!.conversationId;
    const card = async (label: string) => (await hub.uiCards.snapshot(cid))
      .find(c => c.status === "ready" && c.actions.some(a => a.label === label))!;
    const authorize = async () => {
      const c = await card("授权");
      const actionId = c.actions.find(a => a.label === "授权")!.id;
      const result = await hub.submitUiAction({ cardId: c.cardId, actionId, revision: c.revision, commandId: randomUUID(), values: {} });
      expect(result.card?.resultSummary).toBe("已授权");
    };
    let source = 0;
    for (const body of ["ordinary control", "validation changed", "training changed"]) {
      const { inserted } = await hub.assistantLedger.ingestBatch("local", makeConnectorBatch({
        events: [makeConnectorEvent({ appId, appLabel: "日程", threadHint: body, body })],
      }), s => s);
      hub.assistantSorter.enqueue(inserted);
      await hub.assistantSorter.flushAll();
      const [row] = await hub.assistantLedger.sorterHistory({ eventIds: [inserted[0]!.id] });
      expect(row?.decision.modelVersion).toBe("acp:pi/catalog/model/a");
      await service.propose(cid, ++source, { action: "feedback", digestIds: [row!.digest.id], expectedRuleIds: [], expectedNotify: body.includes("changed") });
      await authorize();
    }
    await service.propose(cid, ++source, { action: "experiment", appIds: [appId], maxCalls: 8 });
    expect(calls).toHaveLength(3);
    expect(JSON.stringify((await card("授权")).spec)).toContain("acp:antigravity/neon");
    await authorize();
    await service.drain();
    expect(calls.slice(3).map(c => [c.binding.kind, c.binding.envId, c.thinkingLevel])).toEqual([
      ["pi", "paired", "medium"], ...Array(6).fill(["pi", "local", "low"]), ["antigravity", "local", "high"],
    ]);
    expect(calls.at(-1)?.userContent).not.toContain("changed");
    expect(JSON.stringify((await card("采纳")).spec)).toContain("样本少，先观察。");
  });
});
