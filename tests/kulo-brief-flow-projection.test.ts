import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import type { ChatDisplayItem } from "@kulo/protocol";
import { expect, it } from "vitest";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import {
  allToolResults, collectContextTools, disableQuietHours, lastUserText, reportTurn, textTurn,
  toolResultText, toolTurn, waitForTopicSettled,
} from "./helpers/hub-harness.js";
import { connectHubWs } from "./helpers/net-ws-harness.js";
import { registerCleanup } from "./helpers/temp-env.js";
import { hasWatchTestConnector, openWatchTestHub } from "./helpers/watch-hub.js";

it.skipIf(!hasWatchTestConnector)("publishes the reviewed revision once across paired clients without exposing the returned draft", async () => {
  const f = await openWatchTestHub({ enableLocalEnv: true });
  registerCleanup(f.close);
  await disableQuietHours(f.hub);
  const notices: unknown[] = [];
  registerCleanup(f.hub.subscribe({ onNotification: n => notices.push(n), onUrgentPush: n => notices.push(n) }));
  const member = await f.hub.collaboration.saveAgent({
    name: "Neon", memory: "成员私有资料", instructions: "核对清单",
    assistant: { defaultModel: "watch-test", defaultProvider: "openai", thinkingLevel: "off" },
  });
  const path = "result.csv", old = "item,total\nOBSOLETE_DRAFT,81\n", corrected = "item,total\nFinal,82\n";
  const feedback = "内部返工意见：合计漏算一行，请重新核对。", note = "成员内部记录", answer = "已发送核对过的清单。";
  const foreground: string[] = [], originals: string[] = [], reviewed: string[] = [];
  let child = "", main = 0, parent = 0, worker = 0;
  const work = (action: string, args = {}) => toolTurn("kulo_work", { action, ...args });
  f.provider.setResponses(Array.from({ length: 36 }, () => (ctx: TranscriptContext) => {
    const tools = collectContextTools(ctx);
    if (tools.has("kulo_dispatch")) {
      foreground.push(JSON.stringify(ctx.messages));
      switch (main++) {
        case 0: return toolTurn("kulo_dispatch", { inline_wait_ms: 0 });
        case 1: return textTurn("我来跟进。");
        case 2: {
          const line = lastUserText(ctx).split("\n").find(l => l.startsWith('[{"asset_id"'));
          return toolTurn("kulo_publish_asset", { asset_id: JSON.parse(line ?? "[]")[0]?.asset_id ?? "missing" });
        }
        default: return textTurn(answer);
      }
    }
    if (tools.has("kulo_work")) {
      const last = () => JSON.parse(toolResultText(allToolResults(ctx, "kulo_work").at(-1)));
      switch (parent++) {
        case 0: return work("delegate", { member_id: member.id, goal: "制作 result.csv" });
        case 1: child = last().task_id; return work("wait");
        case 2: case 6: return work("inspect", { task_id: child });
        case 3: case 7:
          originals.push(last().report.attachments[0].id);
          return work("inspect", { task_id: child, asset_id: originals.at(-1) });
        case 4: reviewed.push(last().text); return work("revise", { task_id: child, feedback });
        case 5: return work("wait");
        case 8: reviewed.push(last().text); return work("accept", { task_id: child, feedback: "核对通过" });
        default: return reportTurn("已核对修订版清单。");
      }
    }
    if (tools.has("kulo_report")) {
      switch (worker++) {
        case 0: return toolTurn("write", { path, content: old });
        case 2: return toolTurn("write", { path, content: corrected });
        default: return reportTurn(note, { files: [{ path }] });
      }
    }
    return textTurn("收到。");
  }));
  const device = await f.pairAndroid();
  const other = await f.hub.createTopic("其他对话");
  const connect = (p: typeof f.phone) => connectHubWs(f.origin + "/ws/client", p.clientToken, p.spkiSHA256);
  const [desktop, ios, android] = await Promise.all([connectHubWs(f.server.clientWsUrl), connect(f.phone), connect(device)]);
  await Promise.all([desktop, ios, android].map(c => c.waitType("hub.snapshot")));
  const cmd = { type: "chat.send" as const, topicId: "root", requestId: "table",
    content: "让 Neon 核对清单，把 result.csv 原件作为附件发给我。" };
  ios.send(cmd);
  await ios.waitType("hub.ack", m => m.requestId === cmd.requestId);
  await ios.close();
  android.send({ type: "topic.select", topicId: other.id, requestId: "other" });
  await android.waitType("hub.messages", s => s.topicId === other.id);
  const view = await waitForTopicSettled(f.hub, "root", v => v.messages.some(m => m.text === answer), 8_000);
  expect(reviewed).toEqual([old, corrected]);
  expect(new Set(originals).size).toBe(2);
  const tickets = (await f.hub.harness.snapshot(KuloStateDoc, BG))!.tickets;
  expect(Object.keys(tickets)).toHaveLength(2);
  expect(tickets[child]!.executionRoute).toMatchObject({ kind: "assignment", accepted: { runEpoch: tickets[child]!.runEpoch } });
  expect(tickets[child]!.finalRelay).toBeUndefined();
  const reconnected = await connect(f.phone);
  await reconnected.waitType("hub.snapshot");
  reconnected.send(cmd);
  expect((await reconnected.waitType("hub.ack", m => m.requestId === cmd.requestId)).deduplicated).toBe(true);
  const privateValues = ["OBSOLETE_DRAFT", originals[0]!, "成员私有资料", "内部返工意见", note, "kulo_work", "executionRoute"];
  const clean = (data: unknown) => {
    const text = JSON.stringify(data);
    expect.soft(privateValues.filter(value => text.includes(value))).toEqual([]);
  };
  const check = (messages: ChatDisplayItem[]) => {
    expect(messages.filter(m => m.text === answer).map(m => m.id)).toEqual([view.messages.find(m => m.text === answer)!.id]);
    expect(messages.flatMap(m => m.parts ?? []).flatMap(p => "assetId" in p ? [p.assetId] : [])).toEqual([originals[1]]);
  };
  android.send({ type: "state.sync" });
  const switched = await android.waitType("hub.snapshot", s => s.activeTopicId === other.id);
  expect(switched.messages).toHaveLength(0);
  android.send({ type: "topic.select", topicId: "root", requestId: "go-back" });
  await android.waitType("hub.ack", m => m.requestId === "go-back");
  for (const client of [desktop, android, reconnected]) {
    client.send({ type: "state.sync" });
    const snapshot = await client.waitType("hub.snapshot", s => !s.live.busy && s.messages.some(m => m.text === answer), 4_000);
    check(snapshot.messages);
    client.send({ type: "ticket.inspect", ticketId: child });
    await client.waitType("hub.ticket_detail", m => m.ticket.id === child, 4_000);
    clean(client.messages);
  }
  const watch = await f.request("/api/client/commands", "POST", { type: "topic.select", topicId: "root", requestId: "watch" });
  expect(watch.status).toBe(200);
  clean(watch.data);
  check(JSON.parse(watch.data).snapshot.messages);
  clean(ios.messages);
  clean(notices);
  clean(foreground);
  for (const p of [f.phone, device]) {
    const current = await f.request("/api/uploads/" + originals[1], "GET", undefined, p.clientToken);
    expect(current.status).toBe(200);
    expect(current.data).toBe(corrected);
    const stale = await f.request("/api/uploads/" + originals[0], "GET", undefined, p.clientToken);
    expect([403, 404]).toContain(stale.status);
    clean(stale.data);
  }
}, 20_000);
