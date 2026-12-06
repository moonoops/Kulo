import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  RecoveryManager, createReleaseManifest, readReleaseIdentity, readReleaseManifest,
  redactDiagnosticText, releaseIdentity, validateReleaseManifest, verifyRelease, writeReleaseManifest,
} from "../packages/recovery/src/index.js";
import { runRecoveryCli } from "../packages/recovery/src/bin.js";
import { acquireCustomizationOperationLock } from "../packages/recovery/src/customization-executions.js";
import { resolveDesktopDataDirectory } from "../packages/desktop/src/desktop-config.js";
import { DESKTOP_LOG_FILE_BYTES, writeDesktopLog } from "../packages/desktop/src/desktop-log.js";
import { DesktopStartupReady } from "../packages/desktop/src/startup-ready.js";
import { createBuildIdentity, prepareRuntimePayload, readUpdateTrustFile } from "../packages/desktop/scripts/package.mjs";
import { pruneInstallerBackups, recordInstallerBackup } from "../packages/desktop/scripts/installer-history.mjs";
import { resolveHubConfig } from "../packages/hub/src/config.js";
import { createDesktopCustomizationService } from "../packages/hub/src/customization-host.js";
import { createCustomizationSourceArchive } from "../packages/hub/src/customization-source.js";
import { createHubFixture } from "./helpers/hub-harness.js";
import {
  createDeferred, createGate, makeExecutable, readJson, registerCleanup,
  stubEnv, useTempDir, writeFile, writeJson, writeTree,
} from "./helpers/temp-env.js";

afterEach(() => vi.restoreAllMocks());

const j = path.join;
const [ex, ln, ch] = [fs.existsSync, fs.symlinkSync, fs.chmodSync];
const md = (p: string) => fs.mkdirSync(p, { recursive: true });
const td = (p = "kulo-rec-") => useTempDir(p);
const rf = (p: string) => fs.readFileSync(p, "utf8");
const perm = (p: string) => fs.statSync(p).mode & 0o777;
const rej = (p: unknown, m: string | RegExp) => expect(p).rejects.toThrow(m);
const rejCode = (p: unknown, code: string) => expect(p).rejects.toMatchObject({ code });
const idsOf = (rs: Array<{ id: string }>) => rs.map((r) => r.id);
const edPub = () => generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString();
const cli = (...args: string[]) => runRecoveryCli([...args, "--json"]);
const mkMgr = (dataDir: string, opts: ConstructorParameters<typeof RecoveryManager>[1] = {}) =>
  new RecoveryManager(dataDir, { shellVersion: "test-shell", isProcessAlive: () => false, ...opts });
const mkMan = (root: string, version: string, o: Partial<Parameters<typeof createReleaseManifest>[1]> = {}) =>
  createReleaseManifest(root, { version, kind: "custom", shellVersion: "test-shell", ...o });

type PlOpts = Partial<Parameters<typeof createReleaseManifest>[1]> & { sourceArchive?: string };
type Pl = Awaited<ReturnType<typeof mkPayload>>;
const fileBytes = (...ps: Pl[]) => ps.flatMap((p) => p.manifest.files).reduce((s, e) => s + e.size, 0);

async function mkPayload(dir: string, version: string, text = version, opts: PlOpts = {}) {
  const root = j(dir, `p-${version}`);
  writeTree(root, {
    "dist/runtime.js": `export const version = ${JSON.stringify(text)};\n`,
    "web/dist/index.html": `<main>${text}</main>`,
    ...(opts.sourceArchive !== undefined ? { "kulo-source.json.gz": opts.sourceArchive } : {}),
  });
  const { sourceArchive: _a, ...mOpts } = opts;
  const manifest = await mkMan(root, version, { checks: ["fixture"], ...mOpts });
  writeReleaseManifest(root, manifest);
  return { root, manifest, id: manifest.id };
}

async function finishLaunch(mgr: RecoveryManager, attemptId: string, onReady?: () => void) {
  await mgr.markReady(attemptId);
  onReady?.();
  await mgr.markStopped(attemptId);
}

async function runCycle(mgr: RecoveryManager, onReady?: () => void) {
  const launch = await mgr.prepareLaunch();
  await finishLaunch(mgr, launch.attemptId, onReady);
  return launch;
}

async function stageAndRun(mgr: RecoveryManager, p: Pl, opts?: { expectedBaseId?: string }) {
  const stored = await mgr.stageRelease(p.root, p.manifest, { schedule: true, ...opts });
  await runCycle(mgr);
  return stored;
}

function recFx() {
  const dir = td();
  const dataDir = j(dir, "data");
  const mgr = mkMgr(dataDir);
  const pl = (v: string, t?: string, o?: PlOpts) => mkPayload(dir, v, t, o);
  const mk = (o?: ConstructorParameters<typeof RecoveryManager>[1]) => mkMgr(dataDir, o);
  const init = (p: Pl, m = mgr) => m.initializeBaseline(p.root, p.manifest);
  const stage = (p: Pl, o?: Parameters<RecoveryManager["stageRelease"]>[2], m = mgr) =>
    m.stageRelease(p.root, p.manifest, o);
  const sched = (p: Pl, o?: Parameters<RecoveryManager["stageRelease"]>[2], m = mgr) =>
    stage(p, { schedule: true, ...o }, m);
  const ship = async (v: string, o?: PlOpts, m = mgr) => stageAndRun(m, await pl(v, v, o));
  const insp = (m = mgr) => m.inspect();
  const cliDir = (cmd: string, ...a: string[]) => cli(cmd, "--data-dir", dataDir, ...a);
  return { dir, dataDir, cat: j(dataDir, "recovery/catalog.json"), mgr, pl, mk, init, stage, sched, ship, insp, cliDir };
}

