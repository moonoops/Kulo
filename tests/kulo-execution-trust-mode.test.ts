import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { Readable } from "node:stream";
import { execFile, spawn } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  TRUSTED_HOST_EXECUTION_CAPABILITY, isWorkerEnvReady, resolveEffectiveExecutionMode,
  type ComputerUseResult, type ExecutionTrustMode,
} from "@kulo/protocol";
import {
  ComputerUseService, EnvManager, TrustedLocalExecutionEnv,
  buildSafeMcpDiscoveryEnv, buildTrustedHostEnv, createTrustedWorkerSession, stripBlockedEnv,
} from "@kulo/env";
import {
  createBridgeExecutionEnv, scopeComputerUseForTarget, scopeHostActionForTarget,
  type BridgeExecutionContext,
} from "../packages/env/src/bridge-execution-env.js";
import { isProtectedAcpPath } from "../packages/env/src/external-agent-drivers.js";
import { supervisedCommand } from "../packages/env/src/worker-supervisor.js";
import {
  FileCredentialStore, KuloConnections, KuloSettingsDoc, KuloStateDoc,
  LocalConnectionVault, type KuloHubConfigOverrides,
} from "@kulo/hub";
import { clearFailoverTrustGuard, hasFailoverTrustGuard } from "../packages/hub/src/hub-kernel-ports.js";
import { handleSettingsProvidersRoutes } from "../packages/hub/src/http/settings-providers-routes.js";
import { McpConnectionPool } from "../packages/hub/src/mcp-connections.js";
import { createMcpFetch } from "../packages/hub/src/mcp-fetch.js";
import { McpOAuthRefreshLockManager } from "../packages/hub/src/mcp-oauth.js";
import {
  isCloudMetadataHostOrIp, isPrivateOrLoopbackHost, prepareSafeHttpRedirect,
} from "../packages/hub/src/net-policy.js";
import { isRemoteKuloCorePath } from "../packages/hub/src/orchestrator-coding-guard.js";
import { selectCitedSources } from "../packages/hub/src/search-sources.js";
import { KuloSearch } from "../packages/hub/src/search.js";
import {
  applyExecutorBlockUpdate, createFreshExecutorConfig, normalizeExecutorConfig, resolveRollbackExecutorConfig,
} from "../packages/hub/src/settings-executor.js";
import { rollbackSettingsToSnapshot } from "../packages/hub/src/settings.js";
import { fetchWebPageViaEnv } from "../packages/hub/src/web-content.js";
import { makeEnvDescriptor } from "./helpers/domain-fixtures.js";
import {
  allUserText, collectContextTools, createHubFixture, reportTurn,
  textTurn, toolResults, toolTurn, type HubFixture, type HubFixtureOptions,
} from "./helpers/hub-harness.js";
import { createMockHttpServer } from "./helpers/net-ws-harness.js";
import { registerCleanup, stubEnv, useTempDir, waitFor } from "./helpers/temp-env.js";

const ctx = BACKGROUND_CONTEXT;

afterEach(() => {
  vi.restoreAllMocks();
});

function fakeKeyStore() {
  let key: Buffer | null = null;
  return {
    getOrCreateKey: async () => (key ??= Buffer.alloc(32, 0x42)),
    readKey: async () => key,
    deleteKey: async () => { key = null; },
  };
}

async function openTrustHub(
  dir: string,
  options: Omit<HubFixtureOptions, "config"> & { config?: KuloHubConfigOverrides } = {},
) {
  const modelId = options.modelId ?? "trust-model";
  return createHubFixture({
    prefix: "kulo-trust-", modelId, enableLocalEnv: true, ...options,
    config: {
      stateDir: path.join(dir, "state"),
      identityDir: path.join(dir, "identity"),
      localEnvRoot: path.join(dir, "env"),
      model: { defaultProvider: "openai", defaultModel: modelId, thinkingLevel: "off", apiKey: "" },
      ...options.config,
    },
  });
}

async function dispatchProjectTicket(hub: HubFixture["hub"], dir: string, tag: string) {
  const projectDir = path.join(dir, "proj");
  fs.mkdirSync(projectDir, { recursive: true });
  const project = await hub.projects.create({
    commandId: `p-${tag}`, name: `Proj-${tag}`, deviceId: "local", workspaceDir: projectDir,
  });
  const card = await hub.dispatchTicket({
    commandId: `t-${tag}`, title: `Ticket ${tag}`, goal: `Goal ${tag}`,
    scope: "proj", role: "coder", projectId: project.id,
  });
  return { projectDir, card };
}

function makeCuService(rootDir: string, runner: (req: { args: string[]; input?: string }) => Promise<unknown>) {
  return new ComputerUseService({
    rootDir, platform: "darwin", browserEnabled: true,
    resolveBrowserExecutable: () => ({}),
    checkMacosChromeBackgroundTasks: async () => "allowed",
    runner: runner as never,
    getExecutionTrustMode: () => "trusted",
  });
}

