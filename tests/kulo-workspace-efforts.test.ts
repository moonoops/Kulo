import { expect, it } from "vitest";
import { createHubFixture, sendAndWait, waitForTopicSettled } from "./helpers/hub-harness.js";

const reasoning = { defaultModel: "test-model", defaultProvider: "openai", thinkingLevel: "high" };
const simple = { ...reasoning, defaultModel: "plain", thinkingLevel: "off" };
const models = [{ id: reasoning.defaultModel, reasoning: true }, { id: simple.defaultModel, reasoning: false }];

async function fixture() {
  const requests: Array<string | undefined> = [];
  const { hub, startHttpServer } = await createHubFixture({
    scripted: { models }, config: { model: { subscriptionModels: { openai: models } } },
    respond: (_, { options, role }) => { if (role !== "ambient") requests.push(options?.reasoning); return "ok"; },
  });
  const ws = hub.collaboration;
  const coder = await ws.saveAgent({ name: "Coder", instructions: "", memory: "", assistant: reasoning });
  const group = await ws.saveTopic({ title: "Review", members: [coder.id] });
  const item = await ws.saveTopic({ parentId: group.id, title: "Item" });
  const update = async (topicId: string, thinkingLevel: string | null, agentId = coder.id) =>
    ws.saveEffort({ topicId, agentId, thinkingLevel, revision: (await ws.getEfforts(topicId)).revision });
  const ask = async (topicId: string) => {
    await sendAndWait(hub, "Hi", { topicId });
    await waitForTopicSettled(hub, topicId);
    return requests.at(-1);
  };
  return { hub, ws, coder, group, item, update, ask, startHttpServer };
}

it("shares the Agent default with direct chat, inheriting it in unpinned groups and their existing items", async () => {
  const { ws, coder, group, item, update, ask } = await fixture();
  const other = await ws.saveTopic({ title: "Other", members: [coder.id] });
  expect(await ws.getEfforts(item.id)).toMatchObject({ groupId: group.id, members: [{ defaultLevel: "high" }] });
  await update(group.id, "high");
  await update(coder.topicId, "low");
  expect((await ws.listAgents()).find(a => a.id === coder.id)?.assistant).toEqual({ ...reasoning, thinkingLevel: "low" });
  expect(await ask(coder.topicId)).toBe("low");
  expect(await ask(other.id)).toBe("low");
  expect(await ask(item.id)).toBe("high");
  await update(item.id, "medium");
  expect(await ask(group.id)).toBe("medium");
  await update(group.id, null);
  expect(await ask(item.id)).toBe("low");
  expect((await ws.getEfforts(item.id)).members[0]).not.toHaveProperty("effort");
});

it("preserves pins through group edits but forgets them on removal or an incompatible model change", async () => {
  const { ws, coder, group, item, update, hub } = await fixture();
  const stale = await ws.getEfforts(item.id);
  await update(group.id, "low");
  await expect(ws.saveEffort({ topicId: item.id, agentId: coder.id, thinkingLevel: null, revision: stale.revision }))
    .rejects.toMatchObject({ status: 409 });
  const renamed = await ws.saveTopic({ id: group.id, revision: group.collaboration!.revision, title: "Changed" });
  expect((await ws.getEfforts(item.id)).members[0]).toHaveProperty("effort", "low");
  expect(renamed.collaboration?.thinkingLevels).toEqual({ [coder.id]: "low" });
  const changed = await ws.saveAgent({ ...coder, assistant: simple });
  expect((await ws.getEfforts(group.id)).members[0]?.options).toEqual([{ id: "off" }]);
  await expect(update(item.id, "high")).rejects.toMatchObject({ status: 400 });
  await ws.saveAgent({ ...changed, assistant: reasoning });
  expect((await ws.getEfforts(item.id)).members[0]).not.toHaveProperty("effort");

  const mixed = await ws.saveTopic({ title: "Mixed", members: ["kulo", coder.id] });
  await update(mixed.id, "low");
  const edit = (members: string[], revision?: number) => ws.saveTopic({ id: mixed.id, revision, members });
  const removed = await edit(["kulo"], mixed.collaboration?.revision);
  await expect(update(mixed.id, "low")).rejects.toMatchObject({ status: 400 });
  await edit(["kulo", coder.id], removed.collaboration?.revision);
  expect((await ws.getEfforts(mixed.id)).members.find(m => m.id === coder.id)).not.toHaveProperty("effort");
  const topics = await hub.listTopics();
  expect(topics.find(t => t.id === item.id)?.collaboration).not.toHaveProperty("thinkingLevels");
  expect(topics.find(t => t.id === group.id)?.collaboration).not.toHaveProperty("thinkingLevels");
});

