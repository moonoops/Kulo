import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CLUSTER_AUTH_HEADER, ClusterNonceGuard, DeviceRoleTransitions, generateClusterNodeKeyMaterial,
  pinnedFetch, readPeerConfig, saveClusterMembership } from "@kulo/env";
import { parseDeviceJoinInput, type DevicePeerConfig } from "@kulo/protocol";
import { cliJoinInput, joinRunningHub, resolveChatConnection } from "../packages/cli/src/device-launch.js";
import { ClusterFenceMonitor, getClusterProtectedPaths, probeRemoteClusterNode, resolveClusterPaths, runPreStartFence } from "../packages/hub/src/cluster-lifecycle.js";
import { buildDemotedPeerConfig, ensureStandbyTlsIdentity, readTlsIdentitySpki, resolveClusterTlsIdentityFile,
  resolveClusterTlsIdentityParentDir, storedNodeTransport, syncTlsIdentityFromVaultToHub, syncTlsIdentityToVault } from "../packages/hub/src/cluster-tls-identity.js";
import { fetchAndDecryptEnvelope } from "../packages/hub/src/cluster-sync-transport.js";

vi.mock("@kulo/env", async (original) => ({
  ...await original<typeof import("@kulo/env")>(),
  pinnedFetch: vi.fn(),
}));

const pin = "a".repeat(64);
const otherPin = "b".repeat(64);
const origin = "https://primary.example";
const node = { nodeId: "primary", spkiSHA256: pin };
const keys = generateClusterNodeKeyMaterial();
const plain = vi.fn<typeof fetch>();
const pinned = vi.mocked(pinnedFetch);
const profile: DevicePeerConfig = {
  version: 1, name: "Test peer", deviceId: "standby", hubUrl: origin, hubSpkiSHA256: pin,
  rootDir: "/tmp", clientToken: "test-client", envToken: "test-env",
};

beforeEach(() => { vi.stubGlobal("fetch", plain); });
afterEach(() => { vi.unstubAllGlobals(); vi.resetAllMocks(); });

it.each([
  [origin, pin, true],
  [origin, undefined, false],
  ["http://primary.example", pin, false],
] as const)("chooses the sync transport for %s with pin %s", async (url, fingerprint, usePin) => {
  const response = Response.json({ code: "standby_revoked" }, { status: 403 });
  plain.mockResolvedValue(response);
  pinned.mockResolvedValue(response);
  const path = "/api/cluster/sync/manifest";
  await expect(fetchAndDecryptEnvelope({
    config: { hubId: "group", nodeId: "standby", syncToken: "test-sync", getClusterEpoch: () => 1,
      getPrimaryUrl: () => url, ...(fingerprint && { getPrimaryNodeId: () => node.nodeId, getPrimarySpkiSHA256: () => fingerprint }) },
    keys, stopSignal: new AbortController().signal, senderIdentityPub: keys.ed25519PublicKey,
  }, "GET", path, undefined, "manifest")).rejects.toMatchObject({ status: 403, code: "standby_revoked" });
  const headers = expect.objectContaining({ [CLUSTER_AUTH_HEADER]: expect.any(String) });
  if (usePin) {
    expect(pinned).toHaveBeenCalledWith(url + path, expect.objectContaining({ headers, redirect: "error" }), { expectedSpkiSHA256: pin, nodeId: node.nodeId });
    expect(plain).not.toHaveBeenCalled();
  } else {
    expect(plain).toHaveBeenCalledWith(url + path, expect.objectContaining({ headers }));
    expect(plain.mock.calls[0]?.[1]?.redirect).toBeUndefined();
    expect(pinned).not.toHaveBeenCalled();
  }
});

it("re-signs the legacy status path after 404 with the same node pin", async () => {
  const guard = new ClusterNonceGuard();
  const paths: string[] = [];
  const status = { hubId: "group", nodeId: "primary", role: "primary", epoch: 2 };
  pinned.mockImplementation(async (url, init, options) => {
    const pathWithQuery = new URL(url).pathname;
    paths.push(pathWithQuery);
    expect(options).toMatchObject({ expectedSpkiSHA256: pin, nodeId: node.nodeId });
    const headers = new Headers(init?.headers);
    expect(headers.has("authorization")).toBe(false);
    expect(guard.verifyAndConsume({ method: "GET", pathWithQuery,
      headerValue: headers.get(CLUSTER_AUTH_HEADER) ?? undefined, resolveSecret: () => "test-client",
    })).toMatchObject({ ok: true, nodeId: "standby" });
    return paths.length === 1 ? new Response(null, { status: 404 }) : Response.json(status);
  });
  await expect(probeRemoteClusterNode(origin, "standby", "test-client", new AbortController().signal, node)).resolves.toEqual(status);
  expect(paths).toEqual(["/api/cluster/node/status", "/_kulo/cluster/status"]);
  expect(plain).not.toHaveBeenCalled();
});

