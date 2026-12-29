import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { verifyAndDecryptClusterEnvelope } from "@kulo/env";
import {
  ApnsPushConfigViewSchema, DEFAULT_PUSH_RELAY_CONFIG, KULO_OFFICIAL_PUSH_RELAY_ORIGIN,
  notificationCollapseId, type MobilePushE2eeRegistration, type MobilePushRegisterRequest,
} from "@kulo/protocol";
import { buildPiEnvRegistration, PUSH_V2_SYNC_CAPABILITY } from "../packages/env/src/agent-transport.js";
import { buildCoreStateProtectedPaths, createTrustedWorkerSession, KULO_CORE_STATE_SENSITIVE_NAMES } from "../packages/env/src/trusted-execution.js";
import { buildRelayOuterApnsPayload } from "../packages/hub/src/apns-e2ee.js";
import type { ApnsRelaySendResult } from "../packages/hub/src/apns-relay-sender.js";
import { ApnsRelayStore, apnsDeviceVaultRef, resolvePushRelayOrigin } from "../packages/hub/src/apns-store.js";
import type { ApnsRuntimeOptions } from "../packages/hub/src/apns-runtime.js";
import { applyReplicaForPromotion } from "../packages/hub/src/cluster-lifecycle.js";
import {
  APNS_HEALTH_MANIFEST_RESOURCE, clearStalePromotionFiles, CLUSTER_APNS_HEALTH_CAPABILITY,
    CLUSTER_PUSH_FILES,
  CLUSTER_PUSH_V2_CAPABILITY, manifestEnvelopeResource, readApnsDevicesVersion,
    requiredSnapshotCapabilities,
  SUPPORTED_STANDBY_SYNC_CAPABILITIES, verifyStagedManifestBuiltinMemory,
} from "../packages/hub/src/cluster-sync-extras.js";
import { readReplicaState } from "../packages/hub/src/cluster-sync.js";
import { ConnectionVaultError, isOptionalPushVaultRef, LocalConnectionVault } from "../packages/hub/src/connection-vault.js";
import { KuloConnections } from "../packages/hub/src/connections.js";
import { PushPrivacyTracker } from "../packages/hub/src/push-privacy.js";
import { SecureCredentialStore } from "../packages/hub/src/secure-provider-credentials.js";
import { createTestVault, makeApiKeyCred, makeTicketCard } from "./helpers/domain-fixtures.js";
import {
  assertNoSecretLeaks, blindPushId as blindId, createClusterSyncFixture as replFix,
    createNativePushFixture,
  createPushCoordinatorFixture, makeApnsE2eeKey, makeApnsGrant, makeApnsToken as apnsTok,
    makeNativePushReg,
  makeRandomE2eeKey as randKey, openPushPayload as openPayload, PUSH_BAD_TOKEN as badTok,
    PUSH_DAY_MS as dayMs,
  PUSH_EPOCH as epoch, PUSH_OK_SEND as okSend, storedE2eeKey as storedKey, stubClearedApnsEnv,
} from "./helpers/push-harness.js";
import { createDeferred, readJson as readJsonFile, registerCleanup, stubEnv,
  useTempDir, withSqliteDb, writeJson as writeJsonFile } from "./helpers/temp-env.js";

const hubId = "integration-private-hub";
const relayOrig = "https://relay.example.test";
const mobiles = ["phone", "watch", "tablet"] as const;
type Mob = (typeof mobiles)[number];
const mobIdx = (d: Mob) => mobiles.indexOf(d) + 1;
const [devId, retId, devRef, chRef] = ["paired-phone", "paired-tablet", "apns:device:paired-phone",
  "push-channel:paired-channel"];
const [relFile, devFile, pushCache] = ["push-relay.json", "apns-devices.json",
  "cache/push-runtime-state.json"];
const v2Files = [relFile, "push-channels.json", "push-privacy-state.json"];
const v2 = { protocolVersion: 2 as const };
const readJson = (dir: string, rel: string) => readJsonFile<any>(dir, rel);
const writeJson = (dir: string, rel: string, data: unknown) => writeJsonFile(path.join(dir, rel), data);
const mkGrant = (d: Mob, gen = 1, exp = epoch + 90 * dayMs) => makeApnsGrant(d, gen, relayOrig, exp);
const mkKey = (d: Mob, kv = 1, b = mobIdx(d) * 16 + kv) => makeApnsE2eeKey(`b${b}`, kv, `k-${b}`);
const natReg = (d: Mob, p: Partial<MobilePushRegisterRequest> = {}) =>
  makeNativePushReg(apnsTok(mobIdx(d)), { bundleId: d === "watch" ? "io.kulo.app.watchkitapp" : "io.kulo.app", ...p });
const relReg = (d: Mob, p: Partial<MobilePushRegisterRequest> = {}) => natReg(d,
  { pushRelay: mkGrant(d), e2ee: mkKey(d), ...p });
const mkTk = (id: string, status: "running" | "blocked" | "failed", t: number) => makeTicketCard(id,
  status, { createdAt: t, updatedAt: t });
type Rec = Record<string, unknown>;
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const is = (a: unknown, b: unknown, msg?: string) => expect(a, msg).toBe(b);
const mo = (a: unknown, b: unknown) => expect(a).toMatchObject(b as Rec);
const rej = (p: Promise<unknown>, err: Rec) => expect(p).rejects.toMatchObject(err);
const thr = (fn: () => unknown, err?: unknown) => (err !== undefined ? expect(fn).toThrow(err as never) : expect(fn).toThrow());
const len = (v: unknown, n: number) => expect(v).toHaveLength(n);
const times = (fn: unknown, n: number) => expect(fn).toHaveBeenCalledTimes(n);
const noProp = (o: unknown, k: string) => expect(o).not.toHaveProperty(k);
const has = (v: unknown, s: string) => expect(typeof v === "string" ? v : JSON.stringify(v)).toContain(s);
const no = (v: unknown, s: string) => expect(typeof v === "string" ? v : JSON.stringify(v)).not.toContain(s);
const each = async <T>(xs: readonly T[], fn: (x: T, i: number) => unknown) => {
  for (let i = 0; i < xs.length; i++) {
    await fn(xs[i]!, i);
  }
};

beforeEach(() => stubClearedApnsEnv({ KULO_APNS_BUNDLE_ID: undefined, KULO_APNS_PROXY_URL: undefined }));
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const vaultFix = (stateDir?: string) => createTestVault({ stateDir, prefix: "kulo-push-vault-" });
function relayFix(vault: LocalConnectionVault, opts: Partial<Pick<ConstructorParameters<typeof ApnsRelayStore>[0], "env" | "relayOrigin" | "now" | "onPersist">> = {}) {
  const rememberSecrets = vi.fn<(vs: readonly string[]) => void>();
  const onPersist = vi.fn(opts.onPersist ?? (() => {}));
  const store = new ApnsRelayStore({ stateDir: path.dirname(vault.filePath),
    connectionManager: { localVault: vault, rememberSecrets }, env: {}, ...opts, onPersist });
  return { store, onPersist, rememberSecrets };
}

type NativeOpts = Omit<Parameters<typeof createNativePushFixture>[0], "hubId" | "relayOrigin" | "makeReg">;
const wrapNative = <T extends Awaited<ReturnType<typeof createNativePushFixture>>>(base: T) => {
  const hold = () => {
    const [sent, res] = [createDeferred<void>(), createDeferred<ApnsRelaySendResult>()];
    base.relay.send.mockImplementationOnce(() => (sent.resolve(), res.promise));
    return { sent: sent.promise, resolve: res.resolve };
  };
  const wires = () => (base.relay.send.mock.calls.forEach(([i]) => is(i.relayOrigin,
    relayOrig)), base.wires());
  const devDoc = () => readJson(base.stateDir, devFile);
  return { ...base, store: base.runtime.store, hold, wires, devDoc };
};
const nativeFix = async (opts: NativeOpts = {}) => wrapNative(await createNativePushFixture({ ...opts,
  hubId, relayOrigin: relayOrig, makeReg: (d) => relReg(d) }));
const arbFix = async (softTimeoutMs?: number, opts: NativeOpts = {}) => wrapNative(await createPushCoordinatorFixture({ ...opts,
  softTimeoutMs, hubId, relayOrigin: relayOrig, makeReg: (d) => relReg(d) }));

