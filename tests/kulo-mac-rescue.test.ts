import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  RecoveryManager, assertMacReplacement, createReleaseManifest, inspectMacStartup, pinMacReplacement,
  provisionMacRescueKit, readReleaseIdentity, replaceMacApplication, writeReleaseManifest,
} from "@kulo/recovery";
import { recordInstallerBackup } from "../packages/desktop/scripts/installer-history.mjs";
import { runRecoveryCli } from "../packages/recovery/src/bin.js";
import { LocalInstanceOwner } from "../packages/env/src/local-instance.js";

// These two operations alone require signed macOS fixtures. Spawned CLI tests use the real verifier.
const checkSignature = vi.hoisted(() => vi.fn());
const copyApplication = vi.hoisted(() => vi.fn());
const defaultCopy = (src: string, dest: string) => fsp.cp(src, dest, { recursive: true });
copyApplication.mockImplementation(defaultCopy);
vi.mock("../packages/recovery/src/mac-signature.js", () => ({
  checkMacSignature: checkSignature,
  copyMacApplication: copyApplication,
}));

const tmp: string[] = [];
afterEach(() => {
  checkSignature.mockReset();
  copyApplication.mockReset();
  copyApplication.mockImplementation(defaultCopy);
  for (const dir of tmp.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
const rootOf = (bundle: string) => join(bundle, "Contents/Resources/app");
const PROTECTED_SQLITE = "protected-sqlite-v1" as const;
type StorageFormatOpt = typeof PROTECTED_SQLITE | null;

async function sample(opts: { baseFormat?: StorageFormatOpt; brokenFormat?: StorageFormatOpt; withBroken?: boolean } = {}) {
  const { baseFormat = PROTECTED_SQLITE, brokenFormat = PROTECTED_SQLITE, withBroken = true } = opts;
  const dir = fs.realpathSync(fs.mkdtempSync(join(os.tmpdir(), "kulo-offline-")));
  tmp.push(dir);
  const dataDir = join(dir, "data");
  const target = join(dir, "Kulo.app"), backup = join(dir, ".Kulo.backup-123.app");
  const mgr = new RecoveryManager(dataDir, { shellVersion: "1.0.0" });
  const marker = join(dataDir, "hub/state-version.json");
  fs.mkdirSync(join(dataDir, "hub"), { recursive: true });
  fs.writeFileSync(marker, '{"version":4,"preparedAt":0}');
  fs.writeFileSync(join(dataDir, "hub/attachment"), "new data");
  async function install(name: string, format: StorageFormatOpt) {
    const app = rootOf(target);
    for (const [file, body] of Object.entries({
      "Contents/MacOS/Kulo": name,
      "Contents/Resources/runtime/node": "node",
      "Contents/Resources/runtime/kulo-rescue": "launcher",
      "Contents/Resources/runtime/recovery/bin.js": "bin",
      "Contents/Resources/runtime/recovery/index.js": "index",
      "Contents/Resources/app/web/dist/index.html": name,
      "Contents/Resources/app/dist/runtime.js": "console.log(" + JSON.stringify(name) + ")",
      "Contents/Resources/app/dist/service.js": name,
      "Contents/Info.plist": `<plist version="1.0"><dict><key>CFBundleName</key><string>${name}</string></dict></plist>`,
      "Contents/_CodeSignature/CodeResources": `<plist version="1.0"><dict><key>seal</key><string>${name}</string></dict></plist>`,
    })) {
      fs.mkdirSync(join(target, file, ".."), { recursive: true });
      fs.writeFileSync(join(target, file), body, { mode: 0o755 });
    }
    writeReleaseManifest(app, await createReleaseManifest(app, {
      version: "1.0.0", kind: "custom", shellVersion: "1.0.0", ...(format ? { storageFormat: format } : {}),
    }));
    return mgr.initializeBaseline(app, readReleaseIdentity(app));
  }
  const base = await install("previous", baseFormat);
  const attempt = await mgr.prepareLaunch();
  await mgr.markReady(attempt.attemptId);
  await mgr.markStopped(attempt.attemptId);
  const args = ["restore-app", "--backup", backup, "--data-dir", dataDir, "--json"];
  const run = async (...flags: string[]) => JSON.parse((await runRecoveryCli([...args, ...flags])).output);
  if (!withBroken) return { dir, dataDir, target, backup, args, run, mgr, marker, base, broken: base };
  fs.renameSync(target, backup);
  await recordInstallerBackup(backup);
  await mgr.relocateRelease(base.id, rootOf(backup));
  const broken = await install("broken", brokenFormat);
  fs.rmSync(join(target, "Contents/Resources/runtime"), { recursive: true });
  fs.rmSync(join(target, "Contents/MacOS/Kulo"));
  return { dir, dataDir, target, backup, args, run, mgr, marker, base, broken };
}

describe.skipIf(process.platform === "win32")("independent desktop rescue", () => {
  it("requires a matching fresh launch, running child and unchanged session even for the same version", async () => {
    const { dataDir, target, backup, run, mgr, base, broken } = await sample();
    expect((await run("--apply")).applied).toBe(true);
    const since = Date.now();
    const launch = await mgr.prepareLaunch();
    const check = () => inspectMacStartup(dataDir, target, base.id, since);
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 15000)"], { stdio: "ignore" });
    try {
      await mgr.trackProcess(launch.attemptId, child.pid!);
      const write = (extra = {}) => fs.writeFileSync(join(dataDir, "desktop-status.json"), JSON.stringify({
        mode: "installed", compositionId: base.id, pid: process.pid, runtimePid: child.pid,
        inventoryHash: base.manifest.inventoryHash, attemptId: launch.attemptId, ...extra,
      }));
      write();
      expect(await check()).toBe("unverified");
      await mgr.markReady(launch.attemptId);
      expect(await check()).toBe("running");
      expect(await inspectMacStartup(dataDir, target, broken.id, since)).toBe("unverified");
      expect(await inspectMacStartup(dataDir, backup, base.id, since)).toBe("unverified");
      const snapshot = await mgr.inspect();
      expect(await inspectMacStartup(dataDir, target, base.id, snapshot.session!.startedAt + 1)).toBe("unverified");
      for (const extra of [{ mode: "attached" }, { recovered: true }, { attemptId: "other" }, { runtimePid: process.pid }]) {
        write(extra);
        expect(await check()).toBe("unverified");
      }
      write();
      const changed = structuredClone(snapshot);
      changed.session!.attemptId = "another-attempt";
      const inspect = vi.spyOn(RecoveryManager.prototype, "inspect")
        .mockResolvedValueOnce(snapshot).mockResolvedValueOnce(changed);
      try { expect(await check()).toBe("unverified"); }
      finally { inspect.mockRestore(); }
    } finally {
      const exit = new Promise<void>(resolve => child.once("exit", () => resolve()));
      if (child.kill()) await exit;
    }
    expect(await check()).toBe("unverified");
    await mgr.markStopped(launch.attemptId);
  });

  it("keeps the running version when a detached job carries only a matching version number", async () => {
    const { dir, dataDir, target, run } = await sample();
    expect((await run("--apply")).applied).toBe(true);
    const source = join(dir, "other-build");
    fs.cpSync(target, source, { recursive: true });
    fs.writeFileSync(join(source, "Contents/MacOS/Kulo"), "different shell");
    const stale = { dataDir, target, source, expectedVersion: "1.0.0" };
    await expect(replaceMacApplication(stale as Parameters<typeof replaceMacApplication>[0]))
      .rejects.toMatchObject({ code: "release_changed" });
    expect(fs.readFileSync(join(target, "Contents/MacOS/Kulo"), "utf8")).toBe("previous");
  });

  it("checks a registered copy, requires explicit apply and restores the app with a failed shell and runtime", async () => {
    const { target, backup, mgr, dataDir, run, base, broken } = await sample();
    const before = fs.readFileSync(join(dataDir, "recovery/catalog.json"));
    expect(await run()).toMatchObject({ verified: base.id, applied: false });
    expect(fs.readFileSync(join(dataDir, "recovery/catalog.json"))).toEqual(before);
    expect(fs.existsSync(join(target, "Contents/MacOS/Kulo"))).toBe(false);
    const done = await run("--apply");
    expect(done).toMatchObject({ restored: base.id, applied: true, restartRequired: true });
    expect(execFileSync(process.execPath, [join(rootOf(target), "dist/runtime.js")], { encoding: "utf8" }).trim()).toBe("previous");
    expect(fs.existsSync(rootOf(backup))).toBe(true);
    const info = await mgr.inspect();
    expect(info.current?.root).toBe(rootOf(target));
    expect(info.pending).toBeNull();
    expect(info.baseline?.id).toBe(base.id);
    const failed = info.releases.find(r => r.id === broken.id)!;
    expect(failed.status).toBe("failed");
    expect(fs.readFileSync(join(failed.root, "dist/service.js"), "utf8")).toBe("broken");
    expect(fs.readFileSync(join(dataDir, "hub/attachment"), "utf8")).toBe("new data");
  });

  it("keeps an independent CLI during a same-version replacement and can recover before the new shell ever registers", async () => {
    const { dir, base, run, target, dataDir, mgr } = await sample();
    expect((await run("--apply")).applied).toBe(true);
    const runtime = join(target, "Contents/Resources/runtime");
    fs.copyFileSync(process.execPath, join(runtime, "node"), fs.constants.COPYFILE_FICLONE);
    fs.chmodSync(join(runtime, "node"), 0o755);
    fs.writeFileSync(join(runtime, "kulo-rescue"), '#!/bin/sh\nd=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)\nexec "$d/node" "$d/recovery/bin.js" "$@"\n');
    fs.writeFileSync(join(runtime, "NODE-LICENSE"), "fixture");
    fs.writeFileSync(join(runtime, "recovery/package.json"), '{"type":"module"}');
    for (const file of ["mac-rescue.js", "kulo-cleanup-runtime.json", "macos-worker-cleanup"]) {
      fs.writeFileSync(join(runtime, "recovery", file), "fixture");
    }
    await build({ entryPoints: ["packages/recovery/src/bin.ts", "packages/recovery/src/index.ts"],
      outdir: join(runtime, "recovery"), platform: "node", format: "esm", bundle: true });
    const kit = await provisionMacRescueKit(dataDir, target);
    expect(fs.statSync(join(kit, "node")).ino).not.toBe(fs.statSync(join(runtime, "node")).ino);
    const source = join(dir, "incoming");
    fs.cpSync(target, source, { recursive: true, mode: fs.constants.COPYFILE_FICLONE });
    fs.writeFileSync(join(rootOf(source), "dist/service.js"), "candidate");
    writeReleaseManifest(rootOf(source), await createReleaseManifest(rootOf(source), {
      version: "1.0.0", kind: "custom", shellVersion: "1.0.0", storageFormat: PROTECTED_SQLITE,
    }));
    const expectedPin = await pinMacReplacement({ target, source, expectedVersion: "1.0.0" });
    expect(expectedPin).toMatch(/^[0-9a-f]{64}$/);
    await expect(replaceMacApplication({ dataDir, target, source, expectedVersion: "1.1.0", expectedPin }))
      .rejects.toMatchObject({ code: "incompatible_release" });
    const swap = await replaceMacApplication({ dataDir, target, source, expectedVersion: "1.0.0", expectedPin });
    expect(swap.releaseId).toBe(readReleaseIdentity(rootOf(source)).id);
    expect(swap.releaseId).not.toBe(base.id);
    fs.rmSync(join(target, "Contents"), { recursive: true });
    const cli = join(dataDir, "recovery/rescue/kulo-rescue");
    const versions = JSON.parse(execFileSync(cli, ["versions", "--json", "--data-dir", dataDir], {
      cwd: dir, env: { HOME: dir, PATH: "/usr/bin:/bin" }, encoding: "utf8",
    }));
    expect(versions.releases.find((r: { id: string }) => r.id === base.id).root).toBe(rootOf(swap.backup));
    const result = await runRecoveryCli(["restore-app", "--data-dir", dataDir, "--backup", swap.backup, "--apply"]);
    expect(JSON.parse(result.output)).toMatchObject({ restored: base.id, applied: true });
    expect((await mgr.inspect()).current?.root).toBe(rootOf(target));
    expect(fs.readFileSync(join(rootOf(target), "dist/service.js"), "utf8")).toBe("previous");
  });

  it("restores a previous shell even if a failed reinstall shared the exact same runtime identity", async () => {
    const { dir, dataDir, target, base, run, mgr } = await sample();
    expect((await run("--apply")).applied).toBe(true);
    const source = join(dir, "incoming");
    fs.cpSync(target, source, { recursive: true });
    fs.writeFileSync(join(source, "Contents/MacOS/Kulo"), "replaced shell");
    const expectedPin = await pinMacReplacement({ target, source });
    const { backup } = await replaceMacApplication({ dataDir, target, source, expectedPin });
    const root = rootOf(target);
    await mgr.initializeBaseline(root, readReleaseIdentity(root));
    const attempt = await mgr.prepareLaunch();
    await mgr.markFailed(attempt.attemptId, "renderer timeout");
    const result = await runRecoveryCli(["restore-app", "--data-dir", dataDir, "--backup", backup, "--apply"]);
    expect(JSON.parse(result.output)).toMatchObject({ restored: base.id });
    expect(fs.readFileSync(join(target, "Contents/MacOS/Kulo"), "utf8")).toBe("previous");
    expect((await mgr.prepareLaunch()).releaseId).toBe(base.id);
  });

  it("recovers a power loss after moving the old bundle but before committing its new location", async () => {
    const { dir, dataDir, target, base, run, mgr } = await sample();
    expect((await run("--apply")).applied).toBe(true);
    const backup = join(dir, ".Kulo.backup-456.app");
    fs.renameSync(target, backup);
    await recordInstallerBackup(backup);
    expect((await mgr.inspect()).baseline?.root).toBe(rootOf(target));
    const result = await runRecoveryCli(["restore-app", "--data-dir", dataDir, "--backup", backup, "--apply"]);
    expect(JSON.parse(result.output)).toMatchObject({ restored: base.id });
    expect(fs.readFileSync(join(target, "Contents/MacOS/Kulo"), "utf8")).toBe("previous");
    expect(fs.existsSync(backup)).toBe(true);
  });

  it("leaves the old installation running when only an administrator can update it", async () => {
    const { target, run, dataDir, dir } = await sample();
    await run("--apply");
    const orig = fsp.access;
    const gate = vi.spyOn(fsp, "access").mockImplementation(async (file, mode) => {
      if (file === dir && mode === fs.constants.W_OK) throw Object.assign(new Error("denied"), { code: "EACCES" });
      return orig(file, mode);
    });
    try {
      await expect(provisionMacRescueKit(dataDir, target)).rejects.toMatchObject({
        code: "manual_update_required", message: expect.stringMatching(/管理员.*正式签名/),
      });
    } finally { gate.mockRestore(); }
    expect(fs.readFileSync(join(rootOf(target), "dist/service.js"), "utf8")).toBe("previous");
  });

  it("rejects an unsigned backup in the real standalone CLI, without using Kulo, the Hub or the network", async () => {
    const { dir, args, target } = await sample();
    const entry = join(dir, "rescue.mjs");
    await build({ entryPoints: ["packages/recovery/src/bin.ts"], outfile: entry, platform: "node", format: "esm", bundle: true });
    const result = spawnSync(process.execPath, [entry, ...args, "--apply"], { cwd: dir, env: { HOME: dir, PATH: "" }, encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stderr).error.code).toBe("invalid_bundle_signature");
    expect(fs.existsSync(join(target, "Contents/MacOS/Kulo"))).toBe(false);
  });

  it("refuses incompatible, active or unowned installations and keeps the damaged original", async () => {
    const { target, backup, run, marker, dataDir } = await sample();
    for (const version of [3, 5]) {
      const text = JSON.stringify({ version, preparedAt: 0 });
      fs.writeFileSync(marker, text);
      expect((await run("--apply")).error.code).toBe("incompatible_release");
      expect(fs.readFileSync(marker, "utf8")).toBe(text);
    }
    fs.unlinkSync(marker);
    expect((await run("--apply")).error.code).toBe("incompatible_release");
    fs.writeFileSync(marker, '{"version":4,"preparedAt":0}');
    const owner = LocalInstanceOwner.acquire({ directory: join(dataDir, "hub"), name: "hub" }, "busy");
    try { expect((await run("--apply")).error.code).toBe("runtime_active"); }
    finally { owner.close(); }
    fs.unlinkSync(backup + ".kulo-backup.json");
    expect((await run("--apply")).error.code).toBe("unowned_backup");
    expect(fs.readFileSync(join(rootOf(target), "dist/service.js"), "utf8")).toBe("broken");
  });

  it("puts the damaged app back if final verification fails and does not discard the backup", async () => {
    const { run, target, backup, dataDir } = await sample();
    const before = fs.readFileSync(join(dataDir, "recovery/catalog.json"));
    checkSignature.mockImplementation(async bundle => { if (bundle === target) throw new Error("synthetic verification error"); });
    expect((await run("--apply")).error.message).toContain("synthetic verification");
    expect(fs.readFileSync(join(dataDir, "recovery/catalog.json"))).toEqual(before);
    expect(fs.readFileSync(join(rootOf(backup), "dist/service.js"), "utf8")).toBe("previous");
    expect(fs.readFileSync(join(rootOf(target), "dist/service.js"), "utf8")).toBe("broken");
  });

  async function writePayload(bundle: string, service: string, format: StorageFormatOpt = PROTECTED_SQLITE) {
    fs.writeFileSync(join(rootOf(bundle), "dist/service.js"), service);
    writeReleaseManifest(rootOf(bundle), await createReleaseManifest(rootOf(bundle), {
      version: "1.0.0", kind: "custom", shellVersion: "1.0.0", ...(format ? { storageFormat: format } : {}),
    }));
  }

  async function prepareReplacement(service = "candidate") {
    const ctx = await sample();
    expect((await ctx.run("--apply")).applied).toBe(true);
    const source = join(ctx.dir, "incoming");
    fs.cpSync(ctx.target, source, { recursive: true });
    await writePayload(source, service);
    const snapshot = () => ({
      catalog: fs.readFileSync(join(ctx.dataDir, "recovery/catalog.json")),
      attachment: fs.readFileSync(join(ctx.dataDir, "hub/attachment"), "utf8"),
      marker: fs.readFileSync(ctx.marker, "utf8"),
      service: fs.readFileSync(join(rootOf(ctx.target), "dist/service.js"), "utf8"),
      shell: fs.readFileSync(join(ctx.target, "Contents/MacOS/Kulo"), "utf8"),
      ino: fs.lstatSync(ctx.target).ino,
      backups: fs.readdirSync(ctx.dir).filter(f => f.startsWith(".Kulo.backup-")).sort(),
    });
    const expectUnchanged = (before: ReturnType<typeof snapshot>) => {
      expect(snapshot()).toEqual(before);
      expect(fs.readdirSync(ctx.dir).filter(f => f.startsWith(".Kulo.stage-"))).toEqual([]);
    };
    const expectPinRejected = async (expectedPin: string) => {
      await expect(assertMacReplacement({ dataDir: ctx.dataDir, target: ctx.target, source, expectedVersion: "1.0.0", expectedPin })).rejects.toMatchObject({ code: "release_changed" });
      await expect(replaceMacApplication({ dataDir: ctx.dataDir, target: ctx.target, source, expectedVersion: "1.0.0", expectedPin })).rejects.toMatchObject({ code: "release_changed" });
    };
    return { ...ctx, source, snapshot, expectUnchanged, expectPinRejected };
  }

  it("pins only the inventory that passed the official release trial", async () => {
    const { target, source, snapshot, expectUnchanged } = await prepareReplacement();
    const before = snapshot();
    const expectedInventoryHash = readReleaseIdentity(rootOf(source)).inventoryHash;
    const opts = { target, source, expectedVersion: "1.0.0", expectedInventoryHash };
    await expect(pinMacReplacement(opts)).resolves.toMatch(/^[0-9a-f]{64}$/);
    await writePayload(source, "rebuilt after the test");
    await expect(pinMacReplacement(opts)).rejects.toThrow();
    expectUnchanged(before);
  });

  it("rejects missing or wrong replacement pins without touching target or active data", async () => {
    const { dataDir, target, source, snapshot, expectUnchanged, expectPinRejected } = await prepareReplacement();
    const expectedPin = await pinMacReplacement({ target, source, expectedVersion: "1.0.0" });
    expect(expectedPin).toMatch(/^[0-9a-f]{64}$/);
    const wrongPin = (expectedPin.startsWith("0") ? "1" : "0") + expectedPin.slice(1);
    const before = snapshot();
    await expect(assertMacReplacement({ dataDir, target, source, expectedVersion: "1.0.0", expectedPin })).resolves.toBeUndefined();
    for (const badPin of ["", undefined as unknown as string, wrongPin]) await expectPinRejected(badPin);
    await expect(replaceMacApplication({ dataDir, target, source, expectedVersion: "1.1.0", expectedPin })).rejects.toMatchObject({ code: "incompatible_release" });
    expectUnchanged(before);
  });

  it("rejects same-version payload drift and signed shell drift with identical runtime and payload", async () => {
    const { target, source, snapshot, expectUnchanged, expectPinRejected } = await prepareReplacement("candidate-a");
    const payloadPin = await pinMacReplacement({ target, source, expectedVersion: "1.0.0" });
    const before = snapshot();
    await writePayload(source, "candidate-b");
    await expectPinRejected(payloadPin);
    expectUnchanged(before);
    const shellPin = await pinMacReplacement({ target, source, expectedVersion: "1.0.0" });
    expect(shellPin).not.toBe(payloadPin);
    const identityBefore = readReleaseIdentity(rootOf(source));
    fs.writeFileSync(join(source, "Contents/MacOS/Kulo"), "other-signed-shell");
    fs.writeFileSync(join(source, "Contents/Info.plist"), `<plist version="1.0"><dict><key>CFBundleName</key><string>other-signed-shell</string></dict></plist>`);
    fs.writeFileSync(join(source, "Contents/_CodeSignature/CodeResources"), `<plist version="1.0"><dict><key>seal</key><string>other-signed-shell</string></dict></plist>`);
    expect(readReleaseIdentity(rootOf(source)).inventoryHash).toBe(identityBefore.inventoryHash);
    await expectPinRejected(shellPin);
    expectUnchanged(before);
  });

  it.each(["Contents/Info.plist", "Contents/_CodeSignature/CodeResources"])(
    "binds signed application metadata outside the Hub inventory (%s)", async file => {
      const { target, source, snapshot, expectUnchanged, expectPinRejected } = await prepareReplacement();
      const expectedPin = await pinMacReplacement({ target, source });
      const before = snapshot();
      fs.appendFileSync(join(source, file), "changed");
      await expectPinRejected(expectedPin);
      expectUnchanged(before);
    },
  );

  it("rejects replacement when target is replaced by a same-content copy on a new inode", async () => {
    const { dir, target, source, snapshot, expectUnchanged, expectPinRejected } = await prepareReplacement();
    const expectedPin = await pinMacReplacement({ target, source, expectedVersion: "1.0.0" });
    const oldIno = fs.lstatSync(target).ino;
    const clone = join(dir, ".Kulo.clone.app"), displaced = join(dir, ".Kulo.displaced.app");
    fs.cpSync(target, clone, { recursive: true });
    fs.renameSync(target, displaced);
    fs.renameSync(clone, target);
    fs.rmSync(displaced, { recursive: true, force: true });
    expect(fs.lstatSync(target).ino).not.toBe(oldIno);
    const before = snapshot();
    await expectPinRejected(expectedPin);
    expectUnchanged(before);
  });

  it("rejects drift introduced while copying the staged application", async () => {
    const { dataDir, target, source, snapshot, expectUnchanged } = await prepareReplacement("candidate-a");
    const expectedPin = await pinMacReplacement({ target, source, expectedVersion: "1.0.0" });
    const before = snapshot();
    let altered = false;
    copyApplication.mockImplementationOnce(async (src: string, dest: string) => {
      altered = true;
      await defaultCopy(src, dest);
      await writePayload(dest, "drifted-at-copy");
    });
    await expect(replaceMacApplication({ dataDir, target, source, expectedVersion: "1.0.0", expectedPin })).rejects.toMatchObject({ code: "release_changed" });
    expect(altered).toBe(true);
    expectUnchanged(before);
  });

  it("preserves the owner's next launch choice during desktop review and offline replacement", async () => {
    const { dataDir, target, dir, source, base, mgr, snapshot, expectUnchanged } = await prepareReplacement();
    const expectedPin = await pinMacReplacement({ target, source });
    const job = { dataDir, target, source, expectedPin };
    const folder = join(dir, "custom");
    fs.cpSync(rootOf(target), folder, { recursive: true });
    fs.writeFileSync(join(folder, "web/dist/index.html"), "owner change");
    const manifest = await createReleaseManifest(folder, {
      version: "1.0.0", kind: "custom", shellVersion: "1.0.0", storageFormat: PROTECTED_SQLITE, baseReleaseId: base.id,
    });
    const custom = await mgr.stageRelease(folder, manifest);
    // An unselected experiment must not prevent an update.
    await assertMacReplacement(job);
    const conflict = async () => {
      const before = snapshot();
      await expect(assertMacReplacement(job)).rejects.toMatchObject({ code: "base_release_changed" });
      await expect(replaceMacApplication(job)).rejects.toMatchObject({ code: "base_release_changed" });
      expectUnchanged(before);
    };
    await mgr.schedule(custom.id);
    await conflict();
    const choice = await mgr.prepareLaunch();
    expect(choice.releaseId).toBe(custom.id);
    await mgr.markReady(choice.attemptId);
    await mgr.markStopped(choice.attemptId);
    await conflict();
    await mgr.rollback(base.id);
    await assertMacReplacement(job);
  });

  it("allows an unchanged pinned copy to update and roll back cleanly", async () => {
    const { dataDir, target, source, base, mgr, marker } = await prepareReplacement("updated-candidate");
    const expectedPin = await pinMacReplacement({ target, source, expectedVersion: "1.0.0" });
    await expect(assertMacReplacement({ dataDir, target, source, expectedVersion: "1.0.0", expectedPin })).resolves.toBeUndefined();
    const { backup } = await replaceMacApplication({ dataDir, target, source, expectedVersion: "1.0.0", expectedPin });
    expect(fs.readFileSync(join(rootOf(target), "dist/service.js"), "utf8")).toBe("updated-candidate");
    expect(fs.readFileSync(join(rootOf(backup), "dist/service.js"), "utf8")).toBe("previous");
    const replaced = await mgr.inspect();
    expect(replaced.baseline?.root).toBe(rootOf(backup));
    expect(replaced.lastDesktopReplacement).toEqual({
      at: expect.any(Number), previous: base.manifest.inventoryHash, target: readReleaseIdentity(rootOf(source)).inventoryHash,
    });
    const rolledBack = await runRecoveryCli(["restore-app", "--data-dir", dataDir, "--backup", backup, "--apply"]);
    expect(JSON.parse(rolledBack.output)).toMatchObject({ restored: base.id, applied: true, restartRequired: true });
    expect((await mgr.inspect()).lastDesktopReplacement).toEqual(replaced.lastDesktopReplacement);
    expect(fs.readFileSync(join(rootOf(target), "dist/service.js"), "utf8")).toBe("previous");
    expect((await mgr.inspect()).current?.root).toBe(rootOf(target));
    expect(fs.readFileSync(join(dataDir, "hub/attachment"), "utf8")).toBe("new data");
    expect(fs.readFileSync(marker, "utf8")).toBe('{"version":4,"preparedAt":0}');
  });

  it.each([
    ["two unmarked legacy payloads", null, null],
    ["unmarked backup vs marked current", null, PROTECTED_SQLITE],
    ["marked backup vs unmarked current", PROTECTED_SQLITE, null],
  ] as Array<[string, StorageFormatOpt, StorageFormatOpt]>)("rejects rescue preview/apply for %s without moving files", async (_, baseFormat, brokenFormat) => {
    const { dir, dataDir, target, backup, run, marker } = await sample({ baseFormat, brokenFormat });
    expect(readReleaseIdentity(rootOf(backup)).storageFormat).toBe(baseFormat ?? undefined);
    expect(readReleaseIdentity(rootOf(target)).storageFormat).toBe(brokenFormat ?? undefined);
    const snap = () => ({
      catalog: fs.readFileSync(join(dataDir, "recovery/catalog.json")),
      attachment: fs.readFileSync(join(dataDir, "hub/attachment"), "utf8"),
      marker: fs.readFileSync(marker, "utf8"),
      bodies: [fs.readFileSync(join(rootOf(target), "dist/service.js"), "utf8"), fs.readFileSync(join(rootOf(backup), "dist/service.js"), "utf8")],
      inos: [fs.lstatSync(target).ino, fs.lstatSync(backup).ino],
      entries: fs.readdirSync(dir).sort(),
    });
    const before = snap();
    for (const flags of [[], ["--apply"]]) {
      expect((await run(...flags)).error.code).toBe("incompatible_release");
      expect(snap()).toEqual(before);
    }
    expect(fs.existsSync(join(target, "Contents/MacOS/Kulo"))).toBe(false);
  });

  it("rejects incompatible storage formats before replacement pin and unknown storageFormat", async () => {
    const matrix: Array<[StorageFormatOpt, Array<[StorageFormatOpt, string]>]> = [
      [null, [[null, "candidate"], [PROTECTED_SQLITE, "candidate"], [PROTECTED_SQLITE, "previous"]]],
      [PROTECTED_SQLITE, [[null, "candidate"], [null, "previous"]]],
    ];
    for (const [targetFmt, cases] of matrix) {
      const { dir, target } = await sample({ baseFormat: targetFmt, withBroken: false });
      const source = join(dir, "incoming");
      fs.cpSync(target, source, { recursive: true });
      for (const [sourceFmt, service] of cases) {
        await writePayload(source, service, sourceFmt);
        await expect(pinMacReplacement({ target, source, expectedVersion: "1.0.0" })).rejects.toMatchObject({ code: "incompatible_release" });
      }
      if (targetFmt === null) {
        const bad = { version: "1.0.0", kind: "custom", shellVersion: "1.0.0", storageFormat: "plain-sqlite-v1" };
        await expect(createReleaseManifest(rootOf(source), bad as unknown as Parameters<typeof createReleaseManifest>[1])).rejects.toMatchObject({ code: "invalid_release_manifest" });
      }
    }
  });

  it("allows replacement and independent rescue when both unmarked bundles share the exact artifactHash", async () => {
    const { dir, dataDir, target, base, marker } = await sample({ baseFormat: null, withBroken: false });
    const source = join(dir, "incoming");
    fs.cpSync(target, source, { recursive: true });
    fs.writeFileSync(join(source, "Contents/MacOS/Kulo"), "replaced shell");
    expect(readReleaseIdentity(rootOf(target)).storageFormat).toBeUndefined();
    expect(readReleaseIdentity(rootOf(source)).artifactHash).toBe(base.manifest.artifactHash);
    const expectedPin = await pinMacReplacement({ target, source, expectedVersion: "1.0.0" });
    const { backup } = await replaceMacApplication({ dataDir, target, source, expectedVersion: "1.0.0", expectedPin });
    expect(fs.readFileSync(join(target, "Contents/MacOS/Kulo"), "utf8")).toBe("replaced shell");
    const restore = async (...flags: string[]) => JSON.parse((await runRecoveryCli(["restore-app", "--data-dir", dataDir, "--backup", backup, "--json", ...flags])).output);
    expect(await restore()).toMatchObject({ verified: base.id, applied: false });
    expect(await restore("--apply")).toMatchObject({ restored: base.id, applied: true, restartRequired: true });
    expect(fs.readFileSync(join(target, "Contents/MacOS/Kulo"), "utf8")).toBe("previous");
    expect(fs.readFileSync(join(dataDir, "hub/attachment"), "utf8")).toBe("new data");
    expect(fs.readFileSync(marker, "utf8")).toBe('{"version":4,"preparedAt":0}');
  });
});
