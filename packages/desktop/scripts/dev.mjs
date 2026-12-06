import fs from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { ensureElectron } from "./ensure-electron.mjs";

const root = fileURLToPath(new URL("../../..", import.meta.url));
if (process.platform !== "darwin") throw new Error("Kulo 桌面开发目前先支持 macOS。");
const electron = await ensureElectron(), desktopDir = join(root, "packages/desktop"), mainEntry = join(desktopDir, "dist/main.js");
const statusFile = join(os.homedir(), "Library/Application Support/Kulo Dev/desktop-status.json");
const controlDir = fs.mkdtempSync(join(os.tmpdir(), "kulo-desktop-dev-"));
fs.chmodSync(controlDir, 0o700);
const ctrl = (n) => join(controlDir, n), alive = (p) => Boolean(p && p.exitCode === null && p.signalCode === null);
const env = { ...process.env, KULO_DESKTOP_NODE_PATH: process.execPath };
for (const k of ["ELECTRON_RUN_AS_NODE", "SSH_CLIENT", "SSH_CONNECTION", "SSH_TTY"]) delete env[k];

let child, buildChild, readyStatus, timer, monitor;
let stopping = false, ready = false, restarting = false, building = false, pending = false, desktopDirty = false;
const watchers = [], delay = (ms) => new Promise((r) => setTimeout(r, ms));
const readStatus = (f) => {
  try { const v = JSON.parse(fs.readFileSync(f, "utf8")); if (!Number.isInteger(v.pid) || v.pid < 1) throw new Error("无效的桌面实例信息。"); return v; }
  catch (e) { if (e.code === "ENOENT") return undefined; throw e; }
};
const running = (pid) => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch (e) { if (e.code === "ESRCH") return false; throw e; } };
const request = (action) => {
  const f = ctrl("request.json"), tmp = `${f}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ id: randomUUID(), action }), { mode: 0o600 });
  fs.renameSync(tmp, f);
};
const spawnWait = (cmd, args, opts, onChild) => new Promise((res, rej) => {
  const p = spawn(cmd, args, { stdio: "inherit", ...opts });
  onChild?.(p); p.once("error", rej); p.once("exit", (c) => res(c === 0));
});
async function waitExit(pid) {
  for (const end = Date.now() + 25_000; running(pid); await delay(100)) if (Date.now() >= end) throw new Error("已有 Kulo Dev 尚未安全退出，请查看开发版日志。");
}
async function launch() {
  for (const n of ["ready.json", "request.json"]) fs.rmSync(ctrl(n), { force: true });
  child = spawn(electron, [mainEntry, `--kulo-dev-root=${root}`, `--kulo-dev-control=${controlDir}`], { cwd: desktopDir, env, stdio: "inherit" });
  child.once("error", (e) => { console.error(e.message); void stop(); });
  for (const end = Date.now() + 90_000; !stopping && Date.now() < end; await delay(100)) {
    const s = readStatus(ctrl("ready.json"));
    if (s) { readyStatus = s; ready = true; return; }
    if (!alive(child)) throw new Error("桌面进程在启动完成前退出。");
  }
  throw new Error("Kulo 桌面开发启动超时，请查看开发版数据目录中的 desktop.log。");
}
async function rebuild() {
  if (building || stopping) { pending = true; return; }
  building = true; pending = false;
  const restartMain = desktopDirty; desktopDirty = false;
  console.log("正在构建后台与桌面代码…");
  const ok = await spawnWait("pnpm", ["--filter", "@kulo/desktop...", "build"], { cwd: root }, (p) => { buildChild = p; }).catch((e) => { console.error(e.message); return false; });
  buildChild = undefined;
  if (!stopping && ok) {
    try {
      if (restartMain) { restarting = true; request("quit"); await waitExit(readyStatus.pid); if (!stopping) await launch(); restarting = false; }
      else request("reload");
      console.log(restartMain ? "桌面代码已更新。" : "后台代码已更新。");
    } catch (e) { console.error(e.message); void stop(); }
  } else if (!stopping) { desktopDirty ||= restartMain; console.error("构建失败，保留当前运行版本；修复后会再次构建。"); }
  building = false;
  if (pending && !stopping) void rebuild();
}
async function stop() {
  if (stopping) return;
  stopping = true; clearTimeout(timer); clearInterval(monitor);
  for (const w of watchers) w.close();
  buildChild?.kill("SIGTERM");
  try {
    if (ready && running(readyStatus.pid)) { request("quit"); await waitExit(readyStatus.pid); }
    else if (alive(child)) { child.kill("SIGTERM"); await waitExit(child.pid); }
    fs.rmSync(controlDir, { recursive: true, force: true }); process.exit(0);
  } catch (e) { console.error(e.message); process.exit(1); }
}
for (const sig of ["SIGINT", "SIGTERM"]) process.once(sig, () => { void stop(); });
try {
  const prev = readStatus(statusFile);
  if (prev && running(prev.pid)) {
    if (!await spawnWait(electron, [mainEntry, "--kulo-quit"], { cwd: desktopDir, env })) throw new Error("无法退出已有 Kulo Dev。");
    await waitExit(prev.pid);
  }
  await launch();
  console.log("Kulo Dev 已进入开发模式。前端热更新，后台与桌面代码自动构建重启。Ctrl+C 退出。");
  for (const name of ["protocol", "env", "hub", "desktop"]) {
    watchers.push(fs.watch(join(root, "packages", name, "src"), { recursive: true }, (_ev, file) => {
      if (!file || !/\.(?:ts|tsx|json)$/.test(file) || /\.(?:test|spec)\.[^.]+$/.test(file)) return;
      if (name === "desktop") desktopDirty = true;
      clearTimeout(timer); timer = setTimeout(() => { void rebuild(); }, 350);
    }));
  }
  monitor = setInterval(() => { if (!restarting && ready && !running(readyStatus.pid)) void stop(); }, 1_000);
} catch (e) { console.error(e.message); void stop(); }
