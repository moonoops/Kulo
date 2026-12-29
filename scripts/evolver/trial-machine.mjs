import { execFile } from "node:child_process";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { join } from "node:path";
import { desktopReviewOwner } from "../../packages/hub/src/customization-owner.ts";
import { customizationDiff } from "../../packages/hub/src/customization-review.ts";

const run = promisify(execFile);

export function trialOwner(bundle) {
  const resources = join(bundle, "Contents/Resources");
  const askOwner = desktopReviewOwner(join(resources, "app"), join(resources, "runtime/node"));
  return ({ scope, target, edits, steps, tests }, signal) => {
    const diff = customizationDiff(edits.map(e => ({ path: e.path, before: e.original, after: e.proposed })), text => text);
    const order = steps.map(s => `${tests?.[s.caseId - 1] ?? "H" + s.caseId} / ${s.arm}`).join("\n");
    const details = [
      `试验机  ${target}`, "A 原版 / B 候选", order,
      "向试验机传送所改文件的候选全文和选题。离线执行，不安装。", "", diff,
    ].join("\n");
    return askOwner({
      scope: { operation: "trial", baseHash: scope.sourceHash, sourceDigest: scope.contentHash }, diff: details,
    }, signal);
  };
}

export function copyOwner(bundle) {
  const resources = join(bundle, "Contents/Resources");
  const askOwner = desktopReviewOwner(join(resources, "app"), join(resources, "runtime/node"));
  return ({ scope, target, edits, operation, cases, outcome }, signal) => {
    const evidence = outcome.status === "checked" ? outcome.results.map(row =>
      `${cases[row.caseId - 1]} / ${row.arm}  通过 ${row.passed}，失败 ${row.failed}，跳过 ${row.skipped}${row.success ? "" : "（进程未通过）"}`
    ) : [`合成交付 ${cases.join("、")}，通过 ${outcome.assessment.passed}/${outcome.assessment.total}`,
      ...outcome.assessment.failures.map(row => `H${row.caseId} / ${row.arm} 未通过`)];
    const context = [`开发副本  ${target} （${scope.targetHash.slice(0, 12)}）`, "原试验  A 原版 / B 候选", ...evidence, "", ""].join("\n");
    const diff = customizationDiff(edits.map(e => ({ path: e.path, before: e.original, after: e.proposed })), text => text, context);
    return askOwner({ scope: { operation, baseHash: scope.sourceHash, sourceDigest: scope.contentHash }, diff }, signal);
  };
}

// A pre-provisioned, disposable guest. Only the operator can name its SSH
// profile. The remote command is constant and input is never shell text.
export async function dispatchGuest(target, step, signal) {
  if (!/^[a-zA-Z0-9][\w.-]{0,95}$/.test(target)) throw new Error("试验机名称无效。");
  const proc = run("/usr/bin/ssh", [
    "-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ForwardAgent=no",
    "-o", "ClearAllForwardings=yes", "-o", "ConnectTimeout=10", "--", target,
    'cd "$HOME/kulo-trial" && exec ./node --import tsx scripts/evolver/guest.mjs',
  ], { signal, timeout: 240_000, maxBuffer: 8 * 1024 * 1024 });
  const [{ stdout }] = await Promise.all([proc, pipeline([Buffer.from(JSON.stringify(step))], proc.child.stdin)]);
  return JSON.parse(stdout);
}
