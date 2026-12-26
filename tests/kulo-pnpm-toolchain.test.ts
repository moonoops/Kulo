import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { portableNode, resolvePnpmInvocation } from "../packages/desktop/scripts/payload.mjs";
import { bundledPnpm } from "../packages/hub/src/pnpm-toolchain.js";
import { readJson, useTempDir, writeFile, writeJson } from "./helpers/temp-env.js";

const root = path.resolve(import.meta.dirname, "..");
const hub = path.join(root, "packages/hub");
const pin = readJson<{ dependencies: { pnpm: string } }>(hub, "package.json").dependencies.pnpm;

afterEach(() => vi.unstubAllEnvs());

describe("pinned desktop pnpm", () => {
  it("uses the workspace's native package offline even when npm_execpath names another launcher", () => {
    const tmp = useTempDir(), other = path.join(tmp, "pnpm.cjs");
    writeFile(other, "throw new Error('untrusted');");
    vi.stubEnv("npm_execpath", other);
    const pm = resolvePnpmInvocation(root);
    expect(pm.command).toBe(bundledPnpm(root, hub, process.execPath).command);
    expect(path.basename(pm.command)).toBe(process.platform === "win32" ? "pnpm.exe" : "pnpm");
    expect(execFileSync(pm.command, [...pm.prefixArgs, "--version"], {
      cwd: tmp, encoding: "utf8", timeout: 10_000, windowsHide: true,
      env: { PATH: "", HOME: tmp, USERPROFILE: tmp, SystemRoot: process.env.SystemRoot, pnpm_config_offline: "true" },
    }).trim()).toBe(pin);
  });

  it("validates the hoisted platform package and fails closed if it disappears or drifts", () => {
    const stage = useTempDir(), modules = path.join(stage, "node_modules"), hubDir = path.join(modules, "@kulo/hub");
    const source = bundledPnpm(root, hub, process.execPath).command;
    const platform = "@pnpm/" + path.basename(path.dirname(source));
    const exe = path.join(modules, platform, path.basename(source));
    writeJson(path.join(hubDir, "package.json"), { name: "@kulo/hub", dependencies: { pnpm: pin } });
    writeJson(path.join(modules, "pnpm/package.json"), { name: "pnpm", version: pin,
      bin: { pnpm: "pnpm" }, optionalDependencies: { [platform]: pin } });
    writeFile(path.join(modules, "pnpm/pnpm"), "#!/bin/sh\nexit 88\n", 0o755);
    const resolve = () => bundledPnpm(stage, hubDir, process.execPath);
    expect(resolve).toThrow();
    const nativePkg = path.join(modules, platform, "package.json");
    writeJson(nativePkg, { name: platform, version: "0.0.1" });
    fs.copyFileSync(source, exe, fs.constants.COPYFILE_FICLONE);
    expect(resolve).toThrow(/pnpm/);
    writeJson(nativePkg, { name: platform, version: pin });
    expect(resolve().command).toBe(exe);
    writeJson(path.join(stage, "package.json"), { packageManager: "pnpm@" + pin });
    writeJson(path.join(stage, "packages/hub/package.json"), { name: "@kulo/hub", dependencies: { pnpm: pin } });
    expect(resolvePnpmInvocation(stage).command).toBe(exe);
  });

  it.skipIf(process.platform === "win32")("checks the Node executable that will enter the release", async () => {
    const temp = useTempDir(), nodePath = path.join(temp, "node"), dest = path.join(temp, "runtime");
    writeFile(nodePath, "#!/bin/sh\necho v22.23.1\n", 0o755);
    await expect(portableNode(dest, { nodePath })).rejects.toThrow("22.24.0");
    expect(fs.existsSync(dest)).toBe(false);
  });
});
