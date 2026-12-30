import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { ChatDisplayItem } from "@kulo/protocol";
import { describe, expect, it } from "vitest";
import { chatWorkspaceMentions } from "../packages/hub/src/chat-submissions.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { readWorkspaceRequest } from "../packages/hub/src/workspace-assignment-intent.js";
import { readWorkspaceAuthor, workspaceAuthor } from "../packages/hub/src/workspace-context.js";
import { createHubFixture, sendAndWait, waitForTopicSettled, type HubFixture } from "./helpers/hub-harness.js";
import { installMockExternalWorker, mockChatClient, type MockExternalRunHelpers } from "./helpers/mock-external-worker.js";
import { createGate, waitFor } from "./helpers/temp-env.js";
import { mainMember, picked } from "./selected-mentions.js";

const draft = (name: string) => ({ name, memory: "", instructions: "" });
const models = [{ id: "test-model", reasoning: true }];
const replies = (items: ChatDisplayItem[]) => items.filter(m => m.role === "assistant").map(m => m.author);
const before = (items: ChatDisplayItem[]) => Math.max(...items.map(m => m.id)) + 1;

async function setLevel(hub: HubFixture["hub"], topicId: string, agentId: string, thinkingLevel: string | null) {
  const { revision } = await hub.collaboration.getEfforts(topicId);
  return hub.collaboration.saveEffort({ topicId, agentId, thinkingLevel, revision });
}

