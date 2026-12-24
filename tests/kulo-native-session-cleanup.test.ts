import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
import type { ExternalAgentRequest } from "@kulo/protocol";
import { managedNativeProcess } from "../packages/env/src/external-agent-drivers.js";
import { ExternalAgentService } from "../packages/env/src/external-agents.js";
import { ProjectDirectoryRegistry } from "../packages/env/src/project-directories.js";
import * as supervisor from "../packages/env/src/worker-supervisor.js";
import { createFakeAcpPipe } from "./helpers/acp-harness.js";
import { createGate, readJson, registerCleanup, useTempDir, waitFor, writeJson } from "./helpers/temp-env.js";

const denied = () => Object.assign(new Error("kill EPERM"), { syscall: "kill", code: "EPERM" });
const gone = () => Object.assign(new Error("kill ESRCH"), { syscall: "kill", code: "ESRCH" });

it.skipIf(process.platform !== "darwin").each(["stopped", "cleanup_pending"])(
  "persists %s after a denied final signal in the standalone supervisor", async state => {
    const control = useTempDir("kulo-standalone-cleanup");
    const cmd = [...supervisor.supervisedCommand([process.execPath, "-e", "setTimeout(() => {}, 50)"], control)];
    const program = cmd.indexOf("-e") + 1;
    // The child exits on its own. Only the standalone supervisor sees this simulated race.
    cmd[program] = `
      let checks = 0;
      process.kill = (pid, signal) => {
        if (pid >= 0 || (signal !== "SIGKILL" && signal !== 0)) throw new Error("Unexpected signal");
        if (signal === 0 && ++checks >= 2 && ${state === "stopped"}) throw Object.assign(new Error("gone"), { code: "ESRCH" });
        throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
      };
      ${cmd[program]}`;
    const sup = spawn(cmd[0]!, cmd.slice(1), { cwd: control, env: { HOME: control, TMPDIR: control }, stdio: "pipe" });
    const [code] = await once(sup, "close");
    expect(readJson(control, "execution.json")).toMatchObject({ state });
    expect(code).toBe(0);
  },
);

it.skipIf(process.platform !== "darwin").each([
  ["running", "denied", false],
  ["cleanup_pending", "denied", false],
  ["running", "draining", false],
  ["running", "stuck", true],
  ["running", "unconfirmed", true],
  ["running", "reused", true],
  ["running", "unexpected", "EIO"],
] as const)("requires confirmed process group exit (%s, %s)", async (state, scenario, pending) => {
  const control = useTempDir("kulo-native-group");
  const childPid = scenario === "reused" ? process.pid : 2_147_483_600;
  writeJson(path.join(control, "execution.json"), {
    state, supervisorPid: process.pid, supervisorIdentity: "previous-supervisor", childPid, childIdentity: "previous-child",
  });
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const start = Date.now();
  const kill = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    expect([pid, signal]).toEqual([-childPid, 0]);
    if (scenario === "unexpected") throw Object.assign(new Error("probe failed"), { code: "EIO" });
    if (scenario === "unconfirmed") throw denied();
    if (scenario === "reused" || scenario === "stuck") return true;
    if (Date.now() - start >= 120) throw gone();
    if (scenario === "denied") throw denied();
    return true;
  });
  try {
    const result = supervisor.cleanSupervisedExecution(control).catch((e: NodeJS.ErrnoException) => e.code);
    await vi.advanceTimersByTimeAsync(2_500);
    expect(await result).toBe(pending);
    expect(kill).toHaveBeenCalled();
    if (scenario === "reused") expect(kill).toHaveBeenCalledTimes(1);
    expect(kill.mock.calls.every(([pid, signal]) => pid === -childPid && signal === 0)).toBe(true);
  } finally {
    kill.mockRestore();
    vi.useRealTimers();
  }
});

it.skipIf(process.platform === "win32")("shares in-flight cleanup but allows fresh verification after an error", async () => {
  const cwd = useTempDir("kulo-native-recheck");
  const controlRoot = path.join(cwd, "controls");
  const proc = managedNativeProcess({
    executable: process.execPath, args: ["-e", "setTimeout(() => {}, 50)"], cwd, controlRoot,
    env: { HOME: cwd, TMPDIR: cwd, PATH: "/usr/bin:/bin" },
  });
  await once(proc.child, "close");
  const control = path.join(controlRoot, fs.readdirSync(controlRoot)[0]!);
  const { temporaryDir } = readJson<{ temporaryDir: string }>(control, "owner.json");
  registerCleanup(() => fs.rmSync(temporaryDir, { recursive: true, force: true }));
  const file = path.join(control, "execution.json");
  const receipt = fs.readFileSync(file);
  fs.writeFileSync(file, "{");
  try {
    const cleanup = proc.cleanup();
    expect(proc.cleanup()).toBe(cleanup);
    await expect(cleanup).rejects.toBeInstanceOf(SyntaxError);
    expect(fs.existsSync(file)).toBe(true);
  } finally {
    fs.writeFileSync(file, receipt);
  }
  await expect(proc.cleanup()).resolves.toBe(true);
  expect(fs.existsSync(control)).toBe(false);
});

