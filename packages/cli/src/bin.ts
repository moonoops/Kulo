#!/usr/bin/env node
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { KULO_VERSION } from "@kulo/protocol";
import type { TuiChatOptions } from "./tui-chat.js";
import { createHostController, loadDotEnv, onSignal, parseCliArgs, resolveWebDistDir, runHeadlessHostCli } from "./headless-host.js";

const STR_FLAGS = ["host", "port", "state-dir", "key-file", "root", "connect", "id", "name", "token", "invite"] as const;
const BOOL_FLAGS = ["no-open", "no-tui", "no-local-env"] as const;
const HELP = `Kulo v${KULO_VERSION} — SuperAgent on Pi Durable + Pi Env
用法: kulo [dev|open|join|host|hub|env|chat|update|--version] [options]
  dev [--port 7788] [--no-tui] [--standalone] | open [--no-open]
  join --hub <url> --invite <token> [--spki <sha256>] [--root ~/Kulo] [--no-open]
  host [--data-dir <dir>] [--port <p>] [--host 127.0.0.1] [--no-local-env] [--key-file <file>]
  hub [--host 0.0.0.0] [--port 7788] [--state-dir ./.kulo-state] [--no-local-env] [--key-file <file>]
  env --connect ws://127.0.0.1:7788/ws/env --id <id> [--root ./workspace] [--token <token>]
  chat [--url ws://127.0.0.1:7788/ws/client] [--token <token>] [--spki <sha256>]
  update [--check] [--yes] [--feed <url>]`;

function openBrowser(url: string | URL, token?: string): Promise<void> {
  const entry = new URL(url);
  if (token) entry.searchParams.set("token", token);
  const t = entry.toString();
  const [cmd, args] = process.platform === "darwin"
    ? ["open", [t]]
    : process.platform === "win32"
      ? ["rundll32.exe", ["url.dll,FileProtocolHandler", t]]
      : ["xdg-open", [t]];
  return new Promise((res, rej) => {
    const child = spawn(cmd, args, { stdio: "ignore" });
    child.once("error", rej);
    child.once("close", (c) => (c === 0 ? res() : rej(new Error("系统浏览器启动失败。"))));
  });
}
const openConsole = (url: string | URL, token?: string) => openBrowser(url, token).catch(() => console.error(`无法打开浏览器，请访问：${new URL(url).origin}`));
const runTui = async (o: TuiChatOptions) => (await import("./tui-chat.js")).runTuiChatClient(o);
const readToken = (envMod: typeof import("@kulo/env"), dir: string) =>
  process.env.KULO_AUTH_TOKEN?.trim() || envMod.readExistingHostRuntimeToken(path.join(dir, "runtime-token")) || undefined;

