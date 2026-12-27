import { describe, expect, it } from "vitest";
import type { ChatDisplayItem, EffectiveQuietHours, IdentityRead } from "@kulo/protocol";
import { registerCleanup, waitFor } from "./helpers/temp-env.js";
import { connectHubWs } from "./helpers/net-ws-harness.js";
import { hasWatchTestConnector, openWatchTestHub } from "./helpers/watch-hub.js";

describe.skipIf(!hasWatchTestConnector)("shared owner chat over desktop WS and paired mobile HTTPS", () => {
  it("uses one SOUL and quiet schedule, accepts two messages, and replays only committed speech on every device", async () => {
    const parts = ["傍晚去湖边吧。", "那时候人少，能看到白鹭。", "想顺路买杯茶吗？"];
    const f = await openWatchTestHub({ replies: ["<messages/>\n" + parts.join("\n<message_break/>\n"), "那就走小路。"] });
    registerCleanup(f.close);
    const android = await f.pairAndroid();
    const phone = f.phone.clientToken;
    const mobile = async (url: string, token: string, body?: object, status = 200) => {
      const res = await f.request(url, body ? "POST" : "GET", body, token);
      expect(res.status, url).toEqual(status);
      return JSON.parse(res.data);
    };
    const desktop = await connectHubWs(f.server.clientWsUrl);
    registerCleanup(desktop.close);
    await desktop.waitType("hub.snapshot");

    const soul = "/api/soul";
    const original = await (await f.admin(soul)).json() as IdentityRead;
    const edit = { file: "SOUL.md", expected: original.version, content: "# SOUL.md\n\n说话简短。", summary: "语气", dualSignConfirmed: true };
    expect((await f.admin(soul + "/save", "POST", edit)).status).toBe(200);
    const current = await mobile(soul, phone) as IdentityRead;
    expect(current.content).toBe(edit.content);
    const revised = { ...edit, expected: current.version, content: edit.content + " 少用感叹号。" };
    const saved = await mobile(soul + "/save", android.clientToken, revised);
    expect(saved.backupId).toMatch(/^SOUL\.md\./);
    expect((await f.admin(soul + "/save", "POST", revised)).status).toBe(409);
    expect((await mobile(soul, phone)).content).toBe(revised.content);
    const restored = await f.admin(soul + "/rollback", "POST", {
      file: edit.file, backupId: saved.backupId, expected: saved.version, summary: "恢复", dualSignConfirmed: true,
    });
    expect(restored.status).toBe(200);
    expect((await mobile(soul, android.clientToken)).content).toBe(edit.content);

    const quiet = "/api/quiet-hours";
    const rule = await mobile(quiet, phone) as EffectiveQuietHours;
    expect(rule).toMatchObject({ mode: "smart", enabled: true, start: "23:00", end: "08:00" });
    const minute = Math.floor(Date.now() / 60_000);
    const clock = (delta: number) => new Date((minute + delta) * 60_000).toISOString().slice(11, 16);
    const update = { mode: "strict", timezone: "UTC", enabled: true, start: clock(-20), end: clock(20), expectedRevision: rule.revision };
    const { affectedSchedules, ...strict } = await mobile(quiet, phone, update);
    expect(affectedSchedules).toBe(0);
    expect(strict).toMatchObject({ mode: "strict", revision: rule.revision + 1 });
    for (const t of [f.watch.clientToken, android.clientToken]) expect(await mobile(quiet, t)).toEqual(strict);
    await mobile(quiet, f.watch.clientToken, { ...update, expectedRevision: strict.revision }, 403);
    await mobile(quiet, android.clientToken, update, 409);
    expect(await (await f.admin(quiet)).json()).toEqual(strict);

    const alerts: string[] = [];
    registerCleanup(f.hub.subscribe({ onNotification: evt => alerts.push(evt.id), onUrgentPush: evt => alerts.push(evt.id) }));
    for (const [id, content] of [["one", "周末出去散步吧"], ["two", "想去安静的地方"]] as const) {
      desktop.send({ type: "chat.send", requestId: id, topicId: "root", content });
      await desktop.waitType("hub.ack", m => m.requestId === id);
    }
    const committed = async () => (await f.hub.getTopicView("root")).messages.filter(m => m.role === "assistant");
    const rows = await waitFor(async () => {
      const r = await committed();
      return r.length >= 3 && r;
    }, 6000);
    expect(rows.map(m => m.text)).toEqual(parts);
    expect(new Set(rows.map(m => m.speech?.groupId)).size).toBe(1);
    expect(rows.map(m => m.speech?.index)).toEqual([0, 1, 2]);
    const cmd = "/api/client/commands";
    for (const [i, token] of [phone, android.clientToken, f.watch.clientToken].entries()) {
      const { snapshot } = await mobile(cmd, token, { type: "topic.select", topicId: "root", requestId: "open" + i });
      const replies = (snapshot.messages as ChatDisplayItem[]).filter(m => m.role === "assistant");
      expect(replies.map(m => m.id)).toEqual(rows.map(m => m.id));
      expect(replies.map(m => m.text)).toEqual(parts);
    }
    const reply = { type: "chat.send", requestId: "from-phone", topicId: "root", content: "嗯，走小路吧", seenSpeechIds: rows.map(m => m.id) };
    await mobile(cmd, phone, reply);
    await mobile(cmd, phone, reply);
    await waitFor(async () => (await committed()).length === 4, 6000);
    const after = await f.hub.getTopicView("root");
    expect(after.messages.filter(m => m.requestId === reply.requestId)).toHaveLength(1);
    expect(after.messages.at(-1)?.text).toBe("那就走小路。");
    const reconnect = await connectHubWs(f.server.clientWsUrl);
    registerCleanup(reconnect.close);
    const replay = await reconnect.waitType("hub.snapshot");
    expect(replay.messages.map(m => [m.id, m.text])).toEqual(after.messages.map(m => [m.id, m.text]));
    expect(replay.messages.filter(m => m.role === "user").map(m => m.text))
      .toEqual(["周末出去散步吧", "想去安静的地方", reply.content]);
    expect(alerts).toEqual([]);
  });
});
