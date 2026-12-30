import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { fauxProvider } from "@earendil-works/pi-ai";
import { AssistantEntry, defineEntry, type JsonObject } from "@earendil-works/pi-durable";
import type { UsageStatsView } from "@kulo/protocol";
import { describe, expect, it, vi } from "vitest";
import { recordBackgroundUsage } from "../packages/hub/src/core/hub-usage.js";
import { spyAmbientCompletion } from "./helpers/ambient-stream.js";
import { picked } from "./selected-mentions.js";
import { createHubFixture, respond, textTurn, transportFixture, waitForTopicSettled } from "./helpers/hub-harness.js";

const assistant = defineEntry<JsonObject>(AssistantEntry.kind);
const message = (provider: string, n: number, timestamp = Date.now()) => {
  const msg = textTurn("test");
  return { ...msg, provider, model: "same-model", timestamp,
    usage: { ...msg.usage, input: n, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: n } };
};
const daysAgo = (n: number) => {
  const day = new Date();
  day.setDate(day.getDate() - n);
  day.setHours(12, 0, 0, 0);
  return day.getTime();
};

describe("usage attribution", () => {
  it("counts both independent group replies once, including after restart", async () => {
    const { hub, captures, reopen } = await transportFixture(respond);
    const a = await hub.collaboration.saveAgent({ name: "Alice", instructions: "", memory: "" });
    const b = await hub.collaboration.saveAgent({ name: "Bob", instructions: "", memory: "" });
    const topic = await hub.collaboration.saveTopic({ title: "讨论", members: [a.id, b.id] });
    const text = "@Alice 和 @Bob 请各自说说意见。";
    const options = { topicId: topic.id, requestId: "group-opinions", ...picked(text, a, b) };
    const send = () => hub.sendUserMessage(text, options);
    await send();
    await waitForTopicSettled(hub, topic.id, v => v.messages.filter(m => m.role === "assistant").length === 2);
    await send();
    expect(captures).toHaveLength(2);
    const expected = { totalTokens: 6, turns: 2, backgroundTurns: 0, unreportedTurns: 0 };
    expect(await hub.computeUsageStats("today")).toMatchObject(expected);
    const reopened = await reopen();
    expect(await reopened.computeUsageStats("30")).toMatchObject(expected);
  });

  it("uses the latest historical subscription label for chat and background after removal", async () => {
    const { hub } = await createHubFixture();
    const ids = ["1", "2", "3"].map(n => "oauth-openai-" + n.repeat(24));
    await hub.harness.commit(async tx => {
      for (const provider of ids) {
        await tx.appendEntry(assistant, hub.rootConversation.id, { data: {}, model: [message(provider, 11)] });
      }
    }, BG);
    const provider = ids[0]!;
    await recordBackgroundUsage(hub.harness, { provider, model: "previous", totalTokens: 3 }, "Former", daysAgo(1));
    await recordBackgroundUsage(hub.harness, { provider, model: "same-model", totalTokens: 5 }, "Office");
    const { models, totalTokens } = await hub.computeUsageStats("7");
    expect(totalTokens).toBe(41);
    expect(models.filter(m => m.provider === provider).map(m => m.connectionName)).toEqual(["Office", "Office", "Office"]);
    const unknown = models.filter(m => m.provider !== provider);
    expect(new Set(unknown.map(m => m.connectionName)).size).toBe(2);
    for (const row of unknown) {
      expect(row.connectionName).not.toContain("oauth-");
      expect(row.connectionName).toMatch(/openai/i);
    }
  });

  it("pages beyond 200 entries, splits the same model by account and never exports account references", async () => {
    const { hub, api, models } = await createHubFixture({ http: true });
    for (const [provider, name] of [["oauth-a", "GPT 工作"], ["oauth-b", "GPT 私人"]] as const) {
      const f = fauxProvider({ provider, models: [{ id: "same-model" }] });
      models.setProvider({ ...f.provider, name });
    }
    const first = "a".repeat(64), second = "b".repeat(64);
    await hub.harness.commit(async tx => {
      const add = (provider: string, n: number, data: JsonObject = {}, ts?: number) =>
        tx.appendEntry(assistant, hub.rootConversation.id, { data, model: [message(provider, n, ts)] });
      await add("oauth-a", 9000, {}, daysAgo(1));
      await add("oauth-a", 33);
      for (let i = 0; i < 202; i++) await add("oauth-b", 1);
      const codex = { usageClientId: "codex:local", usageClientLabel: "Codex · Mac mini" };
      await add("acp:codex", 12, { ...codex, usageAccountRef: first });
      await add("acp:codex", 13, { ...codex, usageAccountRef: second });
      await add("acp:codex", 0, { ...codex, usageAccountRef: first });
      await tx.appendEntry(assistant, hub.rootConversation.id, {
        data: { ...codex, usageAccountRef: first }, model: [{ ...message("acp:codex", 3), model: "other-model" }],
      });
      await add("acp:codex", 0, { usageClientId: "codex:other", usageClientLabel: "Codex · MacBook" });
      await add("acp:codex", 0);
    }, BG);
    const { data, text } = await api!.get<UsageStatsView>("/api/usage?range=today");
    expect(data).toMatchObject({ turns: 209, totalTokens: 263, backgroundTurns: 0, unreportedTurns: 3 });
    expect(data.models).toHaveLength(7);
    expect(data.models).toEqual(expect.arrayContaining([
      expect.objectContaining({ provider: "oauth-a", connectionName: "GPT 工作", source: "conversation", totalTokens: 33 }),
      expect.objectContaining({ provider: "oauth-b", connectionName: "GPT 私人", totalTokens: 202 }),
      expect.objectContaining({ connectionId: "codex:local", connectionName: "Codex · Mac mini · 1", totalTokens: 12, turns: 2, unreportedTurns: 1 }),
      expect.objectContaining({ connectionId: "codex:local", connectionName: "Codex · Mac mini · 2", totalTokens: 13, turns: 1, unreportedTurns: 0 }),
      expect.objectContaining({ connectionId: "codex:local", connectionName: "Codex · Mac mini · 1", model: "other-model", totalTokens: 3 }),
      expect.objectContaining({ connectionId: "codex:other", connectionName: "Codex · MacBook", unreportedTurns: 1 }),
      expect.objectContaining({ provider: "acp:codex", connectionName: "Codex", unreportedTurns: 1 }),
    ]));
    for (const privateValue of [first, second, "usageAccountRef"]) expect(text).not.toContain(privateValue);
    expect((await hub.computeUsageStats("7")).totalTokens).toBe(9263);
  });

  it("keeps the same suffix for chat and background only when connections share a name", async () => {
    const { hub, models } = await createHubFixture();
    for (const [provider, name] of [["oauth-a", "GPT"], ["oauth-b", "GPT"], ["api-c", "GPT · 1"]] as const) {
      const f = fauxProvider({ provider, models: [{ id: "same-model" }] });
      models.setProvider({ ...f.provider, name });
      await hub.harness.commit(async tx => {
        await tx.appendEntry(assistant, hub.rootConversation.id, { data: {}, model: [message(provider, 1)] });
      }, BG);
    }
    await recordBackgroundUsage(hub.harness, { provider: "oauth-b", model: "same-model", totalTokens: 7 });
    const { models: rows } = await hub.computeUsageStats();
    expect(rows).toHaveLength(4);
    expect(rows.filter(r => r.provider === "oauth-b").map(r => r.connectionName)).toEqual(["GPT · 3", "GPT · 3"]);
    expect(rows.find(r => r.provider === "oauth-a")?.connectionName).toBe("GPT · 2");
    expect(rows.find(r => r.provider === "api-c")?.connectionName).toBe("GPT · 1");
  });

  it("attributes direct background calls to the selected connection without counting foreground requests", async () => {
    const provider = "openai", modelId = "same-model";
    const { hub, models } = await createHubFixture({ provider, modelId });
    vi.spyOn(models, "checkAuth").mockResolvedValue({ type: "oauth" });
    spyAmbientCompletion(models).mockResolvedValue(message(provider, 45));
    await hub.ambientModel.configure({ mode: "kulo-provider", providerId: provider, modelId });
    const input = { systemPrompt: "helper", userContent: "private test" };
    await hub.ambientModel.completeZeroToolJson(input);
    await hub.ambientModel.completeZeroToolJson({ ...input, preferMainModel: true });
    expect(await hub.computeUsageStats()).toMatchObject({
      turns: 1, totalTokens: 45, backgroundTurns: 1, unreportedTurns: 0,
      models: [{ provider, model: modelId, source: "background", connectionName: models.getProvider(provider)?.name }],
    });
  });

  it("persists daily background counters separately from chat, including partial reports and cache reads", async () => {
    const fx = await createHubFixture();
    const { hub, stateDir, localEnvRoot, identityDir } = fx;
    const provider = "api-other", model = "same-model", label = "测试接口";
    await hub.harness.commit(async tx => {
      await tx.appendEntry(assistant, hub.rootConversation.id, { data: {}, model: [message(provider, 10)] });
    }, BG);
    for (const age of [30, 29, 7, 6]) await recordBackgroundUsage(hub.harness, { provider, model, totalTokens: 5 }, label, daysAgo(age));
    await recordBackgroundUsage(hub.harness, { provider, model, input: 1, output: 2, cacheRead: 4, cacheWrite: 3 }, label);
    await recordBackgroundUsage(hub.harness, { provider, model }, label);
    await recordBackgroundUsage(hub.harness, { provider: "local-managed", model, input: -10, output: NaN });
    await fx.close();
    const { hub: reopened } = await createHubFixture({ config: { stateDir, localEnvRoot, identityDir } });
    const today = await reopened.computeUsageStats("today");
    expect(today).toMatchObject({ totalTokens: 20, turns: 4, backgroundTurns: 3, unreportedTurns: 2 });
    expect(today.cacheHitRate).toBeCloseTo(4 / 18);
    expect(today.models).toHaveLength(3);
    expect(today.models).toEqual(expect.arrayContaining([
      expect.objectContaining({ source: "conversation", provider, model, totalTokens: 10, turns: 1 }),
      expect.objectContaining({ source: "background", provider, model, connectionName: label, totalTokens: 10, turns: 2, unreportedTurns: 1, cacheHitRate: 0.5 }),
      expect.objectContaining({ source: "background", provider: "local-managed", totalTokens: 0, unreportedTurns: 1 }),
    ]));
    expect((await reopened.computeUsageStats("7")).totalTokens).toBe(25);
    expect((await reopened.computeUsageStats("30")).totalTokens).toBe(35);
  });
});
