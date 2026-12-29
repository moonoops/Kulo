import fs from "node:fs";
import { deps } from "./delivery-copy.mjs";
import { isProjectTest } from "@kulo/protocol";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { buildWorkerSandboxProfile, createMacSandboxCleanupCommand, defaultProtectedPaths } from "../../packages/env/dist/isolation.js";
import { runManagedCommand } from "../../packages/hub/dist/archive-source-installer.js";
const PROBE_TIMEOUT_MS = 5 * 60_000, CLEANUP_TIMEOUT_MS = 10_000, MAX_RESULT_BYTES = 96 * 1024;
const LOCALHOST_NET = '(allow sysctl-read (sysctl-name "kern.hostname"))\n(deny network-bind (local ip))\n(deny network-inbound (local ip))\n(deny network-outbound (remote ip))\n(allow network-bind (local ip "localhost:*"))\n(allow network-inbound (local ip "localhost:*"))\n(allow network-outbound (remote ip "localhost:*"))';
const RUNNER_ROOT = fs.realpathSync(fileURLToPath(new URL("../..", import.meta.url)));
const abortErr = () => new DOMException("探测运行已取消。", "AbortError");
export class DeliveryProbeError extends Error {
  constructor(code, stage, message) { super(message); this.name = "DeliveryProbeError"; this.code = code; this.stage = stage; }
}
const fail = (code, stage, message) => { throw new DeliveryProbeError(code, stage, message); };

// The common worker profile permits ordinary reads outside protected paths.
// Hide the controller checkout and all other parts of this trial volume.
function hideExcept(directory, visible) {
  const ancestors = new Set();
  for (const file of visible) {
    if (!file.startsWith(directory + "/")) throw new Error("试验目录无效。");
    for (let p = path.dirname(file); p.startsWith(directory); p = path.dirname(p)) ancestors.add(p);
  }
  const exceptions = [
    ...visible.map(p => '(require-not (subpath ' + JSON.stringify(p) + '))'),
    ...[...ancestors].map(p => '(require-not (literal ' + JSON.stringify(p) + '))'),
  ];
  return [
    '(deny file-read* (require-all (subpath ' + JSON.stringify(directory) + ') ' + exceptions.join(" ") + '))',
    ...[...ancestors].map(p => '(deny file-read-data (literal ' + JSON.stringify(p) + '))'),
  ];
}

function readObservation(file) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || st.size > MAX_RESULT_BYTES || (typeof process.getuid === "function" && st.uid !== process.getuid())) fail("probe_result_invalid", "result", "探测结果文件不符合安全要求。");
    const buf = Buffer.allocUnsafe(MAX_RESULT_BYTES + 1); let total = 0, n = 0;
    while (total <= MAX_RESULT_BYTES && (n = fs.readSync(fd, buf, total, buf.length - total, null)) > 0) total += n;
    if (total > MAX_RESULT_BYTES) fail("probe_result_invalid", "result", "探测结果文件超出大小限制。");
    const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(0, total)));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) fail("probe_result_invalid", "result", "探测结果必须是 JSON 对象。");
    return parsed;
  } catch (e) { if (e instanceof DeliveryProbeError) throw e; fail("probe_result_invalid", "result", "探测结果缺失或格式无效。"); }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}
