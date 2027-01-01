import fs from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { openDatabase, registerDataKey } from "../packages/hub/src/core/protected-sqlite.js";
import { discardKeys, openDataKeys } from "../packages/hub/src/data-key.js";
import { KULO_STATE_VERSION } from "../packages/hub/src/state.js";
import { prepareStateStorage } from "../packages/hub/src/state-storage.js";
import { runRecoveryCli } from "../packages/recovery/src/bin.js";
import {
  RECOVERY_DATA_VERSION, RecoveryManager, createReleaseManifest, readReleaseIdentity, readStateMarker, writeReleaseManifest,
} from "../packages/recovery/src/index.js";
import { MemoryKeyStore } from "./helpers/domain-fixtures.js";
import { useTempDir, writeTree } from "./helpers/temp-env.js";

it("ships the same storage boundary in the desktop recovery manifest and the Hub", () => {
  expect(RECOVERY_DATA_VERSION).toBe(KULO_STATE_VERSION);
});
const incompatible = { code: "incompatible_release" };
async function protectedProfile(from: 2 | 3 = 3) {
  const dir = fs.realpathSync(useTempDir("kulo-upgrade-"));
  const data = join(dir, "data"), hub = join(data, "hub");
  const marker = join(hub, "state-version.json"), db = join(hub, "kulo.sqlite");
  const store = new MemoryKeyStore();
  const build = async (version: number) => {
    const root = join(dir, "app-" + version);
    writeTree(root, { "dist/runtime.js": "/* local fixture */", "web/dist/index.html": "<main></main>" });
    writeReleaseManifest(root, await createReleaseManifest(root, {
      kind: "custom", version: "0.2." + version, dataVersion: version, storageFormat: "protected-sqlite-v1",
    }));
    return { root, manifest: readReleaseIdentity(root) };
  };
  const old = await build(from), app = await build(4);
  const previous = new RecoveryManager(data, { dataVersion: from });
  await previous.initializeBaseline(old.root, old.manifest);
  const first = await previous.prepareLaunch();
  await previous.markReady(first.attemptId);
  await previous.markStopped(first.attemptId);
  fs.mkdirSync(hub, { recursive: true });
  const unlocked = async (run: () => Promise<void>) => {
    const keys = await openDataKeys(hub, store);
    const release = registerDataKey(hub, keys.data);
    try { await run(); } finally { release(); discardKeys(keys); }
  };
  await unlocked(async () => {
    const connection = openDatabase(db);
    try {
      connection.exec("CREATE TABLE documents (id INTEGER, kind TEXT); CREATE TABLE document_revisions (document_id INTEGER, version INTEGER);" +
        "INSERT INTO documents VALUES(1, 'kulo.state');");
      connection.prepare("INSERT INTO document_revisions VALUES(1, ?)").run(from);
    } finally { connection.close(); }
  });
  const backupFile = `backups/kulo-before-state-v${from}.sqlite`;
  fs.mkdirSync(join(hub, "backups"));
  fs.copyFileSync(db, join(hub, backupFile));
  fs.writeFileSync(marker, JSON.stringify({version: from, preparedAt: 1, backupFile}));
  const snapshot = () => [db, marker, join(hub, backupFile)].map(file => fs.readFileSync(file));
  const manager = () => new RecoveryManager(data);
  const upgrade = (mgr: RecoveryManager) => mgr.prepareProtectedUpgrade(app.root, app.manifest, from);
  return { data, hub, marker, snapshot, store, old, app, previous, manager, upgrade, unlocked };
}