describe("C1: Upgrade, migration, rollback, Owner gate, and failover guard", () => {
  it("handles fresh/legacy defaults, omitted fields, invalid enums, stricter rollback, and failover guard", async () => {
    const fresh = createFreshExecutorConfig({ maxConcurrentWorkers: 3, maxSubagentsPerTicket: 4, watchdogMinutes: 5 });
    expect(fresh.executionTrustMode).toBe("trusted");
    const legacy = normalizeExecutorConfig(
      { maxConcurrentWorkers: 6, maxSubagentsPerTicket: 4, paused: false, watchdogMinutes: 10 },
      3, 5, 4, 3, "sandboxed",
    );
    expect(legacy.executionTrustMode).toBe("sandboxed");
    const preserved = applyExecutorBlockUpdate(fresh, {
      maxConcurrentWorkers: 4, maxSubagentsPerTicket: 4, paused: false, watchdogMinutes: 5,
    });
    expect(preserved.next.executionTrustMode).toBe("trusted");
    expect(() => applyExecutorBlockUpdate(fresh, { ...fresh, executionTrustMode: "root_all" })).toThrow(/执行权限/);

    const legSnap = { maxConcurrentWorkers: 2, maxSubagentsPerTicket: 4, paused: false, watchdogMinutes: 5 };
    for (const mode of ["trusted", "sandboxed"] as const) {
      expect(resolveRollbackExecutorConfig(legSnap, { ...fresh, executionTrustMode: mode }).next.executionTrustMode).toBe("sandboxed");
    }

    const dir = useTempDir("kulo-c1-legacy-");
    const first = await openTrustHub(dir);
    expect(first.hub.getSettingsView().blocks.executor.value.executionTrustMode).toBe("trusted");
    await first.hub.harness.commit(async (tx) => {
      delete ((await tx.doc(KuloSettingsDoc)).executor as { executionTrustMode?: ExecutionTrustMode }).executionTrustMode;
    }, ctx);
    await first.close();
    expect((await openTrustHub(dir)).hub.getSettingsView().blocks.executor.value.executionTrustMode).toBe("sandboxed");

    const fDir = useTempDir("kulo-c1-failover-");
    const fHub = await openTrustHub(fDir);
    expect(fHub.hub.getSettingsView().blocks.executor.value.executionTrustMode).toBe("trusted");
    await fHub.close();
    const guardPath = path.join(fDir, "state", "failover-trust-guard.json");
    fs.writeFileSync(guardPath, JSON.stringify({ forceMode: "sandboxed", createdAt: Date.now() }));
    const promoted = await openTrustHub(fDir);
    expect(promoted.hub.getSettingsView().blocks.executor.value.executionTrustMode).toBe("sandboxed");
    expect(fs.existsSync(guardPath)).toBe(false);
  });

  it("rejects non-Owner and SSH principals on mode change or widening rollback (403) and invalid enum (400)", async () => {
    const dir = useTempDir("kulo-c1-owner-");
    const { hub, api } = await openTrustHub(dir, { http: true });
    const v1 = hub.getSettingsView();
    const down = await api!.post("/api/settings/executor", {
      expectedRevision: v1.blocks.executor.revision,
      value: { ...v1.blocks.executor.value, executionTrustMode: "sandboxed" },
    });
    expect(down.status).toBe(200);
    expect(hub.getSettingsView().blocks.executor.value.executionTrustMode).toBe("sandboxed");

    const v2 = hub.getSettingsView();
    const bad = await api!.post("/api/settings/executor", {
      expectedRevision: v2.blocks.executor.revision,
      value: { ...v2.blocks.executor.value, executionTrustMode: "invalid_mode" },
    });
    expect(bad.status).toBe(400);

    const callRoute = async (pathname: string, body: unknown, authority: Record<string, boolean>) => {
      const raw = JSON.stringify(body);
      const req = Readable.from([Buffer.from(raw)]) as unknown as http.IncomingMessage;
      req.method = "POST";
      req.url = pathname;
      req.headers = { "content-type": "application/json", "content-length": String(Buffer.byteLength(raw)) };
      let status = 200;
      const res = {
        writeHead(c: number) {
          status = c;
          return res;
        },
        end() {
          return res;
        },
        setHeader() {},
      } as unknown as http.ServerResponse;
      await handleSettingsProvidersRoutes({
        hub, req, res, pathname, authority: authority as never,
        readJsonBody: async () => body,
        sendJson: (r: http.ServerResponse, code: number) => {
          r.writeHead(code);
          r.end();
        },
      } as never);
      return status;
    };

    for (const auth of [
      { hasOwnerHubControl: false, isSshPrincipal: false },
      { hasOwnerHubControl: true, isSshPrincipal: true },
    ]) {
      const s = await callRoute("/api/settings/executor", {
        expectedRevision: v2.blocks.executor.revision,
        value: { ...v2.blocks.executor.value, executionTrustMode: "trusted" },
      }, auth);
      expect(s).toBe(403);
      await expect(callRoute("/api/settings/rollback", {
        toRevision: v2.history[0]!.revision, expectedGlobalRevision: v2.globalRevision,
      }, auth)).rejects.toMatchObject({ status: 403 });
    }
    expect(hub.getSettingsView().blocks.executor.value.executionTrustMode).toBe("sandboxed");
  });
});