it.each([401, 403, 405, 500])("keeps HTTP %d on the new status path", async (status) => {
  pinned.mockResolvedValue(new Response(null, { status }));
  await expect(probeRemoteClusterNode(origin, "standby", "test-client", new AbortController().signal, node)).resolves.toBeNull();
  expect(pinned).toHaveBeenCalledOnce();
  expect(plain).not.toHaveBeenCalled();
});

it("recovers a per-device pin before probing and demoting on a shared origin", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "kulo-pinned-fence-"));
  try {
    const paths = resolveClusterPaths(directory);
    fs.mkdirSync(paths.hubStateDir, { recursive: true });
    const device = { id: node.nodeId, name: "New primary", rootDir: directory, pairedAt: 1, standby: true,
      envToken: "test-env-remote", clientToken: "test-client-remote", mobileSpkiSHA256: pin };
    fs.writeFileSync(path.join(paths.hubStateDir, "devices.json"), JSON.stringify({
      version: 1, hubId: "group", enabled: true, localNodeId: "old", mobileSpkiSHA256: otherPin, devices: [device],
    }));
    const endpoints = [{ route: "public" as const, origin, tlsPinned: true }];
    const standby = { nodeId: node.nodeId, name: device.name, role: "standby" as const, priority: 1, online: true, urls: [origin] };
    saveClusterMembership(paths.clusterMembershipPath, {
      version: 1, hubId: "group", nodeId: "old", epoch: 1, myRole: "primary", primaryNodeId: "old", preferredPrimaryNodeId: "old",
      selfTokens: { envToken: "test-env", clientToken: "test-client", syncToken: "test-sync" }, updatedAt: 1,
      hubs: [{ ...standby, nodeId: "sibling" }, { ...standby, endpoints }],
    });
    pinned.mockResolvedValue(Response.json({ hubId: "group", nodeId: node.nodeId, role: "primary", active: true, epoch: 2 }));
    const result = await runPreStartFence(paths, { defaultRootDir: directory });
    expect(result).toMatchObject({ action: "start_peer", peerConfig: { hubUrl: origin, hubSpkiSHA256: pin, hubEndpoints: endpoints } });
    expect(pinned).toHaveBeenCalledOnce();
    expect(pinned.mock.calls[0]?.[2]).toMatchObject({ nodeId: node.nodeId, expectedSpkiSHA256: pin });
    expect(plain).not.toHaveBeenCalled();
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

it("scopes the saved CLI credentials and pin to the paired hub", () => {
  const readConfig = vi.fn(() => profile);
  expect(resolveChatConnection([], {}, readConfig)).toEqual({
    wsUrl: "wss://primary.example/ws/client", authToken: profile.clientToken, spkiSHA256: pin,
  });
  const other = "wss://other.example/ws/client";
  expect(resolveChatConnection(["--url", other], {}, readConfig)).toEqual({ wsUrl: other, authToken: undefined });
  expect(resolveChatConnection(["--url", other, "--spki", otherPin, "--token", "test-explicit"], {}, readConfig)).toEqual({
    wsUrl: other, authToken: "test-explicit", spkiSHA256: otherPin,
  });
  expect(readConfig).toHaveBeenCalledOnce();
  expect(() => resolveChatConnection(["--spki", otherPin], {}, readConfig)).toThrow("指纹不一致");
});

it("passes a complete pinned invitation through the local role switch", async () => {
  const invite = "test-invitation-credential-for-joining";
  const args = ["--hub", origin, "--invite", invite];
  const input = cliJoinInput(args, profile);
  expect(input.spkiSHA256).toBe(pin);
  expect(cliJoinInput(["--hub", "https://other.example", "--invite", invite], profile).spkiSHA256).toBeUndefined();
  expect(cliJoinInput([...args, "--spki=" + otherPin], null).spkiSHA256).toBe(otherPin);
  const local = new URL("http://127.0.0.1:7788");
  let id: string | null = null;
  plain.mockImplementation(async (url, init) => {
    const target = new URL(String(url));
    expect(target.origin).toBe(local.origin);
    if (target.pathname === "/api/devices/join") {
      const body = JSON.parse(String(init?.body));
      expect(parseDeviceJoinInput(body.input, body.token)).toEqual(input);
      id = new Headers(init?.headers).get("x-kulo-transition-id");
      return new Response(null, { status: 202 });
    }
    expect(target.searchParams.get("id")).toBe(id);
    return Response.json({ id, status: "ready", targetRole: "joined" });
  });
  await expect(joinRunningHub(async () => local, input, async () => false)).resolves.toBe(local);
  expect(pinned).not.toHaveBeenCalled();
});

function writeConnectorIdentity(directory: string, scratch: string): string {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const key = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const keyFile = path.join(scratch, "fixture.pem");
  fs.writeFileSync(keyFile, key, { mode: 0o600 });
  const certificate = execFileSync("openssl", ["req", "-new", "-x509", "-key", keyFile, "-days", "2", "-subj", "/CN=kulo.test"], { encoding: "utf8" });
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, "fixture-identity.json"), JSON.stringify({ certificate, privateKey: key }), { mode: 0o600 });
  return createHash("sha256").update(publicKey.export({ type: "spki", format: "der" })).digest("hex");
}