it.each([2, 3] as const)("only lets the verified v4 desktop unlock and migrate a protected v%i store", async from => {
  const f = await protectedProfile(from);
  const before = f.snapshot(), mgr = f.manager();
  await prepareStateStorage(f.hub, { preflight: true });
  expect(f.snapshot()).toEqual(before);
  await expect(mgr.initializeBaseline(f.app.root, f.app.manifest)).rejects.toMatchObject(incompatible);
  await expect(mgr.prepareLaunch()).rejects.toMatchObject(incompatible);
  const attempt = await f.upgrade(mgr);
  expect(attempt).toMatchObject({ releaseId: f.app.manifest.id, root: f.app.root });
  expect(f.snapshot()).toEqual(before);
  await expect(mgr.markReady(attempt.attemptId)).rejects.toMatchObject(incompatible);
  await expect(mgr.rollback(f.old.manifest.id)).rejects.toMatchObject(incompatible);
  const cli = await runRecoveryCli(["safe-mode", "--data-dir", f.data, "--json"]);
  expect(JSON.parse(cli.output).error).toMatchObject(incompatible);
  f.store.locked = true;
  await expect(f.unlocked(() => prepareStateStorage(f.hub))).rejects.toThrow();
  await mgr.markStopped(attempt.attemptId);
  expect(f.snapshot()).toEqual(before);
  const retry = f.manager(), resumed = await f.upgrade(retry);
  f.store.locked = false;
  await f.unlocked(() => prepareStateStorage(f.hub));
  expect(readStateMarker(f.hub, 4)).toMatchObject({ kind: "present", marker: {
    version: 4, backupFile: "backups/kulo-before-state-v4.sqlite",
  } });
  expect(f.snapshot()[2]).toEqual(before[2]);
  await retry.markReady(resumed.attemptId);
  await retry.markStopped(resumed.attemptId);
  await expect(f.previous.prepareLaunch()).rejects.toMatchObject(incompatible);
  await expect(retry.rollback(f.old.manifest.id)).rejects.toMatchObject(incompatible);
  expect((await f.manager().prepareLaunch()).releaseId).toBe(f.app.manifest.id);
});

it("does not open an upgrade path for a wrong writer, marker, or absent protection record", async () => {
  const f = await protectedProfile(), mgr = f.manager();
  await expect(mgr.prepareProtectedUpgrade(f.old.root, f.old.manifest, 3)).rejects.toMatchObject(incompatible);
  await expect(mgr.prepareProtectedUpgrade(f.app.root, f.app.manifest, 2)).rejects.toMatchObject(incompatible);
  const marker = fs.readFileSync(f.marker);
  for (const version of [1, 4, 5]) {
    fs.writeFileSync(f.marker, JSON.stringify({version, preparedAt: 1}));
    await expect(f.upgrade(mgr)).rejects.toMatchObject(incompatible);
  }
  fs.writeFileSync(f.marker, marker);
  fs.unlinkSync(join(f.hub, ".secure/data-key.json"));
  await expect(f.upgrade(mgr)).rejects.toMatchObject(incompatible);
  expect(await mgr.inspect()).toMatchObject({ current: { id: f.old.manifest.id }, pending: null, session: null });
});

it.each(["interruption", "failure"] as const)("preserves the v4 writer after a post-migration %s before ready, for one retry only", async cause => {
  const f = await protectedProfile(), mgr = f.manager();
  const original = f.snapshot();
  const locked = await f.upgrade(mgr);
  expect(await mgr.markFailed(locked.attemptId, "unlock unavailable")).toBeNull();
  expect(f.snapshot()).toEqual(original);
  const first = await f.upgrade(mgr);
  await f.unlocked(() => prepareStateStorage(f.hub));
  const after = f.snapshot();
  if (cause === "failure") expect(await mgr.markFailed(first.attemptId, "renderer failed")).toBeNull();
  const restart = (dataVersion = 4) => new RecoveryManager(f.data, { dataVersion, isProcessAlive: () => false });
  await expect(restart(3).prepareLaunch()).rejects.toMatchObject(incompatible);
  const retry = restart(), second = await retry.prepareLaunch();
  expect(second.releaseId).toBe(f.app.manifest.id);
  expect((await retry.inspect()).pending).toMatchObject({ id: f.app.manifest.id, startupInterruptions: 1 });
  if (cause === "failure") expect(await retry.markFailed(second.attemptId, "runtime failed")).toBeNull();
  await expect(restart().prepareLaunch()).rejects.toMatchObject({
    code: cause === "failure" ? "incompatible_release" : "no_compatible_release",
  });
  expect(f.snapshot()).toEqual(after);
});

it("does not skip a managed pending selection in order to start a packaged upgrade", async () => {
  const f = await protectedProfile(), candidate = join(f.data, "..", "managed");
  writeTree(candidate, { "dist/runtime.js": "/* pending */", "web/dist/index.html": "<main></main>" });
  const manifest = await createReleaseManifest(candidate, {
    kind: "custom", version: "0.2.3", dataVersion: 3, storageFormat: "protected-sqlite-v1",
  });
  writeReleaseManifest(candidate, manifest);
  await f.previous.stageRelease(candidate, manifest, { schedule: true });
  const original = f.snapshot(), mgr = f.manager();
  await expect(f.upgrade(mgr)).rejects.toMatchObject(incompatible);
  expect(await mgr.inspect()).toMatchObject({ current: { id: f.old.manifest.id }, pending: { id: manifest.id } });
  expect(f.snapshot()).toEqual(original);
});
