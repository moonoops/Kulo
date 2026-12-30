import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DeviceRoleTransitions } from "../packages/env/src/device-role-transitions.js";
import { authenticatedPeerHub, installDevicePeer, readPeerConfig } from "../packages/env/src/peer-config.js";
import { makePeerConfig } from "./helpers/domain-fixtures.js";
import { createMockHttpsServer } from "./helpers/net-ws-harness.js";
import { createSelfSignedTlsMaterial } from "./helpers/push-harness.js";
import { useTempDir } from "./helpers/temp-env.js";

const inviteToken = "synthetic-test-invitation-only", hubId = "test-hub";
const configPath = () => path.join(useTempDir("kulo-join-errors-"), "connection.json");
const tlsCode = "device_tls_error", hostCode = "device_host_unreachable";

async function failedJoin(hubUrl: string, spkiSHA256?: string) {
  const file = configPath(), startPeer = vi.fn();
  const roles = new DeviceRoleTransitions({ configPath: file, startPeer });
  const change = roles.join({ hubUrl, inviteToken, hubId, spkiSHA256 }, async () => {});
  await change.start();
  const receipt = roles.lookup(change.receipt.id);
  expect(receipt?.status).toBe("failed");
  expect(receipt?.error).not.toContain(inviteToken);
  expect(startPeer).not.toHaveBeenCalled();
  expect(readPeerConfig(file)).toBeNull();
  return receipt;
}

afterEach(() => vi.unstubAllGlobals());

describe("desktop pairing failures", () => {
  it("reports self-signed hosts and wrong pins before sending credentials, then checks the authenticated response", async () => {
    const { cert, key, spkiSHA256 } = createSelfSignedTlsMaterial();
    const wrongPin = "0".repeat(64);
    const hub = await createMockHttpsServer({ cert, key }, (req) => {
      if (req.pathname === "/api/devices/pair") return makePeerConfig({ hubUrl: hub.origin, hubId, hubSpkiSHA256: spkiSHA256 });
      return { status: 503, body: { error: inviteToken } };
    });
    expect(await failedJoin(hub.origin)).toMatchObject({ code: tlsCode, error: expect.stringMatching(/自签名.*指纹/) });
    expect(await failedJoin(hub.origin, wrongPin)).toMatchObject({ code: tlsCode, error: expect.stringMatching(/指纹.*不符/) });
    expect(hub.requests).toHaveLength(0);
    expect(await failedJoin(hub.origin, spkiSHA256)).toMatchObject({ code: hostCode, error: expect.stringMatching(/503/) });
    expect(hub.requests.map((r) => r.pathname)).toEqual(["/api/devices/pair", "/api/devices"]);
  });

  it("rejects a different pin in the pairing response before persisting a profile", async () => {
    const { cert, key, spkiSHA256 } = createSelfSignedTlsMaterial();
    const hub = await createMockHttpsServer({ cert, key }, () =>
      makePeerConfig({ hubUrl: hub.origin, hubId, hubSpkiSHA256: "0".repeat(64) }));
    expect(await failedJoin(hub.origin, spkiSHA256)).toMatchObject({ code: tlsCode, error: expect.stringMatching(/指纹.*不符/) });
    expect(hub.requests.map((r) => r.pathname)).toEqual(["/api/devices/pair"]);
  });

  it.each([
    ["CERT_HAS_EXPIRED", tlsCode, /过期/],
    ["ERR_TLS_CERT_ALTNAME_INVALID", tlsCode, /证书/],
    ["ECONNREFUSED", hostCode, /拒绝/],
    ["EHOSTUNREACH", hostCode, /不可达/],
    ["ENOTFOUND", hostCode, /解析/],
    ["UND_ERR_CONNECT_TIMEOUT", hostCode, /超时/],
    ["UNKNOWN", hostCode, /无法连接主机/],
  ] as const)("classifies fetch cause %s without exposing remote text", async (code, expectedCode, message) => {
    const cause = Object.assign(new Error(inviteToken), { code });
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed", { cause })));
    const cfg = makePeerConfig();
    expect(await failedJoin(cfg.hubUrl)).toMatchObject({ code: expectedCode, error: expect.stringMatching(message) });
    await expect(authenticatedPeerHub(cfg, 1000)).rejects.toMatchObject({ code: expectedCode, message: expect.stringMatching(message) });
  });

  it.each([
    [401, "device_invitation_invalid", /失效/],
    [410, "device_invitation_invalid", /失效/],
    [404, hostCode, /404/],
    [429, hostCode, /429/],
    [502, hostCode, /502/],
  ] as const)("reports HTTP %i without echoing the response body", async (status, code, message) => {
    vi.stubGlobal("fetch", async () => Response.json({ error: inviteToken }, { status }));
    expect(await failedJoin(makePeerConfig().hubUrl)).toMatchObject({ code, error: expect.stringMatching(message) });
  });

  it("keeps unsupported remote errors and malformed JSON out of installer diagnostics", async () => {
    const pair = () => installDevicePeer({ hubUrl: makePeerConfig().hubUrl, inviteToken, configPath: configPath() });
    const remoteText = "untrusted-response-detail";
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json({ error: remoteText }, { status: 400 }))
      .mockResolvedValueOnce(new Response(remoteText)));
    await expect(pair()).rejects.toThrow(/400/);
    await expect(pair()).rejects.toThrow(/返回.*无效/);
  });
});
