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
import { acquireCustomizationOperationLock } from "../packages/recovery/src/manifest.js";
import { resolveDesktopDataDirectory } from "../packages/desktop/src/desktop-config.js";
import { DESKTOP_LOG_FILE_BYTES, writeDesktopLog } from "../packages/desktop/src/desktop-log.js";
import { DesktopStartupReady } from "../packages/desktop/src/shell-lifecycle.js";
import { createBuildIdentity, prepareRuntimePayload, readUpdateTrustFile } from "../packages/desktop/scripts/package.mjs";
import { pruneInstallerBackups, recordInstallerBackup } from "../packages/desktop/scripts/installer-history.mjs";
import { resolveHubConfig } from "../packages/hub/src/config.js";
import { createDesktopCustomizationService } from "../packages/hub/src/customization.js";
import { createCustomizationSourceArchive } from "../packages/hub/src/customization-source.js";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AssistantEntry, LiveDoc, type ConversationId } from "@earendil-works/pi-durable";
import type { TicketRecord } from "@kulo/protocol";
import type { KuloHub } from "@kulo/hub";
import type { KuloHubConfigOverrides } from "../packages/hub/src/config.js";
import {
  BOOT_GATE_FILENAME as BG_FILE, CRASH_LOOP_WINDOW_MS as CL_WIN, RESTART_GATE_CONTINUE_OPTION_ID as CONT_ID,
  RESTART_GATE_WAIT_TOKEN_PREFIX as WAIT_PFX, evaluateTicketRestartAutoResume as evalResume,
  isDeclaredReadOnlyTool as isRoTool, recordBootStart, recordGracefulShutdown,
  resolveBootGateLocalNodeId as resolveNodeId,
} from "../packages/hub/src/restart-gate.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { isSafeSyncRelativePath, TIER3_FIXED_FILES } from "../packages/hub/src/cluster-sync-extras.js";
import { hasFailoverTrustGuard } from "../packages/hub/src/hub-kernel-ports.js";
import { appendTicketOutwardAction } from "../packages/hub/src/task-recovery.js";
import {
  createHubFixture, isOrchestratorContext as isOrch, reportTurn, textTurn, toolTurn,
  waitForTicketStatus as waitStatus, type ScriptedFn,
} from "./helpers/hub-harness.js";
import { defaultMockRolesAndClients } from "./helpers/mock-external-worker.js";
import {
  createDeferred, createGate, makeExecutable, readJson, registerCleanup,
  stubEnv, useTempDir, waitFor, writeFile, writeJson, writeTree,
} from "./helpers/temp-env.js";

afterEach(() => vi.restoreAllMocks());

const j = path.join;
const [ex, ln, ch] = [fs.existsSync, fs.symlinkSync, fs.chmodSync];
const md = (p: string) => fs.mkdirSync(p, { recursive: true });
const td = (p = "kulo-rec-") => useTempDir(p);
const rf = (p: string) => fs.readFileSync(p, "utf8");
const perm = (p: string) => fs.statSync(p).mode & 0o777;
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const is = (a: unknown, b: unknown) => expect(a).toBe(b);
const mo = (a: unknown, b: object) => expect(a).toMatchObject(b);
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

