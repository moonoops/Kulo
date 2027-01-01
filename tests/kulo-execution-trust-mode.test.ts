import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { Readable } from "node:stream";
import { execFile, spawn } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  TRUSTED_HOST_EXECUTION_CAPABILITY as TRUSTED_CAP, isWorkerEnvReady as envReady,
  resolveEffectiveExecutionMode as resolveMode, type ComputerUseResult as CuRes, type ExecutionTrustMode as TrustMode,
} from "@kulo/protocol";
import { EnvManager, buildSafeMcpDiscoveryEnv as mcpEnv } from "@kulo/env";
import { ComputerUseService } from "../packages/env/src/computer-use.js";
import {
  TrustedLocalExecutionEnv, buildTrustedHostEnv as trustedEnv,
  createTrustedWorkerSession as trustedSess, stripBlockedEnv,
} from "../packages/env/src/trusted-execution.js";
import {
  createBridgeExecutionEnv as bridgeEnv, scopeComputerUseForTarget as scopeCu,
  scopeHostActionForTarget as scopeHost, type BridgeExecutionContext as BridgeCtx,
} from "../packages/env/src/bridge-execution-env.js";
import { isProtectedAcpPath as isProtAcp } from "../packages/env/src/external-agent-drivers.js";
import { supervisedCommand as supCmd } from "../packages/env/src/worker-supervisor.js";
import { LocalConnectionVault } from "../packages/hub/src/connection-vault.js";
import { KuloConnections } from "../packages/hub/src/connections.js";
import { FileCredentialStore } from "../packages/hub/src/providers.js";
import { DEFAULT_MAX_CONCURRENT_WORKERS, MAX_CONCURRENT_WORKERS, resolveHubConfig } from "../packages/hub/src/config.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { clearFailoverTrustGuard as clearGuard, hasFailoverTrustGuard as hasGuard } from "../packages/hub/src/hub-kernel-ports.js";
import { handleSettingsProvidersRoutes as settingsRoute } from "../packages/hub/src/http/settings-providers-routes.js";
import { McpConnectionPool as McpPool } from "../packages/hub/src/mcp-connections.js";
import { createMcpFetch } from "../packages/hub/src/mcp-fetch.js";
import { McpOAuthRefreshLockManager as OAuthLocks } from "../packages/hub/src/mcp-oauth.js";
import {
  isCloudMetadataHostOrIp as isMeta, isPrivateOrLoopbackHost as isPrivHost, prepareSafeHttpRedirect as safeRedir,
} from "../packages/hub/src/net-policy.js";
import { isRemoteKuloCorePath as isCorePath } from "../packages/hub/src/orchestrator-coding-guard.js";
import { selectCitedSources } from "../packages/hub/src/search-sources.js";
import { KuloSearch } from "../packages/hub/src/search.js";
import {
  applyExecutorBlockUpdate as applyExec, applySettingsBlockUpdate as applySet, createFreshExecutorConfig as freshExec,
  hydrateSettingsFromConfig as hydrateSet, normalizeExecutorConfig as normExec, resolveRollbackExecutorConfig as rollbackExec,
  rollbackSettingsToSnapshot as rollbackSnap,
} from "../packages/hub/src/settings.js";
import { fetchWebPageViaEnv as fetchViaEnv } from "../packages/hub/src/web-content.js";
import { makeEnvDescriptor as mkEnv, MemoryKeyStore } from "./helpers/domain-fixtures.js";
import {
  allUserText, collectContextTools, createHubFixture as openHub, createProjectAndDispatch as projDispatch,
  reportTurn, sendAndWait, setExecutionTrustMode as setTrust, textTurn, toolResults, toolTurn,
  waitForTicketStatus as waitStatus, type HubFixture, type HubFixtureOptions,
} from "./helpers/hub-harness.js";
import { installMockExternalWorker } from "./helpers/mock-external-worker.js";
import { saveFixtureMember } from "./helpers/fixture-member.js";
import { createMockHttpServer as mockHttp } from "./helpers/net-ws-harness.js";
import { createGate, readJson, registerCleanup as onClean, stubEnv, useTempDir as tmpDir, waitFor, writeJson } from "./helpers/temp-env.js";

const ctx = BACKGROUND_CONTEXT;
const j = path.join;
const [SB, TR] = ["sandboxed", "trusted"] as const;
const LAN = "http://192.168.1.50:8080";
const IMDS = "http://169.254.169.254/latest/meta-data/";
const EXEC_CFG = { maxConcurrentWorkers: 3, maxSubagentsPerTicket: 4, watchdogMinutes: 5 };
const CAP_SB = ["fs", "bash", "worker-isolation", "worker-isolation-macos"];
const noop = () => {};
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const is = (a: unknown, b: unknown) => expect(a).toBe(b);
const mo = (a: unknown, b: object) => expect(a).toMatchObject(b);
const has = (v: string | readonly unknown[] | undefined, p: unknown) => expect(v).toContain(p);
const noHas = (v: string | readonly unknown[] | undefined, p: unknown) => expect(v).not.toContain(p);
const thr = (fn: () => unknown, m?: string | RegExp) => (m ? expect(fn).toThrow(m) : expect(fn).toThrow());
const rej = (p: Promise<unknown>, m: string | RegExp | object) =>
  (typeof m === "string" || m instanceof RegExp ? expect(p).rejects.toThrow(m) : expect(p).rejects.toMatchObject(m));
