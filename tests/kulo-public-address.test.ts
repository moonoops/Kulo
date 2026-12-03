import { describe, expect, it } from "vitest";
import {
  classifyIpAddress, CONNECTION_ROUTE_PRIORITY, DEFAULT_PUBLIC_ACCESS_PORT, extractDeviceJoinMatches,
  formatDeviceChatInvitation, formatDeviceInstallerInstructions, isConnectionRoute, isDisallowedPublicPort,
  isPeerConnectionEndpoint, isValidSpkiSha256, mayContainDeviceInvitation,
  normalizeNodePublicAccessConfig, parseDeviceJoinInput, parseStandaloneDeviceInvitation, redactDeviceInvitationText,
  SENSITIVE_TEXT_REDACTION, validateNodePublicAccessConfig, validatePublicHost,
} from "@kulo/protocol";

describe("public addresses and connection routes", () => {
  it("ranks only supported routes", () => {
    expect(CONNECTION_ROUTE_PRIORITY).toEqual({ lan: 0, public: 1, p2p: 2, relay: 3, tailscale: 4 });
    for (const route of Object.keys(CONNECTION_ROUTE_PRIORITY)) expect(isConnectionRoute(route)).toBe(true);
    for (const route of ["vpn", "PUBLIC", "toString", "__proto__", null]) expect(isConnectionRoute(route)).toBe(false);
  });

  it("classifies strict IP literals, including zoned IPv6 and both mapped IPv4 spellings", () => {
    const groups = {
      "non-shareable": ["", "host.example", "1.2.3", "10.0.0.256", "001.2.3.4", "[8.8.8.8]", "0127.0.0.1",
        "0.42.0.1", "127.255.0.1", "169.254.0.1", "198.18.0.0", "198.19.255.255", "224.0.0.0", "239.255.255.255",
        "240.0.0.0", "255.255.255.255", "::", "::1", "fe80::1%eth0", "febf::1", "ff02::1", "64:ff9b::808:808",
        "2001:0DB8:ffff::1", "::ffff:127.0.0.1", "::ffff:a9fe:0001", "::ffff:010.0.0.1", "1::2::3", "2001:db9::1%"],
      lan: ["10.0.0.0", "10.255.255.255", "172.16.0.0", "172.31.255.255", "192.168.1.2", "fc00::1", "FDFF::1%en0",
        "fd7a:115c:a1e1::1", "[::FFFF:192.168.1.2]", "0:0:0:0:0:ffff:ac1f:ffff"],
      tailscale: ["fd7a:115c:a1e0::1", "[FD7A:115C:A1E0:1234::1]"],
      public: ["8.8.8.8", "192.0.2.1", "198.51.100.8", "203.0.113.9", "100.63.255.255", "100.128.0.0", "172.32.0.0",
        "198.17.255.255", "198.20.0.0", "2001:db9::1", "2606:4700::1111%en0", "::ffff:203.0.113.9", "::ffff:cb00:7109"],
    };
    for (const [route, addresses] of Object.entries(groups)) {
      for (const address of addresses) expect(classifyIpAddress(address), address).toBe(route);
    }
  });

  it("requires evidence for each CGNAT address even when IPv4-mapped", () => {
    const confirmed = new Set(["100.64.0.0", "100.127.255.255", "10.0.0.1"]);
    expect(classifyIpAddress("100.64.0.0")).toBe("non-shareable");
    expect(classifyIpAddress("100.64.0.1", confirmed)).toBe("non-shareable");
    expect(classifyIpAddress("::ffff:6440:0000", confirmed)).toBe("tailscale");
    expect(classifyIpAddress("100.127.255.255", [...confirmed])).toBe("tailscale");
    expect(classifyIpAddress("10.0.0.1", confirmed)).toBe("lan");
  });

  it("validates IPs and IDNA domains before using them as public hosts", () => {
    for (const [value, host, kind] of [
      ["203.0.113.7", "203.0.113.7", "ipv4"], ["[2606:4700:0:0::1111]", "2606:4700::1111", "ipv6"],
      ["::ffff:cb00:7107", "203.0.113.7", "ipv4"], ["EXAMPLE.COM.", "example.com", "domain"],
      ["BÜCHER.example", "xn--bcher-kva.example", "domain"],
    ]) expect(validatePublicHost(value)).toEqual({ ok: true, host, kind });
    for (const host of ["localhost", "printer", "printer.lan", "node.local", "box.internal", "home.arpa", "box.home.arpa.",
      "api.localhost", "192.168.0.1", "100.64.0.1", "fd7a:115c:a1e0::1", "[::ffff:127.0.0.1]", "x..example",
      "-x.example", "bad_.example", "x.example..", "a".repeat(64) + ".example", Array(5).fill("a".repeat(51)).join("."),
      "127.1", "0x7f.0.0.1", "0xcb007107", "203.0.113.007", "3405803783", "203.0.113.7.", "x.example:443",
      "https://x.example", "[2606:4700::1111]:443", "x.example/a", "x.example\\a", "x.example#x", "x.example?x",
      "u@x.example", "x%2eexample", " x.example", "x.example\n", "x.\u0000example", 443, null]) {
      expect(validatePublicHost(host), String(host)).toMatchObject({ ok: false, error: expect.any(String) });
    }
  });

  it("applies the public port range and the Fetch bad-port table", () => {
    for (let port = 0; port < 1024; port++) expect(isDisallowedPublicPort(port), String(port)).toBe(port !== 443);
    for (const port of [1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668,
      6669, 6679, 6697, 10080, -1, 65536, 7790.1, NaN, Infinity, "7790"]) expect(isDisallowedPublicPort(port), String(port)).toBe(true);
    for (const port of [1024, 1721, 6664, 6670, 7790, 10081, 65535]) expect(isDisallowedPublicPort(port), String(port)).toBe(false);
  });

  it("normalizes optional configuration and rejects invalid values including external ports", () => {
    expect(DEFAULT_PUBLIC_ACCESS_PORT).toBe(7790);
    expect(normalizeNodePublicAccessConfig()).toEqual({ enabled: false, port: 7790 });
    const input = { enabled: true, port: 7790, externalPort: 443, customHost: "REMOTE.EXAMPLE.", allowRelay: false };
    const config = { ...input, customHost: "remote.example" };
    expect(validateNodePublicAccessConfig(input)).toEqual({ ok: true, config });
    expect(normalizeNodePublicAccessConfig(input)).toEqual(config);
    for (const invalid of [null, [], { enabled: 1 }, { port: "7790" }, { port: 6000 }, { externalPort: 10080 },
      { customHost: "localhost" }, { allowRelay: "yes" }]) {
      expect(validateNodePublicAccessConfig(invalid)).toMatchObject({ ok: false });
      expect(() => normalizeNodePublicAccessConfig(invalid)).toThrow();
    }
  });

  it("validates complete peer endpoints for all five routes", () => {
    const origin = "https://hub.example:7790";
    for (const endpoint of [{ route: "public", origin }, { route: "public", origin, tlsPinned: true },
      { route: "p2p", origin: "https://p2p.kulo.internal", tlsPinned: true },
      { route: "relay", origin, relayNodeId: "relay-1", relayNodeName: "中继", priority: 0 },
      { route: "lan", origin: "http://192.168.1.2:7788" }, { route: "tailscale", origin: "https://[fd7a:115c:a1e0::1]" }]) {
      expect(isPeerConnectionEndpoint(endpoint)).toBe(true);
    }
    for (const endpoint of [{ route: "relay", origin }, { route: "relay", origin, relayNodeId: "bad id" },
      { route: "public", origin: "http://hub.example" }, { route: "p2p", origin: "http://p2p.kulo.internal" },
      { route: "relay", origin: "http://hub.example", relayNodeId: "relay-1" },
      { route: "public", origin: "https://127.0.0.1" }, { route: "public", origin: "https://hub.example:6000" },
      { route: "lan", origin: origin + "/path" }, { route: "lan", origin: "https://u@hub.example" },
      { route: "public", origin, tlsPinned: 1 }, { route: "public", origin, priority: -1 }, { route: "unknown", origin }]) {
      expect(isPeerConnectionEndpoint(endpoint)).toBe(false);
    }
  });
});