async function main(rt: { close?: () => Promise<void> }): Promise<void> {
  const [, , sub = "dev", ...rest] = process.argv;
  if (["-v", "--version", "version"].includes(sub)) return console.log(`kulo v${KULO_VERSION}`);
  if (["-h", "--help", "help"].includes(sub)) return console.log(HELP);
  if (sub === "host") { await runHeadlessHostCli(rest, resolveWebDistDir()); return; }
  if (sub === "update") {
    const code = await (await import("./update-cli.js")).runUpdateCli(rest);
    if (code !== 0) process.exitCode = code;
    return;
  }

  const flags = parseCliArgs(rest, STR_FLAGS, BOOL_FLAGS);
  if (["hub", "dev", "open", "join"].includes(sub)) {
    loadDotEnv();
    const stateDir = flags.str("state-dir"), dir = path.resolve(stateDir ?? process.env.KULO_STATE_DIR ?? path.join(process.cwd(), ".kulo-state"));
    const envMod = await import("@kulo/env"), initToken = readToken(envMod, dir);
    const maybeOpen = (u: string | URL, t?: string) => (flags.has("no-open") ? Promise.resolve() : openConsole(u, t));
    const current = sub === "open" || sub === "join" ? await envMod.discoverKuloRuntime(dir, initToken) : undefined;
    if (sub === "open" && current) {
      console.log(`Kulo 已在运行，Web 控制台：${current.url.origin}`);
      await maybeOpen(current.url);
      return;
    }

    const launchMod = await import("./device-launch.js");
    let hubModP: Promise<typeof import("@kulo/hub")> | undefined;
    const loadHub = () => (hubModP ??= import("@kulo/hub"));
    const noTui = sub !== "dev" || flags.has("no-tui") || !process.stdin.isTTY;
    const ctrl = createHostController({
      envMod, token: initToken, dataDir: path.dirname(dir), stateDir: dir, keyFile: flags.str("key-file"),
      explicitStateDir: stateDir ? path.resolve(stateDir) : undefined, peerConfigPath: envMod.getPeerConfigPath(),
      host: flags.str("host"), port: flags.str("port") ? Number.parseInt(flags.str("port")!, 10) : undefined,
      webDistDir: resolveWebDistDir(), noLocalEnv: flags.has("no-local-env"), allowRoleSwitch: sub !== "hub" && noTui,
      loadCluster: loadHub, loadHub, onRecoveryFailure: (err) => { console.error(err.message); process.exitCode = 1; },
    });
    rt.close = ctrl.close;
    const regShutdown = (close: () => Promise<void>) => onSignal(() => {
      void close().catch(() => { console.error("Kulo 设备客户端关闭失败。"); process.exitCode = 1; });
    });

    if (sub === "join") {
      const input = launchMod.cliJoinInput(rest, envMod.readPeerConfig());
      if (input.spkiSHA256 === undefined && current?.status.role === "joined" && current.status.hubUrl === envMod.normalizePeerHubUrl(input.hubUrl)) {
        await launchMod.confirmRunningPeer(async () => {
          const next = await envMod.discoverKuloRuntime(dir, ctrl.token);
          return next?.status.role === "joined" && next.status.hubUrl === current.status.hubUrl ? next : undefined;
        });
        console.log(`设备已连通该主机。Web 控制台：${current.url.origin}`);
        await maybeOpen(current.url);
        return;
      }
      const discoverHub = async () => (await envMod.discoverKuloRuntime(dir, ctrl.token))?.url ?? await (await loadHub()).findRunningHub(dir, ctrl.token);
      if (current?.url ?? await (await loadHub()).findRunningHub(dir, ctrl.token)) {
        const root = flags.str("root");
        const confirmed = await launchMod.joinRunningHub(discoverHub, { ...input, rootDir: root && (root.startsWith("~") ? root : path.resolve(root)) }, async (msg) => {
          if (!process.stdin.isTTY) return false;
          const prompt = (await import("node:readline/promises")).createInterface({ input: process.stdin, output: process.stdout });
          try { return /^(y|yes|是)$/i.test((await prompt.question(`${msg} 继续接入？[y/N] `)).trim()); } finally { prompt.close(); }
        });
        console.log(`已接入主机。Web 控制台：${confirmed.origin}`);
        await maybeOpen(confirmed);
        if (process.stdin.isTTY && !flags.has("no-tui")) {
          await runTui({ wsUrl: launchMod.toClientWsUrl(confirmed).toString(), authToken: confirmed.searchParams.get("token") ?? undefined });
        }
        return;
      }
    }

    const joined = await launchMod.runJoinedDeviceCommand(sub, rest, Boolean(process.stdin.isTTY), {
      readConfig: () => envMod.readPeerConfig(), activate: envMod.activateStagedPeer,
      stage: (...a) => { ctrl.claimOwner(); return envMod.stageDevicePeer(...a); },
      confirmRunning: (cfg) => launchMod.confirmRunningPeer(() => envMod.discoverDevicePeer(cfg, ctrl.token)),
      findRunning: async (cfg, port) => {
        const found = await launchMod.findRunningDevicePeer(cfg, port, ctrl.token);
        if (found?.authToken) ctrl.token = found.authToken; else if (found?.omitLocalToken) ctrl.token = undefined;
        return found;
      },
      start: async (cfg, port) => { ctrl.port = port; const peer = await ctrl.startPeer(cfg); return { url: peer.url, ready: peer.ready, close: ctrl.close }; },
      runTui: (o) => runTui({ ...o, authToken: ctrl.token }), openBrowser: (url) => openBrowser(url, ctrl.token),
      registerShutdown: regShutdown, log: (m) => console.log(m),
    });
    if (joined) { if (!ctrl.hasActive()) await ctrl.close(); return; }

    const started = await ctrl.startWithFence(process.cwd());
    if (started.role === "peer") {
      regShutdown(ctrl.close);
      console.log(`已检测到更新的主机（${started.primaryUrl}），切为备用同步。Web 控制台：${started.peer.url}`);
      if (sub === "open") await maybeOpen(started.peer.url, ctrl.token);
      return;
    }
    const { hub, server } = started;
    onSignal(() => void (async () => { console.log("\n正在关闭 Kulo..."); await ctrl.close(); process.exit(0); })());
    console.log(`\x1b[32m✓ Kulo Hub v${KULO_VERSION}\x1b[0m\n  • Web: \x1b[36m${sub === "open" ? server.localUrl : server.url}\x1b[0m | WS: ${server.clientWsUrl} | Env: ${server.envWsUrl}\n  • Model: ${hub.config.model.defaultModel} (${hub.config.model.baseUrl}) | State: ${hub.config.stateDir}`);
    if (!hub.config.model.apiKey) console.log("  \x1b[33m! 未检测到 KULO_API_KEY / OPENAI_API_KEY，请在 .env 中配置。\x1b[0m");
    if (sub === "open") await maybeOpen(server.localUrl, hub.config.authToken);
    if (!noTui) await runTui({ wsUrl: server.clientWsUrl, authToken: hub.config.authToken, onExit: ctrl.close });
    return;
  }

  if (sub === "env") {
    loadDotEnv();
    const envId = flags.str("id") ?? flags.str("name") ?? os.hostname().toLowerCase().replace(/[^a-z0-9-]/g, "-");
    const rootDir = path.resolve(flags.str("root") ?? path.join(process.cwd(), ".kulo-env-workspace"));
    const authToken = flags.str("token") ?? process.env.KULO_ENV_TOKEN;
    if (!authToken?.trim()) throw new Error("Env registration requires KULO_ENV_TOKEN or --token with a node-specific credential.");
    const agent = new (await import("@kulo/env")).KuloEnvAgent({
      hubUrl: flags.str("connect") ?? process.env.KULO_HUB_WS_URL ?? "ws://127.0.0.1:7788/ws/env",
      envId, name: flags.str("name") ?? `${envId} (${os.hostname()})`, rootDir, authToken, onLog: (m) => console.log(`[kulo-env:${envId}] ${m}`),
    });
    onSignal(() => void (async () => { console.log("\n正在关闭 kulo-env..."); await agent.stop(); process.exit(0); })());
    await agent.start();
    console.log(`\x1b[32m✓ kulo-env '${envId}' 已就绪\x1b[0m (root: ${rootDir})`);
    return;
  }

  if (sub === "chat") {
    loadDotEnv();
    const [{ readPeerConfig }, { resolveChatConnection }] = await Promise.all([import("@kulo/env"), import("./device-launch.js")]);
    return runTui(resolveChatConnection(rest, process.env, () => readPeerConfig()));
  }

  console.error(`未知子命令: ${sub}\n${HELP}`);
  process.exit(1);
}

