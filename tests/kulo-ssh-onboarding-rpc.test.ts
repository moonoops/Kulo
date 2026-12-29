import { EventEmitter, once } from "node:events";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as P from "@kulo/protocol";
import { invokeSshConfigConnector, type SshOnboardingContext } from "../packages/env/src/connectors/ssh-config.js";
import { createEnvWsHost, startEnvAgent } from "./helpers/net-ws-harness.js";
import { stubEnv, useTempDir, writeFile } from "./helpers/temp-env.js";

const spawnSsh = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (load) => {
  const original = await load<typeof import("node:child_process")>();
  return {
    ...original, spawn: (file: string, ...args: unknown[]) =>
      file === "ssh" || file === "ssh-keyscan" ? spawnSsh(file, ...args) : Reflect.apply(original.spawn, undefined, [file, ...args]),
  };
});

class FakeSsh extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly kill = vi.fn(() => { queueMicrotask(() => this.emit("close", null)); return true; });
  end(text: string, exit = 0) {
    queueMicrotask(() => { this.stdout.end(text); this.emit("close", exit); });
    return this;
  }
}

const alias = "lab-pc";
const connectionId = "connection-1234567890abcdef1234567890abcdef";
const id = "060a50f1-6178-4653-b792-729e6aeb753f";
const driverId = "ssh-onboarding" as const;
const run = { driverId, action: "run" as const, alias, connectionId, command: "echo ready", timeoutMs: 10_000 };
const open = {
  driverId, action: "open" as const, alias, connectionId, id, remotePort: 42735,
  command: `'/usr/bin/node' -e "console.log('KULO-TUNNEL-READY');process.stdin.resume()"`,
};

afterEach(() => { spawnSsh.mockReset(); vi.restoreAllMocks(); });

function fixture() {
  const homeDir = useTempDir("kulo-onboarding-rpc-");
  writeFile(path.join(homeDir, ".ssh", "config"), "Host lab-pc\n  HostName 192.0.2.70\n  User dev\n");
  const privateDir = path.join(homeDir, "private");
  const life = new AbortController(), controller = new AbortController();
  const tunnels = {
    progressSink: vi.fn(),
    open: vi.fn(async () => ({ ok: true })),
    wait: vi.fn(async () => ({ ok: true, data: { active: true } })),
    close: vi.fn(),
  };
  const context: SshOnboardingContext = {
    tunnels, lifetime: life.signal, target: { wsUrl: "ws://127.0.0.1:8888/ws/env" },
  };
  const invoke = (r: Extract<P.DeviceConnectorCall, { driverId: typeof driverId }>, ctx = context) =>
    invokeSshConfigConnector(privateDir, r, controller.signal, { homeDir, platform: "darwin", useOpenSshResolve: false }, ctx);
  return { homeDir, privateDir, life, controller, invoke, tunnels, context };
}

