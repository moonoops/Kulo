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
import { registerCleanup, stubEnv, useTempDir } from "./helpers/temp-env.js";

afterEach(() => vi.restoreAllMocks());

const j = path.join;
const td = (prefix = "kulo-rec-") => useTempDir(prefix);
const rf = (p: string) => fs.readFileSync(p, "utf8");
const rj = (p: string) => JSON.parse(rf(p));
const perm = (p: string) => fs.statSync(p).mode & 0o777;
const wf = (p: string, data: string | Buffer, mode?: number) => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, data);
  if (mode !== undefined) fs.chmodSync(p, mode);
};
const wj = (p: string, v: unknown, mode?: number) => wf(p, JSON.stringify(v), mode);

const mkMgr = (dataDir: string, opts: ConstructorParameters<typeof RecoveryManager>[1] = {}) =>
  new RecoveryManager(dataDir, { shellVersion: "test-shell", isProcessAlive: () => false, ...opts });

type PayloadOpts = {
  dataVersion?: number;
  minDataVersion?: number;
  maxDataVersion?: number;
  baseReleaseId?: string;
  shellVersion?: string;
  kind?: "custom" | "official";
  sourceArchive?: string;
};

async function mkPayload(dir: string, version: string, text = version, opts: PayloadOpts = {}) {
  const root = j(dir, `payload-${version}`);
  wf(j(root, "dist", "runtime.js"), `export const version = ${JSON.stringify(text)};\n`);
  wf(j(root, "web", "dist", "index.html"), `<main>${text}</main>`);
  if (opts.sourceArchive !== undefined) wf(j(root, "kulo-source.json.gz"), opts.sourceArchive);
  const { sourceArchive: _a, ...mOpts } = opts;
  const manifest = await createReleaseManifest(root, {
    version, kind: opts.kind ?? "custom", shellVersion: opts.shellVersion ?? "test-shell",
    checks: ["fixture:runtime-and-web"], ...mOpts,
  });
  writeReleaseManifest(root, manifest);
  return { root, manifest };
}

function recFx() {
  const dir = td();
  const dataDir = j(dir, "data");
  const mgr = mkMgr(dataDir);
  const pl = (v: string, t?: string, o?: PayloadOpts) => mkPayload(dir, v, t, o);
  return { dir, dataDir, mgr, pl };
}

async function runCycle(mgr: RecoveryManager, onReady?: () => void) {
  const launch = await mgr.prepareLaunch();
  await mgr.markReady(launch.attemptId);
  onReady?.();
  await mgr.markStopped(launch.attemptId);
  return launch;
}

async function initFx(ver = "v1", cycle = true, opts?: PayloadOpts) {
  const f = recFx();
  const base = await f.pl(ver, ver, opts);
  await f.mgr.initializeBaseline(base.root, base.manifest);
  if (cycle) await runCycle(f.mgr);
  return { ...f, base };
}

async function stageAndRun(
  mgr: RecoveryManager,
  p: Awaited<ReturnType<typeof mkPayload>>,
  opts?: { expectedBaseId?: string },
) {
  const stored = await mgr.stageRelease(p.root, p.manifest, { schedule: true, ...opts });
  await runCycle(mgr);
  return stored;
}

function writeStateVer(dataDir: string, version: number, preparedAt = 0) {
  const file = j(dataDir, "hub", "state-version.json");
  const text = JSON.stringify({ version, preparedAt });
  wf(file, text);
  return { file, text };
}

describe("independent recovery manifests", () => {
  it("redacts secrets, binds identity, handles symlinks/order, executables, and tampering", async () => {
    const raw = 'Authorization: Bearer never-store-hdr\n{"apiKey":"never-store-json","password":"never-store-pw"}';
    expect(redactDiagnosticText(raw)).not.toContain("never-store");
    expect(redactDiagnosticText(`sourceTreeHash=${"a".repeat(64)}`)).toContain("a".repeat(64));
    const f = recFx();
    const base = await f.pl("v1");
    expect(base.manifest.files).toHaveLength(2);
    expect(readReleaseManifest(base.root)).toEqual(base.manifest);
    const ident = readReleaseIdentity(base.root);
    expect(ident).toEqual(releaseIdentity(base.manifest));
    expect(ident).not.toHaveProperty("files");
    expect(ident.entryFiles).toHaveLength(2);
    await f.mgr.initializeBaseline(base.root, base.manifest);
    const linked = await f.pl("linked");
    wf(j(linked.root, "packages", "tool", "index.js"), "export const linked = true;\n");
    fs.mkdirSync(j(linked.root, "node_modules"));
    fs.symlinkSync("../packages/tool", j(linked.root, "node_modules", "tool"), "dir");
    fs.symlinkSync("runtime.js", j(linked.root, "dist", "runtime-link.js"), "file");
    const lm = await createReleaseManifest(linked.root, { version: "linked", kind: "custom", shellVersion: "test-shell" });
    expect(lm.files.filter((e) => e.kind === "symlink")).toHaveLength(2);
    const reordered = JSON.parse(JSON.stringify(lm, (_k, v) =>
      v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).reverse()) : v));
    expect(validateReleaseManifest(reordered)).toEqual(lm);
    wj(j(linked.root, "kulo-release.json"), reordered);
    expect(readReleaseManifest(linked.root)).toEqual(lm);
    await verifyRelease(linked.root, reordered);
    const staged = await f.mgr.stageRelease(linked.root, lm, { schedule: true });
    expect([
      fs.readlinkSync(j(staged.root, "node_modules", "tool")),
      fs.readlinkSync(j(staged.root, "dist", "runtime-link.js")),
    ]).toEqual(["../packages/tool", "runtime.js"]);
    expect(rf(j(staged.root, "node_modules", "tool", "index.js"))).toContain("linked");
    await verifyRelease(staged.root, lm);
    const bad = structuredClone(base.manifest);
    bad.files[0]!.path = "../private";
    expect(() => validateReleaseManifest(bad)).toThrow();
    wf(j(base.root, "dist", "runtime.js"), "changed");
    await expect(verifyRelease(base.root, base.manifest)).rejects.toThrow("不一致");
    fs.symlinkSync(f.dataDir, j(base.root, "external"));
    await expect(createReleaseManifest(base.root, { version: "v2", kind: "custom" })).rejects.toThrow("外部");
    fs.unlinkSync(j(base.root, "external"));
    wf(j(base.root, ".env"), "DO_NOT_EXPORT=private");
    await expect(createReleaseManifest(base.root, { version: "v2", kind: "custom" })).rejects.toThrow("私有");
    const f2 = recFx();
    const p = await f2.pl("native");
    wf(j(p.root, "dist", "helper"), "#!/bin/sh\nexit 0\n", 0o755);
    const m = await createReleaseManifest(p.root, {
      version: "native", kind: "custom", shellVersion: "test-shell", sourceTreeHash: "a".repeat(64),
    });
    expect(m.files.find((e) => e.path === "dist/helper")?.executable).toBe(true);
    expect(releaseIdentity(m).sourceTreeHash).toBe("a".repeat(64));
    await f2.mgr.initializeBaseline(p.root, p.manifest);
    const stored = await f2.mgr.stageRelease(p.root, m);
    expect(perm(j(stored.root, "dist", "helper")) & 0o111).not.toBe(0);
    fs.chmodSync(j(p.root, "dist", "helper"), 0o644);
    await expect(verifyRelease(p.root, m)).rejects.toThrow("不一致");
    await expect(mkMgr(f2.dataDir, { nodeMajor: m.nodeMajor + 1 }).schedule(stored.id)).rejects.toThrow("不兼容");
  });
});