afterEach(() => vi.restoreAllMocks());

const openTrustHub = (opts: HubFixtureOptions = {}) =>
  openHub({ enableLocalEnv: true, ...opts });
const reopenHub = (f: HubFixture) => openTrustHub({ config: { stateDir: f.stateDir, identityDir: f.identityDir, localEnvRoot: f.localEnvRoot } });
const modeOf = (hub: HubFixture["hub"]) => hub.getSettingsView().blocks.executor.value.executionTrustMode;
const stateOf = (hub: HubFixture["hub"]) => hub.harness.snapshot(KuloStateDoc, ctx);

const makeCu = (rootDir: string, calls: string[][], data: Record<string, unknown>) =>
  new ComputerUseService({
    rootDir, platform: "darwin", browserEnabled: true, resolveBrowserExecutable: () => ({}),
    checkMacosChromeBackgroundTasks: async () => "allowed", getExecutionTrustMode: () => TR,
    runner: (async (req: { args: string[] }) => (calls.push([...req.args]), { success: true, data })) as never,
  });

describe("C1: upgrade, rollback, Owner & failover", () => {
  it("handles defaults, enums, rollback & failover guard", async () => {
    const fresh = freshExec(EXEC_CFG);
    const legacy = normExec({ ...EXEC_CFG, maxConcurrentWorkers: 6, paused: false, watchdogMinutes: 10 }, 3, 5, 4, 3, SB);
    const kept = applyExec(fresh, { ...EXEC_CFG, maxConcurrentWorkers: 4, paused: false });
    eq([fresh.executionTrustMode, legacy.executionTrustMode, kept.next.executionTrustMode], [TR, SB, TR]);
    thr(() => applyExec(fresh, { ...fresh, executionTrustMode: "root_all" }), /执行权限/);
    const legSnap = { ...EXEC_CFG, maxConcurrentWorkers: 2, paused: false };
    for (const m of [TR, SB] as const) is(rollbackExec(legSnap, { ...fresh, executionTrustMode: m }).next.executionTrustMode, SB);
    const checkDemote = async (mutate: (f: HubFixture) => Promise<void> | void) => {
      const f = await openTrustHub();
      is(modeOf(f.hub), TR);
      await mutate(f);
      is(modeOf((await reopenHub(f)).hub), SB);
    };
    await checkDemote(async (f) => {
      await f.hub.harness.commit(async (tx) => {
        delete ((await tx.doc(KuloSettingsDoc)).executor as { executionTrustMode?: TrustMode }).executionTrustMode;
      }, ctx);
      await f.close();
    });
    let guardPath = "";
    await checkDemote(async (f) => {
      await f.close();
      guardPath = j(f.stateDir, "failover-trust-guard.json");
      writeJson(guardPath, { forceMode: SB, createdAt: Date.now() });
    });
    is(fs.existsSync(guardPath), false);
  });

  it("defaults maxConcurrentWorkers to 32, allows 1~64, and migrates untouched legacy default 3 once", () => {
    const cfg = resolveHubConfig({ stateDir: tmpDir("kulo-max-workers-") });
    eq([DEFAULT_MAX_CONCURRENT_WORKERS, MAX_CONCURRENT_WORKERS, cfg.maxConcurrentWorkers], [32, 64, 32]);
    is(KuloSettingsDoc.definition.initial().executor.maxConcurrentWorkers, 32);
    eq([normExec({}).maxConcurrentWorkers, normExec({ maxConcurrentWorkers: 0 }).maxConcurrentWorkers, normExec({ maxConcurrentWorkers: 99 }).maxConcurrentWorkers], [32, 1, 64]);

    const fresh = freshExec({ ...EXEC_CFG, maxConcurrentWorkers: 32 });
    eq([applyExec(fresh, { ...fresh, maxConcurrentWorkers: 32 }).next.maxConcurrentWorkers, applyExec(fresh, { ...fresh, maxConcurrentWorkers: 64 }).next.maxConcurrentWorkers], [32, 64]);
    thr(() => applyExec(fresh, { ...fresh, maxConcurrentWorkers: 0 }), /1~64/);
    thr(() => applyExec(fresh, { ...fresh, maxConcurrentWorkers: 65 }), /1~64/);

    // Untouched legacy default 3 migrates to 32 even if other executor preferences (e.g. autoArchiveDays) were edited.
    const untouched = KuloSettingsDoc.definition.initial();
    untouched.initialized = true;
    delete untouched.executorDefaultWorkersMigratedV1;
    untouched.executor.maxConcurrentWorkers = 3;
    applySet(untouched, "executor", untouched.revisions.executor, { ...untouched.executor, autoArchiveDays: 14 });
    hydrateSet(untouched, cfg);
    eq([untouched.executor.maxConcurrentWorkers, untouched.executorDefaultWorkersMigratedV1], [32, true]);

    // Subsequent explicit lowering back to 3 stays 3 on future restarts.
    applySet(untouched, "executor", untouched.revisions.executor, { ...untouched.executor, maxConcurrentWorkers: 3 });
    hydrateSet(untouched, cfg);
    is(untouched.executor.maxConcurrentWorkers, 3);

    // Legacy custom value (4) and explicit revert (5 -> 3) are preserved untouched.
    const custom = KuloSettingsDoc.definition.initial();
    custom.initialized = true;
    delete custom.executorDefaultWorkersMigratedV1;
    custom.executor.maxConcurrentWorkers = 4;
    hydrateSet(custom, cfg);
    is(custom.executor.maxConcurrentWorkers, 4);

    const reverted = KuloSettingsDoc.definition.initial();
    reverted.initialized = true;
    delete reverted.executorDefaultWorkersMigratedV1;
    reverted.executor.maxConcurrentWorkers = 5;
    applySet(reverted, "executor", reverted.revisions.executor, { ...reverted.executor, maxConcurrentWorkers: 3 });
    hydrateSet(reverted, cfg);
    is(reverted.executor.maxConcurrentWorkers, 3);
  });

  it("rejects non-Owner/SSH mode edits & invalid enum", async () => {
    const { hub, api } = await openTrustHub({ http: true });
    const postExec = (mode: string) => {
      const v = hub.getSettingsView().blocks.executor;
      return api!.post("/api/settings/executor", { expectedRevision: v.revision, value: { ...v.value, executionTrustMode: mode } });
    };
    eq([(await postExec(SB)).status, modeOf(hub), (await postExec("invalid_mode")).status], [200, SB, 400]);
    const v2 = hub.getSettingsView();
    const ex = v2.blocks.executor;
    const callRoute = async (pathname: string, body: unknown, authority: Record<string, boolean>) => {
      const raw = JSON.stringify(body);
      const req = Object.assign(Readable.from([Buffer.from(raw)]), {
        method: "POST", url: pathname, headers: { "content-type": "application/json", "content-length": String(Buffer.byteLength(raw)) },
      }) as unknown as http.IncomingMessage;
      let status = 200;
      const res = { writeHead: (c: number) => ((status = c), res), end: () => res, setHeader: noop } as unknown as http.ServerResponse;
      await settingsRoute({
        hub, req, res, pathname, authority: authority as never, readJsonBody: async () => body,
        sendJson: (r: http.ServerResponse, c: number) => r.writeHead(c).end(),
      } as never);
      return status;
    };
    for (const auth of [{ hasOwnerHubControl: false, isSshPrincipal: false }, { hasOwnerHubControl: true, isSshPrincipal: true }]) {
      is(await callRoute("/api/settings/executor", { expectedRevision: ex.revision, value: { ...ex.value, executionTrustMode: TR } }, auth), 403);
      await rej(callRoute("/api/settings/rollback", { toRevision: v2.history[0]!.revision, expectedGlobalRevision: v2.globalRevision }, auth), { status: 403 });
    }
    is(modeOf(hub), SB);
  });
});

