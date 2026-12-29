import { generateKeyPairSync } from "node:crypto";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { deviceUpdateOwner } from "../packages/hub/src/device-update-owner.js";
import { createHubFixture } from "./helpers/hub-harness.js";
import { useTempDir, writeFile } from "./helpers/temp-env.js";

const review = vi.hoisted(() => vi.fn(async (_review: { diff: string; scope: { operation: string; sourceDigest: string } }) => true));
vi.mock("../packages/hub/src/customization-owner.js", () => ({ desktopReviewOwner: () => review }));

describe("owner decision for an install without a Mac target window", () => {
  const base = {
    deviceId: "node-01", name: "工作机", current: "0.1.0", binding: "pair",
    request: { mode: "official" as const, expectedVersion: "0.2.0", expectedArchiveSha256: "a".repeat(64), force: true },
  };
  it("does not treat a managed host's Web client as an independent owner, even with force", async () => {
    const installRoot = useTempDir(), appRoot = join(installRoot, "app");
    const key = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" });
    writeFile(join(appRoot, "kulo-update-trust.json"), JSON.stringify({
      formatVersion: 1, keys: { test: key }, feedUrls: ["https://example.invalid/latest.json"],
    }));
    const { dir, startHttpServer } = await createHubFixture({ config: { managedProgramPaths: [installRoot] } });
    const updateFetch = vi.fn<typeof fetch>().mockRejectedValue(new Error("unexpected download"));
    const closeRuntime = vi.fn(async () => {});
    const { api } = await startHttpServer({ updateFetch, localUpdateMode: "headless-runtime",
      localHeadlessInstall: { appRoot, installRoot, dataDir: dir, closeRuntime } });
    const response = await api.post("/api/devices/local/update", { force: true });
    expect(response.status).toBe(403);
    expect(JSON.stringify(response.data)).toContain("update_owner_unavailable");
    expect(updateFetch).not.toHaveBeenCalled();
    expect(closeRuntime).not.toHaveBeenCalled();
  });

  it("binds the verified selection, interruption and dependency script to the decision", async () => {
    review.mockReset();
    const root = useTempDir();
    const ask = deviceUpdateOwner({ customization: { trustedRoot: root, appRoot: root, dataDir: root, nodePath: process.execPath } })!;
    await expect(ask({ ...base, request: { mode: "official" } })).rejects.toMatchObject({ code: "update_unselected" });
    expect(review).not.toHaveBeenCalled();
    review.mockResolvedValueOnce(false);
    await expect(ask(base)).rejects.toMatchObject({ code: "update_owner_cancelled" });
    const first = review.mock.calls[0]![0];
    expect(first.scope.operation).toBe("device_update");
    for (const detail of ["工作机", "node-01", "中断", "0.1.0", "0.2.0", base.request.expectedArchiveSha256]) expect(first.diff).toContain(detail);
    await ask({ ...base, request: { ...base.request, force: false } });
    await ask({ ...base, binding: "other pairing" });
    await ask({ ...base, request: { mode: "peer-bundle", expectedVersion: "0.2.0",
      peerBundleSha256: "b".repeat(64), depsScriptSha256: "c".repeat(64) } });
    expect(review.mock.calls.at(-1)![0].diff).toContain("c".repeat(64));
    expect(new Set(review.mock.calls.map(([r]) => r.scope.sourceDigest)).size).toBe(4);
  });
});
