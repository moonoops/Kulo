import { desktopUpdatePrompt, type DesktopUpdateReview } from "../packages/desktop/src/desktop-update-consent.js";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const envMocks = vi.hoisted(() => ({
  resolveHostUpdateTarget: vi.fn(),
  loadReleaseUpdateTrust: vi.fn(),
  checkForReleaseUpdate: vi.fn(),
  downloadAndVerifyReleaseArtifact: vi.fn(),
  prepareAndVerifyDownloadedArtifact: vi.fn(),
  verifyPreparedDesktopUpdate: vi.fn(),
  spawnDetachedDesktopUpdater: vi.fn(),
}));

vi.mock("@kulo/env", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ...envMocks,
}));

import { createDesktopUpdaterController, type DesktopUpdaterController } from "../packages/desktop/src/desktop-updater.js";

type MockArtifact = { name: string; url: string; sha256: string; size: number };
type MockPrepareInput = { version: string; tag: string; target: string; installKind: string; archivePath: string; expectedArchive?: { sha256: string; size: number; macHealth?: { inventoryHash: string } } };

const PAYLOAD_A = Buffer.from("synthetic-kulo-desktop-update-a");
const PAYLOAD_B = Buffer.from("synthetic-kulo-desktop-update-b");
const SHA_A = createHash("sha256").update(PAYLOAD_A).digest("hex");
const SHA_B = createHash("sha256").update(PAYLOAD_B).digest("hex");
const PIN_A = createHash("sha256").update("mac-pin-a").digest("hex");
const PIN_B = createHash("sha256").update("mac-pin-b").digest("hex");

const makeCheckResult = (sha256: string, inventoryHash = "a".repeat(64)) => ({
  feedUrl: "https://updates.kulo.example/feed.json",
  upToDate: false,
  feed: { version: "2.0.0", tag: "v2.0.0", notes: "安全加固更新", publishedAt: "2026-12-01T00:00:00Z" },
  artifact: {
    target: "darwin-arm64-app-zip", name: "Kulo-2.0.0-arm64.zip", url: "https://updates.kulo.example/Kulo-2.0.0-arm64.zip", sha256, size: PAYLOAD_A.byteLength,
    macHealth: { formatVersion: 1, version: "2.0.0", archiveSha256: sha256, inventoryHash },
  },
});