describe("C2: env stripping & MCP discovery env", () => {
  it("strips secrets, honors inheritEnv:false & filters MCP", async () => {
    const [R, W, S] = ["CUSTOM_ROUTER_SECRET", "CUSTOM_WORKER_SECRET", "CUSTOM_SHARED_SECRET"];
    const blocked = [R, W, S];
    const trusted = trustedEnv({
      sourceEnv: {
        PATH: "/usr/bin:/bin", HOME: "/Users/ex", SSH_AUTH_SOCK: "/tmp/a.sock", GH_TOKEN: "gh-kept",
        KULO_AUTH_TOKEN: "k", KULO_API_KEY: "h", [R]: "r", [W]: "w", [S]: "s",
      },
      blockedEnvNames: blocked, extraEnv: { [R]: "no", USER_TOOL_FLAG: "1" },
    });
    mo(trusted, { SSH_AUTH_SOCK: "/tmp/a.sock", GH_TOKEN: "gh-kept", USER_TOOL_FLAG: "1" });
    for (const k of ["KULO_AUTH_TOKEN", "KULO_API_KEY", ...blocked]) is(trusted[k], undefined);
    eq(stripBlockedEnv({ custom_router_secret: "x", KEEP: "y" }, [R]), { KEEP: "y" });
    const workDir = tmpDir();
    stubEnv({ SYNTHETIC_HOST_LEAK_CANARY: "no-leak" });
    const env = new TrustedLocalExecutionEnv({ id: "t", cwd: workDir, blockedEnvNames: () => [R] });
    let out = "";
    const script = "process.stdout.write(JSON.stringify([process.env.SYNTHETIC_HOST_LEAK_CANARY??null,process.env.EXPLICIT_ONLY??null]))";
    const res = await env.exec([process.execPath, "-e", script], { inheritEnv: false, env: { EXPLICIT_ONLY: "yes" }, onOutput: (c) => (out += c) }, ctx);
    eq([res.ok, JSON.parse(out)], [true, [null, "yes"]]);
    const ctrl = tmpDir();
    const sess = trustedSess({ workspaceDir: workDir, controlRoot: ctrl, blockedEnvNames: [R] });
    const hasEnvJson = () => fs.existsSync(ctrl) && fs.readdirSync(ctrl, { recursive: true }).some((f) => String(f).includes("env.json"));
    is(hasEnvJson(), false);
    await sess.cleanup();
    is(hasEnvJson(), false);
    const kept = { SSH_AUTH_SOCK: "/tmp/s.sock", DOCKER_HOST: "unix:///var/run/docker.sock", GOPATH: "/Users/ex/go", HTTPS_PROXY: "http://127.0.0.1:7890" };
    const safe = mcpEnv({
      sourceEnv: {
        PATH: "/opt/homebrew/bin:/usr/bin", HOME: "/Users/ex", ...kept,
        NPM_TOKEN: "n", STRIPE_SECRET_KEY: "s", AWS_SECRET_ACCESS_KEY: "a", KULO_AUTH_TOKEN: "k",
      },
      extraEnv: { MCP_CONFIGURED_TOKEN: "vault" },
    });
    mo(safe, { ...kept, MCP_CONFIGURED_TOKEN: "vault" });
    for (const k of ["NPM_TOKEN", "STRIPE_SECRET_KEY", "AWS_SECRET_ACCESS_KEY", "KULO_AUTH_TOKEN"]) is(safe[k], undefined);
  });
});