it("archives the active PEM identity, replaces a stale key, and restores only that cluster's identity", async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "kulo-cluster-identity-"));
  try {
    const hub = path.join(data, "custom-hub");
    const mobile = path.join(hub, "mobile-connect");
    const first = writeConnectorIdentity(mobile, data);
    fs.writeFileSync(path.join(mobile, "listener.json"), '{"port":7777}');
    fs.mkdirSync(path.join(mobile, "tsnet"));
    expect(syncTlsIdentityToVault(hub, data, "group")).toBe(first);
    const vault = resolveClusterTlsIdentityFile(data, "group");
    expect(vault).toBe(path.join(data, "tls-identities", "group", "mobile-connect", "fixture-identity.json"));
    expect(fs.readdirSync(path.dirname(vault))).toEqual(["fixture-identity.json"]);
    expect(getClusterProtectedPaths(resolveClusterPaths(data))).toContain(path.join(data, "tls-identities"));
    if (process.platform !== "win32") {
      for (const dir of [path.dirname(vault), resolveClusterTlsIdentityParentDir(data, "group"), path.join(data, "tls-identities")]) {
        expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
      }
      expect(fs.statSync(vault).mode & 0o777).toBe(0o600);
    }
    const second = writeConnectorIdentity(mobile, data);
    expect(() => syncTlsIdentityFromVaultToHub(data, "group", hub, second)).toThrow("已公布的指纹");
    expect(readTlsIdentitySpki(path.join(mobile, "fixture-identity.json"))).toBe(second);
    expect(syncTlsIdentityToVault(hub, data, "group")).toBe(second);
    expect(readTlsIdentitySpki(vault)).toBe(second);
    const restored = path.join(data, "restored-hub");
    expect(syncTlsIdentityFromVaultToHub(data, "group", restored)).toBe(second);
    expect(fs.readdirSync(path.join(restored, "mobile-connect"))).toEqual(["fixture-identity.json"]);
    expect(readTlsIdentitySpki(path.join(restored, "mobile-connect", "fixture-identity.json"))).toBe(second);

    const options = { hubStateDir: hub, connectorOptions: { binaryPath: path.join(data, "absent-connector") } };
    fs.writeFileSync(path.join(hub, "devices.json"), JSON.stringify({ hubId: "local-group" }));
    await expect(ensureStandbyTlsIdentity(data, "group", options)).resolves.toBe(second);
    if (fs.existsSync(path.join(data, "tls-identities", "GROUP"))) {
      await expect(ensureStandbyTlsIdentity(data, "GROUP", options)).rejects.toThrow("大小写");
    }
    await expect(ensureStandbyTlsIdentity(data, "local-group", options)).resolves.toBe(second);
    await expect(ensureStandbyTlsIdentity(data, "foreign-group", options)).rejects.toMatchObject({ code: "connector_not_built" });
    expect(fs.existsSync(resolveClusterTlsIdentityFile(data, "foreign-group"))).toBe(false);
    expect(() => resolveClusterTlsIdentityFile(data, "../outside")).toThrow();
    if (process.platform !== "win32") {
      const foreign = path.join(data, "foreign");
      fs.mkdirSync(foreign);
      fs.symlinkSync(foreign, resolveClusterTlsIdentityParentDir(data, "linked"));
      expect(() => syncTlsIdentityToVault(hub, data, "linked")).toThrow();
      expect(fs.readdirSync(foreign)).toEqual([]);
    }
  } finally { fs.rmSync(data, { recursive: true, force: true }); }
});