it("edits a following specialist's private default without pinning a model, other specialists or other Agents", async () => {
  const { ws, update, ask, coder } = await fixture();
  const [main, planner, rawReviewer] = await ws.listAgents();
  const reviewer = await ws.saveAgent({ ...rawReviewer!, enabled: true });
  await update("root", "low", "kulo");
  await expect(ws.saveAgent({ ...main, assistant: reasoning })).rejects.toMatchObject({ status: 409 });
  expect(await ask(planner!.topicId)).toBe("low");
  await update(planner!.topicId, "medium", planner!.id);
  const group = await ws.saveTopic({ title: "Review", members: [reviewer!.id] });
  expect(await ask(group.id)).toBe("low");
  await update("root", "high", "kulo");
  expect(await ask(reviewer!.topicId)).toBe("high");
  expect(await ask(planner!.topicId)).toBe("medium");
  await update(group.id, "low", reviewer!.id);
  expect(await ask(group.id)).toBe("low");
  const saved = (await ws.listAgents())[1]!;
  expect(saved.assistant).toBeUndefined();
  expect(saved.thinkingLevelOverride).toBe("medium");
  expect(await ask(coder.topicId)).toBe("high");
});

it("validates desktop ownership, scope, model options and stale writes without exposing the Agent profile", async () => {
  const { ws, startHttpServer, coder, group } = await fixture();
  const { api } = await startHttpServer();
  const path = "/api/collaboration/efforts";
  const url = path + "?topicId=" + group.id;
  expect((await api.get(url, { token: null })).status).toBe(401);
  expect((await api.get(url, { headers: { "x-forwarded-for": "127.0.0.1" } })).status).toBe(403);
  expect((await api.get(path + "?topicId=__proto__")).status).toBe(404);
  const view = await ws.getEfforts(group.id);
  expect((await api.get(url)).data).toEqual(view);
  expect(Object.keys(view.members[0]!).sort()).toEqual(["defaultLevel", "id", "name", "options"]);
  const payload = { topicId: group.id, agentId: coder.id, revision: view.revision, thinkingLevel: "low" };
  for (const patch of [{ agentId: "kulo" }, { agentId: "__proto__" }, { thinkingLevel: "invented" }, { thinkingLevel: {} }, { assistant: simple }]) {
    expect((await api.post(path, { ...payload, ...patch })).status).toBe(400);
  }
  await expect(ws.saveEffort({ ...payload, topicId: coder.topicId })).rejects.toMatchObject({ status: 409 });
  const changed = await api.post(path, payload);
  expect(changed.status).toBe(200);
  expect((await api.post(path, { ...payload, thinkingLevel: null })).status).toBe(409);
  expect((await ws.getEfforts(group.id)).members[0]?.effort).toBe("low");
});

it("keeps a custom effort's public label on the reply without exposing its wire value to the composer", async () => {
  const custom = [{ ...models[0]!, thinkingLevels: [{ id: "cl", label: "轻", value: "low" }, { id: "ch", label: "深入", value: "high" }] }];
  const { hub } = await createHubFixture({
    scripted: { models }, config: { model: { subscriptionModels: { openai: custom }, thinkingLevel: "cl" } },
  });
  const ws = hub.collaboration;
  const member = await ws.saveAgent({ name: "Editor", instructions: "", memory: "", assistant: { ...reasoning, thinkingLevel: "cl" } });
  const { id } = await ws.saveTopic({ title: "Writing", members: [member.id] });
  const before = await ws.getEfforts(id);
  expect(before.members[0]?.options).toEqual([{ id: "cl", label: "轻" }, { id: "ch", label: "深入" }]);
  const updated = await ws.saveEffort({ topicId: id, agentId: member.id, revision: before.revision, thinkingLevel: "ch" });
  await sendAndWait(hub, "Check this sentence", { topicId: id });
  await waitForTopicSettled(hub, id);
  await ws.saveEffort({ topicId: id, agentId: member.id, revision: updated.revision, thinkingLevel: null });
  const messages = (await hub.getTopicView(id)).messages;
  expect(messages.find(m => m.role === "assistant")?.author).toMatchObject({ thinkingLevelOverride: "ch", thinkingLevelLabel: "深入" });
});