describe("pinned device invitations", () => {
  const spkiSHA256 = "0123456789abcdef".repeat(4);
  const v1 = { hubUrl: "https://hub.example:7790", hubId: "hub-1", hubName: '工作室 "一号"', inviteToken: "synthetic-public-join-example" };
  const v2 = { ...v1, spkiSHA256 };
  const wire = `KULO-JOIN/2 ${v1.hubUrl} ${v1.inviteToken} ${v1.hubId} ${spkiSHA256} ${JSON.stringify(v1.hubName)}`;

  it("round-trips the SPKI pin and keeps the original wire version for unpinned invitations", () => {
    expect(isValidSpkiSha256(spkiSHA256)).toBe(true);
    expect(formatDeviceChatInvitation(v2)).toBe(wire);
    expect(parseStandaloneDeviceInvitation(wire)).toEqual(v2);
    expect(parseDeviceJoinInput(wire)).toEqual(v2);
    const unpinned = formatDeviceChatInvitation(v1);
    expect(unpinned.startsWith("KULO-JOIN/1 ")).toBe(true);
    expect(parseStandaloneDeviceInvitation(unpinned)).toEqual(v1);
  });

  it("preserves the pin and redacts the token in both installer commands and settings inputs", () => {
    const credentials = { hubUrl: v1.hubUrl, inviteToken: v1.inviteToken, spkiSHA256 };
    for (const text of Object.values(formatDeviceInstallerInstructions(credentials))) {
      expect(parseStandaloneDeviceInvitation(text)).toEqual(credentials);
      expect(parseDeviceJoinInput(text)).toEqual(credentials);
      expect(mayContainDeviceInvitation(JSON.stringify({ text }))).toBe(true);
      expect(redactDeviceInvitationText(text)).toBe(text.replaceAll(v1.inviteToken, SENSITIVE_TEXT_REDACTION));
    }
    const bare = `${v1.hubUrl} ${v1.inviteToken} ${spkiSHA256}`;
    const cli = `peer.mjs install --hub '${v1.hubUrl}' --invite '${v1.inviteToken}' --spki '${spkiSHA256}'`;
    for (const text of [bare, cli]) {
      expect(parseDeviceJoinInput(text)).toEqual(credentials);
      expect(redactDeviceInvitationText(text)).toBe(text.replace(v1.inviteToken, SENSITIVE_TEXT_REDACTION));
    }
  });

  it("redacts quoted and echoed invitation tokens, including malformed pinned invitations", () => {
    const text = `> ${wire}\n${v1.inviteToken}`;
    const [match] = extractDeviceJoinMatches(text);
    expect(match && text.slice(match.tokenStart, match.tokenEnd)).toBe(v1.inviteToken);
    expect(redactDeviceInvitationText(text)).toBe(text.replaceAll(v1.inviteToken, SENSITIVE_TEXT_REDACTION));
    for (const pin of [spkiSHA256.toUpperCase(), spkiSHA256.slice(1), spkiSHA256 + "0", "z".repeat(64)]) {
      const malformed = wire.replace(spkiSHA256, pin);
      expect(isValidSpkiSha256(pin)).toBe(false);
      expect(() => formatDeviceChatInvitation({ ...v1, spkiSHA256: pin })).toThrow();
      expect(parseStandaloneDeviceInvitation(malformed)).toBeUndefined();
      expect(redactDeviceInvitationText(malformed)).toBe(malformed.replace(v1.inviteToken, SENSITIVE_TEXT_REDACTION));
    }
  });
});