async function initFx(ver = "v1", cycle = true, opts?: PlOpts) {
  const f = recFx();
  const base = await f.pl(ver, ver, opts);
  await f.init(base);
  if (cycle) await runCycle(f.mgr);
  return { ...f, base };
}

function writeStateVer(dataDir: string, version: number, preparedAt = 0) {
  const file = j(dataDir, "hub/state-version.json");
  const text = JSON.stringify({ version, preparedAt });
  writeFile(file, text);
  return { file, text };
}

describe("independent recovery manifests", () => {
  it("redacts secrets, binds identity, handles symlinks/order, executables, and tampering", async () => {
    expect(redactDiagnosticText('Authorization: Bearer sec-h\n{"apiKey":"sec-j","password":"sec-p"}')).not.toContain("sec-");
    expect(redactDiagnosticText(`sourceTreeHash=${"a".repeat(64)}`)).toContain("a".repeat(64));
    const f = recFx();
    const base = await f.pl("v1");
    const ident = readReleaseIdentity(base.root);
    expect([base.manifest.files.length, readReleaseManifest(base.root), ident, ident.entryFiles.length])
      .toEqual([2, base.manifest, releaseIdentity(base.manifest), 2]);
    expect(ident).not.toHaveProperty("files");
    await f.init(base);
    const linked = await f.pl("linked");
    writeFile(j(linked.root, "packages/tool/index.js"), "export const linked = true;\n");
    md(j(linked.root, "node_modules"));
    ln("../packages/tool", j(linked.root, "node_modules/tool"), "dir");
    ln("runtime.js", j(linked.root, "dist/runtime-link.js"), "file");
    const lm = await mkMan(linked.root, "linked");
    expect(lm.files.filter((e) => e.kind === "symlink")).toHaveLength(2);
    const reordered = JSON.parse(JSON.stringify(lm, (_k, v) =>
      v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).reverse()) : v));
    expect(validateReleaseManifest(reordered)).toEqual(lm);
    writeJson(j(linked.root, "kulo-release.json"), reordered);
    expect(readReleaseManifest(linked.root)).toEqual(lm);
    await verifyRelease(linked.root, reordered);
    const staged = await f.mgr.stageRelease(linked.root, lm, { schedule: true });
    expect([
      fs.readlinkSync(j(staged.root, "node_modules/tool")),
      fs.readlinkSync(j(staged.root, "dist/runtime-link.js")),
      rf(j(staged.root, "node_modules/tool/index.js")).includes("linked"),
    ]).toEqual(["../packages/tool", "runtime.js", true]);
    await verifyRelease(staged.root, lm);
    const bad = structuredClone(base.manifest);
    bad.files[0]!.path = "../private";
    expect(() => validateReleaseManifest(bad)).toThrow();
    writeFile(j(base.root, "dist/runtime.js"), "changed");
    await rej(verifyRelease(base.root, base.manifest), "不一致");
    ln(f.dataDir, j(base.root, "external"));
    await rej(mkMan(base.root, "v2"), "外部");
    fs.unlinkSync(j(base.root, "external"));
    writeFile(j(base.root, ".env"), "DO_NOT_EXPORT=private");
    await rej(mkMan(base.root, "v2"), "私有");
    const f2 = recFx();
    const p = await f2.pl("native");
    makeExecutable(p.root, "dist/helper");
    const m = await mkMan(p.root, "native", { sourceTreeHash: "a".repeat(64) });
    expect([m.files.find((e) => e.path === "dist/helper")?.executable, releaseIdentity(m).sourceTreeHash])
      .toEqual([true, "a".repeat(64)]);
    await f2.init(p);
    const stored = await f2.mgr.stageRelease(p.root, m);
    expect(perm(j(stored.root, "dist/helper")) & 0o111).not.toBe(0);
    ch(j(p.root, "dist/helper"), 0o644);
    await rej(verifyRelease(p.root, m), "不一致");
    await rej(f2.mk({ nodeMajor: m.nodeMajor + 1 }).schedule(stored.id), "不兼容");
  });
});