function recFx(dataVersion?: number) {
  const dir = td();
  const dataDir = j(dir, "data");
  const mgr = mkMgr(dataDir, { dataVersion });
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
  const f = recFx(opts?.dataVersion);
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
    eq([
      redactDiagnosticText('Authorization: Bearer sec-h\n{"apiKey":"sec-j","password":"sec-p"}').includes("sec-"),
      redactDiagnosticText(`sourceTreeHash=${"a".repeat(64)}`).includes("a".repeat(64)),
    ], [false, true]);
    const f = recFx();
    const base = await f.pl("v1");
    const ident = readReleaseIdentity(base.root);
    eq([base.manifest.files.length, readReleaseManifest(base.root), ident, ident.entryFiles.length, "files" in ident],
      [2, base.manifest, releaseIdentity(base.manifest), 2, false]);
    await f.init(base);
    const linked = await f.pl("linked");
    writeFile(j(linked.root, "packages/tool/index.js"), "export const linked = true;\n");
    md(j(linked.root, "node_modules"));
    ln("../packages/tool", j(linked.root, "node_modules/tool"), "dir");
    ln("runtime.js", j(linked.root, "dist/runtime-link.js"), "file");
    const lm = await mkMan(linked.root, "linked");
    is(lm.files.filter((e) => e.kind === "symlink").length, 2);
    const reordered = JSON.parse(JSON.stringify(lm, (_k, v) =>
      v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).reverse()) : v));
    eq(validateReleaseManifest(reordered), lm);
    writeJson(j(linked.root, "kulo-release.json"), reordered);
    eq(readReleaseManifest(linked.root), lm);
    await verifyRelease(linked.root, reordered);
    const staged = await f.mgr.stageRelease(linked.root, lm, { schedule: true });
    eq([
      fs.readlinkSync(j(staged.root, "node_modules/tool")),
      fs.readlinkSync(j(staged.root, "dist/runtime-link.js")),
      rf(j(staged.root, "node_modules/tool/index.js")).includes("linked"),
    ], ["../packages/tool", "runtime.js", true]);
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
    fs.unlinkSync(j(base.root, ".env"));
    for (const rel of [
      "dist/.env", "dist/.env.local", "dist/.ENV", "dist/runtime-token",
      "web/dist/credentials.json", "web/dist/Credentials.json",
      "packages/sub/.npmrc", "sub/connection.json", "dist/.git/HEAD",
    ]) {
      writeFile(j(base.root, rel), "secret");
      await rejCode(mkMan(base.root, "v2"), "private_release_content");
      fs.rmSync(j(base.root, rel.endsWith("/HEAD") ? "dist/.git" : rel), { recursive: true, force: true });
      const forged = structuredClone(base.manifest);
      forged.files.push({ path: rel, kind: "file", size: 6, sha256: "b".repeat(64), executable: false });
      forged.files.sort((a, b) => a.path.localeCompare(b.path, "en"));
      expect(() => validateReleaseManifest(forged)).toThrow(/私有配置/);
    }
    const symForged = structuredClone(base.manifest);
    symForged.files.push({ path: "dist/sneaky-link", kind: "symlink", size: 7, sha256: "c".repeat(64), target: "../.env" });
    symForged.files.sort((a, b) => a.path.localeCompare(b.path, "en"));
    expect(() => validateReleaseManifest(symForged)).toThrow(/私有配置/);
    const f2 = recFx();
    const p = await f2.pl("native");
    makeExecutable(p.root, "dist/helper");
    const m = await mkMan(p.root, "native", { sourceTreeHash: "a".repeat(64) });
    eq([m.files.find((e) => e.path === "dist/helper")?.executable, releaseIdentity(m).sourceTreeHash], [true, "a".repeat(64)]);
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
    eq([
      staged.managed && staged.root !== v2.root, perm(j(staged.root, "dist/runtime.js")) & 0o222, await f.insp(),
    ], [true, 0, expect.objectContaining({ current: expect.objectContaining({ root: v1.root }), pending: expect.objectContaining({ id: v2.id }), storage: expect.objectContaining({ managedBytes: fileBytes(v2) }) })]);
    await rej(f.sched(await f.pl("v3"), { expectedBaseId: v1.id }), "已变化");
    is((await runCycle(f.mgr)).releaseId, v2.id);
    const active = await f.insp();
    eq([active, idsOf(active.history).includes(v1.id), (await runCycle(f.mgr)).releaseId], [
      expect.objectContaining({ current: expect.objectContaining({ id: v2.id }), pending: null }), true, v2.id,
    ]);
    await f.init(await f.pl("v4"));
    mo(await f.insp(), { current: { id: v2.id }, pending: null });
    const f2 = await initFx("b1");
    const b2 = await f2.pl("b2");
    await f2.init(b2);
    is((await f2.insp()).pending?.id, b2.id);
    // Reinstalling a fresh baseline after an earlier baseline failed and rolled back to an unmanaged backup must activate the new baseline.
    const b2Launch = await f2.mgr.prepareLaunch();
    is(b2Launch.releaseId, b2.id);
    is((await f2.mgr.markFailed(b2Launch.attemptId, new Error("ui-crash")))?.id, f2.base.id);
    const b3 = await f2.pl("b3");
    await f2.init(b3);
    is((await f2.insp()).pending?.id, b3.id);
    is((await runCycle(f2.mgr)).releaseId, b3.id);
    // Re-registering the previously quarantined b2 must not schedule it again.
    await f2.init(b2);
    is((await f2.insp()).pending, null);
    const f3 = await initFx("v1");
    const db = j(f3.dataDir, "hub/kulo.sqlite");
    writeFile(db, "keep-db");
    writeStateVer(f3.dataDir, f3.base.manifest.dataVersion);
    const bad = await f3.pl("v2");
    await f3.sched(bad);
    const badL = await f3.mgr.prepareLaunch();
    eq([
      (await f3.mgr.markFailed(badL.attemptId, new Error("api_key=sec-val")))?.id,
      (await f3.insp()).releases.find((r) => r.id === bad.id)?.status,
    ], [f3.base.id, "failed"]);
    await rej(f3.mgr.schedule(bad.id), "隔离");
    eq([rf(db), JSON.stringify(await f3.mgr.exportDiagnostics()).includes("sec-val"), (await f3.mgr.gc()).removed.includes(bad.id)], ["keep-db", false, true]);
    const afterGc = await f3.insp(f3.mk());
    eq([afterGc, idsOf(afterGc.releases).includes(bad.id), (await f3.mgr.prepareLaunch()).releaseId], [
      expect.objectContaining({ warnings: [], transaction: expect.objectContaining({ target: bad.id }) }), false, f3.base.id,
    ]);
  });

  it("enforces offline locks, CLI rollback/export, read-only inspect, and interruption budgets", async () => {
    const f = recFx();
    eq([(await f.insp()).initialized, await f.mgr.gc({ dryRun: true }), ex(f.dataDir)], [false, { removed: [], reclaimedBytes: 0 }, false]);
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
    eq([rb.exitCode, JSON.parse(rb.output).restored, exp.exitCode,
      readJson<{ inspection: { current: { id: string } } }>(diag).inspection.current.id,
      (await offline.repairInstructions()).includes("kulo-rescue")], [0, a.id, 0, a.id, true]);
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
    mo(await f.insp(offline), { initialized: true, warnings: [expect.any(String)] });
    await rej(offline.rollback(a.id), "索引损坏");
    is(rf(f.cat), "{broken");
    const f2 = await initFx("sole", false);
    await f2.mgr.prepareLaunch();
    const r1 = await f2.mk().prepareLaunch();
    eq([r1.releaseId, (await f2.insp(f2.mk())).current], [f2.base.id, expect.objectContaining({ status: "baseline", startupInterruptions: 1 })]);
    await finishLaunch(f2.mk(), r1.attemptId);
    is((await f2.insp(f2.mk())).current?.startupInterruptions, 0);
    for (const _ of [0, 1]) await f2.mk().prepareLaunch();
    await rejCode(f2.mk().prepareLaunch(), "startup_recovery_exhausted");
    eq([
      await f2.insp(f2.mk()),
      (await f2.cliDir("safe-mode")).exitCode,
      (await f2.insp(f2.mk())).current?.startupInterruptions,
    ], [expect.objectContaining({ session: null, current: expect.objectContaining({ status: "baseline", startupInterruptions: 2 }) }), 0, 0]);
    await runCycle(f2.mk());
  });

  it("enforces history slots, stable retention, external pruning, budgets, and crash intent replay", async () => {
    const f = await initFx("v0");
    const ids: string[] = [];
    for (let i = 1; i <= 5; i++) ids.push((await f.ship(`v${i}`)).id);
    const before = await f.insp();
    const dry = await f.mgr.gc({ dryRun: true });
    eq([before.history.length, dry.removed.length > 0, (await f.insp()).releases.length, (await f.mgr.gc()).removed],
      [2, true, 6, dry.removed]);
    const after = await f.insp();
    eq([after, after.history.length, after.releases.length, after.storage.managedBytes < before.storage.managedBytes], [
      expect.objectContaining({ current: expect.objectContaining({ id: ids.at(-1) }), baseline: expect.objectContaining({ root: f.base.root }) }),
      2, 3, true,
    ]);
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
    eq(idsOf((await fs2.insp(sMgr)).history), [rapid[1], stable.id]);
    for (const id of rapid) {
      await sMgr.rollback(id);
      const st = await fs2.insp(sMgr);
      eq([st.current?.id, st.history.length, idsOf(st.history).includes(stable.id),
        st.protectedReleaseIds.filter((x) => x !== sBase.id && x !== id).sort()], [id, 2, true, idsOf(st.history).sort()]);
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
    mo(fx.run(), { code: 1, result: { error: { code } } });
    is(ex(fx.called), false);
  };

  it("blocks cleanup when desktop is active or helper is absent", () => {
    const active = cleanupFx();
    writeJson(j(active.dataDir, "desktop-status.json"), { pid: process.pid });
    expectCliErr(active, "runtime_active");
    expectCliErr(cleanupFx(), "cleanup_runtime_unavailable");
  });

  it.runIf(process.platform === "darwin")("runs fixed helper only and guards invalid records, owners, locks, and tampering", () => {
    const ok = cleanupFx(true);
    mo(ok.run(), { code: 0, result: { recovered: 1, pending: [] } });
    eq([rf(ok.called).trim().split("\n"), ex(ok.attack), ex(ok.control), ex(ok.workRoot)], [["--cleanup", ok.marker, ok.neg], false, false, true]);
    const inv = cleanupFx(true);
    writeJson(inv.ownerFile, { ...inv.owner, cleanupCommand: ["/bin/sh", "-c", `printf unsafe > ${q(inv.attack)}`, inv.neg] });
    mo(inv.run(), { code: 1, result: { pending: [{ id: inv.id, reason: "invalid-record" }] } });
    eq([ex(inv.called), ex(inv.attack)], [false, false]);
    const live = cleanupFx(true, process.pid);
    mo(live.run(), { code: 1, result: { pending: [{ id: live.id, reason: "owner-active" }] } });
    is(ex(live.called), false);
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
    eq([
      fs.statSync(cur).size + fs.statSync(prev).size <= 2 * DESKTOP_LOG_FILE_BYTES,
      rf(cur).includes("secret-tok"), perm(cur),
    ], [true, false, 0o600]);
    const outLog = j(logDir, "outside");
    writeFile(outLog, "preserve");
    fs.unlinkSync(cur);
    ln(outLog, cur);
    expect(() => writeDesktopLog(logDir, "no")).toThrow("普通文件");
    is(rf(outLog), "preserve");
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
    const [appId, appName] = ["io.kulo.desktop", "Kulo"];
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
    stubEnv({ KULO_MODEL: "", KULO_DEFAULT_PROVIDER: "", KULO_API_KEY: "", OPENAI_API_KEY: "" });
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

const rgCtx = BACKGROUND_CONTEXT;
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const mkTicket = (over: Partial<TicketRecord> = {}): TicketRecord => ({
  id: "T-0001", commandId: "c1", title: "T", goal: "g", scope: "/tmp/p",
  role: "scout", status: "running", envId: "local", workspaceDir: "/tmp/p", readOnly: true,
  workerConversationId: 2, runEpoch: 1, createdAt: 1_000, updatedAt: 1_000, ...over,
});
const openRgHub = (root: string, respond: ScriptedFn, over: KuloHubConfigOverrides = {}) => {
  const { roles } = defaultMockRolesAndClients({ includeReadOnly: true });
  return createHubFixture({
    modelId: "gpt-4o", enableLocalEnv: true, respond,
    config: {
      stateDir: j(root, "s"), localEnvRoot: j(root, "w"), identityDir: j(root, "i"), maxConcurrentWorkers: 2,
      roles: Object.fromEntries(Object.entries(roles).map(([k, r]) => [k, { ...r, dispatchPolicy: undefined }])),
      ...over,
    },
  });
};
const waitAbort = (sig?: AbortSignal) => new Promise<void>((r) =>
  (sig?.aborted ? r() : sig?.addEventListener("abort", () => r(), { once: true })),
);
const stateOf = async (hub: KuloHub) => (await hub.harness.snapshot(KuloStateDoc, rgCtx))!;
const waitWait = (hub: KuloHub, id: string) => waitStatus(hub, id, "waiting", { timeoutMs: 10_000, requireClean: true });
const bgFlags = (b: { wasGracefulRestart: boolean; crashLoopTripped: boolean; recentUnexpectedBoots: readonly number[] }) =>
  [b.wasGracefulRestart, b.crashLoopTripped, b.recentUnexpectedBoots.length];

async function seedLegacyAndClose(
  root: string, commandId: string,
  opts: {
    over?: KuloHubConfigOverrides; readOnly?: boolean; deviceStateTouched?: boolean;
    tools?: ReturnType<typeof toolTurn>[]; mutate?: (hub: KuloHub, id: string) => Promise<void>;
  } = {},
) {
  const fx = await openRgHub(root, () => textTurn("ok"), opts.over);
  const conv = await fx.hub.harness.createConversation(
    { ownership: { kind: "ownerless" }, agent: { model: { provider: "openai", modelId: "gpt-4o" } } }, rgCtx,
  );
  await fx.hub.harness.commit(async (tx) => {
    for (const call of opts.tools ?? [toolTurn("read", { path: "README.md" })]) {
      await tx.appendEntry(AssistantEntry, conv.id, { model: [call] });
    }
    const s = await tx.doc(KuloStateDoc);
    const id = `T-${String(s.nextTicketNumber++).padStart(4, "0")}`;
    const ro = opts.readOnly ?? true;
    s.tickets[id] = mkTicket({
      id, commandId, title: commandId, role: ro ? "scout" : "coder", readOnly: ro, status: "running",
      envId: opts.over?.localEnvId ?? "local", workerConversationId: Number(conv.id),
      originConversationId: Number(fx.hub.rootConversation.id), originTopicId: "root",
      ...(opts.deviceStateTouched ? { deviceStateTouched: true } : {}),
    });
    s.conversationToTicket[String(conv.id)] = id;
    s.slots.holders.push(id);
  }, rgCtx);
  const tid = `T-${String(((await stateOf(fx.hub)).nextTicketNumber) - 1).padStart(4, "0")}`;
  if (opts.mutate) await opts.mutate(fx.hub, tid);
  await fx.close();
  return tid;
}

describe("boot-gate persistence & read-only auto-resume proof", () => {
  it("persists graceful markers, rejects cross-node/symlinks & enforces crash-loop", () => {
    eq([isSafeSyncRelativePath(BG_FILE), (TIER3_FIXED_FILES as readonly string[]).includes(BG_FILE)], [false, false]);
    const [dir, standby, loop] = [td("kulo-rg-"), td("kulo-rg-"), td("kulo-rg-")];
    const t0 = 1_700_000_000_000;
    const gp = (d: string) => j(d, BG_FILE);
    const boot = (d: string, dt: number, node = "node-a") => recordBootStart(d, node, t0 + dt);

    const b1 = boot(dir, 0);
    eq(bgFlags(b1), [false, false, 0]);
    recordGracefulShutdown(dir, "node-a", b1.bootId, t0 + 1_000);
    mo(readJson(gp(dir)), { kind: "graceful", localNodeId: "node-a", bootId: b1.bootId });
    const b2 = boot(dir, 2_000);
    eq([bgFlags(b2), b2.bootId !== b1.bootId], [[true, false, 0], true]);
    mo(readJson(gp(dir)), { kind: "running", localNodeId: "node-a", bootId: b2.bootId });
    const b3 = boot(dir, 3_000);
    eq([b3.wasGracefulRestart, b3.crashLoopTripped, b3.recentUnexpectedBoots], [false, false, [t0 + 3_000]]);

    recordGracefulShutdown(dir, "node-p1", b2.bootId, t0 + 3_500);
    fs.copyFileSync(gp(dir), gp(standby));
    const sb = boot(standby, 4_000, "node-s2");
    eq([sb.wasGracefulRestart, sb.localNodeId, sb.crashLoopTripped], [false, "node-s2", false]);
    writeJson(j(standby, "devices.json"), { version: 1, hubId: "h1", enabled: true, localNodeId: "node-s2", devices: [] });
    eq([resolveNodeId(standby), resolveNodeId(standby, "explicit")], ["node-s2", "explicit"]);

    boot(loop, 0);
    const [u1, u2, u3] = [boot(loop, 10_000), boot(loop, 60_000), boot(loop, 60_000 + CL_WIN + 1_000)];
    eq([bgFlags(u1), bgFlags(u2), bgFlags(u3)], [[false, false, 1], [false, true, 2], [false, false, 1]]);

    const out = j(td("kulo-rg-"), "fake.json");
    writeJson(out, { version: 1, kind: "graceful", localNodeId: "node-a", bootId: "b", at: t0 });
    fs.rmSync(gp(loop), { force: true });
    ln(out, gp(loop));
    expect(boot(loop, 60_000 + CL_WIN + 5_000).wasGracefulRestart).toBe(false);
  });

  it("enforces read-only whitelist & fails closed on every negative condition", () => {
    const base = {
      ticket: mkTicket(), oldEpoch: 1, wasGracefulRestart: true, bootWasFailover: false,
      crashLoopTripped: false, executedTools: ["read", "web_search", "kulo_skill_read"] as readonly string[],
      historyVerified: true, hasActiveSubagents: false,
    };
    mo(evalResume(base), { action: "auto_resume", reasons: [] });
    for (const ro of ["read", "web_fetch"]) expect(isRoTool(ro)).toBe(true);
    const unsafe = ["write", "edit", "bash", "kulo_browser", "kulo_desktop", "kulo_connection_use", "kulo_subagent"];
    for (const t of unsafe) expect(isRoTool(t)).toBe(false);
    const negs: Array<[Partial<typeof base>, string]> = [
      [{ bootWasFailover: true }, "failover"],
      [{ crashLoopTripped: true }, "crash_loop"],
      [{ wasGracefulRestart: false }, "unexpected_restart"],
      [{ ticket: mkTicket({ readOnly: false }) }, "not_read_only"],
      [{ ticket: mkTicket({ deviceStateTouched: true }) }, "device_state_touched"],
      [{ ticket: mkTicket({ outwardActions: [{ runEpoch: 1, kind: "connection", label: "POST", at: 1 }] }) }, "outward_actions"],
      [{ executedTools: undefined }, "unverified_history"],
      [{ hasActiveSubagents: true }, "active_subagents"],
      ...unsafe.map((t): [Partial<typeof base>, string] => [{ executedTools: ["read", t] }, "non_read_only_tools"]),
    ];
    for (const [patch, reason] of negs) {
      mo(evalResume({ ...base, ...patch }), { action: "require_user_review", reasons: expect.arrayContaining([reason]) });
    }
  });
});

describe("Hub restart auto-resume gate integration", () => {
  it("rechecks legacy read-only work without guessing an executor and blocks failover, outwardActions & cross-node", async () => {
    const posRoot = td("kulo-rg-");
    const posId = await seedLegacyAndClose(posRoot, "rg-pos");
    let legacyRuns = 0;
    const { hub: posHub } = await openRgHub(posRoot, req => {
      if (!isOrch(req)) legacyRuns++;
      return textTurn("ok");
    });
    eq([posHub.bootGate.wasGracefulRestart, posHub.bootGate.bootWasFailover, posHub.bootGate.crashLoopTripped], [true, false, false]);
    const posSettled = await waitStatus(posHub, posId, "failed", { timeoutMs: 10_000 });
    expect(posSettled.latestReport?.summary).toContain("旧任务没有可核对的执行者");
    expect(posSettled.memberExecution).toBeUndefined();
    expect(legacyRuns).toBe(0);
    expect(posSettled.runEpoch).toBeGreaterThanOrEqual(2);

    const verifyBlocked = async (root: string, id: string, checkBoot: (h: KuloHub) => void, over?: KuloHubConfigOverrides) => {
      let calls = 0;
      const { hub } = await openRgHub(root, async () => ((calls += 1), textTurn("NO")), over);
      checkBoot(hub);
      const t = await waitWait(hub, id);
      await pause(200);
      eq([calls, t.status, t.cleanupPending, t.waiting?.reason], [0, "waiting", false, "user"]);
      return t;
    };

    const fRoot = td("kulo-rg-");
    const fId = await seedLegacyAndClose(fRoot, "rg-c1");
    writeJson(j(fRoot, "s", "failover-trust-guard.json"), { reason: "failover", promotedAt: Date.now() });
    expect(hasFailoverTrustGuard(j(fRoot, "s"))).toBe(true);
    const ft = await verifyBlocked(fRoot, fId, (h) => eq([hasFailoverTrustGuard(j(fRoot, "s")), h.bootGate.bootWasFailover], [false, true]));
    expect(ft.waiting?.detail).toContain("故障接管");

    const oRoot = td("kulo-rg-");
    let oldEpoch = 0;
    const oId = await seedLegacyAndClose(oRoot, "rg-c2", {
      mutate: (h, tid) => h.harness.commit(async (tx) => {
        const t = (await tx.doc(KuloStateDoc)).tickets[tid]!;
        oldEpoch = t.runEpoch;
        appendTicketOutwardAction(t, { runEpoch: oldEpoch, kind: "connection", label: "http:POST webhook/dispatch", at: Date.now() });
      }, rgCtx),
    });
    const ot = await verifyBlocked(oRoot, oId, (h) => expect(h.bootGate.wasGracefulRestart).toBe(true));
    eq([ot.runEpoch > oldEpoch, ot.waiting?.waitToken, ot.waiting?.detail?.includes("http:POST webhook/dispatch")], [true, `${WAIT_PFX}${oldEpoch}`, true]);

    const nRoot = td("kulo-rg-");
    const nId = await seedLegacyAndClose(nRoot, "rg-c4", {
      over: { localEnvId: "node-p1" },
      mutate: (h, tid) => h.harness.commit(async (tx) => { (await tx.doc(KuloStateDoc)).tickets[tid]!.envId = "node-s2"; }, rgCtx),
    });
    mo(readJson(nRoot, "s", BG_FILE), { kind: "graceful", localNodeId: "node-p1" });
    await verifyBlocked(nRoot, nId, (h) => eq([h.bootGate.localNodeId, h.bootGate.wasGracefulRestart], ["node-s2", false]), { localEnvId: "node-s2" });
  });

  it("blocks writable/browser tickets & deduplicates concurrent Continue clicks", async () => {
    const root = td("kulo-rg-");
    const fx1 = await openRgHub(root, () => textTurn("ok"));
    const [wConv, bConv] = await Promise.all([
      fx1.hub.harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: "openai", modelId: "gpt-4o" } } }, rgCtx),
      fx1.hub.harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: "openai", modelId: "gpt-4o" } } }, rgCtx),
    ]);
    await fx1.hub.harness.commit(async (tx) => {
      await tx.appendEntry(AssistantEntry, wConv.id, { model: [toolTurn("read", { path: "README.md" })] });
      await tx.appendEntry(AssistantEntry, bConv.id, { model: [toolTurn("kulo_browser", { action: "click", ref: "@e1" })] });
      const s = await tx.doc(KuloStateDoc);
      s.tickets["T-0001"] = mkTicket({
        id: "T-0001", commandId: "rg-w", title: "w-job", role: "coder", readOnly: false, status: "running",
        workerConversationId: Number(wConv.id), originConversationId: Number(fx1.hub.rootConversation.id), originTopicId: "root",
      });
      s.tickets["T-0002"] = mkTicket({
        id: "T-0002", commandId: "rg-b", title: "b-job", role: "scout", readOnly: true, status: "running", deviceStateTouched: true,
        workerConversationId: Number(bConv.id), originConversationId: Number(fx1.hub.rootConversation.id), originTopicId: "root",
      });
      s.nextTicketNumber = 3;
      s.conversationToTicket[String(wConv.id)] = "T-0001";
      s.conversationToTicket[String(bConv.id)] = "T-0002";
      s.slots.holders.push("T-0001", "T-0002");
    }, rgCtx);
    await fx1.close();

    let workerCalls = 0;
    const { hub } = await openRgHub(root, async (req) => {
      if (isOrch(req)) return textTurn("ok");
      workerCalls += 1;
      return reportTurn("done");
    });
    expect(hub.bootGate.wasGracefulRestart).toBe(true);
    const [w, b] = await Promise.all([waitWait(hub, "T-0001"), waitWait(hub, "T-0002")]);
    await pause(200);
    eq([workerCalls, b.waiting?.reason, b.waiting?.detail?.includes("浏览器"), w.waiting?.waitToken?.startsWith(WAIT_PFX)], [0, "user", true, true]);
    const opt = w.waiting?.options?.find((o) => o.id === CONT_ID);
    expect(opt).toBeDefined();
    const steer = (commandId: string) => hub.deliverClientMessage({
      type: "ticket.steer", ticketId: "T-0001", commandId, text: opt!.value!, decisionOptionId: CONT_ID,
    });
    const [r1, r1Dup, r2] = await Promise.all([steer("c-1"), steer("c-1"), steer("c-2")]);
    eq(r1Dup.deduplicated, true);
    void r1;
    void r2;
    const wDone = await waitStatus(hub, "T-0001", "failed", { timeoutMs: 10_000 });
    await steer("c-3");
    await pause(150);
    const wFinal = (await stateOf(hub)).tickets["T-0001"]!;
    eq([wFinal.runEpoch, workerCalls, wFinal.memberExecution], [w.runEpoch + 1, 0, undefined]);
    expect(wDone.latestReport?.summary).toContain("请明确选择当前成员后重新发起");
  });

  it("trips crash-loop fuse, redacts sentinel secrets & preserves externalExecution", async () => {
    const root = td("kulo-rg-");
    const runStarted = createDeferred();
    const fx1 = await openRgHub(root, async (_req, call) => {
      runStarted.resolve();
      await waitAbort(call.options?.signal);
      return textTurn("interrupted");
    });
    void fx1.hub.sendUserMessage("logs", { requestId: "cl-turn" });
    await runStarted.promise;
    expect((await fx1.hub.harness.snapshot(LiveDoc, fx1.hub.rootConversation.id, rgCtx))?.run).toBeDefined();

    const [oaSec, vSec] = ["sk-test-sentinel-1234567890abcdefghijklmnop", "kulo-vault-sentinel-secret-9988776655"];
    await fx1.hub.connectionManager.save({
      kind: "api-key", name: "API", url: "https://api.example.com", authType: "bearer", secrets: { apiKey: vSec },
    });
    const dirty = mkTicket({
      id: "T-SENTINEL",
      outwardActions: [{ runEpoch: 1, kind: "connection", label: `POST key=${oaSec} tok=${vSec}`, at: Date.now() }],
    });
    const dec = evalResume({
      ticket: dirty, oldEpoch: 1, wasGracefulRestart: true, bootWasFailover: false, crashLoopTripped: false,
      executedTools: ["read"], historyVerified: true, redact: (t) => fx1.hub.connectionManager.redact(t),
    });
    eq([dec.action, dec.waitingDetail?.includes(oaSec), dec.waitingDetail?.includes(vSec)], ["require_user_review", false, false]);
    await expect(fx1.hub.harness.commit(async (tx) => {
      const s = await tx.doc(KuloStateDoc);
      s.tickets["T-SENTINEL"] = {
        ...dirty, outwardActions: [], status: "waiting",
        waiting: {
          reason: "user", since: Date.now(), detail: dec.waitingDetail,
          waitToken: dec.action === "require_user_review" ? dec.waitToken : undefined,
          options: dec.action === "require_user_review" ? dec.waitingOptions : undefined,
        },
      };
      s.tickets["T-EXT-1"] = mkTicket({
        id: "T-EXT-1", status: "running", readOnly: false, runEpoch: 3,
        externalExecution: {
          binding: { kind: "codex", envId: "local", capabilities: { resume: true, streaming: true } },
          instructions: "check", runId: "kulo:ext:T-EXT-1:3", sessionId: "sess-1", allowSubagents: false,
        },
      });
    }, rgCtx)).resolves.toBeUndefined();
    expect((await stateOf(fx1.hub)).tickets["T-SENTINEL"]?.waiting?.detail).toBe(dec.waitingDetail);
    await fx1.close();

    const now = Date.now();
    writeJson(j(root, "s", BG_FILE), {
      version: 1, kind: "running", localNodeId: "local", bootId: "c1",
      startedAt: now - 30_000, at: now - 30_000, recentUnexpectedBoots: [now - 30_000],
    });
    let outbound = 0;
    const { hub } = await openRgHub(root, async () => ((outbound += 1), textTurn("ok")));
    eq(bgFlags(hub.bootGate), [false, true, 2]);
    await pause(200);
    expect(outbound).toBe(0);
    const live = await hub.harness.snapshot(LiveDoc, hub.rootConversation.id, rgCtx);
    eq([live?.run, live?.runFailure?.reason], [undefined, "aborted"]);
    const after = await stateOf(hub);
    mo(after.tickets["T-EXT-1"], { status: "running", runEpoch: 3 });
    eq([after.tickets["T-EXT-1"]?.waiting, after.slots.holders.includes("T-EXT-1")], [undefined, true]);
    expect((await hub.retryTurn("root", "manual-retry")).retried).toBe(true);
    await hub.rootConversation.waitForIdle(rgCtx);
    expect(outbound).toBe(1);
  });

  it("rejects Object.prototype subcommand names in runRecoveryCli with invalid_arguments", async () => {
    const f = await initFx("proto-cli");
    for (const badCmd of ["toString", "constructor", "valueOf", "hasOwnProperty", "__proto__", "prototype"]) {
      const res = await cli(badCmd, "--data-dir", f.dataDir);
      expect(res.exitCode).toBe(1);
      expect(JSON.parse(res.output)).toMatchObject({ error: { code: "invalid_arguments" } });
    }
  });
});