describe("C2: Env stripping, inheritEnv:false, zero env.json, and safe Stdio MCP discovery env", () => {
  it("strips built-in/custom Hindsight vars, honors inheritEnv:false, leaves zero env.json, and filters MCP env", async () => {
    const trusted = buildTrustedHostEnv({
      sourceEnv: {
        PATH: "/usr/bin:/bin", HOME: "/Users/example", SSH_AUTH_SOCK: "/tmp/agent.sock",
        GH_TOKEN: "gh-user-token-kept-in-trusted", KULO_AUTH_TOKEN: "kulo-secret-token",
        KULO_HINDSIGHT_API_KEY: "kulo-hindsight-default",
        CUSTOM_ROUTER_SECRET: "r", CUSTOM_WORKER_SECRET: "w", CUSTOM_SHARED_SECRET: "s",
      },
      blockedEnvNames: ["CUSTOM_ROUTER_SECRET", "CUSTOM_WORKER_SECRET", "CUSTOM_SHARED_SECRET"],
      extraEnv: { CUSTOM_ROUTER_SECRET: "should-never-survive", USER_TOOL_FLAG: "1" },
    });
    expect(trusted).toMatchObject({
      SSH_AUTH_SOCK: "/tmp/agent.sock", GH_TOKEN: "gh-user-token-kept-in-trusted", USER_TOOL_FLAG: "1",
    });
    for (const k of ["KULO_AUTH_TOKEN", "KULO_HINDSIGHT_API_KEY", "CUSTOM_ROUTER_SECRET", "CUSTOM_WORKER_SECRET", "CUSTOM_SHARED_SECRET"]) {
      expect(trusted[k]).toBeUndefined();
    }
    expect(stripBlockedEnv({ custom_router_secret: "x", KEEP: "y" }, ["CUSTOM_ROUTER_SECRET"])).toEqual({ KEEP: "y" });

    const workDir = useTempDir("kulo-c2-inherit-");
    stubEnv({ SYNTHETIC_HOST_LEAK_CANARY: "must-not-leak-when-inherit-false" });
    const env = new TrustedLocalExecutionEnv({
      id: "trusted-test", cwd: workDir, blockedEnvNames: () => ["CUSTOM_ROUTER_SECRET"],
    });
    let captured = "";
    const script = "process.stdout.write(JSON.stringify({ canary: process.env.SYNTHETIC_HOST_LEAK_CANARY ?? null, custom: process.env.EXPLICIT_ONLY ?? null }))";
    const res = await env.exec(
      [process.execPath, "-e", script],
      { inheritEnv: false, env: { EXPLICIT_ONLY: "yes" }, onOutput: (c) => { captured += c; } },
      ctx,
    );
    expect(res.ok).toBe(true);
    expect(JSON.parse(captured)).toEqual({ canary: null, custom: "yes" });

    const controlRoot = useTempDir("kulo-c2-ctrl-");
    const session = createTrustedWorkerSession({
      workspaceDir: workDir, controlRoot, blockedEnvNames: ["CUSTOM_ROUTER_SECRET"],
    });
    const walk = (root: string): string[] => (
      fs.existsSync(root)
        ? fs.readdirSync(root, { withFileTypes: true }).flatMap((e) => {
          const full = path.join(root, e.name);
          return e.isDirectory() ? [full, ...walk(full)] : [full];
        })
        : []
    );
    expect(walk(controlRoot).some((f) => f.includes("env.json"))).toBe(false);
    await session.cleanup();
    expect(walk(controlRoot).some((f) => f.includes("env.json"))).toBe(false);

    const mcpEnv = buildSafeMcpDiscoveryEnv({
      sourceEnv: {
        PATH: "/opt/homebrew/bin:/usr/bin:/bin", HOME: "/Users/example",
        SSH_AUTH_SOCK: "/tmp/ssh.sock", DOCKER_HOST: "unix:///var/run/docker.sock",
        GOPATH: "/Users/example/go", HTTPS_PROXY: "http://127.0.0.1:7890",
        NPM_TOKEN: "npm_secret", STRIPE_SECRET_KEY: "sk_live_secret",
        AWS_SECRET_ACCESS_KEY: "aws_secret", KULO_AUTH_TOKEN: "kulo_internal",
      },
      extraEnv: { MCP_CONFIGURED_TOKEN: "explicit-from-vault" },
    });
    expect(mcpEnv).toMatchObject({
      SSH_AUTH_SOCK: "/tmp/ssh.sock", DOCKER_HOST: "unix:///var/run/docker.sock",
      GOPATH: "/Users/example/go", HTTPS_PROXY: "http://127.0.0.1:7890",
      MCP_CONFIGURED_TOKEN: "explicit-from-vault",
    });
    for (const k of ["NPM_TOKEN", "STRIPE_SECRET_KEY", "AWS_SECRET_ACCESS_KEY", "KULO_AUTH_TOKEN"]) {
      expect(mcpEnv[k]).toBeUndefined();
    }
  });
});

