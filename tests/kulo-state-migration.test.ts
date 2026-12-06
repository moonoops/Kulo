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
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { claimKuloRuntime, discoverKuloRuntime, savePeerConfig, startDevicePeer } from "@kulo/env";
import { KuloStateDoc, startKuloHubServer } from "@kulo/hub";
import type { SubagentRecord, TicketRecord } from "@kulo/protocol";
import { SettingsAssistant } from "../packages/hub/src/settings-assistant.js";
import type { KuloDurableState } from "../packages/hub/src/state.js";
import { findRunningHub, HubStateInUseError, HubStateOwner } from "../packages/hub/src/state-owner.js";
import { prepareStateStorage } from "../packages/hub/src/state-storage.js";
import { makePeerConfig } from "./helpers/domain-fixtures.js";
import { HUB_TEST_ADMIN_TOKEN } from "./helpers/hub-auth.js";
import { createScriptedModels } from "./helpers/hub-harness.js";
import { createMockHttpServer } from "./helpers/net-ws-harness.js";
import { openTestHub } from "./helpers/secure-hub.js";
import { registerCleanup, stubEnv, useTempDir } from "./helpers/temp-env.js";

const ctx = BACKGROUND_CONTEXT;
const BACKUP = "backups/kulo-before-state-v3.sqlite";

afterEach(() => {
  vi.restoreAllMocks();
});

const mkTicket = (id: string, extra: Partial<TicketRecord> = {}): TicketRecord => ({
  id, commandId: `command:${id}`, title: id, goal: "legacy goal", scope: "legacy scope", role: "coder",
  status: "blocked", envId: "legacy-device", workspaceDir: `/legacy/${id}`, scratchDir: `/scratch/${id}`,
  workerConversationId: 7, runEpoch: 5, createdAt: 10, updatedAt: 20,
  latestReport: { state: "blocked", summary: "需要确认", question: "可以继续吗？", at: 20 }, ...extra,
});

const mkChild = (ticketId: string, extra: Partial<SubagentRecord> = {}): SubagentRecord => ({
  id: `${ticketId}:S1`, ticketId, name: "legacy-child", role: "scout", roleLabel: "临时工",
  readOnly: true, conversationId: 8, parentConversationId: 7, runs: 1, createdAt: 10, updatedAt: 20, ...extra,
});

const mkState = (...tickets: TicketRecord[]): KuloDurableState & JsonObject => ({
  nextTicketNumber: 17, tickets: Object.fromEntries(tickets.map((t) => [t.id, t])),
  commandIndex: { "command:T1": "T1" }, conversationToTicket: { "7": "T1" }, subagents: {},
  topics: { ordinary: { id: "ordinary", conversationId: 3, title: "原有话题", createdAt: 1, updatedAt: 2 } },
  slots: { holders: tickets.map((t) => t.id) },
}) as KuloDurableState & JsonObject;

const migrateV1 = (v: KuloDurableState & JsonObject) => KuloStateDoc.definition.migrate!(v, 1) as KuloDurableState;
const readMarker = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, "state-version.json"), "utf8"));
const sha256 = (file: string) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");

function storedVersion(file: string): number {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return (db.prepare("SELECT MAX(version) AS version FROM document_revisions").get() as { version: number }).version;
  } finally {
    db.close();
  }
}

async function openHarness(root: string) {
  const h = await Harness.open(
    await openNodeSqliteStorage(path.join(root, "kulo.sqlite")),
    { models: createModels(), registry: createRegistry() },
    ctx,
  );
  registerCleanup(() => h.close(ctx));
  return h;
}

async function seedState(root: string, value = mkState(mkTicket("T1")), version = 1) {
  const legacy = defineDoc<KuloDurableState & JsonObject>({
    kind: "kulo.state", version, scope: "session", initial: () => structuredClone(value), checkpointWhen: () => true,
  });
  const h = await openHarness(root);
  await h.commit(async (tx) => {
    await tx.doc(legacy);
  }, ctx);
  await h.close(ctx);
  return legacy;
}

function isolateOwnerEnv(): string {
  const exists = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation((f) => path.basename(String(f)) !== ".env" && exists(f));
  stubEnv({ KULO_ENV_TOKENS: "", KULO_MODEL: "", KULO_API_KEY: "", OPENAI_API_KEY: "" });
  return useTempDir("kulo-owner-test-");
}

