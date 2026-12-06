import { execFile, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EnvManager } from "@kulo/env";
import {
  canTargetEnvForExecution,
  hasAndroidNativeCapability,
  isWatchOsPlatform,
  resolveMobileDeviceKind,
  type DeviceConnectionMode,
  type EnvNodeDescriptor,
  type MobileConnectionMetadata,
  type MobileDevicePlatform,
  type MobileInvitation,
  type MobileInvitationData,
  type MobilePairingProfile,
  type MobilePairingRequest,
} from "@kulo/protocol";
import { buildClusterDeviceViews, type DeviceState, type StoredDevice } from "../packages/hub/src/device-cluster-state.js";
import { DeviceConnectionError, DeviceInterconnectionManager } from "../packages/hub/src/devices.js";
import {
  discoverSystemTailscale,
  MobileConnector,
  type MobileConnectorStatus,
} from "../packages/hub/src/mobile-connector.js";
import {
  MOBILE_INVITATION_TTL_MS,
  MOBILE_PAIRING_RECOVERY_TTL_MS,
  WATCH_INVITATION_TTL_MS,
} from "../packages/hub/src/mobile-pairing.js";
import { MobilePresenceRegistry } from "../packages/hub/src/mobile-presence.js";
import { useTempDir } from "./helpers/temp-env.js";

const { createServer, spawn } = vi.hoisted(() => ({ createServer: vi.fn(), spawn: vi.fn() }));
vi.mock("@kulo/env", () => ({
  collectDeviceSystemInfo: () => ({
    hostname: "test-hub", platform: "linux", arch: "x64", release: "test",
    cpu: "test-cpu", memoryBytes: 1024, ips: ["192.0.2.10"],
  }),
}));
vi.mock("node:net", async (orig) => {
  const net = { ...(await orig<typeof import("node:net")>()), createServer };
  return { ...net, default: net };
});
vi.mock("node:child_process", async (orig) => ({
  ...(await orig<typeof import("node:child_process")>()),
  spawn,
  execFile: vi.fn(),
}));

afterEach(() => {
  vi.restoreAllMocks();
  createServer.mockReset();
  spawn.mockReset();
  vi.mocked(execFile).mockReset();
});

const META: MobileConnectionMetadata = {
  hubName: "Test Hub",
  spkiSHA256: "a".repeat(64),
  candidates: [
    { route: "lan", origin: "https://192.0.2.10:7789" },
    { route: "tailscale", origin: "https://100.100.100.10:7789" },
  ],
};

function makePairing(stateDir?: string) {
  const dir = stateDir ?? useTempDir("kulo-mobile-pairing-");
  const env = {
    setDeviceCredential: vi.fn(),
    setDeviceDisplayName: vi.fn(),
    removeDevice: vi.fn(),
    setRemoteConnectionsEnabled: vi.fn(),
    listEnvs: vi.fn(() => []),
  };
  const manager = new DeviceInterconnectionManager(dir, env as unknown as EnvManager);
  return { manager, env, stateDir: dir, stateFile: path.join(dir, "devices.json") };
}

const decodeInvite = (inv: MobileInvitation): MobileInvitationData =>
  JSON.parse(Buffer.from(new URL(inv.qrValue).searchParams.get("data")!, "base64url").toString("utf8"));

const pairReq = (inv: MobileInvitationData, platform = "android"): MobilePairingRequest => ({
  invitationId: inv.invitationId,
  invitationToken: inv.invitationToken,
  attemptId: randomUUID(),
  installationId: randomUUID(),
  deviceName: "Test Phone",
  info: {
    hostname: "test-phone", platform, arch: "arm64", release: "16",
    cpu: "test-cpu", memoryBytes: 8 * 1024 ** 3, ips: ["192.0.2.20", "127.0.0.1"],
  },
});

const hashes = (p: MobilePairingProfile) =>
  [p.clientToken, p.envToken].map((v) => createHash("sha256").update(v).digest("hex"));

function expectErr(run: () => unknown, expected: number | string | { status: number; code: string }): void {
  try {
    run();
  } catch (e) {
    expect(e).toBeInstanceOf(DeviceConnectionError);
    const err = e as DeviceConnectionError;
    if (typeof expected === "number") expect(err.status).toBe(expected);
    else if (typeof expected === "string") expect(err.code).toBe(expected);
    else expect({ status: err.status, code: err.code }).toEqual(expected);
    return;
  }
  throw new Error("Expected DeviceConnectionError");
}

function makePresence() {
  const clock = { at: 1_800_000_000_000 };
  const devices = new Map<string, { platform: MobileDevicePlatform; companionDeviceId?: string }>([
    ["phone", { platform: "ios" }],
    ["other-phone", { platform: "ios" }],
    ["android", { platform: "android" }],
    ["watch", { platform: "watchos", companionDeviceId: "phone" }],
    ["other-watch", { platform: "watchos", companionDeviceId: "other-phone" }],
    ["solo", { platform: "watchos" }],
  ]);
  const presence = new MobilePresenceRegistry((id) => devices.get(id), () => devices.keys(), () => clock.at);
  return { clock, devices, presence };
}

const savedPortOf = (dir: string): number | undefined => {
  const file = path.join(dir, "mobile-connect", "listener.json");
  return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, "utf8")).port as number) : undefined;
};

function mockProbe(dir: string, port?: number) {
  const ev = new EventEmitter();
  const closed = vi.fn();
  const listen = vi.fn((_p: number, _h: string, ready: () => void) => {
    if (port === undefined) ev.emit("error", Object.assign(new Error("bind denied"), { code: "EPERM" }));
    else ready();
  });
  createServer.mockReturnValue(Object.assign(ev, {
    listen,
    address: () => ({ port }),
    close: (done: () => void) => setImmediate(() => {
      closed(savedPortOf(dir));
      done();
    }),
  }));
  return { listen, closed };
}