async function launch(): Promise<void> {
  for (;;) {
    const rt: { close?: () => Promise<void> } = {};
    try { return await main(rt); }
    catch (error) {
      await rt.close?.().catch(() => {});
      const sub = process.argv[2] ?? "";
      if (sub === "open" || sub === "join") {
        const envMod = await import("@kulo/env");
        if (error instanceof envMod.LocalInstanceInUseError) continue;
        if (sub === "open" && error instanceof Error && typeof (error as { stateDir?: unknown }).stateDir === "string") {
          const { HubStateInUseError, findRunningHub } = await import("@kulo/hub");
          if (error instanceof HubStateInUseError) {
            const url = await findRunningHub(error.stateDir, readToken(envMod, error.stateDir));
            if (!url) continue;
            console.log(`Kulo 已在运行，Web 控制台：${url.origin}`);
            if (!parseCliArgs(process.argv.slice(3), [], ["no-open"]).has("no-open")) await openConsole(url);
            return;
          }
        }
      }
      throw error;
    }
  }
}

launch().catch((err) => {
  let msg = err instanceof Error ? err.message : "未知启动错误";
  const flags = parseCliArgs(process.argv.slice(2), ["invite", "token"]);
  for (const key of ["invite", "token"]) if (flags.str(key)) msg = msg.replaceAll(flags.str(key)!, "[已隐藏]");
  console.error("Kulo 启动失败:", msg);
  process.exit(1);
});
