import { execFile, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EnvManager } from "@kulo/env";
import {
  canTargetEnvForExecution, hasAndroidNativeCapability, isWatchOsPlatform,
  resolveMobileDeviceKind, type DeviceConnectionMode, type MobileConnectionMetadata,
  type MobileDevicePlatform, type MobileInvitation, type MobileInvitationData,
  type MobilePairingProfile, type MobilePairingRequest,
} from "@kulo/protocol";
import { buildClusterDeviceViews, type DeviceState, type StoredDevice } from "../packages/hub/src/device-cluster-state.js";
import { DeviceConnectionError, DeviceInterconnectionManager } from "../packages/hub/src/devices.js";
import { discoverSystemTailscale, MobileConnector, type MobileConnectorStatus } from "../packages/hub/src/mobile-connector.js";
import {
  MOBILE_INVITATION_TTL_MS, MOBILE_PAIRING_RECOVERY_TTL_MS, WATCH_INVITATION_TTL_MS,
} from "../packages/hub/src/mobile-pairing.js";
import { MobilePresenceRegistry } from "../packages/hub/src/mobile-presence.js";
import { makeEnvDescriptor } from "./helpers/domain-fixtures.js";
import { readJson, useTempDir, writeJson } from "./helpers/temp-env.js";

const { createServer, spawn } = vi.hoisted(() => ({ createServer: vi.fn(), spawn: vi.fn() }));
vi.mock("@kulo/env", () => ({
  collectDeviceSystemInfo: () => ({
    hostname: "test-hub", platform: "linux", arch: "x64", release: "test",
    cpu: "cpu", memoryBytes: 1024, ips: ["192.0.2.10"],
  }),
}));
vi.mock("node:net", async (o) => {
  const net = { ...(await o<typeof import("node:net")>()), createServer };
  return { ...net, default: net };
});
vi.mock("node:child_process", async (o) => ({
  ...(await o<typeof import("node:child_process")>()), spawn, execFile: vi.fn(),
}));
afterEach(() => {
  vi.restoreAllMocks();
  for (const fn of [createServer, spawn, vi.mocked(execFile)]) fn.mockReset();
});

const SPKI = "a".repeat(64);
const [PH, WA, SO, OP, OW] = ["phone", "watch", "solo", "other-phone", "other-watch"] as const;
const [FG, BG, WO] = ["foreground", "background", "watchos"] as const;
const [DL, DR, DP, CR] = ["direct-lan", "direct-relay", "direct-public", "companion-relay"] as const;
const INV_P = { code: "invalid_presence" };
const td = (p = "kulo-mp-") => useTempDir(p);
const META: MobileConnectionMetadata = {
  hubName: "Test Hub", spkiSHA256: SPKI,
  candidates: [{ route: "lan", origin: "https://192.0.2.10:7789" }, { route: "tailscale", origin: "https://100.100.100.10:7789" }],
};
const decodeInv = (inv: MobileInvitation): MobileInvitationData =>
  JSON.parse(Buffer.from(new URL(inv.qrValue).searchParams.get("data")!, "base64url").toString("utf8"));
const pairReq = (inv: MobileInvitationData, platform = "android"): MobilePairingRequest => ({
  invitationId: inv.invitationId, invitationToken: inv.invitationToken,
  attemptId: randomUUID(), installationId: randomUUID(), deviceName: "Test Phone",
  info: {
    hostname: "test-phone", platform, arch: "arm64", release: "16",
    cpu: "cpu", memoryBytes: 8 * 1024 ** 3, ips: ["192.0.2.20", "127.0.0.1"],
  },
});
const hashes = (p: MobilePairingProfile) =>
  [p.clientToken, p.envToken].map((v) => createHash("sha256").update(v).digest("hex"));
const sameH = (a: MobilePairingProfile, b: MobilePairingProfile) => expect(hashes(a)).toEqual(hashes(b));
const rejP = (fn: () => unknown, match: Record<string, unknown>) =>
  expect(fn).toThrowError(expect.objectContaining(match));

function mkPair(stateDir?: string) {
  const dir = stateDir ?? td();
  const env = {
    setDeviceCredential: vi.fn(), setDeviceDisplayName: vi.fn(), removeDevice: vi.fn(),
    setRemoteConnectionsEnabled: vi.fn(), listEnvs: vi.fn(() => []),
  };
  const m = new DeviceInterconnectionManager(dir, env as unknown as EnvManager);
  const file = path.join(dir, "devices.json");
  return {
    m, env, dir, file,
    inv: (meta: Partial<MobileConnectionMetadata> = {}, src?: "hub-snapshot") =>
      m.createMobileInvitation({ ...META, ...meta }, src),
    invReq: (meta: Partial<MobileConnectionMetadata> = {}, plat = "android") =>
      pairReq(decodeInv(m.createMobileInvitation({ ...META, ...meta })), plat),
    pair: m.pairMobile.bind(m),
    auth: (p: { clientToken: string; envToken: string }) => [m.authenticateClient(p.clientToken), m.authenticateEnv(p.envToken)],
    raw: () => fs.readFileSync(file, "utf8"),
  };
}

