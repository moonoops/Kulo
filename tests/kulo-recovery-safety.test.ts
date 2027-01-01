import fs from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import { join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { execFileSync, spawn } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { build } from "esbuild";
import { RecoveryManager, createReleaseManifest, readReleaseIdentity, writeReleaseManifest } from "../packages/recovery/src/index.js";
import { runRecoveryCli } from "../packages/recovery/src/bin.js";
import { inspectRuntime } from "../packages/recovery/src/runtime-inspection.js";
import { prepareStateStorage } from "../packages/hub/src/state-storage.js";
import { bindDesktopRuntime, desktopRuntimeIdentity } from "../packages/desktop/src/runtime-health.js";
import { createHubFixture, waitForTopicSettled } from "./helpers/hub-harness.js";
import { MemoryKeyStore } from "./helpers/domain-fixtures.js";
import { LocalInstanceOwner } from "../packages/env/src/local-instance.js";

const dirs: string[] = [];
function fileDigests(root: string) {
  return Object.fromEntries(fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter(e => e.isFile()).map(e => {
    const file = join(e.parentPath, e.name);
    return [relative(root, file), createHash("sha256").update(fs.readFileSync(file)).digest("hex")];
  }));
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function versions() {
  const dir = fs.realpathSync(fs.mkdtempSync(join(os.tmpdir(), "kulo-independent-recovery-")));
  dirs.push(dir);
  const dataDir = join(dir, "data");
  const mgr = new RecoveryManager(dataDir);
  async function make(name: string, baseReleaseId?: string) {
    const root = join(dir, name);
    fs.mkdirSync(join(root, "dist"), { recursive: true });
    fs.mkdirSync(join(root, "web/dist"), { recursive: true });
    fs.writeFileSync(join(root, "dist/runtime.js"), 'process.stdout.write(require("./service.js"))');
    fs.writeFileSync(join(root, "dist/service.js"), "module.exports = " + JSON.stringify(name));
    fs.writeFileSync(join(root, "web/dist/index.html"), "<main>" + name + "</main>");
    const manifest = await createReleaseManifest(root, { version: "1.0.0", kind: baseReleaseId ? "custom" : "official", baseReleaseId });
    writeReleaseManifest(root, manifest);
    return { root, manifest, id: manifest.id };
  }
  const base = await make("base");
  await mgr.initializeBaseline(base.root, readReleaseIdentity(base.root));
  const finish = async (launch: Awaited<ReturnType<RecoveryManager["prepareLaunch"]>>) => {
    await mgr.markReady(launch.attemptId);
    await mgr.markStopped(launch.attemptId);
  };
  await finish(await mgr.prepareLaunch());
  const change = await make("candidate", base.id);
  const candidate = await mgr.stageRelease(change.root, change.manifest, { schedule: true, expectedBaseId: base.id });
  return { dir, dataDir, base, candidate, mgr, finish, make };
}

describe("verified recovery boundaries", () => {
  it("separates a staged version, a live exact artifact, a new delivery and the original scenario", async () => {
    const { mgr, dataDir, candidate, base } = await versions();
    const file = join(dataDir, "desktop-status.json");
    const inspect = async () => {
      const result = await runRecoveryCli(["inspect", "--data-dir", dataDir, "--json"]);
      expect(result.exitCode).toBe(0);
      return JSON.parse(result.output).runtime;
    };
    expect(await inspect()).toMatchObject({ phase: "not_running", pendingRestart: candidate.id });
    const launch = await mgr.prepareLaunch();
    const proof = await desktopRuntimeIdentity(launch.root, join(launch.root, "dist/runtime.js"), join(launch.root, "web/dist"));
    await expect(desktopRuntimeIdentity(launch.root, join(base.root, "dist/runtime.js"), join(launch.root, "web/dist"))).rejects.toThrow("入口");
    expect(proof?.artifact).toBe(launch.manifest.artifactHash.slice(0, 16));
    expect(() => bindDesktopRuntime(launch, 123, { ...proof, artifact: "wrong" })).toThrow("制品");
    expect(() => bindDesktopRuntime(launch, 123, readReleaseIdentity(base.root))).toThrow("制品");
    expect(bindDesktopRuntime(launch, 123, undefined)).toBeUndefined();
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 15000)"], { stdio: "ignore" });
    try {
      await mgr.trackProcess(launch.attemptId, child.pid!);
      expect(await inspect()).toMatchObject({ phase: "starting" });
      await mgr.markReady(launch.attemptId);
      const status = {
        pid: process.pid, mode: "installed", compositionId: launch.releaseId,
        ...bindDesktopRuntime(launch, child.pid, proof),
      };
      const write = (data: object) => fs.writeFileSync(file, JSON.stringify({ ...status, ...data }));
      for (const stale of [{ inventoryHash: readReleaseIdentity(base.root).inventoryHash }, { attemptId: "stale" }, { runtimePid: process.pid }]) {
        write(stale);
        expect(await inspect()).toMatchObject({ phase: "unverified", delivery: { status: "unverified" } });
      }
      write({});
      expect(await inspect()).toMatchObject({ phase: "running", releaseId: candidate.id, delivery: { status: "unverified" } });
      write({ delivery: { status: "published" } });
      expect(await inspect()).toMatchObject({ delivery: { status: "unverified" } });
      write({ delivery: { status: "published", publicationCount: 1, raw: "private-value" }, originalScenario: "verified" });
      const observed = await inspect();
      expect(observed).toMatchObject({ phase: "running", delivery: { status: "published" }, originalScenario: "unverified" });
      expect(JSON.stringify(observed)).not.toContain("private-value");
      write({ delivery: { status: "interrupted", interruption: "auth" } });
      expect(await inspect()).toMatchObject({ phase: "running", delivery: { status: "interrupted", interruption: "auth" } });
      const retryDelivery = { status: "published", publicationCount: 1, debug: "private-retry" };
      for (const stale of [{ attemptId: "old" }, { runtimePid: process.pid }, { compositionId: base.id }, { recovered: true }]) {
        write({ retryDelivery, ...stale });
        expect(await inspect()).toMatchObject({ originalScenario: "unverified" });
      }
      for (const invalid of [{ status: "published" }, { status: "published", publicationCount: 0 }, { status: "verified" }]) {
        write({ retryDelivery: invalid });
        expect(await inspect()).toMatchObject({ originalScenario: "unverified" });
      }
      write({ retryDelivery });
      const retried = await inspect();
      expect(retried).toMatchObject({
        phase: "running", delivery: { status: "unverified" }, originalScenario: "retry_published",
      });
      expect(JSON.stringify(retried)).not.toContain("private-retry");
      const delivery = { status: "published", publicationCount: 1 };
      write({ delivery, retryDelivery: { status: "inspect" } });
      expect(await inspect()).toMatchObject({ delivery, originalScenario: "retry_needs_review" });
      write({ delivery, retryDelivery: { status: "interrupted", interruption: "gateway_unavailable", error: "private-error" } });
      expect(await inspect()).toMatchObject({ delivery, originalScenario: "retry_interrupted",
        retryDelivery: { status: "interrupted", interruption: "gateway_unavailable" } });
      const current = await mgr.inspect();
      write({ delivery, retryDelivery });
      const duringReset = inspectRuntime(dataDir, current);
      write({});
      expect(await duringReset).toMatchObject({
        phase: "running", delivery: { status: "unverified" }, originalScenario: "unverified",
      });
      write({ delivery, retryDelivery });
      const duringRestart = inspectRuntime(dataDir, current);
      write({ attemptId: "next-attempt" });
      expect(await duringRestart).toMatchObject({ phase: "unverified", originalScenario: "unverified" });
      write({ delivery, retryDelivery });
    } finally {
      const exit = new Promise<void>(resolve => child.once("exit", () => resolve()));
      if (child.kill()) await exit;
    }
    expect(await inspect()).toMatchObject({ phase: "not_running", delivery: { status: "unverified" }, originalScenario: "unverified" });
  });

  it("quarantines a candidate with a missing non-entry dependency before invoking any code", async () => {
    const { base, candidate, mgr, finish } = await versions();
    fs.unlinkSync(join(candidate.root, "dist/service.js"));
    const launch = await mgr.prepareLaunch();
    expect(launch).toMatchObject({ recovered: true, releaseId: base.id });
    await finish(launch);
    expect((await mgr.inspect()).releases.find(r => r.id === candidate.id)?.status).toBe("failed");
    await expect(mgr.schedule(candidate.id)).rejects.toMatchObject({ code: "quarantined_release" });
    expect((await mgr.prepareLaunch()).releaseId).toBe(base.id);
  });

  it("does not allow a never-launched staged candidate to bypass its first launch by asking for a rollback", async () => {
    const { mgr, candidate, base } = await versions();
    await expect(mgr.rollback(candidate.id)).rejects.toMatchObject({ code: "incompatible_release" });
    expect((await mgr.inspect()).current?.id).toBe(base.id);
  });

  it("refuses to activate a change after the previous working copy has been replaced", async () => {
    const { base, mgr } = await versions();
    fs.writeFileSync(join(base.root, "dist/service.js"), "changed");
    await expect(mgr.prepareLaunch()).rejects.toMatchObject({ code: "no_compatible_release" });
    expect(await mgr.inspect()).toMatchObject({ current: { id: base.id, status: "failed" }, session: null });
    await expect(mgr.prepareLaunch()).rejects.toMatchObject({ code: "incompatible_release" });
  });

  it("does not report a rollback when the backup has lost application assets", async () => {
    const { base, mgr } = await versions();
    const launch = await mgr.prepareLaunch();
    fs.unlinkSync(join(base.root, "dist/service.js"));
    expect(await mgr.markFailed(launch.attemptId, "renderer timed out")).toBeNull();
    await expect(mgr.rollback(base.id)).rejects.toMatchObject({ code: "incompatible_release" });
    expect((await mgr.inspect()).session).toBeNull();
  });

  it("does not guess the format of an existing database that lost its marker", async () => {
    const { dataDir, base, candidate, mgr, finish } = await versions();
    await finish(await mgr.prepareLaunch());
    fs.mkdirSync(join(dataDir, "hub"), { recursive: true });
    fs.writeFileSync(join(dataDir, "hub/kulo.sqlite"), "existing");
    await expect(mgr.rollback(base.id)).rejects.toMatchObject({ code: "incompatible_release" });
    expect((await mgr.inspect()).current?.id).toBe(candidate.id);
  });

  it.each([
    ["newer", '{"version":5,"preparedAt":1}', "incompatible"],
    ["older", '{"version":3,"preparedAt":1,"backupFile":"backups/kulo-before-state-v3.sqlite"}', "incompatible"],
    ["unreadable", '{"private-value":', "invalid"],
    ["incomplete", '{"version":4}', "invalid"],
    ["invalid backup reference", '{"version":4,"preparedAt":1,"backupFile":"private-value"}', "invalid"],
    ["missing with only a secondary store", undefined, "missing"],
  ] as const)("stops before touching releases when the data marker is %s", async (_, marker, status) => {
    const { dataDir, mgr, candidate, base, finish } = await versions();
    await finish(await mgr.prepareLaunch());
    const hub = join(dataDir, "hub");
    fs.mkdirSync(hub, { recursive: true });
    const file = join(hub, "state-version.json");
    const memory = join(hub, "memory.sqlite");
    fs.writeFileSync(memory, "private-value");
    fs.writeFileSync(memory + "-wal", "pending changes");
    if (marker) fs.writeFileSync(file, marker);
    const cli = (cmd: string) => runRecoveryCli([cmd, "--data-dir", dataDir, "--json"]);
    const before = await mgr.inspect();
    const original = fileDigests(hub);
    await expect(mgr.prepareLaunch()).rejects.toMatchObject({ code: "incompatible_release" });
    await expect(mgr.schedule(base.id)).rejects.toMatchObject({ code: "incompatible_release" });
    const format = { status, hostVersion: 4, ...(status === "incompatible" ? { diskVersion: JSON.parse(marker!).version } : {}) };
    for (const cmd of ["rollback", "safe-mode"]) {
      const res = await cli(cmd);
      expect(res.exitCode).toBe(1);
      expect(JSON.parse(res.output).error).toMatchObject({ code: "incompatible_release", message: expect.stringContaining("保留") });
      expect(res.output).not.toContain("private-value");
    }
    const inspect = await cli("inspect"), report = await cli("export");
    expect(JSON.parse(inspect.output).dataFormat).toEqual(format);
    expect(JSON.parse(report.output).inspection.dataFormat).toEqual(format);
    expect(report.output).not.toContain(dataDir);
    expect(inspect.output + report.output).not.toContain("private-value");
    expect(await mgr.repairInstructions()).toContain("副本");
    expect(fileDigests(hub)).toEqual(original);
    expect(await mgr.inspect()).toMatchObject({ current: { id: candidate.id }, pending: null, session: null, releases: before.releases });

    // Model an independently verified forward repair. No reinstallation,
    // unquarantining or catalog repairs should be necessary.
    fs.writeFileSync(file, '{"version":4,"preparedAt":1}');
    expect((await mgr.rollback(base.id)).id).toBe(base.id);
  });

  it.each(["hub", "kulo-runtime"])("blocks offline maintenance while the external %s owns the data", async name => {
    const { dataDir, base, candidate, mgr, finish } = await versions();
    await finish(await mgr.prepareLaunch());
    const owner = LocalInstanceOwner.acquire({ directory: join(dataDir, "hub"), name }, "busy");
    try {
      await expect(mgr.rollback(base.id)).rejects.toMatchObject({ code: "runtime_active" });
      expect((await mgr.inspect()).current?.id).toBe(candidate.id);
    } finally { owner.close(); }
    expect((await mgr.rollback(base.id)).id).toBe(base.id);
  });

  it("exports only structured recovery facts, never local paths, arbitrary event data or error messages", async () => {
    const { mgr, dir, dataDir, candidate } = await versions();
    await mgr.markFailed((await mgr.prepareLaunch()).attemptId, "free-form-private-diagnostic");
    fs.appendFileSync(join(dataDir, "recovery/diagnostics/events.jsonl"),
      JSON.stringify({ at: 42, kind: "launch-failed", releaseId: candidate.id, extra: { name: "private-note" } }) + "\n");
    const diag = await mgr.exportDiagnostics();
    expect(JSON.stringify(diag)).not.toContain(dir);
    expect(JSON.stringify(diag)).not.toMatch(/private-note|free-form-private-diagnostic|entryFiles|identityHash/);
    expect(diag.events).toContainEqual({ at: 42, kind: "launch-failed", releaseId: candidate.id });
  });

  it("reopens actual Hub records after an independent rollback and deduplicates the already delivered request", async () => {
    const { dir, dataDir, base, mgr, finish } = await versions();
    await finish(await mgr.prepareLaunch());
    const config = { stateDir: join(dataDir, "hub"), identityDir: join(dataDir, "identity"), localEnvRoot: join(dataDir, "workspace") };
    const calls: string[] = [];
    const keyStore = new MemoryKeyStore();
    const start = () => createHubFixture({ config, hubInit: { dataProtection: { keyStore } }, enableLocalEnv: false, orchestrator: () => {
      calls.push("turn");
      return "The test shipment was recorded.";
    } });
    const fx = await start(), hub = fx.hub;
    const asset = hub.uploads.saveUpload({ name: "new.txt", bytes: Buffer.from("new attachment"), ownerId: "sender" });
    const message = { type: "chat.send" as const, topicId: "root", requestId: "after-upgrade", content: "Record the test shipment.",
      whenBusy: "steer" as const, attachments: [asset] };
    await hub.deliverClientMessage(message, "sender");
    const previous = await waitForTopicSettled(hub);
    const input = previous.messages.find(m => m.requestId === message.requestId)!;
    const memory = hub.memoryRuntime.builtinMemory;
    const retain = (content: string, sourceId: string, supersedesId?: string) => memory.store.retain({
      callerRole: "router", bank: "private", scopeKind: "global", source: "tool",
      sourceId, evidenceLevel: "user_decision", category: "decision", content, supersedesId,
    });
    const old = await retain("CalendarPalette orange", "revision-1");
    const corrected = await retain("CalendarPalette green", "revision-2", old.id);
    const history = memory.history;
    await history.drain();
    const cid = +hub.rootConversation.id;
    const ref = (await history.recent(cid, Number.MAX_SAFE_INTEGER)).matches.find(m => m.excerpt === message.content)!.ref;
    expect((await history.read(cid, { ref })).text).toBe(message.content);
    await history.setEnabled(false, (await history.options()).revision);
    await fx.close();
    const entry = join(dir, "independent.mjs");
    await build({ entryPoints: ["packages/recovery/src/bin.ts"], outfile: entry, platform: "node", format: "esm", bundle: true });
    const file = join(config.stateDir, "state-version.json");
    const original = fs.readFileSync(file);
    const marker = JSON.parse(original.toString());
    // Fault injection changes the fixture's marker only. Do not downgrade a real database.
    fs.writeFileSync(file, JSON.stringify({ ...marker, version: marker.version + 1 }));
    const frozen = fileDigests(config.stateDir);
    for (const preflight of [true, false]) {
      await expect(prepareStateStorage(config.stateDir, { preflight })).rejects.toThrow("newer version");
    }
    const report = JSON.parse(execFileSync(process.execPath, [entry, "export", "--data-dir", dataDir, "--json"], {
      cwd: dir, env: { HOME: dir, PATH: "" }, encoding: "utf8",
    }));
    expect(report.inspection.dataFormat).toEqual({ hostVersion: marker.version, diskVersion: marker.version + 1, status: "incompatible" });
    await expect(mgr.rollback()).rejects.toMatchObject({ code: "incompatible_release" });
    expect(fileDigests(config.stateDir)).toEqual(frozen);
    fs.writeFileSync(file, original);
    const result = JSON.parse(execFileSync(process.execPath, [entry, "rollback", "--data-dir", dataDir, "--json"], {
      cwd: dir, env: { HOME: dir, PATH: "" }, encoding: "utf8",
    }));
    expect(result.restored).toBe(base.id);
    const restarted = await start();
    try {
      expect(+restarted.hub.rootConversation.id).toBe(cid);
      const bm = restarted.hub.memoryRuntime.builtinMemory;
      const records = await bm.store.recall("CalendarPalette", { callerRole: "router", bank: "private" });
      expect(records.map(r => r.id)).toEqual([corrected.id]);
      await expect(bm.history.read(cid, { ref })).rejects.toMatchObject({ status: 403 });
      expect(fs.readFileSync(restarted.hub.uploads.getUpload(asset.id)!.filePath, "utf8")).toBe("new attachment");
      await expect(restarted.hub.deliverClientMessage(message, "sender")).resolves.toMatchObject({ deduplicated: true });
      const after = (await restarted.hub.getTopicView("root")).messages;
      expect(after.filter(m => m.requestId === message.requestId)).toMatchObject([{ id: input.id,
        text: message.content, attachments: [{ id: asset.id }] }]);
      expect(after.filter(m => m.role === "assistant").map(m => m.text)).toEqual(["The test shipment was recorded."]);
      expect(calls).toEqual(["turn"]);
    } finally { await restarted.close(); }
  });

  it("recovers a runnable independent copy with the candidate and app runtime absent, preserving new data and revocations", async () => {
    const { dir, dataDir, base, candidate, mgr, finish } = await versions();
    await finish(await mgr.prepareLaunch());
    const hub = join(dataDir, "hub");
    fs.mkdirSync(join(hub, "attachments"), { recursive: true });
    fs.writeFileSync(join(hub, "state-version.json"), JSON.stringify({ version: 4, preparedAt: 0 }));
    const dbPath = join(hub, "kulo.sqlite");
    const db = new DatabaseSync(dbPath);
    try {
      db.exec("CREATE TABLE records(kind TEXT PRIMARY KEY, value TEXT);" +
        "INSERT INTO records VALUES('message','new'),('memory','corrected'),('grant','revoked'),('attachment','new-file');");
    } finally { db.close(); }
    fs.writeFileSync(join(hub, "attachments/new-file"), "added");
    const before = fs.readFileSync(dbPath);
    const backup = join(dir, "known-good");
    fs.cpSync(base.root, backup, { recursive: true });
    await mgr.relocateRelease(base.id, backup);
    const independent = join(dir, "rescue");
    fs.mkdirSync(independent);
    const entry = join(independent, "bin.mjs");
    await build({ entryPoints: ["packages/recovery/src/bin.ts"], outfile: entry, platform: "node", format: "esm", bundle: true });
    const cli = (cmd: string) => JSON.parse(execFileSync(process.execPath, [entry, cmd, "--data-dir", dataDir, "--json"], {
      cwd: independent, env: { HOME: dir, PATH: "" }, encoding: "utf8",
    }));
    fs.rmSync(base.root, { recursive: true });
    fs.rmSync(candidate.root, { recursive: true });
    expect(cli("versions").current).toBe(candidate.id);
    expect(cli("rollback").restored).toBe(base.id);
    const launch = await mgr.prepareLaunch();
    expect(launch.root).toBe(backup);
    expect(execFileSync(process.execPath, [join(launch.root, launch.manifest.runtimeEntry)], { encoding: "utf8" })).toBe("base");
    await finish(launch);
    expect(fs.readFileSync(dbPath)).toEqual(before);
    const read = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const values = Object.fromEntries(read.prepare("SELECT kind, value FROM records").all().map(row => [row.kind, row.value]));
      expect(values).toEqual({ message: "new", memory: "corrected", grant: "revoked", attachment: "new-file" });
      expect(fs.readFileSync(join(hub, "attachments", String(values.attachment)), "utf8")).toBe("added");
    } finally { read.close(); }
    fs.writeFileSync(join(hub, "state-version.json"), JSON.stringify({ version: 5, preparedAt: 0 }));
    await expect(mgr.rollback(base.id)).rejects.toMatchObject({ code: "incompatible_release" });
    expect(fs.readFileSync(dbPath)).toEqual(before);
  });
});