describe("chat records the effort and addressees selected for this turn", () => {
  it("keeps private specialist defaults out of shared attribution and does not infer old or invalid mention ranges", () => {
    const agent = { id: "evolver", name: "Evolver", topicId: "private", thinkingLevelOverride: "high", instructions: "private" };
    expect(workspaceAuthor(agent)).toEqual({ id: agent.id, name: agent.name });
    expect(readWorkspaceAuthor({ workspaceAuthor: workspaceAuthor(agent, "off") }))
      .toEqual({ id: agent.id, name: agent.name, thinkingLevelOverride: "off" });
    const mention = { id: agent.id, name: agent.name, start: 0, end: 8 };
    const raw = { workspaceAssignment: { mentions: [mention] } };
    expect(chatWorkspaceMentions(raw, "@Evolver")).toBeUndefined();
    expect(chatWorkspaceMentions({ ...raw, workspaceGroup: true }, " @Evolver")).toBeUndefined();
    expect(chatWorkspaceMentions({ workspaceAnswer: {}, workspaceMentions: [mention, mention] }, "@Evolver")).toEqual([mention]);
    expect(chatWorkspaceMentions({ workspaceGroup: true, workspaceAssignment: {
      mentions: [{ id: "*", name: "all", start: 0, end: 4 }],
    } }, "@all")).toBeUndefined();
    const text = "📦 @Cafe\u0301 请回答", cafe = { id: "helper", name: "Café" };
    expect(readWorkspaceRequest(text, [cafe]).mentions).toEqual([]);
    const workspaceMentions = [{ ...cafe, start: text.indexOf("@"), end: text.indexOf(" 请回答") }];
    const parsed = readWorkspaceRequest(text, [cafe], workspaceMentions);
    expect(chatWorkspaceMentions({ workspaceGroup: true, workspaceAssignment: parsed }, text)).toEqual(workspaceMentions);
  });

  it.each([false, true])("pins each speaker's effort and replays verified UTF-16 mentions (independent = %s)", async independent => {
    const gate = createGate(), calls: (string | undefined)[] = [];
    const { hub } = await createHubFixture({
      scripted: { models },
      respond: async (_, { role, options }) => {
        if (role === "ambient") return "ok";
        const index = calls.push(options?.reasoning);
        if (index === 1) await gate.promise;
        return "意见 " + index;
      },
    });
    const ws = hub.collaboration;
    const a = await ws.saveAgent(draft("Coder")), b = await ws.saveAgent(draft("Designer"));
    const group = await ws.saveTopic({ title: "意见", members: [a.id, b.id, "kulo"] });
    const item = await ws.saveTopic({ title: "事项", parentId: group.id });
    await setLevel(hub, group.id, a.id, "high");
    await setLevel(hub, group.id, b.id, "low");
    const text = "📦㍿ ＠CODER 和 @Designer " + (independent ? "请各自说说意见。" : "请共同讨论方案。")
      + "\n> @Kulo\n\n“@Kulo” \u0060@Kulo\u0060 me@Kulo.example [@Kulo](https://example.com)";
    const mention = ({ id, name }: typeof a, token: string) => ({
      id, name, start: text.indexOf(token), end: text.indexOf(token) + token.length,
    });
    const mentions = [mention(a, "＠CODER"), mention(b, "@Designer")];
    const opts = { topicId: item.id, requestId: "group-opinions", workspaceMentions: mentions };
    try {
      await hub.sendUserMessage(text, opts);
      await waitFor(() => calls.length >= 1);
      await setLevel(hub, group.id, a.id, null);
      await setLevel(hub, group.id, b.id, "medium");
      const view = await hub.getTopicView(item.id);
      expect(view.live.author).toMatchObject({ id: a.id, thinkingLevelOverride: "high" });
      expect(view.messages.find(m => m.role === "user")).toMatchObject({ text, workspaceMentions: mentions });
      if (independent) {
        await waitFor(async () => replies((await hub.getTopicView(item.id)).messages)[0]?.id === b.id);
        expect(calls).toEqual(["high", "low"]);
      } else {
        const st = await hub.harness.snapshot(KuloStateDoc, BG);
        expect(st?.workspaceReplies?.[item.conversationId]?.remainingEfforts).toEqual([
          { id: b.id, thinkingLevel: "low", thinkingLevelOverride: "low" },
        ]);
      }
    } finally { gate.resolve(); }
    const initial = await waitForTopicSettled(hub, item.id, v => replies(v.messages).length === 2);
    const expected = [
      { id: a.id, thinkingLevelOverride: "high" }, { id: b.id, thinkingLevelOverride: "low" },
    ];
    expect(replies(initial.messages)).toMatchObject(independent ? expected.reverse() : expected);
    const everyone = "@Coder @Designer @Kulo 请共同讨论方案。";
    const selected = picked(everyone, a, b, mainMember);
    await sendAndWait(hub, everyone, { topicId: item.id, ...selected });
    const next = await waitForTopicSettled(hub, item.id, v => replies(v.messages).length === 5);
    expect(calls).toEqual(["high", "low", undefined, "medium", undefined]);
    expect(replies(next.messages)[2]).not.toHaveProperty("thinkingLevelOverride");
    expect(replies(next.messages)[3]).toMatchObject({ id: b.id, thinkingLevelOverride: "medium" });
    expect(next.messages.find(m => m.text === everyone)?.workspaceMentions).toEqual(selected.workspaceMentions);
    await ws.saveAgent({ ...a, name: "Editor" });
    await hub.sendUserMessage(text, opts);
    const history = await hub.getTopicHistory(item.id, before(next.messages));
    expect(history.messages.find(m => m.role === "user")?.workspaceMentions).toEqual(mentions);
    expect(replies(history.messages)).toEqual(replies(next.messages));
    expect(calls).toHaveLength(5);
  });

  it("lets a busy legacy root keep its current selection until the next private message", async () => {
    const gate = createGate(), calls: (string | undefined)[] = [];
    const { hub } = await createHubFixture({
      scripted: { models }, config: { model: { thinkingLevel: "low" } },
      respond: async (_, { role, options }) => {
        if (role === "ambient") return "ok";
        calls.push(options?.reasoning);
        if (calls.length === 1) await gate.promise;
        return "答 " + calls.length;
      },
    });
    try {
      await hub.sendUserMessage("先回答这条");
      await waitFor(() => calls.length === 1);
      await setLevel(hub, "root", "kulo", "high");
      expect((await hub.harness.snapshot(KuloStateDoc, BG))?.topics?.root?.assistant?.thinkingLevel).toBe("low");
    } finally { gate.resolve(); }
    await waitForTopicSettled(hub, "root");
    await sendAndWait(hub, "@Kulo 下一条", { topicId: "root" });
    const view = await waitForTopicSettled(hub, "root", v => replies(v.messages).length === 2);
    expect(calls).toEqual(["low", "high"]);
    for (const m of view.messages) {
      expect(m.author?.thinkingLevelOverride).toBeUndefined();
      expect(m.workspaceMentions).toBeUndefined();
    }
  });

  it("keeps a Pi ACP reply in flight on its admitted effort and distinguishes an explicit default from inheritance", async () => {
    const { hub } = await createHubFixture({ enableLocalEnv: true, config: { roles: {}, externalClients: {} } });
    const client = mockChatClient("pi");
    const modelId = "local-demo/test";
    client.models[0]!.id = modelId;
    await hub.harness.commit(async tx => {
      (await tx.doc(KuloSettingsDoc)).externalClients = { [client.id]: client };
    }, BG);
    await hub.refreshLiveSettings();
    const ws = hub.collaboration;
    const member = await ws.saveAgent({ ...draft("Coder"), assistant: {
      defaultModel: "", thinkingLevel: "low", mainBrain: { provider: "acp:pi", clientId: client.id, modelId, thinkingLevel: "low" },
    } });
    const group = await ws.saveTopic({ title: "讨论", members: [member.id] });
    const executions: MockExternalRunHelpers[] = [];
    installMockExternalWorker(hub, { kind: "pi", confirmSelectedModel: true, onRun: h => { executions.push(h); } });
    await setLevel(hub, group.id, member.id, "low");
    const send = (text: string) => hub.sendUserMessage(text, { topicId: group.id, ...picked(text, member) });
    await send("@Coder 第一条");
    const first = await waitFor(() => executions[0]);
    expect(first.req.thinkingLevel).toBe("low");
    await setLevel(hub, group.id, member.id, "high");
    expect((await hub.getTopicView(group.id)).live.author).toMatchObject({ id: member.id, thinkingLevelOverride: "low" });
    first.emitText("第一条答复");
    first.finish();
    await waitForTopicSettled(hub, group.id);
    await send("@Coder 第二条");
    const second = await waitFor(() => executions[1]);
    expect(second.req.thinkingLevel).toBe("high");
    await setLevel(hub, group.id, member.id, null);
    second.emitText("第二条答复");
    second.finish();
    const view = await waitForTopicSettled(hub, group.id, v => replies(v.messages).length === 2);
    expect(replies(view.messages)).toMatchObject([
      { id: member.id, thinkingLevelOverride: "low" }, { id: member.id, thinkingLevelOverride: "high" },
    ]);
    const history = await hub.getTopicHistory(group.id, before(view.messages));
    expect(replies(history.messages)).toEqual(replies(view.messages));
  });

  it("can retry a legacy root input after its first private effort edit without rewriting the original turn", async () => {
    const calls: (string | undefined)[] = [];
    const { hub } = await createHubFixture({
      scripted: { models }, config: { model: { thinkingLevel: "low" } },
      respond: async (_, { role, options }) => {
        if (role === "ambient") return "ok";
        calls.push(options?.reasoning);
        if (calls.length > 1) return "已重试";
        const signal = options?.signal;
        if (!signal?.aborted) await new Promise<void>(resolve => signal?.addEventListener("abort", () => resolve(), { once: true }));
        return fauxAssistantMessage("", { stopReason: "aborted" });
      },
    });
    await hub.sendUserMessage("请帮我检查");
    await waitFor(() => calls.length === 1);
    await setLevel(hub, "root", "kulo", "high");
    await hub.abortForegroundTurn("root", BG);
    expect(await hub.retryTurn("root", "retry-after-effort", BG)).toEqual({ retried: true });
    const view = await waitForTopicSettled(hub, "root", v => v.messages.some(m => m.text === "已重试"));
    expect(calls).toEqual(["low", "low"]);
    expect(view.messages.filter(m => m.role === "user")).toHaveLength(1);
    expect(view.messages.at(-1)?.author?.thinkingLevelOverride).toBeUndefined();
  });
});
