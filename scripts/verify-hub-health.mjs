// Run with the project's Node after pnpm build, using the dependencies from a local macOS desktop build.
// Only the disposable synthetic fixture is executed. No Electron launch, existing Hub data, or candidate input.
import { throws } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { assertHealthResult } from "./verify-mac-release-health.mjs";
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createReleaseManifest, openCandidatePermits, previewHealthTrial,
  readReleaseIdentity, runApprovedHealthTrial, writeReleaseManifest,
} from "../packages/recovery/dist/index.js";

const PACKAGES = ["hub", "env", "protocol", "recovery"];
const CHECKS = ["receipt", "tool", "continuation", "publication", "history", "memory", "revocation"];
const SNAPSHOT_REL = "dist/desktop/Kulo-darwin-arm64/Kulo.app/Contents/Resources/app/node_modules";

class VerifyError extends Error { constructor(code) { super(); this.code = code; } }
const fail = (code) => { throw new VerifyError(code); };
const inside = (base, p) => { const r = relative(base, p); return r !== "" && r !== ".." && !r.startsWith("../") && !isAbsolute(r); };
const isRealDir = (p) => { const st = lstatSync(p); return !st.isSymbolicLink() && st.isDirectory(); };
const cpClone = (src, dst) => execFileSync("/bin/cp", ["-cR", src, dst], { stdio: "ignore" });
const resolveInside = (base, relPath) => {
  const target = realpathSync(join(base, relPath));
  if (!inside(base, target)) fail("构建文件指向目录外");
  return target;
};

let tmp = null, stage = "环境检查";
const fmtChecks = (checks) => CHECKS.map((k) => `${k} ${checks[k] ? "通过" : "失败"}`).join("、");

try {
  const [maj, min] = process.versions.node.split(".").map((n) => parseInt(n, 10));
  if (process.platform !== "darwin" || !(maj > 22 || (maj === 22 && min >= 24)) || process.argv.length !== 2) fail("环境或参数不符");
  const repo = fileURLToPath(new URL("../", import.meta.url));
  const repoReal = realpathSync(repo);
  stage = "克隆快照";
  const snapshot = resolveInside(repoReal, SNAPSHOT_REL);
  if (!isRealDir(snapshot)) fail("快照目录缺失");
  tmp = mkdtempSync("/private/tmp/kulo-hub-health-");
  mkdirSync(join(tmp, "fixture"), { mode: 0o700 });
  const root = realpathSync(join(tmp, "fixture"));
  cpClone(snapshot, join(root, "node_modules"));

  stage = "校验并替换构建产物";
  const swaps = PACKAGES.map((name) => {
    const pkgDir = resolveInside(root, `node_modules/@kulo/${name}`);
    const dstDist = join(pkgDir, "dist"), srcDist = resolveInside(repoReal, `packages/${name}/dist`);
    if (!isRealDir(pkgDir) || !isRealDir(dstDist) || !isRealDir(srcDist)) fail("包或dist非目录");
    return [name, srcDist, dstDist];
  });
  for (const [name, srcDist, dstDist] of swaps) {
    renameSync(dstDist, join(tmp, "old-" + name));
    cpClone(srcDist, dstDist);
  }

  stage = "构造样例与清单";
  mkdirSync(join(root, "dist"), { recursive: true });
  mkdirSync(join(root, "web", "dist"), { recursive: true });
  writeFileSync(join(root, "package.json"), '{"name":"kulo-fixture","private":true,"version":"0.2.0","type":"module"}\n');
  writeFileSync(join(root, "dist", "runtime.js"), "export {};\n");
  writeFileSync(join(root, "web", "dist", "index.html"), "<!doctype html><html><body><main></main></body></html>\n");
  const { authority, executor } = openCandidatePermits(join(tmp, "state"));
  async function trial() {
    writeReleaseManifest(root, await createReleaseManifest(root, { version: "0.2.0", kind: "custom" }));
    const plan = {
      root, identity: readReleaseIdentity(root), trialId: randomUUID(), decisionId: randomUUID(), ownerId: "synthetic",
      sessionId: randomUUID(), roundId: randomUUID(), recoveryEpoch: "fixture", expiresAt: Date.now() + 120000,
    };
    const opts = { plan, executor, current: () => plan };
    if ((await runApprovedHealthTrial(opts)).status !== "denied") fail("未经授权仍可执行");
    authority.decide(previewHealthTrial(plan), "approved");
    const result = await runApprovedHealthTrial(opts);
    if ((await runApprovedHealthTrial(opts)).status !== "denied") fail("授权被重复使用");
    return { result, plan };
  }

  stage = "正常回复试验";
  const { result: good, plan: goodPlan } = await trial();
  assertHealthResult(good, goodPlan);
  throws(() => assertHealthResult(structuredClone(good), goodPlan));
  const checks = Object.fromEntries(CHECKS.map((k) => [k, good.report?.checks?.[k] === true]));
  if (good.status !== "completed" || good.report?.status !== "passed" ||
      good.receipt?.status !== "succeeded" || CHECKS.some((k) => !checks[k])) fail("正常回复未通过");

  // Simulate a loss after publication. The durable Hub records the reply, but the displayed text is empty.
  stage = "空白回复对照";
  const hubDist = resolveInside(root, "node_modules/@kulo/hub/dist");
  const entry = join(hubDist, "index.js");
  if (!lstatSync(entry).isFile()) fail("Hub 入口无效");
  renameSync(entry, join(hubDist, "original-index.js"));
  writeFileSync(entry, `
    export * from "./original-index.js";
    import { KuloHub as Hub } from "./original-index.js";
    export class KuloHub {
      static async open(options) {
        const hub = await Hub.open(options);
        const read = hub.getTopicView.bind(hub);
        hub.getTopicView = async (...args) => {
          const view = await read(...args);
          return { ...view, messages: view.messages.map(m => m.role === "assistant" ? { ...m, text: "" } : m) };
        };
        return hub;
      }
    }
  `, { flag: "wx" });
  const { result: blank, plan: blankPlan } = await trial();
  throws(() => assertHealthResult(blank, blankPlan), /publication/);
  throws(() => assertHealthResult(good, blankPlan));
  if (blank.status !== "failed" || blank.receipt?.status !== "failed" || blank.report?.reason !== "business_check" ||
      CHECKS.some(k => blank.report?.checks?.[k] !== (k !== "publication"))) fail("未能单独识别空白回复");
  console.log(`通过（未授权拒绝、授权限一次、空白回复被拦截） ${fmtChecks(checks)}`);
} catch (err) {
  console.error(`未通过（${err instanceof VerifyError ? err.code : stage + "失败"}）`);
  process.exitCode = 1;
} finally {
  if (tmp) {
    try { rmSync(tmp, { recursive: true, force: true, maxRetries: 2 }); }
    catch { console.error("临时样例清理失败"); process.exitCode = 1; }
  }
}