describe("transactional version switching, quotas, GC, and compatibility", () => {
  it("stages read-only releases, activates on launch, isolates failures, and updates baselines", async () => {
    const f = recFx();
    const v1 = await f.pl("v1");
    await f.mgr.initializeBaseline(v1.root, readReleaseIdentity(v1.root));
    await runCycle(f.mgr);
    const v2 = await f.pl("v2", "custom", { baseReleaseId: v1.id });
    const staged = await f.sched(v2, { expectedBaseId: v1.id });
    expect([staged.managed && staged.root !== v2.root, perm(j(staged.root, "dist/runtime.js")) & 0o222]).toEqual([true, 0]);
    expect(await f.insp()).toMatchObject({ current: { root: v1.root }, pending: { id: v2.id }, storage: { managedBytes: fileBytes(v2) } });
    await rej(f.sched(await f.pl("v3"), { expectedBaseId: v1.id }), "已变化");
    expect((await runCycle(f.mgr)).releaseId).toBe(v2.id);
    const active = await f.insp();
    expect(active).toMatchObject({ current: { id: v2.id }, pending: null });
    expect([idsOf(active.history).includes(v1.id), (await runCycle(f.mgr)).releaseId]).toEqual([true, v2.id]);
    await f.init(await f.pl("v4"));
    expect(await f.insp()).toMatchObject({ current: { id: v2.id }, pending: null });
    const f2 = await initFx("b1");
    const b2 = await f2.pl("b2");
    await f2.init(b2);
    expect((await f2.insp()).pending?.id).toBe(b2.id);
    const f3 = await initFx("v1");
    const db = j(f3.dataDir, "hub/kulo.sqlite");
    writeFile(db, "keep-db");
    const bad = await f3.pl("v2");
    await f3.sched(bad);
    const badL = await f3.mgr.prepareLaunch();
    expect((await f3.mgr.markFailed(badL.attemptId, new Error("api_key=sec-val")))?.id).toBe(f3.base.id);
    expect((await f3.insp()).releases.find((r) => r.id === bad.id)?.status).toBe("failed");
    await rej(f3.mgr.schedule(bad.id), "隔离");
    expect([rf(db), JSON.stringify(await f3.mgr.exportDiagnostics()).includes("sec-val")]).toEqual(["keep-db", false]);
    expect((await f3.mgr.gc()).removed).toContain(bad.id);
    const afterGc = await f3.insp(f3.mk());
    expect(afterGc).toMatchObject({ warnings: [], transaction: { target: bad.id } });
    expect([idsOf(afterGc.releases).includes(bad.id), (await f3.mgr.prepareLaunch()).releaseId]).toEqual([false, f3.base.id]);
  });

  it("enforces offline locks, CLI rollback/export, read-only inspect, and interruption budgets", async () => {
    const f = recFx();
    expect([(await f.insp()).initialized, await f.mgr.gc({ dryRun: true }), ex(f.dataDir)])
      .toEqual([false, { removed: [], reclaimedBytes: 0 }, false]);
    const [a, b] = await Promise.all([f.pl("v1", "a", { shellVersion: "0.1.0" }), f.pl("v2", "b", { shellVersion: "0.1.0" })]);
    const mkLive = () => new RecoveryManager(f.dataDir, { shellVersion: "0.1.0" });
    const live = mkLive();
    await f.init(a, live);
    const l = await live.prepareLaunch();
    await live.markReady(l.attemptId);
    await rej(live.rollback(a.id), "仍在运行");
    const child = spawn(process.execPath, ["-e", "setTimeout(()=>{},30000)"], { stdio: "ignore" });
    try {
      await live.trackProcess(l.attemptId, child.pid!);
      const saved = readJson<{ session: { pid: number } }>(f.cat);
      saved.session.pid = 2_000_000_000;
      writeJson(f.cat, saved);
      await rej(live.rollback(a.id), "仍在运行");
    } finally {
      child.kill();
      await new Promise((r) => child.once("exit", r));
    }
    const offline = f.mk({ shellVersion: "0.1.0" });
    await stageAndRun(offline, b);
    const rb = await f.cliDir("rollback", "--release", a.id);
    const diag = j(f.dir, "diag.json");
    const exp = await f.cliDir("export", "--output", diag);
    expect([rb.exitCode, JSON.parse(rb.output).restored, exp.exitCode, readJson<{ inspection: { current: { id: string } } }>(diag).inspection.current.id])
      .toEqual([0, a.id, 0, a.id]);
    expect(await offline.repairInstructions()).toContain("kulo-rescue");
    const [started, gate] = [createDeferred(), createGate()];
    const maint = mkLive().withOfflineMaintenance(async (recs) => {
      expect(idsOf(recs)).toContain(a.id);
      started.resolve();
      await gate.promise;
    });
    await started.promise;
    try {
      await rej(mkLive().schedule(a.id), "正在进行");
    } finally {
      gate.resolve();
      await maint;
    }
    writeFile(f.cat, "{broken");
    expect(await f.insp(offline)).toMatchObject({ initialized: true, warnings: [expect.any(String)] });
    await rej(offline.rollback(a.id), "索引损坏");
    expect(rf(f.cat)).toBe("{broken");
    const f2 = await initFx("sole", false);
    await f2.mgr.prepareLaunch();
    const r1 = await f2.mk().prepareLaunch();
    expect(r1.releaseId).toBe(f2.base.id);
    expect((await f2.insp(f2.mk())).current).toMatchObject({ status: "baseline", startupInterruptions: 1 });
    await finishLaunch(f2.mk(), r1.attemptId);
    expect((await f2.insp(f2.mk())).current?.startupInterruptions).toBe(0);
    for (const _ of [0, 1]) await f2.mk().prepareLaunch();
    await rejCode(f2.mk().prepareLaunch(), "startup_recovery_exhausted");
    expect(await f2.insp(f2.mk())).toMatchObject({ session: null, current: { status: "baseline", startupInterruptions: 2 } });
    expect((await f2.cliDir("safe-mode")).exitCode).toBe(0);
    expect((await f2.insp(f2.mk())).current?.startupInterruptions).toBe(0);
    await runCycle(f2.mk());
  });

  it("enforces history slots, stable retention, external pruning, budgets, and crash intent replay", async () => {
    const f = await initFx("v0");
    const ids: string[] = [];
    for (let i = 1; i <= 5; i++) ids.push((await f.ship(`v${i}`)).id);
    const before = await f.insp();
    const dry = await f.mgr.gc({ dryRun: true });
    expect([before.history.length, dry.removed.length > 0, (await f.insp()).releases.length]).toEqual([2, true, 6]);
    expect((await f.mgr.gc()).removed).toEqual(dry.removed);
    const after = await f.insp();
    expect(after).toMatchObject({ current: { id: ids.at(-1) }, baseline: { root: f.base.root } });
    expect([after.history.length, after.releases.length, after.storage.managedBytes < before.storage.managedBytes])
      .toEqual([2, 3, true]);
    const fs2 = recFx();
    let now = Date.now();
    const sMgr = fs2.mk({ now: () => now });
    const [sBase, stable] = await Promise.all([fs2.pl("n0"), fs2.pl("s1")]);
    await fs2.init(sBase, sMgr);
    await runCycle(sMgr);
    await fs2.sched(stable, undefined, sMgr);
    for (let i = 0; i < 2; i++) await runCycle(sMgr, () => (now += 12 * 3_600_000));
    const rapid: string[] = [];
    for (let i = 2; i <= 4; i++) rapid.push((await fs2.ship(`r${i}`, undefined, sMgr)).id);
    expect(idsOf((await fs2.insp(sMgr)).history)).toEqual([rapid[1], stable.id]);
    for (const id of rapid) {
      await sMgr.rollback(id);
      const st = await fs2.insp(sMgr);
      expect([st.current?.id, st.history.length, idsOf(st.history).includes(stable.id)]).toEqual([id, 2, true]);
      expect(st.protectedReleaseIds.filter((x) => x !== sBase.id && x !== id).sort()).toEqual(idsOf(st.history).sort());
    }
    const cur = await fs2.insp(sMgr);
    const obs = rapid.filter((id) => id !== cur.current?.id && !cur.history.some((r) => r.id === id));
    expect([(await sMgr.gc()).removed, ex(j(fs2.dataDir, "versions", obs[0]!))]).toEqual([obs, false]);
    const restore = (await fs2.insp(sMgr)).history.find((r) => r.id !== stable.id)!;
    await sMgr.rollback(restore.id);
    expect([(await runCycle(sMgr)).releaseId, idsOf((await fs2.insp(sMgr)).history).includes(stable.id)]).toEqual([restore.id, true]);
    const fe = recFx();
    const extRoots: string[] = [];
    for (let i = 0; i < 8; i++) {
      const p = await fe.pl(`e${i}`);
      extRoots.push(p.root);
      await fe.init(p);
    }
    expect([
      (await fe.mgr.gc()).removed.length > 0, (await fe.insp()).releases.length < 8,
      extRoots.every((r) => ex(j(r, "dist/runtime.js"))),
    ]).toEqual([true, true, true]);
    const fb = await initFx("a", false);
    const [pb, pc] = await Promise.all([fb.pl("b"), fb.pl("c")]);
    await rej(fb.sched(pb, undefined, fb.mk({ maxStorageBytes: 1 })), "空间");
    expect(fs.readdirSync(j(fb.dataDir, "versions"))).toEqual([]);
    await fb.stage(pb);
    expect([(await fb.sched(pc, undefined, fb.mk({ maxStorageBytes: fileBytes(pc) }))).id, ex(j(fb.dataDir, "versions", pb.id))])
      .toEqual([pc.id, false]);
    const fc = await initFx("ca", false);
    const cb = await fc.pl("cb");
    const [origRename, origRm] = [fs.renameSync, fsp.rm];
    const orphan = j(fc.dataDir, "versions", cb.id);
    const failRm = (msg: string) => vi.spyOn(fsp, "rm").mockImplementation(async (t, o) => {
      if (String(t) === orphan) throw Object.assign(new Error(msg), { code: "EIO" });
      return origRm(t, o);
    });
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (String(to) === fc.cat) throw Object.assign(new Error("disk-full"), { code: "ENOSPC" });
      return origRename(from, to);
    });
    await rej(fc.sched(cb), "disk-full");
    expect(ex(orphan)).toBe(false);
    failRm("io-err");
    await expect(fc.sched(cb)).rejects.toThrow();
    vi.restoreAllMocks();
    const keep = j(fc.dataDir, "versions/user-files/keep.txt");
    writeFile(keep, "keep");
    await fc.mk().gc();
    expect([ex(orphan), rf(keep), (await fc.stage(cb, undefined, fc.mk())).id]).toEqual([false, "keep", cb.id]);
    failRm("gc-io");
    await rej(fc.mk().gc(), "gc-io");
    vi.restoreAllMocks();
    await fc.mk().gc();
    expect([ex(orphan), readJson(j(fc.dataDir, "recovery/file-intents.json"))]).toEqual([false, []]);
  });

  it("protects official/external source bases and blocks cross-format dataVersion writes", async () => {
    const [MISS, INCOMPAT] = ["missing_base_release", "incompatible_release"];
    const f = await initFx("nat1");
    const off2 = await f.ship("off2", { kind: "official", sourceArchive: "v2-src" });
    const cA = await f.ship("ca", { baseReleaseId: off2.id });
    await f.ship("cb", { baseReleaseId: off2.id });
    expect([
      idsOf((await f.insp()).history).includes(off2.id),
      (await f.mgr.protectedReleaseIds()).includes(off2.id),
      (await f.mgr.gc()).removed.includes(off2.id),
      rf(j(off2.root, "kulo-source.json.gz")),
    ]).toEqual([false, true, false, "v2-src"]);
    await f.ship("cc", { baseReleaseId: off2.id });
    expect((await f.mgr.gc()).removed).toContain(cA.id);
    const off3 = await f.ship("off3", { kind: "official", sourceArchive: "v3-src" });
    await f.ship("cd", { baseReleaseId: off3.id });
    expect([(await f.mgr.gc()).removed.includes(off2.id), ex(off2.root)]).toEqual([true, false]);
    const fe = await initFx("e1");
    const [src, e3] = await Promise.all([fe.pl("src2", "s2", { kind: "official", sourceArchive: "ext" }), fe.pl("e3")]);
    await fe.init(src);
    await fe.init(e3);
    for (const v of ["x1", "x2"]) await fe.ship(v, { baseReleaseId: src.id });
    await fe.mgr.gc();
    expect([
      (await fe.insp()).releases.find((r) => r.id === src.id)?.managed,
      (await fe.mgr.protectedReleaseIds()).includes(src.id),
    ]).toEqual([false, true]);
    const fm = await initFx("mb", false);
    const [mSrc, unused] = await Promise.all([fm.pl("ms", "ms", { kind: "official", sourceArchive: "req" }), fm.pl("u")]);
    const mCust = await fm.pl("mc", "mc", { baseReleaseId: mSrc.id });
    const ghost = await fm.pl("g", "g", { baseReleaseId: `release_${"f".repeat(24)}` });
    await rejCode(fm.sched(ghost), MISS);
    await fm.stage(mSrc);
    await fm.stage(unused);
    const lim = fm.mk({ maxStorageBytes: fileBytes(mSrc, mCust) });
    await stageAndRun(lim, mCust);
    const kept = idsOf((await fm.insp(lim)).releases);
    expect([kept.includes(mSrc.id), kept.includes(unused.id)]).toEqual([true, false]);
    const cat = readJson<{ releases: Record<string, unknown> }>(fm.cat);
    delete cat.releases[mSrc.id];
    writeJson(fm.cat, cat);
    expect((await fm.insp()).warnings.some((w) => w.includes(mSrc.id) && w.includes("缺失"))).toBe(true);
    await rejCode(fm.mgr.gc(), MISS);
    await rejCode(fm.mgr.protectedReleaseIds(), MISS);
    const fv = await initFx("v3", false, { dataVersion: 3, minDataVersion: 3, maxDataVersion: 4 });
    const v4 = await fv.pl("v4", "v4", { kind: "official", dataVersion: 4, minDataVersion: 3, maxDataVersion: 4 });
    writeStateVer(fv.dataDir, 3, 123);
    const db = j(fv.dataDir, "hub/kulo.sqlite");
    writeFile(db, "keep-v3");
    await rejCode(fv.sched(v4), INCOMPAT);
    expect(rf(db)).toBe("keep-v3");
    writeStateVer(fv.dataDir, 4);
    await fv.stage(v4, undefined, fv.mk({ dataVersion: 4 }));
    const m3b = writeStateVer(fv.dataDir, 3, 456);
    await rejCode(fv.mgr.schedule(v4.id), INCOMPAT);
    await rejCode(fv.mgr.rollback(v4.id), INCOMPAT);
    const cliRb = await fv.cliDir("rollback", "--release", v4.id);
    expect([
      cliRb.exitCode, JSON.parse(cliRb.output).error.code,
      (await fv.insp()).warnings.some((w) => w.includes(v4.id) && w.includes("写入格式为 4")),
    ]).toEqual([1, INCOMPAT, true]);
    writeJson(fv.cat, { ...readJson<Record<string, unknown>>(fv.cat), pending: v4.id });
    const recLaunch = await fv.mgr.prepareLaunch();
    expect(recLaunch).toMatchObject({ releaseId: fv.base.id, recovered: true });
    await finishLaunch(fv.mgr, recLaunch.attemptId);
    expect(rf(m3b.file)).toBe(m3b.text);
    writeStateVer(fv.dataDir, 4);
    await rejCode(fv.mgr.prepareLaunch(), INCOMPAT);
    expect((await fv.insp()).warnings.some((w) => w.includes("磁盘为 4") && w.includes("写入格式为 3"))).toBe(true);
    writeStateVer(fv.dataDir, 999);
    await rej(fv.mgr.rollback(fv.base.id), "不兼容");
  });
});

