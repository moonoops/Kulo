import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { DatabaseSync, backup } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { Harness, createRegistry, defineDoc, type JsonObject } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage as openSql } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
  claimKuloRuntime as claimRt, discoverKuloRuntime as discover,
  savePeerConfig as savePeer, startDevicePeer as startPeer,
} from "@kulo/env";
import { startKuloHubServer as startHubSrv } from "@kulo/hub";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import type { SubagentRecord, TicketRecord } from "@kulo/protocol";
import { SettingsAssistant } from "../packages/hub/src/settings-assistant.js";
import type { KuloDurableState } from "../packages/hub/src/state.js";
import { findRunningHub as findHub, HubStateInUseError as InUseErr, HubStateOwner as StateOwner } from "../packages/hub/src/state-owner.js";
import { prepareStateStorage as prep } from "../packages/hub/src/state-storage.js";
import { makePeerConfig as mkPeer } from "./helpers/domain-fixtures.js";
import { HUB_TEST_ADMIN_TOKEN as TOK } from "./helpers/hub-auth.js";
import { createScriptedModels } from "./helpers/hub-harness.js";
import { createMockHttpServer as mockHttp } from "./helpers/net-ws-harness.js";
import { openTestHub } from "./helpers/secure-hub.js";
import { readJson, registerCleanup as onClean, stubEnv, useTempDir as tmpDir, writeFile, writeJson } from "./helpers/temp-env.js";

const ctx = BACKGROUND_CONTEXT;
const j = path.join;
const [DB, BACKUP, MARKER] = ["kulo.sqlite", "backups/kulo-before-state-v3.sqlite", "state-version.json"];
const readTxt = (p: string) => fs.readFileSync(p, "utf8");
const exists = (p: string) => fs.existsSync(p);
const peerCfg = (d: string, deviceId: string) => mkPeer({ deviceId, hubUrl: "http://127.0.0.1:9", rootDir: j(d, "ws") });
afterEach(() => vi.restoreAllMocks());

const mkTicket = (id: string, extra: Partial<TicketRecord> = {}): TicketRecord => ({
  id, commandId: `cmd:${id}`, title: id, goal: "g", scope: "s", role: "coder",
  status: "blocked", envId: "legacy-device", workspaceDir: `/legacy/${id}`, scratchDir: `/scratch/${id}`,
  workerConversationId: 7, runEpoch: 5, createdAt: 10, updatedAt: 20,
  latestReport: { state: "blocked", summary: "wait", question: "continue?", at: 20 }, ...extra,
});
const mkChild = (ticketId: string, extra: Partial<SubagentRecord> = {}): SubagentRecord => ({
  id: `${ticketId}:S1`, ticketId, name: "child", role: "scout", roleLabel: "S",
  readOnly: true, conversationId: 8, parentConversationId: 7, runs: 1, createdAt: 10, updatedAt: 20, ...extra,
});
const mkState = (...tickets: TicketRecord[]): KuloDurableState & JsonObject => ({
  nextTicketNumber: 17, tickets: Object.fromEntries(tickets.map((t) => [t.id, t])),
  commandIndex: { "cmd:T1": "T1" }, conversationToTicket: { "7": "T1" }, subagents: {},
  topics: { ordinary: { id: "ordinary", conversationId: 3, title: "Topic", createdAt: 1, updatedAt: 2 } },
  slots: { holders: tickets.map((t) => t.id) },
}) as KuloDurableState & JsonObject;

const migrateV1 = (v: KuloDurableState & JsonObject) => KuloStateDoc.definition.migrate!(v, 1) as KuloDurableState;
const sha256 = (file: string) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");

