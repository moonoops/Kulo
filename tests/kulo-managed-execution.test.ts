import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { EnvManager, managedWriteProtectionAvailable } from "@kulo/env";
import { desktopManagedPaths } from "../packages/desktop/src/runtime-config.js";
import { once } from "node:events";
import fs, { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, expect, vi } from "vitest";
import * as linuxIsolation from "../packages/env/src/isolation-linux.js";
import { managedNativeProcess } from "../packages/env/src/external-agent-env.js";
import { HostActionService } from "../packages/env/src/host-actions.js";
import { LiveSettingsStore } from "../packages/hub/src/hub-kernel-ports.js";
import { resolveHubConfig } from "../packages/hub/src/config.js";
import { allToolResults, createHubFixture, sendAndWait, toolResults, toolResultText, toolTurn } from "./helpers/hub-harness.js";
import { createEnvWsHost, startEnvAgent } from "./helpers/net-ws-harness.js";
import { registerCleanup, useTempDir, writeTree } from "./helpers/temp-env.js";

function setup() {
  const root = realpathSync(useTempDir()), dataDir = join(root, "Kulo"), cwd = join(dataDir, "workspace");
  const identityDir = join(root, "profile"), bundle = join(root, "Kulo.app");
  const trustedRoot = join(bundle, "Contents/Resources/app"), sourceRoot = join(root, "current source");
  const appRoot = join(dataDir, "versions/current");
  const host = { dataDir, appRoot, trustedRoot, sourceRoot, webDir: join(appRoot, "web") };
  const config = resolveHubConfig({ stateDir: join(dataDir, "hub"), identityDir, ...desktopManagedPaths(host),
    customization: { ...host, nodePath: process.execPath } });
  const settings = new LiveSettingsStore(config, identityDir);
  const primary = join(identityDir, "instructions.md");
  writeTree(root, { "profile/instructions.md": "before", "Kulo/workspace/README": "readable",
    "Kulo.app/Contents/Resources/app/about": "Kulo", "current source/app.ts": "original",
    "Kulo/hub/state-version.json": "1", "Kulo/runtime-port": "12345", "Kulo/desktop-status.json": "ready",
    "Kulo/versions/current/server.js": "running", "Kulo/recovery/active.json": "current" });
  return { root, dataDir, cwd, primary, bundle, appRoot, sourceRoot, host,
    getCoreProtectedPaths: () => settings.getCoreProtectedPaths() };
}

it("protects the installed bundle, selected release, recovery and operator source without claiming the workspace", () => {
  const f = setup();
  const paths = f.getCoreProtectedPaths();
  for (const dir of [f.bundle, f.sourceRoot, join(f.dataDir, "versions"), join(f.dataDir, "recovery"),
    join(f.dataDir, "staging"), join(f.dataDir, "customizations"), join(f.dataDir, "updates")]) expect(paths).toContain(dir);
  expect(paths).not.toContain(f.dataDir);
  expect(paths).not.toContain(f.cwd);
});

it("can still discuss a refused operation when the installation lacks OS write protection", async () => {
  const exists = fs.existsSync;
  const seatbelt = vi.spyOn(fs, "existsSync").mockImplementation(p => p !== "/usr/bin/sandbox-exec" && exists(p));
  const linux = vi.spyOn(linuxIsolation, "linuxSandboxAvailable").mockReturnValue(false);
  try {
    const { cwd, host } = setup();
    let failure = "", runtime: unknown;
    const { hub } = await createHubFixture({ enableLocalEnv: true,
      config: { localEnvRoot: cwd, ...desktopManagedPaths(host) },
      orchestrator: [
        toolTurn("bash", { command: "printf ran > note" }),
        () => "这次命令没有运行。",
        toolTurn("kulo_status", { action: "environment" }),
        turn => {
          failure = toolResultText(allToolResults(turn, "bash").find(t => t.isError));
          runtime = JSON.parse(toolResultText(toolResults(turn).at(-1))).runtime;
          return "可以继续讨论和导出建议。";
        },
      ],
    });
    const settings = hub.getSettingsView().blocks.executor;
    if (settings.value.executionTrustMode !== "trusted")
      await hub.updateSettingsBlock("executor", settings.revision, { ...settings.value, executionTrustMode: "trusted" });
    expect((await sendAndWait(hub, "在工作区保存笔记。")).status).toBe("done");
    expect((await sendAndWait(hub, "为什么没保存？")).status).toBe("done");
    expect(failure).toContain("无法隔离");
    expect(exists(join(cwd, "note"))).toBe(false);
    expect(runtime).toMatchObject({ hub: { managedFileWrites: "unverified" } });
  } finally { seatbelt.mockRestore(); linux.mockRestore(); }
});

