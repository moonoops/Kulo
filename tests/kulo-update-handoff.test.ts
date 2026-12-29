import type { ChildProcess, SpawnOptions } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  prepareAndVerifyDownloadedArtifact,
  spawnDetachedDesktopUpdater,
  verifyPreparedDesktopUpdate,
  type DetachedDesktopUpdateJob,
} from "../packages/env/src/release-apply.js";

const mocks = vi.hoisted(() => {
  const spawn = vi.fn<(cmd: string, args: string[], opts: SpawnOptions) => ChildProcess>();
  const assertMacReplacement = vi.fn(
    async (_opts: { dataDir: string; target: string; source: string; expectedVersion?: string; expectedPin: string }) => {},
  );
  const provisionMacRescueKit = vi.fn(async (_dataDir: string, _targetPath: string) => "");
  const authorize = vi.fn(async (_target: string, _version: string, _sha: string) => true);
  return { spawn, assertMacReplacement, provisionMacRescueKit, authorize };
});

vi.mock("../packages/env/src/mac-update-owner.js", () => ({ authorizeMacUpdate: mocks.authorize }));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: mocks.spawn };
});
vi.mock("@kulo/recovery", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, assertMacReplacement: mocks.assertMacReplacement, provisionMacRescueKit: mocks.provisionMacRescueKit };
});

const LINUX_TARGET = "linux-x64-appimage" as const;
const sha256Hex = (data: Buffer): string => createHash("sha256").update(data).digest("hex");

