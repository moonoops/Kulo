#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { KULO_VERSION, type DevicePeerConfig } from "@kulo/protocol";
import type {
  DevicePeerRuntime,
  DeviceRoleTransitions,
  HostAppChannel,
  LocalInstanceOwner,
  PublicIngressManager,
} from "@kulo/env";
import type { KuloHub, KuloHubServer } from "@kulo/hub";

function loadDotEnv(envFilePath = path.resolve(process.cwd(), ".env")): void {
  if (!fs.existsSync(envFilePath)) return;
  const content = fs.readFileSync(envFilePath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

function resolveHubStateDir(override?: string): string {
  return path.resolve(override ?? process.env.KULO_STATE_DIR ?? path.join(process.cwd(), ".kulo-state"));
}

function resolveOptionalWebDistDir(): string | undefined {
  const candidate = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../web/dist");
  return fs.existsSync(path.join(candidate, "index.html")) ? candidate : undefined;
}

function getFlag(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx !== -1 && idx + 1 < args.length) {
    return args[idx + 1];
  }
  const prefixed = args.find((a) => a.startsWith(`${flag}=`));
  if (prefixed) return prefixed.slice(flag.length + 1);
  return undefined;
}

function hasFlag(args: string[], flag: string): boolean {
  return args.includes(flag);
}

function printHelp(): void {
  console.log(`
Kulo v${KULO_VERSION} — Low-attention SuperAgent built on Pi Durable + Pi Env

用法:
  kulo [dev] [--port 7788] [--no-tui] [--standalone]
      已配对设备默认连接原主脑；单机启动本机 Hub 与 Pi Env

  kulo join --hub <主脑地址> --invite <配对凭证> [--spki <SHA-256 指纹>] [--root ~/Kulo] [--no-open]
      加入主脑并保存连接，后续启动自动进入同一套对话和任务

  kulo open [--no-open]
      启动 Kulo 并打开 Web 控制台

  kulo host [--data-dir <数据目录>] [--port <端口>] [--host 127.0.0.1] [--channel release|dev] [--no-local-env]
      启动无头常驻主/备宿主机服务（与桌面端共享标准数据目录，支持角色自动热切换）

  kulo hub [--host 0.0.0.0] [--port 7788] [--state-dir ./.kulo-state] [--no-local-env]
      独立启动常驻大脑中枢服务（管理 Pi Durable SQLite 与调度池）

  kulo env --connect ws://127.0.0.1:7788/ws/env --id <env-id> [--root ./workspace] [--token <node-token>]
      在任意电脑/服务器上启动 Pi Env 执行守护进程并反向注册至 Hub

  kulo chat [--url ws://127.0.0.1:7788/ws/client] [--token <token>] [--spki <SHA-256 指纹>]
      启动终端准全双工客户端连接运行中的 Hub

  kulo --version
      查看当前版本号
`);
}

function openBrowser(url: string): Promise<void> {
  const [command, args] = process.platform === "darwin"
    ? ["open", [url]] as const
    : process.platform === "win32"
      ? ["rundll32.exe", ["url.dll,FileProtocolHandler", url]] as const
      : ["xdg-open", [url]] as const;
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], { stdio: "ignore" });
    child.once("error", reject);
    child.once("close", (code) => code === 0 ? resolve() : reject(new Error("系统浏览器启动失败。")));
  });
}

async function openHubConsole(url: URL): Promise<void> {
  try { await openBrowser(url.toString()); }
  catch { console.error(`无法自动打开浏览器，请访问 Web 控制台：${url.origin}`); }
}