describe("transactional version switching, quotas, GC, and compatibility", () => {
  it("stages read-only releases, activates on launch, isolates failures, and updates baselines", async () => {
    const f = recFx();
    const v1 = await f.pl("v1");
    await f.mgr.initializeBaseline(v1.root, readReleaseIdentity(v1.root));
    await runCycle(f.mgr);
    const v2 = await f.pl("v2", "custom-setting", { baseReleaseId: v1.manifest.id });
    const staged = await f.mgr.stageRelease(v2.root, v2.manifest, { schedule: true, expectedBaseId: v1.manifest.id });
    expect([staged.managed && staged.root !== v2.root, perm(j(staged.root, "dist", "runtime.js")) & 0o222]).toEqual([true, 0]);
    expect(await f.mgr.inspect()).toMatchObject({
      current: { root: v1.root }, pending: { id: v2.manifest.id },
      storage: { managedBytes: v2.manifest.files.reduce((s, e) => s + e.size, 0) },
    });
    const stale = await f.pl("v3-stale");
    await expect(f.mgr.stageRelease(stale.root, stale.manifest, { schedule: true, expectedBaseId: v1.manifest.id })).rejects.toThrow("已变化");
    expect((await runCycle(f.mgr)).releaseId).toBe(v2.manifest.id);
    const active = await f.mgr.inspect();
    expect(active).toMatchObject({ current: { id: v2.manifest.id }, pending: null });
    expect(active.history.map((r) => r.id)).toContain(v1.manifest.id);
    expect((await runCycle(f.mgr)).releaseId).toBe(v2.manifest.id);
    const newBase = await f.pl("v4-base");
    await f.mgr.initializeBaseline(newBase.root, newBase.manifest);
    expect(await f.mgr.inspect()).toMatchObject({ current: { id: v2.manifest.id }, pending: null });
    const f2 = await initFx("b1");
    const b2 = await f2.pl("b2");
    await f2.mgr.initializeBaseline(b2.root, b2.manifest);
    expect((await f2.mgr.inspect()).pending?.id).toBe(b2.manifest.id);
    const f3 = await initFx("v1");
    const db = j(f3.dataDir, "hub", "kulo.sqlite");
    wf(db, "user-data-must-survive");
    const bad = await f3.pl("v2");
    await f3.mgr.stageRelease(bad.root, bad.manifest, { schedule: true });
    const badLaunch = await f3.mgr.prepareLaunch();
    expect((await f3.mgr.markFailed(badLaunch.attemptId, new Error("api_key=never-show-this")))?.id).toBe(f3.base.manifest.id);
    expect((await f3.mgr.inspect()).releases.find((r) => r.id === bad.manifest.id)?.status).toBe("failed");
    await expect(f3.mgr.schedule(bad.manifest.id)).rejects.toThrow("隔离");
    expect(rf(db)).toBe("user-data-must-survive");
    expect(JSON.stringify(await f3.mgr.exportDiagnostics())).not.toContain("never-show-this");
    expect((await f3.mgr.gc()).removed).toContain(bad.manifest.id);
    const afterGc = await mkMgr(f3.dataDir).inspect();
    expect(afterGc).toMatchObject({ warnings: [], transaction: { target: bad.manifest.id } });
    expect(afterGc.releases.map((r) => r.id)).not.toContain(bad.manifest.id);
    expect((await f3.mgr.prepareLaunch()).releaseId).toBe(f3.base.manifest.id);
  });

  it("enforces offline locks, CLI rollback/export, read-only inspect, and interruption budgets", async () => {
    const f = recFx();
    expect((await f.mgr.inspect()).initialized).toBe(false);
    expect(await f.mgr.gc({ dryRun: true })).toEqual({ removed: [], reclaimedBytes: 0 });
    expect(fs.existsSync(f.dataDir)).toBe(false);
    const [a, b] = await Promise.all([f.pl("v1", "a", { shellVersion: "0.1.0" }), f.pl("v2", "b", { shellVersion: "0.1.0" })]);
    const liveMgr = new RecoveryManager(f.dataDir, { shellVersion: "0.1.0" });
    await liveMgr.initializeBaseline(a.root, a.manifest);
    const l = await liveMgr.prepareLaunch();
    await liveMgr.markReady(l.attemptId);
    await expect(liveMgr.rollback(a.manifest.id)).rejects.toThrow("仍在运行");
    const child = spawn(process.execPath, ["-e", "setTimeout(()=>{},30000)"], { stdio: "ignore" });
    const catPath = j(f.dataDir, "recovery", "catalog.json");
    try {
      await liveMgr.trackProcess(l.attemptId, child.pid!);
      const saved = rj(catPath);
      saved.session.pid = 2_000_000_000;
      wj(catPath, saved);
      await expect(liveMgr.rollback(a.manifest.id)).rejects.toThrow("仍在运行");
    } finally {
      child.kill();
      await new Promise((r) => child.once("exit", r));
    }
    const offline = mkMgr(f.dataDir, { shellVersion: "0.1.0" });
    await stageAndRun(offline, b);
    const rb = await runRecoveryCli(["rollback", "--data-dir", f.dataDir, "--release", a.manifest.id, "--json"]);
    expect([rb.exitCode, JSON.parse(rb.output).restored]).toEqual([0, a.manifest.id]);
    const diag = j(f.dir, "diag.json");
    expect((await runRecoveryCli(["export", "--data-dir", f.dataDir, "--output", diag, "--json"])).exitCode).toBe(0);
    expect(rj(diag).inspection.current.id).toBe(a.manifest.id);
    expect(await offline.repairInstructions()).toContain("kulo-rescue");
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((r) => (entered = r));
    const gate = new Promise<void>((r) => (release = r));
    const maint = new RecoveryManager(f.dataDir, { shellVersion: "0.1.0" }).withOfflineMaintenance(async (recs) => {
      expect(recs.map((r) => r.id)).toContain(a.manifest.id);
      entered();
      await gate;
    });
    await started;
    try {
      await expect(new RecoveryManager(f.dataDir, { shellVersion: "0.1.0" }).schedule(a.manifest.id)).rejects.toThrow("正在进行");
    } finally {
      release();
      await maint;
    }
    wf(catPath, "{broken");
    expect(await offline.inspect()).toMatchObject({ initialized: true, warnings: [expect.any(String)] });
    await expect(offline.rollback(a.manifest.id)).rejects.toThrow("索引损坏");
    expect(rf(catPath)).toBe("{broken");
    const f2 = await initFx("sole", false);
    await f2.mgr.prepareLaunch();
    const r1 = await mkMgr(f2.dataDir).prepareLaunch();
    expect(r1.releaseId).toBe(f2.base.manifest.id);
    expect((await mkMgr(f2.dataDir).inspect()).current).toMatchObject({ status: "baseline", startupInterruptions: 1 });
    await mkMgr(f2.dataDir).markReady(r1.attemptId);
    await mkMgr(f2.dataDir).markStopped(r1.attemptId);
    expect((await mkMgr(f2.dataDir).inspect()).current?.startupInterruptions).toBe(0);
    await mkMgr(f2.dataDir).prepareLaunch();
    await mkMgr(f2.dataDir).prepareLaunch();
    await expect(mkMgr(f2.dataDir).prepareLaunch()).rejects.toMatchObject({ code: "startup_recovery_exhausted" });
    expect(await mkMgr(f2.dataDir).inspect()).toMatchObject({ session: null, current: { status: "baseline", startupInterruptions: 2 } });
    expect((await runRecoveryCli(["safe-mode", "--data-dir", f2.dataDir, "--json"])).exitCode).toBe(0);
    expect((await mkMgr(f2.dataDir).inspect()).current?.startupInterruptions).toBe(0);
    await runCycle(mkMgr(f2.dataDir));
  });

  it("enforces history slots, stable retention, external pruning, budgets, and crash intent replay", async () => {
    const f = await initFx("v0");
    const ids: string[] = [];
    for (let i = 1; i <= 5; i++) {
      const p = await f.pl(`v${i}`);
      ids.push(p.manifest.id);
      await stageAndRun(f.mgr, p);
    }
    const before = await f.mgr.inspect();
    expect(before.history).toHaveLength(2);
    const dry = await f.mgr.gc({ dryRun: true });
    expect(dry.removed.length).toBeGreaterThan(0);
    expect((await f.mgr.inspect()).releases).toHaveLength(6);
    expect((await f.mgr.gc()).removed).toEqual(dry.removed);
    const after = await f.mgr.inspect();
    expect(after).toMatchObject({ current: { id: ids.at(-1) }, baseline: { root: f.base.root } });
    expect([after.history.length, after.releases.length]).toEqual([2, 3]);
    expect(after.storage.managedBytes).toBeLessThan(before.storage.managedBytes);
    const fs2 = recFx();
    let now = Date.now();
    const sMgr = mkMgr(fs2.dataDir, { now: () => now });
    const [sBase, stable] = await Promise.all([fs2.pl("n0"), fs2.pl("s1")]);
    await sMgr.initializeBaseline(sBase.root, sBase.manifest);
    await runCycle(sMgr);
    await sMgr.stageRelease(stable.root, stable.manifest, { schedule: true });
    for (let i = 0; i < 2; i++) {
      await runCycle(sMgr, () => {
        now += 12 * 60 * 60 * 1000;
      });
    }
    const rapid: string[] = [];
    for (let i = 2; i <= 4; i++) {
      const p = await fs2.pl(`r${i}`);
      rapid.push(p.manifest.id);
      await stageAndRun(sMgr, p);
    }
    expect((await sMgr.inspect()).history.map((r) => r.id)).toEqual([rapid[1], stable.manifest.id]);
    for (const id of rapid) {
      await sMgr.rollback(id);
      const st = await sMgr.inspect();
      expect([st.current?.id, st.history.length]).toEqual([id, 2]);
      expect(st.history.map((r) => r.id)).toContain(stable.manifest.id);
      expect(st.protectedReleaseIds.filter((x) => x !== sBase.manifest.id && x !== id).sort())
        .toEqual(st.history.map((r) => r.id).sort());
    }
    const cur = await sMgr.inspect();
    const obs = rapid.filter((id) => id !== cur.current?.id && !cur.history.some((r) => r.id === id));
    expect((await sMgr.gc()).removed).toEqual(obs);
    expect(fs.existsSync(j(fs2.dataDir, "versions", obs[0]!))).toBe(false);
    const restore = (await sMgr.inspect()).history.find((r) => r.id !== stable.manifest.id)!;
    await sMgr.rollback(restore.id);
    expect((await runCycle(sMgr)).releaseId).toBe(restore.id);
    expect((await sMgr.inspect()).history.map((r) => r.id)).toContain(stable.manifest.id);
    const fe = recFx();
    const extRoots: string[] = [];
    for (let i = 0; i < 8; i++) {
      const p = await fe.pl(`e${i}`);
      extRoots.push(p.root);
      await fe.mgr.initializeBaseline(p.root, p.manifest);
    }
    expect((await fe.mgr.gc()).removed.length).toBeGreaterThan(0);
    expect((await fe.mgr.inspect()).releases.length).toBeLessThan(8);
    expect(extRoots.every((r) => fs.existsSync(j(r, "dist", "runtime.js")))).toBe(true);
    const fb = await initFx("a", false);
    const [pb, pc] = await Promise.all([fb.pl("b"), fb.pl("c")]);
    await expect(mkMgr(fb.dataDir, { maxStorageBytes: 1 }).stageRelease(pb.root, pb.manifest, { schedule: true })).rejects.toThrow("空间");
    expect(fs.readdirSync(j(fb.dataDir, "versions"))).toEqual([]);
    await fb.mgr.stageRelease(pb.root, pb.manifest);
    const exact = pc.manifest.files.reduce((s, e) => s + e.size, 0);
    expect((await mkMgr(fb.dataDir, { maxStorageBytes: exact }).stageRelease(pc.root, pc.manifest, { schedule: true })).id).toBe(pc.manifest.id);
    expect(fs.existsSync(j(fb.dataDir, "versions", pb.manifest.id))).toBe(false);
    const fc = await initFx("ca", false);
    const cb = await fc.pl("cb");
    const [origRename, origRm] = [fs.renameSync, fsp.rm];
    const orphan = j(fc.dataDir, "versions", cb.manifest.id);
    const catFile = j(fc.dataDir, "recovery", "catalog.json");
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (String(to) === catFile) throw Object.assign(new Error("disk-full"), { code: "ENOSPC" });
      return origRename(from, to);
    });
    await expect(fc.mgr.stageRelease(cb.root, cb.manifest, { schedule: true })).rejects.toThrow("disk-full");
    expect(fs.existsSync(orphan)).toBe(false);
    vi.spyOn(fsp, "rm").mockImplementation(async (t, o) => {
      if (String(t) === orphan) throw Object.assign(new Error("io-err"), { code: "EIO" });
      return origRm(t, o);
    });
    await expect(fc.mgr.stageRelease(cb.root, cb.manifest, { schedule: true })).rejects.toThrow();
    vi.restoreAllMocks();
    const keep = j(fc.dataDir, "versions", "user-files", "keep.txt");
    wf(keep, "keep");
    await mkMgr(fc.dataDir).gc();
    expect([fs.existsSync(orphan), rf(keep)]).toEqual([false, "keep"]);
    expect((await mkMgr(fc.dataDir).stageRelease(cb.root, cb.manifest)).id).toBe(cb.manifest.id);
    vi.spyOn(fsp, "rm").mockImplementation(async (t, o) => {
      if (String(t) === orphan) throw Object.assign(new Error("gc-io"), { code: "EIO" });
      return origRm(t, o);
    });
    await expect(mkMgr(fc.dataDir).gc()).rejects.toThrow("gc-io");
    vi.restoreAllMocks();
    await mkMgr(fc.dataDir).gc();
    expect([fs.existsSync(orphan), rj(j(fc.dataDir, "recovery", "file-intents.json"))]).toEqual([false, []]);
  });

  it("protects official/external source bases and blocks cross-format dataVersion writes", async () => {
    const f = await initFx("nat1");
    const off2 = await f.pl("off2", "off2", { kind: "official", sourceArchive: "v2-src" });
    const storedOff2 = await stageAndRun(f.mgr, off2);
    const cA = await f.pl("ca", "a", { baseReleaseId: off2.manifest.id });
    await stageAndRun(f.mgr, cA);
    await stageAndRun(f.mgr, await f.pl("cb", "b", { baseReleaseId: off2.manifest.id }));
    expect((await f.mgr.inspect()).history.map((r) => r.id)).not.toContain(off2.manifest.id);
    expect(await f.mgr.protectedReleaseIds()).toContain(off2.manifest.id);
    expect((await f.mgr.gc()).removed).not.toContain(off2.manifest.id);
    expect(rf(j(storedOff2.root, "kulo-source.json.gz"))).toBe("v2-src");
    await stageAndRun(f.mgr, await f.pl("cc", "c", { baseReleaseId: off2.manifest.id }));
    expect((await f.mgr.gc()).removed).toContain(cA.manifest.id);
    const off3 = await f.pl("off3", "off3", { kind: "official", sourceArchive: "v3-src" });
    await stageAndRun(f.mgr, off3);
    await stageAndRun(f.mgr, await f.pl("cd", "d", { baseReleaseId: off3.manifest.id }));
    expect((await f.mgr.gc()).removed).toContain(off2.manifest.id);
    expect(fs.existsSync(storedOff2.root)).toBe(false);
    const fe = await initFx("e1");
    const [src, e3] = await Promise.all([fe.pl("src2", "s2", { kind: "official", sourceArchive: "ext-src" }), fe.pl("e3")]);
    await fe.mgr.initializeBaseline(src.root, src.manifest);
    await fe.mgr.initializeBaseline(e3.root, e3.manifest);
    for (const v of ["x1", "x2"]) await stageAndRun(fe.mgr, await fe.pl(v, v, { baseReleaseId: src.manifest.id }));
    await fe.mgr.gc();
    expect((await fe.mgr.inspect()).releases.find((r) => r.id === src.manifest.id)?.managed).toBe(false);
    expect(await fe.mgr.protectedReleaseIds()).toContain(src.manifest.id);
    const fm = await initFx("mb", false);
    const [mSrc, unused] = await Promise.all([fm.pl("ms", "ms", { kind: "official", sourceArchive: "req" }), fm.pl("unused")]);
    const mCust = await fm.pl("mc", "mc", { baseReleaseId: mSrc.manifest.id });
    const ghost = await fm.pl("ghost", "g", { baseReleaseId: `release_${"f".repeat(24)}` });
    await expect(fm.mgr.stageRelease(ghost.root, ghost.manifest, { schedule: true })).rejects.toMatchObject({ code: "missing_base_release" });
    await fm.mgr.stageRelease(mSrc.root, mSrc.manifest);
    await fm.mgr.stageRelease(unused.root, unused.manifest);
    const lim = mkMgr(fm.dataDir, { maxStorageBytes: [...mSrc.manifest.files, ...mCust.manifest.files].reduce((s, e) => s + e.size, 0) });
    await stageAndRun(lim, mCust);
    const kept = (await lim.inspect()).releases.map((r) => r.id);
    expect(kept).toContain(mSrc.manifest.id);
    expect(kept).not.toContain(unused.manifest.id);
    const catPath = j(fm.dataDir, "recovery", "catalog.json");
    const cat = rj(catPath);
    delete cat.releases[mSrc.manifest.id];
    wj(catPath, cat);
    expect((await fm.mgr.inspect()).warnings.some((w) => w.includes(mSrc.manifest.id) && w.includes("缺失"))).toBe(true);
    await expect(fm.mgr.gc()).rejects.toMatchObject({ code: "missing_base_release" });
    await expect(fm.mgr.protectedReleaseIds()).rejects.toMatchObject({ code: "missing_base_release" });
    const fv = await initFx("v3", false, { dataVersion: 3, minDataVersion: 3, maxDataVersion: 4 });
    const v4 = await fv.pl("v4", "v4", { kind: "official", dataVersion: 4, minDataVersion: 3, maxDataVersion: 4 });
    writeStateVer(fv.dataDir, 3, 123);
    const db = j(fv.dataDir, "hub", "kulo.sqlite");
    wf(db, "keep-v3");
    await expect(fv.mgr.stageRelease(v4.root, v4.manifest, { schedule: true })).rejects.toMatchObject({ code: "incompatible_release" });
    expect(rf(db)).toBe("keep-v3");
    writeStateVer(fv.dataDir, 4);
    await mkMgr(fv.dataDir, { dataVersion: 4 }).stageRelease(v4.root, v4.manifest);
    const m3b = writeStateVer(fv.dataDir, 3, 456);
    await expect(fv.mgr.schedule(v4.manifest.id)).rejects.toMatchObject({ code: "incompatible_release" });
    await expect(fv.mgr.rollback(v4.manifest.id)).rejects.toMatchObject({ code: "incompatible_release" });
    const cliRb = await runRecoveryCli(["rollback", "--data-dir", fv.dataDir, "--release", v4.manifest.id, "--json"]);
    expect([cliRb.exitCode, JSON.parse(cliRb.output).error.code]).toEqual([1, "incompatible_release"]);
    expect((await fv.mgr.inspect()).warnings.some((w) => w.includes(v4.manifest.id) && w.includes("写入格式为 4"))).toBe(true);
    const vCat = j(fv.dataDir, "recovery", "catalog.json");
    wj(vCat, { ...rj(vCat), pending: v4.manifest.id });
    const recLaunch = await fv.mgr.prepareLaunch();
    expect(recLaunch).toMatchObject({ releaseId: fv.base.manifest.id, recovered: true });
    await fv.mgr.markReady(recLaunch.attemptId);
    await fv.mgr.markStopped(recLaunch.attemptId);
    expect(rf(m3b.file)).toBe(m3b.text);
    writeStateVer(fv.dataDir, 4);
    await expect(fv.mgr.prepareLaunch()).rejects.toMatchObject({ code: "incompatible_release" });
    expect((await fv.mgr.inspect()).warnings.some((w) => w.includes("磁盘为 4") && w.includes("写入格式为 3"))).toBe(true);
    writeStateVer(fv.dataDir, 999);
    await expect(fv.mgr.rollback(fv.base.manifest.id)).rejects.toThrow("不兼容");
  });
});

