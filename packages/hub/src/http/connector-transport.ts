import type { IncomingHttpHeaders } from "node:http";
import type { Socket } from "node:net";
import type { DeviceTransport } from "@kulo/protocol";

/** Public ingress and WS relay dial the connector over loopback. A direct TCP
 * relay instead dials from a paired Env. Match the two ends of the live socket. */
export class ConnectorTransports {
  readonly #forwarded = new Map<number, DeviceTransport>();

  track(socket: Socket, relayNodeId?: string) {
    const port = socket.localPort;
    if (!port || socket.destroyed) return;
    const observed: DeviceTransport = relayNodeId ? { transportRoute: "relay", relayNodeId } : { transportRoute: "public" };
    this.#forwarded.set(port, observed);
    socket.once("close", () => {
      if (this.#forwarded.get(port) === observed) this.#forwarded.delete(port);
    });
  }

  // Called only for the authenticated local connector, which strips client-supplied headers.
  read(headers: IncomingHttpHeaders, remoteRelay: (ip: string, port: number) => string | undefined): DeviceTransport {
    const route = headers["x-kulo-connector-route"];
    if (route === "p2p") {
      const path = headers["x-kulo-connector-p2p-path"];
      const turnPolicy = path === "turn" ? headers["x-kulo-connector-turn-policy"] : undefined;
      return {
        transportRoute: route,
        ...(path === "direct" || path === "turn" ? { p2pPath: path } : {}),
        ...(turnPolicy === "normal" || turnPolicy === "text_only" ? { turnPolicyMode: turnPolicy } : {}),
      };
    }
    const ip = headers["x-kulo-connector-source-ip"], port = headers["x-kulo-connector-source-port"];
    if (typeof ip === "string" && typeof port === "string" && /^[1-9][0-9]{0,4}$/.test(port)) {
      const local = route === "loopback" && ip === "127.0.0.1" && this.#forwarded.get(Number(port));
      if (local) return local;
      const relayNodeId = remoteRelay(ip, Number(port));
      if (relayNodeId) return { transportRoute: "relay", relayNodeId };
    }
    return route === "lan" || route === "tailscale" ? { transportRoute: route } : {};
  }
}
