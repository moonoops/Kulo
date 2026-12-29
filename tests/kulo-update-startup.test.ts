import path from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { renderDetachedUpdaterScript } from "../packages/env/src/desktop-update-worker.js";

// Run the worker's macOS branch with a fake clock, open command and kit.
// The actual IPC handshake runs in a separate Node process in kulo-update-handoff.
function runScenario(observation: string | Error, failure = "", releaseId = "release-candidate") {
  const source = renderDetachedUpdaterScript();
  const body = source.slice(source.indexOf("async function applyMac("), source.indexOf("async function applyAppImage("));
  const job = { targetPath: "/fixture/Kulo.app", dataDir: "/fixture/data", version: "2.3.4" };
  const logs: string[] = [];
  let now = 1000;
  const rec = {
    replaceMacApplication: vi.fn(async () => {
      now += 500;
      return { backup: "/fixture/backup", releaseId };
    }),
    restoreMacApplication: vi.fn(),
    inspectMacStartup: vi.fn(async () => {
      if (observation instanceof Error) throw observation;
      return observation;
    }),
  };
  const open = vi.fn(async (_command: string, _args: string[]) => {
    if (failure === "timeout") throw Object.assign(new Error("timeout"), { killed: true });
  });
  const result = runInNewContext(body + "\napplyMac(job, rec)", {
    job, rec, path, Date: { now: () => now }, execFileAsync: open, randomUUID: () => "this-launch",
    setTimeout: (cb: () => void, delay: number) => { now += delay; cb(); },
    fs: {
      lstatSync: () => failure && now > 1500 ? { isFile: () => true, size: 300 } : undefined,
      readFileSync: () => failure === "partial" ? "{" : JSON.stringify({ at: now, phase: "desktop-import", updateAttempt: failure }),
    },
    log: (message: string) => logs.push(message), safeErrorSummary: () => "test failure",
  }, { timeout: 2000 }) as Promise<void>;
  return { job, logs, rec, open, result };
}

describe("detached updater startup observation", () => {
  it("checks the exact replaced release after opening it and reports only a confirmed startup", async () => {
    const { job, logs, rec, result } = runScenario("running");
    await result;
    expect(rec.inspectMacStartup).toHaveBeenCalledWith(job.dataDir, job.targetPath, "release-candidate", 1500);
    expect(logs.at(-1)).toContain("已确认新版本启动");
    expect(rec.restoreMacApplication).not.toHaveBeenCalled();
  });

  it.each(["unverified", new Error("private-error")])("keeps uncertain results separate from failure", async observation => {
    const { logs, rec, result } = runScenario(observation);
    await result;
    expect(logs.at(-1)).toContain("启动状态未确认");
    expect(logs.join(" ")).not.toMatch(/更新完成|已确认新版本启动|private-error/);
    expect(rec.restoreMacApplication).not.toHaveBeenCalled();
  });

  it("does not infer the identity of a replacement from a display version", async () => {
    const { logs, rec, result } = runScenario("running", "", "");
    await result;
    expect(logs.at(-1)).toContain("启动状态未确认");
    expect(rec.inspectMacStartup).not.toHaveBeenCalled();
    expect(rec.restoreMacApplication).not.toHaveBeenCalled();
  });

  it.each(["other-launch", "partial", "timeout"])("does not roll back on inconclusive evidence (%s)", async failure => {
    const { rec, result } = runScenario("unverified", failure);
    await result;
    expect(rec.restoreMacApplication).not.toHaveBeenCalled();
  });

  it("keeps the guarded restore on a bootstrap failure for this launch", async () => {
    const { job, rec, open, result } = runScenario("running", "this-launch");
    await expect(result).rejects.toThrow("已恢复上个版本");
    expect(rec.restoreMacApplication).toHaveBeenCalledWith(job.dataDir, "/fixture/backup", true, true);
    expect(open).toHaveBeenCalledTimes(2);
    expect(open.mock.calls[0]![1]).toContain("--kulo-update-attempt=this-launch");
    expect(open.mock.calls[1]![1]).not.toContain("--kulo-update-attempt=this-launch");
    expect(rec.inspectMacStartup).not.toHaveBeenCalled();
  });
});
