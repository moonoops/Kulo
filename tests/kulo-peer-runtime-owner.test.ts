import { createHash, createHmac } from "node:crypto";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DevicePeerConfig } from "@kulo/protocol";
import { discoverLocalInstance, LocalInstanceOwner } from "../packages/env/src/local-instance.js";
import { activateStagedPeer, localPeerProof, localPeerProxyToken, pairingFingerprint, readPeerConfig, savePeerConfig, stageDevicePeer,
  stagedPeerForAction, updatePeerConfig } from "../packages/env/src/peer-config.js";
import { claimDevicePeer, DevicePeerInUseError, discoverDevicePeer } from "../packages/env/src/peer-runtime-owner.js";

const address = { address: "127.0.0.1", port: 17788, family: "IPv4" };
const releases: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const release of releases.splice(0).reverse()) release();
});

describe("staged registration persistence", () => {
  it("lets a separate installer activate the learned route and standby after retrying the original invitation", async () => {
    const { config, file, clustered } = fixture();
    const publicAccess = { enabled: false, port: 9443, allowRelay: false };
    const pairing = { ...config, publicAccess };
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json(pairing));
    const invitation = { hubUrl: pairing.hubUrl, inviteToken: "fixture-invite", configPath: file };
    const original = await stageDevicePeer(invitation, "joining");
    const pending = path.join(file + ".pending", pairingFingerprint(invitation));
    const route = { hubUrl: "https://lan.example.test", hubId: "paired-hub", hubSpkiSHA256: "a".repeat(64),
      hubEndpoints: [{ origin: "https://lan.example.test", route: "lan" as const }], cluster: clustered.cluster };
    const standby = { enabled: true, syncToken: "fixture-sync-token", publicKey: "b".repeat(32) };
    expect(updatePeerConfig((saved) => ({ ...saved, ...route, clientToken: "wrong-token", publicAccess: undefined }), file, original))
      .toMatchObject({ ...route, publicAccess, clientToken: pairing.clientToken });
    expect(readPeerConfig(file)).toBeNull();
    const resumed = await stageDevicePeer(invitation, "joining");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(stagedPeerForAction(file, "joining", original.hubUrl)).toEqual(resumed);
    expect(resumed).toEqual(readPeerConfig(pending));
    expect(resumed.hubUrl).toBe(route.hubUrl);
    updatePeerConfig((saved) => ({ ...saved, standby }), file, resumed);
    updatePeerConfig((saved) => ({ ...saved, hubEndpoints: [] }), file, original);
    const beforeActivation = fs.readFileSync(pending);

    const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", [
      'import fs from "node:fs";',
      'import { activateStagedPeer } from "./packages/env/src/peer-config.ts";',
      'const { original, file } = JSON.parse(fs.readFileSync(0, "utf8"));',
      'activateStagedPeer(original, file);',
    ].join("\n")], { input: JSON.stringify({ original, file }), encoding: "utf8", cwd: new URL("../", import.meta.url) });
    expect(child.status, child.stderr).toBe(0);
    expect(fs.existsSync(pending)).toBe(false);
    expect(readPeerConfig(file)).toEqual({ ...original, ...route, hubEndpoints: [], standby });
    activateStagedPeer(original, file);

    // The final write has completed, but a process exit left the pending file behind.
    fs.writeFileSync(pending, beforeActivation, { mode: 0o600 });
    activateStagedPeer(resumed, file);
    expect(fs.existsSync(pending)).toBe(false);
    expect(readPeerConfig(file)?.standby).toEqual(standby);
  });

  it("preserves another active profile and a competing pending invitation when the original CAS loses", async () => {
    const { config, file, scoped } = fixture();
    const old = { ...config, clientToken: "older-client", envToken: "older-env" };
    const other = { ...config, hubUrl: "https://other.example.test", envToken: "other-env" };
    savePeerConfig(old, file);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) =>
      Response.json(new URL(String(url)).origin === other.hubUrl ? other : config));
    const original = await stageDevicePeer({ hubUrl: config.hubUrl, configPath: file, inviteToken: "first" });
    const second = { hubUrl: other.hubUrl, configPath: file, inviteToken: "other" };
    await stageDevicePeer(second);
    const competitor = path.join(file + ".pending", pairingFingerprint(second));
    const existing = fs.readFileSync(competitor);
    updatePeerConfig((saved) => ({ ...saved, hubId: scoped.hubId }), file, original);
    expect(fs.readFileSync(competitor)).toEqual(existing);
    expect(readPeerConfig(file)).toEqual(old);
    const edited = updatePeerConfig((saved) => ({ ...saved, publicAccess: { enabled: false, port: 9449 } }), file);
    expect(() => activateStagedPeer(original, file)).toThrow("已被更新");
    expect(readPeerConfig(file)).toEqual(edited);
    expect(fs.readFileSync(competitor)).toEqual(existing);
  });

  it("leaves a standalone config path unpaired until an invitation or an explicit save creates a profile", () => {
    const { config, file } = fixture();
    const update = vi.fn((saved: DevicePeerConfig) => ({ ...saved, hubId: "learned" }));
    expect(updatePeerConfig(update, file, config)).toBeNull();
    expect(update).not.toHaveBeenCalled();
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.existsSync(file + ".pending")).toBe(false);
  });
});