describe("native push registration, policy, and ApnsRelayStore", () => {
  it("negotiates v1/v2 wire shapes, Watch alias, independent relay phones, owner delete, and strict store versions", async () => {
    const f = await nativeFix();
    eq(await f.reg("phone", natReg("phone")), {
      registered: true, deviceId: "phone", environment: "sandbox", apnsConfigured: false,
        apnsReady: false,
      bundleIdMatches: true, liveActivitySupported: false, tokenGeneration: expect.any(Number),
        updatedAt: epoch,
    });
    const legSt = await f.st("phone", false);
    eq(legSt, {
      apnsConfigured: false, apnsReady: false, sandboxReady: false, productionReady: false,
        deviceRegistered: true,
      environment: "sandbox", bundleIdMatches: true, hasPushToStartToken: false,
        activeLiveActivityCount: 0, contentPreview: "title",
    });
    noProp(legSt, "directReady");
    const { apnsToken: token, ...watch } = natReg("watch");
    mo(await f.ok("watch", "register", "POST", { ...watch, token }), { registered: true,
      deviceId: "watch" });
    const file = path.join(f.stateDir, devFile);
    is(f.devDoc().version, 1);
    is((await f.req("phone", "register", "POST", { ...natReg("phone"), extraField: true })).status, 400);
    mo(await f.cfg({ pushRelayEnabled: true, contentPreview: "full" }), { pushRelayEnabled: true,
      contentPreview: "full", relayPolicy: { enabled: true, origin: relayOrig } });
    mo(await f.ok("phone", "register", "POST", natReg("phone"), true), { activeRoute: "none",
      directReady: false, e2eeStatus: "missing", relayPolicy: { enabled: true, origin: relayOrig } });
    const conf = await f.reg("phone");
    mo(conf, { activeRoute: "pushRelay", directReady: false, e2eeStatus: "ready",
      e2ee: { kid: mkKey("phone").kid, keyVersion: 1 } });
    eq(await f.st("phone", false), { ...legSt, contentPreview: "full" });
    mo(await f.st("phone", true), { activeRoute: "pushRelay", e2eeStatus: "ready" });
    mo(await f.ok("watch", "register", "POST", { ...watch, token, pushRelay: mkGrant("watch"),
      e2ee: mkKey("watch") }), { activeRoute: "pushRelay", e2ee: { kid: mkKey("watch").kid } });
    eq([f.devDoc().version, fs.statSync(file).mode & 0o777], [2, 0o600]);
    const apnsCfg = readJson(f.stateDir, "apns-config.json");
    mo(apnsCfg, { version: 1, contentPreview: "full" });
    noProp(apnsCfg, "pushRelayEnabled");
    mo(readJson(f.stateDir, relFile), { version: 1, enabled: true });
    no(conf, mkKey("phone").pushKeyB64Url);
    no(fs.readFileSync(file, "utf8"), mkKey("phone").pushKeyB64Url);

    const p2 = await nativeFix({ on: true, devs: ["phone", "tablet"] });
    await p2.runtime.reloadFromDisk();
    const view = await p2.cfg();
    const recs = p2.devDoc().devices;
    expect(recs.phone.tokenHash).toMatch(/^[a-f0-9]{64}$/);
    expect(recs.tablet.tokenHash).not.toBe(recs.phone.tokenHash);
    (["phone", "tablet"] as const).forEach((d) => {
      mo(view.registeredDevices.find((x) => x.deviceId === d), { tokenPrefix: apnsTok(mobIdx(d)).slice(0,
        8) + "…", route: "pushRelay", e2eeStatus: "ready", e2eeKeyId: mkKey(d).kid });
      assertNoSecretLeaks(view, [mkGrant(d).relayToken, mkKey(d).pushKeyB64Url]);
    });
    is((await p2.req("tablet", "devices/phone", "DELETE")).status, 403);
    mo(await p2.req("host", "devices/%2F", "DELETE"), { status: 400, body: { code: "invalid_apns_request" } });
    const rem = ApnsPushConfigViewSchema.parse(await p2.ok("host", "devices/%70hone", "DELETE"));
    eq(rem.registeredDevices.map((d) => d.deviceId), ["tablet"]);
    is(await p2.vault.get(apnsDeviceVaultRef("phone")), undefined);
    mo(await p2.vault.get(apnsDeviceVaultRef("tablet")), { kid: mkKey("tablet").kid });
    await p2.runtime.reloadFromDisk();
    is((await p2.st("phone", false)).deviceRegistered, false);
    mo(await p2.dispatch(), { status: "delivered", deliveredCount: 1 });
    eq(p2.wires().map((r) => r.relayToken), [mkGrant("tablet").relayToken]);

    const s3 = await nativeFix({ on: true });
    const leg = await s3.store.registerDevice("phone", natReg("phone"), { protocolVersion: 1 });
    eq(["activeRoute" in leg, "relayPolicy" in leg], [false, false]);
    await rej(s3.store.registerDevice("phone", relReg("phone")), { status: 400 });
    await rej(s3.store.registerDevice("phone", relReg("phone"), { protocolVersion: 1 }), { status: 400 });
    is(await s3.vault.get(apnsDeviceVaultRef("phone")), undefined);
    mo(await s3.store.registerDevice("phone", relReg("phone"), v2), { registered: true,
      activeRoute: "pushRelay", directReady: false, e2ee: { kid: mkKey("phone").kid } });
    noProp(s3.store.getStatus("phone", { protocolVersion: 1 }), "activeRoute");
    mo(s3.store.getStatus("phone", { ...v2, activeRoute: "none" }), { activeRoute: "none",
      directReady: false });
    is(s3.store.getConfigView(true, undefined, () => "pending").registeredDevices[0]?.route, "pending");
  });

  it("resets E2EE cleanly, rejects stale/conflicting registrations atomically, and rolls back on disk failure", async () => {
    const f = await nativeFix({ on: true });
    mo(await f.reg("phone", natReg("phone", { e2ee: mkKey("phone") })), { e2eeStatus: "ready",
      e2ee: { kid: mkKey("phone").kid } });
    is(f.devDoc().version, 2);
    const clear = () => f.reg("phone", natReg("phone", { resetE2ee: true }));
    const reset = await clear();
    mo(reset, { e2eeStatus: "missing", activeRoute: "none" });
    noProp(reset, "e2ee");
    is(await f.vault.get(apnsDeviceVaultRef("phone")), undefined);
    is(f.devDoc().version, 1);
    ["e2ee", "tokenHash", "tokenPrefix", "resetE2ee"].forEach((k) => noProp(f.devDoc().devices.phone, k));
    await f.runtime.reloadFromDisk();
    mo(await f.st("phone"), { e2eeStatus: "missing", deviceRegistered: true });
    await f.reg("phone");
    mo(await clear(), { activeRoute: "pushRelay", e2eeStatus: "missing" });
    is(f.devDoc().version, 2);
    await f.dispatch();
    is(f.wires()[0]?.relayToken, mkGrant("phone").relayToken);
    noProp(f.wires()[0], "enc");

    const f2 = await nativeFix({ on: true, devs: ["phone"] });
    const [k2, g2] = [mkKey("phone", 2), mkGrant("phone", 2)];
    const rot = relReg("phone", { e2ee: k2, pushRelay: g2 });
    await each([0, 1], async () => mo(await f2.reg("phone", rot), { e2ee: { kid: k2.kid,
      keyVersion: 2 }, activeRoute: "pushRelay" }));
    const regPath = path.join(f2.stateDir, devFile);
    const prior = fs.readFileSync(regPath);
    const g3 = mkGrant("phone", 3);
    await each([
      [k2, mkGrant("phone", 1), 409, "stale_relay_grant"],
      [mkKey("phone"), g3, 409, "stale_e2ee_key_version"],
      [mkKey("phone", 2, 95), g3, 409, "e2ee_key_conflict"],
      [mkKey("phone", 3), { ...g3, origin: "https://other.example.test" }, 400,
        "invalid_push_relay_origin"],
    ] as const, async ([e2ee, pushRelay, status, code]) => {
      mo(await f2.req("phone", "register", "POST", { ...rot, e2ee, pushRelay }),
        { status, body: { code } });
      is(fs.readFileSync(regPath).equals(prior), true);
      mo(await f2.vault.get(apnsDeviceVaultRef("phone")), { kid: k2.kid, keyVersion: "2" });
    });
    await f2.dispatch();
    mo(openPayload(f2.wires()[0]!, k2), { kind: "reply_completed" });
    thr(() => openPayload(f2.wires()[0]!, mkKey("phone")));
    const rKey = mkKey("phone", 1, 97);
    mo(await f2.reg("phone", { ...rot, pushRelay: mkGrant("phone", 1), e2ee: rKey,
      resetE2ee: true }), { e2ee: { kid: rKey.kid, keyVersion: 1 } });
    await f2.runtime.reloadFromDisk();
    await f2.dispatch();
    mo(openPayload(f2.wires().at(-1)!, rKey), { kind: "reply_completed" });

    const rb = await nativeFix({ on: true, devs: ["phone"] });
    const [p, saved] = [path.join(rb.stateDir, devFile), path.join(rb.stateDir, devFile) + ".saved"];
    fs.renameSync(p, saved);
    fs.mkdirSync(p);
    try {
      const attempt = rb.req("phone", "register", "POST", relReg("phone", { e2ee: mkKey("phone",
        2), pushRelay: mkGrant("phone", 2) }));
      const code = await attempt.then((r) => r.status, (e: NodeJS.ErrnoException) => (["EISDIR",
        "ENOTDIR", "EPERM", "EACCES"].includes(e.code ?? "") ? 500 : Promise.reject(e)));
      expect(code).toBeGreaterThanOrEqual(500);
    } finally {
      fs.rmdirSync(p);
      fs.renameSync(saved, p);
    }
    mo(await rb.vault.get(apnsDeviceVaultRef("phone")), { kid: mkKey("phone").kid, keyVersion: "1" });
    await rb.runtime.reloadFromDisk();
    await rb.dispatch();
    mo(openPayload(rb.wires()[0]!, mkKey("phone")), { kind: "reply_completed" });
  });

  it("enforces ApnsRelayStore origins, atomic policy, defensive copies, concurrency, vault lock, and symlinks", async () => {
    const vf = vaultFix();
    const r0 = relayFix(vf.vault).store;
    await r0.ready;
    eq(r0.getConfig(), DEFAULT_PUSH_RELAY_CONFIG);
    eq([r0.enabled, KULO_OFFICIAL_PUSH_RELAY_ORIGIN, r0.relayOrigin], [true,
      "https://push-relay.kulo.dev", KULO_OFFICIAL_PUSH_RELAY_ORIGIN]);
    is(fs.existsSync(path.join(vf.stateDir, relFile)), false);
    is(resolvePushRelayOrigin({ env: { KULO_PUSH_RELAY_ORIGIN: "https://custom.example:8443" } }),
      "https://custom.example:8443");
    [
      "broken", "http://custom.example", "https://custom.example:0", "https://user@custom.example",
      "https://custom.example/private", "https://custom.example?token=v", "https://custom.example#f",
    ].forEach((bad) => is(resolvePushRelayOrigin({ env: { KULO_PUSH_RELAY_ORIGIN: bad } }),
      KULO_OFFICIAL_PUSH_RELAY_ORIGIN));
    thr(() => resolvePushRelayOrigin({ env: {}, relayOrigin: "http://configured.example" }),
      expect.objectContaining({ code: "invalid_push_relay_origin", status: 400 }));
    const ov = relayFix(vf.vault, { env: { KULO_PUSH_RELAY_ORIGIN: "https://custom.example:8443" },
      relayOrigin: "https://configured.example" }).store;
    await ov.ready;
    await ov.setEnabled(true);
    eq(ov.getRelayPolicy(), { enabled: true, origin: "https://configured.example" });

    const af = vaultFix();
    const k1 = randKey();
    await af.vault.set(devRef, storedKey(k1));
    af.keyStore.locked = true;
    const ar = relayFix(af.reopen(), { now: () => 100 });
    const as = ar.store;
    await as.ready;
    eq([as.vaultAvailable, as.vaultError, as.getDevicePushKey(devId)], [false,
      "connection_vault_locked", undefined]);
    eq([as.getDeviceE2eeStatus(devId), as.getDeviceE2eeStatus("never")], ["locked", "missing"]);
    await each([() => as.saveDevicePushKey(devId, randKey("r", 2)), () => as.deleteDeviceKey(devId),
      () => as.clearAllDeviceKeys()], (w) => rej(w(), { code: "connection_vault_locked" }));
    await as.setEnabled(true);
    const pPath = path.join(af.stateDir, relFile);
    const origDoc = { version: 1, enabled: true, updatedAt: 100 };
    eq([readJson(af.stateDir, relFile), await as.setEnabled(true)], [origDoc, origDoc]);
    const fd = fs.openSync(pPath, "r");
    try {
      await as.setEnabled(false);
      eq(JSON.parse(fs.readFileSync(fd, "utf8")), origDoc);
    } finally {
      fs.closeSync(fd);
    }
    expect(readJson(af.stateDir, relFile).updatedAt).toBeGreaterThan(origDoc.updatedAt);
    is(fs.statSync(pPath).mode & 0o777, 0o600);
    eq(ar.onPersist.mock.calls, [[{ vaultChanged: false }], [{ vaultChanged: false }]]);
    af.keyStore.locked = false;
    await as.reloadFromDisk();
    eq([as.vaultAvailable, as.getDeviceE2eeStatus(devId), as.getDevicePushKey(devId)?.pushKeyB64Url],
      [true, "ready", k1.pushKeyB64Url]);
    expect(ar.rememberSecrets.mock.calls.flatMap(([vs]) => vs)).toContain(k1.pushKeyB64Url);

    const cf = vaultFix();
    await cf.vault.set(chRef, { tokenSecret: randomUUID() });
    await cf.vault.set("apns:auth-key", { privateKey: randomUUID() });
    const cs = relayFix(cf.vault).store;
    await cs.ready;
    is(apnsDeviceVaultRef(devId), devRef);
    const [f1, f2] = [randKey(), randKey("next", 2)];
    const writeSpy = vi.spyOn(cf.vault, "set");
    const conc = await Promise.allSettled([f1, f2, f2, f1].map((k) => cs.saveDevicePushKey(devId, k)));
    eq(conc.map((x) => x.status), ["fulfilled", "fulfilled", "fulfilled", "rejected"]);
    mo(conc[3], { reason: { code: "stale_e2ee_key_version", status: 409 } });
    times(writeSpy, 2);
    no(fs.readFileSync(cf.vault.filePath, "utf8"), f2.pushKeyB64Url);
    const copy = cs.getDevicePushKey(devId)!;
    copy.pushKey.fill(0);
    copy.kid = "mutated";
    eq([cs.getDeviceE2eeMetadata(devId), Buffer.from(cs.getDevicePushKey(devId)!.pushKey).toString("base64url")],
      [{ kid: f2.kid, keyVersion: 2 }, f2.pushKeyB64Url]);
    await each([{ ...f2, kid: "other" }, randKey(f2.kid, 2)], (bad) => rej(cs.saveDevicePushKey(devId,
      bad), { status: 409, code: "e2ee_key_conflict" }));
    await cs.saveDevicePushKey(devId, f1, { resetE2ee: true });
    await cs.saveDevicePushKey("watch", randKey());
    eq([await cs.deleteDeviceKey("watch"), await cs.deleteDeviceKey("watch"),
      await cs.clearAllDeviceKeys(), await cs.clearAllDeviceKeys()], [true, false, true, false]);
    eq((await cf.vault.refs()).sort(), ["apns:auth-key", chRef].sort());

    const noV = new ApnsRelayStore({ stateDir: useTempDir("kulo-push-nov-"),
      env: {}, connectionManager: { rememberSecrets: vi.fn() } });
    await noV.ready;
    ["", "with/slash", "with space", "x".repeat(200)].forEach((id) => thr(() => apnsDeviceVaultRef(id),
      expect.objectContaining({ code: "invalid_device_id", status: 400 })));
    await rej(noV.saveDevicePushKey(devId, randKey()), { code: "connection_vault_unavailable", status: 503 });

    const sf = vaultFix();
    const sPath = path.join(sf.stateDir, relFile);
    fs.writeFileSync(sPath, "{broken");
    await rej(relayFix(sf.vault).store.ready, { status: 500, code: "push_relay_state_invalid" });
    is(fs.readFileSync(sPath, "utf8"), "{broken");
    writeJson(sf.stateDir, "sep.json", { version: 1, enabled: true });
    fs.unlinkSync(sPath);
    fs.symlinkSync(path.join(sf.stateDir, "sep.json"), sPath);
    await rej(relayFix(sf.vault).store.ready, { status: 500, code: "push_relay_state_invalid" });
    is(fs.lstatSync(sPath).isSymbolicLink(), true);
  });

  it.each(["missing", "unreadable"])("drops cached keys when vault locks with %s storedRefs index", async (idx) => {
    const vf = vaultFix();
    const k = randKey();
    await vf.vault.set(devRef, storedKey(k));
    const lv = {
      ready: () => vf.vault.ready(), entries: () => vf.vault.entries(),
      get: vf.vault.get.bind(vf.vault), set: vf.vault.set.bind(vf.vault), delete: vf.vault.delete.bind(vf.vault),
      ...(idx === "unreadable" && { storedRefs: async () => Promise.reject(new ConnectionVaultError("connection_vault_io")) }),
    };
    const s = new ApnsRelayStore({ stateDir: vf.stateDir, env: {}, connectionManager: { localVault: lv,
      rememberSecrets: vi.fn() } });
    await s.ready;
    is(s.getDeviceE2eeStatus(devId), "ready");
    vi.spyOn(vf.vault, "entries").mockRejectedValueOnce(new ConnectionVaultError("connection_vault_locked"));
    await s.reloadFromDisk();
    eq([s.vaultError, s.getDevicePushKey(devId), s.getDeviceE2eeMetadata(devId),
      s.listDeviceKeyIds()], ["connection_vault_locked", undefined, undefined, []]);
    [devId, "unknown"].forEach((id) => is(s.getDeviceE2eeStatus(id), "locked"));
    await s.reloadFromDisk();
    eq([s.getDevicePushKey(devId)?.pushKeyB64Url, s.getDeviceE2eeStatus("unknown")],
      [k.pushKeyB64Url, "missing"]);
  });
});