function registerDeviceShutdown(close: () => Promise<void>): () => void {
  const shutdown = () => {
    void close().catch(() => {
      console.error("Kulo 设备客户端关闭失败。");
      process.exitCode = 1;
    });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  return () => {
    process.removeListener("SIGINT", shutdown);
    process.removeListener("SIGTERM", shutdown);
  };
}

interface CliRuntimeResources {
  owner?: LocalInstanceOwner;
  publicIngress?: PublicIngressManager;
}

async function main(runtime: CliRuntimeResources): Promise<void> {
  const [, , subcommand = "dev", ...rest] = process.argv;

  if (subcommand === "-v" || subcommand === "--version" || subcommand === "version") {
    console.log(`kulo v${KULO_VERSION}`);
    return;
  }

  if (subcommand === "-h" || subcommand === "--help" || subcommand === "help") {
    printHelp();
    return;
  }

  if (subcommand === "host") {
    const portRaw = getFlag(rest, "--port");
    const port = portRaw !== undefined ? Number.parseInt(portRaw, 10) : undefined;
    const channelRaw = getFlag(rest, "--channel");
    const channel: HostAppChannel = channelRaw === "dev" ? "dev" : "release";
    const { startHeadlessHost } = await import("./headless-host.js");
    const handle = await startHeadlessHost({
      dataDir: getFlag(rest, "--data-dir"),
      channel,
      host: getFlag(rest, "--host"),
      ...(port !== undefined && Number.isInteger(port) ? { port } : {}),
      webDistDir: getFlag(rest, "--web-dir") ?? resolveOptionalWebDistDir(),
      noLocalEnv: hasFlag(rest, "--no-local-env"),
    });
    const shutdown = () => {
      void handle.close().then(
        () => process.exit(0),
        () => process.exit(1),
      );
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
    return;
  }

  if (subcommand === "hub" || subcommand === "dev" || subcommand === "open" || subcommand === "join") {
    loadDotEnv();
    const cliWebDistDir = resolveOptionalWebDistDir();
    const host = getFlag(rest, "--host");
    const portStr = getFlag(rest, "--port");
    const stateDir = getFlag(rest, "--state-dir");
    const directory = resolveHubStateDir(stateDir);
    const {
      activateStagedPeer, claimKuloRuntime, DeviceRoleTransitions: DeviceRoleTransitionsCtor, discoverDevicePeer,
      discoverKuloRuntime, getPeerConfigPath, normalizePeerHubUrl, PublicIngressManager: PublicIngressManagerCtor,
      readExistingHostRuntimeToken, readPeerConfig, stageDevicePeer, startDevicePeer,
    } = await import("@kulo/env");
    let localToken = process.env.KULO_AUTH_TOKEN?.trim() || readExistingHostRuntimeToken(path.join(directory, "runtime-token")) || undefined;
    const current = subcommand === "open" || subcommand === "join" ? await discoverKuloRuntime(directory, localToken) : undefined;
    if (subcommand === "open" && current) {
      console.log(`Kulo 已在运行，Web 控制台：${current.url.origin}`);
      if (!hasFlag(rest, "--no-open")) await openHubConsole(current.url);
      return;
    }

    const { cliJoinInput, confirmRunningPeer, findRunningDevicePeer, joinRunningHub, runJoinedDeviceCommand } = await import("./device-launch.js");
    let hubModPromise: Promise<typeof import("@kulo/hub")> | undefined;
    const loadHub = () => (hubModPromise ??= import("@kulo/hub"));
    const peerConfigPath = getPeerConfigPath();
    let clusterContextPromise: Promise<{
      hubMod: typeof import("@kulo/hub");
      clusterPaths: ReturnType<typeof import("@kulo/hub")["resolveClusterPaths"]>;
      clusterProtectedPaths: string[];
    }> | undefined;
    const getClusterContext = () => (clusterContextPromise ??= (async () => {
      const hubMod = await loadHub();
      const clusterPaths = hubMod.resolveClusterPaths(path.dirname(directory), {
        hubStateDir: directory,
        peerConfigPath,
      });
      return {
        hubMod,
        clusterPaths,
        clusterProtectedPaths: hubMod.getClusterProtectedPaths(clusterPaths),
      };
    })());
    const claimRuntime = () => runtime.owner ??= claimKuloRuntime(directory);
    let clusterRecovered = false;
    const ensureClusterRecovered = async () => {
      const context = await getClusterContext();
      if (clusterRecovered) return context;
      claimRuntime();
      await context.hubMod.recoverInterruptedClusterTransition(context.clusterPaths);
      clusterRecovered = true;
      return context;
    };
    const noLocalEnv = hasFlag(rest, "--no-local-env");
    const noTui = subcommand !== "dev" || hasFlag(rest, "--no-tui") || !process.stdin.isTTY;
    const allowRoleSwitch = subcommand !== "hub" && noTui;
    const publicIngress = runtime.publicIngress = new PublicIngressManagerCtor({ stateDir: directory });

    let activeHub: KuloHub | undefined;
    let activeServer: KuloHubServer | undefined;
    let activePeer: DevicePeerRuntime | undefined;
    let boundPort = portStr ? Number.parseInt(portStr, 10) : undefined;
    let roles: DeviceRoleTransitions;

    const startCliHub = async (): Promise<{ hub: KuloHub; server: KuloHubServer }> => {
      const { hubMod, clusterPaths, clusterProtectedPaths } = await ensureClusterRecovered();
      if (activePeer) {
        await activePeer.close();
        activePeer = undefined;
      }
      if (activeServer) { await activeServer.close(); activeServer = undefined; }
      if (activeHub) { await activeHub.close(); activeHub = undefined; }
      const nextHub = await hubMod.KuloHub.open({
        config: {
          ...(host ? { host } : {}),
          ...(boundPort !== undefined ? { port: boundPort } : {}),
          ...(stateDir ? { stateDir: path.resolve(stateDir) } : {}),
          ...(localToken ? { authToken: localToken } : {}),
          enableLocalEnv: !noLocalEnv,
          extraProtectedPaths: clusterProtectedPaths,
        },
      });
      activeHub = nextHub;
      localToken = nextHub.config.authToken ?? localToken;
      let nextServer: KuloHubServer;
      try {
        nextServer = await hubMod.startKuloHubServer(nextHub, {
          runtimeOwner: runtime.owner,
          publicIngress,
          ...(boundPort !== undefined ? { port: boundPort } : {}),
          ...(allowRoleSwitch ? { roleTransitions: roles } : {}),
          clusterPaths,
        });
      } catch (error) {
        await nextHub.close();
        activeHub = undefined;
        throw error;
      }
      activeServer = nextServer;
      boundPort = nextServer.port;
      return { hub: nextHub, server: nextServer };
    };

    const startCliPeer = async (config: DevicePeerConfig): Promise<DevicePeerRuntime> => {
      if (!config.publicAccess?.enabled || config.publicAccess.allowRelay === false) await publicIngress.stop();
      const { hubMod, clusterPaths, clusterProtectedPaths } = await ensureClusterRecovered();
      if (activePeer) { await activePeer.close(); activePeer = undefined; }
      if (activeServer) { await activeServer.close(); activeServer = undefined; }
      if (activeHub) { await activeHub.close(); activeHub = undefined; }
      activePeer = await startDevicePeer(config, {
        runtimeOwner: runtime.owner,
        publicIngress,
        port: boundPort, authToken: localToken,
        webDistDir: cliWebDistDir,
        protectedPaths: [directory, ...clusterProtectedPaths],
        standbyHost: hubMod.createStandbyHostBridge({ paths: clusterPaths }),
        ...(allowRoleSwitch ? { roleTransitions: roles } : {}),
        onLog: (message) => console.log(message),
      });
      boundPort = activePeer.port;
      return activePeer;
    };
    let closingRuntime: Promise<void> | undefined;
    const closeRuntime = () => closingRuntime ??= (async () => {
      await roles.settled();
      const failures: unknown[] = [];
      for (const service of [activePeer, activeServer, activeHub]) {
        try { await service?.close(); } catch (error) { failures.push(error); }
      }
      try { await publicIngress.stop(); } catch (error) { failures.push(error); }
      runtime.owner?.close();
      if (failures.length) throw new AggregateError(failures, "未能完整关闭 Kulo。");
    })();
    roles = new DeviceRoleTransitionsCtor({ startHub: startCliHub, startPeer: startCliPeer,
      onRecoveryFailure: (error) => { console.error(error.message); process.exitCode = 1; },
    });
    if (subcommand === "join") {
      const input = cliJoinInput(rest, readPeerConfig());
      if (input.spkiSHA256 === undefined && current?.status.role === "joined" && current.status.hubUrl === normalizePeerHubUrl(input.hubUrl)) {
        await confirmRunningPeer(async () => {
          const next = await discoverKuloRuntime(directory, localToken);
          return next?.status.role === "joined" && next.status.hubUrl === current.status.hubUrl ? next : undefined;
        });
        console.log(`设备已连通该主机。Web 控制台：${current.url.origin}`);
        if (!hasFlag(rest, "--no-open")) await openHubConsole(current.url);
        return;
      }
      const existing = current?.url ?? await (await loadHub()).findRunningHub(directory, localToken);
      if (existing) {
        const root = getFlag(rest, "--root");
        const confirmed = await joinRunningHub(async () => (await discoverKuloRuntime(directory, localToken))?.url ?? await (await loadHub()).findRunningHub(directory, localToken),
          { ...input, rootDir: root && (root.startsWith("~") ? root : path.resolve(root)) }, async (message) => {
          if (!process.stdin.isTTY) return false;
          const { createInterface } = await import("node:readline/promises");
          const prompt = createInterface({ input: process.stdin, output: process.stdout });
          try { return /^(y|yes|是)$/i.test((await prompt.question(`${message} 继续接入？[y/N] `)).trim()); }
          finally { prompt.close(); }
        });
        console.log(`已接入主机。Web 控制台：${confirmed.origin}`);
        if (!hasFlag(rest, "--no-open")) await openHubConsole(confirmed);
        if (process.stdin.isTTY && !hasFlag(rest, "--no-tui")) {
          const ws = new URL("/ws/client", confirmed);
          ws.protocol = ws.protocol === "https:" ? "wss:" : "ws:";
          const { runTuiChatClient } = await import("./tui-chat.js");
          await runTuiChatClient({ wsUrl: ws.toString(), authToken: confirmed.searchParams.get("token") ?? undefined });
        }
        return;
      }
    }
    const joined = await runJoinedDeviceCommand(subcommand, rest, Boolean(process.stdin.isTTY), {
      readConfig: () => readPeerConfig(), stage: (...args) => { claimRuntime(); return stageDevicePeer(...args); }, activate: activateStagedPeer,
      confirmRunning: (config) => confirmRunningPeer(() => discoverDevicePeer(config, localToken)),
      findRunning: async (config, port) => {
        const found = await findRunningDevicePeer(config, port, localToken);
        if (found?.authToken) localToken = found.authToken;
        else if (found?.omitLocalToken) localToken = undefined;
        return found;
      },
      start: async (config, port) => {
        boundPort = port;
        const peer = await startCliPeer(config);
        localToken = peer.authToken;
        return { url: peer.url, ready: peer.ready, close: closeRuntime };
      },
      runTui: async (options) => (await import("./tui-chat.js")).runTuiChatClient({ ...options, authToken: localToken }),
      openBrowser: async (url) => {
        const entry = new URL(url);
        if (localToken) entry.searchParams.set("token", localToken);
        await openBrowser(entry.toString());
      },
      registerShutdown: registerDeviceShutdown, log: (message) => console.log(message),
    });
    if (joined) {
      if (!activePeer && !activeHub) runtime.owner?.close();
      return;
    }
    const { hubMod, clusterPaths } = await ensureClusterRecovered();
    const fence = await hubMod.runPreStartFence(clusterPaths, { defaultRootDir: process.cwd() });
    if (fence.action === "start_peer") {
      const peer = await startCliPeer(fence.peerConfig);
      localToken = peer.authToken;
      registerDeviceShutdown(closeRuntime);
      console.log(`已检测到更新的主机（${fence.activePrimaryUrl}），本机自动切为备用主机同步。Web 控制台：${peer.url}`);
      if (subcommand === "open" && !hasFlag(rest, "--no-open")) {
        const browserUrl = new URL(peer.url);
        if (localToken) browserUrl.searchParams.set("token", localToken);
        await openHubConsole(browserUrl);
      }
      return;
    }
    const { hub, server } = await startCliHub();

    const shutdown = async () => {
      console.log("\n正在安全保存状态并关闭 Kulo...");
      await closeRuntime();
      process.exit(0);
    };

    process.once("SIGINT", () => void shutdown());
    process.once("SIGTERM", () => void shutdown());

    console.log(`\x1b[32m✓ Kulo Hub v${KULO_VERSION} 已启动\x1b[0m`);
    console.log(`  • Web 控制台 : \x1b[36m${subcommand === "open" ? server.localUrl : server.url}\x1b[0m`);
    console.log(`  • Client WS  : ${server.clientWsUrl}`);
    console.log(`  • Env 接入点 : ${server.envWsUrl}`);
    console.log(`  • 默认模型   : ${hub.config.model.defaultModel} (${hub.config.model.baseUrl})`);
    console.log(`  • 状态目录   : ${hub.config.stateDir}`);

    if (!hub.config.model.apiKey) {
      console.log(
        `  \x1b[33m! 提示: 当前未检测到 KULO_API_KEY / OPENAI_API_KEY，请在 .env 中配置后再发起模型对话。\x1b[0m`,
      );
    }

    if (subcommand === "open" && !hasFlag(rest, "--no-open")) {
      const browserUrl = new URL(server.localUrl);
      if (hub.config.authToken) browserUrl.searchParams.set("token", hub.config.authToken);
      await openHubConsole(browserUrl);
    }

    if (!noTui) {
      const { runTuiChatClient } = await import("./tui-chat.js");
      await runTuiChatClient({
        wsUrl: server.clientWsUrl,
        authToken: hub.config.authToken,
        onExit: closeRuntime,
      });
    }
    return;
  }

  if (subcommand === "env") {
    loadDotEnv();
    const connectUrl =
      getFlag(rest, "--connect") ??
      process.env.KULO_HUB_WS_URL ??
      "ws://127.0.0.1:7788/ws/env";
    const envId =
      getFlag(rest, "--id") ??
      getFlag(rest, "--name") ??
      os.hostname().toLowerCase().replace(/[^a-z0-9-]/g, "-");
    const displayName = getFlag(rest, "--name") ?? `${envId} (${os.hostname()})`;
    const rootDir = path.resolve(
      getFlag(rest, "--root") ?? path.join(process.cwd(), ".kulo-env-workspace"),
    );
    const authToken = getFlag(rest, "--token") ?? process.env.KULO_ENV_TOKEN;
    if (!authToken?.trim()) throw new Error("Env registration requires KULO_ENV_TOKEN or --token with a node-specific credential.");

    const { KuloEnvAgent } = await import("@kulo/env");
    const agent = new KuloEnvAgent({
      hubUrl: connectUrl,
      envId,
      name: displayName,
      rootDir,
      authToken,
      onLog: (msg) => console.log(`[kulo-env:${envId}] ${msg}`),
    });

    const shutdown = async () => {
      console.log("\n正在断开并关闭 kulo-env...");
      await agent.stop();
      process.exit(0);
    };
    process.once("SIGINT", () => void shutdown());
    process.once("SIGTERM", () => void shutdown());

    await agent.start();
    console.log(
      `\x1b[32m✓ kulo-env '${envId}' 已就绪并保持在线\x1b[0m (工作根目录: ${rootDir})`,
    );
    return;
  }

  if (subcommand === "chat") {
    loadDotEnv();
    const [{ readPeerConfig }, { resolveChatConnection }, { runTuiChatClient }] = await Promise.all([
      import("@kulo/env"),
      import("./device-launch.js"),
      import("./tui-chat.js"),
    ]);
    await runTuiChatClient(resolveChatConnection(rest, process.env, () => readPeerConfig()));
    return;
  }

  console.error(`未知子命令: ${subcommand}`);
  printHelp();
  process.exit(1);
}

async function launch(): Promise<void> {
  for (;;) {
    const runtime: CliRuntimeResources = {};
    try { return await main(runtime); }
    catch (error) {
      try { await runtime.publicIngress?.stop(); } finally { runtime.owner?.close(); }
      const subcommand = process.argv[2] ?? "";
      if (subcommand === "open" || subcommand === "join") {
        const { LocalInstanceInUseError, readExistingHostRuntimeToken } = await import("@kulo/env");
        if (error instanceof LocalInstanceInUseError) continue;
        if (subcommand === "open" && error instanceof Error && "stateDir" in error && typeof (error as { stateDir?: unknown }).stateDir === "string") {
          const { HubStateInUseError, findRunningHub } = await import("@kulo/hub");
          if (error instanceof HubStateInUseError) {
            const fallbackToken = process.env.KULO_AUTH_TOKEN?.trim() || readExistingHostRuntimeToken(path.join(error.stateDir, "runtime-token"));
            const url = await findRunningHub(error.stateDir, fallbackToken);
            if (!url) continue;
            console.log(`Kulo 已在运行，Web 控制台：${url.origin}`);
            if (!hasFlag(process.argv.slice(3), "--no-open")) await openHubConsole(url);
            return;
          }
        }
      }
      throw error;
    }
  }
}

launch().catch((err) => {
  let message = err instanceof Error ? err.message : "未知启动错误";
  for (const flag of ["--invite", "--token"]) {
    const credential = getFlag(process.argv, flag);
    if (credential) message = message.replaceAll(credential, "[已隐藏]");
  }
  console.error("Kulo 启动失败:", message);
  process.exit(1);
});