function keep<T extends { close(): void }>(owner: T): T {
  releases.push(() => owner.close());
  return owner;
}

function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "kulo-peer-owner-"));
  releases.push(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, "connection.json");
  const config: DevicePeerConfig = {
    version: 1, deviceId: "peer", name: "Peer", hubUrl: "https://initial.example.test",
    rootDir: directory, clientToken: "fixture-client", envToken: "fixture-env",
  };
  const clustered: DevicePeerConfig = { ...config, cluster: {
    version: 1, hubId: "paired-hub", epoch: 1, primaryNodeId: "primary", preferredPrimaryNodeId: "primary",
    updatedAt: 1, hubs: [{ nodeId: "primary", name: "Primary", role: "primary", priority: 1, urls: [config.hubUrl], online: true }],
  } };
  return { file, config, clustered, scoped: { ...config, hubId: "paired-hub" } };
}

// Reproduce each released client's on-disk filename, challenge scope and proxy token independently.
function oldInstance(config: DevicePeerConfig, file: string, version: 1 | 2) {
  const scope = version === 1 ? [config.deviceId, config.hubUrl] :
    [config.cluster!.hubId, config.deviceId, path.resolve(config.rootDir)];
  const id = createHash("sha256").update(JSON.stringify([path.basename(file), ...scope])).digest("hex").slice(0, 32);
  const proof = (challenge: string) => createHmac("sha256", config.clientToken)
    .update(JSON.stringify([`kulo-local-peer-v${version}`, ...scope, challenge])).digest("hex");
  return { files: { directory: path.dirname(file), name: "peer-" + id, identity: proof("instance-owner") }, token: proof("local-proxy-auth"), proof };
}

// Exercise the real SQLite leases, marker reads and signed challenge exchange without binding a port.
function serveLocally(prove: (request: http.IncomingMessage, response: http.ServerResponse) => boolean): void {
  function get(url: URL, options: http.RequestOptions, receive: (response: http.IncomingMessage) => void) {
    const request = {
      url: url.pathname + url.search, headers: options.headers,
      socket: { localAddress: address.address, remoteAddress: address.address, localPort: address.port },
    };
    const headers: Record<string, string> = {};
    const response = { setHeader(name: string, value: string) { headers[name] = value; } };
    if (!prove(request as http.IncomingMessage, response as http.ServerResponse)) throw new Error("Instance rejected test discovery challenge");
    const reply = { statusCode: 200, headers, destroy() {} };
    queueMicrotask(() => receive(reply as http.IncomingMessage));
    return new EventEmitter();
  }
  vi.spyOn(http, "get").mockImplementation(get as typeof http.get);
}

const route = "/_kulo/instance";
const status = { role: "joined" as const, ready: true };