function withDb<T>(file: string, fn: (db: DatabaseSync) => T, readOnly = false): T {
  const db = new DatabaseSync(file, { readOnly });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

const storedVer = (file: string) =>
  withDb(file, (db) => (db.prepare("SELECT MAX(version) AS v FROM document_revisions").get() as { v: number }).v, true);

async function openHarness(root: string) {
  const h = await Harness.open(await openSql(j(root, DB)), { models: createModels(), registry: createRegistry() }, ctx);
  onClean(() => h.close(ctx));
  return h;
}

async function seedState(root: string, value = mkState(mkTicket("T1")), version = 1) {
  const legacy = defineDoc<KuloDurableState & JsonObject>({
    kind: "kulo.state", version, scope: "session", initial: () => structuredClone(value), checkpointWhen: () => true,
  });
  const h = await openHarness(root);
  await h.commit(async (tx) => { await tx.doc(legacy); }, ctx);
  await h.close(ctx);
  return legacy;
}

function isolateOwnerEnv(): string {
  const realExists = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation((f) => path.basename(String(f)) !== ".env" && realExists(f));
  stubEnv({ KULO_ENV_TOKENS: "", KULO_MODEL: "", KULO_API_KEY: "", OPENAI_API_KEY: "" });
  return tmpDir();
}

function openOwnerHub(dir: string, port = 0) {
  return openTestHub({
    models: createScriptedModels({ modelId: "m" }).models,
    config: {
      stateDir: dir, identityDir: j(dir, "id"), authToken: TOK, envTokens: {}, port,
      enableLocalEnv: true, localEnvRoot: j(dir, "ws"), workerEnvIds: [],
      memory: { enabled: false }, watchdogMinutes: 0,
      model: { defaultProvider: "openai", defaultModel: "m", thinkingLevel: "off" },
    },
  });
}

function cliSpec(dir: string, args: string[]) {
  const loader = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
  const pkgs = new URL("../packages/", import.meta.url).href;
  const script = [
    'import { registerHooks } from "node:module";',
    `const root = ${JSON.stringify(pkgs)};`,
    'registerHooks({ resolve(id, c, n) { return n(id.startsWith("@kulo/") ? new URL(id.slice(6) + "/src/index.ts", root).href : id, c); } });',
    `process.argv = [process.execPath, "kulo", "open", ...${JSON.stringify(args)}];`,
    'await import(new URL("cli/src/bin.ts", root));',
  ].join("\n");
  return {
    args: ["--import", loader, "--input-type=module", "-e", script], cwd: dir,
    env: { PATH: process.env.PATH, HOME: dir, KULO_STATE_DIR: dir, KULO_PEER_CONFIG: j(dir, "peer", "connection.json"), KULO_AUTH_TOKEN: TOK },
  };
}

const runCliOpen = (dir: string, args: string[]) => {
  const s = cliSpec(dir, args);
  return promisify(execFile)(process.execPath, s.args, { cwd: s.cwd, env: s.env, timeout: 15_000 });
};

function spawnTracked(args: string[], opts: Parameters<typeof spawn>[2], sig: NodeJS.Signals = "SIGKILL") {
  const child = spawn(process.execPath, args, opts);
  const exited = once(child, "exit");
  onClean(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill(sig);
    const t = sig === "SIGTERM" ? setTimeout(() => child.kill("SIGKILL"), 2_000) : undefined;
    try {
      await exited;
    } finally {
      clearTimeout(t);
    }
  });
  return { child, exited };
}

