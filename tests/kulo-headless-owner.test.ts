import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import * as envMod from "@kulo/env";
import * as hubMod from "@kulo/hub";
import { mkdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it, vi } from "vitest";
import { createHostController } from "../packages/cli/src/headless-host.js";
import { MemoryKeyStore } from "./helpers/domain-fixtures.js";
import { createHubFixture } from "./helpers/hub-harness.js";
import { HUB_TEST_ADMIN_TOKEN } from "./helpers/hub-auth.js";
import { registerCleanup, useTempDir, writeTree } from "./helpers/temp-env.js";

async function host() {
  const root = realpathSync(useTempDir()), install = join(root, "program");
  const paths = envMod.resolveKuloHostLayout(join(root, "data"));
  const { dataDir, stateDir, identityDir, workspaceDir, peerConfigPath } = paths;
  mkdirSync(workspaceDir, { recursive: true });
  const entry = "releases/one/app/node_modules/.pnpm/@kulo+cli@workspace/node_modules/@kulo/cli/dist/headless-host.js";
  writeTree(install, { "releases/one/runtime/bundle.json": "{}", [entry]: "original", "releases/one/app/web/dist/index.html": "Kulo" });
  const file = join(install, entry);
  const startDevicePeer = vi.fn<typeof envMod.startDevicePeer>().mockRejectedValue(new Error("captured"));
  const ctrl = createHostController({
    envMod: { ...envMod, startDevicePeer, detectRuntimeInstallMode: () => envMod.detectRuntimeInstallMode(pathToFileURL(file).href) },
    dataDir, stateDir, peerConfigPath, explicitStateDir: stateDir, token: HUB_TEST_ADMIN_TOKEN, host: "127.0.0.1", port: 0,
    hosted: { identityDir, workspaceDir, extraProtected: [] }, keyStore: new MemoryKeyStore(),
    loadCluster: async () => hubMod, loadHub: async () => hubMod, onLog: () => {}, onRecoveryFailure: vi.fn(),
  });
  registerCleanup(ctrl.close);
  const started = await ctrl.startWithFence(workspaceDir);
  if (started.role !== "hub") throw new Error("Expected Hub");
  return { hub: started.hub, ctrl, startDevicePeer, install, file, workspaceDir };
}

it("registers the same installed program for both Hub and paired execution", async () => {
  const { hub, ctrl, startDevicePeer, workspaceDir, install, file } = await host();
  if (process.platform === "darwin") {
    hub.envManager.setExecutionTrustMode("trusted");
    const env = hub.envManager.createExecutionEnv("local", workspaceDir);
    expect(await env.readTextFile(file, ctx)).toMatchObject({ ok: true, value: "original" });
    expect((await env.writeFile("draft.txt", "draft", ctx)).ok).toBe(true);
    expect((await env.writeFile(file, "replacement", ctx)).ok).toBe(false);
    expect(readFileSync(file, "utf8")).toBe("original");
  }
  expect(hub.config.managedProgramPaths).toContain(install);
  await expect(ctrl.startPeer({ version: 1, deviceId: "paired", name: "paired", hubUrl: "http://127.0.0.1",
    envToken: "fixture", clientToken: "fixture", rootDir: workspaceDir })).rejects.toThrow("captured");
  expect(startDevicePeer.mock.calls[0]?.[1]?.protectedPaths).toContain(install);
  expect(startDevicePeer.mock.calls[0]?.[1]?.webDistDir).toBe(join(install, "releases/one/app/web/dist"));
});

it("keeps an agent proposal pending without an independent owner and leaves manual settings usable", async () => {
  const { hub } = await createHubFixture({ config: { managedProgramPaths: [useTempDir()] }, orchestrator: () => "继续" });
  const cid = Number(hub.rootConversation.id), sa = hub.settingsAssistant;
  const previous = hub.getSettingsView().blocks.executor;
  await sa.read("workers", cid);
  await sa.update("executor", '{"paused":true}', "", "propose-pause", cid);
  const card = (await hub.uiCards.snapshot(cid)).find(c => c.status === "ready")!;
  await expect(hub.submitUiAction({ cardId: card.cardId, actionId: card.actions[0]!.id, revision: card.revision,
    commandId: "click", values: {} })).rejects.toMatchObject({ code: "settings_owner_unavailable" });
  expect(await sa.readAction("propose-pause", cid)).toMatchObject({ status: "pending", error: expect.stringContaining("未更改") });
  expect(hub.getSettingsView().blocks.executor).toEqual(previous);
  await hub.updateSettingsBlock("executor", previous.revision, { ...previous.value, paused: true });
  expect(hub.getSettingsView().blocks.executor.value.paused).toBe(true);
});