describe("SSH onboarding connector contract", () => {
  it("accepts only the bounded, source-side onboarding operations", () => {
    expect(P.isConnectorCallRequest(run)).toBe(true);
    expect(P.isConnectorCallRequest({ ...run, input: "sample\n", keepStdinOpen: true, timeoutMs: 360_000 })).toBe(true);
    expect(P.isConnectorCallRequest(open)).toBe(true);
    for (const exe of ["'/a'\\''b/node'", '"C:\\Program Files\\node.exe"', "& 'C:\\a''b\\node.exe'"]) {
      expect(P.isConnectorCallRequest({ ...open, command: open.command.replace("'/usr/bin/node'", exe) })).toBe(true);
    }
    for (const action of ["wait", "close"]) expect(P.isConnectorCallRequest({ driverId, action, id })).toBe(true);
    for (const bad of [
      { ...run, alias: "-bad" }, { ...run, alias: "lab pc" }, { ...run, alias: "foo*" },
      { ...run, connectionId: "../file" }, { ...run, env: {} }, { ...run, timeoutMs: 360_001 },
      { ...run, input: "a".repeat(16_385) }, { ...run, input: "\0" }, { ...run, input: "文".repeat(6_000) },
      { ...run, command: "x".repeat(65_537) }, { ...run, command: "echo\0foo" }, { ...run, command: " " },
      { ...open, remotePort: -1 }, { ...open, id: "bad" }, { ...open, hubPort: 443 },
      { ...open, command: "echo ready" }, { ...open, input: "ignored" },
      { ...open, command: "echo unexpected; " + open.command },
      { driverId, action: "wait", id, alias }, { driverId, action: "close", id, target: "example.org" },
    ]) expect(P.isConnectorCallRequest(bad)).toBe(false);
  });

  it("refuses unavailable aliases, insecure or absent sessions, and expired monitoring requests", async () => {
    const { invoke, context, controller, privateDir, homeDir, tunnels, life } = fixture();
    expect(await invokeSshConfigConnector(privateDir, run, controller.signal, { homeDir, platform: "darwin" }))
      .toMatchObject({ ok: false, code: "connection_device_unsupported" });
    for (const wsUrl of ["ws://192.0.2.70/ws/env", "wss://remote.invalid/ws/env"]) {
      expect(await invoke(run, { ...context, target: { wsUrl } })).toMatchObject({ ok: false, code: "connection_device_unsupported" });
    }
    expect(await invoke({ ...run, alias: "missing" })).toMatchObject({ ok: false, code: "ssh_host_not_found" });
    expect(await invoke({ driverId, action: "wait", id })).toMatchObject({ ok: true, data: { active: true } });
    expect(await invoke({ driverId, action: "close", id })).toEqual({ ok: true });
    life.abort();
    for (const action of ["wait", "close"] as const) {
      expect(await invoke({ driverId, action, id })).toMatchObject({ ok: false, code: "connection_cancelled" });
    }
    expect(tunnels.wait).toHaveBeenCalledTimes(1);
    expect(tunnels.close).toHaveBeenCalledTimes(1);
    expect(spawnSsh).not.toHaveBeenCalled();
  });

  it("passes pairing input verbatim only to stdin and preserves SSH auth errors", async () => {
    const { invoke, privateDir } = fixture();
    const child = new FakeSsh();
    const input = "example payload\n";
    const known = path.join(privateDir, "connection-ssh", connectionId + ".known-hosts");
    writeFile(known, "fixture");
    spawnSsh.mockReturnValueOnce(child);
    const read = once(child.stdin, "data");
    const pending = invoke({ ...run, input });
    const [bytes] = await read;
    expect(bytes.toString()).toBe(input);
    const [, args, opts] = spawnSsh.mock.calls[0]!;
    expect(args.slice(-3)).toEqual(["--", alias, run.command]);
    expect(args).toEqual(expect.arrayContaining(["StrictHostKeyChecking=yes", "ForwardAgent=no", "ClearAllForwardings=yes", "ControlPath=none"]));
    expect(args.join(" ")).toContain(known);
    expect(JSON.stringify([args, opts.env]).includes("example payload")).toBe(false);
    expect(child.stdin.writableEnded).toBe(true);
    child.stdin.emit("error", new Error("pipe already closed"));
    child.stderr.end("Permission denied.");
    child.end("", 255);
    expect(await pending).toEqual({ ok: true, data: { exitCode: 255, stdout: "", stderr: "Permission denied." } });
  });

  it("does not report success when pairing input could not be written", async () => {
    const { invoke } = fixture();
    const child = new FakeSsh();
    spawnSsh.mockReturnValueOnce(child);
    const read = once(child.stdin, "data");
    const pending = invoke({ ...run, input: "example\n" });
    await read;
    child.stdin.emit("error", new Error("write failed"));
    child.end("");
    expect(await pending).toMatchObject({ ok: false, code: "connection_execution_failed" });
  });

  it("signals installer EOF on cancellation and terminates an ongoing command when its transport closes", async () => {
    for (const keepStdinOpen of [true, false]) {
      const { invoke, life, controller } = fixture();
      const child = new FakeSsh();
      spawnSsh.mockReturnValueOnce(child);
      const read = once(child.stdin, "data");
      const pending = invoke({ ...run, input: "example\n", keepStdinOpen });
      await read;
      if (keepStdinOpen) {
        expect(child.stdin.writableEnded).toBe(false);
        controller.abort();
        expect(child.stdin.writableEnded).toBe(true);
        child.end("");
      } else {
        life.abort();
        expect(child.kill).toHaveBeenCalledWith("SIGTERM");
      }
      expect(await pending).toMatchObject({ ok: false, code: "connection_cancelled" });
    }
  });

  it("opens only a checked alias with no inherited forwards and binds the paired Hub transport", async () => {
    const { invoke, tunnels, context } = fixture();
    const cfg = "hostname 192.0.2.70\nuser dev\ntunnel false\n";
    for (const extra of ["localforward 8010 localhost:8011", "remoteforward 9900 localhost:9901", "dynamicforward 8080", "tunnel yes"]) {
      spawnSsh.mockImplementationOnce(() => new FakeSsh().end(cfg + extra));
      expect(await invoke(open)).toMatchObject({ ok: false, code: "connection_ssh_forwarding_conflict" });
    }
    spawnSsh.mockImplementationOnce(() => new FakeSsh().end("", 255));
    expect(await invoke(open)).toMatchObject({ ok: false, code: "connection_execution_failed" });
    expect(tunnels.open).not.toHaveBeenCalled();
    spawnSsh.mockImplementationOnce(() => new FakeSsh().end(cfg));
    expect(await invoke(open)).toEqual({ ok: true });
    const call = vi.mocked(context.tunnels.open).mock.calls[0]![0];
    expect(call.target).toBe(context.target);
    expect(call.lifetime).toBe(context.lifetime);
    expect(call.args.slice(-2)).toEqual(["--", alias]);
    expect(call.args).not.toContain("ClearAllForwardings=yes");
    expect(call.args).toEqual(expect.arrayContaining(["ForwardAgent=no", "Tunnel=no", "StrictHostKeyChecking=yes"]));
  });

  it.skipIf(process.platform === "win32")("allows the paired Env but no plain CLI Env, including over a real WebSocket", async () => {
    const { homeDir } = fixture();
    vi.spyOn(os, "homedir").mockReturnValue(homeDir);
    stubEnv({ HOME: homeDir, SSH_AUTH_SOCK: undefined });
    const { manager, url } = await createEnvWsHost({ cli: "test-cli", book: "test-book" });
    for (const envId of ["cli", "book"]) {
      await startEnvAgent({
        envId, rootDir: useTempDir("kulo-test-ssh-agent-"), hubUrl: url + "/ws/env", authToken: "test-" + envId,
        reconnect: false, pairedDevice: envId === "book", capabilities: [P.DEVICE_SSH_ONBOARDING_CAPABILITY],
      });
    }
    expect(manager.getEnvDescriptor("cli")?.capabilities).not.toContain(P.DEVICE_SSH_ONBOARDING_CAPABILITY);
    expect(manager.getEnvDescriptor("book")?.capabilities).toContain(P.DEVICE_SSH_ONBOARDING_CAPABILITY);
    expect(await manager.callConnector("cli", run)).toMatchObject({ ok: false, code: "connection_device_unsupported" });
    expect(spawnSsh).not.toHaveBeenCalled();
    spawnSsh.mockImplementationOnce(() => new FakeSsh().end("hostname 192.0.2.70\nuser dev\n"));
    spawnSsh.mockImplementationOnce(() => new FakeSsh().end("ready\n"));
    expect(await manager.callConnector("book", run)).toEqual({ ok: true, data: { stdout: "ready\n", stderr: "", exitCode: 0 } });
    expect(spawnSsh).toHaveBeenCalledTimes(2);
  });
});
