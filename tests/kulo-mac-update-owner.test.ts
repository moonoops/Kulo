import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { authorizeMacUpdate } from "../packages/env/src/mac-update-owner.js";

// Never bring up the operator's authentication dialog during a test.
const run = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async importOriginal => {
  const child = await importOriginal<typeof import("node:child_process")>();
  const { promisify } = await import("node:util");
  return { ...child, execFile: Object.assign(vi.fn(), { [promisify.custom]: run }) };
});

describe.runIf(process.platform === "darwin")("macOS update authorization", () => {
  const target = "/example/Kulo.app", version = "2.3.4", digest = "d".repeat(64);
  it("requires a fresh decision for this package from the installed helper", async () => {
    run.mockResolvedValueOnce({ stdout: "approved\n" }).mockResolvedValueOnce({ stdout: "cancelled\n" });
    expect(await authorizeMacUpdate(target, version, digest)).toBe(true);
    expect(await authorizeMacUpdate(target, version, digest)).toBe(false);
    expect(run).toHaveBeenCalledTimes(2);
    const [program, args, options] = run.mock.calls[0]!;
    expect(program).toBe(join(target, "Contents/Resources/runtime/kulo-owner-auth"));
    expect(args).toHaveLength(1);
    expect(args[0]).toContain(version);
    expect(args[0]).toContain(digest.slice(0, 16));
    expect(options.env).toEqual({ PATH: "/usr/bin:/bin" });
  });

  it("does not continue on missing, malformed, timed-out or unavailable authentication", async () => {
    run.mockClear();
    await expect(authorizeMacUpdate(target, "invalid", digest)).rejects.toThrow();
    await expect(authorizeMacUpdate(target, version, "unknown")).rejects.toThrow();
    expect(run).not.toHaveBeenCalled();
    for (const stdout of ["", "approved", "approved\napproved\n"]) {
      run.mockResolvedValueOnce({ stdout });
      await expect(authorizeMacUpdate(target, version, digest)).rejects.toThrow("未安装更新");
    }
    run.mockRejectedValueOnce(new Error("system failure"));
    await expect(authorizeMacUpdate(target, version, digest)).rejects.toThrow("未安装更新");
  });
});