function err(run: () => unknown, exp: number | string | { status: number; code: string }): void {
  let caught: unknown;
  try {
    run();
  } catch (e) {
    caught = e;
  }
  expect(caught).toBeInstanceOf(DeviceConnectionError);
  expect(caught).toMatchObject(typeof exp === "number" ? { status: exp } : typeof exp === "string" ? { code: exp } : exp);
}

function mkPres() {
  const clock = { at: 1_800_000_000_000 };
  const devices = new Map<string, { platform: MobileDevicePlatform; companionDeviceId?: string }>([
    [PH, { platform: "ios" }], [OP, { platform: "ios" }], ["android", { platform: "android" }],
    [WA, { platform: WO, companionDeviceId: PH }],
    [OW, { platform: WO, companionDeviceId: OP }], [SO, { platform: WO }],
  ]);
  const p = new MobilePresenceRegistry((id) => devices.get(id), () => devices.keys(), () => clock.at);
  const wLink = (extra: Record<string, unknown> = {}) => ({
    watchLinkState: { watchDeviceId: WA, reachable: true, ...extra },
  });
  const reach = (updatedAt?: number) =>
    p.report(PH, wLink({ paired: true, appInstalled: true, ...(updatedAt === undefined ? {} : { updatedAt }) }));
  return {
    clock, devices, p, wLink, reach,
    tick: (ms = 1) => (clock.at += ms),
    rep: p.report.bind(p),
    rd: (id: string, topicReadAt: Record<string, number>) => p.report(id, { topicReadAt }),
    oc: p.openConnection.bind(p),
    act: p.recordActivity.bind(p),
    setP: p.setPresence.bind(p),
    rc: p.readCursors.bind(p),
    view: p.view.bind(p),
    chk: (id: string, exp: Record<string, unknown>) => expect(p.view(id)).toMatchObject(exp),
    mode: (id = WA) => p.view(id)?.connectionMode,
    online: p.isOnline.bind(p),
    detached: (w = WA, ph = PH) => p.isWatchConfirmedDetached(w, ph),
  };
}

const savedPortOf = (dir: string): number | undefined => {
  const f = path.join(dir, "mobile-connect", "listener.json");
  return fs.existsSync(f) ? readJson<{ port: number }>(f).port : undefined;
};