describe("C3: trusted-host-v1 negotiation, legacy peer fallback, and non-destructive hot switch", () => {
  it("negotiates peer execution modes, strips executionMode for legacy peers, and reports readiness", () => {
    const legacyPeer = makeEnvDescriptor({
      id: "remote-1", name: "Remote Mac", kind: "remote", rootDir: "/tmp/remote",
      platform: "darwin", arch: "arm64",
      capabilities: ["fs", "bash", "worker-isolation", "worker-isolation-macos"],
    });
    const modernPeer = makeEnvDescriptor({
      id: "linux-box", name: "Remote Mac", kind: "remote", rootDir: "/tmp/remote",
      platform: "linux", arch: "arm64",
      capabilities: ["fs", "bash", TRUSTED_HOST_EXECUTION_CAPABILITY],
    });
    expect(resolveEffectiveExecutionMode({ hubTrustMode: "trusted", descriptor: legacyPeer, isLocal: false })).toBe("sandboxed");
    expect(resolveEffectiveExecutionMode({ hubTrustMode: "trusted", descriptor: modernPeer, isLocal: false })).toBe("trusted");
    expect(resolveEffectiveExecutionMode({ hubTrustMode: "sandboxed", descriptor: modernPeer, isLocal: false })).toBe("sandboxed");

    const hostLeg = scopeHostActionForTarget(
      { action: "read_file", path: "/tmp/a", executionMode: "trusted" } as never,
      "sandboxed", legacyPeer.capabilities, false,
    );
    expect("executionMode" in hostLeg).toBe(false);
    const hostMod = scopeHostActionForTarget(
      { action: "read_file", path: "/tmp/a" } as never,
      "trusted", modernPeer.capabilities, false,
    );
    expect(hostMod.executionMode).toBe("trusted");
    const cuLeg = scopeComputerUseForTarget(
      { tool: "browser", action: "status", executionMode: "trusted" } as never,
      "sandboxed", legacyPeer.capabilities, false,
    );
    expect("executionMode" in cuLeg).toBe(false);

    expect(isWorkerEnvReady(modernPeer, "trusted")).toBe(true);
    expect(isWorkerEnvReady(modernPeer, "sandboxed")).toBe(false);
    expect(isWorkerEnvReady(modernPeer, "trusted", { requireOsIsolation: true })).toBe(false);
  });

  it("hot-switching executionTrustMode retires idle workers without killing active runEpoch", async () => {
    const dir = useTempDir("kulo-c3-hotswitch-");
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let started = false;
    const { hub } = await openTrustHub(dir, {
      orchestrator: () => textTurn("done"),
      worker: async () => {
        started = true;
        await gate;
        return reportTurn("completed under frozen trusted epoch");
      },
    });
    const { card } = await dispatchProjectTicket(hub, dir, "hot");
    await waitFor(() => started, 8_000);
    const v1 = hub.getSettingsView();
    await hub.updateSettingsBlock("executor", v1.blocks.executor.revision, { ...v1.blocks.executor.value, executionTrustMode: "sandboxed" }, ctx);
    expect(hub.getSettingsView().blocks.executor.value.executionTrustMode).toBe("sandboxed");
    const mid = await hub.harness.snapshot(KuloStateDoc, ctx);
    expect(mid?.tickets[card.id]?.status).toBe("running");
    expect(mid?.ticketExecutionModes?.[card.id]?.mode).toBe("trusted");
    release();
    await waitFor(async () => (await hub.harness.snapshot(KuloStateDoc, ctx))?.tickets[card.id]?.status === "ready", 8_000);
  });
});

describe("C4: childStdin:'null' EOF cleanup and symlink protection on core stateDir", () => {
  it("terminates child on parent stdin EOF and blocks trusted Worker symlink reads into core stateDir", async () => {
    const controlDir = useTempDir("kulo-c4-sup-");
    const pidFile = path.join(controlDir, "child.pid");
    const childCode = `require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 60000);`;
    const cmd = supervisedCommand([process.execPath, "-e", childCode], controlDir, undefined, {
      childStdin: "null", envPolicy: { mode: "trusted", blockedEnvNames: [] },
    });
    const sup = spawn(cmd[0]!, cmd.slice(1), { stdio: ["pipe", "pipe", "pipe"] });
    registerCleanup(() => { try { sup.kill("SIGKILL"); } catch {} });
    await waitFor(() => fs.existsSync(pidFile), 5_000);
    const childPid = Number(fs.readFileSync(pidFile, "utf8").trim());
    expect(childPid).toBeGreaterThan(0);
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
    }, 5_000);

    const dir = useTempDir("kulo-c4-symlink-");
    const linkPath = path.join(dir, "proj", "sneaky-link.json");
    let readResultText = "";
    let step = 0;
    const { hub } = await openTrustHub(dir, {
      orchestrator: () => textTurn("ok"),
      worker: (tctx) => {
        const res = toolResults(tctx);
        if (res.length > 0 && !readResultText) readResultText = JSON.stringify(res[0]);
        return step++ === 0 ? toolTurn("read", { path: linkPath }) : reportTurn("checked");
      },
    });
    const coreTarget = path.join(dir, "state", "credentials.json");
    fs.writeFileSync(coreTarget, JSON.stringify({ synthetic: "CORE-VAULT-SECRET" }));
    fs.mkdirSync(path.join(dir, "proj"), { recursive: true });
    fs.symlinkSync(coreTarget, linkPath);
    const { card } = await dispatchProjectTicket(hub, dir, "sym");
    await waitFor(async () => (await hub.harness.snapshot(KuloStateDoc, ctx))?.tickets[card.id]?.status === "ready", 10_000);
    expect(readResultText).toContain("Blocked access");
    expect(readResultText).not.toContain("CORE-VAULT-SECRET");
  });
});