function mockGo(dir: string, status: Partial<MobileConnectorStatus> = {}, rejectStart = false) {
  const starts: Array<{ listen: string; savedAtSpawn?: number }> = [];
  spawn.mockImplementation(() => {
    const savedAtSpawn = savedPortOf(dir);
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      exitCode: null as number | null, kill: vi.fn(),
    });
    child.stdin.on("data", (chunk: Buffer) => {
      const { id, op, params } = JSON.parse(chunk.toString());
      const res = {
        hubId: "hub", spkiSHA256: "a".repeat(64), candidates: [],
        tailscale: { mode: "unavailable", state: "offline", loginAvailable: false },
        ...status,
      };
      if (op === "start") {
        starts.push({ listen: params.listen, savedAtSpawn });
        child.stdout.write(`${JSON.stringify({ event: "state", data: res })}\n`);
      }
      if (op === "stop") child.exitCode = 0;
      child.stdout.write(`${JSON.stringify({ id, ok: !(op === "start" && rejectStart), result: res })}\n`);
    });
    return child;
  });
  return starts;
}

describe("mobile device pairing", () => {
  it("manages Watch handoffs, expiration, QR budget, platform targeting, and execution exclusion", () => {
    const f = makePairing();
    f.manager.setEnabled(true);
    const phone = f.manager.pairMobile(pairReq(decodeInvite(f.manager.createMobileInvitation(META)), "iOS"));
    const opts = { targetPlatform: "watchos" as const, companionDeviceId: phone.deviceId, deviceNameHint: "My Watch" };
    const candidates: MobileConnectionMetadata["candidates"] = [
      { route: "lan", origin: "https://192.0.2.12", priority: 0, tlsPinned: true },
      { route: "public", origin: "https://direct.example", priority: 1, tlsPinned: true },
      { route: "relay", origin: "https://relay.example", priority: 2, tlsPinned: true, relayNodeId: "node-1", relayNodeName: "Studio" },
      { route: "tailscale", origin: "https://100.64.2.12", priority: 3, tlsPinned: true },
    ];
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const inv = f.manager.createMobileInvitation({ ...META, candidates, ...opts });
    expect(inv.expiresAt).toBe(now + WATCH_INVITATION_TTL_MS);
    expect(decodeInvite(inv)).toMatchObject({ ...opts, candidates });
    expect(inv.invitation?.candidates).toEqual(candidates);

    const input = pairReq(decodeInvite(inv), "watchOS");
    expectErr(() => f.manager.pairMobile({ ...input, companionDeviceId: "device-0000000000000000" }), "mobile_companion_mismatch");
    expectErr(() => f.manager.pairMobile({ ...input, info: { ...input.info, platform: "ios" } }), "mobile_platform_mismatch");

    const watch = f.manager.pairMobile(input);
    expect(watch).toMatchObject({ ...opts, deviceId: inv.deviceId, name: input.deviceName, candidates });
    expect(watch.deviceId !== phone.deviceId && watch.clientToken !== phone.clientToken).toBe(true);
    expect(f.manager.authenticateClient(watch.clientToken)).toBe(watch.deviceId);
    expect(f.manager.authenticateEnv(watch.envToken)).toBeUndefined();
    expect(f.env.setDeviceCredential.mock.calls.some(([id]) => id === watch.deviceId)).toBe(false);
    expect(f.manager.chatMessageSource(watch.deviceId)?.kind).toBe("watchos");
    expectErr(() => f.manager.pairMobile({ ...input, attemptId: randomUUID() }), "mobile_pairing_conflict");

    const re = makePairing(f.stateDir);
    expect(re.manager.mobileIdentity(watch.deviceId)).toEqual({ platform: "watchos", companionDeviceId: phone.deviceId });
    expect(re.manager.mobileProfile(watch.deviceId, { ...META, candidates })).toMatchObject({ ...opts, candidates });
    expect(hashes(re.manager.pairMobile({ ...input, companionDeviceId: phone.deviceId }))).toEqual(hashes(watch));
    expect(re.env.setDeviceCredential.mock.calls.some(([id]) => id === watch.deviceId)).toBe(false);

    const mkWatchInv = () => re.manager.createMobileInvitation({ ...META, targetPlatform: "watchos", companionDeviceId: phone.deviceId });
    const expired = pairReq(decodeInvite(mkWatchInv()), "watchos");
    now += WATCH_INVITATION_TTL_MS;
    expectErr(() => re.manager.pairMobile(expired), "mobile_invitation_expired");
    const pending = pairReq(decodeInvite(mkWatchInv()), "watchos");
    vi.spyOn(fs, "renameSync").mockImplementationOnce(() => { throw new Error("connection state write failed"); });
    expect(() => re.manager.remove(phone.deviceId)).toThrow("connection state write failed");
    expect(re.manager.authenticateClient(phone.clientToken)).toBe(phone.deviceId);
    expect(re.manager.mobileIdentity(watch.deviceId)?.companionDeviceId).toBe(phone.deviceId);
    re.manager.remove(phone.deviceId);
    expectErr(() => re.manager.pairMobile(pending), 401);
    expect(re.manager.authenticateClient(watch.clientToken)).toBe(watch.deviceId);
    expect(re.manager.mobileIdentity(watch.deviceId)).toEqual({ platform: "watchos" });
    expect(re.manager.pairMobile(input).companionDeviceId).toBeUndefined();
    expectErr(mkWatchInv, "mobile_companion_invalid");

    const many: MobileConnectionMetadata["candidates"] = Array.from({ length: 40 }, (_, i) => ({
      route: "relay", origin: `https://relay-${i}.example`, relayNodeId: `node-${i}`,
      relayNodeName: `Relay ${i}`, priority: 2, tlsPinned: true,
    }));
    const big = re.manager.createMobileInvitation({ ...META, version: 2, targetPlatform: "watchos", candidates: many }, "hub-snapshot");
    const bigQr = decodeInvite(big);
    expect(Buffer.byteLength(big.qrValue)).toBeLessThanOrEqual(2100);
    expect(bigQr.candidates.length).toBeLessThan(many.length);
    expect(bigQr.candidates.every((e) => e.tlsPinned === true)).toBe(true);
    expect(big.invitation?.candidates).toEqual(many);
    expect(re.manager.pairMobile(pairReq(bigQr, "watchos")).candidates).toEqual(many);

    for (const targetPlatform of ["android", "ios"] as const) {
      const tInv = re.manager.createMobileInvitation({ ...META, targetPlatform });
      const ok = pairReq(decodeInvite(tInv), targetPlatform);
      expectErr(() => re.manager.pairMobile({ ...ok, info: { ...ok.info, platform: "unknown" } }), "mobile_platform_mismatch");
      expect(re.manager.pairMobile(ok).targetPlatform).toBe(targetPlatform);
    }
    const plain = pairReq(decodeInvite(re.manager.createMobileInvitation(META)), "watchos");
    expectErr(() => re.manager.pairMobile({ ...plain, companionDeviceId: "device-0000000000000000" }), "mobile_companion_mismatch");
    const solo = re.manager.pairMobile(plain);
    expect(re.manager.mobileIdentity(solo.deviceId)).toEqual({ platform: "watchos" });
    expectErr(() => re.manager.createMobileInvitation({ ...META, targetPlatform: "android", companionDeviceId: solo.deviceId }), 400);
    expectErr(() => re.manager.createMobileInvitation({ ...META, targetPlatform: "macos" }), 400);

    expect(isWatchOsPlatform(" WatchOS ")).toBe(true);
    expect(resolveMobileDeviceKind("watchOS")).toBe("watchos");
    for (const executionKind of ["native-device", "pi-env", undefined]) {
      const desc = { platform: "watchOS", executionKind, capabilities: ["android-native-v1", "android-device", "bash"] };
      expect(hasAndroidNativeCapability(desc)).toBe(false);
      expect(canTargetEnvForExecution(desc)).toBe(false);
    }
  });

  it("hashes secrets, persists across restarts, enforces SPKI/binding/TTLs, and rolls back errors", () => {
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const f = makePairing();
    expectErr(() => f.manager.createMobileInvitation(META), 403);
    f.manager.setEnabled(true);
    for (const origin of [
      "http://192.0.2.10:7789", "https://user:password@example.invalid",
      "https://example.invalid/path", "https://example.invalid/?token=redacted",
    ]) {
      expectErr(() => f.manager.createMobileInvitation({ ...META, candidates: [{ route: "lan", origin }] }), 400);
    }
    expectErr(() => f.manager.createMobileInvitation({ ...META, spkiSHA256: "not-a-fingerprint" }), 400);
    expectErr(() => f.manager.createMobileInvitation({ ...META, hubId: randomUUID() }), "mobile_identity_mismatch");

    const summary = f.manager.createMobileInvitation(META);
    const payload = decodeInvite(summary);
    expect(Object.keys(summary).sort()).toEqual(["deviceId", "expiresAt", "id", "qrValue"]);
    expect(payload).toMatchObject({
      kind: "kulo.mobile.invite", version: 1, hubId: f.manager.hubId,
      invitationId: summary.id, candidates: META.candidates,
    });
    expect(Object.keys(payload).some((k) => /clientToken|envToken|installationId|attemptId/.test(k))).toBe(false);

    const re = makePairing(f.stateDir);
    expect(re.manager.hubId).toBe(f.manager.hubId);
    const input = pairReq(payload);
    for (const bad of [{ attemptId: "bad" }, { installationId: "bad" }, { info: {} }]) {
      expectErr(() => re.manager.pairMobile({ ...input, ...bad }), 400);
    }
    const beforeClaim = fs.readFileSync(f.stateFile, "utf8");
    expectErr(() => re.manager.pairMobile(input, "b".repeat(64)), { status: 409, code: "mobile_identity_changed" });
    expect(fs.readFileSync(f.stateFile, "utf8")).toBe(beforeClaim);

    const renameSpy = vi.spyOn(fs, "renameSync").mockImplementationOnce(() => { throw new Error("commit fail"); });
    expect(() => re.manager.pairMobile(input, META.spkiSHA256)).toThrow("commit fail");
    renameSpy.mockRestore();
    expect(fs.readFileSync(f.stateFile, "utf8")).toBe(beforeClaim);

    const profile = re.manager.pairMobile(input, META.spkiSHA256);
    expect(profile).toMatchObject({ deviceId: summary.deviceId, name: input.deviceName, spkiSHA256: META.spkiSHA256 });
    expect(profile.clientToken).not.toBe(profile.envToken);
    expect(re.env.setDeviceCredential).toHaveBeenCalledWith(profile.deviceId, expect.any(String));
    expect(fs.readdirSync(f.stateDir).some((n) => n.endsWith(".tmp"))).toBe(false);
    const rawState = fs.readFileSync(f.stateFile, "utf8");
    for (const secret of [input.invitationToken, input.installationId, input.attemptId]) expect(rawState).not.toContain(secret);
    const stored = JSON.parse(rawState);
    expect(stored.devices[0].info.ips).toEqual(["192.0.2.20"]);
    expect(stored.mobileInvitations[0].binding.pairedAt).toBe(profile.pairedAt);
    if (process.platform !== "win32") expect(fs.statSync(f.stateFile).mode & 0o777).toBe(0o600);

    const again = re.manager.pairMobile({ ...input, deviceName: "Different" }, META.spkiSHA256);
    expect(hashes(again)).toEqual(hashes(profile));
    expect(again).toMatchObject({ deviceId: profile.deviceId, name: profile.name, pairedAt: profile.pairedAt });
    expectErr(() => re.manager.pairMobile(input, "b".repeat(64)), { status: 409, code: "mobile_identity_changed" });
    expectErr(() => re.manager.pairMobile({ ...input, invitationToken: "z".repeat(43) }), 401);
    expectErr(() => re.manager.pairMobile({ ...input, installationId: randomUUID() }), { status: 409, code: "mobile_pairing_conflict" });
    expectErr(() => re.manager.pairMobile({ ...input, attemptId: randomUUID() }), { status: 409, code: "mobile_pairing_conflict" });

    re.manager.rename(profile.deviceId, "Renamed Phone");
    const pub = re.manager.mobileProfile(profile.deviceId, { ...META, hubId: f.manager.hubId, hubName: "Renamed Hub" });
    expect(pub).toMatchObject({ hubId: f.manager.hubId, hubName: "Renamed Hub", name: "Renamed Phone" });
    expect(Object.keys(pub).sort()).toEqual(["candidates", "deviceId", "hubId", "hubName", "name", "pairedAt", "spkiSHA256", "version"]);
    for (const s of [profile.clientToken, profile.envToken, input.invitationToken, input.installationId, input.attemptId]) {
      expect(JSON.stringify(pub)).not.toContain(s);
    }
    expectErr(() => re.manager.mobileProfile(profile.deviceId, { ...META, hubId: randomUUID() }), "mobile_identity_mismatch");
    pub.candidates.length = 0;
    expect(re.manager.pairMobile(input).candidates).toHaveLength(2);

    expect(re.manager.authenticateClient(profile.clientToken)).toBe(profile.deviceId);
    expect(re.manager.authenticateEnv(profile.envToken)).toBe(profile.deviceId);
    expect(re.manager.authenticateClient(profile.envToken)).toBeUndefined();
    expect(re.manager.authenticateEnv(profile.clientToken)).toBeUndefined();
    const legacy = re.manager.createInvitation({ hubUrl: "http://192.0.2.10:7788" });
    const desktop = re.manager.pair({
      inviteToken: legacy.inviteToken,
      info: { hostname: "test-desktop", platform: "linux", arch: "x64", release: "test", cpu: "cpu", memoryBytes: 1024, ips: [] },
    });
    expect(desktop.version).toBe(1);
    expect(re.manager.authenticateClient(desktop.clientToken)).toBe(desktop.deviceId);
    expect(re.manager.authenticateEnv(desktop.envToken)).toBe(desktop.deviceId);
    expectErr(() => re.manager.mobileProfile(desktop.deviceId, META), 404);

    const pendInv = re.manager.createMobileInvitation(META);
    re.manager.cancelMobileInvitation(pendInv.id);
    expectErr(() => re.manager.pairMobile(pairReq(decodeInvite(pendInv))), 401);
    re.manager.cancelMobileInvitation(summary.id);
    expect(hashes(re.manager.pairMobile(input))).toEqual(hashes(profile));

    const pendDisable = pairReq(decodeInvite(re.manager.createMobileInvitation(META)));
    re.manager.setEnabled(false);
    expectErr(() => re.manager.pairMobile(input), 403);
    expect(re.manager.authenticateClient(profile.clientToken)).toBeUndefined();
    expect(re.manager.authenticateEnv(profile.envToken)).toBeUndefined();
    re.manager.setEnabled(true);
    expectErr(() => re.manager.pairMobile(pendDisable), 401);

    const expReq = pairReq(decodeInvite(re.manager.createMobileInvitation(META)));
    now += MOBILE_INVITATION_TTL_MS + 1;
    expectErr(() => re.manager.pairMobile(expReq), { status: 401, code: "mobile_invitation_expired" });
    expect(hashes(re.manager.pairMobile(input))).toEqual(hashes(profile));
    now = profile.pairedAt + MOBILE_PAIRING_RECOVERY_TTL_MS;
    expectErr(() => re.manager.pairMobile(input), { status: 401, code: "mobile_recovery_expired" });
    expect(re.manager.authenticateClient(profile.clientToken)).toBe(profile.deviceId);

    re.manager.remove(profile.deviceId);
    const afterRemove = makePairing(f.stateDir);
    expect(() => afterRemove.manager.pairMobile(input)).toThrow(DeviceConnectionError);
    expect(afterRemove.manager.authenticateClient(profile.clientToken)).toBeUndefined();
    expect(afterRemove.manager.authenticateEnv(profile.envToken)).toBeUndefined();

    afterRemove.manager.createMobileInvitation(META);
    const corrupt = JSON.parse(fs.readFileSync(f.stateFile, "utf8"));
    corrupt.mobileInvitations[0].tokenHash = "invalid";
    fs.writeFileSync(f.stateFile, JSON.stringify(corrupt));
    expect(() => makePairing(f.stateDir)).toThrow("设备互联配置已损坏");
  });
});