it("reconstructs the standby's recorded TLS port and retires a replaced public mapping", () => {
  const previousPublic = "https://former.example:7790", relay = "https://relay.example:7790";
  const direct = { route: "lan" as const, origin: "https://192.168.1.2:49381" };
  const transport = storedNodeTransport({
    id: "standby", name: "Standby", rootDir: "/tmp", envToken: "test-env", clientToken: "test-client",
    listenPort: 7788, info: { ips: ["192.168.1.2"] }, mobileSpkiSHA256: pin, mobileDirectEndpoints: [direct],
    publicAccess: { enabled: true, port: 7791, customHost: "new.example" },
  }, { nodeId: "standby", name: "Standby", role: "standby", priority: 1, online: true, urls: [previousPublic, relay],
    endpoints: [{ route: "public", origin: previousPublic }, { route: "relay", origin: relay, relayNodeId: "bridge" }] });
  expect(transport.urls).not.toContain(previousPublic);
  expect(transport.endpoints?.map(({ route, origin }) => [route, origin])).toEqual([
    ["lan", direct.origin], ["public", "https://new.example:7791"], ["relay", relay],
  ]);
});

it("persists a confirmed demotion before returning and keeps the old Hub fenced when registration fails", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "kulo-confirmed-demotion-"));
  try {
    const configPath = path.join(directory, "peer.json");
    const startHub = vi.fn();
    const startPeer = vi.fn(async () => ({ ready: Promise.reject(new Error("temporary disconnect")) }));
    const roles = new DeviceRoleTransitions({ startHub, startPeer, configPath });
    const endpoints = [{ route: "public" as const, origin, tlsPinned: true }];
    const config = buildDemotedPeerConfig({
      name: "Old primary", deviceId: "old", rootDir: directory, hubUrl: origin,
      cluster: { version: 1, hubId: "group", epoch: 2, primaryNodeId: "primary", preferredPrimaryNodeId: "old", updatedAt: 1,
        hubs: [{ ...node, name: "New primary", priority: 0, role: "primary", online: true, urls: [origin], endpoints }] },
      selfTokens: { envToken: "test-env", clientToken: "test-client", syncToken: "test-standby-sync-token" },
      standbyPublicKey: keys.x25519PublicKey, publicAccess: { enabled: true, port: 7790 },
    });
    const change = roles.demoteToPeer(config);
    expect(readPeerConfig(configPath)).toMatchObject({ hubId: "group", hubSpkiSHA256: pin, hubEndpoints: endpoints,
      standby: { enabled: true }, publicAccess: { enabled: true, allowRelay: false } });
    expect(startPeer).not.toHaveBeenCalled();
    await change.start();
    expect(change.receipt.status).toBe("failed");
    expect(startPeer).toHaveBeenCalledOnce();
    expect(startHub).not.toHaveBeenCalled();
    expect(readPeerConfig(configPath)).toMatchObject({ deviceId: "old", hubId: "group" });
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

it("discards a fence probe spanning a handover pause and retries a failed local demotion", async () => {
  let finish!: (response: Response) => void;
  pinned.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const onHigherAuthorityDetected = vi.fn().mockRejectedValueOnce(new Error("temporary storage failure"));
  const monitor = new ClusterFenceMonitor({
    getHubId: () => "group", getLocalNodeId: () => "old", getLocalEpoch: () => 1, getLocalPrimaryNodeId: () => "old",
    getPreferredPrimaryNodeId: () => "old", getSelfClientToken: () => "test-client", onHigherAuthorityDetected,
    getRemoteClusterHubs: () => [{ ...node, name: "New primary", role: "standby", priority: 1, online: true, urls: [origin] }],
  });
  try {
    const status = { hubId: "group", nodeId: "primary", role: "primary", active: true, epoch: 2 };
    const inFlight = monitor.checkNow();
    expect(pinned).toHaveBeenCalledOnce();
    monitor.pause();
    monitor.start();
    finish(Response.json(status));
    await inFlight;
    expect(onHigherAuthorityDetected).not.toHaveBeenCalled();
    pinned.mockResolvedValueOnce(Response.json(status));
    await monitor.checkNow();
    expect(onHigherAuthorityDetected).toHaveBeenCalledOnce();
    pinned.mockResolvedValueOnce(Response.json(status));
    await monitor.checkNow();
    expect(onHigherAuthorityDetected).toHaveBeenCalledTimes(2);
  } finally { monitor.stop(); }
});
