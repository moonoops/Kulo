import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createReleaseManifest, writeReleaseManifest } from "@kulo/recovery";
import { renderLinuxRuntimeHostWrapper } from "../packages/desktop/scripts/package-linux.mjs";
import { restartHeadlessProcess } from "../packages/env/src/remote-device-update.js";

type HostRunRecord = { version: string; argv: string[]; startedAt: number };

const failureLogPattern = /启动文件已变更，已取消无头主机重启/;
const shQuote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;
const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
async function pollUntil<T>(read: () => Promise<T | null>, timeoutMs = 6_000): Promise<T> {
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline; await delay(25)) {
    const value = await read();
    if (value !== null) return value;
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}
async function terminate(child: ChildProcess, signal: NodeJS.Signals): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  child.kill(signal);
  await exited;
}

describe.skipIf(process.platform === "win32")("restartHeadlessProcess", () => {
  const tmpDirs: string[] = [];
  const children = new Set<ChildProcess>();
  beforeEach(() => { vi.stubEnv("INVOCATION_ID", ""); });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await Promise.all([...children].map((child) => terminate(child, "SIGKILL")));
    children.clear();
    await Promise.all(tmpDirs.splice(0).map((dir) => fsp.rm(dir, { recursive: true, force: true, maxRetries: 3 })));
  });

  async function makeInstallRoot(): Promise<{ tmpDir: string; installRoot: string }> {
    const tmpDir = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), "kulo-restart-")));
    tmpDirs.push(tmpDir);
    return { tmpDir, installRoot: path.join(tmpDir, "kulo install root") };
  }

  async function createRelease(installRoot: string, version: string, recordPath: string, includeLauncher = true): Promise<string> {
    const releaseDir = path.join(installRoot, "releases", version);
    const appDir = path.join(releaseDir, "app");
    const files: Array<[string, string, number?]> = [
      [path.join(appDir, "dist/runtime.js"), `// runtime ${version}\n`],
      [path.join(appDir, "web/dist/index.html"), `<html>${version}</html>`],
      [path.join(appDir, "node_modules/@kulo/cli/package.json"), '{"type":"module"}\n'],
      [path.join(appDir, "node_modules/@kulo/cli/dist/headless-host.js"), `import fs from "node:fs";\nconst out = ${JSON.stringify(recordPath)};\nfs.writeFileSync(out + ".tmp", JSON.stringify({ version: ${JSON.stringify(version)}, argv: process.argv.slice(2), startedAt: Date.now() }));\nfs.renameSync(out + ".tmp", out);\n`, 0o755],
      [path.join(releaseDir, "runtime/node"), `#!/bin/sh\nexec ${shQuote(process.execPath)} "$@"\n`, 0o755],
      ...(includeLauncher ? [[path.join(releaseDir, "bin/kulo-host"), renderLinuxRuntimeHostWrapper(), 0o755] as [string, string, number]] : []),
    ];
    for (const [filePath, body, mode] of files) {
      await fsp.mkdir(path.dirname(filePath), { recursive: true });
      await fsp.writeFile(filePath, body, mode ? { mode } : undefined);
    }
    writeReleaseManifest(appDir, await createReleaseManifest(appDir, { kind: "custom", version: version.slice(1), platform: "linux", dataVersion: 3 }));
    return releaseDir;
  }

  async function spawnParent(): Promise<{ child: ChildProcess; pid: number; stop: () => Promise<void> }> {
    const child = spawn(process.execPath, ["-e", 'process.stdout.write("ready\\n"); setTimeout(() => {}, 20000);'], { stdio: ["ignore", "pipe", "ignore"] });
    const { pid, stdout } = child;
    if (pid === undefined || !stdout) throw new Error("Failed to spawn controlled parent");
    children.add(child);
    await new Promise<void>((resolve, reject) => {
      const onExit = (code: number | null) => reject(new Error(`Parent exited early (${String(code)})`));
      child.once("error", reject).once("exit", onExit);
      stdout.once("data", () => { child.off("error", reject).off("exit", onExit); resolve(); });
    });
    return { child, pid, stop: () => terminate(child, "SIGTERM") };
  }

  it("only queues a restart for the owning service and surfaces refusal", async () => {
    const { tmpDir, installRoot } = await makeInstallRoot();
    const release = await createRelease(installRoot, "v0.2.1", path.join(tmpDir, "service.json"));
    await fsp.symlink(release, path.join(installRoot, "current"));
    const commands = path.join(installRoot, "commands");
    await fsp.writeFile(path.join(installRoot, "systemctl"), [
      "#!/bin/sh", 'echo "$*" >> "$TEST_COMMANDS"',
      'if [ "$2" = show ]; then echo "$TEST_PID"; exit 0; fi',
      'exit "$TEST_RESULT"', "",
    ].join("\n"), { mode: 0o755 });
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    try {
      vi.stubEnv("PATH", installRoot);
      vi.stubEnv("INVOCATION_ID", "fixture");
      vi.stubEnv("TEST_COMMANDS", commands);
      vi.stubEnv("TEST_PID", "1234");
      vi.stubEnv("TEST_RESULT", "1");
      Object.defineProperty(process, "platform", { value: "linux" });
      await expect(restartHeadlessProcess({ installRoot, parentPid: 5678 })).rejects.toThrow(/不属于/);
      await expect(restartHeadlessProcess({ installRoot, parentPid: 1234 })).rejects.toThrow(/未收到服务管理器/);
      vi.stubEnv("TEST_RESULT", "0");
      await restartHeadlessProcess({ installRoot, parentPid: 1234 });
    } finally {
      Object.defineProperty(process, "platform", platform);
      vi.unstubAllEnvs();
    }
    const check = "--user show --property=MainPID --value kulo-host.service";
    const submit = "--user --no-block restart kulo-host.service";
    expect((await fsp.readFile(commands, "utf8")).trim().split("\n")).toEqual([check, check, submit, check, submit]);
  });

  it("starts verified release only after parent exits and preserves CLI args", async () => {
    const { tmpDir, installRoot } = await makeInstallRoot();
    const recordPath = path.join(tmpDir, "run-v0.2.1.json");
    await fsp.symlink(await createRelease(installRoot, "v0.2.1", recordPath), path.join(installRoot, "current"));
    const parent = await spawnParent();
    const expectedArgv = ["--data-dir", path.join(tmpDir, "data with spaces"), "--label", "kulo 'host' arg"];
    await restartHeadlessProcess({ installRoot, argv: expectedArgv, parentPid: parent.pid });
    await delay(200);
    expect(parent.child.exitCode).toBeNull();
    expect(fs.existsSync(recordPath)).toBe(false);
    const stopRequestedAt = Date.now();
    await parent.stop();
    const record = await pollUntil<HostRunRecord>(async () => (fs.existsSync(recordPath) ? (JSON.parse(await fsp.readFile(recordPath, "utf8")) as HostRunRecord) : null));
    expect(record).toMatchObject({ version: "v0.2.1", argv: expectedArgv });
    expect(record.startedAt).toBeGreaterThanOrEqual(stopRequestedAt);
  }, 15_000);

  it("rejects before acknowledgment when launcher is missing without starting anything", async () => {
    const { tmpDir, installRoot } = await makeInstallRoot();
    const recordPath = path.join(tmpDir, "missing-launcher.json");
    await fsp.symlink(await createRelease(installRoot, "v0.2.1", recordPath, false), path.join(installRoot, "current"));
    const parent = await spawnParent();
    await expect(restartHeadlessProcess({ installRoot, argv: ["--no-launch"], parentPid: parent.pid })).rejects.toThrow();
    expect(parent.child.exitCode).toBeNull();
    await parent.stop();
    expect(fs.existsSync(recordPath)).toBe(false);
  }, 15_000);

  it("retains the old host if the helper cannot open the restart log", async () => {
    const { tmpDir, installRoot } = await makeInstallRoot();
    const record = path.join(tmpDir, "untouched.json");
    const release = await createRelease(installRoot, "v0.2.1", record);
    await fsp.symlink(release, path.join(installRoot, "current"));
    await fsp.mkdir(path.join(installRoot, "restart.log"));
    const parent = await spawnParent();
    await expect(restartHeadlessProcess({ installRoot, parentPid: parent.pid })).rejects.toThrow(/未能接收/);
    expect(parent.child.exitCode).toBeNull();
    expect(fs.existsSync(record)).toBe(false);
  });

  it("does not submit a cancelled job to the detached helper", async () => {
    const { tmpDir, installRoot } = await makeInstallRoot();
    const release = await createRelease(installRoot, "v0.2.1", path.join(tmpDir, "cancelled.json"));
    await fsp.symlink(release, path.join(installRoot, "current"));
    const controller = new AbortController();
    const pending = restartHeadlessProcess({ installRoot, signal: controller.signal });
    controller.abort(new Error("cancel before handoff"));
    await expect(pending).rejects.toThrow("cancel before handoff");
    expect(fs.existsSync(path.join(installRoot, "restart.log"))).toBe(false);
  });

  it.each(["link", "launcher"])("stops when the %s changes after acknowledgement", async (changed) => {
    const { tmpDir, installRoot } = await makeInstallRoot();
    const originalRecord = path.join(tmpDir, "run-v0.2.1.json");
    const redirectedRecord = path.join(tmpDir, "run-v0.2.2.json");
    const currentLink = path.join(installRoot, "current");
    await fsp.symlink(await createRelease(installRoot, "v0.2.1", originalRecord), currentLink);
    const redirectedDir = await createRelease(installRoot, "v0.2.2", redirectedRecord);
    const parent = await spawnParent();
    await restartHeadlessProcess({ installRoot, argv: ["--swapped"], parentPid: parent.pid });
    if (changed === "link") {
      await fsp.symlink(redirectedDir, `${currentLink}.swap`);
      await fsp.rename(`${currentLink}.swap`, currentLink);
    } else {
      await fsp.appendFile(path.join(currentLink, "bin/kulo-host"), "# altered after acceptance");
    }
    await parent.stop();
    const logPath = path.join(installRoot, "restart.log");
    const logText = await pollUntil(async () => {
      const content = fs.existsSync(logPath) ? await fsp.readFile(logPath, "utf8") : "";
      return failureLogPattern.test(content) ? content : null;
    });
    expect(logText).not.toContain("--swapped");
    expect([fs.existsSync(originalRecord), fs.existsSync(redirectedRecord)]).toEqual([false, false]);
  }, 15_000);
});
