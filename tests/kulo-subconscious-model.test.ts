import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import * as P from "@kulo/protocol";
import { describe, expect, it, vi } from "vitest";
import { AssistantDoc } from "../packages/hub/src/assistant-state.js";
import { applyExternalClientUpdate, KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { backgroundOffer, agentSelection, chooseBackground, migrateBackground, SpecialistModels } from "../packages/hub/src/specialist-models.js";
import { backgroundKey } from "../packages/hub/src/subconscious-model.js";
import { createHubFixture, sendAndWait } from "./helpers/hub-harness.js";
import { makeEnvDescriptor } from "./helpers/domain-fixtures.js";

const status = "/api/assistant/background-model", save = "/api/collaboration/agents";
const direct: P.TopicAssistant = { defaultProvider: "openai", defaultModel: "test-model", thinkingLevel: "off" };
const query = { systemPrompt: "classify", userContent: "test", maxTokens: 512 };
function client(kind: "pi" | "antigravity", envId = "local"): P.ExternalClientConnection {
  return {
    id: kind + ":" + envId, envId, kind, verifiedAt: 1, updatedAt: 1, version: "1.0.0",
    models: [{ id: kind === "pi" ? "fixture/model-a" : "neon", name: "Test", efforts: ["low", "medium", "high"] }],
    capabilities: { mainBrain: true, cancel: true, resume: true, models: true, permissions: true, collaboration: false, terminalEvidence: "native" },
  };
}
const pi = client("pi"), other = client("pi", "paired"), agy = client("antigravity");
const external = (c: P.ExternalClientConnection, thinkingLevel = "high"): P.TopicAssistant =>
  ({ defaultModel: "", thinkingLevel, mainBrain: { provider: P.mainBrainProviderId(c.kind), modelId: c.models[0]!.id, clientId: c.id, thinkingLevel } });
type Call = Extract<P.ExternalAgentRequest, { operation: "model_complete" }>;
type ModelRead = { backgroundModel: P.AssistantBackgroundModelStatus; subconsciousModel: P.SubconsciousModelView };
async function setup(previous?: Pick<Awaited<ReturnType<typeof createHubFixture>>, "stateDir" | "identityDir" | "localEnvRoot">) {
  const fx = await createHubFixture({ enableLocalEnv: true, fallback: "direct", config: previous && {
    stateDir: previous.stateDir, identityDir: previous.identityDir, localEnvRoot: previous.localEnvRoot,
  } });
  const { hub } = fx;
  const { api } = await fx.startHttpServer();
  const envs = [pi, other].map(c => makeEnvDescriptor({ id: c.envId, rootDir: fx.localEnvRoot,
    capabilities: ["external-agents", "worker-isolation", P.EXTERNAL_AGENT_COMPLETION_CAPABILITY] }));
  vi.spyOn(hub.envManager, "getEnvDescriptor").mockImplementation(id => envs.find(e => e.id === id));
  vi.spyOn(hub.envManager, "listEnvs").mockReturnValue(envs);
  vi.spyOn(hub._rt.models, "checkAuth").mockResolvedValue({ type: "oauth" });
  const calls: Call[] = [];
  const send = vi.spyOn(hub.envManager, "requestExternalAgent").mockImplementation(async (env, req): Promise<P.ExternalAgentResponse> => {
    if (req.operation !== "model_complete") throw new Error(req.operation);
    expect(env).toBe(req.binding.envId);
    calls.push(req);
    return { type: "model_completion", text: "answer", modelId: req.modelId, tokens: 11 };
  });
  async function connect(...clients: P.ExternalClientConnection[]) {
    await hub.harness.commit(async tx => {
      const cfg = await tx.doc(KuloSettingsDoc);
      for (const c of clients) applyExternalClientUpdate(cfg, cfg.revisions.roles, c.id, c, "test");
    }, BG);
    await hub.refreshLiveSettings();
  }
  if (!previous) await connect(pi, other, agy);
  const agent = async (id = "kulo") => (await hub.collaboration.listAgents()).find(a => a.id === id)!;
  const changeMain = async (assistant: P.TopicAssistant) => hub.collaboration.saveAgent({ ...await agent(), assistant });
  const read = async () => {
    const { data } = await api.get<ModelRead>(status);
    expect(data.subconsciousModel).toBeDefined();
    return data;
  };
  const draft = async (patch: Partial<P.SubconsciousModelInput> = {}): Promise<P.KuloSubconsciousEdit> => {
    const { primaryRevision, managed: _managed, consent: _consent, ...model } = (await read()).subconsciousModel;
    return { id: "kulo", revision: primaryRevision, subconsciousModel: { ...model, ...patch } };
  };
  const complete = () => hub.ambientModel.completeZeroToolJson(query);
  return { ...fx, api, calls, envs, send, connect, agent, changeMain, read, draft, complete };
}

describe("Kulo subconscious selection and consent", () => {
  it("rejects a paused or unapproved selection without changing either model", async () => {
    const { api, draft, read, agent, hub } = await setup();
    const initial = await read();
    expect((await api.post(save, await draft())).status).toBe(409);
    expect(await read()).toEqual(initial);
    expect((await api.post(save, await draft({ consent: "grant" }))).status).toBe(200);
    const before = await read(), main = await agent(), pending = await draft();
    expect(before.backgroundModel.running).toBe(true);
    expect((await api.post(save, { ...pending, subconsciousModel: { ...pending.subconsciousModel, consent: "pause" } })).status).toBe(400);
    expect((await api.post(save, await draft({ assistant: external(pi) }))).status).toBe(409);
    for (const client of [other, agy]) {
      expect((await api.post(save, { ...pending, name: "Changed", assistant: external(client) })).status).toBe(409);
    }
    expect(await agent()).toEqual(main);
    expect(await read()).toEqual(before);
    await hub.harness.commit(async tx => { (await tx.doc(AssistantDoc)).backgroundModel.selectionStamp = "stale"; }, BG);
    expect((await read()).subconsciousModel.consent).toBe("stale");
    expect((await api.post(save, await draft({ assistant: direct }))).status).toBe(409);
    expect((await read()).subconsciousModel.consent).toBe("stale");
  });

  it("uses the requested direct model effort at dispatch and restores inheritance", async () => {
    const catalog = [{ id: direct.defaultModel, reasoning: true }];
    const sent: (string | undefined)[] = [];
    const fx = await createHubFixture({
      scripted: { models: catalog }, config: { model: { subscriptionModels: { openai: catalog } } },
      respond: (_, { options }) => { sent.push(options?.reasoning); return "response"; },
    });
    const { hub } = fx, { api } = await fx.startHttpServer();
    vi.spyOn(hub._rt.models, "checkAuth").mockResolvedValue({ type: "oauth" });
    for (const level of ["low", null] as const) {
      const snapshot = await api.get<ModelRead>(status);
      const { primaryRevision, memberRevision, modelRevision, rolesRevision, backgroundRevision } = snapshot.data.subconsciousModel;
      const result = await api.post(save, { id: "kulo", revision: primaryRevision,
        ...(level && { name: "Kulo", assistant: { ...direct, thinkingLevel: "high" } }),
        subconsciousModel: { assistant: null, thinkingLevelOverride: level, ...(level && { consent: "grant" }),
          memberRevision, modelRevision, rolesRevision, backgroundRevision },
      });
      expect(result.status).toBe(200);
      expect(await hub.ambientModel.completeZeroToolJson(query)).toBe("response");
    }
    expect(sent).toEqual(["low", "high"]);
  });

  it("distinguishes a committed model edit from a failed live settings refresh", async () => {
    const { hub, api, draft, read } = await setup();
    const body = { ...await draft({ consent: "grant", assistant: external(other) }), name: "Updated", assistant: external(pi) };
    const refresh = vi.spyOn(hub, "refreshWorkspaceSettings").mockRejectedValueOnce(new Error("internal detail"));
    const result = await api.post(save, body);
    expect(result.data).toMatchObject({ code: "agent_saved_refresh_failed", saved: true });
    expect(JSON.stringify(result.data)).not.toContain("internal detail");
    expect((await read()).subconsciousModel).toMatchObject({ consent: "granted", assistant: external(other) });
    expect((await api.post(save, body)).status).toBe(409);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("invalidates a versioned legacy choice after switching away and back to the same direct pin", async () => {
    const { api, draft, read } = await setup();
    expect((await api.post(save, await draft({ assistant: direct, consent: "grant" }))).status).toBe(200);
    const prior = (await read()).backgroundModel.revision;
    for (const assistant of [null, direct]) {
      expect((await api.post(save, await draft({ assistant }))).status).toBe(200);
      expect((await read()).backgroundModel.running).toBe(true);
    }
    expect((await api.post(status, { mode: "off", expectedRevision: prior })).status).toBe(409);
    expect((await read()).backgroundModel.running).toBe(true);
  });

  it("does not offer an unrelated API account when the saved primary is Pi or agy", async () => {
    const { hub, changeMain } = await setup();
    for (const c of [pi, agy]) {
      await changeMain(external(c));
      const st = (await hub.harness.snapshot(KuloStateDoc, BG))!;
      const cfg = (await hub.harness.snapshot(KuloSettingsDoc, BG))!;
      const doc = (await hub.harness.snapshot(AssistantDoc, BG))!;
      // The legacy service identity must not be granted a Pi chat just because Kulo uses Pi.
      expect(agentSelection(st, cfg, "orchestrator")?.mainBrain).toBeUndefined();
      expect(backgroundOffer(st, cfg, doc.backgroundModel)).toBeUndefined();
    }
  });
  it("saves both models once, follows the exact verified Pi at a separate effort and ignores group effort", async () => {
    const { agent, api, calls, complete, hub, read, draft } = await setup();
    const main = await agent();
    const change = await draft({ assistant: null, consent: "grant", thinkingLevelOverride: "low" });
    const { status: code } = await api.post(save, { ...change, name: main.name, assistant: external(other), instructions: "", memory: "" });
    expect(code).toBe(200);
    const saved = await read();
    expect(saved.backgroundModel).toMatchObject({ selection: "follow", legacyEditable: false, clientId: other.id, running: true, thinkingLevel: "low" });
    expect(saved.subconsciousModel).toMatchObject({ assistant: null, thinkingLevelOverride: "low", consent: "granted" });
    expect(JSON.stringify(saved)).not.toContain("bindingKey");
    const topic = await hub.collaboration.saveTopic({ title: "one", members: ["kulo"] });
    const group = await hub.collaboration.getEfforts(topic.id);
    await hub.collaboration.saveEffort({ topicId: topic.id, agentId: "kulo", revision: group.revision, thinkingLevel: "medium" });
    await expect(complete()).resolves.toBe("answer");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ binding: { envId: "paired" }, modelId: "fixture/model-a", thinkingLevel: "low" });
    expect((await agent()).assistant).toMatchObject(external(other));
    expect((await agent("orchestrator")).assistant).toBeUndefined();
    expect((await api.post(save, await draft({ thinkingLevelOverride: null }))).status).toBe(200);
    await complete();
    expect(calls[1]?.thinkingLevel).toBe("high");
    const root = await hub.collaboration.getEfforts("root");
    await hub.collaboration.saveEffort({ topicId: "root", agentId: "kulo", revision: root.revision, thinkingLevel: "medium" });
    await complete();
    expect(calls[2]?.thinkingLevel).toBe("medium");
  });

  it("does not revoke an in-flight Pi grant when a follower's effort changes", async () => {
    const { changeMain, hub, api, draft, read, calls, complete } = await setup();
    await changeMain(external(pi));
    expect((await api.post(save, await draft({ consent: "grant" }))).status).toBe(200);
    const revision = (await read()).backgroundModel.revision;
    const rebind = vi.spyOn(hub.ambientModel, "bindingChanged");
    const stale = await draft({ thinkingLevelOverride: "medium" });
    await changeMain(external(pi, "medium"));
    expect((await api.post(save, stale)).status).toBe(409);
    await complete();
    expect((await api.post(save, await draft({ thinkingLevelOverride: "low" }))).status).toBe(200);
    expect((await read()).backgroundModel).toMatchObject({ revision, running: true, thinkingLevel: "low" });
    expect(rebind).not.toHaveBeenCalled();
    await complete();
    expect(calls.map(c => c.thinkingLevel)).toEqual(["medium", "low"]);
  });

  it("does not expose a Pi follow grant to a Hub that can only interpret fixed Pi connections", async () => {
    const f = await setup();
    await f.changeMain(external(pi));
    expect((await f.api.post(save, await f.draft({ consent: "grant" }))).status).toBe(200);
    const persisted = async (h: typeof f.hub) => (await h.harness.snapshot(AssistantDoc, BG))!.backgroundModel;
    // The old reader requires a bindingKey for Pi. Its keyless migration only
    // applies to direct APIs. It must not see a usable fixed Pi authorization.
    expect((await persisted(f.hub)).bindingKey).toBeUndefined();
    await f.close();
    const restarted = await setup(f);
    await restarted.complete();
    expect(restarted.calls).toHaveLength(1);
    expect((await restarted.api.post(status, { mode: "off" })).status).toBe(409);
    const legacyDisconnect = await restarted.api.post(status, { mode: "off", onlyIfProviderId: "openai", expectedRevision: 1 });
    expect(legacyDisconnect.status).toBe(200);
    expect((await restarted.read()).backgroundModel.running).toBe(true);
    expect((await restarted.api.post(save, await restarted.draft({ assistant: external(pi) }))).status).toBe(200);
    expect((await persisted(restarted.hub)).bindingKey).toBeDefined();
    expect((await restarted.api.post(save, await restarted.draft({ assistant: null }))).status).toBe(200);
    expect((await persisted(restarted.hub)).bindingKey).toBeUndefined();
    await restarted.hub.harness.commit(async tx => { await migrateBackground(tx, await tx.doc(KuloSettingsDoc), true); }, BG);
    await expect(restarted.complete()).rejects.toThrow();
    expect((await restarted.api.post(status, { mode: "kulo-provider", providerId: "openai", modelId: "test-model" })).status).toBe(409);
    expect(restarted.calls).toHaveLength(1);
  });

  it("retires a legacy direct approval card even when a Pi follow grant has the same revision", async () => {
    const f = await setup();
    const offer = await f.hub.harness.commit(async tx => backgroundOffer(await tx.doc(KuloStateDoc),
      await tx.doc(KuloSettingsDoc), (await tx.doc(AssistantDoc)).backgroundModel), BG);
    expect(offer).toBeDefined();
    await f.changeMain(external(pi));
    expect((await f.api.post(save, await f.draft({ consent: "grant" }))).status).toBe(200);
    const follow = (await f.hub.harness.snapshot(AssistantDoc, BG))!.backgroundModel;
    // Recreate the older Hub's view of an unrecognized grant at this revision.
    await f.hub.harness.commit(async tx => {
      (await tx.doc(AssistantDoc)).backgroundModel = { mode: "off", revision: follow.revision };
      (await tx.doc(KuloStateDoc)).workspaceAgents!.orchestrator!.assistant = { ...direct };
    }, BG);
    const cid = f.hub.rootConversation.id;
    const binding = { kind: "background" as const, offer: { ...offer!, revision: follow.revision } };
    const cardId = await f.hub._rt.specialists.cards.show(cid, binding, "旧版授权", "待确认");
    expect((await f.hub.uiCards.get(cardId))?.status).toBe("ready");
    await f.hub.harness.commit(async tx => {
      (await tx.doc(AssistantDoc)).backgroundModel = structuredClone(follow);
      delete (await tx.doc(KuloStateDoc)).workspaceAgents!.orchestrator!.assistant;
    }, BG);
    await expect(f.hub._rt.specialists.cards.show(cid, binding, "旧版授权", "待确认", ["approve"])).rejects.toMatchObject({ status: 409 });
    await f.close();
    const next = await setup(f);
    expect((await next.hub.uiCards.get(cardId))?.status).toBe("cancelled");
    await expect(next.hub.harness.commit(tx => chooseBackground(tx, binding.offer, true), BG)).rejects.toMatchObject({ status: 409 });
    expect(await next.complete()).toBe("answer");
    expect(next.calls).toHaveLength(1);
    expect(next.scripted!.calls).toHaveLength(0);
  });

  it("keeps both old selections if a managed deployment starts before the grant is accepted", async () => {
    const { hub, draft, api, read, agent } = await setup();
    const body = { ...await draft({ consent: "grant", assistant: external(pi) }), name: "Updated", assistant: external(other) };
    const before = await read(), saved = await agent();
    vi.spyOn(hub.ambientModel, "deploying", "get").mockReturnValue(true);
    expect((await api.post(save, body)).status).toBe(409);
    expect(await read()).toEqual(before);
    expect(await agent()).toEqual(saved);
  });

  it("freezes verified legacy direct grants on upgrade, retaining the previous effort, name, topics and other members", async () => {
    const old = await setup();
    await old.changeMain(external(pi));
    const plan = await old.agent("orchestrator");
    const topicId = plan.topicId;
    await old.hub.collaboration.saveAgent({ ...plan, name: "旧服务" });
    const custom = await old.hub.collaboration.saveAgent({ name: "Orchestrator", instructions: "test", memory: "" });
    await old.hub.harness.commit(async tx => {
      const cfg = await tx.doc(KuloSettingsDoc);
      const doc = await tx.doc(AssistantDoc);
      doc.backgroundModel = { mode: "kulo-provider", revision: 19, providerId: "openai", modelId: "test-model",
        bindingKey: backgroundKey(cfg, "openai", "test-model"), consent: "granted" };
      const st = await tx.doc(KuloStateDoc);
      expect(st.workspaceAgents?.orchestrator?.assistant).toBeUndefined();
    }, BG);
    await old.close();
    const first = await setup(old);
    const snapshot = await first.read();
    expect(snapshot.subconsciousModel).toMatchObject({ assistant: direct, consent: "granted" });
    expect(snapshot.backgroundModel).toMatchObject({ selection: "fixed", providerId: "openai", legacyEditable: true, revision: 19 });
    expect(await first.agent()).toMatchObject({ assistant: external(pi) });
    expect(await first.agent(custom.id)).toMatchObject(custom);
    expect(await first.agent("orchestrator")).toMatchObject({ topicId, name: "旧服务", assistant: direct });
    await first.complete();
    expect(first.calls).toHaveLength(0);
    await first.close();
    const second = await setup(first);
    expect((await second.read()).subconsciousModel).toEqual(snapshot.subconsciousModel);
    expect(await second.agent(custom.id)).toMatchObject(custom);
    expect((await second.hub.collaboration.listAgents()).map(a => a.id)).toEqual(["kulo", "orchestrator", "evolver", custom.id]);
    await second.changeMain(external(agy));
    await second.complete();
    expect(second.calls).toHaveLength(0);
  });

  it("pauses ambiguous grants, restores and failovers without transferring consent", async () => {
    const old = await setup();
    await old.hub.harness.commit(async tx => {
      const doc = await tx.doc(AssistantDoc);
      doc.backgroundModel = { mode: "kulo-provider", providerId: "openai", modelId: "test-model", revision: 15 };
    }, BG);
    await old.close();
    const next = await setup(old);
    expect((await next.read()).backgroundModel).toMatchObject({ mode: "off", running: false });
    await expect(next.complete()).rejects.toThrow();
    expect(next.scripted!.calls).toHaveLength(0);
    expect((await next.api.post(save, await next.draft({ assistant: direct, consent: "grant" }))).status).toBe(200);
    await next.hub.harness.commit(async tx => { await migrateBackground(tx, await tx.doc(KuloSettingsDoc), true); }, BG);
    await expect(next.complete()).rejects.toThrow();
    expect(await next.agent("orchestrator")).toMatchObject({ assistant: direct });
    expect(next.scripted!.calls).toHaveLength(0);
  });

  it.each(["wrong owner", "orphan", "wrong member id"] as const)("keeps root chat available with damaged service history (%s)", async damage => {
    const first = await setup();
    expect((await first.api.post(save, await first.draft({ assistant: direct, consent: "grant" }))).status).toBe(200);
    expect((await sendAndWait(first.hub, "保留旧对话")).status).toBe("done");
    const old = await first.agent("orchestrator");
    const cid = await first.hub.harness.commit(async tx => {
      const st = await tx.doc(KuloStateDoc);
      const cid = st.topics![old.topicId]!.conversationId;
      if (damage === "wrong owner") st.conversationToTopic![String(cid)] = st.workspaceAgents!.evolver!.topicId;
      else if (damage === "orphan") delete st.workspaceAgents!.orchestrator;
      else st.workspaceAgents!.orchestrator!.id = "evolver";
      return cid;
    }, BG);
    await first.close();
    const next = await setup(first);
    const { hub, api } = next;
    expect((await api.get(status)).status).toBe(409);
    expect((await hub.getAssistantWorkspace()).backgroundModel?.error).toContain("历史");
    expect((await hub.ambientModel.status()).running).toBe(false);
    await expect(next.complete()).rejects.toThrow();
    expect(next.scripted!.calls).toHaveLength(0);
    expect((await api.post(status, { mode: "kulo-provider", providerId: "openai", modelId: "test-model" })).status).toBe(409);
    expect((await hub.collaboration.listAgents()).map(a => a.id)).toEqual(["kulo", "evolver"]);
    await next.changeMain(direct);
    expect((await sendAndWait(hub, "继续聊")).status).toBe("done");
    const messages = (await hub.getTopicView("root")).messages.map(m => m.text);
    expect(messages).toEqual(expect.arrayContaining(["保留旧对话", "继续聊"]));
    const state = (await hub.harness.snapshot(KuloStateDoc, BG))!;
    expect(state.workspaceAgents!.orchestrator?.topicId).toBe(damage === "orphan" ? undefined : old.topicId);
    expect(state.conversationToTopic![String(cid)]).toBe(damage === "wrong owner" ? state.workspaceAgents!.evolver!.topicId : old.topicId);
    expect(state.topics![old.topicId]!.conversationId).toBe(cid);
  });

  it("preserves a Pi pin across main edits but suspends following on agy, rejects old editors and old approval cards", async () => {
    const { hub, calls, draft, complete, changeMain, read, agent, api } = await setup();
    const state = (await hub.harness.snapshot(KuloStateDoc, BG))!, cfg = (await hub.harness.snapshot(KuloSettingsDoc, BG))!;
    const old = backgroundOffer(state, cfg, (await hub.harness.snapshot(AssistantDoc, BG))!.backgroundModel)!;
    expect(old).toBeDefined();
    await changeMain(external(pi));
    expect((await api.post(save, await draft({ assistant: external(pi, "low"), consent: "grant" }))).status).toBe(200);
    await changeMain(external(agy));
    await complete();
    expect(calls[0]).toMatchObject({ binding: { kind: "pi" }, thinkingLevel: "low" });
    await expect(hub.harness.commit(tx => chooseBackground(tx, old, true), BG)).rejects.toMatchObject({ status: 409 });
    const current = (await read()).backgroundModel;
    expect((await api.post(status, { mode: "kulo-provider", providerId: "openai", modelId: "test-model",
      expectedRevision: current.revision })).status).toBe(409);
    const oldEditor = await agent("orchestrator");
    expect((await api.post(save, { id: oldEditor.id, revision: oldEditor.revision, name: oldEditor.name, assistant: direct })).status).toBe(409);
    await changeMain(external(pi));
    expect((await api.post(save, await draft({ assistant: null, thinkingLevelOverride: null }))).status).toBe(200);
    await complete();
    expect(calls[1]?.thinkingLevel).toBe("high");
    await changeMain(external(agy));
    expect((await read()).backgroundModel).toMatchObject({ selection: "follow", running: false, mode: "off" });
    await expect(complete()).rejects.toThrow();
    await changeMain(external(pi));
    await expect(complete()).rejects.toThrow();
    expect(calls).toHaveLength(2);
  });

  it("compares both windows and every version in one transaction and preserves drafts on failure", async () => {
    const { agent, api, draft, read, connect } = await setup();
    const first = await draft({ assistant: external(pi, "low"), consent: "grant" });
    const main = await agent();
    const second = { ...first, name: "stale draft", instructions: "", memory: "", assistant: external(other) };
    expect((await api.post(save, first)).status).toBe(200);
    expect((await api.post(save, second)).status).toBe(409);
    expect(await agent()).toEqual(main);
    const before = await read();
    const fresh = await draft();
    for (const field of ["memberRevision", "backgroundRevision", "modelRevision", "rolesRevision"] as const) {
      const invalid = { ...fresh.subconsciousModel, [field]: fresh.subconsciousModel[field] + 1 };
      expect((await api.post(save, { ...second, subconsciousModel: invalid })).status, field).toBe(409);
    }
    for (const patch of [{ random: true }, { consent: true }, { assistant: { ...external(agy) } },
      { assistant: { ...external(pi), mainBrain: { ...external(pi).mainBrain, extra: true } } },
      { assistant: external(pi, "max") }, { assistant: { ...external(pi), thinkingLevel: "low" } }]) {
      expect((await api.post(save, { ...second, subconsciousModel: { ...fresh.subconsciousModel, ...patch } })).status).toBe(400);
    }
    expect((await api.post(save, { ...fresh, id: "evolver" })).status).toBe(400);
    expect(await agent()).toEqual(main);
    expect(await read()).toEqual(before);
    await connect({ ...pi, verifiedAt: 9 });
    expect((await api.post(save, { ...second, subconsciousModel: { ...fresh.subconsciousModel, consent: "grant" } })).status).toBe(409);
    expect((await read()).backgroundModel.running).toBe(false);
    expect((await agent()).name).toBe(main.name);
  });

  it("does not dispatch after revocation and discards a late answer; cannot redirect to another offline client", async () => {
    const { api, draft, complete, calls, hub, send, envs, read } = await setup();
    const enable = () => draft({ assistant: external(other), consent: "grant" }).then(body => api.post(save, body));
    expect((await enable()).status).toBe(200);
    const revoke = () => hub.ambientModel.configure({ mode: "off" });
    await expect(hub.ambientModel.completeZeroToolJson({ ...query, beforeSend: async () => {
      expect((await revoke()).mode).toBe("off");
    } })).rejects.toThrow();
    expect(calls).toHaveLength(0);
    expect((await enable()).status).toBe(200);
    send.mockImplementationOnce(async () => {
      expect((await revoke()).mode).toBe("off");
      return { type: "model_completion", text: "late", modelId: other.models[0]!.id };
    });
    await expect(complete()).rejects.toThrow();
    expect((await read()).subconsciousModel).toMatchObject({ consent: "declined", assistant: external(other) });
    expect((await api.post(save, await draft())).status).toBe(409);
    expect((await read()).subconsciousModel.consent).toBe("declined");
    expect((await enable()).status).toBe(200);
    envs[1]!.online = false;
    expect((await read()).backgroundModel).toMatchObject({ running: false, clientId: other.id });
    await expect(complete()).rejects.toThrow();
    expect(calls).toHaveLength(0);
    envs[1]!.online = true;
    expect(await complete()).toBe("answer");
    expect(calls[0]?.binding.envId).toBe("paired");
  });

  it("never lets an effort-only edit change an already approved Evolver comparison", async () => {
    const { api, draft, hub, read } = await setup();
    const evolver = (await hub.collaboration.listAgents()).find(a => a.id === "evolver")!;
    await hub.collaboration.saveAgent({ ...evolver, enabled: true });
    const models = new SpecialistModels(hub.harness, hub.ambientModel);
    expect((await api.post(save, await draft({ assistant: external(pi, "low"), consent: "grant" }))).status).toBe(200);
    const before = await models.resolveModels();
    expect((await api.post(save, await draft({ assistant: external(pi, "high") }))).status).toBe(200);
    const after = await models.resolveModels();
    expect(after.orchestrator).toBe(before.orchestrator);
    expect(after.bindingKey).not.toBe(before.bindingKey);
    expect((await read()).subconsciousModel.consent).toBe("granted");
    await expect(models.complete({ role: "orchestrator", model: before.orchestrator, bindingKey: before.bindingKey,
      ...query, signal: new AbortController().signal })).rejects.toMatchObject({ status: 409 });
  });
});