describe("authenticated mobile presence & cluster views", () => {
  it("tracks live streams, 120s leases, detached state, watermarks, and authoritative link reports", () => {
    const { presence, clock } = makePresence();
    const s1 = presence.openConnection("watch", "foreground", "root", "lan");
    const s2 = presence.openConnection("watch", "background", undefined, "relay");
    expect(presence.view("watch")).toMatchObject({ online: true, foreground: true, visibleTopicId: "root" });
    clock.at += 120_000;
    expect(presence.view("watch")).toMatchObject({ online: true, foreground: false });
    s1.activity();
    expect(presence.view("watch")).toMatchObject({ online: true, foreground: true, connectionMode: "direct-lan" });
    s1.close();
    s1.activity();
    expect(s1.setPresence("foreground", "stale")).toBe(false);
    expect(presence.view("watch")).toMatchObject({ online: true, foreground: false, connectionMode: "direct-relay" });
    s2.close();
    s2.close();
    expect(presence.view("watch")).toMatchObject({ online: false, connectionMode: undefined, lastSeenAt: clock.at });
    const badTopic = presence.openConnection("watch", "foreground", "unfinished choice");
    expect(presence.view("watch")).toMatchObject({ foreground: true, visibleTopicId: undefined });
    badTopic.close();
    expect(() => presence.openConnection("desktop")).toThrowError(expect.objectContaining({ status: 403 }));

    const ev = presence.openConnection("solo");
    presence.recordActivity("solo", "tailscale");
    ev.close();
    const t0 = clock.at;
    expect(presence.view("solo")).toMatchObject({ online: true, foreground: false, connectionMode: "direct-lan" });
    clock.at = t0 + 119_999;
    expect(presence.isOnline("solo")).toBe(true);
    clock.at++;
    expect(presence.isOnline("solo")).toBe(false);
    presence.recordActivity("solo");
    expect(presence.view("solo")).toMatchObject({ online: true, connectionMode: undefined, foreground: false });
    presence.recordActivity("unpaired", "public");
    expect(presence.view("unpaired")).toBeUndefined();

    presence.report("watch", { presence: "foreground", visibleTopicId: "a", detachedDirect: true, transportRoute: "relay" });
    expect(presence.view("watch")).toMatchObject({ online: true, foreground: true, visibleTopicId: "a", connectionMode: "direct-relay" });
    clock.at += 14_999;
    presence.recordActivity("watch");
    expect(presence.isActivelyForeground("watch")).toBe(true);
    clock.at++;
    expect(presence.view("watch")).toMatchObject({ foreground: false, visibleTopicId: undefined });
    clock.at += 104_999;
    presence.recordActivity("watch", "lan");
    expect(presence.isWatchConfirmedDetached("watch", "phone")).toBe(true);
    expect(presence.view("watch")?.connectionMode).toBe("direct-relay");
    clock.at++;
    expect(presence.view("watch")).toMatchObject({ online: true, foreground: false, connectionMode: "direct-lan" });
    expect(presence.isWatchConfirmedDetached("watch", "phone")).toBe(false);
    expect(presence.isWatchConfirmedDetached("watch", "other-phone")).toBe(false);

    const ws = presence.openConnection("watch");
    expect(ws.setPresence("background", undefined, 9)).toBe(true);
    expect(ws.setPresence("foreground", "design", 8)).toBe(false);
    expect(presence.setPresence("watch", "foreground", "design", 2)).toBe(true);
    presence.report("watch", { visibleTopicId: null });
    expect(presence.view("watch")).toMatchObject({ foreground: true, visibleTopicId: undefined });
    expect(presence.setPresence("watch", "background", undefined, 3)).toBe(true);
    expect(presence.setPresence("watch", "foreground", "design", 3)).toBe(false);
    expect(ws.setPresence("foreground", "other", 10)).toBe(true);
    ws.close();
    expect(presence.isActivelyForeground("watch")).toBe(false);
    for (const args of [["hidden"], ["foreground", "a/b"], ["foreground", "a", -1]] as const) {
      expect(() => presence.setPresence("watch", ...(args as [string, string?, number?])))
        .toThrowError(expect.objectContaining({ code: "invalid_presence" }));
    }
    clock.at += 120_000;
    expect(presence.setPresence("watch", "foreground", "new-session", 0)).toBe(true);
    expect(presence.view("watch")?.visibleTopicId).toBe("new-session");

    const f2 = makePresence();
    const link = { watchLinkState: { watchDeviceId: "watch", reachable: true }, topicReadAt: { project: 12 } };
    for (const id of ["other-phone", "android", "solo", "watch"]) {
      expect(() => f2.presence.report(id, link)).toThrowError(expect.objectContaining({ status: 403 }));
      expect(f2.presence.view(id)).toBeUndefined();
      expect(f2.presence.readCursors(id)).toEqual({});
    }
    for (const [id, body, match] of [
      ["phone", { watchLinkState: { watchDeviceId: "solo", reachable: true } }, { status: 403 }],
      ["phone", { detachedDirect: true }, { status: 403 }],
      ["phone", { companionLink: { phoneReachable: true } }, { status: 403 }],
      ["phone", { watchLinkState: { watchDeviceId: "watch", reachable: "yes" } }, { code: "invalid_presence" }],
      ["watch", { detachedDirect: true, companionLink: { phoneReachable: true } }, { code: "invalid_presence" }],
      ["watch", { companionDeviceId: "other-phone" }, { code: "invalid_presence" }],
    ] as const) {
      expect(() => f2.presence.report(id, body)).toThrowError(expect.objectContaining(match));
    }

    f2.presence.report("phone", link);
    expect(f2.presence.view("watch")).toMatchObject({ online: true, foreground: false, connectionMode: "companion-relay" });
    expect(f2.presence.isOnline("solo")).toBe(false);
    expect(f2.presence.isOnline("other-watch")).toBe(false);
    for (const flags of [{ paired: false }, { appInstalled: false }, { reachable: false }]) {
      f2.presence.report("phone", { watchLinkState: { watchDeviceId: "watch", reachable: true, paired: true, appInstalled: true } });
      expect(f2.presence.isOnline("watch")).toBe(true);
      f2.clock.at++;
      f2.presence.report("phone", { watchLinkState: { watchDeviceId: "watch", reachable: true, ...flags } });
      expect(f2.presence.isOnline("watch")).toBe(false);
      expect(f2.presence.isWatchConfirmedDetached("watch", "phone")).toBe(false);
      f2.clock.at++;
    }

    const stamp = f2.clock.at;
    const reachable = (updatedAt: number) => f2.presence.report("phone", {
      watchLinkState: { watchDeviceId: "watch", reachable: true, paired: true, appInstalled: true, updatedAt },
    });
    reachable(stamp);
    f2.clock.at += 200;
    f2.presence.report("watch", { detachedDirect: true, transportRoute: "public", companionLink: { phoneReachable: false } });
    expect(f2.presence.view("watch")?.connectionMode).toBe("direct-public");
    reachable(stamp);
    reachable(stamp + 100);
    expect(f2.presence.isWatchConfirmedDetached("watch", "phone")).toBe(true);
    f2.clock.at++;
    reachable(f2.clock.at);
    expect(f2.presence.isWatchConfirmedDetached("watch", "phone")).toBe(false);
    expect(f2.presence.view("watch")?.connectionMode).toBe("companion-relay");
    f2.presence.recordActivity("watch", "public");
    expect(f2.presence.view("watch")?.connectionMode).toBe("companion-relay");
    f2.clock.at++;
    f2.presence.report("watch", { detachedDirect: true });
    f2.presence.report("watch", { detachedDirect: false });
    expect(f2.presence.isWatchConfirmedDetached("watch", "phone")).toBe(false);
    f2.presence.report("watch", { detachedDirect: true });
    f2.presence.report("watch", { companionLink: { phoneReachable: true } });
    expect(f2.presence.view("watch")?.connectionMode).toBe("companion-relay");
    f2.presence.report("watch", { detachedDirect: true });
    f2.presence.report("phone", { detachedDirect: false });
    expect(f2.presence.isWatchConfirmedDetached("watch", "phone")).toBe(false);

    f2.presence.reset();
    reachable(f2.clock.at - 120_000);
    reachable(f2.clock.at + 1_000_000);
    expect(f2.presence.isOnline("watch")).toBe(false);
    const obsAt = f2.clock.at - 119_900;
    reachable(obsAt);
    expect(f2.presence.view("watch")).toMatchObject({ online: true, connectionMode: "companion-relay", lastSeenAt: obsAt });
    f2.clock.at += 99;
    reachable(obsAt);
    f2.presence.recordActivity("phone", "lan");
    expect(f2.presence.isOnline("watch")).toBe(true);
    f2.clock.at++;
    expect(f2.presence.isOnline("watch")).toBe(false);
    expect(f2.presence.isOnline("phone")).toBe(true);
    f2.presence.reset();
    f2.presence.report("watch", { detachedDirect: true, transportRoute: "relay" });
    reachable(obsAt);
    reachable(f2.clock.at - 10);
    expect(f2.presence.isWatchConfirmedDetached("watch", "phone")).toBe(true);
    expect(f2.presence.view("watch")?.connectionMode).toBe("direct-relay");

    f2.devices.set("second-watch", { platform: "watchos", companionDeviceId: "phone" });
    f2.presence.report("second-watch", { detachedDirect: true });
    expect(() => f2.presence.report("phone", { detachedDirect: false }))
      .toThrowError(expect.objectContaining({ code: "mobile_companion_ambiguous" }));
    f2.presence.report("phone", { detachedDirect: false, watchLinkState: { watchDeviceId: "watch", reachable: true } });
    expect(f2.presence.isWatchConfirmedDetached("watch", "phone")).toBe(false);
    expect(f2.presence.isWatchConfirmedDetached("second-watch", "phone")).toBe(true);
  });

  it.each([
    ["lan", "direct-lan"], ["tailscale", "direct-lan"], ["public", "direct-public"], ["relay", "direct-relay"],
  ] as const)("maps %s to %s preferring client route", (route, mode) => {
    const { presence } = makePresence();
    presence.report("solo", { transportRoute: route }, "relay");
    presence.recordActivity("solo", "relay");
    expect(presence.view("solo")?.connectionMode).toBe(mode);
  });

  it("merges group read cursors, enforces bounds, revokes cleanly, and projects cluster views", () => {
    const f1 = makePresence();
    f1.devices.set("second-watch", { platform: "watchos", companionDeviceId: "phone" });
    const first = f1.presence.report("watch", { topicReadAt: { a: 10, b: 30 } });
    expect(first).toMatchObject({ ok: true, topicReadAt: { a: 10, b: 30 }, advancedTopicIds: ["a", "b"] });
    expect(first.readCursorDeviceIds.sort()).toEqual(["phone", "second-watch", "watch"]);
    const next = f1.presence.report("phone", { topicReadAt: { a: 5, b: 31 } });
    expect(next).toMatchObject({ topicReadAt: { a: 10, b: 31 }, advancedTopicIds: ["b"] });
    expect(f1.presence.report("second-watch", { topicReadAt: { a: 10, b: 29 } }))
      .toMatchObject({ advancedTopicIds: [], readCursorDeviceIds: [] });
    next.topicReadAt.a = 1000;
    expect(f1.presence.topicReadAt("phone", "a")).toBe(10);
    expect(f1.presence.readCursors("second-watch")).toEqual({ a: 10, b: 31 });
    expect(f1.presence.sharesCompanionGroup("watch", "second-watch")).toBe(true);
    expect(f1.presence.sharesCompanionGroup("phone", "phone")).toBe(false);
    for (const id of ["other-phone", "other-watch", "android", "solo", "unknown"]) {
      expect(f1.presence.readCursors(id)).toEqual({});
      expect(f1.presence.sharesCompanionGroup("phone", id)).toBe(false);
    }
    expect(f1.presence.report("solo", { topicReadAt: { a: 1 } }).readCursorDeviceIds).toEqual(["solo"]);

    const f2 = makePresence();
    const firstRead = f2.clock.at - 100;
    const futureClock = f2.clock.at + 86_400_000;
    f2.presence.report("watch", { topicReadAt: { root: firstRead } });
    const res = f2.presence.report("phone", { presence: "foreground", topicReadAt: { root: futureClock, other: f2.clock.at } });
    expect(res.topicReadAt).toEqual({ root: firstRead, other: f2.clock.at });
    expect(res.advancedTopicIds).toEqual(["other"]);
    expect(f2.presence.isActivelyForeground("phone")).toBe(true);
    f2.clock.at += 60_000;
    expect(f2.presence.report("phone", { topicReadAt: { root: futureClock } }))
      .toMatchObject({ advancedTopicIds: [], readCursorDeviceIds: [] });
    expect(f2.presence.topicReadAt("watch", "root")).toBe(firstRead);
    expect(f2.presence.report("phone", { topicReadAt: { root: f2.clock.at } }).advancedTopicIds).toEqual(["root"]);

    const f3 = makePresence();
    const initial = Object.fromEntries(Array.from({ length: 500 }, (_, n) => [`topic-${n}`, n + 2]));
    for (const bad of [{ ...initial, another: 1 }, { "invalid/id": 20 }, { a: -5 }]) {
      expect(() => f3.presence.report("watch", { topicReadAt: bad }))
        .toThrowError(expect.objectContaining({ code: "invalid_presence" }));
    }
    expect(f3.presence.isOnline("watch")).toBe(false);
    f3.presence.report("watch", { topicReadAt: initial });
    expect(f3.presence.report("phone", { topicReadAt: { tooOld: 1 } }).advancedTopicIds).toEqual([]);
    const fresh = f3.presence.report("phone", { topicReadAt: { recent: 1000 } });
    expect(Object.keys(fresh.topicReadAt)).toHaveLength(500);
    expect(fresh.topicReadAt["topic-0"]).toBeUndefined();
    expect(fresh.advancedTopicIds).toEqual(["recent"]);

    const f4 = makePresence();
    const stream = f4.presence.openConnection("phone");
    f4.presence.report("phone", { watchLinkState: { watchDeviceId: "watch", reachable: true }, topicReadAt: { a: 1 } });
    f4.devices.delete("phone");
    f4.presence.remove("phone");
    expect(f4.presence.isOnline("watch")).toBe(false);
    expect(f4.presence.readCursors("watch")).toEqual({});
    expect(stream.setPresence("foreground")).toBe(false);
    expect(() => f4.presence.report("phone", { presence: "foreground" })).toThrowError(expect.objectContaining({ status: 403 }));
    const watchStream = f4.presence.openConnection("watch", "foreground", "a");
    f4.presence.report("watch", { topicReadAt: { a: 5 } });
    f4.presence.reset();
    watchStream.activity();
    expect(watchStream.setPresence("foreground")).toBe(false);
    expect(f4.presence.isOnline("watch")).toBe(false);
    expect(f4.presence.readCursors("watch")).toEqual({});

    const f5 = makePresence();
    const mkDev = (id: string, platform: MobileDevicePlatform): StoredDevice => ({
      id, name: id, pairedAt: 1, rootDir: "", kind: "reverse-ws", envToken: "test-env", clientToken: "test-client",
      mobile: { invitationId: id, installationHash: id, platform },
    });
    const state: DeviceState = {
      version: 1, hubId: "hub", enabled: true,
      devices: [{ ...mkDev("watch", "watchos"), companionDeviceId: "phone", lastSeenAt: 10 }, mkDev("phone", "ios")],
    };
    const env: EnvNodeDescriptor = {
      id: "phone", name: "phone", kind: "reverse-ws", executionKind: "native-device", online: true,
      platform: "ios", arch: "arm64", capabilities: [], rootDir: "", connectedAt: 2, lastSeenAt: 20,
    };
    const view = () => buildClusterDeviceViews(state, [env], { id: "local", name: "Hub", rootDir: "" }, "local", new Map(), f5.presence);
    expect(view().find((d) => d.id === "watch")).toMatchObject({ deviceKind: "watchos", status: "offline", companionDeviceId: "phone" });
    f5.presence.report("watch", { detachedDirect: true, transportRoute: "public" });
    expect(view().find((d) => d.id === "watch")).toMatchObject({
      status: "online", lastSeenAt: f5.clock.at, warmStandbyCapable: false, publicRelayCapable: false,
      connectionMode: "direct-public" satisfies DeviceConnectionMode,
    });
    f5.clock.at += 120_000;
    const expired = view();
    expect(expired.find((d) => d.id === "watch")).not.toHaveProperty("connectionMode");
    expect(expired.find((d) => d.id === "watch")?.status).toBe("offline");
    expect(expired.find((d) => d.id === "phone")?.status).toBe("online");
  });
});