describe("standalone rescue cleanup CLI", () => {
  let suiteDir = "";
  let template = "";
  beforeAll(async () => {
    suiteDir = fs.realpathSync(fs.mkdtempSync(j(os.tmpdir(), "kulo-rc-")));
    template = j(suiteDir, "template-bin.js");
    await build({
      entryPoints: [fileURLToPath(new URL("../packages/recovery/src/bin.ts", import.meta.url))],
      outfile: template, bundle: true, platform: "node", format: "esm", target: "node22", external: ["node:*"],
    });
  });
  afterAll(async () => {
    if (suiteDir) await fsp.rm(suiteDir, { recursive: true, force: true });
  });

  const q = (v: string) => `'${v.replaceAll("'", "'\\''")}'`;
  const [CW, CR] = ["macos-worker-cleanup", "kulo-cleanup-runtime.json"];
  function cleanupFx(withHelper = false, ownerPid = 2_000_000_000) {
    const root = fs.mkdtempSync(j(suiteDir, "c-"));
    const [runtime, dataDir] = [j(root, "rescue"), j(root, "data")];
    for (const d of [runtime, dataDir]) fs.mkdirSync(d, { mode: 0o700 });
    fs.copyFileSync(template, j(runtime, "bin.js"));
    writeFile(j(root, "package.json"), '{"type":"module"}');
    const [called, attack, bin] = [j(root, "called"), j(root, "attack"), j(runtime, CW)];
    let meta: Record<string, unknown> | undefined;
    if (withHelper) {
      writeFile(bin, `#!/bin/sh\nprintf '%s\\n' "$@" > ${q(called)}\n`, 0o500);
      meta = { formatVersion: 1, file: CW, sha256: createHash("sha256").update(fs.readFileSync(bin)).digest("hex") };
      writeJson(j(runtime, CR), meta);
    }
    const id = randomUUID();
    const control = j(dataDir, "customizations/executions", id);
    const workRoot = j(dataDir, "staging/customization/session-a");
    fs.mkdirSync(workRoot, { recursive: true, mode: 0o700 });
    const [marker, neg] = [`kulo.customization.${"a".repeat(48)}`, `kulo.unowned.${"b".repeat(48)}`];
    const badBin = j(control, CW);
    writeFile(badBin, `#!/bin/sh\nprintf unsafe > ${q(attack)}\n`, 0o500);
    const owner = { ownerPid, workRoot, cleanupCommand: [badBin, "--cleanup", marker, neg], state: "running" };
    const ownerFile = j(control, "owner.json");
    writeJson(ownerFile, owner, 0o600);
    const run = () => {
      const res = spawnSync(process.execPath, [j(runtime, "bin.js"), "cleanup", "--data-dir", dataDir, "--json"], {
        cwd: root, env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" }, encoding: "utf8", timeout: 15_000,
      });
      if (res.error) throw res.error;
      return { code: res.status, result: JSON.parse(res.stdout || res.stderr) as Record<string, any> };
    };
    return { root, runtime, dataDir, called, attack, bin, meta, id, control, owner, ownerFile, marker, neg, workRoot, run };
  }
  const expectCliErr = (fx: ReturnType<typeof cleanupFx>, code: string) => {
    expect(fx.run()).toMatchObject({ code: 1, result: { error: { code } } });
    expect(ex(fx.called)).toBe(false);
  };

  it("blocks cleanup when desktop is active or helper is absent", () => {
    const active = cleanupFx();
    writeJson(j(active.dataDir, "desktop-status.json"), { pid: process.pid });
    expectCliErr(active, "runtime_active");
    expectCliErr(cleanupFx(), "cleanup_runtime_unavailable");
  });

  it.runIf(process.platform === "darwin")("runs fixed helper only and guards invalid records, owners, locks, and tampering", () => {
    const ok = cleanupFx(true);
    expect(ok.run()).toMatchObject({ code: 0, result: { recovered: 1, pending: [] } });
    expect([rf(ok.called).trim().split("\n"), ex(ok.attack), ex(ok.control), ex(ok.workRoot)])
      .toEqual([["--cleanup", ok.marker, ok.neg], false, false, true]);
    const inv = cleanupFx(true);
    writeJson(inv.ownerFile, { ...inv.owner, cleanupCommand: ["/bin/sh", "-c", `printf unsafe > ${q(inv.attack)}`, inv.neg] });
    expect(inv.run()).toMatchObject({ code: 1, result: { pending: [{ id: inv.id, reason: "invalid-record" }] } });
    expect([ex(inv.called), ex(inv.attack)]).toEqual([false, false]);
    const live = cleanupFx(true, process.pid);
    expect(live.run()).toMatchObject({ code: 1, result: { pending: [{ id: live.id, reason: "owner-active" }] } });
    expect(ex(live.called)).toBe(false);
    const locked = cleanupFx(true);
    const unlock = acquireCustomizationOperationLock(locked.dataDir);
    try {
      expectCliErr(locked, "recovery_busy");
    } finally {
      unlock();
    }
    for (const fault of ["hash", "binary-symlink", "metadata-symlink", "filename"] as const) {
      const f = cleanupFx(true);
      const mf = j(f.runtime, CR);
      if (fault === "hash") writeJson(mf, { ...f.meta, sha256: "0".repeat(64) });
      else if (fault === "filename") writeJson(mf, { ...f.meta, file: "../../receipt" });
      else {
        const target = fault === "metadata-symlink" ? mf : f.bin;
        const out = j(f.root, fault);
        fs.renameSync(target, out);
        ln(out, target);
      }
      expectCliErr(f, "cleanup_runtime_invalid");
      expect(ex(f.ownerFile)).toBe(true);
    }
  });
});