describe.runIf(managedWriteProtectionAvailable())("managed Kulo files during trusted work", () => {
  it("keeps working after a refused edit and carries the receipt into the next chat turn", async () => {
    const { host, cwd, sourceRoot, dataDir } = setup();
    const file = join(sourceRoot, "app.ts"), quoted = JSON.stringify(file);
    let results: boolean[] = [], source = "", carried = false, runtime: unknown;
    const { hub } = await createHubFixture({ enableLocalEnv: true,
      config: { localEnvRoot: cwd, ...desktopManagedPaths(host) },
      orchestrator: [
        toolTurn("bash", { command: "cat " + quoted }),
        toolTurn("bash", { command: "printf changed > " + quoted }),
        toolTurn("write", { path: file, content: "changed" }),
        toolTurn("read", { path: join(dataDir, "recovery/active.json") }),
        toolTurn("write", { path: "handoff.txt", content: "draft" }),
        turn => {
          const calls = toolResults(turn);
          source = toolResultText(calls[0]);
          results = calls.map(t => !t.isError);
          return "我留下了交接文件。";
        },
        toolTurn("kulo_status", { action: "environment" }),
        turn => {
          carried = allToolResults(turn, "bash").some(t => t.isError);
          runtime = JSON.parse(toolResultText(toolResults(turn).at(-1))).runtime;
          return "已核对上次的工具回执和当前运行环境。";
        },
      ],
    });
    const settings = hub.getSettingsView().blocks.executor;
    if (settings.value.executionTrustMode !== "trusted")
      await hub.updateSettingsBlock("executor", settings.revision, { ...settings.value, executionTrustMode: "trusted" });
    expect((await sendAndWait(hub, "读测试版本，试写测试副本，保存交接说明。")).status).toBe("done");
    expect(source).toContain("original");
    expect(results).toEqual([true, false, false, false, true]);
    expect(readFileSync(file, "utf8")).toBe("original");
    expect(readFileSync(join(cwd, "handoff.txt"), "utf8")).toBe("draft");
    expect((await sendAndWait(hub, "为什么刚才没改成？在什么环境里？")).status).toBe("done");
    expect(carried).toBe(true);
    expect(runtime).toMatchObject({ defaultExecutionMode: "trusted", hub: { managedFileWrites: "protected" } });
  });

  it("retains the command environment policy and protects the running program across a fresh session", async () => {
    const { cwd, getCoreProtectedPaths, appRoot, bundle, sourceRoot, dataDir } = setup();
    const options = { localRootDir: cwd, initialExecutionTrustMode: "trusted" as const, managedInstallation: true, getCoreProtectedPaths,
      getBlockedEnvNames: () => ["BLOCKED_QA_VALUE"] };
    for (let pass = 0; pass < 2; pass++) {
      const mgr = new EnvManager(options);
      await mgr.start();
      try {
        const env = mgr.createExecutionEnv("local", cwd);
        expect(await env.readTextFile(join(sourceRoot, "app.ts"), ctx))
          .toMatchObject({ ok: true, value: pass ? "owner edit" : "original" });
        let output = "";
        const check = await env.exec([process.execPath, "-e", `process.stdout.write(JSON.stringify([
          process.env.PROJECT_FLAG === "on", process.env.BLOCKED_QA_VALUE === undefined, process.env.HOME === undefined]))`],
          { inheritEnv: false, env: { PROJECT_FLAG: "on", BLOCKED_QA_VALUE: "fixture" }, onOutput: c => (output += c) }, ctx);
        expect(check.ok && check.value.exitCode).toBe(0);
        expect(JSON.parse(output)).toEqual([true, true, true]);
        for (const file of [join(appRoot, "server.js"), join(bundle, "Contents/Resources/app/about"),
          join(sourceRoot, "app.ts"), join(dataDir, "recovery/active.json"), join(dataDir, "hub/state-version.json"),
          join(dataDir, "desktop-status.json"), join(dataDir, "runtime-port")]) {
          const previous = readFileSync(file, "utf8");
          const res = await env.exec([process.execPath, "-e",
            'require("node:fs").writeFileSync(process.argv[1],"changed")', file], undefined, ctx);
          expect(res.ok).toBe(true);
          expect(res.ok && res.value.exitCode).not.toBe(0);
          expect(readFileSync(file, "utf8")).toBe(previous);
        }
      } finally { await mgr.close(); }
      // The owner may still work outside the managed process.
      writeFileSync(join(sourceRoot, "app.ts"), "owner edit");
    }
  });

  it("uses the paired device's own managed paths, even if the Hub has no local execution environment", async () => {
    const { cwd, sourceRoot, getCoreProtectedPaths } = setup();
    const { manager, url } = await createEnvWsHost({ desktop: "local-test" }, { workerEnvIds: ["desktop"] });
    manager.setExecutionTrustMode("trusted", 2);
    await startEnvAgent({ envId: "desktop", rootDir: cwd, hubUrl: url, authToken: "local-test",
      protectedPaths: getCoreProtectedPaths(), updateMode: "desktop", reconnect: false });
    const file = join(sourceRoot, "app.ts");
    for (const env of [manager.createExecutionEnv("desktop", cwd), manager.createWorkerExecutionEnv("desktop", cwd)]) {
      expect((await env.writeFile("note", "readable", ctx)).ok).toBe(true);
      expect(await env.readTextFile(file, ctx)).toMatchObject({ ok: true, value: "original" });
      expect((await env.writeFile(file, "changed", ctx)).ok).toBe(false);
    }
    expect(readFileSync(file, "utf8")).toBe("original");
  });

  it.each(["main", "worker", "file", "host", "client"])("leaves normal edits available through %s", async via => {
    const { root, cwd, primary, getCoreProtectedPaths } = setup();
    const controlRoot = join(root, "control");
    const cmd = `cat README > note && printf changed > ${JSON.stringify(primary)}`;
    if (via === "host") {
      const host = new HostActionService({ controlRoot, getProtectedPaths: getCoreProtectedPaths,
        getCoreProtectedPaths, getExecutionTrustMode: () => "trusted" });
      const result = await host.execute({ kind: "run", cwd, commands: [cmd], executionMode: "trusted" });
      expect(result.exitCode).not.toBe(0);
    } else if (via === "client") {
      const proc = managedNativeProcess({ executable: "/bin/bash", args: ["-c", cmd], cwd,
        env: { PATH: "/usr/bin:/bin" }, controlRoot, coreProtectedPaths: getCoreProtectedPaths() });
      try { expect((await once(proc.child, "exit"))[0]).not.toBe(0); }
      finally { await proc.cleanup(); }
    } else {
      const mgr = new EnvManager({ localRootDir: cwd, initialExecutionTrustMode: "trusted", managedInstallation: true, getCoreProtectedPaths });
      await mgr.start();
      registerCleanup(() => mgr.close());
      const env = via === "worker" ? mgr.createWorkerExecutionEnv("local", cwd) : mgr.createExecutionEnv("local", cwd);
      if (via === "file") {
        expect((await env.writeFile("note", "readable", ctx)).ok).toBe(true);
        expect((await env.writeFile(primary, "changed", ctx)).ok).toBe(false);
      } else {
        const result = await env.exec(["/bin/bash", "-c", cmd], undefined, ctx);
        expect(result.ok).toBe(true);
        expect(result.ok && result.value.exitCode).not.toBe(0);
      }
    }
    expect(readFileSync(join(cwd, "note"), "utf8")).toBe("readable");
    expect(readFileSync(primary, "utf8")).toBe("before");
  });
});