describe("C3 & P0-3: peer modes & hot-switch freeze", () => {
  it("negotiates peer modes & strips legacy executionMode", () => {
    const base = { name: "Remote", kind: "remote" as const, rootDir: "/tmp/r", arch: "arm64" };
    const legacy = mkEnv({ ...base, id: "r1", platform: "darwin", capabilities: CAP_SB });
    const modern = mkEnv({ ...base, id: "linux", platform: "linux", capabilities: ["fs", "bash", TRUSTED_CAP] });
    for (const [hubTrustMode, descriptor, exp] of [[TR, legacy, SB], [TR, modern, TR], [SB, modern, SB]] as const) {
      is(resolveMode({ hubTrustMode, descriptor, isLocal: false }), exp);
    }
    const hLeg = scopeHost({ action: "read_file", path: "/tmp/a", executionMode: TR } as never, SB, legacy.capabilities, false);
    const hMod = scopeHost({ action: "read_file", path: "/tmp/a" } as never, TR, modern.capabilities, false);
    const cLeg = scopeCu({ tool: "browser", action: "status", executionMode: TR } as never, SB, legacy.capabilities, false);
    eq(["executionMode" in hLeg, hMod.executionMode, "executionMode" in cLeg], [false, TR, false]);
    eq([envReady(modern, TR), envReady(modern, SB), envReady(modern, TR, { requireOsIsolation: true })], [true, false, false]);
  });

  it("freezes runEpoch 1 & 2 across global hot-switch", async () => {
    const [gate1, gate2] = [createGate(), createGate()];
    let [started1, started2, epoch2Calls] = [false, false, 0];
    const { dir, hub } = await openTrustHub({
      orchestrator: () => textTurn("ack"),
    });
    const coder = await saveFixtureMember(hub);
    installMockExternalWorker(hub, {
      kind: "opencode", confirmSelectedModel: true,
      onRun: async (x) => {
        if (x.req.prompt.includes("Run epoch 2")) {
          epoch2Calls += 1;
          started2 = true;
          await gate2.promise;
          await x.callHubTool(hub, "kulo_task_report", { state: "ready", summary: "epoch 2 ready" });
          x.finish("completed");
          return;
        }
        started1 = true;
        await gate1.promise;
        await x.callHubTool(hub, "kulo_task_report", { state: "ready", summary: "epoch 1 ready" });
        x.finish("completed");
      },
    });
    const { card } = await projDispatch(hub, j(dir, "proj"), { tag: "hot", memberId: coder.id });
    await waitFor(() => started1, 15_000);
    await setTrust(hub, SB);
    const mid1 = await stateOf(hub);
    eq([modeOf(hub), mid1?.tickets[card.id]?.status, mid1?.ticketExecutionModes?.[card.id]?.mode], [SB, "running", TR]);
    gate1.resolve();
    await waitStatus(hub, card.id, "ready", { timeoutMs: 15_000 });
    await setTrust(hub, TR);
    await hub.steerTicket({ commandId: "steer-ep-2", ticketId: card.id, text: "Run epoch 2" });
    await waitFor(() => started2, 15_000);
    await setTrust(hub, SB);
    const mid2 = await stateOf(hub);
    eq([mid2?.tickets[card.id]?.runEpoch, mid2?.ticketExecutionModes?.[card.id]], [2, { runEpoch: 2, mode: TR }]);
    gate2.resolve();
    await waitStatus(hub, card.id, "ready", { timeoutMs: 15_000 });
    is(epoch2Calls >= 1, true);
  });
});