describe("桌面更新控制器摘要与锚点回归", () => {
  const controllers: DesktopUpdaterController[] = [];
  let tmpDir = "", targetAppPath = "", archiveA = "", archiveB = "", extractedA = "", extractedB = "";

  const expectedJob = (isB: boolean) => ({
    targetPath: targetAppPath, dataDir: path.join(tmpDir, "data"), version: "2.0.0", installKind: "mac-bundle",
    archivePath: isB ? archiveB : archiveA, extractedAppPath: isB ? extractedB : extractedA,
    archiveSha256: isB ? SHA_B : SHA_A, archiveSize: PAYLOAD_A.byteLength, macReplacementPin: isB ? PIN_B : PIN_A,
  });

  const confirmInstall = vi.fn(async (_review: DesktopUpdateReview) => true);
  const createController = (onBeforeApply: () => void, onQuit: () => void, hostAvailable = true) => {
    const controller = createDesktopUpdaterController({
      currentVersion: "1.0.0", currentDataVersion: 1, isPackaged: true, bundleId: "io.kulo.desktop",
      platform: "darwin", arch: "arm64", appRoot: path.join(tmpDir, "app"), dataDir: path.join(tmpDir, "data"),
      nodePath: path.join(tmpDir, "node"), execPath: `${targetAppPath}/Contents/MacOS/Kulo`,
      isDevMode: () => false, isAttached: () => false, getAutoUpdate: () => false,
      onStatusChange: () => {}, onLog: () => {}, confirmInstall: hostAvailable ? confirmInstall : undefined,
      onBeforeApply: async () => { onBeforeApply(); return { hostPid: 43210 }; },
      onQuit: () => { onQuit(); },
    });
    controllers.push(controller);
    return controller;
  };

  beforeEach(() => {
    confirmInstall.mockReset().mockResolvedValue(true);
    for (const fn of Object.values(envMocks)) fn.mockReset();
    tmpDir = mkdtempSync(path.join(os.tmpdir(), "kulo-desktop-updater-pinning-"));
    targetAppPath = path.join(tmpDir, "Kulo.app");
    archiveA = path.join(tmpDir, "archive-a.zip");
    archiveB = path.join(tmpDir, "archive-b.zip");
    extractedA = path.join(tmpDir, "extracted-a", "Kulo.app");
    extractedB = path.join(tmpDir, "extracted-b", "Kulo.app");
    for (const dir of [path.join(targetAppPath, "Contents", "MacOS"), extractedA, extractedB]) mkdirSync(dir, { recursive: true });
    writeFileSync(archiveA, PAYLOAD_A);
    writeFileSync(archiveB, PAYLOAD_B);

    envMocks.resolveHostUpdateTarget.mockReturnValue({ target: "darwin-arm64-app-zip", installKind: "mac-bundle" });
    envMocks.loadReleaseUpdateTrust.mockResolvedValue({
      feedUrls: ["https://updates.kulo.example/feed.json"], keys: [{ id: "k1", publicKeyPem: "synthetic-public-key" }], macTeamId: "TEAM123456",
    });
    envMocks.downloadAndVerifyReleaseArtifact.mockImplementation(
      async (input: { version: string; tag: string; artifact: MockArtifact }) => ({
        version: input.version, tag: input.tag, target: "darwin-arm64-app-zip", artifact: input.artifact,
        archivePath: input.artifact.sha256 === SHA_B ? archiveB : archiveA, reusedCache: false,
      }),
    );
    envMocks.prepareAndVerifyDownloadedArtifact.mockImplementation(async (input: MockPrepareInput) => {
      const isB = input.expectedArchive?.sha256 === SHA_B;
      return {
        version: input.version, tag: input.tag, target: input.target, installKind: input.installKind,
        archivePath: input.archivePath, extractedAppPath: isB ? extractedB : extractedA,
        archiveSha256: input.expectedArchive?.sha256 ?? "", archiveSize: input.expectedArchive?.size ?? 0,
        macInventoryHash: input.expectedArchive?.macHealth?.inventoryHash,
        macReplacementPin: isB ? PIN_B : PIN_A,
      };
    });
    envMocks.verifyPreparedDesktopUpdate.mockResolvedValue(undefined);
    envMocks.spawnDetachedDesktopUpdater.mockResolvedValue(undefined);
  });

  afterEach(() => {
    while (controllers.length > 0) controllers.pop()?.dispose();
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  });

  it("版本与摘要不变时复用已就绪包，并在交接时透传预期归档、摘要与锚点", async () => {
    const events: string[] = [];
    const onBeforeApply = vi.fn(() => { events.push("beforeApply"); });
    const onQuit = vi.fn(() => { events.push("quit"); });
    envMocks.checkForReleaseUpdate.mockResolvedValue(makeCheckResult(SHA_A));
    envMocks.verifyPreparedDesktopUpdate.mockImplementation(async () => { events.push("verify"); });
    envMocks.spawnDetachedDesktopUpdater.mockImplementation(async () => { events.push("spawn"); });

    const controller = createController(onBeforeApply, onQuit);
    expect((await controller.check()).state).toBe("available");
    expect((await controller.download()).state).toBe("ready");
    expect(envMocks.prepareAndVerifyDownloadedArtifact).toHaveBeenCalledWith(expect.objectContaining({
      version: "2.0.0", installKind: "mac-bundle", archivePath: archiveA, currentAppPath: targetAppPath,
      expectedArchive: expect.objectContaining({ sha256: SHA_A, size: PAYLOAD_A.byteLength, macHealth: makeCheckResult(SHA_A).artifact.macHealth }),
    }));

    expect((await controller.check()).state).toBe("ready");
    expect(envMocks.downloadAndVerifyReleaseArtifact).toHaveBeenCalledTimes(1);
    expect(envMocks.prepareAndVerifyDownloadedArtifact).toHaveBeenCalledTimes(1);

    await controller.applyAndRestart();
    expect(events).toEqual(["verify", "beforeApply", "spawn", "quit"]);
    expect(envMocks.verifyPreparedDesktopUpdate).toHaveBeenCalledWith(expect.objectContaining(expectedJob(false)));
    expect(envMocks.spawnDetachedDesktopUpdater).toHaveBeenCalledWith(expect.objectContaining({
      ...expectedJob(false), hostPid: 43210, expectedBundleId: "io.kulo.desktop", expectedTeamId: "TEAM123456",
    }), expect.any(Function));
  });

  it("同一更新包的业务验证对象变化时撤回就绪状态，不交接旧副本", async () => {
    envMocks.checkForReleaseUpdate.mockResolvedValueOnce(makeCheckResult(SHA_A))
      .mockResolvedValueOnce(makeCheckResult(SHA_A, "b".repeat(64)));
    const controller = createController(vi.fn(), vi.fn());
    await controller.check();
    expect((await controller.download()).state).toBe("ready");
    expect((await controller.check()).state).toBe("available");
    await expect(controller.applyAndRestart()).rejects.toThrow();
    expect(confirmInstall).not.toHaveBeenCalled();
    expect(envMocks.spawnDetachedDesktopUpdater).not.toHaveBeenCalled();
  });

  it("同版本同名称同大小仅摘要变化时不复用，需重新下载后才可应用", async () => {
    const onBeforeApply = vi.fn(), onQuit = vi.fn();
    envMocks.checkForReleaseUpdate.mockResolvedValueOnce(makeCheckResult(SHA_A)).mockResolvedValueOnce(makeCheckResult(SHA_B));

    const controller = createController(onBeforeApply, onQuit);
    await controller.check();
    expect((await controller.download()).state).toBe("ready");

    expect((await controller.check()).state).toBe("available");
    await expect(controller.applyAndRestart()).rejects.toThrow();
    expect(envMocks.verifyPreparedDesktopUpdate).not.toHaveBeenCalled();
    expect(onBeforeApply).not.toHaveBeenCalled();
    expect(envMocks.spawnDetachedDesktopUpdater).not.toHaveBeenCalled();
    expect(onQuit).not.toHaveBeenCalled();

    expect((await controller.download()).state).toBe("ready");
    expect(envMocks.prepareAndVerifyDownloadedArtifact).toHaveBeenLastCalledWith(expect.objectContaining({
      archivePath: archiveB,
      expectedArchive: expect.objectContaining({ sha256: SHA_B, size: PAYLOAD_B.byteLength }),
    }));

    await controller.applyAndRestart();
    expect(envMocks.verifyPreparedDesktopUpdate).toHaveBeenCalledWith(expect.objectContaining(expectedJob(true)));
    expect(envMocks.spawnDetachedDesktopUpdater).toHaveBeenCalledWith(expect.objectContaining(expectedJob(true)), expect.any(Function));
    expect(onBeforeApply).toHaveBeenCalledTimes(1);
    expect(onQuit).toHaveBeenCalledTimes(1);
  });

  it("verifyPreparedDesktopUpdate 预检失败时阻止 onBeforeApply、启动更新器与重启", async () => {
    const onBeforeApply = vi.fn(), onQuit = vi.fn();
    envMocks.checkForReleaseUpdate.mockResolvedValue(makeCheckResult(SHA_A));
    envMocks.verifyPreparedDesktopUpdate.mockRejectedValueOnce(new Error("更新包摘要或签名锚点校验失败"));

    const controller = createController(onBeforeApply, onQuit);
    await controller.check();
    expect((await controller.download()).state).toBe("ready");

    await expect(controller.applyAndRestart()).rejects.toThrow("更新包摘要或签名锚点校验失败");
    expect(envMocks.verifyPreparedDesktopUpdate).toHaveBeenCalledWith(expect.objectContaining(expectedJob(false)));
    expect(confirmInstall).not.toHaveBeenCalled();
    expect(onBeforeApply).not.toHaveBeenCalled();
    expect(envMocks.spawnDetachedDesktopUpdater).not.toHaveBeenCalled();
    expect(onQuit).not.toHaveBeenCalled();
    expect(controller.getStatus().state).not.toBe("applying");
  });

  it("asks the host about the verified package and keeps Kulo open on cancel or a failed handoff", async () => {
    const before = vi.fn(), quit = vi.fn();
    envMocks.checkForReleaseUpdate.mockResolvedValue(makeCheckResult(SHA_A));
    const controller = createController(before, quit);
    await controller.check();
    await controller.download();
    confirmInstall.mockResolvedValueOnce(false);
    await controller.applyAndRestart();
    const review = confirmInstall.mock.calls[0]![0];
    expect(review).toMatchObject({ version: "2.0.0", targetPath: targetAppPath, archiveSha256: SHA_A, fromDevices: false });
    expect(desktopUpdatePrompt(review, "zh-CN")).toMatchObject({
      defaultId: 1, cancelId: 1, message: expect.stringContaining("v2.0.0"), detail: expect.stringContaining(targetAppPath),
    });
    expect(desktopUpdatePrompt(review, "en").detail).toContain(SHA_A.slice(0, 16));
    expect(controller.getStatus().state).toBe("ready");
    expect(before).not.toHaveBeenCalled();
    expect(envMocks.spawnDetachedDesktopUpdater).not.toHaveBeenCalled();
    envMocks.spawnDetachedDesktopUpdater.mockRejectedValueOnce(Object.assign(new Error("本机已取消更新。"), { code: "desktop_update_cancelled" }));
    await controller.applyAndRestart();
    expect(controller.getStatus().state).toBe("ready");
    expect(quit).not.toHaveBeenCalled();
    envMocks.spawnDetachedDesktopUpdater.mockRejectedValueOnce(Error("worker not ready"));
    await expect(controller.applyAndRestart()).rejects.toThrow("worker not ready");
    expect(confirmInstall).toHaveBeenCalledTimes(3);
    expect(quit).not.toHaveBeenCalled();
  });

  it("compares the device's checked Mac archive and inventory before opening consent and returns the actual handoff", async () => {
    const onHandoff = vi.fn(), controller = createController(vi.fn(), vi.fn());
    envMocks.checkForReleaseUpdate.mockResolvedValue(makeCheckResult(SHA_A));
    await controller.check();
    await controller.download();
    const selected = { ...makeCheckResult(SHA_A).artifact.macHealth, formatVersion: 1 as const };
    const request = { expectedVersion: selected.version, stillCurrent: () => true, onHandoff };
    for (const changed of [{ archiveSha256: SHA_B }, { inventoryHash: "f".repeat(64) }]) {
      await expect(controller.applyAndRestart({ ...request, expectedMacHealth: { ...selected, ...changed } })).rejects.toThrow(/不一致/);
    }
    expect(confirmInstall).not.toHaveBeenCalled();
    expect(envMocks.spawnDetachedDesktopUpdater).not.toHaveBeenCalled();
    await controller.applyAndRestart({ ...request, expectedMacHealth: selected });
    expect(onHandoff).toHaveBeenCalledWith(selected.version, selected);
    expect(confirmInstall).toHaveBeenCalledOnce();
  });

  it("refuses a different device target and invalidates consent if the requesting host disconnects", async () => {
    const before = vi.fn(), quit = vi.fn(), onHandoff = vi.fn();
    const controller = createController(before, quit);
    envMocks.checkForReleaseUpdate.mockResolvedValue(makeCheckResult(SHA_A));
    await controller.check();
    await controller.download();
    let live = true;
    const request = { expectedVersion: "1.0.1", stillCurrent: () => live, onHandoff };
    await expect(controller.applyAndRestart(request)).rejects.toThrow(/不一致/);
    expect(confirmInstall).not.toHaveBeenCalled();
    request.expectedVersion = "2.0.0";
    confirmInstall.mockImplementationOnce(async () => { live = false; return true; });
    await expect(controller.applyAndRestart(request)).rejects.toThrow(/失效/);
    expect(confirmInstall).toHaveBeenCalledWith(expect.objectContaining({ fromDevices: true }));
    expect(onHandoff).not.toHaveBeenCalled();
    expect(before).not.toHaveBeenCalled();
    expect(envMocks.spawnDetachedDesktopUpdater).not.toHaveBeenCalled();
    expect(quit).not.toHaveBeenCalled();
  });

  it("never treats the renderer's apply request as a host decision", async () => {
    const before = vi.fn(), quit = vi.fn();
    const controller = createController(before, quit, false);
    envMocks.checkForReleaseUpdate.mockResolvedValue(makeCheckResult(SHA_A));
    await controller.check();
    await controller.download();
    await expect(controller.applyAndRestart()).rejects.toThrow(/确认窗口/);
    expect(before).not.toHaveBeenCalled();
    expect(envMocks.spawnDetachedDesktopUpdater).not.toHaveBeenCalled();
    expect(quit).not.toHaveBeenCalled();
  });

  it("shows one decision for simultaneous requests and reports restarting only after handoff", async () => {
    const events: string[] = [];
    const controller = createController(() => events.push("before"), () => events.push("quit"));
    envMocks.checkForReleaseUpdate.mockResolvedValue(makeCheckResult(SHA_A));
    await controller.check();
    await controller.download();
    let answer!: (allow: boolean) => void;
    const decision = new Promise<boolean>(resolve => { answer = resolve; });
    const shown = new Promise<void>(resolve => confirmInstall.mockImplementationOnce(async () => {
      resolve();
      return decision;
    }));
    envMocks.spawnDetachedDesktopUpdater.mockImplementationOnce(async () => { events.push("worker"); });
    const first = controller.applyAndRestart({
      expectedVersion: "2.0.0", stillCurrent: () => true,
      onHandoff: async version => { events.push("restarting " + version); },
    });
    await shown;
    await expect(controller.applyAndRestart()).rejects.toThrow();
    expect(events).toEqual([]);
    answer(true);
    await first;
    expect(confirmInstall).toHaveBeenCalledTimes(1);
    expect(events).toEqual(["before", "worker", "restarting 2.0.0", "quit"]);
  });
});
