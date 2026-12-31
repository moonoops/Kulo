import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type * as P from "@kulo/protocol";
import { describe, expect, it } from "vitest";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { initialAgentAssistant, isAssistantAvailable, legacyAssistant, validateTopicAssistant } from "../packages/hub/src/topic-assistant.js";
import { workspaceRoute } from "../packages/hub/src/workspace-routing.js";
import { createHubFixture, sendAndWait } from "./helpers/hub-harness.js";

const draft = (name: string) => ({ name, instructions: "", memory: "" });
const first: P.TopicAssistant = { defaultProvider: "openai", defaultModel: "test-model", thinkingLevel: "off" };
const second = { ...first, defaultModel: "other" };
const two = {
  scripted: { models: [{ id: first.defaultModel }, { id: second.defaultModel }] },
  config: { model: { subscriptionModels: { openai: [{ id: first.defaultModel }, { id: second.defaultModel }] } } },
};
const provider = (id: string) => ({
  id, name: id, baseUrl: "http://127.0.0.1:2/v1", api: "openai-completions" as const, models: [{ id: "same-name" }],
});

describe("independent workspace models", () => {
  it("copies Kulo once, routes each member separately and keeps the primary model after an archive", async () => {
    const { hub, scripted } = await createHubFixture(two);
    const ws = hub.collaboration;
    const [main] = await ws.listAgents();
    expect(main!.assistant).toEqual(first);
    const member = await ws.saveAgent({ ...draft("Coder"), assistant: null });
    const old = await hub.createTopic("Before");
    expect(member.assistant).toEqual(first);
    const updated = await ws.saveAgent({ ...main, assistant: second });
    expect(updated.assistant).toEqual(second);
    const designer = await ws.saveAgent(draft("Designer"));
    expect(designer.assistant).toEqual(second);
    expect((await ws.saveAgent({ ...member, name: "Editor", assistant: null })).assistant).toEqual(first);
    const team = await ws.saveTopic({ title: "Team", members: ["kulo", member.id, designer.id] });
    const state = (await hub.harness.snapshot(KuloStateDoc, BG))!;
    const cfg = (await hub.harness.snapshot(KuloSettingsDoc, BG))!;
    expect(workspaceRoute(state, team, "Kulo", cfg.model)?.members.map(m => m.assistant)).toEqual([second, first, second]);
    expect(state.topics![old.id]!.assistant).toEqual(first);
    expect((await hub.createTopic("After")).assistant).toEqual(second);
    expect(cfg.model.defaultModel).toBe(first.defaultModel);
    await sendAndWait(hub, "Member", { topicId: member.topicId });
    await sendAndWait(hub, "Kulo", { topicId: "root" });
    expect(scripted!.calls.map(c => c.modelId)).toEqual([first.defaultModel, second.defaultModel]);
    await hub.rootConversation.waitForIdle(BG);
    const result = await hub.archiveMainConversation({ expectedConversationId: Number(hub.rootConversation.id) });
    expect(result.archived).toBe(true);
    const topics = await hub.listTopics();
    expect(topics.find(t => t.id === "root")?.assistant).toEqual(second);
    expect(topics.find(t => t.archivedFromRoot)?.assistant).toEqual(second);
  });

  it("keeps unassigned Agents empty across the first connection and restart, even if the initial account is replaced", async () => {
    const empty = { defaultProvider: "", defaultModel: "", gatewayDisabled: true };
    const fx = await createHubFixture({ config: { model: empty } });
    const { stateDir, localEnvRoot, identityDir, hub } = fx;
    const ws = hub.collaboration;
    const [blank, planner, rawReviewer] = await ws.listAgents();
    const reviewer = await ws.saveAgent({ ...rawReviewer!, enabled: true });
    expect(blank!.assistant).toBeUndefined();
    for (const specialist of [planner!, reviewer]) {
      expect(specialist.assistant).toBeUndefined();
      await expect(hub.sendUserMessage("No fallback", { topicId: specialist.topicId })).rejects.toMatchObject({ code: "model_not_selected" });
    }
    const member = await ws.saveAgent(draft("Writer"));
    expect(member.assistant).toBeUndefined();
    const update = (patch: unknown) => hub.updateSettingsBlock("model", hub.getSettingsView().blocks.model.revision, patch);
    const a = { ...first, defaultProvider: "api-a", defaultModel: "same-name" };
    const b = { ...a, defaultProvider: "api-b" };
    await update({ ...a, customProviders: [provider("api-a")] });
    expect((await ws.listAgents())[0]!.assistant).toEqual(a);
    for (const specialist of [planner!, reviewer]) {
      expect((await hub.listTopics()).find(t => t.id === specialist.topicId)?.assistant).toEqual(a);
      expect((await ws.listAgents()).find(m => m.id === specialist.id)?.bindingRevision).toEqual((specialist.bindingRevision ?? 1) + 1);
    }
    await expect(ws.saveAgent({ ...blank, name: "Stale" })).rejects.toMatchObject({ code: "collaboration_changed" });
    const bound = await ws.saveAgent(draft("Reader"));
    expect(bound.assistant).toEqual(a);
    await update({ ...empty, customProviders: [] });
    await update({ ...b, customProviders: [provider("api-b")] });
    expect((await ws.listAgents())[0]!.assistant).toEqual(a);
    expect((await ws.saveAgent(draft("Unbound"))).assistant).toBeUndefined();
    await fx.close();
    const next = await createHubFixture({ config: { stateDir, localEnvRoot, identityDir } });
    const entries = await next.hub.collaboration.listAgents();
    expect(entries.find(m => m.id === member.id)!.assistant).toBeUndefined();
    expect(entries.find(m => m.id === bound.id)!.assistant).toEqual(a);
    await expect(next.hub.sendUserMessage("No fallback", { topicId: member.topicId })).rejects.toMatchObject({ code: "model_not_selected" });
    await expect(next.hub.sendUserMessage("Removed", { topicId: bound.topicId })).rejects.toMatchObject({ code: "topic_assistant_unavailable" });
    for (const specialist of [planner!, reviewer!]) {
      expect(entries.find(m => m.id === specialist.id)?.assistant).toBeUndefined();
      expect((await next.hub.listTopics()).find(t => t.id === specialist.topicId)?.assistant).toEqual(a);
      await expect(next.hub.sendUserMessage("Removed", { topicId: specialist.topicId })).rejects.toMatchObject({ code: "topic_assistant_unavailable" });
    }
    expect(next.scripted!.calls).toHaveLength(0);
    expect((await next.hub.collaboration.saveAgent({ ...bound, assistant: b })).assistant).toEqual(b);
  });

  it("migrates old implicit Agents using their former global choice while preserving explicit Agent, root and topic selections", async () => {
    const fx = await createHubFixture(two);
    const { stateDir, localEnvRoot, identityDir, hub } = fx;
    const ws = hub.collaboration;
    const plain = await ws.saveAgent(draft("Writer"));
    const pinned = await ws.saveAgent({ ...draft("Editor"), assistant: second });
    const before = await hub.createTopic("Old");
    await hub.harness.commit(async tx => {
      const st = await tx.doc(KuloStateDoc);
      delete st.workspaceModelsMigrated;
      delete st.workspaceAgents![plain.id]!.assistant;
      delete st.topics![plain.topicId]!.assistant;
      st.topics!.root!.assistant = { ...second };
      st.topics![before.id]!.assistant = { ...second };
    }, BG);
    await fx.close();
    const next = await createHubFixture({ config: { stateDir, localEnvRoot, identityDir } });
    const agents = await next.hub.collaboration.listAgents();
    expect(agents[0]!.assistant).toEqual(second);
    expect(agents.find(a => a.id === plain.id)?.assistant).toEqual(first);
    expect(agents.find(a => a.id === pinned.id)?.assistant).toEqual(second);
    const topics = await next.hub.listTopics();
    expect(topics.find(t => t.id === plain.topicId)?.assistant).toEqual(first);
    expect(topics.find(t => t.id === before.id)?.assistant).toEqual(second);
  });

  it("accepts catalog-only subscription models only with evidence for that exact account", async () => {
    const { hub } = await createHubFixture();
    const cfg = (await hub.harness.snapshot(KuloSettingsDoc, BG))!;
    const live = { ...first, defaultProvider: "oauth-openai-000000000000000000000001", defaultModel: "catalog" };
    expect(validateTopicAssistant(live, cfg, true)).toEqual(live);
    expect(initialAgentAssistant(live, cfg, false)).toBeUndefined();
    expect(isAssistantAvailable(first, cfg, [], false)).toBe(false);
    expect(() => validateTopicAssistant(live, cfg, false)).toThrow();
  });

  it("retains a legacy external session's account and refuses to guess between identical devices", async () => {
    const { hub } = await createHubFixture();
    const client = (id: string): P.ExternalClientConnection => ({
      id, envId: id, kind: "antigravity", verifiedAt: 1, updatedAt: 1, models: [{ id: "same", name: "same" }],
    });
    const cfg = { ...(await hub.harness.snapshot(KuloSettingsDoc, BG))!, externalClients: { a: client("a"), b: client("b") } };
    const shared: P.TopicAssistant = { defaultModel: "", thinkingLevel: "medium", mainBrain: {
      provider: "acp:antigravity", modelId: "same", thinkingLevel: "medium",
    } };
    const binding = { envId: "b", clientId: "b", assistant: shared } as P.MainBrainSessionBinding;
    const bound = legacyAssistant(binding, cfg)!;
    expect(bound.mainBrain?.clientId).toBe("b");
    expect(initialAgentAssistant(bound, cfg)).toEqual(bound);
    expect(initialAgentAssistant(shared, cfg)).toBeUndefined();
    expect(isAssistantAvailable(shared, cfg, [{ id: "a", online: true, capabilities: [] }])).toBe(false);
  });
});