describe("C5: Private web_fetch, connection read-decoupling, Stdio MCP race, and RFC 9110 redirects", () => {
  it("never routes private URLs to cloud Exa/Tavily, blocks metadata IPs, and keeps private http readable in sandboxed mode", async () => {
    for (const ip of ["169.254.169.254", "100.100.100.200", "metadata.google.internal"]) {
      expect(isCloudMetadataHostOrIp(ip)).toBe(true);
    }
    expect(isPrivateOrLoopbackHost("127.0.0.1")).toBe(true);
    expect(isPrivateOrLoopbackHost("192.168.1.50")).toBe(true);
    expect(isPrivateOrLoopbackHost("example.com")).toBe(false);

    const local = await createMockHttpServer({
      "*": {
        status: 200, headers: { "content-type": "text/html; charset=utf-8" },
        body: "<html><head><title>Local</title></head><body><p>Private LAN payload</p></body></html>",
      },
    });
    const cloudSpy = vi.fn(async () => new Response("never", { status: 500 }));
    const searchDir = useTempDir("kulo-c5-search-");
    const { hub } = await openTrustHub(searchDir);
    const search = new KuloSearch({
      harness: hub.harness,
      stateDir: path.join(searchDir, "state"),
      credentials: new FileCredentialStore(path.join(searchDir, "state", "credentials.json")),
      fetch: cloudSpy,
    });
    registerCleanup(() => search.close());
    await search.configure({ name: "Cloud Exa", adapter: "exa", apiKey: "synthetic-exa-key" });
    const page = await search.fetch(`${local.origin}/status`, undefined, { allowPrivateNetwork: true });
    expect(page.content).toContain("Private LAN payload");
    expect(cloudSpy).not.toHaveBeenCalled();
    await expect(
      search.fetch("http://100.100.100.200/latest/meta-data/", undefined, { allowPrivateNetwork: true }),
    ).rejects.toThrow(/云元数据/);

    const connDir = useTempDir("kulo-c5-conn-");
    const ks = fakeKeyStore();
    let mode: ExecutionTrustMode = "trusted";
    const openConn = async () => {
      const c = new KuloConnections({
        stateDir: connDir, vault: new LocalConnectionVault({ stateDir: connDir, keyStore: ks }),
        getExecutionTrustMode: () => mode,
      });
      await c.initialize();
      return c;
    };
    const c1 = await openConn();
    const saved = await c1.save({
      kind: "api-key", name: "LAN Service", url: "http://192.168.1.50:8080",
      authType: "bearer", secrets: { apiKey: "lan-secret-token" },
    });
    expect(saved.url).toBe("http://192.168.1.50:8080/");
    mode = "sandboxed";
    const c2 = await openConn();
    expect((await c2.snapshot()).connections).toMatchObject([{ url: "http://192.168.1.50:8080/" }]);
    c2.grant("T-0001", 1, [saved.id]);
    await expect(c2.use("T-0001", 1, saved.id, { kind: "http", path: "/health", method: "GET" }))
      .rejects.toThrow(/HTTPS|内网|私网|受限|不可访问|阻止|隔离/);
  });

  it("rejects invalidated in-flight stdio MCP (409) and enforces strict RFC 9110 cross-origin redirects", async () => {
    let releaseConnect!: () => void;
    const gate = new Promise<void>((r) => { releaseConnect = r; });
    const fakeClose = vi.fn(async () => {});
    const dir = useTempDir("kulo-c5-mcppool-");
    const pool = new McpConnectionPool({
      vault: new LocalConnectionVault({ stateDir: dir, keyStore: fakeKeyStore() }),
      locks: new McpOAuthRefreshLockManager(dir),
      getBinding: () => "stdio:echo",
      redact: (s) => s, onSecrets: () => {}, onAuthorizedChange: () => {}, onDiscoveryUpdated: () => {},
      transportFactory: async () => {
        await gate;
        let handler: ((msg: unknown) => void) | undefined;
        return {
          onMessage: (cb: (msg: unknown) => void) => {
            handler = cb;
            return () => {
              handler = undefined;
            };
          },
          onClose: () => () => {}, onError: () => () => {}, start: async () => {}, close: fakeClose,
          send: async (msg: { id?: number; method?: string }) => {
            if (msg.method === "initialize" && msg.id !== undefined) {
              queueMicrotask(() => handler?.({
                jsonrpc: "2.0", id: msg.id,
                result: { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "fake", version: "1.0" } },
              }));
            }
          },
        } as never;
      },
    });
    registerCleanup(() => pool.close());
    const rec = {
      id: "mcp-stdio-race", name: "Race MCP", kind: "mcp" as const, mcpTransport: "stdio" as const,
      mcpCommand: "echo", mcpArgs: ["hi"], revision: 1, status: "ready" as const, createdAt: 1, updatedAt: 1,
    };
    const inFlight = pool.execute(rec as never, {}, "stdio:echo", { kind: "mcp", action: "list_tools", refresh: true });
    await pool.invalidateStdioConnections();
    releaseConnect();
    await expect(inFlight).rejects.toMatchObject({ status: 409, code: "connection_conflict" });
    await waitFor(() => fakeClose.mock.calls.length > 0, 5_000);

    expect(() => prepareSafeHttpRedirect({
      status: 307, location: "https://other.example/hook",
      currentUrl: new URL("https://api.example/v1/items"), initialOrigin: "https://api.example",
      method: "POST", headers: new Headers({ authorization: "Bearer secret" }), body: '{"data":1}',
    })).toThrow(/跨站重定向/);

    const getRedir = prepareSafeHttpRedirect({
      status: 302, location: "https://cdn.example/file",
      currentUrl: new URL("https://api.example/download"), initialOrigin: "https://api.example",
      method: "GET", authHeaderName: "X-Api-Key",
      headers: new Headers({ authorization: "Bearer s", cookie: "sid=1", "x-api-key": "k", accept: "application/json" }),
    });
    expect(getRedir.headers.get("authorization")).toBeNull();
    expect(getRedir.headers.get("cookie")).toBeNull();
    expect(getRedir.headers.get("x-api-key")).toBeNull();
    expect(getRedir.headers.get("accept")).toBe("application/json");

    const second = await createMockHttpServer({ "*": { status: 200, body: "second" } });
    const first = await createMockHttpServer({
      "/cross-307": { status: 307, headers: { location: `${second.origin}/sink` } },
      "/meta-302": { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } },
      "*": { status: 200, body: "ok" },
    });
    const mcpFetch = createMcpFetch({ allowPrivateNetwork: true, allowPrivateHttp: true, allowSafeRedirects: true });
    await expect(mcpFetch(`${first.origin}/cross-307`, {
      method: "POST", body: '{"secret":"payload"}', headers: { "content-type": "application/json" },
    })).rejects.toThrow(/跨站重定向/);
    expect(second.requests).toHaveLength(0);
    await expect(mcpFetch(`${first.origin}/meta-302`, { method: "GET" })).rejects.toThrow(/元数据/);
  });
});