function mockProbe(dir: string, port?: number) {
  const ev = new EventEmitter();
  const closed = vi.fn();
  const listen = vi.fn((_p: number, _h: string, ready: () => void) => {
    if (port === undefined) ev.emit("error", Object.assign(new Error("bind denied"), { code: "EPERM" }));
    else ready();
  });
  createServer.mockReturnValue(Object.assign(ev, {
    listen, address: () => ({ port }),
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
        hubId: "hub", spkiSHA256: SPKI, candidates: [],
        tailscale: { mode: "unavailable", state: "offline", loginAvailable: false }, ...status,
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
    const f = mkPair();
    f.m.setEnabled(true);
    const phone = f.pair(f.invReq({}, "iOS"));
    const opts = { targetPlatform: WO, companionDeviceId: phone.deviceId, deviceNameHint: "My Watch" };
    const candidates: MobileConnectionMetadata["candidates"] = [
      { route: "lan", origin: "https://192.0.2.12", priority: 0, tlsPinned: true },
      { route: "public", origin: "https://direct.example", priority: 1, tlsPinned: true },
      { route: "relay", origin: "https://relay.example", priority: 2, tlsPinned: true, relayNodeId: "node-1", relayNodeName: "Studio" },
      { route: "tailscale", origin: "https://100.64.2.12", priority: 3, tlsPinned: true },
    ];
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const inv = f.inv({ candidates, ...opts });
    expect([inv.expiresAt, inv.invitation?.candidates]).toEqual([now + WATCH_INVITATION_TTL_MS, candidates]);
    expect(decodeInv(inv)).toMatchObject({ ...opts, candidates });
    const input = pairReq(decodeInv(inv), "watchOS");
    err(() => f.pair({ ...input, companionDeviceId: "device-0000000000000000" }), "mobile_companion_mismatch");
    err(() => f.pair({ ...input, info: { ...input.info, platform: "ios" } }), "mobile_platform_mismatch");
    const watch = f.pair(input);
    expect(watch).toMatchObject({ ...opts, deviceId: inv.deviceId, name: input.deviceName, candidates });
    expect([
      watch.deviceId !== phone.deviceId && watch.clientToken !== phone.clientToken, ...f.auth(watch),
      f.env.setDeviceCredential.mock.calls.some(([id]) => id === watch.deviceId), f.m.chatMessageSource(watch.deviceId)?.kind,
    ]).toEqual([true, watch.deviceId, undefined, false, WO]);
    err(() => f.pair({ ...input, attemptId: randomUUID() }), "mobile_pairing_conflict");
    const re = mkPair(f.dir);
    expect(re.m.mobileIdentity(watch.deviceId)).toEqual({ platform: WO, companionDeviceId: phone.deviceId });
    expect(re.m.mobileProfile(watch.deviceId, { ...META, candidates })).toMatchObject({ ...opts, candidates });
    sameH(re.pair({ ...input, companionDeviceId: phone.deviceId }), watch);
    expect(re.env.setDeviceCredential.mock.calls.some(([id]) => id === watch.deviceId)).toBe(false);
    const wMeta = { targetPlatform: WO, companionDeviceId: phone.deviceId };
    const expired = re.invReq(wMeta, WO);
    now += WATCH_INVITATION_TTL_MS;
    err(() => re.pair(expired), "mobile_invitation_expired");
    const pending = re.invReq(wMeta, WO);
    vi.spyOn(fs, "renameSync").mockImplementationOnce(() => {
      throw new Error("write failed");
    });
    expect(() => re.m.remove(phone.deviceId)).toThrow("write failed");
    expect([re.m.authenticateClient(phone.clientToken), re.m.mobileIdentity(watch.deviceId)?.companionDeviceId])
      .toEqual([phone.deviceId, phone.deviceId]);
    re.m.remove(phone.deviceId);
    err(() => re.pair(pending), 401);
    expect([re.m.authenticateClient(watch.clientToken), re.m.mobileIdentity(watch.deviceId), re.pair(input).companionDeviceId])
      .toEqual([watch.deviceId, { platform: WO }, undefined]);
    err(() => re.invReq(wMeta, WO), "mobile_companion_invalid");
    const many: MobileConnectionMetadata["candidates"] = Array.from({ length: 40 }, (_, i) => ({
      route: "relay", origin: `https://relay-${i}.example`, relayNodeId: `node-${i}`,
      relayNodeName: `Relay ${i}`, priority: 2, tlsPinned: true,
    }));
    const big = re.inv({ version: 2, targetPlatform: WO, candidates: many }, "hub-snapshot");
    const bigQr = decodeInv(big);
    expect([
      Buffer.byteLength(big.qrValue) <= 2100, bigQr.candidates.length < many.length,
      bigQr.candidates.every((e) => e.tlsPinned === true), big.invitation?.candidates, re.pair(pairReq(bigQr, WO)).candidates,
    ]).toEqual([true, true, true, many, many]);
    for (const targetPlatform of ["android", "ios"] as const) {
      const ok = re.invReq({ targetPlatform }, targetPlatform);
      err(() => re.pair({ ...ok, info: { ...ok.info, platform: "unknown" } }), "mobile_platform_mismatch");
      expect(re.pair(ok).targetPlatform).toBe(targetPlatform);
    }
    const plain = re.invReq({}, WO);
    err(() => re.pair({ ...plain, companionDeviceId: "device-0000000000000000" }), "mobile_companion_mismatch");
    const solo = re.pair(plain);
    expect(re.m.mobileIdentity(solo.deviceId)).toEqual({ platform: WO });
    err(() => re.inv({ targetPlatform: "android", companionDeviceId: solo.deviceId }), 400);
    err(() => re.inv({ targetPlatform: "macos" as never }), 400);
    expect([isWatchOsPlatform(" WatchOS "), resolveMobileDeviceKind("watchOS")]).toEqual([true, WO]);
    for (const executionKind of ["native-device", "pi-env", undefined]) {
      const desc = { platform: "watchOS", executionKind, capabilities: ["android-native-v1", "android-device", "bash"] };
      expect([hasAndroidNativeCapability(desc), canTargetEnvForExecution(desc)]).toEqual([false, false]);
    }
  });

  it("hashes secrets, persists across restarts, enforces SPKI/binding/TTLs, and rolls back errors", () => {
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const f = mkPair();
    err(() => f.inv(), 403);
    f.m.setEnabled(true);
    for (const [patch, exp] of [
      ...["http://192.0.2.10:7789", "https://user:password@example.invalid",
        "https://example.invalid/path", "https://example.invalid/?token=redacted",
      ].map((origin) => [{ candidates: [{ route: "lan" as const, origin }] }, 400] as const),
      [{ spkiSHA256: "not-a-fingerprint" }, 400], [{ hubId: randomUUID() }, "mobile_identity_mismatch"],
    ] as const) err(() => f.inv(patch), exp);
    const summary = f.inv();
    const payload = decodeInv(summary);
    expect(Object.keys(summary).sort()).toEqual(["deviceId", "expiresAt", "id", "qrValue"]);
    expect(payload).toMatchObject({
      kind: "kulo.mobile.invite", version: 1, hubId: f.m.hubId, invitationId: summary.id, candidates: META.candidates,
    });
    expect(Object.keys(payload).some((k) => /clientToken|envToken|installationId|attemptId/.test(k))).toBe(false);
    const re = mkPair(f.dir);
    expect(re.m.hubId).toBe(f.m.hubId);
    const input = pairReq(payload);
    for (const bad of [{ attemptId: "bad" }, { installationId: "bad" }, { info: {} }]) err(() => re.pair({ ...input, ...bad }), 400);
    const beforeClaim = f.raw();
    err(() => re.pair(input, "b".repeat(64)), { status: 409, code: "mobile_identity_changed" });
    expect(f.raw()).toBe(beforeClaim);
    const spy = vi.spyOn(fs, "renameSync").mockImplementationOnce(() => {
      throw new Error("commit fail");
    });
    expect(() => re.pair(input, META.spkiSHA256)).toThrow("commit fail");
    spy.mockRestore();
    expect(f.raw()).toBe(beforeClaim);
    const profile = re.pair(input, META.spkiSHA256);
    expect(profile).toMatchObject({ deviceId: summary.deviceId, name: input.deviceName, spkiSHA256: META.spkiSHA256 });
    expect([profile.clientToken !== profile.envToken, fs.readdirSync(f.dir).some((n) => n.endsWith(".tmp"))]).toEqual([true, false]);
    expect(re.env.setDeviceCredential).toHaveBeenCalledWith(profile.deviceId, expect.any(String));
    const rawState = f.raw();
    for (const s of [input.invitationToken, input.installationId, input.attemptId]) expect(rawState).not.toContain(s);
    const stored = JSON.parse(rawState);
    expect([stored.devices[0].info.ips, stored.mobileInvitations[0].binding.pairedAt]).toEqual([["192.0.2.20"], profile.pairedAt]);
    if (process.platform !== "win32") expect(fs.statSync(f.file).mode & 0o777).toBe(0o600);
    const again = re.pair({ ...input, deviceName: "Different" }, META.spkiSHA256);
    sameH(again, profile);
    expect(again).toMatchObject({ deviceId: profile.deviceId, name: profile.name, pairedAt: profile.pairedAt });
    for (const [req, spki, exp] of [
      [input, "b".repeat(64), { status: 409, code: "mobile_identity_changed" }],
      [{ ...input, invitationToken: "z".repeat(43) }, undefined, 401],
      [{ ...input, installationId: randomUUID() }, undefined, { status: 409, code: "mobile_pairing_conflict" }],
      [{ ...input, attemptId: randomUUID() }, undefined, { status: 409, code: "mobile_pairing_conflict" }],
    ] as const) err(() => re.pair(req, spki), exp);
    re.m.rename(profile.deviceId, "Renamed Phone");
    const pub = re.m.mobileProfile(profile.deviceId, { ...META, hubId: f.m.hubId, hubName: "Renamed Hub" });
    expect(pub).toMatchObject({ hubId: f.m.hubId, hubName: "Renamed Hub", name: "Renamed Phone" });
    expect(Object.keys(pub).sort()).toEqual(["candidates", "deviceId", "hubId", "hubName", "name", "pairedAt", "spkiSHA256", "version"]);
    const pubJson = JSON.stringify(pub);
    for (const s of [profile.clientToken, profile.envToken, input.invitationToken, input.installationId, input.attemptId]) {
      expect(pubJson).not.toContain(s);
    }
    err(() => re.m.mobileProfile(profile.deviceId, { ...META, hubId: randomUUID() }), "mobile_identity_mismatch");
    pub.candidates.length = 0;
    expect([
      re.pair(input).candidates.length, ...re.auth(profile),
      re.m.authenticateClient(profile.envToken), re.m.authenticateEnv(profile.clientToken),
    ]).toEqual([2, profile.deviceId, profile.deviceId, undefined, undefined]);
    const legacy = re.m.createInvitation({ hubUrl: "http://192.0.2.10:7788" });
    const desktop = re.m.pair({
      inviteToken: legacy.inviteToken,
      info: { hostname: "desk", platform: "linux", arch: "x64", release: "t", cpu: "c", memoryBytes: 1024, ips: [] },
    });
    expect([desktop.version, ...re.auth(desktop)]).toEqual([1, desktop.deviceId, desktop.deviceId]);
    err(() => re.m.mobileProfile(desktop.deviceId, META), 404);
    const pendInv = re.inv();
    re.m.cancelMobileInvitation(pendInv.id);
    err(() => re.pair(pairReq(decodeInv(pendInv))), 401);
    re.m.cancelMobileInvitation(summary.id);
    sameH(re.pair(input), profile);
    const pendDisable = re.invReq();
    re.m.setEnabled(false);
    err(() => re.pair(input), 403);
    expect(re.auth(profile)).toEqual([undefined, undefined]);
    re.m.setEnabled(true);
    err(() => re.pair(pendDisable), 401);
    const expReq = re.invReq();
    now += MOBILE_INVITATION_TTL_MS + 1;
    err(() => re.pair(expReq), { status: 401, code: "mobile_invitation_expired" });
    sameH(re.pair(input), profile);
    now = profile.pairedAt + MOBILE_PAIRING_RECOVERY_TTL_MS;
    err(() => re.pair(input), { status: 401, code: "mobile_recovery_expired" });
    expect(re.m.authenticateClient(profile.clientToken)).toBe(profile.deviceId);
    re.m.remove(profile.deviceId);
    const afterRemove = mkPair(f.dir);
    expect(() => afterRemove.pair(input)).toThrow(DeviceConnectionError);
    expect(afterRemove.auth(profile)).toEqual([undefined, undefined]);
    afterRemove.inv();
    const corrupt = readJson<{ mobileInvitations: Array<{ tokenHash: string }> }>(f.file);
    corrupt.mobileInvitations[0]!.tokenHash = "invalid";
    writeJson(f.file, corrupt);
    expect(() => mkPair(f.dir)).toThrow("设备互联配置已损坏");
  });
});

