import { spawn } from "node:child_process";
import { expect, it, vi } from "vitest";
import { ExternalAgentRpc, nativeAgentPipe, runBoundedProcess } from "../packages/env/src/external-agent-rpc.js";

it("drops a late permission reply after stdin ended and settles outstanding calls on exit", async () => {
  const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: "pipe" });
  const close = () => child.stdin.end();
  const pipe = nativeAgentPipe({ child, close, cleanup: async () => true });
  const rpc = new ExternalAgentRpc({ failed: vi.fn(), notification: vi.fn(), request: async () => ({}) });
  rpc.attach(pipe);
  try {
    const result = expect(rpc.call("session/prompt", {})).rejects.toThrow("Agent exited");
    const write = vi.spyOn(child.stdin, "write");
    rpc.accept(Buffer.from('{"method":"session/request_permission","id":7,"params":{}}\n'));
    pipe.close();
    await result;
    expect(write).not.toHaveBeenCalled();
  } finally {
    rpc.close();
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
});

it("routes broken pipe events to the active connection without crashing the host", async () => {
  const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: "pipe" });
  const close = vi.fn(() => child.stdin.end());
  const pipe = nativeAgentPipe({ child, close, cleanup: async () => true });
  const failed = vi.fn();
  const rpc = new ExternalAgentRpc({ failed, notification: vi.fn(), request: async () => ({}) });
  rpc.attach(pipe);
  try {
    const result = expect(rpc.call("session/prompt", {})).rejects.toThrow("broken pipe");
    child.stdin.emit("error", new Error("broken pipe"));
    await result;
    expect(failed).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  } finally {
    rpc.close();
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
});

it("enforces maxBytes in UTF-8 bytes and preserves split multi-byte UTF-8 chunks in runBoundedProcess", async () => {
  const over = await runBoundedProcess({
    executable: process.execPath,
    args: ["-e", 'process.stdout.write("你".repeat(30_000))'],
    env: process.env,
    maxBytes: 64_000,
    timeoutMs: 5_000,
  });
  expect(over.overflow).toBe(true);
  expect(over.code).toBeNull();

  const split = await runBoundedProcess({
    executable: process.execPath,
    args: [
      "-e",
      'const b = Buffer.from("你好😀"); process.stdout.write(b.subarray(0, 1)); setTimeout(() => { process.stdout.write(b.subarray(1, 5)); setTimeout(() => process.stdout.write(b.subarray(5)), 15); }, 15);',
    ],
    env: process.env,
    maxBytes: 1_024,
    timeoutMs: 5_000,
  });
  expect([split.overflow, split.code, split.stdout, split.stdout.includes("\uFFFD")]).toEqual([false, 0, "你好😀", false]);
});