it.skipIf(process.platform === "win32").each(["pipe", "terminal"])(
  "rechecks a completed session's pending %s only for the same authorized workspace", async source => {
    const root = useTempDir("kulo-recheck");
    const cwd = path.join(root, "project");
    const registry = new ProjectDirectoryRegistry({
      deviceId: "local", filePath: path.join(root, ".kulo-env", "grants.json"), scratchRoot: path.join(root, "scratch"),
    });
    const grant = registry.authorize({ projectId: "project", operationId: "grant", path: cwd, create: true });
    const fake = createFakeAcpPipe({ autoFinish: false });
    let released = false, checks = 0;
    const resumed = createGate();
    const clean = supervisor.cleanSupervisedExecution;
    const verify = vi.spyOn(supervisor, "cleanSupervisedExecution").mockImplementation(async control => {
      checks++;
      const { temporaryDir } = readJson<{ temporaryDir: string }>(control, "owner.json");
      registerCleanup(() => fs.rmSync(temporaryDir, { recursive: true, force: true }));
      return released ? clean(control) : true;
    });
    const env = new ExternalAgentService({
      envId: "local", rootDir: root, projectRegistry: registry,
      mainBrainToolHandler: async () => ({ ok: true }),
      pipeFactory: async options => {
        const pipe = await fake.pipeFactory(options);
        if (source !== "pipe" || fake.pipes.length > 1) return pipe;
        return { ...pipe, cleanup: async () => { checks++; if (released) await resumed.promise; return released; } };
      },
    });
    const first: Extract<ExternalAgentRequest, { operation: "run" }> = {
      operation: "run", binding: { kind: "antigravity", envId: "local", executable: process.execPath },
      taskId: "main-brain-conv-7", requestId: "first", runEpoch: 1, prompt: "first",
      cwd, readOnly: false, allowSubagents: false, timeoutMs: 10_000,
      projectId: "project", directoryId: grant.directoryId, grantRevision: grant.revision,
      mainBrain: { mode: "main_brain", conversationId: 7, turnToken: "first", agentName: "Kulo", posture: "federated_os" },
    };
    try {
      await env.request(first);
      await waitFor(() => fake.seenPrompts.length === 1, 4_000);
      const sessionId = fake.latestSessionId;
      if (source === "terminal") {
        fake.emit({ jsonrpc: "2.0", id: "term", method: "terminal/create",
          params: { sessionId, command: process.execPath, args: ["-e", "setTimeout(() => {}, 40)"], cwd } });
        const reply = await waitFor(() => fake.sent.find(m => m.id === "term"), 4_000);
        expect(reply.result).toHaveProperty("terminalId");
        fake.emit({ jsonrpc: "2.0", id: "exit", method: "terminal/wait_for_exit",
          params: { sessionId, terminalId: (reply.result as { terminalId: string }).terminalId } });
        const exit = await waitFor(() => fake.sent.find(m => m.id === "exit"), 4_000);
        expect(exit.result).toMatchObject({ exitCode: 0 });
      }
      fake.emitText("OK");
      fake.emitFinish();
      await waitFor(() => checks > 0, 4_000);
      const closed = await env.request({ operation: "close", runId: first.requestId });
      expect(closed).toMatchObject({ type: "run", run: { state: "completed", quiescent: false } });
      const next = { ...first, requestId: "second", sessionId, runEpoch: 2, prompt: "second" };
      const attempts = checks;
      await expect(env.request({ ...next, directoryId: "different" })).rejects.toThrow(/cleanup/);
      await expect(env.request({ ...next, grantRevision: grant.revision + 1 })).rejects.toThrow(/cleanup/);
      await expect(env.request({ ...next, mainBrain: { ...first.mainBrain!, conversationId: 8 } })).rejects.toThrow(/cleanup/);
      await expect(env.request({ ...next, sessionId: "different-session" })).rejects.toThrow(/session/i);
      await expect(env.request({ ...next, binding: { ...first.binding, envId: "different" } })).rejects.toThrow(/device/);
      await expect(env.request({ ...next, cwd: root })).rejects.toThrow();
      expect(checks).toBe(attempts);
      await expect(env.request(next)).rejects.toThrow(/cleanup/);
      expect(checks).toBe(attempts + 1);
      expect(fake.pipes).toHaveLength(1);
      released = true;
      if (source === "pipe") {
        const changed = { ...next, binding: { ...next.binding } };
        const waiting = env.request(changed);
        await waitFor(() => checks === attempts + 2, 4_000);
        changed.binding.envId = "different";
        resumed.resolve();
        await expect(waiting).rejects.toThrow(/device/);
        expect(fake.pipes).toHaveLength(1);
      }
      await expect(env.request(next)).resolves.toMatchObject({ type: "run" });
      await waitFor(() => fake.seenPrompts.length === 2, 4_000);
      expect(fake.latestSessionId).toBe(sessionId);
      expect(fake.pipes).toHaveLength(2);
      fake.emitText("done");
      fake.emitFinish();
    } finally {
      resumed.resolve();
      released = true;
      verify.mockRestore();
      await env.close();
    }
  },
);