describe("authenticated mobile presence & cluster views", () => {
  it("tracks streams, 120s leases, detached state, route mapping, and authoritative links", () => {
    const f1 = mkPres();
    const { p, clock, chk } = f1;
    const s1 = f1.oc(WA, FG, "root", "lan");
    const s2 = f1.oc(WA, BG, undefined, "relay");
    chk(WA, { online: true, foreground: true, visibleTopicId: "root" });
    f1.tick(120_000);
    chk(WA, { online: true, foreground: false });
    s1.activity();
    chk(WA, { online: true, foreground: true, connectionMode: DL });
    s1.close();
    s1.activity();
    expect(s1.setPresence(FG, "stale")).toBe(false);
    chk(WA, { online: true, foreground: false, connectionMode: DR });
    s2.close();
    s2.close();
    chk(WA, { online: false, connectionMode: undefined, lastSeenAt: clock.at });
    const badTopic = f1.oc(WA, FG, "unfinished choice");
    chk(WA, { foreground: true, visibleTopicId: undefined });
    badTopic.close();
    rejP(() => f1.oc("desktop"), { status: 403 });
    const ev = f1.oc(SO);
    f1.act(SO, "tailscale");
    ev.close();
    const t0 = clock.at;
    chk(SO, { online: true, foreground: false, connectionMode: DL });
    clock.at = t0 + 119_999;
    expect(f1.online(SO)).toBe(true);
    f1.tick();
    expect(f1.online(SO)).toBe(false);
    f1.act(SO);
    f1.act("unpaired", "public");
    chk(SO, { online: true, connectionMode: undefined, foreground: false });
    expect(f1.view("unpaired")).toBeUndefined();
    f1.rep(WA, { presence: FG, visibleTopicId: "a", detachedDirect: true, transportRoute: "relay" });
    chk(WA, { online: true, foreground: true, visibleTopicId: "a", connectionMode: DR });
    f1.tick(14_999);
    f1.act(WA);
    expect(p.isActivelyForeground(WA)).toBe(true);
    f1.tick();
    chk(WA, { foreground: false, visibleTopicId: undefined });
    f1.tick(104_999);
    f1.act(WA, "lan");
    expect([f1.detached(), f1.mode()]).toEqual([true, DR]);
    f1.tick();
    chk(WA, { online: true, foreground: false, connectionMode: DL });
    expect([f1.detached(), f1.detached(WA, OP)]).toEqual([false, false]);
    const ws = f1.oc(WA);
    expect([ws.setPresence(BG, undefined, 9), ws.setPresence(FG, "design", 8), f1.setP(WA, FG, "design", 2)])
      .toEqual([true, false, true]);
    f1.rep(WA, { visibleTopicId: null });
    chk(WA, { foreground: true, visibleTopicId: undefined });
    expect([f1.setP(WA, BG, undefined, 3), f1.setP(WA, FG, "design", 3), ws.setPresence(FG, "other", 10)])
      .toEqual([true, false, true]);
    ws.close();
    expect(p.isActivelyForeground(WA)).toBe(false);
    for (const args of [["hidden"], [FG, "a/b"], [FG, "a", -1]] as const) {
      rejP(() => f1.setP(WA, ...(args as [string, string?, number?])), INV_P);
    }
    f1.tick(120_000);
    expect([f1.setP(WA, FG, "new-session", 0), f1.view(WA)?.visibleTopicId]).toEqual([true, "new-session"]);
    for (const [route, mode] of [["lan", DL], ["tailscale", DL], ["public", DP], ["relay", DR]] as const) {
      const fr = mkPres();
      fr.rep(SO, { transportRoute: route }, "relay");
      fr.act(SO, "relay");
      expect(fr.mode(SO)).toBe(mode);
    }
    const f2 = mkPres();
    const link = { ...f2.wLink(), topicReadAt: { project: 12 } };
    for (const id of [OP, "android", SO, WA]) {
      rejP(() => f2.rep(id, link), { status: 403 });
      expect([f2.view(id), f2.rc(id)]).toEqual([undefined, {}]);
    }
    for (const [id, body, match] of [
      [PH, { watchLinkState: { watchDeviceId: SO, reachable: true } }, { status: 403 }],
      [PH, { detachedDirect: true }, { status: 403 }],
      [PH, { companionLink: { phoneReachable: true } }, { status: 403 }],
      [PH, f2.wLink({ reachable: "yes" }), INV_P],
      [WA, { detachedDirect: true, companionLink: { phoneReachable: true } }, INV_P],
      [WA, { companionDeviceId: OP }, INV_P],
    ] as const) rejP(() => f2.rep(id, body), match);
    f2.rep(PH, link);
    f2.chk(WA, { online: true, foreground: false, connectionMode: CR });
    expect([f2.online(SO), f2.online(OW)]).toEqual([false, false]);
    for (const flags of [{ paired: false }, { appInstalled: false }, { reachable: false }]) {
      f2.reach();
      expect(f2.online(WA)).toBe(true);
      f2.tick();
      f2.rep(PH, f2.wLink(flags));
      expect([f2.online(WA), f2.detached()]).toEqual([false, false]);
      f2.tick();
    }
    const stamp = f2.clock.at;
    f2.reach(stamp);
    f2.tick(200);
    f2.rep(WA, { detachedDirect: true, transportRoute: "public", companionLink: { phoneReachable: false } });
    expect(f2.mode()).toBe(DP);
    f2.reach(stamp);
    f2.reach(stamp + 100);
    expect(f2.detached()).toBe(true);
    f2.tick();
    f2.reach(f2.clock.at);
    expect([f2.detached(), f2.mode()]).toEqual([false, CR]);
    f2.act(WA, "public");
    expect(f2.mode()).toBe(CR);
    f2.tick();
    for (const [who, body, mode] of [
      [WA, { detachedDirect: false }, undefined],
      [WA, { companionLink: { phoneReachable: true } }, CR],
      [PH, { detachedDirect: false }, undefined],
    ] as const) {
      f2.rep(WA, { detachedDirect: true });
      f2.rep(who, body);
      expect(f2.detached()).toBe(false);
      if (mode) expect(f2.mode()).toBe(mode);
    }
    f2.p.reset();
    f2.reach(f2.clock.at - 120_000);
    f2.reach(f2.clock.at + 1_000_000);
    expect(f2.online(WA)).toBe(false);
    const obsAt = f2.clock.at - 119_900;
    f2.reach(obsAt);
    f2.chk(WA, { online: true, connectionMode: CR, lastSeenAt: obsAt });
    f2.tick(99);
    f2.reach(obsAt);
    f2.act(PH, "lan");
    expect(f2.online(WA)).toBe(true);
    f2.tick();
    expect([f2.online(WA), f2.online(PH)]).toEqual([false, true]);
    f2.p.reset();
    f2.rep(WA, { detachedDirect: true, transportRoute: "relay" });
    f2.reach(obsAt);
    f2.reach(f2.clock.at - 10);
    expect([f2.detached(), f2.mode()]).toEqual([true, DR]);
    f2.devices.set("w2", { platform: WO, companionDeviceId: PH });
    f2.rep("w2", { detachedDirect: true });
    rejP(() => f2.rep(PH, { detachedDirect: false }), { code: "mobile_companion_ambiguous" });
    f2.rep(PH, { detachedDirect: false, ...f2.wLink() });
    expect([f2.detached(), f2.detached("w2")]).toEqual([false, true]);
  });

  it("merges group read cursors, enforces bounds, revokes cleanly, and projects cluster views", () => {
    const f1 = mkPres();
    f1.devices.set("w2", { platform: WO, companionDeviceId: PH });
    const first = f1.rd(WA, { a: 10, b: 30 });
    expect(first).toMatchObject({ ok: true, topicReadAt: { a: 10, b: 30 }, advancedTopicIds: ["a", "b"] });
    expect(first.readCursorDeviceIds.sort()).toEqual([PH, "w2", WA]);
    const next = f1.rd(PH, { a: 5, b: 31 });
    expect(next).toMatchObject({ topicReadAt: { a: 10, b: 31 }, advancedTopicIds: ["b"] });
    expect(f1.rd("w2", { a: 10, b: 29 })).toMatchObject({ advancedTopicIds: [], readCursorDeviceIds: [] });
    next.topicReadAt.a = 1000;
    expect([
      f1.p.topicReadAt(PH, "a"), f1.rc("w2"),
      f1.p.sharesCompanionGroup(WA, "w2"), f1.p.sharesCompanionGroup(PH, PH),
    ]).toEqual([10, { a: 10, b: 31 }, true, false]);
    for (const id of [OP, OW, "android", SO, "unknown"]) {
      expect([f1.rc(id), f1.p.sharesCompanionGroup(PH, id)]).toEqual([{}, false]);
    }
    expect(f1.rd(SO, { a: 1 }).readCursorDeviceIds).toEqual([SO]);
    const f2 = mkPres();
    const [firstRead, futureClock] = [f2.clock.at - 100, f2.clock.at + 86_400_000];
    f2.rd(WA, { root: firstRead });
    const res = f2.rep(PH, { presence: FG, topicReadAt: { root: futureClock, other: f2.clock.at } });
    expect([res.topicReadAt, res.advancedTopicIds, f2.p.isActivelyForeground(PH)])
      .toEqual([{ root: firstRead, other: f2.clock.at }, ["other"], true]);
    f2.tick(60_000);
    expect(f2.rd(PH, { root: futureClock })).toMatchObject({ advancedTopicIds: [], readCursorDeviceIds: [] });
    expect([f2.p.topicReadAt(WA, "root"), f2.rd(PH, { root: f2.clock.at }).advancedTopicIds]).toEqual([firstRead, ["root"]]);
    const f3 = mkPres();
    const initial = Object.fromEntries(Array.from({ length: 500 }, (_, n) => [`t-${n}`, n + 2]));
    for (const bad of [{ ...initial, another: 1 }, { "invalid/id": 20 }, { a: -5 }]) rejP(() => f3.rd(WA, bad), INV_P);
    expect(f3.online(WA)).toBe(false);
    f3.rd(WA, initial);
    const fresh = f3.rd(PH, { recent: 1000 });
    expect([f3.rd(PH, { tooOld: 1 }).advancedTopicIds, Object.keys(fresh.topicReadAt).length, fresh.topicReadAt["t-0"], fresh.advancedTopicIds])
      .toEqual([[], 500, undefined, ["recent"]]);
    const f4 = mkPres();
    const stream = f4.oc(PH);
    f4.rep(PH, { ...f4.wLink(), topicReadAt: { a: 1 } });
    f4.devices.delete(PH);
    f4.p.remove(PH);
    expect([f4.online(WA), f4.rc(WA), stream.setPresence(FG)]).toEqual([false, {}, false]);
    rejP(() => f4.rep(PH, { presence: FG }), { status: 403 });
    const watchStream = f4.oc(WA, FG, "a");
    f4.rd(WA, { a: 5 });
    f4.p.reset();
    watchStream.activity();
    expect([watchStream.setPresence(FG), f4.online(WA), f4.rc(WA)]).toEqual([false, false, {}]);
    const f5 = mkPres();
    const mkDev = (id: string, platform: MobileDevicePlatform): StoredDevice => ({
      id, name: id, pairedAt: 1, rootDir: "", kind: "reverse-ws", envToken: "e", clientToken: "c",
      mobile: { invitationId: id, installationHash: id, platform },
    });
    const state: DeviceState = {
      version: 1, hubId: "hub", enabled: true,
      devices: [{ ...mkDev(WA, WO), companionDeviceId: PH, lastSeenAt: 10 }, mkDev(PH, "ios")],
    };
    const env = makeEnvDescriptor({
      id: PH, name: PH, kind: "reverse-ws", executionKind: "native-device",
      platform: "ios", arch: "arm64", capabilities: [], rootDir: "", connectedAt: 2, lastSeenAt: 20,
    });
    const byId = (id: string) =>
      buildClusterDeviceViews(state, [env], { id: "local", name: "Hub", rootDir: "" }, "local", new Map(), f5.p).find((d) => d.id === id);
    expect(byId(WA)).toMatchObject({ deviceKind: WO, status: "offline", companionDeviceId: PH });
    f5.rep(WA, { detachedDirect: true, transportRoute: "public" });
    expect(byId(WA)).toMatchObject({
      status: "online", lastSeenAt: f5.clock.at, warmStandbyCapable: false, publicRelayCapable: false,
      connectionMode: DP satisfies DeviceConnectionMode,
    });
    f5.tick(120_000);
    const wExp = byId(WA);
    expect(wExp).not.toHaveProperty("connectionMode");
    expect([wExp?.status, byId(PH)?.status]).toEqual(["offline", "online"]);
  });
});

