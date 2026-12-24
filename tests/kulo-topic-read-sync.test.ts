import { describe, expect, it, vi } from "vitest";
import { createHubFixture } from "./helpers/hub-harness.js";
import { connectHubWs } from "./helpers/net-ws-harness.js";
import { registerCleanup, useTempDir } from "./helpers/temp-env.js";
import { hasWatchTestConnector, openWatchTestHub } from "./helpers/watch-hub.js";

describe("personal Hub read positions", () => {
  it("does not clear peers on a failed write and accepts the same position on retry", async () => {
    const f = await createHubFixture({ http: true });
    const client = await connectHubWs(f.server!.clientWsUrl);
    await client.waitType("hub.snapshot");
    const mark = { type: "topic.read" as const, topicId: "root", readAt: 12 };
    const write = vi.spyOn(f.hub.harness, "commit").mockRejectedValueOnce(new Error("write failed"));
    try {
      client.send({ ...mark, requestId: "failed" });
      await client.waitType("hub.error", m => m.requestId === "failed");
    } finally { write.mockRestore(); }
    const peer = await connectHubWs(f.server!.clientWsUrl);
    expect((await peer.waitType("hub.snapshot")).topicReadAt).toEqual({});
    expect(client.messages.some(m => m.type === "hub.read_cursors")).toBe(false);
    client.send({ ...mark, requestId: "retry" });
    expect((await peer.waitType("hub.read_cursors")).topicReadAt).toEqual({ root: 12 });
  });

  it("shares committed positions with both desktop sessions, retains the latest on restart and isolates Hubs", async () => {
    const stateDir = useTempDir("kulo-read-state-");
    const first = await createHubFixture({ http: true, config: { stateDir } });
    const a = await connectHubWs(first.server!.clientWsUrl);
    const b = await connectHubWs(first.server!.clientWsUrl);
    for (const socket of [a, b]) expect((await socket.waitType("hub.snapshot")).topicReadAt).toEqual({});
    a.send({ type: "topic.read", topicId: "root", readAt: 7, requestId: "first" });
    expect((await b.waitType("hub.read_cursors")).topicReadAt).toEqual({ root: 7 });
    expect(await a.waitType("hub.ack")).toMatchObject({ action: "topic.read", requestId: "first" });
    b.send({ type: "topic.read", topicId: "root", readAt: 14, requestId: "second" });
    a.send({ type: "topic.read", topicId: "root", readAt: 5, requestId: "stale" });
    await a.waitType("hub.ack", m => m.requestId === "stale");
    await b.waitType("hub.ack", m => m.requestId === "second");
    await a.waitType("hub.read_cursors", m => m.topicReadAt.root === 14);
    expect(a.messages.filter(m => m.type === "hub.read_cursors")).toHaveLength(2);
    for (const [requestId, readAt] of Object.entries({ negative: -1, future: Date.now() + 60_000, fraction: 2.5 })) {
      b.send({ type: "topic.read", topicId: "root", readAt, requestId });
      expect(await b.waitType("hub.error", m => m.requestId === requestId)).toMatchObject({ code: "invalid_topic_read" });
    }
    await Promise.all([a.close(), b.close()]);
    await first.close();
    const restarted = await createHubFixture({ http: true, config: { stateDir } });
    const reopened = await connectHubWs(restarted.server!.clientWsUrl);
    expect((await reopened.waitType("hub.snapshot")).topicReadAt).toEqual({ root: 14 });
    const other = await createHubFixture({ http: true });
    const unrelated = await connectHubWs(other.server!.clientWsUrl);
    expect((await unrelated.waitType("hub.snapshot")).topicReadAt).toEqual({});
  });

  it.skipIf(!hasWatchTestConnector)("shares phone, independent Android, Watch and desktop reads over TLS and WebSocket", async () => {
    const f = await openWatchTestHub();
    registerCleanup(f.close);
    const android = await f.pairAndroid();
    const desktop = await connectHubWs(f.server.clientWsUrl);
    await desktop.waitType("hub.snapshot");
    const report = async (token: string, topicReadAt: Record<string, number>) => {
      const r = await f.request("/api/mobile/presence", "POST", { topicReadAt }, token);
      expect(r.status).toBe(200);
      return JSON.parse(r.data).topicReadAt;
    };
    expect(await report(f.phone.clientToken, { root: 10 })).toEqual({ root: 10 });
    await desktop.waitType("hub.read_cursors", m => m.topicReadAt.root === 10);
    expect(await report(android.clientToken, { root: 9 })).toEqual({ root: 10 });
    desktop.send({ type: "topic.read", topicId: "root", readAt: 20, requestId: "desktop" });
    await desktop.waitType("hub.ack");
    expect(await report(f.watch.clientToken, {})).toEqual({ root: 20 });
    expect(await report(android.clientToken, { root: 30 })).toEqual({ root: 30 });
    await desktop.waitType("hub.read_cursors", m => m.topicReadAt.root === 30);
    expect(await report(f.phone.clientToken, { root: 19 })).toEqual({ root: 30 });
  });
});
