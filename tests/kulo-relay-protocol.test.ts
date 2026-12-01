import { describe, expect, it } from "vitest";
import {
  KULO_RELAY_SUBPROTOCOL, RELAY_MAX_FRAME_PAYLOAD_BYTES, RelayFrameType,
  decodeRelayFrame, decodeRelayUint32, encodeRelayFrame, encodeRelayUint32, isClusterHubEndpoint,
} from "@kulo/protocol";

describe("kulo-relay-mux-v1 framing", () => {
  const window = Uint8Array.of(0, 2, 0, 0);
  const seq = Uint8Array.of(0, 0, 0, 42);
  const empty = new Uint8Array();

  it.each([
    [RelayFrameType.OPEN, 1, window], [RelayFrameType.OPEN_OK, 2, window],
    [RelayFrameType.DATA, 3, Uint8Array.of(0, 1, 255)], [RelayFrameType.WINDOW_UPDATE, 4, window],
    [RelayFrameType.FIN, 5, empty], [RelayFrameType.RST, 6, Uint8Array.of(0, 0, 0, 4)],
    [RelayFrameType.PING, 7, seq], [RelayFrameType.PONG, 8, seq],
  ] as const)("uses wire type %i and a five-byte header", (type, wireType, payload) => {
    const connId = type === RelayFrameType.PING || type === RelayFrameType.PONG ? 0 : 0xfedc_ba98;
    const idBytes = connId === 0 ? [0, 0, 0, 0] : [0xfe, 0xdc, 0xba, 0x98];
    const encoded = encodeRelayFrame({ type, connId, payload });
    expect([...encoded]).toEqual([wireType, ...idBytes, ...payload]);
    expect(decodeRelayFrame(encoded)).toEqual({ type, connId, payload });
  });

  it("reads only the bytes in a sliced view", () => {
    const bytes = Uint8Array.of(0xff, 3, 1, 2, 3, 4, 0x16, 0x03, 0xff);
    expect(decodeRelayFrame(bytes.subarray(1, 8))).toEqual({
      type: RelayFrameType.DATA, connId: 0x0102_0304, payload: Uint8Array.of(0x16, 0x03),
    });
    expect(decodeRelayUint32(bytes.subarray(2, 6))).toBe(0x0102_0304);
  });

  it("accepts a 16 KiB payload and rejects oversized messages on both paths", () => {
    expect(KULO_RELAY_SUBPROTOCOL).toBe("kulo-relay-mux-v1");
    expect(RELAY_MAX_FRAME_PAYLOAD_BYTES).toBe(16 * 1024);
    const frame = { type: RelayFrameType.DATA, connId: 0xffff_ffff, payload: new Uint8Array(16 * 1024) };
    const wire = encodeRelayFrame(frame);
    expect(wire.byteLength).toBe(5 + frame.payload.byteLength);
    expect(decodeRelayFrame(wire)).toEqual(frame);
    expect(() => encodeRelayFrame({ ...frame, payload: new Uint8Array(frame.payload.byteLength + 1) })).toThrow();
    const oversized = new Uint8Array(wire.byteLength + 1);
    oversized.set(wire);
    expect(() => decodeRelayFrame(oversized)).toThrow();
  });

  it("rejects truncated headers and unknown wire types", () => {
    for (let size = 0; size < 5; size++) {
      expect(() => decodeRelayFrame(new Uint8Array(size))).toThrow();
    }
    for (const code of [0, 9, 255]) {
      expect(() => decodeRelayFrame(Uint8Array.of(code, 0, 0, 0, 1))).toThrow();
    }
    for (const code of [0, 1.5, 9, 255, NaN]) {
      expect(() => encodeRelayFrame({ type: code as RelayFrameType, connId: 1, payload: empty })).toThrow();
    }
  });

  it("encodes unsigned arguments big-endian and rejects values that would wrap or truncate", () => {
    expect([...encodeRelayUint32(0x80ab_cdef)]).toEqual([0x80, 0xab, 0xcd, 0xef]);
    for (const value of [0, 0x80ab_cdef, 0xffff_ffff]) {
      expect(decodeRelayUint32(encodeRelayUint32(value))).toBe(value);
    }
    for (const value of [-1, 0x1_0000_0000, 0.5, NaN, Infinity]) {
      expect(() => encodeRelayUint32(value)).toThrow();
      expect(() => encodeRelayFrame({ type: RelayFrameType.FIN, connId: value, payload: empty })).toThrow();
    }
    for (const size of [0, 3, 5]) expect(() => decodeRelayUint32(new Uint8Array(size))).toThrow();
  });
});

describe("cluster connection endpoints", () => {
  it("reads legacy Hubs and validates peer and mobile routes against their pin contracts", () => {
    const hub = { nodeId: "primary", name: "Home", role: "primary", priority: 0, urls: [], online: true };
    const pin = "ab".repeat(32);
    const candidates = [
      { route: "lan", origin: "https://192.168.1.2:7789" },
      { route: "public", origin: "https://1.1.1.1:7790" },
      { route: "relay", origin: "https://8.8.8.8:7790", relayNodeId: "relay-a", relayNodeName: "Office", priority: 10 },
      { route: "tailscale", origin: "https://100.64.0.10:7789" },
    ];
    const endpoints = candidates.map(candidate => ({ ...candidate, tlsPinned: true }));
    expect(isClusterHubEndpoint(hub)).toBe(true);
    expect(isClusterHubEndpoint({ ...hub, spkiSHA256: pin, endpoints, mobile: { spkiSHA256: pin, candidates } })).toBe(true);
    expect(isClusterHubEndpoint({ ...hub, spkiSHA256: "invalid" })).toBe(false);
    expect(isClusterHubEndpoint({ ...hub, mobile: { spkiSHA256: "invalid", candidates } })).toBe(false);
    expect(isClusterHubEndpoint({ ...hub, endpoints: [{ ...endpoints[1], tlsPinned: "yes" }] })).toBe(false);
    for (const candidate of [
      { route: "relay", origin: "https://8.8.8.8:7790" },
      { route: "public", origin: "http://1.1.1.1:7790" },
      { route: "unknown", origin: "https://1.1.1.1:7790" },
    ]) {
      expect(isClusterHubEndpoint({ ...hub, mobile: { spkiSHA256: pin, candidates: [candidate] } })).toBe(false);
    }
  });
});