describe("per-device E2EE delivery, lock degradation, and receipt fencing", () => {
  it("blinds IDs, authenticates Watch E2EE+AAD, preserves health privacy, and encrypts read cursors", async () => {
    const f = await nativeFix({ on: true, preview: "full", devs: ["phone", "watch"] });
    const dsp = vi.spyOn(f.runtime, "dispatchAlert");
    const pk = mkKey("phone");
    const fireNotif = async (id: string, kind: "reply_completed" | "attention_required", dedupeKey?: string) => {
      f.runtime.handleNotification({ id, kind, topicId: "root", dedupeKey, createdAt: f.clock.now });
      mo(await dsp.mock.results.at(-1)!.value, { deliveredCount: 1 });
      return f.wires().at(-1)!.collapseIdHash;
    };
    eq([await fireNotif("reply.1", "reply_completed"), await fireNotif("review.1",
      "attention_required")], [blindId("hub", "reply.1", pk), blindId("hub", "review.1", pk)]);
    const dk = "release." + "同一事件".repeat(16);
    const dkCid = await fireNotif("review.2", "attention_required", dk);
    f.clock.now += 300_001;
    eq([await fireNotif("review.3", "attention_required", dk), dkCid], [dkCid, blindId("hub", dk, pk)]);
    await f.dispatch({ eventId: "legacy-notice", collapseId: "blocked.other-kind" });
    is(f.wires().at(-1)!.collapseIdHash, blindId("hub", "legacy-notice", pk));

    f.relay.send.mockClear();
    f.presence.report("watch", { detachedDirect: true, transportRoute: "public" });
    const ticketId = "private-ticket-identifier";
    const dst = { kind: "task" as const, hubId, ticketId };
    const sens = { title: "Private release review", subtitle: "Review subgroup",
      summary: "Reply to the private review" };
    const al = { ...sens, category: "ticket_attention" as const, destination: dst,
      collapseId: notificationCollapseId("blocked", ticketId), urgent: true };
    await f.dispatch(al);
    await f.dispatch(al);
    len(f.wires(), 4);
    const ids = new Set<string>();
    (["watch", "phone"] as const).forEach((d) => {
      const k = mkKey(d);
      const expCid = blindId("blocked", ticketId, k);
      f.wires().filter((r) => r.relayToken === mkGrant(d).relayToken).forEach((w) => {
        mo(w, { pushType: "e2ee_alert", category: "KULO_TICKET_ATTENTION", urgent: true,
          collapseIdHash: expCid, enc: { kid: k.kid, kv: 1 } });
        const outer = buildRelayOuterApnsPayload(w, w.enc);
        mo(outer.aps, { "mutable-content": 1 });
        expect(Buffer.byteLength(JSON.stringify(outer))).toBeLessThanOrEqual(4096);
        assertNoSecretLeaks(w, [ticketId, hubId, "private-notice-", al.collapseId,
          ...Object.values(sens), natReg(d).apnsToken, k.pushKeyB64Url]);
        mo(openPayload(w, k), { kind: "ticket_attention", hubId, t: sens.title,
          st: sens.subtitle, b: sens.summary, dst });
        thr(() => openPayload(w, mkKey(d === "watch" ? "phone" : "watch")));
        thr(() => openPayload({ ...w, notificationId: randomUUID() }, k));
        thr(() => openPayload({ ...w, collapseIdHash: blindId("blocked", "other-ticket", k) }, k));
        ids.add(w.notificationId);
      });
    });
    is(ids.size, 4);

    const p = await nativeFix({ on: true, preview: "full" });
    await p.reg("phone", natReg("phone"));
    await p.reg("watch");
    p.privacy.markTopicPrivate("private-topic");
    p.runtime.close();
    const re = await nativeFix({ stateDir: p.stateDir });
    mo(await re.dispatch({ summary: "Unlabelled value 53.8", subtitle: "Private result 53.8" }),
      { deliveredCount: 1 });
    const [w0] = re.wires();
    is(w0?.relayToken, mkGrant("watch").relayToken);
    const inner = openPayload(w0!, mkKey("watch"));
    mo(inner, { t: "Kulo", b: "You have a new notification." });
    no(inner, "53.8");

    const c = await nativeFix({ on: true, devs: ["phone", "watch", "tablet"] });
    const read = c.presence.report("phone", { topicReadAt: { "private-read-cursor": c.clock.now } });
    await c.runtime.onTopicsRead("phone", read.advancedTopicIds);
    const [hint] = c.wires();
    mo(hint, { pushType: "e2ee_background", relayToken: mkGrant("watch").relayToken });
    eq(openPayload(hint!, mkKey("watch")), { kind: "sync_hint", clearedTopicId: "private-read-cursor" });
    thr(() => openPayload(hint!, mkKey("phone")));
    no(hint, "private-read-cursor");
    await c.dispatch({ destination: { kind: "topic", hubId, topicId: "private-read-cursor" } });
    mo(c.wires()[1], { pushType: "e2ee_alert", relayToken: mkGrant("tablet").relayToken });
  });

  it("degrades to unlinkable generic alerts while locked and sends actionable renewals at 14d boundary and after unlock", async () => {
    const pre = await nativeFix({ on: true, preview: "full", devs: ["phone"] });
    pre.runtime.close();
    const f = await nativeFix({ stateDir: pre.stateDir, locked: true });
    mo(await f.cfg({ pushRelayEnabled: false }), { pushRelayEnabled: false, vaultAvailable: false });
    mo(await f.cfg({ contentPreview: "none" }), { contentPreview: "none", pushRelayEnabled: false });
    mo(await f.cfg({ pushRelayEnabled: true, contentPreview: "full" }), { pushRelayEnabled: true,
      contentPreview: "full", vaultAvailable: false });
    mo(await f.st("phone"), { activeRoute: "pushRelay", directReady: false, e2eeStatus: "locked" });
    await each([0, 1], async () => mo(await f.dispatch({ title: "Hidden lock title",
      summary: "Hidden lock body" }), { status: "delivered" }));
    const locked = f.wires();
    const hidden = ["Hidden lock", "private-topic", hubId, "private-notice-",
      mkKey("phone").pushKeyB64Url];
    locked.forEach((w) => {
      mo(w, { pushType: "e2ee_alert", collapseIdHash: expect.stringMatching(/^hub\.h\.[a-f0-9]{48}$/) });
      noProp(w, "enc");
      mo(buildRelayOuterApnsPayload(w).aps, { "mutable-content": 0, alert: { title: "Kulo",
        body: "You have a new notification." } });
      hidden.forEach((s) => no(w, s));
    });
    expect(locked[0]!.notificationId).not.toBe(locked[1]!.notificationId);
    expect(locked[0]!.collapseIdHash).not.toBe(locked[1]!.collapseIdHash);
    const lReg = relReg("phone", { pushRelay: mkGrant("phone", 2), e2ee: mkKey("phone", 2) });
    mo(await f.req("phone", "register", "POST", lReg), { status: 503, body: { code: "connection_vault_locked" } });
    mo(await f.req("host", "devices/phone", "DELETE"), { status: 503, body: { code: "connection_vault_locked" } });
    f.ks.locked = false;
    await f.runtime.reloadFromDisk();
    mo(await f.st("phone"), { activeRoute: "pushRelay", e2eeStatus: "ready",
      e2ee: { kid: mkKey("phone").kid } });
    await f.dispatch();
    mo(openPayload(f.wires().at(-1)!, mkKey("phone")), { kind: "reply_completed" });

    const r = await nativeFix({ on: true });
    const expAt = epoch + 14 * dayMs + 1;
    await r.reg("phone", relReg("phone", { pushRelay: mkGrant("phone", 1, expAt) }));
    const bgs = () => r.wires().filter((w) => w.pushType === "e2ee_background");
    await r.dispatch();
    await r.runtime.renewExpiringDevices();
    len(bgs(), 0);
    r.clock.now++;
    await r.dispatch();
    await vi.waitFor(() => len(bgs(), 1));
    r.clock.now += 1_000;
    await r.dispatch();
    await r.runtime.renewExpiringDevices();
    len(bgs(), 1);
    eq([openPayload(bgs()[0]!, mkKey("phone")), buildRelayOuterApnsPayload(bgs()[0]!,
      bgs()[0]!.enc).aps], [{ kind: "sync_hint", renewRelayToken: true }, { "content-available": 1 }]);
    no(bgs()[0], "renewRelayToken");
    r.clock.now += dayMs;
    await r.runtime.renewExpiringDevices();
    len(bgs(), 2);
    r.clock.now = expAt;
    await r.runtime.renewExpiringDevices();
    mo(await r.dispatch(), { status: "no_ready_device", attemptedCount: 0 });
    len(bgs(), 2);

    const lr = await nativeFix({ on: true });
    await lr.reg("phone", relReg("phone", { pushRelay: mkGrant("phone", 1, epoch + 3_600_000) }));
    lr.runtime.close();
    const l2 = await nativeFix({ stateDir: lr.stateDir, locked: true });
    await l2.runtime.renewExpiringDevices();
    times(l2.relay.send, 0);
    await l2.dispatch();
    await l2.runtime.renewExpiringDevices();
    eq(l2.wires().map((w) => w.pushType), ["e2ee_alert"]);
    l2.clock.now += 60_000;
    l2.ks.locked = false;
    await l2.runtime.reloadFromDisk();
    await l2.runtime.renewExpiringDevices();
    eq(l2.wires().map((w) => w.pushType), ["e2ee_alert", "e2ee_background"]);
    eq(openPayload(l2.wires()[1]!, mkKey("phone")), { kind: "sync_hint", renewRelayToken: true });
  });

  it.each([
    [401, "invalid_relay_token"], [401, "relay_token_expired"],
    [401, "relay_token_revoked"], [403, "sandbox_disabled"],
  ] as const)("invalidates phone grant on %i %s so Watch receives next alert", async (status, reason) => {
    const f = await nativeFix({ on: true });
    const g = mkGrant("phone", 1, epoch + 60 * dayMs);
    const k = mkKey("phone", reason === "relay_token_revoked" ? 2 : 1);
    await f.reg("phone", relReg("phone", { pushRelay: g }));
    await f.reg("watch");
    const rec = f.hold();
    const pending = f.dispatch();
    await rec.sent;
    if (reason === "relay_token_expired") f.clock.now = g.expiresAt;
    else await f.reg("phone", relReg("phone", { pushRelay: g, e2ee: k }));
    rec.resolve({ ok: false, status, reason });
    mo(await pending, { status: "all_failed", failedCount: 1 });
    mo(await f.st("phone"), { activeRoute: "none", deviceRegistered: true, lastErrorCode: reason,
      lastErrorAt: f.clock.now, e2eeStatus: "ready", e2ee: { kid: k.kid } });
    is(f.runtime.getDeviceRouteLabel("phone"), "pending");
    mo(await f.dispatch(), { deliveredCount: 1 });
    is(f.wires()[1]!.relayToken, mkGrant("watch").relayToken);
  });

  it("handles BadDeviceToken resets/concurrency, queued 401 behind registration, and current 410 clears", async () => {
    const f = await nativeFix({ on: true, devs: ["phone"] });
    const unc = [
      badTok, { ok: false, status: 401, reason: "invalid_relay_token" },
      { ok: false, status: 403, reason: "sandbox_disabled" }, { ok: false, status: 410,
        reason: "Unregistered" },
    ].map((r) => ({ ...r, uncertain: true }));
    await each([okSend, { ok: false, status: 401, reason: "other_failure" },
      { ok: false, status: 403, reason: "InvalidProviderToken" }, ...unc] as ApnsRelaySendResult[], async (r) => {
      f.relay.send.mockResolvedValueOnce(badTok).mockResolvedValueOnce(r);
      await f.dispatch();
      mo(f.store.getDeviceState("phone"), { consecutiveBadTokenErrors: 1, lastErrorCode: "BadDeviceToken" });
      await f.dispatch();
      is(f.store.getDeviceState("phone").consecutiveBadTokenErrors, 0);
    });
    const [both, rec] = [createDeferred(), createDeferred<ApnsRelaySendResult>()];
    let n = 0;
    f.relay.send.mockImplementation(() => {
      if (++n === 2) both.resolve();
      return rec.promise;
    });
    const send2 = Promise.all([f.dispatch(), f.dispatch()]);
    await both.promise;
    rec.resolve(badTok);
    eq((await send2).map((s) => s.status), ["all_failed", "all_failed"]);
    mo(await f.st("phone"), { activeRoute: "none", deviceRegistered: true, e2eeStatus: "ready",
      lastErrorCode: "BadDeviceToken" });

    const q = await nativeFix({ on: true, devs: ["phone"] });
    const [busy, resume, queued] = [createDeferred(), createDeferred(), createDeferred()];
    const origSave = q.relayStore.saveDevicePushKey.bind(q.relayStore);
    const origClear = q.store.clearDevicePushRelay.bind(q.store);
    vi.spyOn(q.relayStore, "saveDevicePushKey").mockImplementationOnce(async (...a) => {
      busy.resolve();
      await resume.promise;
      return origSave(...a);
    });
    const regP = q.reg("phone");
    await busy.promise;
    vi.spyOn(q.store, "clearDevicePushRelay").mockImplementationOnce((...a) => (queued.resolve(), origClear(...a)));
    q.relay.send.mockResolvedValueOnce({ ok: false, status: 401, reason: "relay_token_revoked" });
    const sendP = q.dispatch();
    await queued.promise;
    resume.resolve();
    await Promise.all([regP, sendP]);
    mo(await q.st("phone"), { activeRoute: "none", lastErrorCode: "relay_token_revoked" });

    await each([{ reason: "Unregistered", ts: epoch }, { reason: "Unregistered",
      ts: undefined }, { reason: "ExpiredToken", ts: epoch }], async (c) => {
      const f4 = await nativeFix({ on: true, devs: ["phone"] });
      if (c.reason === "ExpiredToken") {
        const w = f4.store.updateDeviceState.bind(f4.store);
        vi.spyOn(f4.store, "updateDeviceState").mockImplementation((id, s) => {
          if (s.lastErrorAt !== undefined) throw new Error("read-only diagnostics");
          return w(id, s);
        });
      }
      f4.relay.send.mockResolvedValueOnce({ ok: false, status: 410, reason: c.reason,
        ...(c.ts !== undefined && { timestamp: c.ts }) });
      mo(await f4.dispatch(), { status: "all_failed", failedCount: 1 });
      mo(await f4.st("phone"), { activeRoute: "none", deviceRegistered: true, e2eeStatus: "ready" });
      mo(await f4.dispatch(), { status: "no_ready_device", attemptedCount: 0 });
      mo(await f4.reg("phone", relReg("phone", { pushRelay: mkGrant("phone",
        2) })), { activeRoute: "pushRelay" });
      await f4.dispatch();
      is(f4.wires().at(-1)!.relayToken, mkGrant("phone", 2).relayToken);
    });
  });

  it.each([
    badTok, okSend, { ok: false, status: 401, reason: "relay_token_revoked" },
    { ok: false, status: 410, reason: "Unregistered", timestamp: epoch + dayMs },
  ])("preserves same-token extension after delayed $status", async (oldRec) => {
    const f = await nativeFix({ on: true, devs: ["phone"] });
    const g = mkGrant("phone");
    f.relay.send.mockResolvedValueOnce(badTok);
    const rec = f.hold();
    await f.dispatch();
    const pend = f.dispatch();
    await rec.sent;
    await f.reg("phone", relReg("phone", { pushRelay: { ...g, ...(oldRec.status === 401 ? { grantGeneration: 2 } : { expiresAt: g.expiresAt + dayMs }) } }));
    is(f.store.getDeviceState("phone").consecutiveBadTokenErrors, 0);
    f.relay.send.mockResolvedValueOnce(badTok);
    await f.dispatch();
    rec.resolve(oldRec);
    await pend;
    is(f.runtime.getDeviceRouteLabel("phone"), "pushRelay");
    mo(f.store.getDeviceState("phone"), { consecutiveBadTokenErrors: 1, lastErrorCode: "BadDeviceToken" });
  });

  it.each(["before", "after"] as const)("fences grant renewal %s old 410 commit", async (when) => {
    const f = await nativeFix({ on: true, devs: ["phone"] });
    const orig = f.store.clearDevicePushRelay.bind(f.store);
    const [paused, resume] = [createDeferred(), createDeferred()];
    vi.spyOn(f.store, "clearDevicePushRelay").mockImplementationOnce(async (...a) => {
      const rm = when === "after" ? await orig(...a) : undefined;
      paused.resolve();
      await resume.promise;
      return rm ?? orig(...a);
    });
    f.relay.send.mockResolvedValueOnce({ ok: false, status: 410, reason: "Unregistered",
      timestamp: epoch + dayMs });
    const pend = f.dispatch();
    await paused.promise;
    await f.reg("phone", relReg("phone", { pushRelay: { ...mkGrant("phone"), grantGeneration: 2 } }));
    f.relay.send.mockResolvedValueOnce(badTok);
    await f.dispatch();
    resume.resolve();
    await pend;
    is(f.runtime.getDeviceRouteLabel("phone"), "pushRelay");
    mo(f.store.getDeviceState("phone"), { consecutiveBadTokenErrors: 1, lastErrorCode: "BadDeviceToken" });
  });

  it.each([
    { cause: "older timestamp", reg: false, gen: 1, ts: epoch - 1 },
    { cause: "newer confirmation", reg: true, gen: 1, ts: epoch },
    { cause: "replacement grant", reg: true, gen: 2, ts: epoch + 10 },
    { cause: "newer confirmation no ts", reg: true, gen: 1, ts: undefined },
  ])("retains relay binding after delayed 410 ($cause)", async ({ reg, gen, ts }) => {
    const f = await nativeFix({ on: true, devs: ["phone"] });
    const rec = f.hold();
    const pend = f.dispatch();
    await rec.sent;
    f.clock.now += 10;
    const g = mkGrant("phone", gen);
    if (reg) await f.reg("phone", relReg("phone", { pushRelay: g }));
    rec.resolve({ ok: false, status: 410, reason: "Unregistered", ...(ts !== undefined && { timestamp: ts }) });
    await pend;
    mo(await f.st("phone"), { activeRoute: "pushRelay", deviceRegistered: true });
    mo(await f.dispatch(), { status: "delivered" });
    is(f.wires().at(-1)!.relayToken, g.relayToken);
  });
});

