import type { IncomingHttpHeaders } from "node:http";
import type { Socket } from "node:net";
import type { DeviceTransport, RelayDirectForward } from "@kulo/protocol";
import type { WebSocket } from "ws";

type RemoteRelay = (ip: string, port: number) => string | undefined;

function connectorSource(headers: IncomingHttpHeaders): RelayDirectForward | undefined {
  const address = headers["x-kulo-connector-source-ip"], port = headers["x-kulo-connector-source-port"];
  if (typeof address === "string" && typeof port === "string" && /^[1-9][0-9]{0,4}$/.test(port) && Number(port) <= 65535) {
    return { address, port: Number(port) };
  }
}

/** Public ingress and WS relay dial the connector over loopback. A direct TCP
 * relay instead dials from a paired Env. Match the two ends of the live socket. */
export class ConnectorTransports {
  readonly #forwarded = new Map<number, DeviceTransport>();
  readonly #pending = new Map<string, (relayNodeId: string) => void>();

  track(socket: Socket, relayNodeId?: string) {
    const port = socket.localPort;
    if (!port || socket.destroyed) return;
    const observed: DeviceTransport = relayNodeId ? { transportRoute: "relay", relayNodeId } : { transportRoute: "public" };
    this.#forwarded.set(port, observed);
    socket.once("close", () => {
      if (this.#forwarded.get(port) === observed) this.#forwarded.delete(port);
    });
  }

  // The control channel can lag the TLS handshake. Only keep the connector's
  // source tuple while this WebSocket is waiting for a matching report.
  watchRelay(ws: WebSocket, headers: IncomingHttpHeaders, confirm: (relayNodeId: string) => void) {
    const source = connectorSource(headers);
    if (!source || !headers["x-kulo-connector-route"]) return;
    const key = `${source.address}:${source.port}`;
    this.#pending.set(key, confirm);
    ws.once("close", () => {
      if (this.#pending.get(key) === confirm) this.#pending.delete(key);
    });
  }

  confirmRelays(forwards: readonly RelayDirectForward[], remoteRelay: RemoteRelay) {
    if (!this.#pending.size) return;
    for (const { address, port } of forwards) {
      const key = `${address}:${port}`, confirm = this.#pending.get(key);
      if (!confirm) continue;
      const id = remoteRelay(address, port);
      if (!id) continue;
      this.#pending.delete(key);
      confirm(id);
    }
  }

  // Called only for the authenticated local connector, which strips client-supplied headers.
  read(headers: IncomingHttpHeaders, remoteRelay: RemoteRelay): DeviceTransport {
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
    const source = connectorSource(headers);
    if (source) {
      const { address, port } = source;
      const local = route === "loopback" && address === "127.0.0.1" && this.#forwarded.get(port);
      if (local) return local;
      const relayNodeId = remoteRelay(address, port);
      if (relayNodeId) return { transportRoute: "relay", relayNodeId };
    }
    return route === "lan" || route === "tailscale" ? { transportRoute: route } : {};
  }
}
