#!/usr/bin/env node
import fs, { promises as fsp } from "node:fs";
import os from "node:os";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { promisify } from "node:util";
import {
  RecoveryManager, pinMacReplacement, provisionMacRescueKit, replaceMacApplication, verifyMacApplication,
} from "../packages/recovery/dist/index.js";

// Only the standalone rescue CLI runs offline. Electron initializes its own
// renderer sandbox and cannot run inside another sandbox-exec profile.
const offline = "(version 1)(allow default)(deny network-outbound (remote ip))";
const sandbox = "/usr/bin/sandbox-exec";
const runExec = promisify(execFile), BASE_ENV = Object.freeze({ PATH: "/usr/bin:/bin:/usr/sbin:/sbin" });
const KULO_REL = "Contents/MacOS/Kulo", NODE_REL = "Contents/Resources/runtime/node", APP_REL = "Contents/Resources/app";
const ID_KEYS = ["id", "version", "inventoryHash", "shellVersion", "nodeMajor", "protocolVersion", "dataVersion", "arch", "platform"];
const OPT_ID_KEYS = ["storageFormat", "artifactHash"];
const KULO_SUPPORT_DIR = join(os.homedir(), "Library/Application Support/Kulo");
const STAGE_MSGS = Object.freeze({
  guard: "环境、虚拟机或输入应用校验未通过。", copy: "私有目录准备或应用复制校验失败。",
  launch: "应用副本启动或就绪状态校验失败。", stop: "应用副本优雅退出校验失败。",
  kit: "独立救援组件准备或隔离校验失败。", replace: "同版本替换或独立备份校验失败。",
  candidate: "替换后的应用启动或退出失败。",
  damage: "数据证明写入或损坏模拟校验失败。", rescue_versions: "独立救援版本查询校验失败。",
  rescue_preview: "独立救援恢复预检校验失败。", rescue_apply: "独立救援应用恢复校验失败。",
  relaunch: "恢复后应用重启或就绪状态校验失败。", restop: "恢复后应用退出或数据留存校验失败。",
  refusal: "不兼容版本替换、数据保护或诊断脱敏校验失败。", cleanup: "清理演练进程或临时目录失败。",
});
const ALLOWED_STAGES = new Set(Object.keys(STAGE_MSGS));

class DrillError extends Error {}
const fail = (msg) => { throw new DrillError(msg); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isPlainDir = (st) => st.isDirectory() && !st.isSymbolicLink();
const isPlainFile = (st) => st.isFile() && !st.isSymbolicLink();
const sameIno = (a, b) => a.dev === b.dev && a.ino === b.ino;
const statBig = (p) => fsp.lstat(p, { bigint: true });
const isInside = (p, c) => { const r = relative(p, c); return r !== "" && !r.startsWith("..") && !isAbsolute(r); };
const isPidAlive = (pid) => { if (!Number.isInteger(pid) || pid <= 1) return false; try { process.kill(pid, 0); return true; } catch { return false; } };

const assertSameIdentity = (a, b) => {
  for (const k of ID_KEYS) if (a?.[k] === undefined || a[k] !== b?.[k]) fail("应用版本身份校验不一致。");
  for (const k of OPT_ID_KEYS) if (a?.[k] !== b?.[k]) fail("应用版本身份校验不一致。");
};
const execOut = async (file, args, opts) => (await runExec(file, args, { encoding: "utf8", maxBuffer: 1024 * 1024, shell: false, killSignal: "SIGKILL", ...opts })).stdout;
const trackExit = (child) => new Promise((resolve) => {
  child.once("error", () => resolve({ code: null, signal: null, error: true }));
  child.once("exit", (code, signal) => resolve({ code, signal, error: false }));
});
async function waitUntil(pred, ms, step = 100) {
  for (const end = Date.now() + ms; Date.now() < end; ) { if (pred()) return true; await sleep(step); }
  return pred();
}
async function withTimeout(promise, ms, msg) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, rej) => { timer = setTimeout(() => rej(new DrillError(msg)), ms); })]); }
  finally { clearTimeout(timer); }
}
// Signal only our own child. Never terminate PIDs copied from catalog data.
async function stopOwnChild(proc) {
  if (!proc?.pid || proc.exitCode !== null || proc.signalCode !== null) return true;
  const stopped = () => proc.exitCode !== null || proc.signalCode !== null;
  proc.kill("SIGTERM");
  if (await waitUntil(stopped, 5_000)) return true;
  proc.kill("SIGKILL");
  return waitUntil(stopped, 2_000);
}
async function assertSafeAppExec(bundle, scratchDir, source) {
  const realBundle = await fsp.realpath(bundle);
  if (realBundle === source || !isInside(scratchDir, realBundle)) fail("禁止启动非私有副本应用。");
  const execPath = join(realBundle, KULO_REL);
  if (!isPlainFile(await fsp.lstat(execPath)) || (await fsp.realpath(execPath)) !== execPath) fail("应用可执行文件无效。");
  await fsp.access(execPath, fs.constants.X_OK);
  return execPath;
}