function openOwnerHub(dir: string, port = 0) {
  const { models } = createScriptedModels({ modelId: "ownership-test" });
  return openTestHub({
    models,
    config: {
      stateDir: dir, identityDir: path.join(dir, "identity"), authToken: HUB_TEST_ADMIN_TOKEN,
      envTokens: {}, port, enableLocalEnv: true, localEnvRoot: path.join(dir, "workspace"),
      workerEnvIds: [], memory: { enabled: false }, watchdogMinutes: 0,
      model: { defaultProvider: "openai", defaultModel: "ownership-test", thinkingLevel: "off" },
    },
  });
}

function cliOpen(dir: string, args: string[]) {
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
    args: ["--import", loader, "--input-type=module", "-e", script],
    cwd: dir,
    env: {
      PATH: process.env.PATH, HOME: dir, KULO_STATE_DIR: dir,
      KULO_PEER_CONFIG: path.join(dir, "peer", "connection.json"), KULO_AUTH_TOKEN: HUB_TEST_ADMIN_TOKEN,
    },
  };
}

const runCliOpen = (dir: string, args: string[]) => {
  const spec = cliOpen(dir, args);
  return promisify(execFile)(process.execPath, spec.args, { cwd: spec.cwd, env: spec.env, timeout: 15_000 });
};

