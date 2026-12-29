import fs from "node:fs";
import fsp from "node:fs/promises";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runIsolatedCandidate } from "@kulo/recovery";

const request = { trialId: "isolated-sample", script: "return input.toUpperCase();", input: "苹果 and pears\n", timeoutMs: 3_000 };
const hash = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
afterEach(() => { vi.restoreAllMocks(); });

describe("local offline candidate authorization", () => {
  it("refuses missing authorization, invalid UTF-8, excessive resources and an already aborted request", async () => {
    const authorize = vi.fn(async () => true);
    expect((await runIsolatedCandidate(request)).status).toBe("denied");
    expect((await runIsolatedCandidate({ ...request, input: "\ud800", authorize })).status).toBe("denied");
    expect((await runIsolatedCandidate({ ...request, timeoutMs: Infinity, authorize })).status).toBe("denied");
    expect((await runIsolatedCandidate({ ...request, script: " ".repeat(100_000), authorize })).status).toBe("denied");
    expect((await runIsolatedCandidate({ ...request, signal: AbortSignal.abort(), authorize })).status).toBe("cancelled");
    expect(authorize).not.toHaveBeenCalled();
  });

  it("never falls back to direct execution when the OS isolation runtime is unavailable", async () => {
    const access = fsp.access;
    vi.spyOn(fsp, "access").mockImplementation((file, mode) => file === "/usr/bin/sandbox-exec"
      ? Promise.reject(new Error("missing sandbox")) : access(file, mode));
    const authorize = vi.fn(async () => true);
    expect((await runIsolatedCandidate({ ...request, authorize })).status).toBe("unavailable");
    expect(authorize).not.toHaveBeenCalled();
  });
});

describe.runIf(process.platform === "darwin")("macOS offline candidate", () => {
  it("binds one affirmative decision to the exact script and UTF-8 input and discards every temporary directory", async () => {
    const create = vi.spyOn(fsp, "mkdtemp");
    const authorize = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const original = { ...request, authorize };
    const running = runIsolatedCandidate(original);
    original.input = "must not be used";
    original.script = "return 'substitution';";
    const result = await running;
    expect(result).toMatchObject({ status: "completed", output: request.input.toUpperCase(), isolation: "macos-offline-v1" });
    expect(authorize).toHaveBeenCalledWith({
      trialId: request.trialId, scriptHash: hash(request.script), inputHash: hash(request.input),
      timeoutMs: request.timeoutMs, isolation: "macos-offline-v1",
    });
    expect(Object.isFrozen(authorize.mock.calls[0]![0])).toBe(true);
    expect((await runIsolatedCandidate({ ...request, authorize })).status).toBe("denied");
    expect(create.mock.calls).toHaveLength(1);
    expect(fs.existsSync(await create.mock.results[0]!.value)).toBe(false);
  });

  it("runs without host APIs, inherits no process state and exposes only the requested output", async () => {
    const result = await runIsolatedCandidate({
      ...request, authorize: async () => true,
      script: 'return [typeof process, typeof require, typeof fetch, typeof WebAssembly, input].join("/");',
    });
    expect(result).toMatchObject({ status: "completed", output: "undefined/undefined/undefined/object/" + request.input });
  });

  it("reaps crashed, oversized, hung and cancelled scripts without logging the material or leaving files", async () => {
    const create = vi.spyOn(fsp, "mkdtemp");
    const run = async (script: string, timeoutMs = 3_000, signal?: AbortSignal) => {
      const result = await runIsolatedCandidate({ ...request, script, signal, timeoutMs, authorize: async () => true });
      expect(JSON.stringify(result)).not.toContain(request.input.trim());
      expect(JSON.stringify(result)).not.toContain(script);
      return result.status;
    };
    expect(await run("throw new Error(input)")).toBe("failed");
    expect(await run("return input.repeat(10000)")).toBe("failed");
    expect(await run("for (;;) {}", 500)).toBe("timed_out");
    const controller = new AbortController();
    const beforeDispatch = vi.fn(() => { setTimeout(() => controller.abort(), 100); return true; });
    const pending = await runIsolatedCandidate({
      ...request, script: "for (;;) {}", signal: controller.signal, authorize: async () => true, beforeDispatch,
    });
    expect(beforeDispatch).toHaveBeenCalledOnce();
    expect(pending.status).toBe("cancelled");
    for (const item of create.mock.results) expect(fs.existsSync(await item.value)).toBe(false);
  }, 20_000);
});