describe("kulo desktop update handoff", () => {
  let tmpDir = "";
  let rescueKitDir = "";

  beforeEach(async () => {
    vi.clearAllMocks();
    tmpDir = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), "kulo-handoff-")));
    rescueKitDir = path.join(tmpDir, "rescue-kit");
    await fsp.mkdir(rescueKitDir, { recursive: true });
    mocks.assertMacReplacement.mockResolvedValue(undefined);
    mocks.provisionMacRescueKit.mockResolvedValue(rescueKitDir);
  });

  afterEach(async () => {
    const dir = tmpDir;
    tmpDir = "";
    if (dir) await fsp.rm(dir, { recursive: true, force: true });
  });

  async function writeBytes(name: string, content: string) {
    const filePath = path.join(tmpDir, name);
    const bytes = Buffer.from(content, "utf8");
    await fsp.writeFile(filePath, bytes);
    return { filePath, sha256: sha256Hex(bytes), size: bytes.length };
  }

  async function makeMacFixtures(archiveBytes: string) {
    const [archive, node] = await Promise.all([writeBytes("Kulo-mac.zip", archiveBytes), writeBytes("fake-node", "node-bytes")]);
    const targetPath = path.join(tmpDir, "Kulo.app");
    const extractedAppPath = path.join(tmpDir, "candidate.app");
    await Promise.all([fsp.mkdir(targetPath), fsp.mkdir(extractedAppPath)]);
    return {
      archivePath: archive.filePath, archiveSha256: archive.sha256, archiveSize: archive.size,
      nodePath: node.filePath, targetPath, extractedAppPath,
      dataDir: path.join(tmpDir, "data"), runnerRoot: path.join(tmpDir, "runner"),
    };
  }

  it("verifies real linux-appimage bytes and rejects digest or size mismatch", async () => {
    const { filePath: archivePath, sha256, size } = await writeBytes("Kulo.AppImage", "kulo-appimage-v1");
    const base = { version: "1.2.3", tag: "v1.2.3", target: LINUX_TARGET, installKind: "linux-appimage" as const, archivePath };
    const prepared = await prepareAndVerifyDownloadedArtifact({ ...base, expectedArchive: { sha256, size } });
    expect(prepared).toMatchObject({ ...base, archiveSha256: sha256, archiveSize: size });
    expect(prepared.macReplacementPin).toBeUndefined();

    const wrongSha = sha256Hex(Buffer.from("kulo-appimage-v2"));
    await expect(prepareAndVerifyDownloadedArtifact({ ...base, expectedArchive: { sha256: wrongSha, size } })).rejects.toThrow();
    await expect(prepareAndVerifyDownloadedArtifact({ ...base, expectedArchive: { sha256, size: size + 1 } })).rejects.toThrow();
  });

  it("rejects verifyPreparedDesktopUpdate and spawnDetachedDesktopUpdater after same-size byte change", async () => {
    const { filePath: archivePath, sha256, size } = await writeBytes("Kulo.AppImage", "appimage-bytes-0001");
    const { filePath: nodePath } = await writeBytes("fake-node", "node-bytes");
    const job: DetachedDesktopUpdateJob = {
      installKind: "linux-appimage", version: "1.2.3", archivePath, archiveSha256: sha256, archiveSize: size,
      targetPath: path.join(tmpDir, "installed.AppImage"), dataDir: path.join(tmpDir, "data"),
      nodePath, parentPid: 99999, runnerRoot: path.join(tmpDir, "runner"),
    };
    await expect(verifyPreparedDesktopUpdate(job)).resolves.toBeUndefined();

    const tampered = Buffer.from("appimage-bytes-0002");
    expect(tampered.length).toBe(size);
    await fsp.writeFile(archivePath, tampered);

    await expect(verifyPreparedDesktopUpdate(job)).rejects.toThrow();
    await expect(spawnDetachedDesktopUpdater(job)).rejects.toThrow();
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(mocks.assertMacReplacement).not.toHaveBeenCalled();
  });

  it("rejects mac-bundle missing pin and calls assertMacReplacement with exact identity", async () => {
    const fx = await makeMacFixtures("synthetic-mac-zip");
    const pin = sha256Hex(Buffer.from("mac-replacement-pin-2.3.4"));
    const base = {
      installKind: "mac-bundle" as const, version: "2.3.4", archivePath: fx.archivePath,
      archiveSha256: fx.archiveSha256, archiveSize: fx.archiveSize,
      targetPath: fx.targetPath, extractedAppPath: fx.extractedAppPath, dataDir: fx.dataDir,
    };
    await expect(verifyPreparedDesktopUpdate(base)).rejects.toThrow();
    await expect(spawnDetachedDesktopUpdater({ ...base, ...fx, parentPid: 99999 })).rejects.toThrow();
    expect(mocks.assertMacReplacement).not.toHaveBeenCalled();
    expect(mocks.spawn).not.toHaveBeenCalled();

    await expect(verifyPreparedDesktopUpdate({ ...base, macReplacementPin: pin })).resolves.toBeUndefined();
    expect(mocks.assertMacReplacement).toHaveBeenCalledTimes(1);
    expect(mocks.assertMacReplacement).toHaveBeenCalledWith({
      dataDir: fx.dataDir, source: fx.extractedAppPath, target: fx.targetPath, expectedPin: pin, expectedVersion: "2.3.4",
    });
  });

  it("requires local owner authentication before creating a macOS updater or recovery kit", async () => {
    const fx = await makeMacFixtures("synthetic-mac-zip");
    const job = { ...fx, installKind: "mac-bundle" as const, version: "2.3.4", parentPid: process.pid,
      macReplacementPin: sha256Hex(Buffer.from("mac-pin")) };
    mocks.authorize.mockResolvedValueOnce(false);
    await expect(spawnDetachedDesktopUpdater(job)).rejects.toMatchObject({ code: "desktop_update_cancelled" });
    expect(mocks.authorize).toHaveBeenCalledWith(fx.targetPath, job.version, fx.archiveSha256);
    expect(mocks.provisionMacRescueKit).not.toHaveBeenCalled();
    expect(mocks.spawn).not.toHaveBeenCalled();
    await expect(fsp.stat(fx.runnerRoot)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not use approval for an archive changed during local authentication", async () => {
    const fx = await makeMacFixtures("synthetic-mac-zip");
    mocks.authorize.mockImplementationOnce(async () => {
      appendFileSync(fx.archivePath, " ");
      return true;
    });
    await expect(spawnDetachedDesktopUpdater({
      ...fx, installKind: "mac-bundle", version: "2.3.4", parentPid: process.pid,
      macReplacementPin: sha256Hex(Buffer.from("mac-pin")),
    })).rejects.toThrow();
    expect(mocks.authorize).toHaveBeenCalledOnce();
    expect(mocks.provisionMacRescueKit).not.toHaveBeenCalled();
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  // Run the actual worker in a separate Node process. The synthetic recovery kit can only leave a
  // receipt in this test's temp directory and throw, so the worker can never reach open or install.
  it.each(["accepted", "changed", "legacy", "no-observer", "cancelled", "stale-archive", "changed-after-ready"] as const)(
    "waits for a verified worker before releasing the parent (%s)", async mode => {
      const fx = await makeMacFixtures("synthetic-mac-zip-v2");
      const pin = sha256Hex(Buffer.from("mac-replacement-pin-3.0.0"));
      const lib = path.join(rescueKitDir, "recovery");
      await fsp.mkdir(lib);
      await fsp.writeFile(path.join(lib, "package.json"), '{"type":"module"}');
      await fsp.writeFile(path.join(lib, "index.js"), [
        'import { writeFileSync } from "node:fs";',
        mode === "legacy" ? "" : "export function assertMacReplacement() {}",
        mode === "no-observer" ? "" : 'export function inspectMacStartup() { return "unverified"; }',
        "export function restoreMacApplication() {}",
        'export function replaceMacApplication(opts) { writeFileSync("receipt", opts.expectedPin); throw Error("fixture stop"); }',
      ].join("\n"));

      const real = await vi.importActual<typeof import("node:child_process")>("node:child_process");
      const previous = real.spawnSync(process.execPath, ["-e", ""]);
      expect(previous.status).toBe(0);
      let closed: Promise<void> | undefined;
      let jobBytes: Buffer | undefined;
      mocks.spawn.mockImplementationOnce((_node, args, options) => {
        jobBytes = readFileSync(args[1]!);
        if (mode === "changed") appendFileSync(args[1]!, " ");
        if (mode === "stale-archive") appendFileSync(fx.archivePath, " ");
        const child = real.spawn(process.execPath, args, { ...options, detached: false, env: { HOME: tmpDir } });
        closed = new Promise(resolve => child.once("close", () => resolve()));
        return child;
      });
      const beforeHandoff = vi.fn(() => {
        if (mode === "cancelled") throw Error("cancelled");
        if (mode === "changed-after-ready") appendFileSync(fx.archivePath, " ");
      });
      const launch = spawnDetachedDesktopUpdater({
        installKind: "mac-bundle", version: "3.0.0", ...fx, macReplacementPin: pin, parentPid: previous.pid,
      }, beforeHandoff);
      try {
        if (mode === "accepted" || mode === "changed-after-ready") {
          await expect(launch).resolves.toMatchObject({ runnerPid: expect.any(Number) });
        } else await expect(launch).rejects.toThrow();
      } finally { await closed; }

      expect(beforeHandoff).toHaveBeenCalledTimes(["changed", "legacy", "no-observer", "stale-archive"].includes(mode) ? 0 : 1);
      expect(mocks.spawn).toHaveBeenCalledTimes(1);
      const [cmd, args, options] = mocks.spawn.mock.calls[0]!;
      expect(cmd).toBe(path.join(rescueKitDir, "node"));
      expect(options).toMatchObject({ detached: true, cwd: fx.runnerRoot });
      expect(args[2]).toBe(sha256Hex(jobBytes!));
      expect(JSON.parse(jobBytes!.toString("utf8"))).toMatchObject({
        macReplacementPin: pin, archiveSha256: fx.archiveSha256, archiveSize: fx.archiveSize, rescueKit: rescueKitDir,
      });
      const receipt = fsp.readFile(path.join(fx.runnerRoot, "receipt"), "utf8");
      if (mode === "accepted") await expect(receipt).resolves.toBe(pin);
      else await expect(receipt).rejects.toMatchObject({ code: "ENOENT" });
      for (const file of args.slice(0, 2)) await expect(fsp.stat(file)).rejects.toMatchObject({ code: "ENOENT" });
    },
  );
});
