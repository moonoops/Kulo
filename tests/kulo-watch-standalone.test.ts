import { afterEach, describe, expect, it } from "vitest";
import type { DeviceInterconnectionView, MobilePresenceResponse } from "@kulo/protocol";
import { HUB_TEST_ADMIN_TOKEN } from "./helpers/hub-auth.js";
import { hasWatchTestConnector, openWatchTestHub } from "./helpers/watch-hub.js";

type Fixture = Awaited<ReturnType<typeof openWatchTestHub>>;
let fixture: Fixture | undefined;
afterEach(async () => { const hub = fixture; fixture = undefined; await hub?.close(); });

async function watchCard(f: Fixture) {
  const view = await (await f.admin("/api/devices")).json() as DeviceInterconnectionView;
  return view.devices.find(device => device.id === f.watch.deviceId);
}

describe.skipIf(!hasWatchTestConnector)("Watch HTTPS presence and authorization", () => {
  it("shows a linked Watch online, then uses its own reported direct route and merges the pair's read cursors", async () => {
    const f = fixture = await openWatchTestHub();
    const report = async (data: unknown, token?: string) => {
      const reply = await f.request("/api/mobile/presence", "POST", data, token);
      expect(reply.status).toBe(200);
      return JSON.parse(reply.data) as MobilePresenceResponse;
    };
    expect(await watchCard(f)).toMatchObject({ status: "offline", deviceKind: "watchos", companionDeviceId: f.phone.deviceId });
    const linked = { watchDeviceId: f.watch.deviceId, paired: true, appInstalled: true, reachable: true };
    await report({ watchLinkState: linked, presence: "background" }, f.phone.clientToken);
    expect(await watchCard(f)).toMatchObject({ status: "online", connectionMode: "companion-relay" });
    await report({ watchLinkState: { ...linked, reachable: false } }, f.phone.clientToken);
    expect(await watchCard(f)).toMatchObject({ status: "offline" });
    expect(await report({ presence: "foreground", visibleTopicId: "root", detachedDirect: true,
      transportRoute: "public", topicReadAt: { root: 123 } })).toEqual({ ok: true, topicReadAt: { root: 123 } });
    expect(await watchCard(f)).toMatchObject({ status: "online", connectionMode: "direct-public" });
    expect(await report({ visibleTopicId: null, topicReadAt: { root: 45, other: 678 } }, f.phone.clientToken))
      .toEqual({ ok: true, topicReadAt: { root: 123, other: 678 } });
    expect(await report({})).toEqual({ ok: true, topicReadAt: { root: 123, other: 678 } });
    expect(f.hub.envManager.listEnvs().some(env => env.id === f.watch.deviceId)).toBe(false);
  });

  it("renews an authenticated Watch lease through ordinary REST and returns the same ticket board as the Hub", async () => {
    const f = fixture = await openWatchTestHub();
    expect(await watchCard(f)).toMatchObject({ status: "offline" });
    expect((await f.request("/api/topics")).status).toBe(200);
    expect(await watchCard(f)).toMatchObject({ status: "online" });
    const response = await f.request("/api/tickets");
    expect(response.status).toBe(200);
    expect(JSON.parse(response.data)).toEqual(f.hub.getCurrentTicketBoard());
    const view = JSON.parse((await f.request("/api/devices")).data) as DeviceInterconnectionView;
    expect(view.canManagePublicAccess).toBe(false);
    expect(f.hub.envManager.listEnvs().some(env => env.id === f.watch.deviceId)).toBe(false);
  });

  it("requires a paired mobile bearer on every route and preserves command-shaped errors", async () => {
    const f = fixture = await openWatchTestHub();
    for (const [url, method] of [
      ["/api/tickets", "GET"], ["/api/client/events", "GET"],
      ["/api/client/commands", "POST"], ["/api/mobile/presence", "POST"],
    ] as const) {
      const missing = await f.request(url, method, undefined, "");
      expect(missing.status).toBe(401);
      expect(JSON.parse(missing.data)).toMatchObject({ code: "unauthorized", error: expect.any(String), message: expect.any(String), retryable: false });
      const owner = await f.admin(url, method);
      expect(owner.status).toBe(403);
      const direct = new URL(url, f.server.url);
      direct.searchParams.set("token", f.watch.clientToken);
      expect((await fetch(direct, { method })).status).toBe(403);
    }
    const direct = await fetch(new URL("/api/tickets", f.server.url), {
      headers: { Authorization: `Bearer ${f.watch.clientToken}` },
    });
    expect(direct.status).toBe(200);
    expect((await f.request("/api/client/commands", "POST", { type: "state.sync" }, f.watch.envToken)).status).toBe(401);
    expect((await f.request("/api/client/commands", "POST", { type: "state.sync" }, HUB_TEST_ADMIN_TOKEN)).status).toBe(401);
    expect((await f.request("/api/client/commands", "POST", { type: "state.sync" }, f.watch.clientToken,
      { Origin: "https://unrelated.invalid" })).status).toBe(403);
    expect((await f.request("/api/tickets", "GET", undefined, f.watch.clientToken, { "X-Real-IP": "192.0.2.1" })).status).toBe(403);
    expect((await f.request("/api/mobile/presence", "POST", { watchLinkState: {
      watchDeviceId: "unrelated-watch", reachable: true,
    } }, f.phone.clientToken)).status).toBe(403);
  });
});
