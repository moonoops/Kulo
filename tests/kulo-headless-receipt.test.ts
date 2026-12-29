import fsp from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { installHeadlessRuntimeRelease, readRunningHeadlessReceipt } from "../packages/env/src/release-apply.js";
import { HEADLESS_LAUNCH_FILES as LAUNCH_FILES } from "../packages/env/src/headless-restart.js";
import { makeRuntimeTarball } from "./helpers/headless-runtime.js";
import { useTempDir } from "./helpers/temp-env.js";

const OWNER_FILE = ".kulo-runtime-owner.json";
const SHA256_RE = /^[0-9a-f]{64}$/;
const runtimePaths = (dir: string, version: string) => ({
  appRoot: path.join(dir, "app"), nodePath: path.join(dir, LAUNCH_FILES[0]), entryPath: path.join(dir, LAUNCH_FILES[2]), version,
});

function assertReceipt(receipt: Awaited<ReturnType<typeof readRunningHeadlessReceipt>>, expectedArchiveSha256: string) {
  if (!receipt) throw new Error("expected headless receipt");
  expect(Object.keys(receipt).sort()).toEqual(["archiveSha256", "runtimeSha256"]);
  expect(receipt.archiveSha256).toMatch(SHA256_RE);
  expect(receipt.runtimeSha256).toMatch(SHA256_RE);
  expect(receipt.archiveSha256).toBe(expectedArchiveSha256);
  return receipt;
}

describe.skipIf(process.platform === "win32")("headless runtime receipt", () => {
  it("binds receipt to loaded files across same-version installs and rejects mixed or tampered files", async () => {
    const installRoot = useTempDir("kulo-receipt-");
    const version = "2.1.0";
    const [build1, build2] = await Promise.all([makeRuntimeTarball(version, "build-1"), makeRuntimeTarball(version, "build-2")]);
    const first = await installHeadlessRuntimeRelease({ ...build1, version, installRoot });
    const owner = JSON.parse(await fsp.readFile(path.join(first.versionDir, OWNER_FILE), "utf8")) as Record<string, unknown>;
    expect(owner.archiveSha256).toBe(build1.expectedArchive.sha256);
    expect("runtimeSha256" in owner).toBe(false);

    const firstBefore = assertReceipt(await readRunningHeadlessReceipt(runtimePaths(first.versionDir, version)), build1.expectedArchive.sha256);
    const second = await installHeadlessRuntimeRelease({ ...build2, version, installRoot });
    expect(second.versionDir).not.toBe(first.versionDir);
    expect(await fsp.realpath(second.currentLink)).toBe(await fsp.realpath(second.versionDir));
    expect(assertReceipt(await readRunningHeadlessReceipt(runtimePaths(first.versionDir, version)), build1.expectedArchive.sha256)).toEqual(firstBefore);
    const secondReceipt = assertReceipt(await readRunningHeadlessReceipt(runtimePaths(second.versionDir, version)), build2.expectedArchive.sha256);
    expect(secondReceipt.archiveSha256).not.toBe(firstBefore.archiveSha256);
    expect(secondReceipt.runtimeSha256).not.toBe(firstBefore.runtimeSha256);

    await expect(readRunningHeadlessReceipt({ ...runtimePaths(first.versionDir, version), nodePath: path.join(second.versionDir, LAUNCH_FILES[0]) })).rejects.toThrow();
    await expect(readRunningHeadlessReceipt({ ...runtimePaths(first.versionDir, version), entryPath: path.join(second.versionDir, LAUNCH_FILES[2]) })).rejects.toThrow();
    await expect(readRunningHeadlessReceipt(runtimePaths(first.versionDir, "9.9.9"))).rejects.toThrow();
    await fsp.writeFile(path.join(first.versionDir, "app/dist/runtime.js"), "// tampered\n");
    await expect(readRunningHeadlessReceipt(runtimePaths(first.versionDir, version))).rejects.toThrow();
    await fsp.writeFile(path.join(second.versionDir, LAUNCH_FILES[0]), "#!/bin/sh\n# tampered\nexit 0\n", { mode: 0o755 });
    await expect(readRunningHeadlessReceipt(runtimePaths(second.versionDir, version))).rejects.toThrow();
  });

  it("returns undefined for legacy or unowned markers and rejects tampered legacy files", async () => {
    const installRoot = useTempDir("kulo-receipt-");
    const version = "2.1.0";
    const installed = await installHeadlessRuntimeRelease({ ...(await makeRuntimeTarball(version, "legacy")), version, installRoot });
    const paths = runtimePaths(installed.versionDir, version);
    const ownerPath = path.join(installed.versionDir, OWNER_FILE);
    const runtimeFile = path.join(installed.versionDir, "app/dist/runtime.js");
    const origRuntime = await fsp.readFile(runtimeFile);
    const owner = JSON.parse(await fsp.readFile(ownerPath, "utf8")) as Record<string, unknown>;
    delete owner.archiveSha256;
    await fsp.writeFile(ownerPath, JSON.stringify(owner), { mode: 0o600 });
    expect(await readRunningHeadlessReceipt(paths)).toBeUndefined();
    await fsp.writeFile(runtimeFile, "// tampered\n");
    await expect(readRunningHeadlessReceipt(paths)).rejects.toThrow();
    await fsp.writeFile(runtimeFile, origRuntime);
    await fsp.rm(ownerPath);
    expect(await readRunningHeadlessReceipt(paths)).toBeUndefined();
  });
});
