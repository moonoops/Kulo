import { AssistantEntry, type EntryRecord } from "@earendil-works/pi-durable";
import { expect, it } from "vitest";
import { KuloUserEntry } from "../packages/hub/src/chat-submissions.js";
import { memoryScopedHistory } from "../packages/hub/src/native-memory-scope.js";
import { createHubFixture, sendAndWait, textTurn, toolTurn } from "./helpers/hub-harness.js";
import { waitFor } from "./helpers/temp-env.js";

async function fixture() {
  const provider = "api-local";
  const models = [{ id: "local-a" }, { id: "local-b" }];
  let answer = "", pause: (() => Promise<void>) | undefined;
  let sent = "", model = "";
  const { hub } = await createHubFixture({
    provider, modelId: "local-a", scripted: { models },
    config: { model: { customProviders: [{
      id: provider, name: "Local", baseUrl: "http://127.0.0.1/v1", api: "openai-completions", models,
    }] } },
    orchestrator: async (ctx, call) => {
      sent = JSON.stringify(ctx.messages);
      model = call.model.id;
      if (pause) {
        const wait = pause;
        pause = undefined;
        await wait();
        return toolTurn("kulo_status");
      }
      return answer;
    },
  });
  const memory = hub.memoryRuntime.builtinMemory;
  const topic = await hub.createTopic("演出");
  const send = async (text: string, reply: string, revoked = false) => {
    answer = reply;
    sent = "";
    const result = await sendAndWait(hub, text, { topicId: topic.id });
    await waitFor(async () => !(await hub.getTopicView(topic.id)).live.busy);
    expect(result.status).toBe(revoked ? "unanswered" : "done");
    expect((await hub.getTopicView(topic.id)).messages.at(-1)?.text).toBe(revoked ? text : reply);
    expect(sent.length).toBeGreaterThan(0);
    return sent;
  };
  const switchModel = async () => {
    await hub.patchTopic(topic.id, {
      expectedConversationId: topic.conversationId, expectedAssistantRevision: 0,
      assistant: { defaultProvider: provider, defaultModel: "local-b", thinkingLevel: "off" },
    });
    const messages = await send("接着说。", "继续");
    expect(model).toBe("local-b");
    return messages;
  };
  const clear = () => memory.clearAll({
    confirm: true, expectedEpoch: memory.buildStateView().clearTargetEpoch, operationId: "clear-handover",
  });
  return { send, switchModel, clear, memory, pauseNext: (wait: () => Promise<void>) => { pause = wait; } };
}

it("hands the first new API exchange to the next model without replaying pre-clear input or output", async () => {
  const f = await fixture();
  await f.send("之前的剧目是白河传", "帷幕降下");
  await f.clear();
  await f.send("帮我想一个玉露剧场的演出标题", "黛青城里百花开");
  const sent = await f.switchModel();
  expect(sent).not.toMatch(/白河传|帷幕降下/);
  expect(sent).toContain("玉露剧场");
  expect(sent).toContain("黛青城里百花开");
  expect(sent).toContain("助手旧答不代表用户确认");
  expect(sent).toContain("最新 USER.md、MEMORY.md");
});

it("does not stamp a late API tool round or its final answer with a newer scope", async () => {
  const f = await fixture();
  const off = await f.memory.setEnabled(false, f.memory.buildStateView().revision);
  await f.memory.setEnabled(true, off.revision);
  let release!: () => void, started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  f.pauseNext(async () => { started(); await gate; });
  const pending = f.send("请查白河传的状态", "帷幕降下", true);
  await ready;
  try { await f.clear(); } finally { release(); }
  await pending;
  await f.send("玉露剧场", "黛青城里百花开");
  const sent = await f.switchModel();
  expect(sent).not.toMatch(/白河传|帷幕降下/);
  expect(sent).toContain("玉露剧场");
  expect(sent).toContain("黛青城里百花开");
});

it("retains complete new exchanges after re-enabling, excluding disabled and older turns", async () => {
  const f = await fixture();
  await f.send("剧目白河传", "帷幕降下");
  const off = await f.memory.setEnabled(false, f.memory.buildStateView().revision);
  await f.send("蓝色折页", "湖水染蓝");
  await f.memory.setEnabled(true, off.revision);
  await f.send("玉露剧场", "黛青城里百花开");
  await f.send("下一个剧目", "山河图");
  const sent = await f.switchModel();
  expect(sent).not.toMatch(/白河传|帷幕降下|蓝色折页|湖水染蓝/);
  for (const text of ["玉露剧场", "黛青城里百花开", "下一个剧目", "山河图"]) expect(sent).toContain(text);
});

it("requires a complete API pair under the same grant and refuses private or mixed turns", () => {
  const user = { id: 1, kind: KuloUserEntry.kind, data: { projectScope: "p1", apiMemoryScope: "epoch" } } as unknown as EntryRecord;
  const assistant = { id: 3, kind: AssistantEntry.kind, model: [textTurn("done")] } as unknown as EntryRecord;
  const select = (items: EntryRecord[]) => memoryScopedHistory(items, [], "epoch", "p1");
  const tool = (name: string) => ({ id: 2, kind: AssistantEntry.kind, model: [toolTurn(name)] }) as unknown as EntryRecord;
  expect(select([user, tool("kulo_status"), assistant])).toEqual([user, assistant]);
  expect(select([user, tool("kulo_apple_health"), assistant])).toEqual([]);
  expect(select([user, tool("kulo_status")])).toEqual([]);
  expect(select([assistant])).toEqual([]);
  expect(select([user, { ...assistant, data: { memoryScope: "older" } }])).toEqual([]);
  expect(memoryScopedHistory([user, assistant], [], "epoch", "p2")).toEqual([]);
  expect(memoryScopedHistory([user, assistant], [1], "newer", "p1")).toEqual([user]);
});