describe("local peer ownership and proxy token migration", () => {
  it("uses the released cluster scope for top-level hubId, including after an address change", () => {
    const { file, config, clustered, scoped } = fixture();
    const legacy = oldInstance(config, file, 1);
    const stable = oldInstance(clustered, file, 2);
    expect(localPeerProxyToken(config)).toBe(legacy.token);
    expect(localPeerProof(config, "instance-owner")).toBe(legacy.files.identity);
    for (const profile of [clustered, scoped, { ...scoped, hubUrl: "https://switched.example.test" }]) {
      expect(localPeerProxyToken(profile)).toBe(stable.token);
      expect(localPeerProof(profile, "instance-owner")).toBe(stable.files.identity);
    }
    expect(localPeerProxyToken({ ...scoped, hubId: "other-hub" })).not.toBe(stable.token);
  });

  it.each([1, 2] as const)("discovers a released v%i owner and preserves its lease when an upgraded launch loses", async (version) => {
    const { config, file, clustered, scoped } = fixture();
    const released = oldInstance(clustered, file, version);
    const old = keep(LocalInstanceOwner.acquire(released.files, "busy"));
    old.publish(address);
    serveLocally((req, res) => old.proveLocalIdentity(req, res, released.token, status));
    for (const profile of [scoped, clustered]) {
      expect(() => claimDevicePeer(profile, file)).toThrow(DevicePeerInUseError);
      expect((await discoverDevicePeer(profile, undefined, file))?.url.searchParams.get("token")).toBe(released.token);
    }
    const other = oldInstance(version === 1 ? clustered : config, file, version === 1 ? 2 : 1);
    keep(LocalInstanceOwner.acquire(other.files, "leaked partial claim"));
  });

  it("adds and publishes the stable lease on first identity, retaining earlier legacy sessions through failover", async () => {
    const { config, file, clustered, scoped } = fixture();
    const old = oldInstance(config, file, 1);
    const stable = oldInstance(clustered, file, 2);
    const owner = keep(claimDevicePeer(config, file));
    const unpublish = owner.publish(address);
    serveLocally((req, res) => owner.proveLocalIdentity(req, res, status));
    expect(owner.authToken).toBe(old.token);
    owner.updateConfig(scoped);
    const switched = { ...scoped, hubUrl: "https://switched.example.test" };
    owner.updateConfig(switched);
    const currentLegacy = oldInstance(switched, file, 1);
    expect(owner.authToken).toBe(stable.token);
    for (const expected of [old, stable, currentLegacy]) {
      expect(owner.acceptsToken(expected.token)).toBe(true);
      expect((await discoverLocalInstance(expected.files, route, expected.token, 0))?.url.searchParams.get("token")).toBe(expected.token);
    }
    expect(owner.acceptsToken(config.clientToken)).toBe(false);
    expect((await discoverDevicePeer(scoped, old.token, file))?.url.searchParams.get("token")).toBe(old.token);
    expect((await discoverDevicePeer(switched, old.token, file))?.url.searchParams.get("token")).toBe(old.token);
    await expect(discoverDevicePeer(switched, "unrelated-test-token", file)).rejects.toThrow("管理密钥");
    for (const profile of [config, scoped, clustered, switched, { ...switched, hubId: undefined }]) {
      expect(() => claimDevicePeer(profile, file)).toThrow(DevicePeerInUseError);
    }
    const otherHub = { ...switched, hubId: "different-hub" };
    expect(() => owner.updateConfig(otherHub)).toThrow("身份已改变");
    expect(owner.acceptsToken(localPeerProxyToken(otherHub))).toBe(false);
    await expect(discoverDevicePeer(otherHub, undefined, file)).rejects.toThrow("其他主脑");
    unpublish();
    expect(fs.readdirSync(path.dirname(file)).filter((name) => name.endsWith("-endpoint.json"))).toEqual([]);
    owner.close();
    expect(owner.acceptsToken(old.token)).toBe(false);
    const restarted = keep(claimDevicePeer(switched, file));
    expect(restarted.acceptsToken(currentLegacy.token)).toBe(true);
    expect(restarted.authToken).toBe(stable.token);
  });

  it("preserves the live v1 owner when a concurrent launch owns the new address", async () => {
    const { config, file, scoped, clustered } = fixture();
    const owner = keep(claimDevicePeer(config, file));
    owner.publish(address);
    serveLocally((req, res) => owner.proveLocalIdentity(req, res, status));
    const next = { ...scoped, hubUrl: "https://already-owned.example.test" };
    const other = keep(LocalInstanceOwner.acquire(oldInstance(next, file, 1).files, "busy"));
    expect(() => owner.updateConfig(next)).toThrow(DevicePeerInUseError);
    expect(owner.authToken).toBe(oldInstance(config, file, 1).token);
    expect(owner.acceptsToken(oldInstance(clustered, file, 2).token)).toBe(false);
    expect((await discoverDevicePeer(config, undefined, file))?.status.ready).toBe(true);
    const rolledBack = keep(LocalInstanceOwner.acquire(oldInstance(clustered, file, 2).files, "leaked v2 lease"));
    rolledBack.close();
    other.close();
    owner.updateConfig(next);
    expect((await discoverDevicePeer(next, undefined, file))?.url.searchParams.get("token")).toBe(owner.authToken);
  });

  it("keeps an explicit local credential exclusive on every lease across an upgrade", async () => {
    const { config, file, scoped } = fixture();
    const token = "custom-local-test";
    const owner = keep(claimDevicePeer(config, file, token));
    owner.publish(address);
    serveLocally((req, res) => owner.proveLocalIdentity(req, res, status));
    owner.updateConfig(scoped);
    expect(owner.authToken).toBe(token);
    for (const profile of [config, scoped]) {
      expect(owner.acceptsToken(localPeerProxyToken(profile))).toBe(false);
      expect((await discoverDevicePeer(profile, token, file))?.url.searchParams.get("token")).toBe(token);
      await expect(discoverDevicePeer(profile, undefined, file)).rejects.toThrow("管理密钥");
    }
    const probeUrls = vi.mocked(http.get).mock.calls.map(([url]) => String(url));
    expect(probeUrls.some((url) => url.includes(token) || url.includes(config.clientToken))).toBe(false);
  });
});