describe("mobile connector listener persistence & system Tailscale discovery", () => {
  const openConn = (stateDir: string, listen?: string, onEndpointsChanged?: (s: MobileConnectorStatus) => void) =>
    new MobileConnector({
      hubId: "hub", stateDir, upstream: async () => "http://127.0.0.1:1",
      options: { binaryPath: process.execPath, listen, systemTailscaleOrigins: [], enableTailscale: false },
      onEndpointsChanged,
    });

  it("persists accepted port, skips failed start, handles ephemeral listen, and fires endpoint changes", async () => {
    const d1 = useTempDir("kulo-listener-");
    const probe = mockProbe(d1, 41721);
    const starts = mockGo(d1, {
      candidates: [{ route: "tailscale", origin: "https://100.90.0.1:8443" }],
      tailscale: { mode: "embedded", state: "Running", loginAvailable: false },
    });
    const first = openConn(d1);
    await first.ensure();
    expect(savedPortOf(d1)).toBe(41721);
    expect(first.activeListenPort).toBe(41721);
    await first.close();
    expect(first.activeListenPort).toBeUndefined();
    const second = openConn(d1);
    expect(second.localListenPort).toBe(41721);
    expect(second.activeListenPort).toBeUndefined();
    await second.ensure();
    expect(second.activeListenPort).toBe(41721);
    spawn.mock.results.at(-1)!.value.emit("exit", 1);
    expect(second.activeListenPort).toBeUndefined();
    expect(second.localListenPort).toBe(41721);
    await second.close();
    expect(createServer).toHaveBeenCalledTimes(1);
    expect(probe.listen).toHaveBeenCalledWith(0, "0.0.0.0", expect.any(Function));
    expect(probe.closed).toHaveBeenCalledWith(undefined);
    expect(starts).toEqual([
      { listen: "0.0.0.0:41721", savedAtSpawn: undefined },
      { listen: "0.0.0.0:41721", savedAtSpawn: 41721 },
    ]);

    const d2 = useTempDir("kulo-listener-fail-");
    mockProbe(d2, 41725);
    const s2 = mockGo(d2, {}, true);
    const changedFail = vi.fn();
    const failed = openConn(d2, undefined, changedFail);
    await expect(failed.ensure()).rejects.toMatchObject({ code: "connector_request_failed" });
    expect(s2).toEqual([{ listen: "0.0.0.0:41725", savedAtSpawn: undefined }]);
    expect(savedPortOf(d2)).toBeUndefined();
    expect(failed.activeListenPort).toBeUndefined();
    expect(changedFail).not.toHaveBeenCalled();
    await failed.close();

    createServer.mockClear();
    const d3 = useTempDir("kulo-listener-ephem-");
    const lan = { route: "lan" as const, origin: "https://192.0.2.10:41724" };
    const tailnet = { route: "tailscale" as const, origin: "https://100.90.0.1:8443" };
    const liveStatus: Partial<MobileConnectorStatus> = { boundPort: 41724, candidates: [lan, tailnet] };
    const s3 = mockGo(d3, liveStatus);
    const changed = vi.fn();
    const mobile = openConn(d3, "[::1]:0", changed);
    await mobile.ensure();
    expect(s3).toEqual([{ listen: "[::1]:0", savedAtSpawn: undefined }]);
    expect(createServer).not.toHaveBeenCalled();
    expect(mobile.localListenPort).toBe(41724);
    expect(savedPortOf(d3)).toBeUndefined();
    expect(changed).toHaveBeenCalledOnce();
    liveStatus.candidates = [tailnet, lan];
    liveStatus.tailscale = { mode: "embedded", state: "Running", loginAvailable: false };
    await mobile.status();
    expect(changed).toHaveBeenCalledTimes(1);
    liveStatus.candidates = [lan];
    await mobile.status();
    liveStatus.boundPort = 41726;
    await mobile.status();
    liveStatus.spkiSHA256 = "b".repeat(64);
    expect((await mobile.status()).spkiSHA256).toBe("a".repeat(64));
    expect(changed).toHaveBeenCalledTimes(3);
    await mobile.stop();
    expect((await mobile.ensure()).spkiSHA256).toBe(liveStatus.spkiSHA256);
    expect(changed).toHaveBeenCalledTimes(4);
    expect(changed).toHaveBeenLastCalledWith(expect.objectContaining(liveStatus));
    await mobile.close();
  });

  it.each([undefined, 41725])("favors Go's boundPort over proposed %s and LAN candidate ports", async (proposed) => {
    const dir = useTempDir("kulo-listener-bound-");
    mockProbe(dir, proposed);
    const starts = mockGo(dir, {
      boundPort: 41722,
      candidates: [{ route: "lan", origin: "https://192.0.2.10:41723" }],
    });
    const mobile = openConn(dir);
    expect((await mobile.ensure()).boundPort).toBe(41722);
    expect(createServer).toHaveBeenCalledTimes(1);
    expect(starts).toEqual([{ listen: `0.0.0.0:${proposed ?? 0}`, savedAtSpawn: undefined }]);
    expect(mobile.localListenPort).toBe(41722);
    expect(savedPortOf(dir)).toBe(41722);
    await mobile.close();
  });

  const runningOut = JSON.stringify({
    BackendState: "Running",
    TailscaleIPs: ["100.90.0.8", "fd7a:115c:a1e0::8", "192.168.0.8", "100.250.0.8", "100.90.999.8"],
  });
  it.each([
    ["Running", runningOut, null, { known: true, origins: ["https://100.90.0.8", "https://[fd7a:115c:a1e0::8]"] }],
    ["Stopped", JSON.stringify({ BackendState: "Stopped", TailscaleIPs: ["100.90.0.8"] }), null, { known: true, origins: [] }],
    ["NeedsLogin", JSON.stringify({ BackendState: "NeedsLogin", TailscaleIPs: ["100.90.0.8"] }), null, { known: true, origins: [] }],
    ["NeedsMachineAuth", JSON.stringify({ BackendState: "NeedsMachineAuth", TailscaleIPs: ["100.90.0.8"] }), null, { known: true, origins: [] }],
    ["error", "", new Error("Local query unavailable"), { known: false, origins: [] }],
    ["incomplete", '{"BackendState":"Running"}', null, { known: false, origins: [] }],
  ])("discoverSystemTailscale handles %s", async (_label, stdout, err, expected) => {
    vi.mocked(execFile).mockImplementation(((...args: unknown[]) => {
      const cb = args.at(-1) as (error: Error | null, out: string, stderr: string) => void;
      cb(err, stdout, "");
      return {} as ChildProcess;
    }) as typeof execFile);
    expect(await discoverSystemTailscale()).toEqual(expected);
    expect(vi.mocked(execFile).mock.calls.every((c) => JSON.stringify(c[1]) === '["status","--json"]')).toBe(true);
  });
});