describe("Kulo state v3 migration", () => {
  it("migrates blocked trees & retains active child slots", () => {
    const old = mkState(mkTicket("T1"), mkTicket("T2", { cleanupPending: true }));
    old.subagents![mkChild("T1").id] = mkChild("T1", { state: "ready", lastSummary: "done" });
    const before = structuredClone(old);
    const mig = migrateV1(old);
    expect(old).toEqual(before);
    expect(mig.tickets.T1).toEqual({
      ...before.tickets.T1, status: "waiting", waiting: { reason: "user", since: 20, detail: "continue?" },
    });
    expect([mig.tickets.T2?.status, mig.slots, mig.topics, mig.commandIndex, mig.nextTicketNumber])
      .toEqual(["waiting", { holders: [], writeHolders: ["T2"] }, before.topics, before.commandIndex, 17]);
    for (const [state, lastSummary] of [["running", undefined], [undefined, undefined], [undefined, "prev"]] as const) {
      const s = mkState(mkTicket("T1"), mkTicket("T2"));
      const active = mkChild("T2", { state, lastSummary });
      s.subagents![active.id] = active;
      s.slots = { normalHolders: ["T1"], urgentHolders: [] } as unknown as KuloDurableState["slots"];
      const res = migrateV1(s);
      expect(res.tickets.T1?.status).toBe("waiting");
      expect(res.tickets.T2).toMatchObject({ status: "pausing", waiting: { reason: "user" }, envId: "legacy-device", workspaceDir: "/legacy/T2", runEpoch: 5 });
      expect([res.slots, res.subagents?.[active.id]]).toEqual([expect.objectContaining({ holders: ["T2"], writeHolders: ["T2"] }), active]);
    }
  });

  it.each([
    [1, mkTicket("T1"), 17],
    [2, mkTicket("T1", { status: "waiting", waiting: { reason: "user", since: 20, detail: "wait" } }), 18],
  ] as const)("persists v%d -> v3 & blocks older readers", async (ver, rec, nextNum) => {
    const root = tmpDir();
    const legacy = await seedState(root, mkState(rec), ver);
    await prep(root);
    const cur = await openHarness(root);
    await cur.commit(async (tx) => {
      const s = await tx.doc(KuloStateDoc);
      expect(s.tickets.T1?.status).toBe("waiting");
      s.nextTicketNumber = nextNum;
    }, ctx);
    await cur.close(ctx);
    expect([storedVer(j(root, DB)), storedVer(j(root, BACKUP))]).toEqual([3, ver]);
    const oldProg = await openHarness(root);
    const re = new RegExp(`newer version 3 than ${ver}`);
    await expect(oldProg.snapshot(legacy, ctx)).rejects.toThrow(re);
    await expect(oldProg.commit(async (tx) => { (await tx.doc(legacy)).nextTicketNumber = 0; }, ctx)).rejects.toThrow(re);
    expect((await oldProg.snapshot(KuloStateDoc, ctx))?.nextTicketNumber).toBe(nextNum);
  });

  it("backs up WAL once, reuses backups & rejects bad states", async () => {
    const root = tmpDir();
    await seedState(root);
    const writer = new DatabaseSync(j(root, DB));
    onClean(() => writer.close());
    writer.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE wal_probe(v TEXT); INSERT INTO wal_probe VALUES('before');");
    expect(fs.statSync(j(root, `${DB}-wal`)).size).toBeGreaterThan(32);
    await prep(root);
    expect(readJson(root, MARKER)).toMatchObject({ version: 3, backupFile: BACKUP });
    const firstMarker = readTxt(j(root, MARKER));
    const bPath = j(root, BACKUP);
    const initHash = sha256(bPath);
    expect(withDb(bPath, (db) => db.prepare("SELECT v FROM wal_probe").get(), true)).toMatchObject({ v: "before" });
    expect([storedVer(bPath), storedVer(j(root, DB))]).toEqual([1, 1]);
    writer.exec("INSERT INTO wal_probe VALUES('after');");
    await prep(root);
    expect([sha256(bPath), readTxt(j(root, MARKER))]).toEqual([initHash, firstMarker]);
    if (process.platform !== "win32") {
      expect([fs.statSync(bPath).mode & 0o777, fs.statSync(j(root, MARKER)).mode & 0o777]).toEqual([0o600, 0o600]);
    }
    const reuse = tmpDir();
    await seedState(reuse);
    fs.mkdirSync(j(reuse, "backups"));
    const src = new DatabaseSync(j(reuse, DB));
    await backup(src, j(reuse, BACKUP));
    const reuseHash = sha256(j(reuse, BACKUP));
    src.exec("CREATE TABLE after_backup(v TEXT);");
    src.close();
    await prep(reuse);
    expect([sha256(j(reuse, BACKUP)), readJson<{ backupFile: string }>(reuse, MARKER).backupFile]).toEqual([reuseHash, BACKUP]);
    const fresh = j(tmpDir(), "new-state");
    await prep(fresh);
    expect(readJson(fresh, MARKER)).toMatchObject({ version: 3 });
    await prep(fresh);
    expect(fs.readdirSync(fresh)).toEqual([MARKER]);
    type BadCase = [(d: string) => Promise<void> | void, RegExp | undefined, (d: string) => void];
    const cases: BadCase[] = [
      [(d) => writeFile(j(d, MARKER), '{"version":4}'), /newer version 4 than 3/, (d) => expect(fs.readdirSync(d)).toEqual([MARKER])],
      [async (d) => {
        await seedState(d);
        withDb(j(d, DB), (db) => db.exec("UPDATE document_revisions SET version = 4;"));
        writeFile(j(d, MARKER), '{"version":3,"preparedAt":0}');
      }, /newer version 4 than 3/, (d) => expect([exists(j(d, "backups")), storedVer(j(d, DB))]).toEqual([false, 4])],
      [async (d) => {
        await seedState(d);
        writeFile(j(d, BACKUP), "incomplete");
      }, undefined, (d) => expect(exists(j(d, MARKER))).toBe(false)],
      [async (d) => {
        await seedState(d);
        writeFile(j(d, MARKER), '{"version":3,"preparedAt":0,"backupFile":true}');
      }, /Invalid Kulo state storage version marker/, (d) => expect(exists(j(d, "backups"))).toBe(false)],
    ];
    for (const [setup, re, check] of cases) {
      const d = tmpDir();
      await setup(d);
      const p = expect(prep(d)).rejects;
      await (re ? p.toThrow(re) : p.toThrow());
      check(d);
    }
  });
});

