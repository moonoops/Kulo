import { RelayMux, type RelayUpstream } from "@kulo/env";
import { KULO_RELAY_SUBPROTOCOL } from "@kulo/protocol";
import type { IncomingMessage } from "node:http";
import { connect } from "node:net";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import type { DeviceInterconnectionManager } from "./devices.js";

export interface RelayHubBridgeOptions {
  devices: Pick<DeviceInterconnectionManager, "enabled" | "authenticateEnv" | "isRevoked">;
  isRelayAllowed(deviceId: string): boolean;
  getLocalConnectorPort(): number | undefined;
}

interface Session {
  epoch: string | number;
  ws: WebSocket;
  mux: RelayMux;
  streams: number;
}

function reject(socket: Duplex, status: "401 Unauthorized" | "403 Forbidden"): void {
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => socket.destroy());
}

export class RelayHubBridge {
  readonly #wss = new WebSocketServer({
    noServer: true, clientTracking: false, maxPayload: 128 * 1024, perMessageDeflate: false,
    handleProtocols: protocols => protocols.has(KULO_RELAY_SUBPROTOCOL) && KULO_RELAY_SUBPROTOCOL,
  });
  readonly #sessions = new Map<string, Session>();
  #generation = 0;
  #streams = 0;
  #closed = false;

  constructor(private readonly options: RelayHubBridgeOptions) {}

  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const { devices } = this.options;
    if (this.#closed || !devices.enabled) return reject(socket, "403 Forbidden");
    const token = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
    const deviceId = token && devices.authenticateEnv(token);
    if (!deviceId) return reject(socket, "401 Unauthorized");
    const claimedId = req.headers["x-kulo-device-id"];
    const protocols = req.headers["sec-websocket-protocol"]?.split(",").map(protocol => protocol.trim());
    if ((claimedId !== undefined && claimedId !== deviceId) || !this.#authorized(deviceId) ||
        !protocols?.includes(KULO_RELAY_SUBPROTOCOL)) return reject(socket, "403 Forbidden");

    this.#wss.handleUpgrade(req, socket, head, ws => {
      this.disconnectDevice(deviceId);
      const header = req.headers["x-kulo-relay-epoch"];
      const epoch = typeof header === "string" && header ? header : ++this.#generation;
      const session: Session = {
        epoch, ws, streams: 0, mux: new RelayMux(ws, () => this.#connect(deviceId, session)),
      };
      this.#sessions.set(deviceId, session);
      const forget = () => {
        session.mux.close();
        const current = this.#sessions.get(deviceId);
        // Reconnects may repeat an epoch header. A late close belongs to its original transport.
        if (current?.epoch === epoch && current.ws === ws) this.#sessions.delete(deviceId);
      };
      ws.on("error", forget).once("close", forget);
    });
  }

  #authorized(deviceId: string): boolean {
    return this.options.devices.enabled && !this.options.devices.isRevoked(deviceId) && this.options.isRelayAllowed(deviceId);
  }

  #connect(deviceId: string, session: Session): RelayUpstream {
    if (!this.#authorized(deviceId)) return { reason: 1 };
    if (session.streams >= 64 || this.#streams >= 128) return { reason: 3 };
    try {
      const port = this.options.getLocalConnectorPort();
      if (port === undefined || !Number.isInteger(port) || port < 1 || port > 65535) return { reason: 2 };
      const socket = connect({ host: "127.0.0.1", port, allowHalfOpen: true });
      session.streams++;
      this.#streams++;
      return { socket, release: () => { session.streams--; this.#streams--; } };
    } catch {
      return { reason: 2 };
    }
  }

  hasConnectedRelays(): boolean {
    for (const id of this.#sessions.keys()) if (this.isRelayConnected(id)) return true;
    return false;
  }

  isRelayConnected(deviceId: string): boolean {
    const session = this.#sessions.get(deviceId);
    return !!session && session.ws.readyState === session.ws.OPEN;
  }

  disconnectDevice(deviceId: string): void {
    const session = this.#sessions.get(deviceId);
    if (!session) return;
    this.#sessions.delete(deviceId);
    session.mux.close();
    session.ws.terminate();
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const deviceId of this.#sessions.keys()) this.disconnectDevice(deviceId);
    this.#wss.close();
  }
}