describe("Kulo state version 3 migration", () => {
  it("migrates blocked trees and retains/restores parent slots for active legacy children", () => {
    const old = mkState(mkTicket("T1"), mkTicket("T2", { cleanupPending: true }));
    old.subagents![mkChild("T1").id] = mkChild("T1", { state: "ready", lastSummary: "已结束" });
    const before = structuredClone(old);
    const mig = migrateV1(old);
    expect(old).toEqual(before);
    expect(mig.tickets.T1).toEqual({ ...before.tickets.T1, status: "waiting", waiting: { reason: "user", since: 20, detail: "可以继续吗？" } });
    expect(mig.tickets.T2?.status).toBe("waiting");
    expect(mig.slots).toEqual({ holders: [], writeHolders: ["T2"] });
    expect(mig.topics).toEqual(before.topics);
    expect(mig.commandIndex).toEqual(before.commandIndex);
    expect(mig.nextTicketNumber).toBe(17);

    for (const [childState, lastSummary] of [["running", undefined], [undefined, undefined], [undefined, "上一轮结果"]] as const) {
      const s = mkState(mkTicket("T1"), mkTicket("T2"));
      const active = mkChild("T2", { state: childState, lastSummary });
      s.subagents![active.id] = active;
      s.slots = { normalHolders: ["T1"], urgentHolders: [] } as unknown as KuloDurableState["slots"];
      const res = migrateV1(s);
      expect(res.tickets.T1?.status).toBe("waiting");
      expect(res.tickets.T2).toMatchObject({ status: "pausing", waiting: { reason: "user" }, envId: "legacy-device", workspaceDir: "/legacy/T2", runEpoch: 5 });
      expect(res.slots).toMatchObject({ holders: ["T2"], writeHolders: ["T2"] });
      expect(res.subagents?.[active.id]).toEqual(active);
    }
  });

  it.each([
    [1, mkTicket("T1"), 17],
    [2, mkTicket("T1", { status: "waiting", waiting: { reason: "user", since: 20, detail: "等确认" } }), 18],
  ] as const)("persists v%d -> v3 migration and blocks older typed readers", async (ver, rec, nextNum) => {
    const root = useTempDir("kulo-state-mig-");
    const legacy = await seedState(root, mkState(rec), ver);
    await prepareStateStorage(root);
    const cur = await openHarness(root);
    await cur.commit(async (tx) => {
      const s = await tx.doc(KuloStateDoc);
      expect(s.tickets.T1?.status).toBe("waiting");
      s.nextTicketNumber = nextNum;
    }, ctx);
    await cur.close(ctx);
    expect(storedVersion(path.join(root, "kulo.sqlite"))).toBe(3);
    expect(storedVersion(path.join(root, BACKUP))).toBe(ver);
    const oldProg = await openHarness(root);
    const re = new RegExp(`newer version 3 than ${ver}`);
    await expect(oldProg.snapshot(legacy, ctx)).rejects.toThrow(re);
    await expect(oldProg.commit(async (tx) => {
      (await tx.doc(legacy)).nextTicketNumber = 0;
    }, ctx)).rejects.toThrow(re);
    expect((await oldProg.snapshot(KuloStateDoc, ctx))?.nextTicketNumber).toBe(nextNum);
  });

  it("backs up WAL once, reuses interrupted backups, initializes fresh dirs, and rejects invalid/future states", async () => {
    const root = useTempDir("kulo-state-wal-");
    await seedState(root);
    const writer = new DatabaseSync(path.join(root, "kulo.sqlite"));
    registerCleanup(() => writer.close());
    writer.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE wal_probe (value TEXT); INSERT INTO wal_probe VALUES ('before migration');");
    expect(fs.statSync(path.join(root, "kulo.sqlite-wal")).size).toBeGreaterThan(32);
    await prepareStateStorage(root);
    expect(readMarker(root)).toMatchObject({ version: 3, backupFile: BACKUP });
    const firstMarker = fs.readFileSync(path.join(root, "state-version.json"), "utf8");
    const bPath = path.join(root, BACKUP);
    const initHash = sha256(bPath);
    const ro = new DatabaseSync(bPath, { readOnly: true });
    expect(ro.prepare("SELECT value FROM wal_probe").get()).toMatchObject({ value: "before migration" });
    ro.close();
    expect(storedVersion(bPath)).toBe(1);
    expect(storedVersion(path.join(root, "kulo.sqlite"))).toBe(1);
    writer.exec("INSERT INTO wal_probe VALUES ('after preparation');");
    await prepareStateStorage(root);
    expect(sha256(bPath)).toBe(initHash);
    expect(fs.readFileSync(path.join(root, "state-version.json"), "utf8")).toBe(firstMarker);
    if (process.platform !== "win32") {
      expect(fs.statSync(bPath).mode & 0o777).toBe(0o600);
      expect(fs.statSync(path.join(root, "state-version.json")).mode & 0o777).toBe(0o600);
    }

    const reuse = useTempDir("kulo-state-reuse-");
    await seedState(reuse);
    fs.mkdirSync(path.join(reuse, "backups"));
    const src = new DatabaseSync(path.join(reuse, "kulo.sqlite"));
    await backup(src, path.join(reuse, BACKUP));
    const reuseHash = sha256(path.join(reuse, BACKUP));
    src.exec("CREATE TABLE after_backup (value TEXT);");
    src.close();
    await prepareStateStorage(reuse);
    expect(sha256(path.join(reuse, BACKUP))).toBe(reuseHash);
    expect(readMarker(reuse).backupFile).toBe(BACKUP);

    const fresh = path.join(useTempDir("kulo-state-fresh-"), "new-state");
    await prepareStateStorage(fresh);
    expect(readMarker(fresh)).toMatchObject({ version: 3 });
    await prepareStateStorage(fresh);
    expect(fs.readdirSync(fresh)).toEqual(["state-version.json"]);

    // Future marker, future DB, corrupt backup, malformed marker
    const fm = useTempDir("kulo-state-fm-");
    fs.writeFileSync(path.join(fm, "state-version.json"), '{"version":4}');
    await expect(prepareStateStorage(fm)).rejects.toThrow(/newer version 4 than 3/);
    expect(fs.readdirSync(fm)).toEqual(["state-version.json"]);

    const fd = useTempDir("kulo-state-fd-");
    await seedState(fd);
    const db = new DatabaseSync(path.join(fd, "kulo.sqlite"));
    db.exec("UPDATE document_revisions SET version = 4;");
    db.close();
    fs.writeFileSync(path.join(fd, "state-version.json"), '{"version":3,"preparedAt":0}');
    await expect(prepareStateStorage(fd)).rejects.toThrow(/newer version 4 than 3/);
    expect(fs.existsSync(path.join(fd, "backups"))).toBe(false);
    expect(storedVersion(path.join(fd, "kulo.sqlite"))).toBe(4);

    const cb = useTempDir("kulo-state-cb-");
    await seedState(cb);
    fs.mkdirSync(path.join(cb, "backups"));
    fs.writeFileSync(path.join(cb, BACKUP), "incomplete backup");
    await expect(prepareStateStorage(cb)).rejects.toThrow();
    expect(fs.existsSync(path.join(cb, "state-version.json"))).toBe(false);

    const bm = useTempDir("kulo-state-bm-");
    await seedState(bm);
    fs.writeFileSync(path.join(bm, "state-version.json"), '{"version":3,"preparedAt":0,"backupFile":true}');
    await expect(prepareStateStorage(bm)).rejects.toThrow(/Invalid Kulo state storage version marker/);
    expect(fs.existsSync(path.join(bm, "backups"))).toBe(false);
  });
});

