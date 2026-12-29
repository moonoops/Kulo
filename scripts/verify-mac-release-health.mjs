// Pre-release offline deterministic Hub acceptance runner for an official macOS arm64 updater zip.
// Runs only in an Apple VirtualMac disposable VM; never executes candidate code outside the isolated probe.
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, constants, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { open } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  isVerifiedCandidateHealth, openCandidatePermits, previewHealthTrial, readReleaseIdentity,
  runApprovedHealthTrial, verifyMacApplication,
} from "../packages/recovery/dist/index.js";

const exec = promisify(execFile);
const CHECKS = ["receipt", "tool", "continuation", "publication", "history", "memory", "revocation"];
const ZIP_RE = /^Kulo-(.+)-darwin-arm64\.zip$/, VM_RE = /^VirtualMac\d+,\d+$/, CTRL_RE = /[\x00-\x1f\x7f]/;
const APP_DIRS = ["Contents", "Contents/Resources", "Contents/Resources/app"], TRIAL_TTL_MS = 120_000;

class VerifyError extends Error { constructor(message) { super(message); this.name = "VerifyError"; } }
const fail = (message) => { throw new VerifyError(message); };
const inside = (base, p) => { const r = relative(base, p); return r !== "" && r !== ".." && !r.startsWith("../") && !isAbsolute(r); };
const realDir = (base, p) => { try { const s = lstatSync(p); return !s.isSymbolicLink() && s.isDirectory() && realpathSync(p) === p && inside(base, p); } catch { return false; } };
const validApp = (u, b) => realDir(u, b) && APP_DIRS.every((d) => realDir(b, join(b, d)));
const sameId = (a, b) => a.id === b.id && a.version === b.version && a.inventoryHash === b.inventoryHash &&
  a.artifactHash === b.artifactHash && a.runtimeEntry === b.runtimeEntry && a.webDir === b.webDir;

async function assertDisposableVm() {
  const [maj, min] = process.versions.node.split(".").map((n) => parseInt(n, 10));
  if (process.platform !== "darwin" || process.arch !== "arm64" || !(maj > 22 || (maj === 22 && min >= 24))) fail("环境检查失败：仅支持 Node 22.24+ 的 macOS arm64 环境");
  const { stdout } = await exec("/usr/sbin/sysctl", ["-n", "hw.model"], { encoding: "utf8", timeout: 5_000 }).catch(() => fail("环境检查失败：无法读取硬件型号"));
  if (!VM_RE.test(stdout.trim())) fail("环境检查失败：仅允许在 Apple VirtualMac 一次性虚拟机中执行");
}

async function hashPlainFile(filePath, stage) {
  let lst;
  try { lst = lstatSync(filePath); } catch { fail(`${stage}失败：无法访问安装包`); }
  if (lst.isSymbolicLink() || !lst.isFile() || lst.size <= 0) fail(`${stage}失败：安装包不是普通文件`);
  const fh = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => fail(`${stage}失败：拒绝链接或不可读安装包`));
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.size <= 0) fail(`${stage}失败：安装包不是普通文件`);
    const hash = createHash("sha256");
    for await (const chunk of fh.createReadStream({ autoClose: false })) hash.update(chunk);
    const sha256 = hash.digest("hex");
    return { sha256, size: st.size, dev: st.dev, ino: st.ino };
  } finally { await fh.close(); }
}

export function assertHealthResult(result, subject) {
  const report = result?.report, rStatus = result?.receipt?.status;
  if (result?.status === "cancelled" || rStatus === "revoked" || rStatus === "expired") fail("健康试验失败：试验已取消或过期");
  if (result?.status === "denied") fail("健康试验失败：试验许可被拒绝");
  if (result?.status === "unavailable" || report?.status === "inconclusive") fail("健康试验失败：试验结果不确定");
  if (report?.reason === "artifact_changed") fail("健康试验失败：试验期间应用内容发生变化");
  const checks = report?.checks && typeof report.checks === "object" ? report.checks : null;
  const bad = checks ? CHECKS.filter((k) => checks[k] !== true) : [];
  if (bad.length > 0) fail(`健康试验失败：未通过检查（${bad.join("、")}）`);
  if (result?.status !== "completed" || rStatus !== "succeeded" || report?.formatVersion !== 1 ||
      report?.status !== "passed" || !checks || !isVerifiedCandidateHealth(report, subject)) fail("健康试验失败：未取得完整有效的验证回执");
}

