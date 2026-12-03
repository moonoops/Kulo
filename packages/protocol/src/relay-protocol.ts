import type { PublicFirewallStatus } from "./public-address.js";

export const KULO_RELAY_SUBPROTOCOL = "kulo-relay-mux-v1" as const;
export const RELAY_MAX_FRAME_PAYLOAD_BYTES = 16 * 1024;
const HEADER_BYTES = 5;

export enum RelayFrameType {
  OPEN = 1,
  OPEN_OK = 2,
  DATA = 3,
  WINDOW_UPDATE = 4,
  FIN = 5,
  RST = 6,
  PING = 7,
  PONG = 8,
}

export interface RelayFrame {
  type: RelayFrameType;
  connId: number;
  payload: Uint8Array;
}

function assertFrameType(value: number): asserts value is RelayFrameType {
  if (!Number.isInteger(value) || value < RelayFrameType.OPEN || value > RelayFrameType.PONG) {
    throw new RangeError("Invalid relay frame type");
  }
}

function assertUint32(value: number): void {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff_ffff) {
    throw new RangeError("Invalid relay uint32");
  }
}

function assertPayloadSize(size: number): void {
  if (size > RELAY_MAX_FRAME_PAYLOAD_BYTES) throw new RangeError("Relay frame payload exceeds 16 KiB");
}

export function encodeRelayFrame({ type, connId, payload }: RelayFrame): Uint8Array {
  assertFrameType(type);
  assertUint32(connId);
  if (!(payload instanceof Uint8Array)) throw new TypeError("Invalid relay frame payload");
  assertPayloadSize(payload.byteLength);
  const bytes = new Uint8Array(HEADER_BYTES + payload.byteLength);
  bytes[0] = type;
  new DataView(bytes.buffer).setUint32(1, connId);
  bytes.set(payload, HEADER_BYTES);
  return bytes;
}

export function decodeRelayFrame(bytes: Uint8Array): RelayFrame {
  if (bytes.byteLength < HEADER_BYTES) throw new RangeError("Truncated relay frame header");
  assertPayloadSize(bytes.byteLength - HEADER_BYTES);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const type = view.getUint8(0);
  assertFrameType(type);
  return { type, connId: view.getUint32(1), payload: bytes.subarray(HEADER_BYTES) };
}

export function encodeRelayUint32(value: number): Uint8Array {
  assertUint32(value);
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value);
  return bytes;
}

export function decodeRelayUint32(bytes: Uint8Array): number {
  if (bytes.byteLength !== 4) throw new RangeError("Relay uint32 payload must be four bytes");
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0);
}

export interface RelayDirectTarget {
  host: string;
  port: number;
  transport: "tailscale" | "lan";
}

export interface HubRelayConfigDirective {
  configRevision: number;
  enabled: boolean;
  listenPort: number;
  hubId: string;
  expectedSpkiSHA256: string;
  leaseExpiresAt: number;
  directTargets: RelayDirectTarget[];
  wsRelayPath: "/ws/relay";
  maxConnections: number;
  maxPerIpConnections: number;
}

export interface EnvRelayStatusReport {
  configRevision: number;
  state: "stopped" | "listening" | "error";
  listenPort?: number;
  backhaulMode?: "direct-tcp" | "ws-relay";
  activeConnections: number;
  firewall?: PublicFirewallStatus;
  error?: string;
  errorCode?: "public_port_in_use" | "backhaul_unavailable" | "relay_error";
}

export interface HubPublicProbeRequest {
  requestId: string;
  configRevision: number;
  origin: string;
  expectedSpkiSHA256: string;
  hubId: string;
  probeNonce: string;
  timeoutMs: number;
}

export interface EnvPublicProbeResult {
  requestId: string;
  configRevision: number;
  ok: boolean;
  origin: string;
  resolvedIp?: string;
  addressFamily?: "ipv4" | "ipv6";
  rttMs?: number;
  error?: string;
  proofHmac?: string;
}