describe("desktop recovery profiles, trust, backups, startup readiness, and managed customization", () => {
  it("isolates profiles, logs, trust files, startup readiness, and build boundaries", async () => {
    const parent = td("kulo-iso-");
    const [ordinary, isolated, outDir, linked] = ["ordinary", "isolated", "outside", "linked"].map((n) => j(parent, n)) as [string, string, string, string];
    const resDir = (a: string[]) => resolveDesktopDataDirectory(a, ordinary);
    expect([resDir([`--kulo-data-dir=${isolated}`]), perm(isolated), ex(ordinary), resDir([])])
      .toEqual([fs.realpathSync(isolated), 0o700, false, fs.realpathSync(ordinary)]);
    for (const args of [
      ["--kulo-data-dir"], ["--kulo-data-dir=relative"], ["--kulo-data-dir=/"],
      [`--kulo-data-dir=${os.homedir()}`], [`--kulo-data-dir=${parent}`, `--kulo-data-dir=${parent}`],
    ]) expect(() => resDir(args)).toThrow();
    fs.mkdirSync(outDir, { mode: 0o755 });
    ch(outDir, 0o755);
    ln(outDir, linked);
    expect(() => resDir([`--kulo-data-dir=${linked}`])).toThrow("普通目录");
    expect(perm(outDir)).toBe(0o755);
    const logDir = td("kulo-log-");
    const [cur, prev] = [j(logDir, "desktop.log"), j(logDir, "desktop.log.previous")];
    writeFile(cur, Buffer.alloc(DESKTOP_LOG_FILE_BYTES + 100, 65), 0o600);
    writeFile(prev, Buffer.alloc(DESKTOP_LOG_FILE_BYTES + 100, 66), 0o600);
    writeDesktopLog(logDir, "runtime failure: secret-tok", "secret-tok");
    expect(fs.statSync(cur).size + fs.statSync(prev).size).toBeLessThanOrEqual(2 * DESKTOP_LOG_FILE_BYTES);
    expect([rf(cur).includes("secret-tok"), perm(cur)]).toEqual([false, 0o600]);
    const outLog = j(logDir, "outside");
    writeFile(outLog, "preserve");
    fs.unlinkSync(cur);
    ln(outLog, cur);
    expect(() => writeDesktopLog(logDir, "no")).toThrow("普通文件");
    expect(rf(outLog)).toBe("preserve");
    const trustFile = j(td("kulo-tr-"), "trust.json");
    const validTrust = { formatVersion: 1, keys: { fixture: edPub() }, feedUrl: "https://example.com/kulo/update.json" };
    writeJson(trustFile, validTrust);
    await expect(readUpdateTrustFile(trustFile)).resolves.toEqual(validTrust);
    for (const bad of [
      { ...validTrust, privateKey: "x" },
      { ...validTrust, keys: { fixture: "-----BEGIN PRIVATE KEY-----\nbad" } },
      { ...validTrust, feedUrl: "https://u:p@example.com/update.json" },
      { ...validTrust, feedUrl: "http://example.com/update.json" },
    ]) {
      writeJson(trustFile, bad);
      await expect(readUpdateTrustFile(trustFile)).rejects.toThrow();
    }
    const orig = "http://127.0.0.1:17800";
    const ready = new DesktopStartupReady();
    const p = ready.wait(7, orig);
    expect([ready.acknowledge(8, orig), ready.acknowledge(7, "http://127.0.0.1:17801"), ready.acknowledge(7, orig)]).toEqual([false, false, true]);
    await p;
    expect(ready.acknowledge(7, orig)).toBe(false);
    await rej(ready.wait(7, orig, 5), "界面启动超时");
    const sup = rej(ready.wait(7, orig), "新的请求替代");
    const next = ready.wait(7, orig);
    ready.acknowledge(7, orig);
    await Promise.all([sup, next]);
    const srcRoot = td("kulo-src-");
    writeTree(srcRoot, {
      "package.json": '{"name":"kulo-monorepo"}', "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
      "packages/example/src/index.ts": "export const value = 1;",
    });
    const bid = () => createBuildIdentity(srcRoot);
    const id1 = await bid();
    writeTree(srcRoot, { ".env": "SECRET=1", "packages/example/dist/index.js": "gen" });
    expect(await bid()).toEqual(id1);
    writeFile(j(srcRoot, "packages/example/src/index.ts"), "export const value = 2;");
    expect((await bid()).sourceTreeHash).not.toBe(id1.sourceTreeHash);
    writeFile(j(srcRoot, "pnpm-lock.yaml"), "lockfileVersion: '10.0'\n");
    expect((await bid()).dependencyLockHash).not.toBe(id1.dependencyLockHash);
    await rej(prepareRuntimePayload(j(srcRoot, "payload"), { workspaceRoot: srcRoot }), "独立于源码");
    expect(ex(j(srcRoot, "payload"))).toBe(false);
  });

  it.runIf(process.platform === "darwin")("prunes old owned installer backups while keeping protected/unknown/modified ones", async () => {
    const root = td("kulo-bk-");
    const [appId, appName] = ["io.kulo.desktop.dev", "Kulo Dev"];
    const plist = `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${appId}</string><key>CFBundleExecutable</key><string>${appName}</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`;
    const mkBackup = async (i: number, owned = true) => {
      const b = j(root, `.${appName}.backup-${i}.app`);
      md(j(b, "Contents/Resources/app"));
      writeFile(j(b, "Contents/Info.plist"), plist);
      md(j(b, "Contents/MacOS"));
      fs.copyFileSync("/usr/bin/true", j(b, "Contents/MacOS", appName));
      execFileSync("/usr/bin/codesign", ["--force", "--deep", "--sign", "-", "--identifier", appId, b], { stdio: "pipe" });
      if (owned) {
        await recordInstallerBackup(b);
        writeJson(`${b}.kulo-backup.json`, { ...readJson<Record<string, unknown>>(`${b}.kulo-backup.json`), createdAt: i });
      }
      return b;
    };
    const [b1, b2, b3, b4, unk] = await Promise.all([1, 2, 3, 4, 5].map((i) => mkBackup(i, i < 5)));
    const prot = j(b1!, "Contents/Resources/app");
    let alias = prot.startsWith("/private/var/") ? prot.slice("/private".length) : prot;
    if (alias === prot) {
      alias = j(root, "prot-alias");
      ln(prot, alias, "dir");
    }
    expect([await pruneInstallerBackups(j(root, `${appName}.app`), [alias]), [b1, b3, b4, unk].every((p) => ex(p!))])
      .toEqual([[b2], true]);
    fs.appendFileSync(j(b1!, "Contents/Info.plist"), "\n");
    await pruneInstallerBackups(j(root, `${appName}.app`), [], 0);
    expect([b1, unk].every((p) => ex(p!))).toBe(true);
  });

  it("keeps ordinary settings and managed customization reads side-effect free", async () => {
    const origExists = fs.existsSync;
    vi.spyOn(fs, "existsSync").mockImplementation((p) => (path.basename(String(p)) === ".env" ? false : origExists(p)));
    stubEnv({ KULO_MODEL: "", KULO_DEFAULT_PROVIDER: "", KULO_API_KEY: "", OPENAI_API_KEY: "", KULO_HINDSIGHT_API_KEY: "" });
    const root = td("kulo-mng-");
    const dataDir = j(root, "data");
    const fx = await createHubFixture({
      modelId: "fixture", enableLocalEnv: false,
      config: {
        stateDir: j(dataDir, "hub"), identityDir: j(dataDir, "hub/identity"), localEnvRoot: j(dataDir, "workspace"),
        customization: { dataDir, appRoot: j(root, "no-app"), trustedRoot: j(root, "no-trust"), sourceRoot: j(root, "no-src"), nodePath: process.execPath },
      },
    });
    const before = fx.hub.getSettingsView().blocks.presentation;
    await fx.hub.updateSettingsBlock("presentation", before.revision, { ...before.value, agentName: "个人 Kulo" });
    expect([
      fx.hub.getSettingsView().blocks.presentation.value.agentName,
      ["customizations", "staging", "recovery", "versions", "updates"].every((n) => !ex(j(dataDir, n))),
    ]).toEqual(["个人 Kulo", true]);
    const r2 = td("kulo-mng2-");
    const trusted = (await mkPayload(r2, "0.1.0", "base", { shellVersion: "1" })).root;
    const [app, d2] = [j(r2, "payload"), j(r2, "data")];
    md(app);
    const cfg = resolveHubConfig({
      stateDir: j(d2, "hub"), identityDir: j(d2, "hub/identity"),
      customization: { dataDir: d2, appRoot: app, trustedRoot: trusted, nodePath: process.execPath, shellVersion: "1" },
    });
    const openSvc = (c = cfg) => createDesktopCustomizationService(c, (t) => t);
    const seal = async (extra: Record<string, unknown> = {}) =>
      writeReleaseManifest(trusted, await mkMan(trusted, "0.1.0", { shellVersion: "1", ...extra }));
    const TRUST = "kulo-update-trust.json";
    writeJson(j(app, TRUST), { formatVersion: 1, keys: { impostor: edPub() } });
    const svc = await openSvc();
    registerCleanup(() => svc.close());
    const caller = { id: "conversation:1", canModify: true };
    expect(await svc.status(caller)).toMatchObject({
      sourceCustomizationAvailable: false, officialUpdatesAvailable: false, hasPendingUpdate: false,
    });
    await rejCode(svc.installOfficial(undefined, caller), "official_updates_unconfigured");
    expect(ex(d2)).toBe(false);
    writeJson(j(trusted, TRUST), { formatVersion: 1, keys: {}, feedUrl: "http://127.0.0.1/private" });
    await seal();
    await rej(openSvc(), "HTTPS");
    fs.unlinkSync(j(trusted, TRUST));
    await rej(openSvc({ ...cfg, stateDir: j(r2, "other-hub") }), "不匹配");
    const src = j(r2, "source");
    writeTree(src, {
      "package.json": '{"name":"kulo-monorepo","version":"0.1.0"}',
      "packages/web/src/example.ts": 'export const example = "baseline";',
    });
    const arc = await createCustomizationSourceArchive(src, j(trusted, "kulo-source.json.gz"), { version: "0.1.0" });
    writeJson(j(trusted, "kulo-source.json"), arc);
    await seal({ sourceTreeHash: arc.treeHash, ...(arc.commit ? { sourceCommit: arc.commit } : {}) });
    const svc2 = await openSvc();
    registerCleanup(() => svc2.close());
    expect(await svc2.status(caller)).toMatchObject({ sourceCustomizationAvailable: true });
    expect(ex(d2)).toBe(false);
    fs.appendFileSync(j(trusted, "kulo-source.json"), " ");
    await rej(openSvc(), "不匹配");
  });
});