const stages = [], ownChildPids = new Set();
let failedStage = null, errMessage = null, activeProc = null, running = null, expectIncompatible = false;
let tmpRoot = null, scratch = null, appSlot = null, dataDir = null, homeDir = null, tmpDir = null, deadDir = null;
let candidateApp, candidateId;
let sourceApp = null, sourceId = null, appBundle = null, appExec = null, appRoot = null, appEnv = null;
let kitDir = null, rescueBin = null, backupReal = null, proofFile = null, proofContent = null;

const recordStage = (stage, status) => {
  if (!ALLOWED_STAGES.has(stage) || (status !== "passed" && status !== "failed")) fail("演练状态记录无效。");
  stages.push({ stage, status });
  console.log(JSON.stringify({ stage, status }));
};
async function runStage(stage, fn) {
  try { await fn(); recordStage(stage, "passed"); }
  catch (err) {
    recordStage(stage, "failed");
    failedStage = ALLOWED_STAGES.has(stage) ? stage : "guard";
    errMessage = err instanceof DrillError ? err.message : STAGE_MSGS[failedStage];
    throw err;
  }
}
function invokeRescue(args, timeout) {
  return execOut(sandbox, ["-p", offline, rescueBin, ...args], {
    env: { ...appEnv, HOME: homeDir, NODE_NO_WARNINGS: "1" }, cwd: kitDir, timeout,
  });
}
async function runRescueJson(args, timeout, msg) {
  let out;
  try { out = JSON.parse(await invokeRescue(args, timeout)); } catch { fail(msg); }
  if (!out || typeof out !== "object" || Array.isArray(out)) fail(msg);
  return out;
}
async function launchAndVerify(expected = sourceId) {
  const launchedAt = Date.now();
  const proc = spawn(appExec, ["--kulo-data-dir=" + dataDir], { cwd: scratch, env: appEnv, stdio: "ignore" });
  activeProc = proc;
  const exitP = trackExit(proc), mgr = new RecoveryManager(dataDir), deadline = Date.now() + 80_000;
  if (!proc.pid) fail("未能启动应用副本。");
  while (Date.now() < deadline) {
    if (proc.exitCode !== null || proc.signalCode !== null || !isPidAlive(proc.pid)) fail("应用在就绪前意外退出。");
    const insp = await mgr.inspect(), s = insp?.session, cur = insp?.current;
    if (s?.pid === proc.pid) {
      const pids = s.childPids.filter(p => p !== proc.pid && p !== process.pid);
      for (const p of pids) ownChildPids.add(p);
      if (cur?.id === expected.id && cur?.root === appRoot && s.releaseId === cur.id && s.startedAt >= launchedAt && s.readyAt >= s.startedAt && pids.some(isPidAlive) && isPidAlive(proc.pid)) return { proc, exitP };
    }
    await sleep(250);
  }
  fail("等待应用就绪超时。");
}
async function stopAndVerify({ proc, exitP }) {
  if (proc.exitCode !== null || proc.signalCode !== null || !isPidAlive(proc.pid)) fail("停止前应用已不在运行。");
  await execOut(appExec, ["--kulo-data-dir=" + dataDir, "--kulo-quit"], {
    cwd: scratch, env: appEnv, timeout: 20_000,
  });
  const mainRes = await withTimeout(exitP, 30_000, "等待应用退出超时。");
  if (mainRes.error || mainRes.signal !== null || mainRes.code !== 0) fail("应用未正常退出。");
  if (!(await waitUntil(() => !isPidAlive(proc.pid) && [...ownChildPids].every((p) => !isPidAlive(p)), 10_000, 200))) fail("应用或其子进程退出后仍残留。");
  activeProc = null; ownChildPids.clear();
}