describe("Hub state ownership", () => {
  it("fences aliased dirs across processes, rejects duplicate Hubs, and recovers from failed init", async () => {
    const dir = isolateOwnerEnv();
    const root = path.join(dir, "state");
    const alias = path.join(dir, "alias");
    fs.mkdirSync(root);
    fs.symlinkSync(root, alias, process.platform === "win32" ? "junction" : "dir");
    const src = new URL("../packages/env/src/local-instance.ts", import.meta.url).href;
    const child = spawn(process.execPath, [
      "--import", "tsx", "--input-type=module", "-e",
      `import { LocalInstanceOwner } from ${JSON.stringify(src)};
       const o = LocalInstanceOwner.acquire({ directory: process.argv[1], name: "hub" }, "busy");
       process.send("ready");
       process.on("message", () => o.close());`,
      root,
    ], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
    const exited = once(child, "exit");
    registerCleanup(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await exited;
    });
    await expect(Promise.race([
      once(child, "message"),
      exited.then(() => { throw new Error("Owner exited early"); }),
    ])).resolves.toMatchObject({ 0: "ready" });
    expect(() => HubStateOwner.acquire(alias)).toThrow(HubStateInUseError);
    HubStateOwner.acquire(path.join(dir, "other")).close();
    child.kill("SIGKILL");
    await exited;
    HubStateOwner.acquire(alias).close();

    const hub = await openOwnerHub(dir);
    registerCleanup(() => hub.close());
    const opening = findRunningHub(dir, HUB_TEST_ADMIN_TOKEN);
    const server = await startKuloHubServer(hub, { host: "localhost", port: 0 });
    registerCleanup(() => server.close());
    const ticket = await hub.dispatchTicket({
      commandId: "state-owner-fence", title: "Later", goal: "wait", scope: dir, role: "coder",
      executeAt: new Date(Date.now() + 86_400_000).toISOString(),
    });
    const epoch = (await hub.harness.snapshot(KuloStateDoc, ctx))!.tickets[ticket.id]!.runEpoch;
    const markerPath = path.join(dir, "state-version.json");
    const saved = fs.readFileSync(markerPath);
    fs.writeFileSync(markerPath, "invalid-if-opened");
    try {
      await expect(openOwnerHub(dir, server.port + 1)).rejects.toBeInstanceOf(HubStateInUseError);
      expect((await hub.harness.snapshot(KuloStateDoc, ctx))!.tickets[ticket.id]!.runEpoch).toBe(epoch);
    } finally {
      fs.writeFileSync(markerPath, saved);
    }
    const url = await opening;
    expect(url?.origin).toBe(server.localUrl);
    expect(url?.searchParams.get("token")).toBe(HUB_TEST_ADMIN_TOKEN);
    await expect(findRunningHub(dir, "wrong")).rejects.toThrow("管理密钥");
    await expect(findRunningHub(dir)).rejects.toThrow("管理密钥");
    expect(fs.readFileSync(path.join(dir, "hub-endpoint.json"), "utf8")).not.toContain(HUB_TEST_ADMIN_TOKEN);
    const { stdout } = await runCliOpen(dir, ["--standalone", "--no-open"]);
    expect(stdout).toContain("Kulo 已在运行");
    expect(stdout).toContain(server.localUrl);
    expect(stdout).not.toContain(HUB_TEST_ADMIN_TOKEN);

    const retryDir = useTempDir("kulo-owner-retry-");
    const rMarker = path.join(retryDir, "state-version.json");
    fs.writeFileSync(rMarker, JSON.stringify({ version: 999, preparedAt: 1 }));
    await expect(openOwnerHub(retryDir)).rejects.toThrow("newer version");
    fs.unlinkSync(rMarker);
    const rec = await openOwnerHub(retryDir);
    await Promise.all([rec.close(withAbortSignal(AbortSignal.abort(), ctx)), rec.close()]);
    vi.spyOn(SettingsAssistant.prototype, "start").mockRejectedValueOnce(new Error("test readiness failure"));
    await expect(openOwnerHub(retryDir)).rejects.toThrow("test readiness failure");
    await (await openOwnerHub(retryDir)).close();
  });

  it("preserves ownership across Hub-to-peer gap, protects stale listeners, and converges concurrent CLI opens", async () => {
    const dir = isolateOwnerEnv();
    const owner = claimKuloRuntime(dir);
    registerCleanup(() => owner.close());
    const hub = await openOwnerHub(dir);
    registerCleanup(() => hub.close());
    const server = await startKuloHubServer(hub, { host: "127.0.0.1", port: 0, runtimeOwner: owner });
    expect((await discoverKuloRuntime(dir, HUB_TEST_ADMIN_TOKEN))?.status.role).toBe("hub");
    await server.close();
    await hub.close();
    expect(() => claimKuloRuntime(dir)).toThrow("已在运行");
    const finding = discoverKuloRuntime(dir, HUB_TEST_ADMIN_TOKEN);
    const cli = runCliOpen(dir, ["--standalone", "--no-open"]);
    const cfgPath = path.join(dir, "peer", "connection.json");
    const cfg = makePeerConfig({ deviceId: "test-peer", hubUrl: "http://127.0.0.1:9", rootDir: path.join(dir, "workspace") });
    const peer = await startDevicePeer(cfg, { configPath: cfgPath, port: 0, authToken: HUB_TEST_ADMIN_TOKEN, runtimeOwner: owner });
    registerCleanup(() => peer.close());
    expect((await finding)?.status).toMatchObject({ role: "joined", ready: false });
    expect((await finding)?.url.origin).toBe(peer.url);
    const { stdout } = await cli;
    expect(stdout).toContain(peer.url);
    expect(stdout).not.toContain(HUB_TEST_ADMIN_TOKEN);
    savePeerConfig(cfg, cfgPath);
    expect((await runCliOpen(dir, ["--no-open", "--port", "0"])).stdout).toContain(peer.url);

    const staleDir = useTempDir("kulo-owner-stale-");
    const staleOwner = HubStateOwner.acquire(staleDir);
    registerCleanup(() => staleOwner.close());
    const unrelated = await createMockHttpServer({ "*": "ok" });
    const unpublish = staleOwner.publish(unrelated.server.address() as { port: number; address: string; family: string });
    await expect(findRunningHub(staleDir, HUB_TEST_ADMIN_TOKEN, 30)).rejects.toThrow("暂未就绪");
    expect(unrelated.requests.length).toBeGreaterThan(0);
    expect(JSON.stringify(unrelated.requests)).not.toContain(HUB_TEST_ADMIN_TOKEN);
    unpublish();
    const wait = findRunningHub(staleDir, HUB_TEST_ADMIN_TOKEN, 2_000);
    staleOwner.close();
    expect(await wait).toBeUndefined();

    const raceDir = useTempDir("kulo-owner-race-");
    savePeerConfig(
      makePeerConfig({ deviceId: "concurrent-open", hubUrl: "http://127.0.0.1:9", rootDir: path.join(raceDir, "workspace") }),
      path.join(raceDir, "peer", "connection.json"),
    );
    const spec = cliOpen(raceDir, ["--no-open", "--port", "0"]);
    const attempts = Array.from({ length: 2 }, () => {
      const child = spawn(process.execPath, spec.args, { cwd: spec.cwd, env: spec.env, stdio: ["ignore", "pipe", "ignore"] });
      let out = "";
      child.stdout.on("data", (c) => {
        out += String(c);
      });
      const exited = once(child, "exit");
      registerCleanup(async () => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
        const t = setTimeout(() => child.kill("SIGKILL"), 2_000);
        try {
          await exited;
        } finally {
          clearTimeout(t);
        }
      });
      return { child, out: () => out };
    });
    await vi.waitFor(() => expect(attempts.filter((a) => a.child.exitCode === 0)).toHaveLength(1), { timeout: 12_000 });
    const running = await discoverKuloRuntime(raceDir, HUB_TEST_ADMIN_TOKEN);
    expect(running?.status).toMatchObject({ role: "joined", pid: attempts.find((a) => a.child.exitCode === null)?.child.pid });
    for (const a of attempts) {
      expect(a.out()).toContain(running!.url.origin);
      expect(a.out()).not.toContain(HUB_TEST_ADMIN_TOKEN);
    }
  }, 20_000);
});
