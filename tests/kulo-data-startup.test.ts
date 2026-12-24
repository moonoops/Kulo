import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import * as envMod from "@kulo/env";
import * as hubMod from "@kulo/hub";
import { createCliDataUnlock } from "../packages/cli/src/data-unlock.js";
import { createHostController } from "../packages/cli/src/headless-host.js";
import { chooseDataUnlock, createDataUnlockChannel } from "../packages/desktop/src/data-unlock.js";
import { startNodeService } from "../packages/desktop/src/child-service.js";
import { MemoryKeyStore } from "./helpers/domain-fixtures.js";
import { HUB_TEST_ADMIN_TOKEN } from "./helpers/hub-auth.js";
import { registerCleanup, useTempDir, waitFor } from "./helpers/temp-env.js";

describe("startup data gate", () => {
  it("does not reset by default, and allows cancelling either native dialog", async () => {
    const choices = [2, 0, 1, 0];
    const showMessageBox = vi.fn(async () => ({ response: choices.shift() }));
    const showOpenDialog = vi.fn(async () => ({ canceled: true, filePaths: [] }));
    const dialogs = { showMessageBox, showOpenDialog } as unknown as Parameters<typeof chooseDataUnlock>[0];
    expect(await chooseDataUnlock(dialogs, false, false)).toEqual({ action: "retry" });
    expect(showMessageBox.mock.calls[1]).toMatchObject([{ defaultId: 0, cancelId: 0 }]);
    expect(showOpenDialog).toHaveBeenCalledOnce();
    choices.push(2, 1, 3);
    expect(await chooseDataUnlock(dialogs, false, false)).toEqual({ action: "reset" });
    expect(await chooseDataUnlock(dialogs, true, true)).toEqual({ action: "exit" });
  });

  it("rejects stale IPC replies, treats invalid files as retryable and releases a shutdown", async () => {
    const requests: { id: number; failed: boolean }[] = [];
    const channel = createDataUnlockChannel(msg => requests.push(msg));
    const pending = channel.unlock(false, () => { throw new Error("unreadable"); });
    channel.receive({ type: "data-unlock-response", id: 0, choice: { action: "reset" } });
    channel.receive({ type: "data-unlock-response", id: 1, choice: { action: "file", path: "missing" } });
    await Promise.resolve();
    expect(requests).toMatchObject([{ id: 1, failed: false }, { id: 2, failed: true }]);
    channel.receive({ type: "data-unlock-response", id: 1, choice: { action: "reset" } });
    channel.cancel();
    expect(await pending).toBeUndefined();
    expect(await channel.unlock(true, () => Buffer.alloc(56))).toBeUndefined();
    expect(requests).toHaveLength(2);
  });

  it("suspends the service startup deadline while the owner chooses a file", async () => {
    const cwd = useTempDir();
    const entry = join(cwd, "runtime.mjs");
    writeFileSync(entry, [
      'process.on("message", m => {',
      ' if (m.type === "shutdown") process.exit(0);',
      ' if (m.type === "data-unlock-response" && m.choice?.action === "retry") process.send({type:"ready"});',
      '});',
      'process.send({type:"data-unlock", id:1, failed:false});',
    ].join("\n"));
    const svc = startNodeService({
      nodePath: process.execPath, entry, cwd, env: {}, startupTimeoutMs: 1500,
      onDataUnlock: async () => {
        await new Promise(resolve => setTimeout(resolve, 1700));
        return { action: "retry" };
      },
      validateReady: m => (m as { type?: string })?.type === "ready" ? true : undefined,
    });
    registerCleanup(() => svc.close());
    expect(await svc.ready).toBe(true);
    await svc.close();
  });

  it("requires deliberate reset at a terminal and fails closed without one", async () => {
    const answers = ["3", "yes", "1", "3", "RESET", ""];
    const ask = async () => answers.shift()!;
    const prompt = createCliDataUnlock(undefined, hubMod.readDataKeyFile, ask);
    expect(await prompt(false)).toBe("retry");
    expect(await prompt(true)).toBe("reset");
    expect(await prompt(false)).toBeUndefined();
    if (!process.stdin.isTTY) {
      const headless = createCliDataUnlock("missing.kulokey", hubMod.readDataKeyFile);
      await expect(headless(false)).rejects.toThrow("--key-file");
    }
  });

  it("rebinds a real headless host on its original port and reopens it using the restored key", async () => {
    const root = useTempDir("host-data-");
    const paths = envMod.resolveKuloHostLayout(root);
    mkdirSync(paths.workspaceDir, { recursive: true });
    const store = new MemoryKeyStore();
    const keyFile = join(root, "saved.kulokey");
    const failure = vi.fn();
    const start = async (file?: string) => {
      const ctrl = createHostController({
        envMod, dataDir: root, stateDir: paths.stateDir, peerConfigPath: paths.peerConfigPath,
        token: HUB_TEST_ADMIN_TOKEN, host: "127.0.0.1", port: 0, noLocalEnv: true, explicitStateDir: paths.stateDir,
        hosted: { identityDir: paths.identityDir, workspaceDir: paths.workspaceDir, extraProtected: [] },
        keyStore: store, keyFile: file, loadCluster: async () => hubMod, loadHub: async () => hubMod,
        onRecoveryFailure: failure,
      });
      registerCleanup(ctrl.close);
      const from = await ctrl.startWithFence(paths.workspaceDir);
      if (from.role !== "hub") throw new Error("Expected Hub");
      return { close: ctrl.close, origin: from.server.url };
    };
    const first = await start();
    const call = async (endpoint: string, body?: Buffer | object, method = body ? "POST" : "GET", origin = first.origin) => {
      const binary = Buffer.isBuffer(body);
      return fetch(new URL("/api/" + endpoint, origin), {
        method, headers: { authorization: "Bearer " + HUB_TEST_ADMIN_TOKEN,
          "content-type": binary ? "application/octet-stream" : "application/json" },
        body: binary ? new Uint8Array(body) : body ? JSON.stringify(body) : undefined,
      });
    };
    const initial = await (await call("data/status")).json();
    const key = Buffer.from(await (await call("data/key/start", { rotate: false, version: initial.version })).arrayBuffer());
    writeFileSync(keyFile, key, { mode: 0o600 });
    const { version } = await (await call("data/key/confirm", key)).json();
    const prefs = "collaboration/preferences";
    expect((await call(prefs, { revision: 0, text: "initial" }, "PUT")).status).toBe(200);
    const backup = await call("data/backup", { version });
    expect(backup.status).toBe(200);
    const archive = Buffer.from(await backup.arrayBuffer());
    expect((await call(prefs, { revision: 1, text: "later" }, "PUT")).status).toBe(200);
    const { ticket } = await (await call("data/restore/verify", Buffer.concat([key, archive]))).json();
    key.fill(0);
    expect(typeof ticket).toBe("string");
    expect((await call("data/restore/commit", { ticket, overwrite: true })).status).toBe(202);
    await waitFor(async () => (await (await call("data/status")).json()).restored === ticket,
      { timeoutMs: 12_000, retryOnError: true });
    expect((await (await call(prefs)).json()).text).toBe("initial");
    await first.close();
    store.keys.clear();
    const second = await start(keyFile);
    expect((await (await call(prefs, undefined, "GET", second.origin)).json()).text).toBe("initial");
    await second.close();
    const third = await start();
    expect((await (await call(prefs, undefined, "GET", third.origin)).json()).text).toBe("initial");
    expect(failure).not.toHaveBeenCalled();
    await third.close();
  }, 30_000);
});