async function resolveInputApp(inputPath) {
  const app = join(await fsp.realpath(dirname(inputPath)), "Kulo.app");
  if (!isPlainDir(await fsp.lstat(app)) || (await fsp.realpath(app)) !== app) fail("输入应用目录无效。");
  return app;
}
async function assertNoKuloProcess() {
  let noKulo = false;
  try { await execOut("/usr/bin/pgrep", ["-x", "Kulo"], { env: BASE_ENV, timeout: 5_000 }); }
  catch (err) { noKulo = Boolean(err && typeof err === "object" && err.code === 1 && !err.killed && err.signal == null); }
  if (!noKulo) fail("检测到已运行的 Kulo 进程或无法确认进程状态。");
}
async function runIncompatibleRehearsal() {
  await runStage("refusal", async () => {
    if (!isInside(scratch, appBundle) || appBundle === sourceApp || appBundle === candidateApp) fail("禁止对非私有副本应用执行校验。");
    const tracked = [appBundle, join(appBundle, KULO_REL)];
    const before = await Promise.all(tracked.map(statBig));
    let refused = false;
    try {
      await pinMacReplacement({ target: appBundle, source: candidateApp, expectedVersion: sourceId.version });
    } catch (err) {
      if (err instanceof Error && err.code === "incompatible_release") refused = true;
      else fail("不兼容替换校验未返回预期的 incompatible_release 错误码。");
    }
    if (!refused) fail("不兼容候选应用未被替换保护拒绝。");
    if (!isPlainDir(await fsp.lstat(appBundle)) || (await fsp.realpath(appBundle)) !== appBundle) fail("私有原应用副本目录异常变化。");
    const after = await Promise.all(tracked.map(statBig));
    if (after.some((st, i) => !sameIno(before[i], st) || before[i].mtimeNs !== st.mtimeNs)) fail("不兼容校验期间私有原应用副本被修改。");
    assertSameIdentity(sourceId, await verifyMacApplication(appBundle));
    const slotEntries = await fsp.readdir(appSlot);
    if (slotEntries.length !== 1 || slotEntries[0] !== "Kulo.app") fail("不兼容演练产生了意外的备份或临时应用文件。");
    const scratchEntries = (await fsp.readdir(scratch)).sort();
    if (scratchEntries.length !== 5) fail("不兼容演练在临时目录产生了意外文件。");
    for (const dir of [dataDir, homeDir, tmpDir, deadDir]) {
      if ((await fsp.readdir(dir)).length !== 0) fail("不兼容演练产生了意外的合成或应用数据。");
    }
    if (fs.existsSync(KULO_SUPPORT_DIR)) fail("不兼容演练产生了意外的 Kulo 用户数据。");
    await assertNoKuloProcess();
  });
}

