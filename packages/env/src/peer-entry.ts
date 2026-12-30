import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, type ChildProcess } from "node:child_process";
import { KULO_VERSION, isValidSpkiSha256, type DevicePeerConfig } from "@kulo/protocol";
import { getPeerConfigPath, readPeerConfig, startDevicePeer } from "./peer.js";
import { activateStagedPeer, pairingFingerprint, stageDevicePeer } from "./peer-config.js";
import { discoverDevicePeer } from "./peer-runtime-owner.js";
import { applyPeerBundleUpdate } from "./remote-device-update.js";

const flag = (a: string[], k: string) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : a.find((x) => x.startsWith(`${k}=`))?.slice(k.length + 1); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const win = process.platform === "win32";

async function existingPeer(cfg: DevicePeerConfig, ignoreErr = false) {
  const inst = await discoverDevicePeer(cfg);
  if (!inst) return null;
  if (inst.status.error && !ignoreErr) throw new Error(inst.status.error);
  return { url: inst.url.toString(), origin: inst.url.origin, ready: inst.status.ready === true, pid: inst.status.pid };
}

function installLauncher(entry: string, cfgPath: string) {
  const dir = path.join(os.homedir(), win ? ".kulo" : ".local", "bin"), target = path.join(dir, win ? "kulo.cmd" : "kulo");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (win) {
    if ([process.execPath, entry, cfgPath].some((v) => /["%\r\n]/.test(v))) throw new Error("Kulo 安装路径包含不支持的字符。");
    fs.writeFileSync(target, `@echo off\r\n"${process.execPath}" "${entry}" open --config "${cfgPath}" %*\r\n`, { mode: 0o700 });
  } else {
    const q = (v: string) => `'${v.replaceAll("'", "'\\''")}'`;
    fs.writeFileSync(target, `#!/bin/sh\nexec ${q(process.execPath)} ${q(entry)} open --config ${q(cfgPath)} "$@"\n`, { mode: 0o700 });
    fs.chmodSync(target, 0o700);
  }
  return target;
}

async function ensureRunning(cfg: DevicePeerConfig, cfgPath: string, o: { staged?: string; allowOffline?: boolean; onSpawn?: (c: ChildProcess) => void } = {}) {
  const cur = await existingPeer(cfg, o.allowOffline);
  if (cur && (cur.ready || o.allowOffline)) return cur;
  let started: ChildProcess | undefined;
  if (!cur) {
    const log = fs.openSync(path.join(path.dirname(cfgPath), "peer.log"), "a", 0o600);
    try {
      const c = spawn(process.execPath, [fileURLToPath(import.meta.url), "start", "--config", cfgPath, ...(o.staged ? ["--staged", o.staged] : [])], {
        detached: true, stdio: o.staged ? ["ignore", log, log, "ipc"] : ["ignore", log, log], windowsHide: true, env: { ...process.env, KULO_PEER_CONFIG: cfgPath },
      });
      started = c;
      await new Promise<void>((res, rej) => { c.once("spawn", res).once("error", rej); });
      o.onSpawn?.(c); c.unref();
    } finally { fs.closeSync(log); }
  }
  for (const end = Date.now() + 30_000; Date.now() < end;) {
    if (started && (started.exitCode !== null || started.signalCode !== null)) throw new Error("本机设备入口未能启动，请检查端口后用原命令重试。");
    const peer = await existingPeer(cfg, o.allowOffline);
    if (peer && (peer.ready || o.allowOffline)) return peer;
    await sleep(200);
  }
  throw new Error("尚未连接至主脑，请检查连接后重试。");
}

async function stopPeer(pid: number) {
  try { process.kill(pid, "SIGTERM"); for (const end = Date.now() + 5_000; Date.now() < end;) { process.kill(pid, 0); await sleep(80); } }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ESRCH") return; throw e; }
  throw new Error("已有 Kulo 尚未关闭，请关闭后重试。");
}

async function main() {
  const [cmd = "open", ...args] = process.argv.slice(2);
  const cfgPath = path.resolve(flag(args, "--config") ?? getPeerConfigPath()), pidFile = path.join(path.dirname(cfgPath), "peer.pid");
  process.env.KULO_PEER_CONFIG = cfgPath;
  if (cmd === "install") {
    const hubUrl = flag(args, "--hub"), spkiSHA256 = flag(args, "--spki"), inviteToken = flag(args, "--invite") || process.env.KULO_PEER_INVITE;
    delete process.env.KULO_PEER_INVITE;
    if (!hubUrl || !inviteToken) throw new Error("设备接入需要主脑地址和配对凭证。");
    if ((spkiSHA256 !== undefined || args.includes("--spki")) && !isValidSpkiSha256(spkiSHA256)) throw new Error("--spki 需要 64 位小写十六进制主脑公钥指纹。");
    const oldCfg = readPeerConfig(cfgPath), prev = oldCfg ? await existingPeer(oldCfg, true) : null;
    if (prev && (!fs.existsSync(pidFile) || Number(fs.readFileSync(pidFile, "utf8")) !== prev.pid)) throw new Error("该设备客户端由其他 Kulo 入口管理，请先在原客户端断开连接。");
    const input = { hubUrl, inviteToken, spkiSHA256, configPath: cfgPath, rootDir: flag(args, "--root") };
    const cfg = await stageDevicePeer(input), launcher = installLauncher(fileURLToPath(import.meta.url), cfgPath);
    if (prev) await stopPeer(prev.pid);
    let child: ChildProcess | undefined;
    try {
      const launched = await ensureRunning(cfg, cfgPath, { staged: pairingFingerprint(input), onSpawn: (s) => { child = s; } });
      activateStagedPeer(cfg, cfgPath);
      if (child?.connected) child.disconnect();
      console.log(`设备已加入主脑。\nKulo: ${launched.origin}\n启动命令: ${launcher}`);
    } catch (e) {
      if (child?.pid && child.exitCode === null && child.signalCode === null) await stopPeer(child.pid);
      if (prev && oldCfg) await ensureRunning(oldCfg, cfgPath, { allowOffline: true });
      throw e;
    }
    return;
  }
  const staged = cmd === "start" ? flag(args, "--staged") : undefined;
  if (staged && !/^[a-f0-9]{64}$/.test(staged)) throw new Error("无效的暂存配对记录。");
  const cfg = readPeerConfig(staged ? path.join(`${cfgPath}.pending`, staged) : cfgPath);
  if (!cfg) throw new Error("尚未加入主脑，请先运行设备接入命令。");
  if (cmd === "start" || cmd === "run") {
    let gone = false, checkCommit: (() => void) | undefined, closing = false;
    if (staged && process.connected) process.once("disconnect", () => { gone = true; checkCommit?.(); });
    const entryPath = fileURLToPath(import.meta.url);
    const releasePid = () => {
      try { if (fs.readFileSync(pidFile, "utf8") === String(process.pid)) fs.rmSync(pidFile); }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") console.warn("无法清理设备客户端进程记录。"); }
    };
    const rt = await startDevicePeer(cfg, {
      onLog: (m) => console.log(m),
      updateMode: "peer-bundle",
      onStandbyRetired: (error) => { releasePid(); process.exit(error ? 1 : 0); },
      onRemoteUpdate: async (request, ctx) => {
        if (request.mode !== "peer-bundle") {
          return { status: "failed", errorCode: "update_unsupported", error: "轻量节点仅支持同步主机运行包。" };
        }
        void applyPeerBundleUpdate({
          request,
          entryPath,
          configPath: ctx.configPath,
          hubOrigin: ctx.hubOrigin,
          clientToken: ctx.clientToken,
          spkiSHA256: ctx.spkiSHA256,
          nodeId: ctx.nodeId,
          signal: ctx.signal,
          onStatus: ctx.reportStatus,
          closeRuntime: async () => {
            await ctx.closePeer();
            releasePid();
          },
        }).catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : "节点远程升级失败。";
          console.error(`[kulo-peer-update] ${msg}`);
          ctx.reportStatus({ state: "error", ...(request.expectedVersion ? { targetVersion: request.expectedVersion } : {}), error: msg.slice(0, 2000) });
        });
        return { status: "accepted", version: KULO_VERSION, ...(request.expectedVersion ? { targetVersion: request.expectedVersion } : {}) };
      },
    });
    fs.writeFileSync(pidFile, String(process.pid), { mode: 0o600 });
    const close = async () => {
      if (closing) return; closing = true;
      await rt.close();
      releasePid();
    };
    for (const s of ["SIGINT", "SIGTERM"] as const) process.once(s, () => { void close().then(() => process.exit(0)); });
    checkCommit = () => { const c = readPeerConfig(cfgPath); if (c?.deviceId !== cfg.deviceId || c.clientToken !== cfg.clientToken) void close().then(() => process.exit(1)); };
    if (gone) checkCommit();
    console.log(`Kulo: ${rt.url}`);
    return;
  }
  if (cmd !== "open") throw new Error(`未知的设备命令: ${cmd}`);
  const launched = await ensureRunning(cfg, cfgPath, { allowOffline: true });
  console.log(`Kulo: ${launched.origin}`);
  spawn(process.platform === "darwin" ? "open" : win ? "cmd.exe" : "xdg-open", win ? ["/c", "start", "", launched.url] : [launched.url], { detached: true, stdio: "ignore", windowsHide: true }).on("error", () => {}).unref();
}

main().catch((e: unknown) => { console.error(e instanceof Error ? e.message : "设备接入失败。"); process.exitCode = 1; });