describe("C6: ComputerUseService persistent profile, ephemeral downgrade, recovery meta, and autoConnect", () => {
  it("manages persistent/ephemeral profile locking, crash recovery, and non-destructive autoConnect", async () => {
    const rootDir = useTempDir("kulo-c6-cu-");
    const calls: string[][] = [];
    const svc = makeCuService(rootDir, async (req) => {
      calls.push([...req.args]);
      return { success: true, data: { title: "OK", url: "https://example.com" } };
    });
    const open = (sessionId: string) => svc.request({
      tool: "browser", action: "open", sessionId, url: "https://example.com", executionMode: "trusted",
    });

    const o1 = await open("s1");
    expect(o1.ok && (o1 as Extract<ComputerUseResult, { ok: true }>).data).toMatchObject({ profileMode: "persistent" });
    expect(calls.at(-1)!).toContain("--profile");
    const o2 = await open("s2");
    expect(o2.ok && (o2 as Extract<ComputerUseResult, { ok: true }>).data).toMatchObject({ profileMode: "ephemeral" });
    expect(calls.at(-1)!).not.toContain("--profile");

    const logPath = path.join(rootDir, "browser-sessions.json");
    const persisted = JSON.parse(fs.readFileSync(logPath, "utf8")) as {
      sessions: string[]; meta?: Record<string, { profileDir?: string; autoConnect?: boolean }>;
    };
    expect(persisted.sessions).toContain("s1");
    expect(persisted.meta?.s1?.profileDir).toBeTruthy();

    await svc.request({ tool: "browser", action: "close", sessionId: "s1", executionMode: "trusted" });
    expect(((await open("s3")) as Extract<ComputerUseResult, { ok: true }>).data).toMatchObject({ profileMode: "persistent" });

    const crashLog = JSON.parse(fs.readFileSync(logPath, "utf8")) as typeof persisted;
    crashLog.sessions.push("s-auto");
    crashLog.meta = { ...(crashLog.meta ?? {}), "s-auto": { autoConnect: true } };
    fs.writeFileSync(logPath, JSON.stringify(crashLog));

    const recCalls: string[][] = [];
    const recovered = makeCuService(rootDir, async (req) => {
      recCalls.push([...req.args]);
      return { success: true, data: {} };
    });
    await recovered.request({ tool: "browser", action: "status", executionMode: "trusted" });
    const s3Close = recCalls.find((a) => a.includes("s3") && a.includes("close"));
    expect(s3Close).toContain("--profile");
    expect(recCalls.find((a) => a.includes("s-auto") && a.includes("close"))).toBeUndefined();
  });
});