async function runDrill() {
  await runStage("guard", async () => {
    if (process.platform !== "darwin") fail("仅支持在 macOS 虚拟机中运行。");
    const args = process.argv.slice(2);
    expectIncompatible = args[0] === "--disposable-vm" && args[1] === "--expect-incompatible";
    const paths = expectIncompatible ? args.slice(2) : args.slice(1);
    const validCount = expectIncompatible ? paths.length === 2 : paths.length >= 1 && paths.length <= 2;
    if (args[0] !== "--disposable-vm" || !validCount ||
        paths.some(p => !isAbsolute(p) || basename(p) !== "Kulo.app" || p.includes("\0"))) {
      fail(expectIncompatible
        ? "请指定 --disposable-vm --expect-incompatible 以及原应用与候选应用两个绝对路径。"
        : "请指定 --disposable-vm、可选的 --expect-incompatible，以及原应用和可选的同版本候选应用绝对路径。");
    }
    if (!(await execOut("/usr/sbin/sysctl", ["-n", "hw.model"], { env: BASE_ENV, timeout: 5_000 })).trim().startsWith("VirtualMac")) fail("仅允许在一次性 VirtualMac 虚拟机中运行。");
    await assertNoKuloProcess();
    if (fs.existsSync(KULO_SUPPORT_DIR)) fail("请使用没有日常 Kulo 数据的测试账号。");
    sourceApp = await resolveInputApp(paths[0]);
    sourceId = await verifyMacApplication(sourceApp);
    candidateApp = paths[1] ? await resolveInputApp(paths[1]) : sourceApp;
    candidateId = paths[1] ? await verifyMacApplication(candidateApp) : sourceId;
    if (expectIncompatible) {
      if (candidateId.version !== sourceId.version || !sourceId.inventoryHash || !candidateId.inventoryHash || candidateId.inventoryHash === sourceId.inventoryHash) {
        fail("不兼容演练需要相同版本号、不同清单的两份应用。");
      }
    } else if (paths[1] && (candidateId.version !== sourceId.version || candidateId.id === sourceId.id)) {
      fail("对照演练需要相同版本号、不同制品的两份应用。");
    }
  });
  await runStage("copy", async () => {
    tmpRoot = await fsp.realpath(os.tmpdir());
    if (tmpRoot === "/Applications" || isInside("/Applications", tmpRoot) || isInside(sourceApp, tmpRoot) || isInside(candidateApp, tmpRoot)) fail("临时目录无效。");
    scratch = await fsp.realpath(await fsp.mkdtemp(join(tmpRoot, "k-")));
    await fsp.chmod(scratch, 0o700);
    if (!isInside(tmpRoot, scratch) || scratch === "/Applications" || isInside("/Applications", scratch)) fail("临时工作目录无效。");
    [appSlot, dataDir, homeDir, tmpDir, deadDir] = ["a", "d", "h", "t", "x"].map((n) => join(scratch, n));
    for (const dir of [appSlot, dataDir, homeDir, tmpDir, deadDir]) await fsp.mkdir(dir, { mode: 0o700 });
    appBundle = join(appSlot, "Kulo.app");
    if (appBundle === sourceApp || appBundle === candidateApp || !isInside(scratch, appBundle)) fail("应用副本路径无效。");
    await execOut("/usr/bin/ditto", [sourceApp, appBundle], { env: BASE_ENV, timeout: 90_000, cwd: scratch });
    if (!isPlainDir(await fsp.lstat(appBundle)) || (await fsp.realpath(appBundle)) !== appBundle) fail("应用副本无效。");
    assertSameIdentity(sourceId, await verifyMacApplication(appBundle));
    appExec = await assertSafeAppExec(appBundle, scratch, sourceApp);
    appRoot = join(appBundle, APP_REL);
    // The signed desktop needs the clean guest account’s default Keychain.
    appEnv = { ...BASE_ENV, HOME: os.homedir(), TMPDIR: tmpDir, LANG: "en_US.UTF-8" };
  });
  if (expectIncompatible) { await runIncompatibleRehearsal(); return; }
  await runStage("launch", async () => { running = await launchAndVerify(); });
  await runStage("stop", async () => { await stopAndVerify(running); running = null; });
  await runStage("kit", async () => {
    kitDir = await fsp.realpath(await provisionMacRescueKit(dataDir, appBundle));
    rescueBin = join(dataDir, "recovery/rescue/kulo-rescue");
    const realBin = await fsp.realpath(rescueBin);
    if (!isInside(dataDir, kitDir) || !isInside(dataDir, realBin) || isInside(appSlot, realBin) || isInside(sourceApp, realBin) || realBin !== (await fsp.realpath(join(kitDir, "kulo-rescue")))) fail("独立救援组件未隔离在数据目录内。");
    await fsp.access(rescueBin, fs.constants.X_OK);
  });
  await runStage("replace", async () => {
    const [bDir, bBin] = await Promise.all([statBig(appBundle), statBig(join(appBundle, KULO_REL))]);
    const pin = await pinMacReplacement({ target: appBundle, source: candidateApp, expectedVersion: sourceId.version });
    if (typeof pin !== "string" || !/^[a-f0-9]{64}$/.test(pin)) fail("同版本替换指纹无效。");
    const { backup, releaseId } = await replaceMacApplication({ dataDir, target: appBundle, source: candidateApp, expectedVersion: sourceId.version, expectedPin: pin });
    if (typeof backup !== "string" || !isAbsolute(backup)) fail("应用备份路径无效。");
    if (releaseId !== candidateId.id) fail("替换结果与指定程序不一致。");
    backupReal = await fsp.realpath(backup);
    if (!isInside(appSlot, backupReal) || backupReal === appBundle || backupReal === sourceApp || isInside(dataDir, backupReal)) fail("应用备份位置无效。");
    const [aDir, bkDir, aBin, bkBin, marker] = await Promise.all([statBig(appBundle), statBig(backupReal), statBig(join(appBundle, KULO_REL)), statBig(join(backupReal, KULO_REL)), fsp.lstat(`${backupReal}.kulo-backup.json`)]);
    if (!isPlainDir(aDir) || !isPlainDir(bkDir) || !sameIno(bkDir, bDir) || sameIno(aDir, bkDir) || !sameIno(bkBin, bBin) || sameIno(aBin, bkBin) || !isPlainFile(marker)) fail("应用备份未与当前安装保持独立。");
    assertSameIdentity(sourceId, await verifyMacApplication(backupReal));
    assertSameIdentity(candidateId, await verifyMacApplication(appBundle));
  });
  if (candidateId.id !== sourceId.id) {
    await runStage("candidate", async () => {
      appExec = await assertSafeAppExec(appBundle, scratch, candidateApp);
      await stopAndVerify(await launchAndVerify(candidateId));
    });
  }
  await runStage("damage", async () => {
    proofFile = join(dataDir, "hub", "drill-data-proof.json");
    proofContent = JSON.stringify({ drill: "mac-recovery", token: randomUUID() });
    await fsp.writeFile(proofFile, proofContent, { mode: 0o600 });
    if (!isInside(scratch, appBundle) || appBundle === sourceApp) fail("禁止改动非私有副本应用。");
    for (const [rel, name] of [[KULO_REL, "Kulo"], [NODE_REL, "node"]]) {
      const real = await fsp.realpath(join(appBundle, rel));
      if (!isInside(appBundle, real) || isInside(backupReal, real) || isInside(sourceApp, real) || !isPlainFile(await fsp.lstat(real))) fail("待模拟损坏的目标文件无效。");
      await fsp.rename(real, join(deadDir, name));
    }
    if (fs.existsSync(join(appBundle, KULO_REL)) || fs.existsSync(join(appBundle, NODE_REL))) fail("未能模拟损坏安装。");
    let broken = false;
    try { await verifyMacApplication(appBundle); } catch { broken = true; }
    if (!broken || !isPlainFile(await fsp.lstat(join(backupReal, KULO_REL))) || !isPlainFile(await fsp.lstat(join(backupReal, NODE_REL)))) fail("损坏模拟或备份隔离校验失败。");
  });
  await runStage("rescue_versions", async () => {
    const out = await runRescueJson(["versions", "--data-dir", dataDir, "--json"], 30_000, "独立救援版本输出无效。");
    if (out.current !== candidateId.id || !Array.isArray(out.releases) || !out.releases.some((r) => r?.id === sourceId.id && r.root === join(backupReal, APP_REL)) || !Array.isArray(out.history) || !Array.isArray(out.warnings)) fail("独立救援版本证据不完整。");
  });
  await runStage("refusal", async () => {
    // Never change even the example application's version marker. Test the same
    // dead install against a separate directory with a future data format.
    const synthDir = await fsp.mkdtemp(join(scratch, "newer-"));
    const hub = join(synthDir, "hub"), diagnostics = join(synthDir, "recovery/diagnostics");
    for (const dir of [hub, diagnostics]) await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    const statePath = join(hub, "state-version.json"), sentinelPath = join(hub, "sentinel.txt");
    const marker = JSON.stringify({ version: sourceId.dataVersion + 1, preparedAt: 1 });
    await fsp.writeFile(statePath, marker);
    await fsp.writeFile(sentinelPath, proofContent);
    const event = { at: Date.now(), kind: "launch-failed" };
    const lines = [{ ...event, detail: proofContent, path: scratch }, { ...event, kind: "unknown-event" }];
    await fsp.writeFile(join(diagnostics, "events.jsonl"), lines.map(e => JSON.stringify(e)).join("\n"));
    const snapshot = async () => Promise.all([appBundle, backupReal, sentinelPath, statePath].map(statBig));
    const before = await snapshot();
    let refused = false;
    try { await invokeRescue(["restore-app", "--backup", backupReal, "--apply", "--json", "--data-dir", synthDir], 90_000); }
    catch (err) {
      const error = JSON.parse(err.stderr).error;
      refused = err.code === 1 && error.code === "incompatible_release" && error.message.includes("保留") && error.message.includes("兼容");
    }
    const report = await runRescueJson(["export", "--json", "--data-dir", synthDir], 30_000, "导出诊断失败。");
    if (!refused || report.inspection?.dataFormat?.status !== "incompatible" ||
        report.inspection.dataFormat.diskVersion !== sourceId.dataVersion + 1 ||
        report.events?.length !== 1 || report.events[0].at !== event.at || report.events[0].kind !== event.kind ||
        Object.keys(report.events[0]).length !== 2 || JSON.stringify(report).includes(scratch)) fail(STAGE_MSGS.refusal);
    const after = await snapshot();
    if (after.some((st, i) => !sameIno(before[i], st) || before[i].mtimeNs !== st.mtimeNs) ||
        await fsp.readFile(statePath, "utf8") !== marker || await fsp.readFile(sentinelPath, "utf8") !== proofContent) fail(STAGE_MSGS.refusal);
  });
  await runStage("rescue_preview", async () => {
    const out = await runRescueJson(["restore-app", "--backup", backupReal, "--data-dir", dataDir, "--json"], 60_000, "独立救援预检输出无效。");
    if (out.applied !== false || out.verified !== sourceId.id || fs.existsSync(join(appBundle, KULO_REL)) || fs.existsSync(join(appBundle, NODE_REL))) fail("独立救援预检证据不完整。");
  });
  await runStage("rescue_apply", async () => {
    const out = await runRescueJson(["restore-app", "--backup", backupReal, "--data-dir", dataDir, "--apply", "--json"], 180_000, "独立救援恢复输出无效。");
    if (out.applied !== true || out.restored !== sourceId.id || out.restartRequired !== true) fail("独立救援恢复证据不完整。");
    assertSameIdentity(sourceId, await verifyMacApplication(appBundle));
    appExec = await assertSafeAppExec(appBundle, scratch, sourceApp);
    if ((await fsp.readFile(proofFile, "utf8")) !== proofContent) fail("恢复后新增数据证明缺失或受损。");
  });
  await runStage("relaunch", async () => { running = await launchAndVerify(); });
  await runStage("restop", async () => {
    await stopAndVerify(running); running = null;
    if ((await fsp.readFile(proofFile, "utf8")) !== proofContent) fail("重启停止后新增数据证明缺失或受损。");
  });
}

try {
  await runDrill();
} catch {
  if (!failedStage) { failedStage = "guard"; errMessage = STAGE_MSGS.guard; }
} finally {
  if (scratch) {
    let cleanOk = await stopOwnChild(activeProc);
    if (!(await waitUntil(() => [...ownChildPids].every((pid) => !isPidAlive(pid)), 10_000))) cleanOk = false;
    if (cleanOk && tmpRoot && isInside(tmpRoot, scratch)) {
      try { await fsp.rm(scratch, { recursive: true, force: true }); if (fs.existsSync(scratch)) cleanOk = false; } catch { cleanOk = false; }
    }
    recordStage("cleanup", cleanOk ? "passed" : "failed");
    if (!cleanOk) { failedStage ??= "cleanup"; errMessage ??= STAGE_MSGS.cleanup; }
  }
}

const ok = failedStage === null;
process.stdout.write(`${JSON.stringify(ok ? { ok: true, stages } : { ok: false, failedStage, stages })}\n`);
if (!ok) { process.stderr.write(`${errMessage ?? "演练失败，已中止。"}\n`); process.exitCode = 1; }