describe("mobile connector listener persistence & system Tailscale discovery", () => {
  const openConn = (stateDir: string, listen?: string, onEndpointsChanged?: (s: MobileConnectorStatus) => void) =>
    new MobileConnector({
      hubId: "hub", stateDir, upstream: async () => "http://127.0.0.1:1",
      options: { binaryPath: process.execPath, listen, systemTailscaleOrigins: [], enableTailscale: false },
      onEndpointsChanged,
    });

  it("persists accepted port, skips failed start, handles ephemeral listen, boundPort, and Tailscale", async () => {
    const tsRun = { mode: "embedded" as const, state: "Running" as const, loginAvailable: false };
    const tailnet = { route: "tailscale" as const, origin: "https://100.90.0.1:8443" };
    const d1 = td("kulo-ls-");
    const probe = mockProbe(d1, 41721);
    const starts = mockGo(d1, { candidates: [tailnet], tailscale: tsRun });
    const first = openConn(d1);
    await first.ensure();
    expect([savedPortOf(d1), first.activeListenPort]).toEqual([41721, 41721]);
    await first.close();
    const second = openConn(d1);
    expect([first.activeListenPort, second.localListenPort, second.activeListenPort]).toEqual([undefined, 41721, undefined]);
    await second.ensure();
    expect(second.activeListenPort).toBe(41721);
    spawn.mock.results.at(-1)!.value.emit("exit", 1);
    expect([second.activeListenPort, second.localListenPort]).toEqual([undefined, 41721]);
    await second.close();
    expect([createServer.mock.calls.length, starts]).toEqual([1, [
      { listen: "0.0.0.0:41721", savedAtSpawn: undefined }, { listen: "0.0.0.0:41721", savedAtSpawn: 41721 },
    ]]);
    expect(probe.listen).toHaveBeenCalledWith(0, "0.0.0.0", expect.any(Function));
    expect(probe.closed).toHaveBeenCalledWith(undefined);
    const d2 = td("kulo-ls-");
    mockProbe(d2, 41725);
    const [s2, changedFail] = [mockGo(d2, {}, true), vi.fn()];
    const failed = openConn(d2, undefined, changedFail);
    await expect(failed.ensure()).rejects.toMatchObject({ code: "connector_request_failed" });
    expect([s2, savedPortOf(d2), failed.activeListenPort, changedFail.mock.calls.length])
      .toEqual([[{ listen: "0.0.0.0:41725", savedAtSpawn: undefined }], undefined, undefined, 0]);
    await failed.close();
    createServer.mockClear();
    const d3 = td("kulo-ls-");
    const lan = { route: "lan" as const, origin: "https://192.0.2.10:41724" };
    const live: Partial<MobileConnectorStatus> = { boundPort: 41724, candidates: [lan, tailnet] };
    const [s3, changed] = [mockGo(d3, live), vi.fn()];
    const mobile = openConn(d3, "[::1]:0", changed);
    await mobile.ensure();
    expect([s3, createServer.mock.calls.length, mobile.localListenPort, savedPortOf(d3), changed.mock.calls.length])
      .toEqual([[{ listen: "[::1]:0", savedAtSpawn: undefined }], 0, 41724, undefined, 1]);
    Object.assign(live, { candidates: [tailnet, lan], tailscale: tsRun });
    await mobile.status();
    expect(changed).toHaveBeenCalledTimes(1);
    for (const patch of [{ candidates: [lan] }, { boundPort: 41726 }, { spkiSHA256: "b".repeat(64) }]) {
      Object.assign(live, patch);
      const st = await mobile.status();
      if (patch.spkiSHA256) expect(st.spkiSHA256).toBe(SPKI);
    }
    expect(changed).toHaveBeenCalledTimes(3);
    await mobile.stop();
    expect([(await mobile.ensure()).spkiSHA256, changed.mock.calls.length]).toEqual([live.spkiSHA256, 4]);
    expect(changed).toHaveBeenLastCalledWith(expect.objectContaining(live));
    await mobile.close();
    for (const proposed of [undefined, 41725]) {
      createServer.mockClear();
      const dir = td("kulo-ls-");
      mockProbe(dir, proposed);
      const st = mockGo(dir, { boundPort: 41722, candidates: [{ route: "lan", origin: "https://192.0.2.10:41723" }] });
      const conn = openConn(dir);
      expect([(await conn.ensure()).boundPort, createServer.mock.calls.length, st, conn.localListenPort, savedPortOf(dir)])
        .toEqual([41722, 1, [{ listen: `0.0.0.0:${proposed ?? 0}`, savedAtSpawn: undefined }], 41722, 41722]);
      await conn.close();
    }
    const tsJson = (BackendState: string, TailscaleIPs: string[] = ["100.90.0.8"]) => JSON.stringify({ BackendState, TailscaleIPs });
    for (const [stdout, errObj, expected] of [
      [tsJson("Running", ["100.90.0.8", "fd7a:115c:a1e0::8", "192.168.0.8", "100.250.0.8", "100.90.999.8"]), null,
        { known: true, origins: ["https://100.90.0.8", "https://[fd7a:115c:a1e0::8]"] }],
      [tsJson("Stopped"), null, { known: true, origins: [] }],
      [tsJson("NeedsLogin"), null, { known: true, origins: [] }],
      [tsJson("NeedsMachineAuth"), null, { known: true, origins: [] }],
      ["", new Error("Local query unavailable"), { known: false, origins: [] }],
      ['{"BackendState":"Running"}', null, { known: false, origins: [] }],
    ] as const) {
      vi.mocked(execFile).mockReset();
      vi.mocked(execFile).mockImplementation(((...args: unknown[]) => {
        const cb = args.at(-1) as (e: Error | null, out: string, stderr: string) => void;
        cb(errObj, stdout, "");
        return {} as ChildProcess;
      }) as typeof execFile);
      expect(await discoverSystemTailscale()).toEqual(expected);
      expect(vi.mocked(execFile).mock.calls.every((c) => JSON.stringify(c[1]) === '["status","--json"]')).toBe(true);
    }
  });
});