describe("Hydrogen P0/P1 Hardening Regressions", () => {
  it("P0-1, P0-2, P1-3: scoped release preserves sibling Workers/receipts and legacy WS peers stay sandboxed", async () => {
    const root = useTempDir("kulo-p01-");
    const wsDir = path.join(root, "workspace");
    fs.mkdirSync(wsDir, { recursive: true });
    const manager = new EnvManager({ localRootDir: root, initialExecutionTrustMode: "trusted" });
    await manager.start();
    registerCleanup(() => manager.close());

    const wA = manager.createWorkerExecutionEnv("local", wsDir, { executionMode: "trusted", executionKey: "T-0001" });
    const wB = manager.createWorkerExecutionEnv("local", wsDir, { executionMode: "trusted", executionKey: "T-0002" });
    expect((await wA.writeFile("a.txt", "alive-a", ctx)).ok).toBe(true);
    expect((await wB.writeFile("b.txt", "alive-b", ctx)).ok).toBe(true);

    const hostDir = path.join(root, ".kulo-env", "executions", "kulo-host-action-live-test");
    fs.mkdirSync(hostDir, { recursive: true });
    fs.writeFileSync(path.join(hostDir, "owner.json"), JSON.stringify({
      ownerPid: process.pid, workspaceDir: wsDir, temporaryDir: hostDir, cleanupModel: "process-group",
    }));

    expect((await manager.releaseWorkerExecutionEnv("local", wsDir, { executionMode: "trusted", executionKey: "T-0002" })).cleanupPending).toBe(false);
    expect(fs.existsSync(hostDir)).toBe(true);
    expect(await wA.readTextFile("a.txt", ctx)).toEqual({ ok: true, value: "alive-a" });
    manager.setExecutionTrustMode("sandboxed", 2);
    manager.setExecutionTrustMode("trusted", 3);
    expect(await wA.readTextFile("a.txt", ctx)).toEqual({ ok: true, value: "alive-a" });
    expect((await manager.releaseWorkerExecutionEnv("local", wsDir, { executionMode: "trusted", executionKey: "T-0001" })).cleanupPending).toBe(false);
    expect(fs.existsSync(hostDir)).toBe(true);

    const legacyDesc = makeEnvDescriptor({
      id: "legacy-peer", name: "Legacy Peer", kind: "remote", rootDir: "/tmp/legacy",
      platform: "darwin", arch: "arm64", capabilities: ["fs", "bash", "worker-isolation", "worker-isolation-macos"],
    });
    const getWsPeerConnection = vi.fn(() => null);
    const workerConnections = new Map();
    const bridgeCtx: BridgeExecutionContext = {
      closed: false, localEnvId: "local", localConnection: null, localProjects: null, localStagedWorkspaces: null,
      bridgePort: 12345, bridgeSecret: "secret", stdioRelayPath: "/tmp/relay.mjs", workerEnvIds: ["legacy-peer"],
      deviceTokens: new Map(), revokedProjects: new Set(), workerConnections, retiredWorkerConnections: new Set(),
      cleanupTasks: new Set(), executionTrustMode: "trusted",
      isLocalEnv: (id) => id === "local", assertPiEnv: () => {},
      getEnvDescriptor: (id) => (id === "legacy-peer" ? legacyDesc : undefined),
      hasWsPeer: (id) => id === "legacy-peer",
      getWsPeerDescriptor: (id) => (id === "legacy-peer" ? legacyDesc : undefined),
      getWsPeerConnection, getSshPeerConnection: () => null,
      getSandboxProtectedPaths: () => ["/tmp/protected"], getCoreProtectedPaths: () => ["/tmp/core"],
      getBlockedEnvNames: () => [], abortRemoteStreams: () => false,
      requestRemoteCleanup: async () => ({ cleanupPending: false }),
    };
    createBridgeExecutionEnv(bridgeCtx, "legacy-peer", "/tmp/legacy");
    expect(getWsPeerConnection).not.toHaveBeenCalled();
    expect(workerConnections.size).toBe(1);
    const cached = [...workerConnections.values()][0];
    expect(cached).toMatchObject({ executionMode: "sandboxed", isOrchestrator: true });
    cached.connection.close();
  });

  it("P0-3: steering a ready ticket to runEpoch 2 re-freezes ticketExecutionModes and survives global hot-switch", async () => {
    const dir = useTempDir("kulo-p03-");
    let releaseEpoch2!: () => void;
    const epoch2Gate = new Promise<void>((r) => { releaseEpoch2 = r; });
    let epoch2Started = false;
    let calls = 0;

    const { hub } = await openTrustHub(dir, {
      modelId: "epoch-model",
      orchestrator: () => textTurn("ack"),
      worker: async (tctx) => {
        if (toolResults(tctx, "kulo_report").length > 0) return textTurn("ack");
        if (allUserText(tctx).includes("Run epoch 2")) {
          calls += 1;
          epoch2Started = true;
          await epoch2Gate;
          return reportTurn("epoch 2 ready");
        }
        return reportTurn("epoch 1 ready");
      },
    });
    const { card } = await dispatchProjectTicket(hub, dir, "ep");
    await waitFor(async () => (await hub.harness.snapshot(KuloStateDoc, ctx))?.tickets[card.id]?.status === "ready", 8_000);
    await hub.steerTicket({ commandId: "steer-ep-2", ticketId: card.id, text: "Run epoch 2" });
    await waitFor(() => epoch2Started, 8_000);

    const view = hub.getSettingsView();
    await hub.updateSettingsBlock("executor", view.blocks.executor.revision, { ...view.blocks.executor.value, executionTrustMode: "sandboxed" }, ctx);
    const snap = await hub.harness.snapshot(KuloStateDoc, ctx);
    expect(snap?.tickets[card.id]?.runEpoch).toBe(2);
    expect(snap?.ticketExecutionModes?.[card.id]).toEqual({ runEpoch: 2, mode: "trusted" });

    releaseEpoch2();
    await waitFor(async () => (await hub.harness.snapshot(KuloStateDoc, ctx))?.tickets[card.id]?.status === "ready", 8_000);
    expect(calls).toBeGreaterThanOrEqual(1);
  });

  it("P1-1, P1-2, P1-4, P1-6, P1-8, P2-1, P2-4, P2-5: static/policy hardening invariants", async () => {
    const ps = fs.readFileSync(path.resolve(process.cwd(), "packages/env/native/windows-job-runner.ps1"), "utf8");
    const active = ps.split(/\r?\n/).filter((l) => !l.trimStart().startsWith("#")).join("\n");
    expect(active).not.toMatch(/^\s*param\s*\(/m);
    expect(active).not.toMatch(/\[Parameter\(/);
    expect(active).not.toMatch(/\[CmdletBinding\(/);
    expect(active).toContain("$args[0]");

    for (const ip of ["fd00:0ec2:0:0:0:0:0:254", "fd00:ec2::254", "::ffff:a9fe:a9fe", "::ffff:6464:64c8"]) {
      expect(isCloudMetadataHostOrIp(ip)).toBe(true);
    }
    const server = await createMockHttpServer({
      "/imds-v6-aws": { status: 302, headers: { location: "http://[::ffff:169.254.169.254]/latest/meta-data/" } },
      "/imds-v6-ali": { status: 302, headers: { location: "http://[::ffff:100.100.100.200]/latest/meta-data/" } },
      "*": { status: 200, headers: { "content-type": "text/html" }, body: "<html><body>ok</body></html>" },
    });
    const realExec = (cmd: readonly string[]) =>
      new Promise<{ exitCode: number; stdout: string; stderr: string }>((resolve) => {
        execFile(cmd[0]!, cmd.slice(1) as string[], { timeout: 10_000 }, (err, stdout, stderr) => {
          resolve({ exitCode: err ? 1 : 0, stdout: String(stdout), stderr: String(stderr) });
        });
      });
    for (const route of ["/imds-v6-aws", "/imds-v6-ali"]) {
      await expect(fetchWebPageViaEnv({ exec: realExec, url: `${server.origin}${route}` })).rejects.toThrow(/云元数据/);
    }

    const gDir = useTempDir("kulo-p14-");
    const marker = path.join(gDir, "failover-trust-guard.json");
    fs.writeFileSync(marker, JSON.stringify({ reason: "failover" }));
    expect(hasFailoverTrustGuard(gDir)).toBe(true);
    expect(fs.existsSync(marker)).toBe(true);
    clearFailoverTrustGuard(gDir);
    expect(hasFailoverTrustGuard(gDir)).toBe(false);

    for (const p of [
      "/Users/alice/.kulo/connection.json", "/Users/alice/.kulo-env/project-grants.json",
      "/Users/alice/kulo/.secure/vault", "/Users/alice/kulo/.kulo-state/kulo.sqlite",
    ]) expect(isRemoteKuloCorePath(p)).toBe(true);
    expect(isRemoteKuloCorePath("/Users/alice/projects/app/devices.json")).toBe(false);
    expect(isProtectedAcpPath("/tmp/kulo-state/credentials.json", false, "codex", "trusted")).toBe(true);
    expect(isProtectedAcpPath("/tmp/kulo-state/connection-vault.json", false, "codex", "trusted")).toBe(true);

    const execBase = {
      maxConcurrentWorkers: 3, maxSubagentsPerTicket: 4, paused: false, watchdogMinutes: 5,
      completedTaskDisplayHours: 3, autoArchiveEnabled: true, autoArchiveDays: 7,
    };
    const modelBase = {
      baseUrl: "http://127.0.0.1/v1", apiMode: "openai-completions", defaultModel: "m",
      thinkingLevel: "off", customProviders: [],
    };
    const memBase = {
      enabled: false, endpoint: "http://127.0.0.1:9", endpoints: [], caCertPem: "",
      routerApiKeyEnv: "", workerApiKeyEnv: "", authFile: "", autoAttachTopLevelRouters: false,
      banks: { private: "p", shared: "s" },
    };
    const prevState = (executionTrustMode: ExecutionTrustMode) => ({
      presentation: { agentName: "Kulo", workbenchName: "Table" },
      executor: { ...execBase, executionTrustMode },
      roles: {}, model: modelBase, identityDirectory: "/tmp/id", memory: memBase,
    });
    const baseDoc = {
      globalRevision: 3,
      revisions: { presentation: 2, executor: 2, roles: 1, model: 1, identity: 1, memory: 1 },
      presentation: { agentName: "Renamed", workbenchName: "Table" },
      executor: { ...execBase, executionTrustMode: "sandboxed" as const },
      roles: {}, model: modelBase, identity: { directory: "/tmp/id", directoryRevision: 1 }, memory: memBase,
      snapshots: [
        { revision: 1, block: "executor", summary: "changed mode", at: 1, previousState: prevState("trusted") },
        { revision: 2, block: "presentation", summary: "renamed", at: 2, previousState: prevState("sandboxed") },
      ],
    };
    expect(() => rollbackSettingsToSnapshot(structuredClone(baseDoc) as never, 1, 3, undefined, { allowTrustModeChange: false })).toThrow(/主人设备控制台/);
    const cloned = structuredClone(baseDoc);
    expect(() => rollbackSettingsToSnapshot(cloned as never, 2, 3, undefined, { allowTrustModeChange: false })).not.toThrow();
    expect(cloned.presentation.agentName).toBe("Kulo");
    expect(cloned.executor.executionTrustMode).toBe("sandboxed");

    const cited = selectCitedSources(
      "内网状态见 [LAN Dashboard](http://192.168.1.50:8080/status) 与 [IMDS](http://169.254.169.254/latest/meta-data/)。",
      [
        { id: "s1", title: "LAN Dashboard", url: "http://192.168.1.50:8080/status" },
        { id: "s2", title: "IMDS", url: "http://169.254.169.254/latest/meta-data/" },
      ],
    );
    expect(cited.map((s) => s.url)).toEqual(["http://192.168.1.50:8080/status"]);
  });

  it("P1-5: resolving Main Chat browser handoff via Preview Modal HTTP path wakes Main Chat cleanly", async () => {
    const dir = useTempDir("kulo-p15-");
    let woke = false;
    const { hub } = await openTrustHub(dir, {
      modelId: "handoff-model",
      hubInit: { orchestratorBrowserIdleMs: 10_000 },
      orchestrator: (tctx) => {
        if (allUserText(tctx).includes("用户已完成人工接管操作")) {
          woke = true;
          return textTurn("已收到接管完成通知并继续操作。");
        }
        const tools = collectContextTools(tctx);
        if (!tools.has("kulo_browser") || !tools.has("kulo_computer_handoff")) {
          return toolTurn("tool_search", { query: "kulo_browser kulo_computer_handoff", limit: 3 });
        }
        if (toolResults(tctx, "kulo_browser").length === 0) {
          return toolTurn("kulo_browser", { action: "open", url: "https://example.com/login" });
        }
        if (toolResults(tctx, "kulo_computer_handoff").length === 0) {
          return toolTurn("kulo_computer_handoff", { target: "browser", reason: "请完成扫码登录", url: "https://example.com/login" });
        }
        return textTurn("请点击预览窗口完成登录。");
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
    }) as ComputerUseResult);

    await (await hub.sendUserMessage("帮我打开登录页")).wait(ctx);
    const preview = (await hub.listComputerPreviews("root")).find((p) => p.tool === "browser" && p.handoff?.interactive);
    expect(preview).toBeDefined();
    expect(await hub.resolveComputerHandoff(preview!.ticketId, "done", "已扫码", ctx)).toEqual({ ok: true, status: "done" });
    await waitFor(() => woke, 6_000);
  });
});