export async function runDeliveryProbe({ root: rootDir, work: workDir, control: controlDir, caseId, signal, test, directories = deps }) {
  signal.throwIfAborted();
  const volume = path.dirname(rootDir);
  if (process.platform !== "darwin" || !Number.isInteger(caseId) || caseId < 1 || (test ? !isProjectTest(test) : caseId > 6) ||
      !/^\/private\/tmp\/kulo-trial-[a-zA-Z0-9]{6}\/mnt$/.test(volume) ||
      ![rootDir, workDir, controlDir].every(p => fs.realpathSync(p) === p && path.dirname(p) === volume) ||
      !["A", "B"].includes(path.basename(rootDir)) || !path.basename(workDir).startsWith("run-") ||
      !path.basename(controlDir).startsWith("control-") || [controlDir, workDir].some(p => fs.readdirSync(p).length)) {
    fail("probe_invalid_input", "validate", "探测目录或用例编号不符合试验计划。");
  }
  let cleaned = false, res, cleanupCmd;
  const node = fs.realpathSync(process.execPath), nodeDir = path.dirname(node);
  const vitestCli = path.join(rootDir, "node_modules", "vitest", "vitest.mjs");
  const modules = directories.map(rel => {
    const dir = fs.realpathSync(path.join(rootDir, rel));
    if (dir !== path.join(RUNNER_ROOT, rel)) fail("probe_dependencies", "validate", "试验依赖不匹配。");
    return dir;
  });
  const homeDir = path.join(workDir, "home"), tmpDir = path.join(workDir, "tmp"), resultPath = path.join(workDir, "observation.json");
  try { fs.mkdirSync(homeDir, { mode: 0o700 }); fs.mkdirSync(tmpDir, { mode: 0o700 }); } catch { fail("probe_invalid_input", "validate", "工作目录必须为全新空私有目录。"); }
  const identity = { marker: `kulo.customization.${randomBytes(24).toString("hex")}`, negative: `kulo.unowned.${randomBytes(24).toString("hex")}` };
  try { cleanupCmd = createMacSandboxCleanupCommand(controlDir, identity.marker, identity.negative); } catch { fail("probe_isolation_unavailable", "prepare", "当前设备未提供探测所需的原生隔离清理能力。"); }
  const profile = [
    buildWorkerSandboxProfile({
      writablePaths: [workDir], readOnlyPaths: [rootDir, ...modules, nodeDir], executable: node,
      protectedPaths: [...defaultProtectedPaths(), controlDir], workspaceRoot: rootDir, managedScratchRoot: workDir,
      network: { offline: true }, sandboxIdentity: identity,
    }),
    LOCALHOST_NET, ...hideExcept(volume, [workDir, rootDir]), ...hideExcept(RUNNER_ROOT, modules),
  ].join("\n");
  signal.throwIfAborted();
  const cleanup = async () => {
    const result = await runManagedCommand(cleanupCmd[0], cleanupCmd.slice(1), {
      cwd: controlDir, env: { PATH: "/usr/bin:/bin" }, timeoutMs: CLEANUP_TIMEOUT_MS, ignoreStdout: true, ignoreStderr: true,
    });
    if (result.timedOut || result.aborted || result.code !== 0) fail("probe_cleanup_failed", "cleanup", "探测隔离进程清理未完成。");
    cleaned = true;
  };
  try {
    res = await runManagedCommand("/usr/bin/sandbox-exec", [
      "-p", profile, node, vitestCli, "run", test ?? "tests/kulo-lab.test.ts", "--maxWorkers=1",
      ...(test ? ["--reporter=json", "--includeTaskLocation", "--outputFile=" + resultPath] : []),
      "--no-cache", "--no-fsModuleCache", "--configLoader", "native",
    ], {
      cwd: rootDir, signal, timeoutMs: PROBE_TIMEOUT_MS, ignoreStdout: true, ignoreStderr: true, cleanup,
      env: {
        HOME: homeDir, TMPDIR: tmpDir, TMP: tmpDir, TEMP: tmpDir, PATH: [nodeDir, "/usr/bin", "/bin"].join(":"),
        LANG: "en_US.UTF-8", CI: "1", NO_COLOR: "1", KULO_LAB_CASE: String(caseId), KULO_LAB_RESULT: resultPath,
        KULO_LAB_JUDGE: path.join(RUNNER_ROOT, "tests/helpers/evolver-delivery-review.ts"), KULO_LAB_CONTROL: cleanupCmd[0],
      },
    });
  } catch (error) {
    if (error instanceof DeliveryProbeError) throw error;
    fail("probe_exec_unavailable", "execute", "无法确认试验进程已执行并清理。");
  }
  if (!cleaned) fail("probe_cleanup_failed", "cleanup", "探测隔离进程清理未完成。");
  if (res.aborted || signal?.aborted) throw abortErr();
  if (res.timedOut) fail("probe_timeout", "execute", "探测执行超时。");
  if (!test && res.code !== 0) fail("probe_failed", "execute", "探测运行未通过。");
  const result = readObservation(resultPath);
  if (!test) return result;
  // A test report is evidence for discussion, never permission to deploy.
  // Keep assertion text, stack traces and candidate output inside the guest.
  const { numPassedTests: passed, numFailedTests: failed, numTotalTests: total, testResults } = result;
  if (testResults?.length !== 1 || testResults[0]?.name !== path.join(rootDir, test) ||
      ![passed, failed, total].every(n => Number.isSafeInteger(n) && n >= 0) || passed + failed > total)
    fail("probe_result_invalid", "result", "无法核对项目测试报告。");
  const failedLines = testResults[0].assertionResults.filter(a => a.status === "failed")
    .map(a => a.location?.line).filter(n => Number.isSafeInteger(n) && n > 0);
  return { caseId, passed, failed, skipped: total - passed - failed, failedLines,
    success: res.code === 0 && result.success === true && failed === 0 && passed > 0 };
}
