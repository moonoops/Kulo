import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RecoveryInspection } from "@kulo/protocol";
import { inspectCustomizationTarget } from "../packages/hub/src/customization-status.js";

const { inspectDesktopRuntime, verifyInstalledRelease } = vi.hoisted(() => ({ inspectDesktopRuntime: vi.fn(), verifyInstalledRelease: vi.fn() }));
vi.mock("@kulo/recovery", () => ({ inspectDesktopRuntime, verifyInstalledRelease }));

const DATA_DIR = "/fake/kulo-data", RELEASES_DIR = "/fake/kulo-releases", PARENT_PID = process.pid + 1000;

const rel = (id: string, version: string, inventoryHash: string, status = "ready") => ({
  id, root: `${RELEASES_DIR}/${id}`, managed: true, registeredAt: 1000, status, bytes: 64,
  manifest: { version, kind: "custom", artifactHash: "a".repeat(64), entryFiles: [], inventoryHash, fileCount: 1, totalBytes: 64 },
});
const sess = (releaseId: string, extra: Record<string, unknown> = {}) => ({
  attemptId: "att-1", releaseId, pid: PARENT_PID, childPids: [process.pid], startedAt: 1000, readyAt: 1100, ...extra,
});
const mkState = (extra: Record<string, unknown> = {}) => ({
  dataFormat: { status: "matched", hostVersion: 1, diskVersion: 1 }, formatVersion: 1, initialized: true,
  current: null, pending: null, baseline: null, history: [], releases: [], session: null, transaction: null,
  warnings: [], protectedReleaseIds: [], storage: { managedBytes: 0, budgetBytes: 1024 }, ...extra,
}) as unknown as RecoveryInspection;
const rtRun = (r: ReturnType<typeof rel>, extra: Record<string, unknown> = {}) => ({
  phase: "running", releaseId: r.id, inventoryHash: r.manifest.inventoryHash, delivery: { status: "unverified" }, originalScenario: "unverified", ...extra,
});
const rtPhase = (phase: "starting" | "not_running" | "unverified") => ({ phase, delivery: { status: "unverified" }, originalScenario: "unverified" });
const REL1 = rel("rel-1", "1.0.0", "hash-a"), TARGET1 = { releaseId: "rel-1", inventoryHash: "hash-a" };
const activeState = (r = REL1, extra: Record<string, unknown> = {}) => mkState({ current: r, releases: [r], session: sess(r.id), ...extra });

async function inspect(state: RecoveryInspection, target: { releaseId?: string; inventoryHash?: string }, getLatest = () => state) {
  return inspectCustomizationTarget(DATA_DIR, { inspect: async () => getLatest() }, state, target);
}

