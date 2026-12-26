import { describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { PublicIngressManager } from "@kulo/env";
import { RELAY_MAX_DIRECT_FORWARDS, type EnvRelayStatusReport, type RelayDirectForward } from "@kulo/protocol";
import { BridgeRelayControl } from "../packages/env/src/bridge-ws.js";
import { pinnedFetch } from "../packages/env/src/pinned-tls.js";
import { RelayServer } from "../packages/env/src/relay-server.js";
import { createMockHttpsServer } from "./helpers/net-ws-harness.js";
import { createSelfSignedTlsMaterial } from "./helpers/push-harness.js";
import { registerCleanup, waitFor } from "./helpers/temp-env.js";

describe("direct TCP relay observations", () => {
  it("reports the outbound source before TLS completes and clears the association with one close update", async () => {
    const { key, cert, spkiSHA256 } = createSelfSignedTlsMaterial();
    const reports: EnvRelayStatusReport[] = [];
    const handshakes = new Map<number, EnvRelayStatusReport | undefined>();
    let received: RelayDirectForward | undefined;
    const hub = await createMockHttpsServer({ key, cert }, ({ raw }) => {
      received = { address: raw.socket.remoteAddress!, port: raw.socket.remotePort! };
      return { body: "ok" };
    });
    hub.server.on("secureConnection", (s) => { handshakes.set(s.remotePort!, reports.at(-1)); });
    const ingress = new PublicIngressManager({ firewall: false });
    const relay = new RelayServer({ publicIngress: ingress, getWsRelayTarget: () => null, onStatusChange: (r) => reports.push(r) });
    registerCleanup(() => relay.close());
    await relay.applyConfig({
      enabled: true, hubId: "test", listenPort: 0, configRevision: 1, leaseExpiresAt: Date.now() + 60_000,
      expectedSpkiSHA256: spkiSHA256, wsRelayPath: "/ws/relay", maxConnections: 64, maxPerIpConnections: 8,
      directTargets: [{ transport: "lan", host: "127.0.0.1", port: hub.port }],
    });
    expect(reports.at(-1)).toMatchObject({ state: "listening", backhaulMode: "direct-tcp", activeConnections: 0 });
    reports.length = 0;
    const response = await pinnedFetch("https://127.0.0.1:" + ingress.listenPort, {}, { expectedSpkiSHA256: spkiSHA256 });
    expect(await response.text()).toBe("ok");
    expect(received).toBeDefined();
    expect(handshakes.get(received!.port)).toMatchObject({ activeConnections: 1, directForwards: [received] });
    await waitFor(() => reports.at(-1)?.activeConnections === 0);
    expect(reports).toHaveLength(2);
    expect(reports[1]).not.toHaveProperty("directForwards");
  });

  it("accepts legacy status, keeps only canonical socket fields and rejects invalid or unbounded observations", () => {
    const close = vi.fn(), onStatus = vi.fn(), ws = { close } as unknown as WebSocket;
    const bridge = new BridgeRelayControl(() => ws, onStatus);
    const basic = { configRevision: 5, state: "listening" as const, activeConnections: 1 };
    const send = (extra: object) => bridge.receive("relay", ws, { type: "env.relay_status", ...basic, ...extra });
    send({});
    expect(onStatus).toHaveBeenCalledWith("relay", basic);
    const valid = { address: "fd7a:115c:a1e0::1", port: 47325 };
    send({ directForwards: [{ ...valid, extraneous: "ignore" }] });
    expect(onStatus).toHaveBeenLastCalledWith("relay", { ...basic, directForwards: [valid] });
    const limit = Array.from({ length: RELAY_MAX_DIRECT_FORWARDS }, (_, i) => ({ ...valid, port: 5000 + i }));
    send({ activeConnections: limit.length, directForwards: limit });
    expect(close).not.toHaveBeenCalled();
    onStatus.mockClear();
    for (const bad of [
      { directForwards: [null] }, { directForwards: {} }, { directForwards: [valid, valid] },
      { activeConnections: limit.length + 1, directForwards: [...limit, valid] },
      { state: "stopped", directForwards: [valid] },
      ...[0, 65536, -1, 12.5, "443"].map((port) => ({ directForwards: [{ ...valid, port }] })),
      ...["invalid.local", "::FFFF:10.0.0.5", "fe80::1%utun0", "fd00:0000::1", "[::1]", "::1\n"].map((address) => ({ directForwards: [{ ...valid, address }] })),
    ]) {
      close.mockClear();
      send(bad);
      expect(close).toHaveBeenCalledWith(4002, "Invalid relay status");
    }
    expect(onStatus).not.toHaveBeenCalled();
  });
});