describe("Hub alert arbitration", () => {
  const [par, fbk] = ["always_offline", "fallback_when_no_apns"];

  it.each([false, true])("delivers a situation alert to a phone that muted the topic (tablet present: %s)", async (tablet) => {
    const h = await arbFix(undefined, { on: true, devs: tablet ? ["phone", "tablet"] : ["phone"] });
    await h.reg("phone", natReg("phone", { mutedCategories: ["proactive_topic"] }));
    const dispatch = vi.spyOn(h.coord, "dispatchAlert");
    const now = h.clock.now, dedupeKey = "situation:build";
    h.events.onTopics([{ id: "build", title: "Build", conversationId: 1, origin: "proactive",
      situationId: "build", createdAt: now, updatedAt: now }]);
    mo(await dispatch.mock.results[0]!.value, tablet ? { status: "delivered", deliveredCount: 1 }
      : { status: "suppressed", reason: "muted" });

    const alert = { category: "assistant_alert" as const, dedupeKey, urgent: true };
    mo(await h.fire("alert", alert), { status: "delivered", deliveredCount: 1 });
    mo(await h.fire("repeat", alert), { reason: "duplicate" });
    mo(await h.fire("alert", { category: "run_failed" }), { reason: "duplicate" });
    eq(h.wires().map(w => w.relayToken === mkGrant("phone").relayToken ? "phone" : "tablet"),
      tablet ? ["tablet", "phone"] : ["phone"]);
    eq(h.modes(), [par]);
  });

  it("uses assistant alert preferences only for situation replies, preserving failures and ordinary replies", async () => {
    const h = await arbFix(undefined, { on: true, devs: ["phone", "tablet"] });
    await h.reg("phone", natReg("phone", { mutedCategories: ["reply_completed"] }));
    await h.reg("tablet", natReg("tablet", { mutedCategories: ["assistant_alert"] }));
    const dispatch = vi.spyOn(h.coord, "dispatchAlert");
    const wake = { id: "wake", kind: "reply_completed" as const, topicId: "build", createdAt: h.clock.now,
      dedupeKey: "situation:build" };
    h.events.onNotification(wake);
    mo(await dispatch.mock.results[0]!.value, { status: "delivered", deliveredCount: 1 });
    is(wake.kind, "reply_completed");
    is(h.wires()[0]!.relayToken, mkGrant("phone").relayToken);
    h.events.onNotification({ ...wake, id: "ordinary", dedupeKey: "reply:other" });
    h.events.onNotification({ ...wake, id: "failed", kind: "run_failed", dedupeKey: "situation:failed" });
    await Promise.all(dispatch.mock.results.map(r => r.value));
    eq(dispatch.mock.calls.map(([a]) => a.category), ["assistant_alert", "reply_completed", "run_failed"]);
  });

  it.each(["no registration", "no route", "interconnection disabled"])("sends both modes immediately with %s", async (sc) => {
    const h = await arbFix();
    if (sc !== "no registration") await h.reg("phone", sc === "interconnection disabled" ? relReg("phone") : natReg("phone"));
    if (sc === "interconnection disabled") {
      await h.cfg({ pushRelayEnabled: true });
      h.devices.enabled = false;
    }
    vi.useFakeTimers();
    mo(await h.fire("no-ready"), { status: "no_ready_device", attemptedCount: 0 });
    eq(h.modes().sort(), [par, fbk].sort());
    times(h.relay.send, 0);
  });

  it("suppresses fallback/parallel properly, preserves receipts on diagnostic errors, and keeps root privacy across restart", async () => {
    const h = await arbFix(undefined, { on: true, devs: ["phone"] });
    mo(await h.fire("ok", { dedupeKey: "r.42" }), { status: "delivered" });
    mo(await h.fire("rep", { dedupeKey: "r.42" }), { reason: "duplicate" });
    mo(await h.fire("ok"), { reason: "duplicate" });
    eq(h.modes(), [par]);
    await h.reg("phone", natReg("phone", { mutedCategories: ["reply_completed"] }));
    mo(await h.fire("muted"), { status: "suppressed", reason: "muted" });
    await h.reg("phone", natReg("phone", { mutedCategories: [] }));
    h.presence.report("phone", { topicReadAt: { build: h.clock.now } });
    mo(await h.fire("read"), { status: "suppressed", reason: "read" });
    mo(await h.fire("exp", { createdAt: h.clock.now - 300_001 }), { reason: "expired" });
    eq(h.modes(), [par, par, par]);

    const fg = await arbFix(undefined, { on: true, devs: ["phone"] });
    fg.presence.report("tablet", { presence: "foreground" });
    mo(await fg.fire("fg"), { reason: "foreground" });
    mo(await fg.fire("urg", { breakthrough: true }), { status: "delivered" });
    eq([fg.modes(), fg.relay.send.mock.calls.length], [[], 1]);

    const unc = await arbFix(undefined, { on: true, devs: ["phone"] });
    unc.relay.send.mockResolvedValueOnce({ ok: false, reason: "RelayRequestTimeout", uncertain: true });
    mo(await unc.fire("lost"), { status: "unknown", unknownCount: 1 });
    eq(unc.modes(), [par]);

    const r410 = await arbFix(undefined, { on: true, devs: ["phone"] });
    const rec4 = r410.hold();
    const send4 = r410.fire("rm-read");
    await rec4.sent;
    r410.presence.report("phone", { topicReadAt: { build: r410.clock.now } });
    rec4.resolve({ ok: false, status: 410, reason: "Unregistered", timestamp: r410.clock.now });
    mo(await send4, { status: "all_failed", failedCount: 1 });
    eq([r410.store.getDevice("phone")?.pushRelay, r410.modes()], [undefined, [par]]);

    const diag = await arbFix(undefined, { on: true, devs: ["phone"] });
    const origW = diag.store.updateDeviceState.bind(diag.store);
    vi.spyOn(diag.store, "updateDeviceState").mockImplementation((id, s) => {
      if (s.lastSuccessAt !== undefined || s.lastErrorAt !== undefined) throw new Error("diag unavailable");
      return origW(id, s);
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mo(await diag.fire("recv"), { status: "delivered", deliveredCount: 1 });
    diag.relay.send.mockResolvedValue({ ok: false, reason: "RelayRequestTimeout", uncertain: true });
    mo(await diag.fire("unconf"), { status: "unknown", unknownCount: 1 });
    eq([diag.modes(), warn.mock.calls.length], [[par, par], 2]);

    const pr = await arbFix(undefined, { preview: "full" });
    const dsp = vi.spyOn(pr.coord, "dispatchAlert");
    const live = { activeTools: [], busy: false, queuedCount: 0 };
    const tool = { id: 10, role: "assistant" as const, text: "Rec", toolCalls: [{ name: "kulo_health_write",
      id: "c", argsSummary: "" }] };
    pr.events.onTopics([{ id: "root", title: "Health", conversationId: 1, createdAt: pr.clock.now,
      updatedAt: pr.clock.now }]);
    pr.events.onTopicView("root", [tool], live);
    pr.events.onNotification({ id: "priv-1", kind: "assistant_alert", topicId: "root",
      summary: "Value 55.6", createdAt: pr.clock.now });
    pr.events.onTopicView("root", [tool, { id: 11, role: "user", text: "Review the build" }], live);
    pr.events.onNotification({ id: "pub-2", kind: "reply_completed", topicId: "root",
      summary: "Build completed", createdAt: pr.clock.now });
    await Promise.all(dsp.mock.results.map((r) => r.value));
    const bodies = pr.request.mock.calls.map(([r]) => JSON.parse(r.body));
    eq(bodies.filter((b) => b.event === "assistant_alert").map((b) => b.contentPreview),
      ["none", "none"]);
    no(bodies, "55.6");
    eq(bodies.filter((b) => b.event === "reply_completed").map((b) => b.body),
      ["Build completed", "Build completed"]);
    is(pr.privacy.isTopicPrivate("root"), false);

    const rs = await arbFix();
    rs.presence.report("phone", { presence: "foreground" });
    const ongoing = mkTk("older-task", "running", rs.clock.now);
    rs.events.onTicketDelta({ upsert: [ongoing], removed: [] });
    rs.events.onTopics([{ id: "measurements", title: "hr_recovery_1m_bpm", conversationId: 2,
      createdAt: rs.clock.now, updatedAt: rs.clock.now }]);
    rs.events.onTopicView("root", [{ id: 1, role: "assistant", text: "", toolCalls: [{ name: "kulo_health_write",
      id: "h", argsSummary: "" }] }], live);
    rs.events.onTicketDelta({ upsert: [{ ...ongoing, status: "blocked" }, { ...ongoing,
      id: "previous-turn" }], removed: [] });
    rs.events.onTopicView("root", [{ id: 2, role: "user", text: "Review the release" }], live);
    const restored = new PushPrivacyTracker({ stateDir: rs.stateDir });
    eq([restored.isTopicPrivate("measurements"), restored.isTicketPrivate("previous-turn"),
      restored.isTicketPrivate("older-task"), restored.isTopicPrivate("root")], [true,
      true, false, false]);
    times(rs.request, 0);
  });

  it.each(["offline", "foreground", "read", "handover", "expired"] as const)("rechecks once after definitive failure when %s",
    async (state) => {
    const h = await arbFix(undefined, { on: true, devs: ["phone"] });
    const rec = h.hold();
    const send = h.fire("retry");
    await rec.sent;
    if (state === "foreground") h.presence.report("phone", { presence: "foreground" });
    if (state === "read") h.presence.report("phone", { topicReadAt: { build: h.clock.now } });
    if (state === "handover") h.setHandover();
    if (state === "expired") h.clock.now += 300_001;
    rec.resolve({ ok: false, status: 403, reason: "RelayRejected" });
    mo(await send, { status: "all_failed", attemptedCount: 1, failedCount: 1 });
    eq(h.modes(), state === "offline" ? [par, fbk] : [par]);
  });

  it.each(["all pending", "already delivered", "already unknown", "became foreground",
    "became read", "closed"] as const)(
    "handles fallback deadline (%s) and late final failure", async (state) => {
      const twoDevs = state === "already delivered" || state === "already unknown";
      const h = await arbFix(25, { on: true, devs: twoDevs ? ["phone", "tablet"] : ["phone"] });
      const [started, last] = [createDeferred(), createDeferred<ApnsRelaySendResult>()];
      h.relay.send.mockImplementation((inp) => (inp.request.relayToken === mkGrant("phone").relayToken ? (started.resolve(), last.promise)
        : Promise.resolve(state === "already delivered" ? okSend : { ok: false,
          reason: "RelayConnectionClosed", uncertain: true })));
      vi.useFakeTimers();
      const send = h.fire("slow");
      await started.promise;
      await vi.advanceTimersByTimeAsync(24);
      eq(h.modes(), [par]);
      if (state === "became foreground") h.presence.report("phone", { presence: "foreground" });
      if (state === "became read") h.presence.report("phone", { topicReadAt: { build: h.clock.now } });
      if (state === "closed") h.coord.close();
      await vi.advanceTimersByTimeAsync(1);
      const exp = state === "all pending" ? [par, fbk] : [par];
      eq(h.modes(), exp);
      last.resolve({ ok: false, status: 503, reason: "RelayRejected" });
      await send;
      eq(h.modes(), exp);
      if (state === "closed") times(h.unsubscribe, 1);
    },
  );

  it("publishes task transitions and proactive topics once and keeps read hints native", async () => {
    const h = await arbFix(undefined, { on: true, devs: ["phone", "watch"] });
    await h.reg("tablet", relReg("tablet", { environment: "production" }));
    const dsp = vi.spyOn(h.coord, "dispatchAlert");
    const topic = { id: "initiative", origin: "proactive" as const, title: "Check in",
      conversationId: 9, createdAt: h.clock.now, updatedAt: h.clock.now };
    h.events.onTopics([topic]);
    h.events.onTopics([topic]);
    const tk = mkTk("ship".repeat(24), "blocked", h.clock.now);
    h.events.onTicketDelta({ upsert: [tk], removed: [] });
    await Promise.all(dsp.mock.results.map((r) => r.value));
    await h.ok("phone", "live-activity", "POST", { ticketId: tk.id, activityId: "ind",
      pushToken: apnsTok(18), environment: "sandbox" });
    h.events.onTicketDelta({ upsert: [{ ...tk, status: "running", updatedAt: ++h.clock.now }], removed: [] });
    h.events.onTicketDelta({ upsert: [{ ...tk, status: "blocked", updatedAt: ++h.clock.now }], removed: [] });
    await Promise.all(dsp.mock.results.map((r) => r.value));
    h.events.onTicketDelta({ upsert: [{ ...tk, status: "failed", updatedAt: ++h.clock.now }], removed: [] });
    await Promise.all(dsp.mock.results.map((r) => r.value));
    const rep = h.presence.report("phone", { topicReadAt: { initiative: h.clock.now } });
    await h.runtime.onTopicsRead("phone", rep.advancedTopicIds);
    const cats = ["proactive_topic", "ticket_attention", "ticket_attention", "ticket_failed"];
    eq([dsp.mock.calls.map(([i]) => i.category), h.request.mock.calls.map(([r]) => JSON.parse(r.body).event)], [cats, cats]);
    const k = mkKey("tablet");
    const blk = blindId("blocked", tk.id, k);
    const tabIds = h.wires().filter((w) => w.pushType === "e2ee_alert" && w.relayToken === mkGrant("tablet").relayToken).map((w) => w.collapseIdHash).sort();
    eq(tabIds, [blindId("hub", "proactive." + topic.id, k), blk, blk, blindId("hub",
      `failed.${tk.id}.${h.clock.now}`, k)].sort());
    is(h.wires().some((w) => w.pushType === "e2ee_background" && w.relayToken === mkGrant("watch").relayToken), true);
  });
});

function connStores(vault: LocalConnectionVault) {
  const stateDir = path.dirname(vault.filePath);
  const connections = new KuloConnections({ stateDir, vault });
  registerCleanup(() => connections.closeAsync());
  return { connections, providers: new SecureCredentialStore({ vault, legacyPath: path.join(stateDir,
    "credentials.json") }) };
}
async function pairedRt(stateDir: string, localVault: ApnsRuntimeOptions["connectionManager"]["localVault"], relayStore?: ApnsRelayStore) {
  const f = await nativeFix({ stateDir, localVault, relayStore, extraMobs: [devId, retId] });
  const device = { apnsToken: randomBytes(32).toString("hex"), bundleId: "io.kulo.app",
    environment: "sandbox" as const };
  return { ...f, device };
}
const provThrows = (p: SecureCredentialStore, err: { code: string }, key = "kulo-gateway", withInit = false) =>
  each([...(withInit ? [() => p.initialize()] : []), () => p.read(key), () => p.list(),
    () => p.secrets()], (op) => rej(op(), err));

describe("vault transitions, optional push startup, and secret redaction", () => {
  it.each([false, true])("collects orphaned key from deferred locked unpair (reRegister=%s)",
    async (reReg) => {
    const { stateDir, vault, liveVault: lv, lock, unlock } = vaultFix();
    const { runtime, store, device } = await pairedRt(stateDir, lv);
    await store.saveConfig({ pushRelayEnabled: true });
    const [k, rk] = [randKey(), randKey("tablet")];
    await store.registerDevice(retId, { ...device, apnsToken: randomBytes(32).toString("hex"), e2ee: rk }, v2);
    await store.registerDevice(devId, { ...device, e2ee: k, tokenGeneration: 1 }, v2);
    await store.registerDevice(devId, { ...device, tokenGeneration: 2 }, v2);
    const rows = () => readJson(stateDir, devFile).devices;
    const enc = fs.readFileSync(vault.filePath);
    lock();
    await rej(store.removeDevice(devId), { code: "connection_vault_locked" });
    is(rows()[devId].e2ee.kid, k.kid);
    const rmKey = store.relayStore.deleteDeviceKey.bind(store.relayStore);
    vi.spyOn(store.relayStore, "deleteDeviceKey").mockImplementationOnce((id) => (is(rows()[id],
      undefined), rmKey(id)));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await runtime.onDeviceRemoved(devId);
    eq([rows()[devId], store.getDevice(devId), warn.mock.calls], [undefined,
      undefined, [["APNs device key cleanup deferred until vault unlock."]]]);
    is(fs.readFileSync(vault.filePath).equals(enc), true);
    expect(await vault.storedRefs()).toContain(devRef);
    const rep = { ...device, apnsToken: randomBytes(32).toString("hex") };
    if (reReg) await store.registerDevice(devId, rep, v2);
    unlock();
    await runtime.reloadFromDisk();
    eq([await vault.get(devRef), await vault.get(apnsDeviceVaultRef(retId)),
      store.getDevice(devId)?.apnsToken], [undefined, storedKey(rk), reReg ? rep.apnsToken : undefined]);
    if (reReg) await expect(store.registerDevice(devId, { ...rep, e2ee: randKey("new-kid",
      1) }, v2)).resolves.toMatchObject({ e2eeStatus: "ready" });
  });

  it.each(["grantGeneration", "relayToken", "expiresAt"] as const)("clears stale delivery state when relay %s changes",
    async (field) => {
    const vf = vaultFix();
    const { store, device } = await pairedRt(vf.stateDir, vf.vault);
    const rt = () => "kpr1.test." + randomBytes(32).toString("base64url");
    const g = { relayToken: rt(), grantGeneration: 1, expiresAt: Date.now() + dayMs,
      origin: store.relayStore.relayOrigin };
    const renewed = { ...g, [field]: { grantGeneration: 2, relayToken: rt(),
      expiresAt: g.expiresAt + dayMs }[field] };
    const reg = (pushRelay: typeof g) => store.registerDevice(devId, { ...device, pushRelay }, v2);
    const init = await reg(g);
    const fail = { pendingBadgeCount: 7, consecutiveBadTokenErrors: 1, badTokenRoute: "pushRelay" as const,
      lastErrorCode: "BadDeviceToken", lastErrorAt: 100 };
    store.updateDeviceState(devId, fail);
    await reg(g);
    await store.reloadFromDisk();
    mo(store.getDeviceState(devId), fail);
    is((await reg(renewed)).tokenGeneration, init.tokenGeneration);
    is(await store.clearDevicePushRelay(devId, g.relayToken, renewed.expiresAt,
      { expectedGrant: g, receiptState: { lastErrorCode: "Unregistered" } }), false);
    const chk = () => {
      const s = store.getDeviceState(devId);
      mo(s, { pendingBadgeCount: 7, consecutiveBadTokenErrors: 0 });
      eq([s.lastErrorAt, s.lastErrorCode, s.badTokenRoute, store.getDevice(devId)?.pushRelay],
        [undefined, undefined, undefined, renewed]);
    };
    chk();
    const cache = fs.readFileSync(path.join(vf.stateDir, "cache", "apns-runtime-state.json"), "utf8");
    no(cache, "BadDeviceToken");
    no(cache, renewed.relayToken);
    await store.reloadFromDisk();
    chk();
  });

  it.each(["shared", "injected"])("reloads %s relay keys on owner GET after vault error and handles explicit reset/legacy config",
    async (mode) => {
    const { stateDir, liveVault: lv, lock, unlock } = vaultFix();
    const inj = mode === "injected";
    const dv = vaultFix(path.join(stateDir, "direct")).vault;
    const direct = inj ? { ready: dv.ready.bind(dv), get: dv.get.bind(dv), set: dv.set.bind(dv),
      delete: dv.delete.bind(dv) } : lv;
    const rs = inj ? new ApnsRelayStore({ stateDir, connectionManager: { localVault: lv,
      rememberSecrets: vi.fn() } }) : undefined;
    const f = await pairedRt(stateDir, direct, rs);
    const k = randKey();
    await f.store.registerDevice(devId, { ...f.device, e2ee: k }, v2);
    lock();
    await rej(f.store.registerDevice(devId, { ...f.device, e2ee: randKey("r",
      2) }, v2), { code: "connection_vault_locked" });
    mo(f.store.getConfigView(true), { vaultAvailable: false, vaultError: "connection_vault_locked",
      registeredDevices: [{ deviceId: devId, e2eeStatus: "locked" }] });
    unlock();
    const reload = vi.spyOn(f.runtime, "reloadFromDisk");
    mo(await f.ok("host", "config"), { vaultAvailable: true, registeredDevices: [expect.objectContaining({ deviceId: devId,
      e2eeStatus: "ready", e2eeKeyId: k.kid })] });
    times(reload, 1);
    if (inj) return;

    const r2 = vaultFix();
    const pr = await pairedRt(r2.stateDir, r2.liveVault);
    await pr.store.registerDevice(devId, { ...pr.device, e2ee: randKey() }, v2);
    r2.lock();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await pr.store.removeDevice(devId, { allowDeferredVaultCleanup: true });
    r2.unlock();
    const next = randKey("rep", 1);
    await rej(pr.store.registerDevice(devId, { ...pr.device, e2ee: next }, v2),
      { code: "e2ee_key_conflict" });
    await expect(pr.store.registerDevice(devId, { ...pr.device, e2ee: next,
      resetE2ee: true }, v2)).resolves.toMatchObject({ e2eeStatus: "ready", e2ee: { kid: next.kid } });
    await pr.store.reloadFromDisk();
    eq(await r2.vault.get(devRef), storedKey(next));

    const lDir = useTempDir("kulo-push-leg-");
    writeJson(lDir, "apns-config.json", {
      version: 1, enabled: true, keyId: "A123456789", teamId: "B123456789", bundleId: "io.kulo.app",
      keyScope: "both", contentPreview: "full", keyFingerprint: "0123456789ab",
        proxyUrl: "https://proxy.example.test", hasProxyAuth: false, updatedAt: 1000,
    });
    stubEnv({ KULO_APNS_KEY_ID: "A123456789", KULO_APNS_TEAM_ID: "B123456789",
      KULO_APNS_PRIVATE_KEY_PEM: "ignored" });
    const lRt = await pairedRt(lDir, vaultFix(lDir).vault);
    mo(lRt.store.getConfigView(true), { contentPreview: "full", pushRelayEnabled: true,
      vaultAvailable: true });
    await lRt.store.saveConfig({ pushRelayEnabled: true, contentPreview: "none" });
    const rew = readJson(lDir, "apns-config.json");
    mo(rew, { version: 1, contentPreview: "none" });
    eq(["keyId" in rew, "proxyUrl" in rew], [false, false]);
  });

  it("validates optional push refs, locked startup tolerance/fail-closed rules, archived redaction, and vault secret redaction", async () => {
    ["apns:auth-key", devRef, "apns:device:watch", "apns:device:", chRef, "push-channel:",
      "push-channel:webhook-1"].forEach((r) => is(isOptionalPushVaultRef(r), true, r));
    [
      "", "apns", "apns:auth-key-backup", "apns:device", "push-channel",
      "push-channels:one", "health:one", "provider:one", "durable-secret:one", "connection:one",
    ].forEach((r) => is(isOptionalPushVaultRef(r), false, r));
    const apiCred = () => makeApiKeyCred(randomUUID());

    await each([[devRef], [chRef], [devRef, chRef]], async (refs) => {
      const vf = vaultFix();
      await each(refs, (r) => vf.vault.set(r, r === devRef ? storedKey(randKey()) : { tokenSecret: randomUUID() }));
      const before = fs.readFileSync(vf.vault.filePath);
      vf.keyStore.locked = true;
      const { connections, providers } = connStores(vf.reopen());
      await connections.initialize();
      await providers.initialize();
      eq([await providers.read("p"), await providers.list(), await providers.secrets()],
        [undefined, [], []]);
      const [cred, upd] = [apiCred(), vi.fn(async () => cred)];
      await rej(providers.modify("p", upd), { code: "connection_vault_locked" });
      await rej(providers.delete("p"), { code: "connection_vault_locked" });
      eq([upd.mock.calls.length, fs.readFileSync(vf.vault.filePath).equals(before)], [0, true]);
      vf.keyStore.locked = false;
      await providers.modify("p", upd);
      eq(await providers.read("p"), cred);
      expect(await providers.secrets()).toContain(cred.key);
      await providers.delete("p");
      eq(await vf.vault.refs(), refs);
    });

    await each(["connection_vault_locked", "connection_vault_unavailable", "connection_vault_key_missing"] as const,
      async (code) => {
      const vf = vaultFix();
      await vf.vault.set("apns:auth-key", { privateKey: randomUUID() });
      vf.keyStore.errorCode = code;
      const { providers } = connStores(vf.reopen());
      eq([await providers.read("kulo-gateway"), await providers.list(), await providers.secrets()],
        [undefined, [], []]);
      await rej(providers.modify("kulo-gateway", async () => apiCred()), { code });
      await rej(providers.delete("kulo-gateway"), { code });
      vf.keyStore.errorCode = undefined;
      await connStores(vf.reopen()).providers.modify("fix-prov", async () => apiCred());
      vf.keyStore.errorCode = code;
      await provThrows(providers, { code });
      vf.keyStore.errorCode = undefined;
      is((await providers.read("fix-prov"))?.type, "api_key");
    });

    await each(["connection_vault_corrupt", "connection_vault_io", "connection_vault_busy"] as const,
      async (code) => {
      const vf = vaultFix();
      await vf.vault.set("apns:auth-key", { privateKey: randomUUID() });
      vf.keyStore.errorCode = code;
      await provThrows(connStores(vf.reopen()).providers, { code });
    });

    const [arch, archived] = [vaultFix(), randomUUID()];
    writeJson(arch.stateDir, "credentials.json.12.123.tmp", { old: { type: "api_key", key: archived } });
    const ap = connStores(arch.vault).providers;
    await ap.initialize();
    await arch.vault.replaceAllEntries([{ ref: "apns:auth-key", fields: { privateKey: randomUUID() } }]);
    vi.spyOn(arch.vault, "entries").mockRejectedValueOnce(new ConnectionVaultError("connection_vault_locked"));
    eq(await ap.secrets(), [archived]);

    await each([
      [devRef, "provider"], [devRef, "durable"], [devRef, "malformed"], ["apns:auth-key",
        "durable"], ["apns:auth-key", "malformed"],
    ] as const, async ([ref, kind]) => {
      const vf = vaultFix();
      await vf.vault.set(ref, ref === devRef ? storedKey(randKey()) : { privateKey: randomUUID() });
      if (kind === "provider") await connStores(vf.vault).providers.modify("tp", async () => apiCred());
      else if (kind === "durable") await vf.vault.set("durable-secret:another", { value: randomUUID() });
      else {
        const doc = JSON.parse(fs.readFileSync(vf.vault.filePath, "utf8"));
        delete doc.entries[ref].tag;
        fs.writeFileSync(vf.vault.filePath, JSON.stringify(doc));
      }
      const bytes = fs.readFileSync(vf.vault.filePath);
      vf.keyStore.locked = true;
      const { connections, providers } = connStores(vf.reopen());
      await rej(connections.initialize(), { code: "connection_vault_unavailable", status: 503 });
      await provThrows(providers, { code: kind === "malformed" ? "connection_vault_corrupt" : "connection_vault_locked" }, "tp", true);
      is(fs.readFileSync(vf.vault.filePath).equals(bytes), true);
    });

    const rf = vaultFix();
    const mkSec = (names: string[]) => Object.fromEntries(names.map((n) => [n, randomUUID()]));
    const dSec = mkSec(["pushKey", "pushKeySecret", "push_key", "push-key-secret"]);
    const cSec = mkSec([
      "deviceKey", "deviceKeySecret", "device_key", "device-key-secret", "barkEncryptKey",
        "barkEncryptKeySecret", "bark_encrypt_key", "bark-encrypt-key-secret",
      "basicPassword", "basicPasswordSecret", "basic_password", "basic-password-secret",
        "signingSecret", "signing_secret", "signing-secret",
      "authHeader", "authHeaderSecret", "auth_header", "auth-header-secret",
        "tokenSecret", "token_secret", "token-secret",
    ]);
    await rf.vault.set(devRef, { ...dSec, kid: "phone-metadata", keyVersion: "12345" });
    await rf.vault.set(chRef, { ...cSec, basicUser: "public-username", endpointUrlSecret: "https://api.day.app" });
    await rf.vault.set("push-channel:bare-ntfy", { endpoint_url_secret: "https://ntfy.sh" });
    const urls = [
      ["endpointUrlSecret", "https://example.invalid/private-topic"],
      ["endpoint_url_secret", "https://example.invalid?chosen=synthetic"],
      ["endpoint-url-secret", "https://receiver:synthetic@example.invalid"],
    ] as const;
    await each(urls, ([k, u], i) => rf.vault.set("push-channel:u-" + i, { [k]: u }));
    const { connections } = connStores(rf.reopen());
    await connections.initialize();
    [...Object.values(dSec), ...Object.values(cSec), ...urls.map(([, u]) => u)].forEach((v) => {
      is(connections.containsKnownSecret(v), true);
      no(connections.redact("text " + v), v);
    });
    const pub = "https://api.day.app https://ntfy.sh https://example.invalid phone-metadata 12345 public-username";
    eq([connections.containsKnownSecret(pub), connections.redact(pub)], [false, pub]);
  });
});

function simPreV2() {
  const sup = new Set([...SUPPORTED_STANDBY_SYNC_CAPABILITIES].filter((c) => c !== "push-v2"));
  return vi.spyOn(SUPPORTED_STANDBY_SYNC_CAPABILITIES, "has").mockImplementation((c) => sup.has(c));
}

describe("push snapshot inventory, encrypted replication, standby promotion, and trusted worker guards", () => {
  it("computes snapshot capabilities, rejects pre-push-v2 staging/symlinks, clears stale files, and guards trusted workers", () => {
    const root = useTempDir("kulo-push-inv-");
    const file = path.join(root, devFile);
    const inv = { sqlite: [], files: [{ path: devFile }] };
    [1, 2].forEach((version) => {
      writeJson(root, devFile, { devices: {}, version });
      is(readApnsDevicesVersion(file), version);
      const exp = [CLUSTER_APNS_HEALTH_CAPABILITY, ...(version === 2 ? ["push-v2"] : [])];
      eq(requiredSnapshotCapabilities({ ...inv, apnsDevicesVersion: version }), exp);
      eq(requiredSnapshotCapabilities({ ...inv, readApnsDevicesVersion: () => version }), exp);
      eq(requiredSnapshotCapabilities({ ...inv, filesDir: root }), exp);
      is(manifestEnvelopeResource(inv), APNS_HEALTH_MANIFEST_RESOURCE);
    });
    eq([requiredSnapshotCapabilities({ sqlite: [], files: [], filesDir: root }),
      manifestEnvelopeResource({ sqlite: [], files: [] }),
      [CLUSTER_PUSH_V2_CAPABILITY, APNS_HEALTH_MANIFEST_RESOURCE, PUSH_V2_SYNC_CAPABILITY],
        [...CLUSTER_PUSH_FILES].sort()],
      [[], "manifest", ["push-v2", "manifest:apns-health-v1", "push-v2"], ["apns-config.json",
        devFile, ...v2Files].sort()]);

    const [fullInv, reader] = [{ ...inv, filesDir: root }, vi.fn(() => 1)];
    expect(requiredSnapshotCapabilities({ ...fullInv, apnsDevicesVersion: 2,
      readApnsDevicesVersion: reader })).toContain("push-v2");
    times(reader, 0);
    expect(requiredSnapshotCapabilities({ ...fullInv, readApnsDevicesVersion: reader })).not.toContain("push-v2");
    expect(requiredSnapshotCapabilities({ ...fullInv, readApnsDevicesVersion: () => undefined })).toContain("push-v2");
    [{}, { version: "2" }, { version: 1.5 }].forEach((v) => {
      writeJson(root, devFile, v);
      expect(requiredSnapshotCapabilities(fullInv)).not.toContain("push-v2");
    });
    fs.writeFileSync(file, "{");
    is(readApnsDevicesVersion(file), undefined);
    fs.unlinkSync(file);
    is(readApnsDevicesVersion(file), undefined);
    writeJson(root, "other.json", { version: 2 });
    fs.symlinkSync(path.join(root, "other.json"), file);
    is(readApnsDevicesVersion(file), undefined);
    fs.unlinkSync(file);

    const spy = simPreV2();
    v2Files.forEach((n) => {
      writeJson(root, n, { version: 1 });
      thr(() => verifyStagedManifestBuiltinMemory(root, {}), "当前备用主机不支持同步能力：push-v2");
      fs.unlinkSync(path.join(root, n));
    });
    spy.mockRestore();

    [...CLUSTER_PUSH_FILES, pushCache, "cache/keep.json"].forEach((n) => writeJson(root, n, {}));
    clearStalePromotionFiles(root);
    CLUSTER_PUSH_FILES.forEach((n) => is(fs.existsSync(path.join(root, n)), false));
    eq(fs.readdirSync(path.join(root, "cache")), ["keep.json"]);

    const st = { rootDir: root, activeStreams: [], computerCapabilities: [] };
    [true, false, undefined].forEach((warm) =>
      eq(buildPiEnvRegistration({ envId: "a", warmStandbyCapable: warm }, st).capabilities?.filter((c) => c === PUSH_V2_SYNC_CAPABILITY),
        warm ? ["push-v2"] : []));
    expect(buildPiEnvRegistration({ envId: "a", capabilities: ["push-v2"] },
      st).capabilities).not.toContain("push-v2");

    const prot = buildCoreStateProtectedPaths({ stateDir: root });
    [...v2Files, pushCache].forEach((rel) => {
      const target = path.join(root, rel);
      expect(KULO_CORE_STATE_SENSITIVE_NAMES).toContain(rel);
      expect(prot).toContain(target);
      thr(() => createTrustedWorkerSession({ workspaceDir: target, controlRoot: path.join(root,
        "control"), coreProtectedPaths: prot }), /protected Kulo core state path/);
      is(fs.existsSync(target), false);
    });
  });

  it.each([
    { file: "apns-config.json", version: 1, needs: false },
    { file: devFile, version: 1, needs: false },
    { file: devFile, version: 2, needs: true },
    ...v2Files.map((file) => ({ file, version: 1, needs: true })),
  ])("negotiates $file v$version with pre-push-v2 standby", async ({ file, version, needs }) => {
    const { primary, pKeys, standby, sKeys, service, peer, requests, cHubId } = await replFix();
    writeJson(primary.hubStateDir, file, file === devFile ? { version, tokenGeneration: 0,
      devices: {} } : { version });
    const pub = await service.flushNow();
    const nonce = randomUUID();
    const envelope = await service.serveManifest("standby", nonce);
    const open = (resId: string) => verifyAndDecryptClusterEnvelope({
      envelope, expectedHubId: cHubId, expectedMinEpoch: 1, expectedRequestNonce: nonce,
        expectedTargetNodeId: "standby",
      expectedSenderIdentityPublicKey: pKeys.ed25519PublicKey, recipientX25519PrivateDerB64: sKeys.x25519PrivateDerB64,
        expectedResourceId: resId,
    });
    const manifest = JSON.parse(open(APNS_HEALTH_MANIFEST_RESOURCE).toString("utf8"));
    eq(manifest, pub);
    thr(() => open("manifest:push-v2"));
    eq(manifest.requiredCapabilities, [CLUSTER_APNS_HEALTH_CAPABILITY, ...(needs ? ["push-v2"] : [])]);
    simPreV2();
    if (needs) {
      is(await peer.triggerSync(), null);
      mo(peer.status, { state: "error", error: expect.stringContaining("push-v2"), syncedGeneration: 0 });
      eq([requests, fs.existsSync(path.join(standby.standbyDir, "staging")),
        fs.existsSync(peer.replicaDir)], [["/api/cluster/sync/manifest"], false, false]);
    } else {
      is((await peer.syncForHandover(pub.generation)).generation, pub.generation);
      eq(fs.readFileSync(path.join(peer.replicaDir, file)), fs.readFileSync(path.join(primary.hubStateDir, file)));
    }
  });

  it("rejects mismatched staged v2 bytes, excludes overlapping identity push files, and re-encrypts vault across promotion", async () => {
    const m = await replFix();
    const spy = simPreV2();
    writeJson(m.primary.hubStateDir, devFile, { version: 1, tokenGeneration: 1, devices: {} });
    const st = await m.peer.syncForHandover((await m.service.flushNow()).generation);
    const repDev = path.join(m.peer.replicaDir, devFile);
    const before = fs.readFileSync(repDev);
    writeJson(m.primary.hubStateDir, devFile, { version: 2, tokenGeneration: 2, devices: {} });
    const next = await m.service.flushNow();
    expect(next.requiredCapabilities).toContain("push-v2");
    next.requiredCapabilities = [CLUSTER_APNS_HEALTH_CAPABILITY];
    m.requests.length = 0;
    is(await m.peer.triggerSync(), null);
    expect(m.requests).toContain("/api/cluster/sync/file");
    mo(m.peer.status, { state: "error", error: expect.stringContaining("push-v2"),
      syncedGeneration: st.generation });
    eq([fs.readFileSync(repDev).equals(before), readReplicaState(m.peer.replicaDir),
      fs.readdirSync(path.join(m.standby.standbyDir, "staging"))], [true, st, []]);
    spy.mockRestore();
    vi.restoreAllMocks();

    const ov = await replFix({ overlapIdentity: true });
    CLUSTER_PUSH_FILES.forEach((file) => writeJson(ov.primary.hubStateDir, file, { version: 1 }));
    writeJson(ov.primary.hubStateDir, pushCache, { localFailure: true });
    fs.writeFileSync(path.join(ov.primary.hubStateDir, "SOUL.md"), "portable identity");
    const paths = (await ov.service.flushNow()).files.map((f) => f.path);
    expect(paths).toContain("identity/SOUL.md");
    CLUSTER_PUSH_FILES.forEach((f) => eq([paths.includes(f), paths.includes("identity/" + f)], [true, false]));
    is(paths.some((f) => f.includes("push-runtime-state.json")), false);
    vi.restoreAllMocks();

    const r = await replFix();
    const [src, dstDir] = [r.primary.hubStateDir, r.standby.hubStateDir];
    withSqliteDb(path.join(src, "kulo.sqlite"), (db) => db.exec("CREATE TABLE example(id INTEGER PRIMARY KEY)"));
    writeJson(src, "devices.json", {
      version: 1, enabled: true, hubId: r.cHubId, localNodeId: "primary", primaryNodeId: "primary", clusterEpoch: 1,
      devices: [{ id: "primary", keys: r.pKeys }, { id: "standby", keys: r.sKeys }].map(({ id, keys }) => ({
        id, name: id, kind: "reverse-ws", rootDir: "", pairedAt: 1, standby: true,
        envToken: randomUUID(), clientToken: randomUUID(), syncToken: id === "standby" ? r.syncTok : randomUUID(),
        identityPublicKey: keys.ed25519PublicKey, standbyPublicKey: keys.x25519PublicKey,
      })),
    });
    writeJson(src, "apns-config.json", { version: 1, enabled: false, keyScope: "both",
      bundleId: "io.kulo.app", contentPreview: "title" });
    writeJson(src, "push-privacy-state.json", { version: 1, privateTopicIds: ["private-topic"],
      privateTicketIds: [] });
    writeJson(src, "push-channels.json", { version: 1, channels: [{ id: "paired-channel",
      type: "ntfy", endpointSummary: "https://notify.example" }] });
    writeJson(src, pushCache, { localFailure: true });
    const ch = { endpointUrlSecret: "https://notify.example/" + randomUUID(), tokenSecret: randomUUID() };
    await r.pVault.set(chRef, ch);
    r.service.markDirty("vault");
    const { store } = relayFix(r.pVault, { onPersist: ({ vaultChanged }) => r.service.markDirty(vaultChanged ? "vault" : "files") });
    await store.ready;
    const initRev = r.service.currentVaultRevision;
    await store.setEnabled(true);
    is(r.service.currentVaultRevision, initRev);
    const tok = randomBytes(32).toString("hex");
    const regKey = async (k: MobilePushE2eeRegistration) => {
      await store.saveDevicePushKey(devId, k);
      writeJson(src, devFile, {
        version: 2, tokenGeneration: 1,
        devices: {
          [devId]: {
            deviceId: devId, apnsToken: tok, environment: "sandbox", bundleId: "io.kulo.app",
            tokenGeneration: 1, updatedAt: 1, locale: "en", liveActivities: {},
              e2ee: { alg: "A256GCM", ...store.getDeviceE2eeMetadata(devId) },
          },
        },
      });
    };
    const k1 = randKey();
    await regKey(k1);
    const pub = await r.service.flushNow();
    eq([pub.vaultRevision, pub.vaultCount], [initRev + 1, 2]);
    expect(pub.requiredCapabilities).toContain("push-v2");
    await r.peer.syncForHandover(pub.generation);
    CLUSTER_PUSH_FILES.forEach((f) => eq(fs.readFileSync(path.join(r.peer.replicaDir,
      f)), fs.readFileSync(path.join(src, f))));
    is(fs.existsSync(path.join(r.peer.replicaDir, pushCache)), false);
    eq([await r.repVault().get(devRef), await r.repVault().get(chRef)], [storedKey(k1), ch]);
    is(fs.readFileSync(r.repVault().filePath).equals(fs.readFileSync(r.pVault.filePath)), false);

    r.requests.length = 0;
    const k2 = randKey("new-kid", 2);
    await regKey(k2);
    fs.unlinkSync(path.join(src, "push-privacy-state.json"));
    const latest = await r.service.flushNow();
    is(latest.vaultRevision, pub.vaultRevision + 1);
    await r.peer.syncForHandover(latest.generation);
    expect(r.requests).toContain("/api/cluster/sync/vault");
    eq(await r.repVault().get(devRef), storedKey(k2));
    await r.peer.stop();
    [...CLUSTER_PUSH_FILES, pushCache, "cache/other-feature.json"].forEach((n) => writeJson(dstDir,
      n, { hostLocal: true }));
    await applyReplicaForPromotion(r.standby, { nodeId: "standby", targetEpoch: 2,
      reason: "handover", primaryIdentityPublicKey: r.pKeys.ed25519PublicKey, keyStore: r.sKs });
    CLUSTER_PUSH_FILES.filter((f) => f !== "push-privacy-state.json").forEach((n) => eq(fs.readFileSync(path.join(dstDir,
      n)), fs.readFileSync(path.join(src, n))));
    eq([fs.existsSync(path.join(dstDir, "push-privacy-state.json")), fs.existsSync(path.join(dstDir,
      pushCache)), readJson(dstDir, "cache/other-feature.json")], [false, false, { hostLocal: true }]);
    const promVault = new LocalConnectionVault({ stateDir: dstDir, keyStore: r.sKs });
    eq(await promVault.get(chRef), ch);
    const prom = relayFix(promVault).store;
    await prom.ready;
    eq([prom.enabled, prom.getDevicePushKey(devId)?.pushKeyB64Url], [true, k2.pushKeyB64Url]);
  });
});