describe("C4: stdin EOF cleanup & symlink block", () => {
  it("kills child on EOF & blocks stateDir symlinks", async () => {
    const ctrl = tmpDir();
    const pidFile = j(ctrl, "child.pid");
    const code = `require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 60000);`;
    const cmd = supCmd([process.execPath, "-e", code], ctrl, undefined, {
      childStdin: "null", envPolicy: { mode: TR, blockedEnvNames: [] },
    });
    const sup = spawn(cmd[0]!, cmd.slice(1), { stdio: ["pipe", "pipe", "pipe"] });
    onClean(() => {
      try { sup.kill("SIGKILL"); } catch {}
    });
    const childPid = await waitFor(() => {
      if (!fs.existsSync(pidFile)) return false;
      const n = Number(fs.readFileSync(pidFile, "utf8").trim());
      return Number.isInteger(n) && n > 0 ? n : false;
    }, 15_000);
    is(childPid > 0, true);
    const exited = new Promise<number | null>((r) => sup.once("exit", (c) => r(c)));
    sup.stdin.end();
    await exited;
    await waitFor(() => {
      try {
        process.kill(childPid, 0);
        return false;
      } catch {
        return true;
      }
    }, 15_000);
    let [linkPath, envReadBlocked, workerStageErr] = ["", false, ""];
    const { dir, stateDir, hub } = await openTrustHub({
      orchestrator: () => textTurn("ok"),
    });
    const coder = await saveFixtureMember(hub);
    installMockExternalWorker(hub, {
      kind: "opencode", confirmSelectedModel: true,
      onRun: async (x) => {
        if (process.platform === "darwin") {
          await setTrust(hub, SB);
          const env = hub.envManager.createWorkerExecutionEnv("local", x.req.cwd, {
            projectId: x.req.projectId, grantRevision: x.req.grantRevision,
          });
          const catRes = await env.exec(["/bin/cat", linkPath], undefined, ctx);
          envReadBlocked = (!catRes.ok || catRes.value.exitCode !== 0) && !JSON.stringify(catRes).includes("CORE-VAULT-SECRET");
        } else {
          envReadBlocked = true;
        }
        try {
          await x.callHubTool(hub, "kulo_task_report", { state: "ready", summary: "checked", files: [{ path: linkPath }] });
        } catch (err) {
          workerStageErr = err instanceof Error ? err.message : String(err);
          await x.callHubTool(hub, "kulo_task_report", { state: "ready", summary: "checked" });
        }
        x.finish("completed");
      },
    });
    const [coreTarget, projDir] = [j(stateDir, "credentials.json"), j(hub.config.localEnvRoot ?? j(dir, "ws"), "proj")];
    linkPath = j(projDir, "sneaky-link.json");
    writeJson(coreTarget, { synthetic: "CORE-VAULT-SECRET" });
    fs.mkdirSync(projDir, { recursive: true });
    fs.symlinkSync(coreTarget, linkPath);
    const { card } = await projDispatch(hub, projDir, { tag: "sym", memberId: coder.id });
    await waitStatus(hub, card.id, "ready", { timeoutMs: 20_000 });
    eq([
      envReadBlocked, workerStageErr.length > 0, workerStageErr.includes("CORE-VAULT-SECRET"),
    ], [true, true, false]);
  });
});