describe("standalone rescue cleanup CLI", () => {
  let suiteDir = "";
  let template = "";
  beforeAll(async () => {
    suiteDir = fs.realpathSync(fs.mkdtempSync(j(os.tmpdir(), "kulo-rescue-cleanup-")));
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
  function cleanupFx(withHelper = false, ownerPid = 2_000_000_000) {
    const root = fs.mkdtempSync(j(suiteDir, "case-"));
    const [runtime, dataDir] = [j(root, "standalone-rescue"), j(root, "data")];
    fs.mkdirSync(runtime, { mode: 0o700 });
    fs.mkdirSync(dataDir, { mode: 0o700 });
    fs.copyFileSync(template, j(runtime, "bin.js"));
    wf(j(root, "package.json"), '{"type":"module"}');
    const [called, attack, bin] = [j(root, "called"), j(root, "attack"), j(runtime, "macos-worker-cleanup")];
    let meta: Record<string, unknown> | undefined;
    if (withHelper) {
      wf(bin, `#!/bin/sh\nprintf '%s\\n' "$@" > ${q(called)}\n`, 0o500);
      meta = { formatVersion: 1, file: "macos-worker-cleanup", sha256: createHash("sha256").update(fs.readFileSync(bin)).digest("hex") };
      wj(j(runtime, "kulo-cleanup-runtime.json"), meta);
    }
    const id = randomUUID();
    const control = j(dataDir, "customizations", "executions", id);
    const workRoot = j(dataDir, "staging", "customization", "session-a");
    fs.mkdirSync(workRoot, { recursive: true, mode: 0o700 });
    const [marker, neg] = [`kulo.customization.${"a".repeat(48)}`, `kulo.unowned.${"b".repeat(48)}`];
    const badBin = j(control, "macos-worker-cleanup");
    wf(badBin, `#!/bin/sh\nprintf unsafe > ${q(attack)}\n`, 0o500);
    const owner = { ownerPid, workRoot, cleanupCommand: [badBin, "--cleanup", marker, neg], state: "running" };
    wj(j(control, "owner.json"), owner, 0o600);
    const run = () => {
      const res = spawnSync(process.execPath, [j(runtime, "bin.js"), "cleanup", "--data-dir", dataDir, "--json"], {
        cwd: root, env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" }, encoding: "utf8", timeout: 15_000,
      });
      if (res.error) throw res.error;
      return { code: res.status, result: JSON.parse(res.stdout || res.stderr) as Record<string, any> };
    };
    return { root, runtime, dataDir, called, attack, bin, meta, id, control, owner, marker, neg, workRoot, run };
  }

  it("blocks cleanup when desktop is active or helper is absent", () => {
    const active = cleanupFx();
    wj(j(active.dataDir, "desktop-status.json"), { pid: process.pid });
    expect(active.run()).toMatchObject({ code: 1, result: { error: { code: "runtime_active" } } });
    expect(fs.existsSync(active.called)).toBe(false);
    expect(cleanupFx().run()).toMatchObject({ code: 1, result: { error: { code: "cleanup_runtime_unavailable" } } });
  });

  it.runIf(process.platform === "darwin")("runs fixed helper only and guards invalid records, active owners, locks, and tampering", () => {
    const ok = cleanupFx(true);
    expect(ok.run()).toMatchObject({ code: 0, result: { recovered: 1, pending: [] } });
    expect(rf(ok.called).trim().split("\n")).toEqual(["--cleanup", ok.marker, ok.neg]);
    expect([fs.existsSync(ok.attack), fs.existsSync(ok.control), fs.existsSync(ok.workRoot)]).toEqual([false, false, true]);
    const inv = cleanupFx(true);
    wj(j(inv.control, "owner.json"), { ...inv.owner, cleanupCommand: ["/bin/sh", "-c", `printf unsafe > ${q(inv.attack)}`, inv.neg] });
    expect(inv.run()).toMatchObject({ code: 1, result: { pending: [{ id: inv.id, reason: "invalid-record" }] } });
    expect([fs.existsSync(inv.called), fs.existsSync(inv.attack)]).toEqual([false, false]);
    const live = cleanupFx(true, process.pid);
    expect(live.run()).toMatchObject({ code: 1, result: { pending: [{ id: live.id, reason: "owner-active" }] } });
    expect(fs.existsSync(live.called)).toBe(false);
    const locked = cleanupFx(true);
    const unlock = acquireCustomizationOperationLock(locked.dataDir);
    try {
      expect(locked.run()).toMatchObject({ code: 1, result: { error: { code: "recovery_busy" } } });
      expect(fs.existsSync(locked.called)).toBe(false);
    } finally {
      unlock();
    }
    for (const fault of ["hash", "binary-symlink", "metadata-symlink", "filename"] as const) {
      const f = cleanupFx(true);
      const mf = j(f.runtime, "kulo-cleanup-runtime.json");
      if (fault === "hash") wj(mf, { ...f.meta, sha256: "0".repeat(64) });
      else if (fault === "filename") wj(mf, { ...f.meta, file: "../../receipt" });
      else {
        const target = fault === "metadata-symlink" ? mf : f.bin;
        const out = j(f.root, fault);
        fs.renameSync(target, out);
        fs.symlinkSync(out, target);
      }
      expect(f.run()).toMatchObject({ code: 1, result: { error: { code: "cleanup_runtime_invalid" } } });
      expect([fs.existsSync(f.called), fs.existsSync(j(f.control, "owner.json"))]).toEqual([false, true]);
    }
  });
});

describe("desktop recovery profiles, trust, backups, startup readiness, and managed customization", () => {
  it("isolates profiles, logs, trust files, startup readiness, and build boundaries", async () => {
    const parent = td("kulo-iso-");
    const [ordinary, isolated, outDir, linked] = ["ordinary", "isolated", "outside", "linked"].map((n) => j(parent, n)) as [string, string, string, string];
    expect(resolveDesktopDataDirectory([`--kulo-data-dir=${isolated}`], ordinary)).toBe(fs.realpathSync(isolated));
    expect([perm(isolated), fs.existsSync(ordinary)]).toEqual([0o700, false]);
    expect(resolveDesktopDataDirectory([], ordinary)).toBe(fs.realpathSync(ordinary));
    for (const args of [
      ["--kulo-data-dir"], ["--kulo-data-dir=relative"], ["--kulo-data-dir=/"],
      [`--kulo-data-dir=${os.homedir()}`], [`--kulo-data-dir=${parent}`, `--kulo-data-dir=${parent}`],
    ]) expect(() => resolveDesktopDataDirectory(args, ordinary)).toThrow();
    fs.mkdirSync(outDir, { mode: 0o755 });
    fs.chmodSync(outDir, 0o755);
    fs.symlinkSync(outDir, linked);
    expect(() => resolveDesktopDataDirectory([`--kulo-data-dir=${linked}`], ordinary)).toThrow("普通目录");
    expect(perm(outDir)).toBe(0o755);
    const logDir = td("kulo-log-");
    const cur = j(logDir, "desktop.log");
    const prev = `${cur}.previous`;
    wf(cur, Buffer.alloc(DESKTOP_LOG_FILE_BYTES + 100, 65), 0o600);
    wf(prev, Buffer.alloc(DESKTOP_LOG_FILE_BYTES + 100, 66), 0o600);
    writeDesktopLog(logDir, "runtime failure: secret-tok", "secret-tok");
    expect(fs.statSync(cur).size + fs.statSync(prev).size).toBeLessThanOrEqual(2 * DESKTOP_LOG_FILE_BYTES);
    expect(rf(cur)).not.toContain("secret-tok");
    expect(perm(cur)).toBe(0o600);
    const outLog = j(logDir, "outside");
    wf(outLog, "preserve");
    fs.unlinkSync(cur);
    fs.symlinkSync(outLog, cur);
    expect(() => writeDesktopLog(logDir, "no")).toThrow("普通文件");
    expect(rf(outLog)).toBe("preserve");
    const trustFile = j(td("kulo-trust-"), "trust.json");
    const pubKey = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString();
    const validTrust = { formatVersion: 1, keys: { fixture: pubKey }, feedUrl: "https://example.com/kulo/update.json" };
    wj(trustFile, validTrust);
    await expect(readUpdateTrustFile(trustFile)).resolves.toEqual(validTrust);
    for (const bad of [
      { ...validTrust, privateKey: "x" },
      { ...validTrust, keys: { fixture: "-----BEGIN PRIVATE KEY-----\nbad" } },
      { ...validTrust, feedUrl: "https://u:p@example.com/update.json" },
      { ...validTrust, feedUrl: "http://example.com/update.json" },
    ]) {
      wj(trustFile, bad);
      await expect(readUpdateTrustFile(trustFile)).rejects.toThrow();
    }
    const orig = "http://127.0.0.1:17800";
    const ready = new DesktopStartupReady();
    const p = ready.wait(7, orig);
    expect([ready.acknowledge(8, orig), ready.acknowledge(7, "http://127.0.0.1:17801"), ready.acknowledge(7, orig)]).toEqual([false, false, true]);
    await p;
    expect(ready.acknowledge(7, orig)).toBe(false);
    await expect(ready.wait(7, orig, 5)).rejects.toThrow("界面启动超时");
    const sup = expect(ready.wait(7, orig)).rejects.toThrow("新的请求替代");
    const next = ready.wait(7, orig);
    ready.acknowledge(7, orig);
    await Promise.all([sup, next]);
    const srcRoot = td("kulo-src-");
    wf(j(srcRoot, "package.json"), '{"name":"kulo-monorepo"}');
    wf(j(srcRoot, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    wf(j(srcRoot, "packages/example/src/index.ts"), "export const value = 1;");
    const id1 = await createBuildIdentity(srcRoot);
    wf(j(srcRoot, ".env"), "SECRET=1");
    wf(j(srcRoot, "packages/example/dist/index.js"), "gen");
    expect(await createBuildIdentity(srcRoot)).toEqual(id1);
    wf(j(srcRoot, "packages/example/src/index.ts"), "export const value = 2;");
    expect((await createBuildIdentity(srcRoot)).sourceTreeHash).not.toBe(id1.sourceTreeHash);
    wf(j(srcRoot, "pnpm-lock.yaml"), "lockfileVersion: '10.0'\n");
    expect((await createBuildIdentity(srcRoot)).dependencyLockHash).not.toBe(id1.dependencyLockHash);
    await expect(prepareRuntimePayload(j(srcRoot, "payload"), { workspaceRoot: srcRoot })).rejects.toThrow("独立于源码");
    expect(fs.existsSync(j(srcRoot, "payload"))).toBe(false);
  });

  it.runIf(process.platform === "darwin")("prunes old owned installer backups while keeping protected/unknown/modified ones", async () => {
    const root = td("kulo-bk-");
    const [appId, appName] = ["io.kulo.desktop.dev", "Kulo Dev"];
    const plist = `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${appId}</string><key>CFBundleExecutable</key><string>${appName}</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`;
    const mkBackup = async (i: number, owned = true) => {
      const b = j(root, `.${appName}.backup-${i}.app`);
      fs.mkdirSync(j(b, "Contents/Resources/app"), { recursive: true });
      wf(j(b, "Contents/Info.plist"), plist);
      fs.mkdirSync(j(b, "Contents/MacOS"), { recursive: true });
      fs.copyFileSync("/usr/bin/true", j(b, "Contents/MacOS", appName));
      execFileSync("/usr/bin/codesign", ["--force", "--deep", "--sign", "-", "--identifier", appId, b], { stdio: "pipe" });
      if (owned) {
        await recordInstallerBackup(b);
        wj(`${b}.kulo-backup.json`, { ...rj(`${b}.kulo-backup.json`), createdAt: i });
      }
      return b;
    };
    const [b1, b2, b3, b4, unk] = await Promise.all([mkBackup(1), mkBackup(2), mkBackup(3), mkBackup(4), mkBackup(5, false)]);
    const prot = j(b1, "Contents/Resources/app");
    let alias = prot.startsWith("/private/var/") ? prot.slice("/private".length) : prot;
    if (alias === prot) {
      alias = j(root, "prot-alias");
      fs.symlinkSync(prot, alias, "dir");
    }
    expect(await pruneInstallerBackups(j(root, `${appName}.app`), [alias])).toEqual([b2]);
    expect([b1, b3, b4, unk].every((p) => fs.existsSync(p))).toBe(true);
    fs.appendFileSync(j(b1, "Contents/Info.plist"), "\n");
    await pruneInstallerBackups(j(root, `${appName}.app`), [], 0);
    expect([b1, unk].every((p) => fs.existsSync(p))).toBe(true);
  });

  it("keeps ordinary settings and managed customization reads side-effect free", async () => {
    const origExists = fs.existsSync;
    vi.spyOn(fs, "existsSync").mockImplementation((p) => (path.basename(String(p)) === ".env" ? false : origExists(p)));
    stubEnv({ KULO_MODEL: "", KULO_DEFAULT_PROVIDER: "", KULO_API_KEY: "", OPENAI_API_KEY: "", KULO_HINDSIGHT_API_KEY: "" });
    const root = td("kulo-managed-");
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
    expect(fx.hub.getSettingsView().blocks.presentation.value.agentName).toBe("个人 Kulo");
    expect(["customizations", "staging", "recovery", "versions", "updates"].every((n) => !fs.existsSync(j(dataDir, n)))).toBe(true);
    const r2 = td("kulo-managed-host-");
    const trusted = (await mkPayload(r2, "0.1.0", "base", { shellVersion: "1" })).root;
    const [app, d2] = [j(r2, "payload"), j(r2, "data")];
    fs.mkdirSync(app, { recursive: true });
    const cfg = resolveHubConfig({
      stateDir: j(d2, "hub"), identityDir: j(d2, "hub/identity"),
      customization: { dataDir: d2, appRoot: app, trustedRoot: trusted, nodePath: process.execPath, shellVersion: "1" },
    });
    const pub = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString();
    wj(j(app, "kulo-update-trust.json"), { formatVersion: 1, keys: { impostor: pub } });
    const svc = await createDesktopCustomizationService(cfg, (t) => t);
    registerCleanup(() => svc.close());
    const caller = { id: "conversation:1", canModify: true };
    expect(await svc.status(caller)).toMatchObject({
      sourceCustomizationAvailable: false, officialUpdatesAvailable: false, hasPendingUpdate: false,
    });
    await expect(svc.installOfficial(undefined, caller)).rejects.toMatchObject({ code: "official_updates_unconfigured" });
    expect(fs.existsSync(d2)).toBe(false);
    wj(j(trusted, "kulo-update-trust.json"), { formatVersion: 1, keys: {}, feedUrl: "http://127.0.0.1/private" });
    await writeReleaseManifest(trusted, await createReleaseManifest(trusted, { version: "0.1.0", kind: "custom", shellVersion: "1" }));
    await expect(createDesktopCustomizationService(cfg, (t) => t)).rejects.toThrow("HTTPS");
    fs.unlinkSync(j(trusted, "kulo-update-trust.json"));
    await expect(createDesktopCustomizationService({ ...cfg, stateDir: j(r2, "other-hub") }, (t) => t)).rejects.toThrow("不匹配");
    const src = j(r2, "source");
    wf(j(src, "package.json"), '{"name":"kulo-monorepo","version":"0.1.0"}');
    wf(j(src, "packages/web/src/example.ts"), 'export const example = "baseline";');
    const arc = await createCustomizationSourceArchive(src, j(trusted, "kulo-source.json.gz"), { version: "0.1.0" });
    wj(j(trusted, "kulo-source.json"), arc);
    await writeReleaseManifest(trusted, await createReleaseManifest(trusted, {
      version: "0.1.0", kind: "custom", shellVersion: "1", sourceTreeHash: arc.treeHash, ...(arc.commit ? { sourceCommit: arc.commit } : {}),
    }));
    const svc2 = await createDesktopCustomizationService(cfg, (t) => t);
    registerCleanup(() => svc2.close());
    expect(await svc2.status(caller)).toMatchObject({ sourceCustomizationAvailable: true });
    expect(fs.existsSync(d2)).toBe(false);
    fs.appendFileSync(j(trusted, "kulo-source.json"), " ");
    await expect(createDesktopCustomizationService(cfg, (t) => t)).rejects.toThrow("不匹配");
  });
});