export async function verifyMacReleaseHealth(zipPath) {
  let tmp = null, stage = "环境检查", succeeded = false;
  const ac = new AbortController(), onStop = () => ac.abort();
  process.once("SIGINT", onStop); process.once("SIGTERM", onStop);
  try {
    await assertDisposableVm();
    stage = "安装包校验";
    if (typeof zipPath !== "string" || !zipPath || zipPath.length > 4096 || CTRL_RE.test(zipPath) || zipPath.endsWith("/")) fail("安装包校验失败：路径无效");
    const zipAbs = resolve(zipPath), zipName = basename(zipAbs), match = ZIP_RE.exec(zipName);
    if (!match) fail("安装包校验失败：文件名不符合 Kulo macOS arm64 正式包规范");
    const beforeZip = await hashPlainFile(zipAbs, stage), zipReal = realpathSync(zipAbs);
    if (basename(zipReal) !== zipName) fail("安装包校验失败：拒绝符号链接安装包");
    stage = "解压安装包";
    tmp = mkdtempSync("/private/tmp/kulo-mac-health-"); chmodSync(tmp, 0o700);
    const tmpReal = realpathSync(tmp), unpackDir = join(tmpReal, "unpack"), stateDir = join(tmpReal, "state");
    mkdirSync(unpackDir, { mode: 0o700 }); mkdirSync(stateDir, { mode: 0o700 });
    await exec("/usr/bin/ditto", ["-x", "-k", zipReal, unpackDir], { timeout: 180_000, signal: ac.signal });
    const entries = readdirSync(unpackDir), bundle = join(unpackDir, "Kulo.app"), root = join(bundle, "Contents", "Resources", "app");
    if (entries.length !== 1 || entries[0] !== "Kulo.app") fail("解压安装包失败：压缩包内容不是单一 Kulo.app");
    if (!validApp(unpackDir, bundle)) fail("解压安装包失败：应用目录结构异常或包含链接");
    stage = "应用签名与清单校验";
    const identity = await verifyMacApplication(bundle);
    if (identity.version !== match[1] || identity.platform !== "darwin" || identity.arch !== "arm64") {
      fail("应用版本、平台或架构与待发布的更新包不一致。");
    }

    stage = "健康试验";
    const { authority, executor } = openCandidatePermits(stateDir);
    const plan = { root, identity, trialId: randomUUID(), decisionId: randomUUID(), ownerId: `mac-release-${randomUUID()}`,
      sessionId: randomUUID(), roundId: randomUUID(), recoveryEpoch: `mac-release-${randomUUID()}`, expiresAt: Date.now() + TRIAL_TTL_MS };
    // This single-use permit only runs the release workflow’s fixed offline fixture.
    const scope = previewHealthTrial(plan);
    if (scope.purpose !== "trial") fail("健康试验失败：许可用途无效");
    authority.decide(scope, "approved");
    const current = () => (validApp(unpackDir, bundle) ? { ...plan, identity: readReleaseIdentity(root) } : undefined);
    assertHealthResult(await runApprovedHealthTrial({ plan, executor, current, signal: ac.signal }), { trialId: plan.trialId, identity });
    stage = "完整性复核";
    if (!validApp(unpackDir, bundle)) fail("完整性复核失败：应用目录结构异常");
    if (!sameId(identity, await verifyMacApplication(bundle))) fail("完整性复核失败，应用签名或清单发生变化。");
    const afterZip = await hashPlainFile(zipAbs, stage);
    if (realpathSync(zipAbs) !== zipReal || afterZip.sha256 !== beforeZip.sha256 || afterZip.size !== beforeZip.size ||
        afterZip.dev !== beforeZip.dev || afterZip.ino !== beforeZip.ino) fail("完整性复核失败：试验期间安装包发生变化");
    if (ac.signal.aborted) fail("健康试验失败：试验已取消");
    succeeded = true;
    return Object.freeze({ formatVersion: 1, version: identity.version, archiveSha256: beforeZip.sha256, inventoryHash: identity.inventoryHash });
  } catch (err) {
    throw err instanceof VerifyError ? err : new VerifyError(ac.signal.aborted ? `${stage}失败：已取消` : `${stage}失败`);
  } finally {
    process.off("SIGINT", onStop); process.off("SIGTERM", onStop);
    if (tmp) { try { rmSync(tmp, { recursive: true, force: true, maxRetries: 2 }); } catch { if (succeeded) throw new VerifyError("清理临时目录失败"); } }
  }
}

const isCli = () => { try { return Boolean(process.argv[1]) && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1])); } catch { return false; } };
if (isCli()) {
  try {
    const args = process.argv.slice(2);
    if (args.length !== 2 || args[0] !== "--disposable-vm" || !args[1] || args[1].startsWith("-")) fail("参数检查失败：必须显式提供 --disposable-vm 与单一安装包路径");
    process.stdout.write(JSON.stringify(await verifyMacReleaseHealth(args[1])) + "\n");
  } catch (err) {
    process.stderr.write((err instanceof VerifyError ? err.message : "校验失败") + "\n");
    process.exitCode = 1;
  }
}