describe("C5: web_fetch, connections, MCP & redirects", () => {
  it("guards private URLs, metadata IPs & connection reads", async () => {
    for (const ip of ["169.254.169.254", "100.100.100.200", "metadata.google.internal"]) is(isMeta(ip), true);
    eq(["127.0.0.1", "192.168.1.50", "example.com"].map(isPrivHost), [true, true, false]);
    const local = await mockHttp({
      "*": { status: 200, headers: { "content-type": "text/html; charset=utf-8" }, body: "<html><body><p>Private LAN payload</p></body></html>" },
    });
    const cloudSpy = vi.fn(async () => new Response("never", { status: 500 }));
    const { hub, stateDir } = await openTrustHub();
    const search = new KuloSearch({
      harness: hub.harness, stateDir,
      credentials: new FileCredentialStore(j(stateDir, "credentials.json")), fetch: cloudSpy,
    });
    onClean(() => search.close());
    await search.configure({ name: "Exa", adapter: "exa", apiKey: "synthetic-exa" });
    const page = await search.fetch(`${local.origin}/status`, undefined, { allowPrivateNetwork: true });
    eq([page.content.includes("Private LAN payload"), cloudSpy.mock.calls.length], [true, 0]);
    await rej(search.fetch("http://100.100.100.200/latest/meta-data/", undefined, { allowPrivateNetwork: true }), /云元数据/);
    const connDir = tmpDir();
    const keyStore = new MemoryKeyStore();
    let mode: TrustMode = TR;
    const openConn = async () => {
      const c = new KuloConnections({
        stateDir: connDir, vault: new LocalConnectionVault({ stateDir: connDir, keyStore }),
        getExecutionTrustMode: () => mode,
      });
      await c.initialize();
      return c;
    };
    const saved = await (await openConn()).save({
      kind: "api-key", name: "LAN", url: LAN, authType: "bearer", secrets: { apiKey: "lan-secret" },
    });
    is(saved.url, `${LAN}/`);
    mode = SB;
    const c2 = await openConn();
    mo((await c2.snapshot()).connections, [{ url: `${LAN}/` }]);
    c2.grant("T-0001", 1, [saved.id]);
    await rej(
      c2.use("T-0001", 1, saved.id, { kind: "http", path: "/health", method: "GET" }),
      /HTTPS|内网|私网|受限|不可访问|阻止|隔离/,
    );
  });

  it("rejects invalidated MCP (409) & cross-origin redirects", async () => {
    const gate = createGate();
    const fakeClose = vi.fn(async () => {});
    const dir = tmpDir();
    const pool = new McpPool({
      vault: new LocalConnectionVault({ stateDir: dir, keyStore: new MemoryKeyStore() }),
      locks: new OAuthLocks(dir), getBinding: () => "stdio:echo", redact: (s) => s,
      onSecrets: noop, onAuthorizedChange: noop, onDiscoveryUpdated: noop,
      transportFactory: async () => {
        await gate.promise;
        let handler: ((msg: unknown) => void) | undefined;
        return {
          onMessage: (cb: (msg: unknown) => void) => ((handler = cb), () => (handler = undefined)),
          onClose: () => noop, onError: () => noop, start: async () => {}, close: fakeClose,
          send: async (msg: { id?: number; method?: string }) => {
            if (msg.method === "initialize" && msg.id !== undefined) {
              queueMicrotask(() => handler?.({
                jsonrpc: "2.0", id: msg.id,
                result: { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "f", version: "1" } },
              }));
            }
          },
        } as never;
      },
    });
    onClean(() => pool.close());
    const rec = {
      id: "mcp-race", name: "Race", kind: "mcp", mcpTransport: "stdio",
      mcpCommand: "echo", mcpArgs: ["hi"], revision: 1, status: "ready", createdAt: 1, updatedAt: 1,
    };
    const inFlight = pool.execute(rec as never, {}, "stdio:echo", { kind: "mcp", action: "list_tools", refresh: true });
    await pool.invalidateStdioConnections();
    gate.resolve();
    await rej(inFlight, { status: 409, code: "connection_conflict" });
    await waitFor(() => fakeClose.mock.calls.length > 0, 15_000);
    const API = "https://api.example";
    thr(() => safeRedir({
      status: 307, location: "https://other.example/hook", currentUrl: new URL(`${API}/v1/items`),
      initialOrigin: API, method: "POST", headers: new Headers({ authorization: "Bearer s" }), body: '{"data":1}',
    }), /跨站重定向/);
    const getRedir = safeRedir({
      status: 302, location: "https://cdn.example/file", currentUrl: new URL(`${API}/download`),
      initialOrigin: API, method: "GET", authHeaderName: "X-Api-Key",
      headers: new Headers({ authorization: "Bearer s", cookie: "sid=1", "x-api-key": "k", accept: "application/json" }),
    });
    eq(["authorization", "cookie", "x-api-key", "accept"].map((h) => getRedir.headers.get(h)), [null, null, null, "application/json"]);
    const second = await mockHttp({ "*": { status: 200, body: "second" } });
    const first = await mockHttp({
      "/cross-307": { status: 307, headers: { location: `${second.origin}/sink` } },
      "/meta-302": { status: 302, headers: { location: IMDS } },
      "*": { status: 200, body: "ok" },
    });
    const mcpFetch = createMcpFetch({ allowPrivateNetwork: true, allowPrivateHttp: true, allowSafeRedirects: true });
    await rej(mcpFetch(`${first.origin}/cross-307`, {
      method: "POST", body: '{"secret":"payload"}', headers: { "content-type": "application/json" },
    }), /跨站重定向/);
    is(second.requests.length, 0);
    await rej(mcpFetch(`${first.origin}/meta-302`, { method: "GET" }), /元数据/);
  });

  it("recovers McpOAuthRefreshLockManager queue cleanly after waiter timeout", async () => {
    const locks = new OAuthLocks(tmpDir());
    const gate = createGate();
    const holdA = locks.withLock("conn-timeout", async () => {
      await gate.promise;
      return "A";
    }, 5000);
    await expect(locks.withLock("conn-timeout", async () => "B", 30)).rejects.toThrow();
    gate.resolve();
    is(await holdA, "A");
    is(await locks.withLock("conn-timeout", async () => "C", 200), "C");
    is(await locks.withLock("conn-timeout", async () => "D", 200), "D");
  });
});

describe("C6: ComputerUse profile lock & recovery", () => {
  it("manages profile locking, recovery & autoConnect", async () => {
    const URL1 = "https://example.com";
    const rootDir = tmpDir();
    const calls: string[][] = [];
    const svc = makeCu(rootDir, calls, { title: "OK", url: URL1 });
    const br = (s: ComputerUseService, action: string, extra: Record<string, unknown> = {}) =>
      s.request({ tool: "browser", action, executionMode: TR, ...extra } as never);
    const open = async (sessionId: string) => {
      const r = await br(svc, "open", { sessionId, url: URL1, returnSnapshot: false });
      return r.ok ? (r as Extract<CuRes, { ok: true }>).data : undefined;
    };
    mo(await open("s1"), { mode: "managed", profile: "persistent" });
    has(calls.at(-1)!, "--profile");
    mo(await open("s2"), { mode: "managed", profile: "ephemeral" });
    noHas(calls.at(-1)!, "--profile");
    const logPath = j(rootDir, "browser-sessions.json");
    type Log = { version?: number; sessions: string[]; meta?: Record<string, { profileDir?: string; autoConnect?: boolean; mode?: string; profile?: string }> };
    const persisted = readJson<Log>(logPath);
    eq([persisted.version, persisted.sessions.includes("s1"), Boolean(persisted.meta?.s1?.profileDir)], [2, true, true]);
    await br(svc, "close", { sessionId: "s1" });
    mo(await open("s3"), { mode: "managed", profile: "persistent" });
    const crashLog = readJson<Log>(logPath);
    crashLog.sessions.push("s-auto");
    crashLog.meta = { ...(crashLog.meta ?? {}), "s-auto": { autoConnect: true } };
    writeJson(logPath, crashLog);
    const recCalls: string[][] = [];
    await br(makeCu(rootDir, recCalls, {}), "status");
    const closedArgs = (id: string) => recCalls.find((a) => a.includes(id) && a.includes("close"));
    has(closedArgs("s3"), "--profile");
    is(closedArgs("s-auto"), undefined);
  });
});

