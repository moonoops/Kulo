import { z } from "zod";

// Source proposals are inert text. This only narrows file discovery, never
// gives permission to edit, run, or install a package.
export function isPackageSource(path: string): boolean {
  return /^packages\/[^/]+\/src\/.+/.test(path) && !/[\\:\x00-\x1f\x7f]/.test(path)
    && path.split("/").every(part => part && !part.startsWith(".") && part !== "node_modules");
}

const text = z.string().refine(s => !/[\0\uD800-\uDFFF]/u.test(s));
const schema = z.strictObject({
  format: z.literal("kulo-source-v1"),
  edits: z.array(z.strictObject({
    path: z.string().refine(isPackageSource),
    before: z.string().regex(/^[0-9a-f]{64}$/),
    find: text.min(1),
    replace: text,
  })).min(1),
});
export type SourceProposal = z.infer<typeof schema>;

export function parseSourceProposal(value: unknown): SourceProposal {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error("源码方案格式无效，请核对路径、原文件摘要及替换内容。");
  return parsed.data;
}

// Resolve every span in the original text, then assemble each file once.
// A proposal describes a change. It carries no grant to write or run it.
export function materializeSourceProposal(proposal: SourceProposal, files: ReadonlyMap<string, { digest: string; text: string }>) {
  const grouped = new Map<string, { start: number; end: number; replace: string }[]>();
  for (const { path, before, find, replace } of proposal.edits) {
    const file = files.get(path);
    if (!file || file.digest !== before) throw new Error("当前源码与方案的基线不一致，请重新核对。");
    const start = file.text.indexOf(find);
    if (start < 0 || file.text.indexOf(find, start + 1) >= 0) throw new Error("请提供只能匹配一处的原文。");
    const spans = grouped.get(path) ?? [];
    spans.push({ start, end: start + find.length, replace });
    grouped.set(path, spans);
  }
  return [...grouped].map(([path, spans]) => {
    const { digest: before, text: original } = files.get(path)!;
    let offset = 0, text = "";
    for (const span of spans.sort((a, b) => a.start - b.start)) {
      if (span.start < offset) throw new Error("替换范围重叠，请合并后重试。");
      text += original.slice(offset, span.start) + span.replace;
      offset = span.end;
    }
    text += original.slice(offset);
    if (original === text) throw new Error("替换没有改变文件内容。");
    return { path, before, text };
  });
}

// Only aggregate results travel back to the conversation. No program output,
// local paths, VM logs or instructions from a candidate enter the report.
export const sourceCopyStatus = z.enum(["original", "copied", "restored", "changed", "unknown", "cancelled", "owner_unavailable", "unavailable"]);
export type SourceCopyStatus = z.infer<typeof sourceCopyStatus>;
export type SourceCopyAction = "source_apply" | "source_restore" | "source_status";

const inputId = z.string().regex(/^[a-f0-9]{64}$/);
const trialBuild = z.strictObject({ baseline: inputId, candidate: inputId }).refine(b => b.baseline !== b.candidate);
export type TrialBuild = z.infer<typeof trialBuild>;
export const sourceTrialPreview = z.strictObject({
  build: trialBuild.optional(),
  type: z.literal("review"), id: z.uuid(), target: z.string().regex(/^[a-zA-Z0-9][\w.-]{0,95}$/),
  source: z.string().regex(/^[a-f0-9]{64}$/), expiresAt: z.number().int().positive(),
});
export const isProjectTest = (name: string) =>
  /^(?:tests\/|packages\/[\w.-]+\/(?:src|test)\/)[\p{L}\p{N}._/-]+\.test\.tsx?$/u.test(name)
  && name.split("/").every(part => part && !part.startsWith(".") && part !== "node_modules");

export const sourceTrialCases = z.union([
  z.array(z.number().int().positive()).min(1),
  z.array(z.string().refine(isProjectTest)).min(1),
]).refine(cases => new Set<string | number>(cases).size === cases.length);
export type SourceTrialCases = z.infer<typeof sourceTrialCases>;
const trialStep = z.strictObject({ caseId: z.number().int().positive(), arm: z.enum(["A", "B"]) });
const count = z.number().int().nonnegative();
export const projectTestResult = trialStep.extend({
  passed: count, failed: count, skipped: count, success: z.boolean(), failedLines: z.array(z.number().int().positive()),
}).strict();
export const sourceTrialOutcome = z.discriminatedUnion("status", [
  z.strictObject({ status: z.enum(["denied", "cancelled", "owner_unavailable"]) }),
  z.strictObject({ status: z.enum(["failed", "interrupted"]), failedStep: trialStep.optional() }),
  z.strictObject({ status: z.literal("checked"), results: z.array(projectTestResult) }),
  z.strictObject({ status: z.literal("completed"), assessment: z.strictObject({
    outcome: z.enum(["regression", "incomplete", "retain_baseline", "further_review"]),
    passed: z.number().int().nonnegative(), total: z.number().int().positive(), calls: z.number().int().nonnegative(),
    failures: z.array(trialStep),
  }) }),
]);
