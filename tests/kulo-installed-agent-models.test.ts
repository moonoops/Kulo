import { UserEntry } from "@earendil-works/pi-durable";
import { KuloUserEntry } from "../packages/hub/src/chat-submissions.js";
import { memoryCheckpoint } from "../packages/hub/src/background-observation.js";
import { BuiltinMemoryDoc } from "../packages/hub/src/builtin-memory-service.js";
import { KuloWorkingMemoryDoc } from "../packages/hub/src/working-memory.js";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import * as P from "@kulo/protocol";
import { describe, expect, it, vi } from "vitest";
import { augmentedNativePath, resolveExternalExecutable } from "../packages/env/src/external-agent-drivers.js";
import { readExternalVersion } from "../packages/env/src/external-agent-rpc.js";
import { verifyBackstageSubscriptionGrant } from "../packages/hub/src/backstage-review-evidence.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { MainBrainStateDoc } from "../packages/hub/src/main-brain-state.js";
import { AssistantDoc } from "../packages/hub/src/assistant-state.js";
import { applyExternalClientUpdate, KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { SpecialistModels } from "../packages/hub/src/specialist-models.js";
import { thinkingBudgetForLevel } from "@earendil-works/pi-ai/api/simple-options";
import { createHubFixture, sendAndWait, toolResults, toolResultText, toolTurn, waitForTicketStatus, waitForTopicSettled } from "./helpers/hub-harness.js";
import { legacyPlanTopic } from "./helpers/legacy-plan-topic.js";
import { makeConnectorBatch, makeConnectorEvent, makeEnvDescriptor } from "./helpers/domain-fixtures.js";
import { createMockHttpServer } from "./helpers/net-ws-harness.js";
import { stubEnv, useTempDir, waitFor, writeJson } from "./helpers/temp-env.js";
import { picked } from "./selected-mentions.js";

type Run = Extract<P.ExternalAgentRequest, { operation: "run" }>;
type Call = Extract<P.ExternalAgentRequest, { operation: "model_complete" }>;
function client(kind: "pi" | "antigravity" | "dsh", envId = "local"): P.ExternalClientConnection {
  return {
    id: kind + ":" + envId, envId, kind, verifiedAt: 10, updatedAt: 10, version: "1.0.0",
    models: [{ id: kind === "pi" ? "catalog/model/a" : "neon", name: "Test", efforts: ["low", "medium", "high"] }],
    capabilities: { mainBrain: true, cancel: true, resume: true, models: true, permissions: true, collaboration: false, terminalEvidence: "native" },
  };
}
const pi = client("pi"), other = client("pi", "paired"), agy = client("antigravity"), dsh = client("dsh");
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
    id: c.envId, rootDir: localEnvRoot, capabilities: ["worker-isolation", "external-agents", P.EXTERNAL_AGENT_COMPLETION_CAPABILITY],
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
    hub.collaboration.saveAgent({ ...await agent(id), ...(id === "evolver" ? { enabled: true } : {}), assistant, ...allow && grant() });
  async function ask(id: string, text = "你好", selected?: P.WorkspaceAuthor) {
    const topicId = (await agent(id))?.topicId ?? id;
    const n = runs.length;
    await hub.sendUserMessage(text, { topicId, requestId: randomUUID(), ...selected && picked(text, selected) }, BG);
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
        ...(id === "evolver" && { enabled: true }),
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

    // Exercise the combined editor through the installed client too. Compare
    // the actual provider body, independent of the saved UI projection.
    const { api: editor } = await next.startHttpServer();
    for (const [override, effort] of [["medium", "medium"], [null, "high"]] as const) {
      const snapshot = await editor.get<{ subconsciousModel: P.SubconsciousModelView }>("/api/assistant/background-model");
      const { primaryRevision, memberRevision, modelRevision, rolesRevision, backgroundRevision } = snapshot.data.subconsciousModel;
      const result = await editor.post("/api/collaboration/agents", {
        id: "kulo", revision: primaryRevision, subconsciousModel: { assistant: null, thinkingLevelOverride: override,
          memberRevision, modelRevision, rolesRevision, backgroundRevision },
      });
      expect(result.status).toBe(200);
      const marker = randomUUID();
      expect(await next.hub.ambientModel.completeZeroToolJson({ ...query, userContent: marker })).toBe("fixture answer");
      const wire = provider.requests.map(r => JSON.parse(r.text)).filter(r => r.messages.some((m: {content: unknown}) => m.content === marker));
      expect(wire).toMatchObject([{ model: "demo", reasoning_effort: effort }]);
      expect(wire[0].tools).toBeUndefined();
    }
  }, 45_000);

  it("denies a verified DSH on all primary write paths and still routes direct and delegated member requests to it", async () => {
    const { hub, connect, startHttpServer, agent, ask, runs, save } = await fixture();
    await connect(dsh);
    const { api } = await startHttpServer();
    const selected = choice(dsh);
    const primary = await agent("kulo");
    const path = "/api/collaboration/agents";
    const attempted = await api.post(path, { id: primary.id, name: primary.name, revision: primary.revision,
      instructions: "", memory: "", assistant: selected });
    expect(attempted.status).toBe(400);
    expect(attempted.data).toMatchObject({ error: expect.stringContaining("重新选择") });
    const topic = await hub.createTopic("Classic");
    const change = { assistant: selected, expectedConversationId: topic.conversationId, expectedAssistantRevision: topic.assistantRevision ?? 0 };
    expect((await api.patch("/api/topics/" + topic.id, change)).status).toBe(400);
    const b = hub.getSettingsView().blocks.model;
    for (const provider of ["acp:dsh", "dsh", "acp:hermes", "acp:claude-code", "acp:opencode", "acp:openclaw", "acp:acp", "acp:codex"]) {
      const forged = { expectedRevision: b.revision, value: { mainBrain: { ...selected.mainBrain, provider } } };
      const result = await api.post("/api/settings/model", forged);
      expect(result.status).toBe(400);
      expect(result.data).toMatchObject({ error: expect.stringContaining("重新选择") });
    }
    expect(hub.getSettingsView().blocks.model.revision).toBe(b.revision);
    expect(await agent("kulo")).toEqual(primary);
    expect(() => verifyBackstageSubscriptionGrant({ mainBrain: selected.mainBrain!, externalClients: { [dsh.id]: dsh },
      grant: undefined, ambient: hub.ambientModel })).toThrow(expect.objectContaining({ code: "backstage_provider_unsupported" }));
    expect(runs).toHaveLength(0);
    const member = await api.post<P.WorkspaceAgent>(path, { name: "DSH", instructions: "Review only", memory: "", assistant: selected });
    expect(member.status).toBe(200);
    const direct = await ask(member.data.id);
    expect(direct).toMatchObject({ binding: { kind: "dsh", envId: "local" }, modelId: dsh.models[0]!.id });
    expect(direct.mainBrain?.staticPrompt).toContain("DSH");
    const group = await hub.collaboration.saveTopic({ title: "Team", members: ["kulo", member.data.id] });
    expect((await ask(group.id, "@DSH 你好", member.data)).binding.kind).toBe("dsh");
    await save("kulo", choice(agy));
    const card = await hub.dispatchTicket({ commandId: randomUUID(), memberId: member.data.id,
      title: "Review", scope: "read only", goal: "Review this request", workspaceMode: "read_only" });
    await waitForTicketStatus(hub, card.id, "ready");
    expect(runs.filter(r => !r.mainBrain)).toEqual([expect.objectContaining({
      binding: expect.objectContaining({ kind: "dsh" }), modelId: dsh.models[0]!.id, readOnly: true, allowSubagents: false,
    })]);
    const ticket = (await hub.harness.snapshot(KuloStateDoc, BG))!.tickets[card.id]!;
    expect(ticket.memberExecution).toMatchObject({ memberId: member.data.id, authorId: "kulo", mode: "delegated" });
    expect(ticket.relayAssistant?.mainBrain?.provider).toBe("acp:antigravity");
  });

  it("keeps the mobile root PATCH working after a desktop Agent edit and checks both the revision and primary binding", async () => {
    const { hub, connect, startHttpServer, agent, ask, save, runs } = await fixture();
    await connect(dsh);
    await save("kulo", choice(agy));
    const { api } = await startHttpServer();
    const root = (await hub.listTopics()).find(t => t.id === "root")!;
    expect(root.collaboration).toMatchObject({ kind: "direct", members: ["kulo"] });
    const change = (assistant: P.TopicAssistant) => api.patch<P.TopicSummary>("/api/topics/root", { assistant,
      expectedConversationId: root.conversationId, expectedAssistantRevision: root.assistantRevision ?? 0 });
    expect((await change(choice(dsh))).status).toBe(400);
    expect((await agent("kulo")).assistant).toMatchObject(choice(agy));
    expect(runs).toHaveLength(0);
    expect((await change(choice(pi))).status).toBe(200);
    expect((await change(choice(agy))).status).toBe(409);
    expect((await agent("kulo")).assistant).toMatchObject(choice(pi));
    expect((await ask("kulo")).binding.kind).toBe("pi");
  });

  it("retains old selections and history across restart and only resumes after an explicit change for that conversation", async () => {
    const { hub, stateDir, identityDir, localEnvRoot, close, connect } = await fixture();
    await sendAndWait(hub, "History before the upgrade");
    await connect(dsh);
    const classic = await hub.createTopic("Classic");
    const solo = await hub.collaboration.saveTopic({ title: "Only Kulo", members: ["kulo"] });
    const assistant = choice(dsh);
    await hub.harness.commit(async tx => {
      const st = await tx.doc(KuloStateDoc);
      const cfg = await tx.doc(KuloSettingsDoc);
      cfg.model.mainBrain = assistant.mainBrain;
      const topic = st.topics!.root!;
      topic.assistant = structuredClone(assistant);
      st.workspaceAgents!.kulo!.assistant = structuredClone(assistant);
      st.topics![classic.id]!.assistant = structuredClone(assistant);
      st.topics![solo.id]!.collaboration!.legacyAssistant = structuredClone(assistant);
      st.topics![solo.id]!.assistant = structuredClone(assistant);
      (await tx.doc(MainBrainStateDoc)).sessions[String(topic.conversationId)] = {
        sessionId: "old-dsh-session", envId: dsh.envId, clientId: dsh.id, assistant: structuredClone(assistant),
      };
    }, BG);
    await close();
    const resumed = await createHubFixture({ config: { stateDir, identityDir, localEnvRoot }, fallback: "Direct after reselection" });
    const h = resumed.hub, main = h._rt.mainBrain!.runner;
    const request = vi.spyOn(h.envManager, "requestExternalAgent").mockRejectedValue(new Error("unexpected external request"));
    const primary = (await h.collaboration.listAgents()).find(a => a.id === "kulo")!;
    expect(primary.assistant).toMatchObject(assistant);
    expect(h.getSettingsView().blocks.model.value.mainBrain).toMatchObject(assistant.mainBrain!);
    const current = h.getSettingsView().blocks.model;
    await expect(h.updateSettingsBlock("model", current.revision, { mainBrain: current.value.mainBrain })).rejects.toThrow("重新选择");
    await h.updateSettingsBlock("model", current.revision, { contextWindow: 128000, defaultModel: current.value.defaultModel });
    expect(h.getSettingsView().blocks.model.value.mainBrain).toMatchObject(assistant.mainBrain!);
    await expect(h.collaboration.saveAgent((await h.collaboration.listAgents())[0])).rejects.toThrow("重新选择");
    for (const topicId of ["root", classic.id, solo.id]) {
      await expect(h.sendUserMessage("Do not disclose", { topicId })).rejects.toMatchObject({ code: "topic_assistant_unavailable" });
    }
    await main.prewarm();
    await main.prewarm(dsh.envId, { envId: dsh.envId, kind: "dsh" });
    const cid = Number(h.rootConversation.id);
    await main.enqueueTurn({ topicId: "root", conversationId: cid, promptText: "Queued before upgrade" }).done;
    expect(main.getLiveOverlay(cid)?.runFailure?.message).toContain("重新选择");
    expect(request).not.toHaveBeenCalled();
    expect(resumed.scripted!.calls).toHaveLength(0);
    const history = (await h.getTopicView("root")).messages;
    expect(history.some(m => m.text === "History before the upgrade")).toBe(true);
    expect(history.some(m => m.text === "Do not disclose")).toBe(false);
    expect((await h.harness.snapshot(MainBrainStateDoc, BG))!.sessions[String(cid)]!.sessionId).toBe("old-dsh-session");
    const direct: P.TopicAssistant = { defaultProvider: "openai", defaultModel: "test-model", thinkingLevel: "off" };
    await h.collaboration.saveAgent({ ...(await h.collaboration.listAgents())[0], assistant: direct });
    await sendAndWait(h, "Fresh message");
    for (const before of [classic, solo]) {
      await expect(h.sendUserMessage("Still blocked", { topicId: before.id })).rejects.toThrow("重新选择");
      const topic = (await h.listTopics()).find(t => t.id === before.id)!;
      const changed = await h.patchTopic(before.id, { assistant: direct, expectedConversationId: topic.conversationId,
        expectedAssistantRevision: topic.assistantRevision ?? 0 });
      if (before.id === solo.id) expect(changed.collaboration?.legacyAssistant).toEqual(direct);
      await sendAndWait(h, "Fresh message", { topicId: before.id });
    }
    expect(resumed.scripted!.calls.map(c => c.modelId)).toEqual(["test-model", "test-model", "test-model"]);
    expect(request).not.toHaveBeenCalled();
  });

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
    const { save, ask, hub, agent } = await fixture();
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
      expect(req.mainBrain?.staticPrompt).toContain(id === "orchestrator" ? "Kulo's built-in plan management service" : "Your fixed role is Evolver");
      expect(req.mainBrain?.enabledMcpTools).not.toContain("kulo_dispatch");
    }
    const group = await legacyPlanTopic(hub, "Team", ["orchestrator", "evolver"]);
    const req = await ask(group.id, "@Evolver 你好", await agent("evolver"));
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
    expect(calls[0]).toMatchObject({ ...query, maxTokens: query.maxTokens + thinkingBudgetForLevel("medium"),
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

  it("keeps installed Pi timeout classification and progress in a single routing attempt", async () => {
    const { hub, save, send, stateDir } = await fixture();
    await save("orchestrator", choice(pi), true);
    const input = { ...query, diagnosticPurpose: "group_routing", throwOnFailure: true, diagnosticRequestId: "private-id" };
    send.mockRejectedValueOnce(Object.assign(new Error("private-error"), { code: "idle_timeout", firstResponseMs: 128 }));
    await expect(hub.ambientModel.completeDedicatedBackgroundJson(input)).rejects.toMatchObject({ code: "idle_timeout" });
    expect((await hub.ambientModel.status()).running).toBe(true);
    send.mockResolvedValueOnce({ type: "model_completion", modelId: pi.models[0]!.id, text: "private-answer", firstResponseMs: 64 });
    expect(await hub.ambientModel.completeDedicatedBackgroundJson(input)).toBe("private-answer");
    const rows = readFileSync(join(stateDir, "background-inference.jsonl"), "utf8").trim().split("\n")
      .map(s => JSON.parse(s)).filter(r => r.purpose === "group_routing");
    expect(rows.map(r => r.result)).toEqual(["started", "idle_timeout", "started", "ok"]);
    expect(rows[1]).toMatchObject({ provider: "acp:pi", effort: "medium", firstResponseMs: 128, id: rows[0].id });
    expect(rows[3]).toMatchObject({ firstResponseMs: 64, id: rows[2].id });
    expect(JSON.stringify(rows)).not.toContain("private-");
    expect(send.mock.lastCall![1]).not.toHaveProperty("diagnosticRequestId");
  });

  it("revokes the background grant on client verification, aborts on revocation and rejects offline devices", async () => {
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
    await expect(hub.collaboration.saveAgent({ ...await agent("orchestrator"), allowBackgroundInference: false }))
      .rejects.toMatchObject({ status: 400 });
    expect(inflight?.aborted).toBe(false);
    await hub.ambientModel.configure({ mode: "off" });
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

it("does not advance memory on truncated Pi reasoning, and commits once after an explicit effort correction", async () => {
  const summary = "I store all my ceramic tools in the blue shed.";
  let entryId = 0;
  const { hub, connect, save, send, stateDir, scripted } = await fixture(() => JSON.stringify({
    items: [{ category: "fact", scope: "global", summary, anchorEntryId: entryId }],
  }));
  const c = { ...pi, models: [{ ...pi.models[0]!, efforts: ["minimal", "xhigh"] }] };
  await connect(c);
  await save("orchestrator", choice(c, "xhigh"), true);
  const { harness, rootConversation, memoryRuntime } = hub, cid = rootConversation.id;
  entryId = await rootConversation.commit(async tx => {
    (await tx.doc(BuiltinMemoryDoc)).enabled = true;
    return +(await tx.appendEntry(UserEntry, cid, {
      model: [{ role: "user", content: summary, timestamp: Date.now() }],
    })).id;
  }, BG);
  const wm = () => harness.snapshot(KuloWorkingMemoryDoc, BG);
  const recover = () => memoryRuntime.memoryFlushExt.recoverPendingArchiveFlushes(BG);
  send.mockResolvedValueOnce({ type: "model_completion", modelId: c.models[0]!.id, text: "", failure: "output_length",
    effectiveMaxTokens: 4096, tokens: 4280, costUSD: 0 });
  await memoryRuntime.scheduleForArchive(+cid, entryId, BG);
  await waitFor(async () => (await wm())?.cursors[cid]?.flushPaused === "output_length" || undefined);
  expect((await wm())?.cursors[cid]).toMatchObject({ lastFlushedEntryId: 0, pendingTargetMaxEntryId: entryId });
  expect(await recover()).toBe(0);
  const calls = () => send.mock.calls.map(([, q]) => q).filter(q => q.operation === "model_complete");
  expect(calls()).toHaveLength(1);
  const planned = 2048 + thinkingBudgetForLevel("xhigh");
  expect(planned).toBeGreaterThan(4096);
  expect(calls()[0]).toMatchObject({ maxTokens: planned, thinkingLevel: "xhigh", reportBudget: true, reportUsage: true });
  await save("orchestrator", choice(c, "minimal"), true);
  await recover();
  harness.resume();
  await waitFor(async () => (await wm())?.cursors[cid]?.lastFlushedEntryId === entryId || undefined);
  expect(calls()).toHaveLength(2);
  expect(calls()[1]).toMatchObject({ maxTokens: 2048 + thinkingBudgetForLevel("minimal"), thinkingLevel: "minimal", userContent: calls()[0]!.userContent });
  expect((await wm())?.buckets.global).toMatchObject([{ summary }]);
  const rows = readFileSync(join(stateDir, "background-inference.jsonl"), "utf8").trim().split("\n")
    .map(s => JSON.parse(s)).filter(r => r.purpose === "memory_flush" && r.result !== "started");
  expect(rows).toMatchObject([
    { requestedTokens: 2048, budgetTokens: planned, effectiveMaxTokens: 4096, totalTokens: 4280, result: "output_length" },
    { result: "ok", totalTokens: 29 },
  ]);
  expect(JSON.stringify(rows)).not.toContain(summary);
  // The owner can inspect both outcomes after recovery. A provider response
  // and an actual working-memory commit are separate evidence.
  const truncated = { outcome: "not_committed", inference: { result: "output_length", effort: "xhigh",
    requestedTokens: 2048, budgetTokens: planned, effectiveMaxTokens: 4096, totalTokens: 4280 } };
  const recorded = { outcome: "committed", inserted: 1, inference: { result: "ok", effort: "minimal", totalTokens: 29 } };
  const checkpoint = memoryCheckpoint((await wm())?.cursors[cid], { memory: (await harness.snapshot(BuiltinMemoryDoc, BG))!, cid: +cid });
  expect(checkpoint).toMatchObject({ recent: [truncated, recorded] });
  expect(checkpoint).not.toHaveProperty("paused");
  expect(checkpoint?.recent?.map(r => r.inference.provider)).toEqual(["acp:pi", "acp:pi"]);
  expect(JSON.stringify(checkpoint)).not.toMatch(/ceramic|catalog|private|anchorEntryId|fingerprint|requestId/i);

  // A different role receives just this projection, only after one approval.
  const reviewer = await save("evolver", choice(other));
  const topic = (await hub.listTopics()).find(t => t.id === reviewer.topicId)!;
  const source = await harness.commit(async tx => +(await tx.appendEntry(KuloUserEntry, topic.conversationId as typeof cid,
    { data: { text: "检查记忆整理", attachments: [], kuloContentVersion: 1 } })).id, BG);
  const job = hub._rt.specialists.evolver.propose(topic.conversationId, source, { action: "observe", days: 7 });
  const card = await waitFor(async () => (await hub.uiCards.snapshot(topic.conversationId))
    .find(c => c.status === "ready" && c.title?.includes("复盘主对话")));
  expect(JSON.stringify(card)).toContain("记忆整理");
  await hub.submitUiAction({ cardId: card.cardId, actionId: card.actions.find(a => a.label === "确认")!.id,
    commandId: randomUUID(), revision: card.revision, values: {} });
  const reviewed = await job;
  expect(reviewed).toMatchObject({ result: { memoryMaintenance: checkpoint } });
  expect(JSON.stringify(reviewed)).not.toMatch(/ceramic|catalog|requestFingerprint|lastFlushed|anchorEntryId/);
  expect(calls()).toHaveLength(2);

  let environment = "";
  scripted!.setHandlers({ orchestrator: [
    toolTurn("kulo_status", { action: "environment" }),
    ctx => { environment = toolResultText(toolResults(ctx, "kulo_status").at(-1)); return "检查完成"; },
  ] });
  await sendAndWait(hub, "刚才记忆整理恢复了吗？", { requestId: randomUUID() });
  expect(JSON.parse(environment).runtime.memoryMaintenance).toEqual(checkpoint);
  expect(JSON.stringify(JSON.parse(environment).runtime.memoryMaintenance)).not.toMatch(/ceramic|requestFingerprint|catalog|private/);
});