describe("Hydrogen P0/P1 Hardening Regressions", () => {
  it("P0-1/P0-2/P1-3: scoped release & legacy peer sandbox", async () => {
    const LEG = "legacy-peer";
    const root = tmpDir();
    const wsDir = j(root, "ws");
    fs.mkdirSync(wsDir, { recursive: true });
    const mgr = new EnvManager({ localRootDir: root, initialExecutionTrustMode: TR });
    await mgr.start();
    onClean(() => mgr.close());
    const mkW = (executionKey: string) => mgr.createWorkerExecutionEnv("local", wsDir, { executionMode: TR, executionKey });
    const [wA, wB] = [mkW("T-0001"), mkW("T-0002")];
    eq([(await wA.writeFile("a.txt", "alive-a", ctx)).ok, (await wB.writeFile("b.txt", "alive-b", ctx)).ok], [true, true]);
    const hostDir = j(root, ".kulo-env", "executions", "kulo-host-action-live-test");
    writeJson(j(hostDir, "owner.json"), {
      ownerPid: process.pid, workspaceDir: wsDir, temporaryDir: hostDir, cleanupModel: "process-group",
    });
    const rel = (executionKey: string) => mgr.releaseWorkerExecutionEnv("local", wsDir, { executionMode: TR, executionKey });
    eq([(await rel("T-0002")).cleanupPending, fs.existsSync(hostDir), await wA.readTextFile("a.txt", ctx)],
      [false, true, { ok: true, value: "alive-a" }]);
    mgr.setExecutionTrustMode(SB, 2);
    mgr.setExecutionTrustMode(TR, 3);
    eq([await wA.readTextFile("a.txt", ctx), (await rel("T-0001")).cleanupPending, fs.existsSync(hostDir)],
      [{ ok: true, value: "alive-a" }, false, true]);
    const legacy = mkEnv({
      id: LEG, name: "Legacy", kind: "remote", rootDir: "/tmp/legacy", platform: "darwin", arch: "arm64", capabilities: CAP_SB,
    });
    const getWs = vi.fn(() => null);
    const conns = new Map();
    const isLeg = (id: string) => (id === LEG ? legacy : undefined);
    const bCtx: BridgeCtx = {
      closed: false, localEnvId: "local", localConnection: null, localProjects: null, localStagedWorkspaces: null,
      bridgePort: 12345, bridgeSecret: "s", stdioRelayPath: "/tmp/r.mjs", workerEnvIds: [LEG],
      deviceTokens: new Map(), revokedProjects: new Set(), workerConnections: conns, retiredWorkerConnections: new Set(),
      cleanupTasks: new Set(), executionTrustMode: TR, isLocalEnv: (id) => id === "local", assertPiEnv: noop,
      getEnvDescriptor: isLeg, hasWsPeer: (id) => id === LEG, getWsPeerDescriptor: isLeg,
      getWsPeerConnection: getWs, getSshPeerConnection: () => null, getSandboxProtectedPaths: () => ["/tmp/p"],
      getCoreProtectedPaths: () => ["/tmp/c"], getBlockedEnvNames: () => [], abortRemoteStreams: () => false,
      requestRemoteCleanup: async () => ({ cleanupPending: false }),
    };
    bridgeEnv(bCtx, LEG, "/tmp/legacy");
    eq([getWs.mock.calls.length, conns.size], [0, 1]);
    const cached = [...conns.values()][0];
    mo(cached, { executionMode: SB, isOrchestrator: true });
    cached.connection.close();
  });

  it("P1-1..P2-5: static and policy invariants", async () => {
    const ps = fs.readFileSync(path.resolve(process.cwd(), "packages/env/native/windows-job-runner.ps1"), "utf8");
    const active = ps.split(/\r?\n/).filter((l) => !l.trimStart().startsWith("#")).join("\n");
    for (const pat of [/^\s*param\s*\(/m, /\[Parameter\(/, /\[CmdletBinding\(/]) is(pat.test(active), false);
    has(active, "$args[0]");
    for (const ip of ["fd00:0ec2:0:0:0:0:0:254", "fd00:ec2::254", "::ffff:a9fe:a9fe", "::ffff:6464:64c8"]) is(isMeta(ip), true);
    const server = await mockHttp({
      "/imds-v6-aws": { status: 302, headers: { location: "http://[::ffff:169.254.169.254]/latest/meta-data/" } },
      "/imds-v6-ali": { status: 302, headers: { location: "http://[::ffff:100.100.100.200]/latest/meta-data/" } },
      "*": { status: 200, headers: { "content-type": "text/html" }, body: "<html><body>ok</body></html>" },
    });
    const realExec = (cmd: readonly string[]) =>
      new Promise<{ exitCode: number; stdout: string; stderr: string }>((resolve) => {
        execFile(cmd[0]!, cmd.slice(1) as string[], { timeout: 20_000 }, (err, stdout, stderr) => {
          resolve({ exitCode: err ? 1 : 0, stdout: String(stdout), stderr: String(stderr) });
        });
      });
    for (const route of ["/imds-v6-aws", "/imds-v6-ali"]) {
      await rej(fetchViaEnv({ exec: realExec, url: `${server.origin}${route}` }), /云元数据/);
    }
    const gDir = tmpDir();
    const marker = j(gDir, "failover-trust-guard.json");
    writeJson(marker, { reason: "failover" });
    eq([hasGuard(gDir), fs.existsSync(marker)], [true, true]);
    clearGuard(gDir);
    is(hasGuard(gDir), false);
    for (const p of [
      "/Users/alice/.kulo/connection.json", "/Users/alice/.kulo-env/project-grants.json",
      "/Users/alice/kulo/.secure/vault", "/Users/alice/kulo/.kulo-state/kulo.sqlite",
    ]) is(isCorePath(p), true);
    is(isCorePath("/Users/alice/projects/app/devices.json"), false);
    for (const f of ["credentials.json", "connection-vault.json", "device-connections.json"]) is(isProtAcp(`/tmp/kulo-state/${f}`, false, "codex", TR), true);
    const execBase = freshExec(EXEC_CFG);
    const model = { baseUrl: "http://127.0.0.1/v1", apiMode: "openai-completions", defaultModel: "m", thinkingLevel: "off", customProviders: [] };
    const prev = (executionTrustMode: TrustMode) => ({
      presentation: { agentName: "Kulo", workbenchName: "Table" },
      executor: { ...execBase, executionTrustMode }, roles: {}, model, identityDirectory: "/tmp/id",
    });
    const baseDoc = {
      globalRevision: 3, revisions: { presentation: 2, executor: 2, roles: 1, model: 1, identity: 1 },
      presentation: { agentName: "Renamed", workbenchName: "Table" }, executor: { ...execBase, executionTrustMode: SB },
      roles: {}, model, identity: { directory: "/tmp/id", directoryRevision: 1 },
      snapshots: [
        { revision: 1, block: "executor", summary: "mode", at: 1, previousState: prev(TR) },
        { revision: 2, block: "presentation", summary: "name", at: 2, previousState: prev(SB) },
      ],
    };
    const noTrust = { allowTrustModeChange: false };
    thr(() => rollbackSnap(structuredClone(baseDoc) as never, 1, 3, noTrust), /主人设备控制台/);
    const cloned = structuredClone(baseDoc);
    rollbackSnap(cloned as never, 2, 3, noTrust);
    eq([cloned.presentation.agentName, cloned.executor.executionTrustMode], ["Kulo", SB]);
    const lanUrl = `${LAN}/status`;
    const cited = selectCitedSources(
      `见 [LAN](${lanUrl}) 与 [IMDS](${IMDS})。`,
      [{ id: "s1", title: "LAN", url: lanUrl }, { id: "s2", title: "IMDS", url: IMDS }],
    );
    eq(cited.map((s) => s.url), [lanUrl]);
  });

  it("P1-5: browser request_user completion wakes Main Chat", async () => {
    const [BR, LOGIN] = ["kulo_browser", "https://example.com/login"];
    let woke = false;
    const { hub } = await openTrustHub({
      hubInit: { orchestratorBrowserIdleMs: 10_000 },
      orchestrator: (tctx) => {
        if (allUserText(tctx).includes("已完成：login")) {
          woke = true;
          return textTurn("resumed");
        }
        const tools = collectContextTools(tctx);
        if (!tools.has(BR)) return toolTurn("tool_search", { query: BR, limit: 3 });
        const count = toolResults(tctx, BR).length;
        if (count === 0) return toolTurn(BR, { action: "open", url: LOGIN });
        if (count === 1) return toolTurn(BR, { action: "request_user", reason: "login" });
        return textTurn("waiting");
      },
    });
    const origDesc = hub.envManager.getEnvDescriptor.bind(hub.envManager);
    vi.spyOn(hub.envManager, "getEnvDescriptor").mockImplementation((id) => {
      const d = origDesc(id);
      return d ? { ...d, capabilities: [...new Set([...d.capabilities, "agent-browser"])] } : d;
    });
    vi.spyOn(hub.envManager, "requestComputerUse").mockImplementation(async (_e, req) => ({
      tool: req.tool, action: req.action, ...("sessionId" in req ? { sessionId: req.sessionId } : {}),
      platform: process.platform, ok: true, data: { title: "Login" },
    }) as CuRes);
    await sendAndWait(hub, "open login");
    const preview = (await hub.listComputerPreviews("root")).find((p) => p.tool === "browser" && p.interactive && p.userRequest?.reason === "login");
    is(Boolean(preview), true);
    eq(await hub.completeComputerUserRequest(preview!.id, "root"), { ok: true });
    await waitFor(() => woke, 15_000);
  });
});