describe("Hub state ownership", () => {
  it("fences aliased dirs, rejects dup Hubs & recovers init", async () => {
    const dir = isolateOwnerEnv();
    const [root, alias] = [j(dir, "state"), j(dir, "alias")];
    fs.mkdirSync(root);
    fs.symlinkSync(root, alias, process.platform === "win32" ? "junction" : "dir");
    const src = new URL("../packages/env/src/local-instance.ts", import.meta.url).href;
    const { child, exited } = spawnTracked([
      "--import", "tsx", "--input-type=module", "-e",
      `import { LocalInstanceOwner } from ${JSON.stringify(src)};
       const o = LocalInstanceOwner.acquire({ directory: process.argv[1], name: "hub" }, "busy");
       process.send("ready"); process.on("message", () => o.close());`,
      root,
    ], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
    await expect(Promise.race([
      once(child, "message"), exited.then(() => { throw new Error("Owner exited early"); }),
    ])).resolves.toMatchObject({ 0: "ready" });
    expect(() => StateOwner.acquire(alias)).toThrow(InUseErr);
    StateOwner.acquire(j(dir, "other")).close();
    child.kill("SIGKILL");
    await exited;
    StateOwner.acquire(alias).close();

    const hub = await openOwnerHub(dir);
    onClean(() => hub.close());
    const opening = findHub(dir, TOK);
    const server = await startHubSrv(hub, { host: "localhost", port: 0 });
    onClean(() => server.close());
    const ticket = await hub.dispatchTicket({
      commandId: "owner-fence", title: "Later", goal: "wait", scope: dir, role: "coder",
      executeAt: new Date(Date.now() + 86_400_000).toISOString(),
    });
    const epoch = (await hub.harness.snapshot(KuloStateDoc, ctx))!.tickets[ticket.id]!.runEpoch;
    const markerPath = j(dir, MARKER);
    const saved = fs.readFileSync(markerPath);
    fs.writeFileSync(markerPath, "invalid-if-opened");
    try {
      await expect(openOwnerHub(dir, server.port + 1)).rejects.toBeInstanceOf(InUseErr);
      expect((await hub.harness.snapshot(KuloStateDoc, ctx))!.tickets[ticket.id]!.runEpoch).toBe(epoch);
    } finally {
      fs.writeFileSync(markerPath, saved);
    }
    const url = await opening;
    expect([url?.origin, url?.searchParams.get("token")]).toEqual([server.localUrl, TOK]);
    for (const badTok of ["wrong", undefined]) await expect(findHub(dir, badTok)).rejects.toThrow("管理密钥");
    expect(readTxt(j(dir, "hub-endpoint.json"))).not.toContain(TOK);
    const { stdout } = await runCliOpen(dir, ["--standalone", "--no-open"]);
    expect([stdout.includes("Kulo 已在运行"), stdout.includes(server.localUrl), stdout.includes(TOK)]).toEqual([true, true, false]);

    const retryDir = tmpDir();
    const rMarker = j(retryDir, MARKER);
    writeJson(rMarker, { version: 999, preparedAt: 1 });
    await expect(openOwnerHub(retryDir)).rejects.toThrow("newer version");
    fs.unlinkSync(rMarker);
    const rec = await openOwnerHub(retryDir);
    await Promise.all([rec.close(withAbortSignal(AbortSignal.abort(), ctx)), rec.close()]);
    vi.spyOn(SettingsAssistant.prototype, "start").mockRejectedValueOnce(new Error("readiness failure"));
    await expect(openOwnerHub(retryDir)).rejects.toThrow("readiness failure");
    await (await openOwnerHub(retryDir)).close();
  });

  it("keeps ownership across handover, guards listeners & CLI", async () => {
    const dir = isolateOwnerEnv();
    const owner = claimRt(dir);
    onClean(() => owner.close());
    const hub = await openOwnerHub(dir);
    onClean(() => hub.close());
    const server = await startHubSrv(hub, { host: "127.0.0.1", port: 0, runtimeOwner: owner });
    expect((await discover(dir, TOK))?.status.role).toBe("hub");
    await server.close();
    await hub.close();
    expect(() => claimRt(dir)).toThrow("已在运行");
    const finding = discover(dir, TOK);
    const cli = runCliOpen(dir, ["--standalone", "--no-open"]);
    const cfgPath = j(dir, "peer", "connection.json");
    const cfg = peerCfg(dir, "test-peer");
    const peer = await startPeer(cfg, { configPath: cfgPath, port: 0, authToken: TOK, runtimeOwner: owner });
    onClean(() => peer.close());
    expect((await finding)?.status).toMatchObject({ role: "joined", ready: false });
    expect((await finding)?.url.origin).toBe(peer.url);
    const { stdout } = await cli;
    expect([stdout.includes(peer.url), stdout.includes(TOK)]).toEqual([true, false]);
    savePeer(cfg, cfgPath);
    expect((await runCliOpen(dir, ["--no-open", "--port", "0"])).stdout).toContain(peer.url);

    const staleDir = tmpDir();
    const staleOwner = StateOwner.acquire(staleDir);
    onClean(() => staleOwner.close());
    const unrelated = await mockHttp({ "*": "ok" });
    const unpublish = staleOwner.publish(unrelated.server.address() as { port: number; address: string; family: string });
    await expect(findHub(staleDir, TOK, 30)).rejects.toThrow("暂未就绪");
    expect([unrelated.requests.length > 0, JSON.stringify(unrelated.requests).includes(TOK)]).toEqual([true, false]);
    unpublish();
    const wait = findHub(staleDir, TOK, 2_000);
    staleOwner.close();
    expect(await wait).toBeUndefined();

    const raceDir = tmpDir();
    savePeer(peerCfg(raceDir, "concurrent-open"), j(raceDir, "peer", "connection.json"));
    const spec = cliSpec(raceDir, ["--no-open", "--port", "0"]);
    const attempts = Array.from({ length: 2 }, () => {
      const { child } = spawnTracked(spec.args, { cwd: spec.cwd, env: spec.env, stdio: ["ignore", "pipe", "ignore"] }, "SIGTERM");
      let out = "";
      child.stdout!.on("data", (c) => { out += String(c); });
      return { child, out: () => out };
    });
    await vi.waitFor(() => expect(attempts.filter((a) => a.child.exitCode === 0)).toHaveLength(1), { timeout: 12_000 });
    const running = await discover(raceDir, TOK);
    expect(running?.status).toMatchObject({ role: "joined", pid: attempts.find((a) => a.child.exitCode === null)?.child.pid });
    for (const a of attempts) expect([a.out().includes(running!.url.origin), a.out().includes(TOK)]).toEqual([true, false]);
  }, 20_000);
});
