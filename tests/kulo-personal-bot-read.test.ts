import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { expect, it } from "vitest";
import { PersonalBotChatDoc } from "../packages/hub/src/remote-agents/personal-bridge-chat.js";
import { createHubFixture } from "./helpers/hub-harness.js";

it("limits personal bot reads to visible replies, including old same-millisecond records and delayed sends", async () => {
  const { api, hub, server } = await createHubFixture({ http: true, enableLocalEnv: false });
  const { bot } = await hub.remoteAgents.connectPersonalBot({ agentKind: "dots" });
  const { chat } = hub.remoteAgents;
  const route = `/api/remote-agents/bots/${bot.accountId}`;
  const post = (suffix: string, body: unknown) => api!.post(route + suffix, body, { headers: { origin: server!.localUrl } });
  const read = (throughMessageId: string) => post("/read", { throughMessageId });
  const unread = async () => (await chat.enrichAccounts([bot], undefined))[0]!.unreadCount;
  const first = await chat.appendBotMessage("dots", "Dots", { text: "first" });
  const second = await chat.appendBotMessage("dots", "Dots", { text: "second" });
  await hub.harness.commit(async (tx) => {
    const doc = await tx.doc(PersonalBotChatDoc);
    doc.messages.dots![1]!.createdAt = first.createdAt;
  }, BACKGROUND_CONTEXT);

  expect(await unread()).toBe(2);
  expect((await read(first.id)).data).toEqual({ ok: true, accountId: "dots", unreadCount: 1, lastMessageAt: first.createdAt });
  expect(await unread()).toBe(1);
  expect((await post("/messages?markRead=false", { text: "follow-up" })).status).toBe(200);
  expect(await unread()).toBe(1);
  expect((await read(second.id)).data).toMatchObject({ unreadCount: 0 });
  await chat.appendBotMessage("dots", "Dots", { text: "third" });
  expect((await read(first.id)).data).toMatchObject({ unreadCount: 1 });
  expect((await read(second.id)).data).toMatchObject({ unreadCount: 1 });
  expect(await unread()).toBe(1);
  expect((await post("/read", {})).data).toEqual({ ok: true, accountId: "dots" });
  expect(await unread()).toBe(0);
});

it("does not turn an invalid, outgoing or foreign reply cursor into a blanket read", async () => {
  const { api, hub, server } = await createHubFixture({ http: true, enableLocalEnv: false });
  const { chat } = hub.remoteAgents;
  const { bot } = await hub.remoteAgents.connectPersonalBot({ agentKind: "dots" });
  const sent = await chat.appendUserMessage("dots", "question");
  const foreign = await chat.appendBotMessage("other", "Other", { text: "another reply" });
  await chat.appendBotMessage("dots", "Dots", { text: "reply" });
  for (const body of [
    { messageId: "invalid" },
    ...["", null, 1, "expired", foreign.id, sent.id].map(throughMessageId => ({ throughMessageId })),
  ]) {
    const response = await api!.post("/api/remote-agents/bots/dots/read", body, { headers: { origin: server!.localUrl } });
    expect(response.status).toBe(400);
  }
  expect((await chat.enrichAccounts([bot], undefined))[0]!.unreadCount).toBe(1);
});

it("keeps a retained unread reply reachable behind a full page of outgoing messages", async () => {
  const { api, hub } = await createHubFixture({ http: true, enableLocalEnv: false });
  const { chat } = hub.remoteAgents;
  await hub.remoteAgents.connectPersonalBot({ agentKind: "dots" });
  const first = await chat.appendBotMessage("dots", "Dots", { text: "still unread" });
  await hub.harness.commit(async (tx) => {
    const doc = await tx.doc(PersonalBotChatDoc);
    doc.messages.dots = [first, ...Array.from({ length: 100 }, (_, i) => ({
      ...first, id: `out_${i}`, direction: "user" as const, createdAt: first.createdAt + 1 + i,
    }))];
  }, BACKGROUND_CONTEXT);
  const { data } = await api!.get<{ messages: { id: string }[] }>("/api/remote-agents/bots/dots/messages");
  expect(data.messages[0]?.id).toBe(first.id);
  expect(await chat.listMessages("dots", 50)).toHaveLength(50);
  await chat.markRead("dots", first.id);
  expect(await chat.listMessages("dots")).toHaveLength(100);
});
