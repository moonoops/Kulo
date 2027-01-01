import type { IncomingHttpHeaders } from "node:http";
import type { Socket } from "node:net";
import { ipFamilyOf, isIpFamily, normalizeIp, type DeviceTransport, type IpFamily, type RelayDirectForward } from "@kulo/protocol";
import type { WebSocket } from "ws";

export interface RelayMatch { relayNodeId: string; ipFamily?: IpFamily; relayIpFamily?: IpFamily }
type RemoteRelay = (ip: string, port: number) => string | RelayMatch | undefined;

function connectorSource(headers: IncomingHttpHeaders): RelayDirectForward | undefined {
  const address = headers["x-kulo-connector-source-ip"], port = headers["x-kulo-connector-source-port"];
  if (typeof address === "string" && typeof port === "string" && /^[1-9][0-9]{0,4}$/.test(port) && Number(port) <= 65535) {
    return { address, port: Number(port) };
  }
}

function explicitIpFamily(headers: IncomingHttpHeaders): IpFamily | undefined {
  const raw = headers["x-kulo-connector-ip-family"];
  return isIpFamily(raw) ? raw : undefined;
}

function nonLoopbackIpFamily(address: string | undefined): IpFamily | undefined {
  if (!address) return undefined;
  const norm = normalizeIp(address);
  if (!norm || norm === "127.0.0.1" || norm === "::1") return undefined;
  return ipFamilyOf(norm);
}

function normalizeRelayMatch(res: string | RelayMatch | undefined, fallbackBackhaulIp?: string): RelayMatch | undefined {
  if (!res) return undefined;
  if (typeof res === "string") {
    const relayIpFamily = nonLoopbackIpFamily(fallbackBackhaulIp);
    return { relayNodeId: res, ...(relayIpFamily ? { relayIpFamily } : {}) };
  }
  const relayIpFamily = res.relayIpFamily ?? nonLoopbackIpFamily(fallbackBackhaulIp);
  return {
    relayNodeId: res.relayNodeId,
    ...(res.ipFamily ? { ipFamily: res.ipFamily } : {}),
    ...(relayIpFamily ? { relayIpFamily } : {}),
  };
}

/** Public ingress and WS relay dial the connector over loopback. A direct TCP
 * relay instead dials from a paired Env. Match the two ends of the live socket. */
export class ConnectorTransports {
  readonly #forwarded = new Map<number, DeviceTransport>();
  readonly #publicClients = new Map<number, string>();
  readonly #pending = new Map<string, (match: RelayMatch) => void>();

  track(socket: Socket, relayNodeId?: string, ipFamily?: IpFamily, relayIpFamily?: IpFamily, clientAddress?: string) {
    const port = socket.localPort;
    if (!port || socket.destroyed) return;
    const observed: DeviceTransport = relayNodeId
      ? {
          transportRoute: "relay", relayNodeId,
          ...(ipFamily ? { ipFamily } : {}),
          ...(relayIpFamily ? { relayIpFamily } : {}),
        }
      : {
          transportRoute: "public",
          ...(ipFamily ? { ipFamily } : {}),
        };
    this.#forwarded.set(port, observed);
    if (!relayNodeId && clientAddress) this.#publicClients.set(port, clientAddress);
    else this.#publicClients.delete(port);
    socket.once("close", () => {
      if (this.#forwarded.get(port) === observed) {
        this.#forwarded.delete(port);
        this.#publicClients.delete(port);
      }
    });
  }

  readPublicClientAddress(headers: IncomingHttpHeaders): string | undefined {
    if (headers["x-kulo-connector-route"] !== "loopback") return undefined;
    const source = connectorSource(headers);
    if (!source || source.address !== "127.0.0.1") return undefined;
    return this.#forwarded.get(source.port)?.transportRoute === "public"
      ? this.#publicClients.get(source.port)
      : undefined;
  }

  // The control channel can lag the TLS handshake. Only keep the connector's
  // source tuple while this WebSocket is waiting for a matching report.
  watchRelay(ws: WebSocket, headers: IncomingHttpHeaders, confirm: (match: RelayMatch) => void) {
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
      const match = normalizeRelayMatch(remoteRelay(address, port), address);
      if (!match) continue;
      this.#pending.delete(key);
      confirm(match);
    }
  }

  // Called only for the authenticated local connector, which strips client-supplied headers.
  read(headers: IncomingHttpHeaders, remoteRelay: RemoteRelay): DeviceTransport {
    const route = headers["x-kulo-connector-route"];
    const source = connectorSource(headers);
    if (route === "p2p") {
      const path = headers["x-kulo-connector-p2p-path"];
      const turnPolicy = path === "turn" ? headers["x-kulo-connector-turn-policy"] : undefined;
      const ipFamily = explicitIpFamily(headers) ?? nonLoopbackIpFamily(source?.address);
      return {
        transportRoute: route,
        ...(path === "direct" || path === "turn" ? { p2pPath: path } : {}),
        ...(turnPolicy === "normal" || turnPolicy === "text_only" ? { turnPolicyMode: turnPolicy } : {}),
        ...(ipFamily ? { ipFamily } : {}),
      };
    }
    if (source) {
      const { address, port } = source;
      const local = route === "loopback" && address === "127.0.0.1" && this.#forwarded.get(port);
      if (local) return local;
      const match = normalizeRelayMatch(remoteRelay(address, port), address);
      if (match) {
        return {
          transportRoute: "relay",
          relayNodeId: match.relayNodeId,
          ...(match.ipFamily ? { ipFamily: match.ipFamily } : {}),
          ...(match.relayIpFamily ? { relayIpFamily: match.relayIpFamily } : {}),
        };
      }
    }
    if (route === "lan" || route === "tailscale") {
      const ipFamily = explicitIpFamily(headers) ?? nonLoopbackIpFamily(source?.address);
      return { transportRoute: route, ...(ipFamily ? { ipFamily } : {}) };
    }
    return {};
  }
}
