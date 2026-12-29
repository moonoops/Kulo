import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { runAgentProjectRequest } from "../packages/env/src/agent-stream-spawn.js";
import * as isolation from "../packages/env/src/isolation.js";
import * as supervisor from "../packages/env/src/worker-supervisor.js";
import { createEnvWsHost, startEnvAgent } from "./helpers/net-ws-harness.js";
import { readJson, useTempDir, waitFor, writeJson } from "./helpers/temp-env.js";

it.skipIf(process.platform !== "darwin")("recognizes the same live supervisor in a different time zone", async () => {
  const control = useTempDir("kulo-worker-zone");
  const helper = path.join(control, "macos-worker-cleanup");
  // Test the real supervisor with a harmless child. Only the native membership check is a fixture.
  fs.writeFileSync(helper, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const command = supervisor.supervisedCommand(
    [process.execPath, "-e", "setTimeout(() => {}, 20000)"], control, [helper, "--cleanup", "fixture", "negative"],
  );
  const child = spawn(command[0]!, command.slice(1), {
    cwd: control, stdio: "pipe",
    env: { HOME: control, TMPDIR: control, TZ: new Date().getTimezoneOffset() === 0 ? "Asia/Shanghai" : "UTC" },
  });
  const closed = once(child, "close");
  try {
    const state = await waitFor(() => {
      if (!fs.existsSync(path.join(control, "execution.json"))) return;
      const row = readJson<{ state: string; childPid: number; childIdentity: string; supervisorIdentity: string }>(control, "execution.json");
      return row.state === "running" ? row : undefined;
    }, 5_000);
    const observed = [supervisor.processFingerprint(child.pid!), supervisor.processFingerprint(state.childPid)];
    await expect(supervisor.cleanSupervisedExecution(control)).resolves.toBe(false);
    expect(readJson(control, "execution.json")).toMatchObject({ state: "stopped" });
    expect(observed).toEqual([state.supervisorIdentity, state.childIdentity]);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await closed;
  }
});

it.skipIf(process.platform !== "darwin")("keeps a live owner recorded with a legacy local start time", async () => {
  const root = useTempDir("kulo-legacy-owner");
  const control = fs.mkdtempSync(path.join(root, "kulo-worker-control-"));
  const temporaryDir = fs.mkdtempSync(path.join(root, "kulo-worker-"));
  const ownerIdentity = execFileSync("/bin/ps", ["-p", String(process.pid), "-o", "lstart="], {
    encoding: "utf8", env: { LC_ALL: "C" },
  }).trim();
  writeJson(path.join(control, "owner.json"), { ownerPid: process.pid, ownerIdentity, workspaceDir: root, temporaryDir });
  expect(supervisor.hasOrphanedExecution(root, root)).toBe(false);
  await expect(supervisor.cleanupRecordedExecutions(root)).resolves.toBe(false);
  expect(fs.existsSync(control) && fs.existsSync(temporaryDir)).toBe(true);
});

it.each(["cleanup", "revoke"] as const)("preserves pending stream ownership during a project %s sweep", async action => {
  const root = useTempDir("kulo-pending-sweep");
  const workspaceDir = path.join(root, "project"), executions = path.join(root, "executions");
  fs.mkdirSync(workspaceDir);
  fs.mkdirSync(executions);
  const projectId = "project";
  const services = {
    projects: { privateDirectory: root, revoke: vi.fn() },
    stagedWorkspaces: { discardProject: vi.fn() },
    externalAgents: { stopProject: async () => false },
  } as unknown as Parameters<typeof runAgentProjectRequest>[2];
  const record = () => {
    const controlDir = fs.mkdtempSync(path.join(executions, "kulo-worker-control-"));
    const temporaryDir = fs.mkdtempSync(path.join(root, "kulo-worker-"));
    writeJson(path.join(controlDir, "owner.json"), {
      workspaceDir, projectId, temporaryDir, ownerPid: process.pid, ownerIdentity: supervisor.processFingerprint(process.pid),
    });
    return { controlDir, temporaryDir };
  };
  const live = record(), stale = record();
  const request = action === "revoke" ? { action, projectId } as const : { action, workspaceDir } as const;
  const outcome = await runAgentProjectRequest("stop", request, services,
    [[1, { workspaceDir, projectId, controlDir: live.controlDir }]], async () => true);
  expect(outcome.result).toEqual({ cleanupPending: true });
  for (const dir of Object.values(live)) expect(fs.existsSync(dir)).toBe(true);
  for (const dir of Object.values(stale)) expect(fs.existsSync(dir)).toBe(false);
  const settled = await runAgentProjectRequest("again", request, services, [], async () => false);
  expect(settled.result).toEqual({ cleanupPending: false });
  for (const dir of Object.values(live)) expect(fs.existsSync(dir)).toBe(false);
});

it.skipIf(process.platform === "win32").each([false, true])(
  "waits for supervisor close and releases a stream once (late exit: %s)", async late => {
    const root = useTempDir("kulo-stream-close");
    const workspaceDir = path.join(root, "work");
    fs.mkdirSync(workspaceDir);
    const ready = path.join(root, "ready"), stopping = path.join(root, "stopping"), gate = path.join(root, "exit");
    const script = `
      const fs = require("node:fs");
      const [ready, stopping, gate] = process.argv.slice(1);
      process.on("SIGTERM", () => {
        fs.writeFileSync(stopping, "");
        setInterval(() => { if (fs.existsSync(gate)) process.exit(0); }, 10);
      });
      setTimeout(() => process.exit(1), 15000);
      fs.writeFileSync(ready, String(process.pid));
    `;
    const cleanup = vi.fn(async () => false);
    const sandbox = vi.spyOn(isolation, "createWorkerSandbox").mockReturnValue({
      command: [process.execPath, "-e", script, ready, stopping, gate], temporaryDir: root, workspaceDir,
      port: 0, close: vi.fn(), cleanup,
    });
    const envId = "stream-close", authToken = "test-env";
    try {
      const { url, manager } = await createEnvWsHost({ [envId]: authToken }, { workerEnvIds: [envId] });
      const agent = await startEnvAgent({ hubUrl: url, envId, authToken, rootDir: root, reconnect: false });
      const env = manager.createExecutionEnv(envId, workspaceDir);
      const probe = env.readTextFile("probe", BACKGROUND_CONTEXT).catch(() => undefined);
      await waitFor(() => fs.existsSync(ready), 5_000);
      const stop = agent.stop();
      await waitFor(() => fs.existsSync(stopping), 5_000);
      if (late) await stop;
      expect(cleanup).not.toHaveBeenCalled();
      fs.writeFileSync(gate, "");
      await Promise.all([stop, probe]);
      await waitFor(() => cleanup.mock.calls.length > 0, 5_000);
      expect(cleanup).toHaveBeenCalledTimes(1);
    } finally {
      fs.writeFileSync(gate, "");
      sandbox.mockRestore();
    }
  }, 15_000,
);