describe("inspectCustomizationTarget", () => {
  beforeEach(() => {
    inspectDesktopRuntime.mockReset();
    verifyInstalledRelease.mockReset();
    verifyInstalledRelease.mockImplementation(async (_root: string, id: unknown) => id);
  });

  it("requires launch evidence, full file check, and latest recovery.inspect() after slow checks for active", async () => {
    const state = activeState();
    inspectDesktopRuntime.mockResolvedValue(rtRun(REL1));
    expect((await inspect(state, TARGET1)).applicationState).toBe("active");
    expect(inspectDesktopRuntime).toHaveBeenCalledWith(DATA_DIR, state, process.pid);
    expect(verifyInstalledRelease).toHaveBeenCalledWith(REL1.root, REL1.manifest);
  });

  it("cannot be active when a concurrent restart occurs during verification", async () => {
    const initial = activeState();
    const restarted = activeState(REL1, { session: sess("rel-1", { attemptId: "att-2", pid: PARENT_PID + 1, childPids: [process.pid + 1], startedAt: 2000, readyAt: 2100 }) });
    let latest = initial;
    inspectDesktopRuntime.mockImplementation(async (_d: string, s: RecoveryInspection) => s?.session?.attemptId === "att-1" ? rtRun(REL1) : rtPhase("unverified"));
    verifyInstalledRelease.mockImplementation(async (_r: string, id: unknown) => { await Promise.resolve(); latest = restarted; return id; });
    expect((await inspect(initial, TARGET1, () => latest)).applicationState).not.toBe("active");
  });

  it("ignores unrelated chat delivery for original scenario and leaks no delivery or paths", async () => {
    inspectDesktopRuntime.mockResolvedValue(rtRun(REL1, { delivery: { status: "interrupted" }, retryDelivery: { status: "needs_review" }, originalScenario: "retry_needs_review" }));
    expect(await inspect(activeState(), TARGET1)).toEqual({ applicationState: "active", artifact: "a".repeat(16) });
  });

  it("returns unverified when proof is missing or identity changes", async () => {
    const state = activeState();
    inspectDesktopRuntime.mockResolvedValue(rtPhase("unverified"));
    expect((await inspect(state, TARGET1)).applicationState).toBe("unverified");
    inspectDesktopRuntime.mockResolvedValue(rtRun(REL1));
    verifyInstalledRelease.mockRejectedValue(new Error("inventory hash mismatch"));
    expect((await inspect(state, TARGET1)).applicationState).toBe("unverified");
    verifyInstalledRelease.mockImplementation(async (_r: string, id: unknown) => id);
    inspectDesktopRuntime.mockResolvedValue(rtRun(REL1, { inventoryHash: "hash-drifted" }));
    expect((await inspect(state, TARGET1)).applicationState).toBe("unverified");
  });

  it("handles equal version with a different artifact and another selected release as inactive", async () => {
    const r2 = rel("rel-2", "1.0.0", "hash-b");
    inspectDesktopRuntime.mockResolvedValue(rtRun(r2));
    expect((await inspect(activeState(r2, { releases: [REL1, r2] }), TARGET1)).applicationState).toBe("inactive");
    const sameIdDiffHash = rel("rel-1", "1.0.0", "hash-b");
    inspectDesktopRuntime.mockResolvedValue(rtRun(sameIdDiffHash));
    expect((await inspect(activeState(sameIdDiffHash), TARGET1)).applicationState).toBe("unverified");
  });

  it("reports pending, reverted, unpinned old releases, starting, and not_running honestly", async () => {
    const r2 = rel("rel-2", "1.0.1", "hash-b"), target2 = { releaseId: "rel-2", inventoryHash: "hash-b" };
    inspectDesktopRuntime.mockResolvedValue(rtRun(REL1, { pendingRestart: "rel-2" }));
    expect((await inspect(activeState(REL1, { pending: r2, releases: [REL1, r2] }), target2)).applicationState).toBe("pending");
    const tx = { id: "tx-1", from: "rel-1", target: "rel-2", phase: "reverted", startedAt: 1000, finishedAt: 1200, error: "rollback" };
    inspectDesktopRuntime.mockResolvedValue(rtRun(REL1));
    expect((await inspect(activeState(REL1, { releases: [REL1, r2], transaction: tx }), target2)).applicationState).toBe("reverted");
    expect((await inspect(activeState(), { releaseId: "rel-1" })).applicationState).not.toBe("active");
    const unpinned = rel("rel-1", "1.0.0", "");
    inspectDesktopRuntime.mockResolvedValue(rtRun(unpinned));
    expect((await inspect(activeState(unpinned), { releaseId: "rel-1", inventoryHash: "" })).applicationState).not.toBe("active");
    inspectDesktopRuntime.mockResolvedValue(rtPhase("starting"));
    expect((await inspect(activeState(REL1, { session: sess("rel-1", { readyAt: undefined }) }), TARGET1)).applicationState).toBe("starting");
    inspectDesktopRuntime.mockResolvedValue(rtPhase("not_running"));
    expect((await inspect(activeState(REL1, { session: null }), TARGET1)).applicationState).toBe("not_running");
  });
});
