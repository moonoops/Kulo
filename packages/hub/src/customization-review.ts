import { UI_LIMITS } from "@kulo/protocol";
import type { RecoveryManager } from "@kulo/recovery";
import { CustomizationError, type CustomizationFileChange } from "./customization-source.js";

export interface CustomizationScope {
  operation: "validate" | "apply" | "withdraw";
  withdrawal?: Parameters<RecoveryManager["withdrawCustomization"]>[0];
  baseReleaseId: string;
  baseHash: string;
  sourceDigest: string;
  artifact?: { releaseId: string; hash: string; manifestDigest: string; checks: string[] };
}

// Revisions store cumulative edits from a shared base. Recover just the approved step,
// including files added, deleted, or restored to their unmodified contents.
export function customizationStep(prior: CustomizationFileChange[], selected: CustomizationFileChange[]) {
  const left = new Map(prior.map(c => [c.path, c]));
  const right = new Map(selected.map(c => [c.path, c]));
  const changes: CustomizationFileChange[] = [];
  for (const path of [...new Set([...left.keys(), ...right.keys()])].sort()) {
    const a = left.get(path), b = right.get(path);
    const before = a ? a.after : b!.before, after = b ? b.after : a!.before;
    if (before !== after) changes.push({ path, before, after });
  }
  return changes;
}

// Show every changed span in the trusted review card, excluding only the
// identical prefix and suffix. Never silently approve a truncated file list.
export function customizationDiff(changes: CustomizationFileChange[], redact: (s: string) => string, context = "") {
  let result = context;
  for (const { path, before, after } of changes) {
    const a = before?.split("\n") ?? [], b = after?.split("\n") ?? [];
    const limit = Math.min(a.length, b.length);
    let start = 0, end = 0;
    while (start < limit && a[start] === b[start]) start++;
    while (end < limit - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
    result += `--- ${before === null ? "/dev/null" : path}\n+++ ${after === null ? "/dev/null" : path}\n@@ ${start + 1} @@\n`;
    for (let i = start; i < a.length - end; i++) result += "-" + a[i] + "\n";
    for (let i = start; i < b.length - end; i++) result += "+" + b[i] + "\n";
    if (result.length > UI_LIMITS.text) {
      throw new CustomizationError("customization_review_limit", "本次差异无法完整展示，请拆成更小的修改再提交。", 400);
    }
  }
  return redact(result);
}
