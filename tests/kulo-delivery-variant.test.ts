import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, it } from "vitest";
import { planDeliveryVariant } from "../scripts/evolver/delivery-variant.mjs";

const read = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");
const scheduler = read("../packages/hub/src/scheduler-report.ts"), prompts = read("../packages/hub/src/prompts/events-and-jobs.ts");
const fixture = read("./helpers/evolver-delivery-guidance.ts"), moduleSrc = read("../scripts/evolver/delivery-variant.mjs");
const BASELINE = "For written reports compare the actual file against the summary, including figures, units and exclusions.";
const CANDIDATE = "For written reports, verify the before and after values, units, exclusions and difference in the actual attached file and its summary against the original sources.";
const REMAINDER = " If they disagree, withhold the file. Check the source and correct the deliverable before publishing it. Never just repeat one of the conflicting numbers.";
const STAGED = '      "Staged artifacts (pending review — NOT yet published to the user):",\n      JSON.stringify(attachmentItems),\n      ';
type Ctx = {
  cur: { executionVersion?: string; executionRoute?: object | null; originTopicId?: string; status: string; waiting?: object; externalExecution?: object; relayAssistant?: { mainBrain?: boolean }; latestReport?: { overflowAsset?: object }; memberExecution?: { scope: string; mode: string; previewOnly?: boolean; assistant: { mainBrain?: boolean } } };
  ownExecution?: boolean;
  report: { state: string; attachments?: readonly object[]; overflowAsset?: object; readOnlyViolation?: object; question?: string }; receipt: { combined?: readonly object[]; combinedPrimary?: object }; others: readonly object[]; isAcpOrigin: boolean; hasNativeSession?: boolean;
};
const baseCtx = (): Ctx => ({ cur: { executionVersion: "member-v1", originTopicId: "root", status: "ready", memberExecution: { scope: "private", mode: "delegated", previewOnly: false, assistant: { mainBrain: false } } }, report: { state: "ready", attachments: [{ id: "a1" }] }, receipt: {}, others: [], isAcpOrigin: false, hasNativeSession: false });
const S_ATOMS: Record<string, (c: Ctx) => boolean> = {
  'cur.executionVersion === "member-v1"': (c) => c.cur.executionVersion === "member-v1", "cur.executionRoute === undefined": (c) => c.cur.executionRoute === undefined,
  'cur.originTopicId === "root"': (c) => c.cur.originTopicId === "root", "!isAcpOrigin": (c) => !c.isAcpOrigin, 'cur.status === "ready"': (c) => c.cur.status === "ready",
  'report.state === "ready"': (c) => c.report.state === "ready", 'cur.memberExecution?.scope === "private"': (c) => c.cur.memberExecution?.scope === "private", 'cur.memberExecution.mode === "delegated"': (c) => c.cur.memberExecution?.mode === "delegated",
  "!cur.memberExecution.previewOnly": (c) => !c.cur.memberExecution?.previewOnly, "!cur.memberExecution.assistant.mainBrain": (c) => !c.cur.memberExecution?.assistant.mainBrain, "!cur.externalExecution": (c) => !c.cur.externalExecution,
  "!hasNativeSession": (c) => !c.hasNativeSession, "!cur.relayAssistant?.mainBrain": (c) => !c.cur.relayAssistant?.mainBrain, "!others.length": (c) => !c.others.length,
  "!receipt.combined?.length": (c) => !c.receipt.combined?.length, "!receipt.combinedPrimary": (c) => !c.receipt.combinedPrimary, "!report.overflowAsset": (c) => !c.report.overflowAsset,
  "!cur.latestReport?.overflowAsset": (c) => !c.cur.latestReport?.overflowAsset, "!report.readOnlyViolation": (c) => !c.report.readOnlyViolation, "!report.question": (c) => !c.report.question,
  "!cur.waiting": (c) => !c.cur.waiting, "Boolean(report.attachments?.length)": (c) => Boolean(c.report.attachments?.length),
};
const P_ATOMS: Record<string, (c: Ctx, f: boolean) => boolean> = {
  "!params.ownExecution": (c) => !c.ownExecution,
  "params.deliveryReportVariant": (_c, f) => f, 'report.state === "ready"': (c) => c.report.state === "ready", "!ov": (c) => !c.report.overflowAsset,
  "!rv": (c) => !c.report.readOnlyViolation, "!params.previewOnly": (c) => !c.cur.memberExecution?.previewOnly, "!acpMainBrain": (c) => !c.isAcpOrigin,
};
const evalAll = <A extends unknown[]>(expr: string, map: Record<string, (...a: A) => boolean>, ...args: A) =>
  expr.split("&&").map((s) => s.trim()).every((k) => { const fn = map[k]; assert.ok(fn, "未知守卫: " + k); return fn(...args); });
const parsePrompt = (src: string) => {
  const idx = src.indexOf(STAGED); assert.ok(idx >= 0, "缺少 staged artifacts 块");
  const m = (src.slice(idx + STAGED.length).split("\n", 1)[0] ?? "").match(/^\(([^?]+)\s+\?\s+("(?:\\.|[^"\\])*")\s+:\s+("(?:\\.|[^"\\])*")\)\s+\+\s+("(?:\\.|[^"\\])*"),$/);
  assert.ok(m, "条件引导表达式格式错误"); return { guard: m[1]!, cand: JSON.parse(m[2]!) as string, base: JSON.parse(m[3]!) as string, rem: JSON.parse(m[4]!) as string };
};

describe("planDeliveryVariant", () => {
  it("builds frozen variant with path-bound SHA256 hashes, primary-only flag and no fs access", () => {
    assert.ok(fixture.includes(BASELINE) && fixture.includes(CANDIDATE)); assert.doesNotMatch(moduleSrc, /node:fs|from\s+["']fs["']/);
    const plan = planDeliveryVariant({ scheduler, prompts, replacement: CANDIDATE });
    assert.ok(Object.isFrozen(plan)); assert.deepEqual(Object.keys(plan).sort(), ["candidateHash", "parentHash", "prompts", "scheduler"]);
    const pairHash = (s: string, p: string) => createHash("sha256").update(JSON.stringify([["packages/hub/src/scheduler-report.ts", s], ["packages/hub/src/prompts/events-and-jobs.ts", p]])).digest("hex");
    assert.ok(/^[0-9a-f]{64}$/.test(plan.parentHash) && /^[0-9a-f]{64}$/.test(plan.candidateHash) && plan.parentHash !== plan.candidateHash);
    assert.deepEqual([plan.parentHash, plan.candidateHash], [pairHash(scheduler, prompts), pairHash(plan.scheduler, plan.prompts)]);
    assert.ok(plan.scheduler.includes('noStagedFiles, deliveryReportVariant, ownExecution: cur.executionRoute?.kind === "own",'));
    assert.ok(plan.scheduler.includes("artifactPreviews: await reportArtifactPreviews(tx, cur, deps.uploads),"));
    assert.ok(plan.scheduler.includes("brief: inlineBrief ?? await readOwnExecutionBrief("));
    assert.equal(plan.scheduler.slice(plan.scheduler.indexOf("    const peers = others.map(t => {")), scheduler.slice(scheduler.indexOf("    const peers = others.map(t => {")));
    assert.equal(plan.prompts.split("deliveryReportVariant?: boolean;").length - 1, 1);
  });
  it("limits the candidate to unambiguous historical member-v1 relays and leaves own delivery unchanged", () => {
    const plan = planDeliveryVariant({ scheduler, prompts, replacement: CANDIDATE });
    const guard = plan.scheduler.match(/const deliveryReportVariant = ([\s\S]*?);/)?.[1]; assert.ok(guard);
    for (const version of ["member-v1", "member-v2", "unknown", undefined]) {
      for (const route of [undefined, { kind: "own" }, { kind: "assignment", parentId: "parent", parentEpoch: 1 }, {}, null]) {
        const c = baseCtx();
        if (version === undefined) delete c.cur.executionVersion;
        else c.cur.executionVersion = version;
        if (route !== undefined) c.cur.executionRoute = route;
        assert.equal(evalAll(guard, S_ATOMS, c), version === "member-v1" && route === undefined);
      }
    }
    assert.equal(evalAll(parsePrompt(plan.prompts).guard, P_ATOMS, { ...baseCtx(), ownExecution: true }, true), false);
    const ownBlock = (src: string) => src.slice(src.indexOf('"Chat attachments (check publication per item):"'), src.indexOf(STAGED));
    assert.ok(ownBlock(prompts).length > 0);
    assert.equal(ownBlock(plan.prompts), ownBlock(prompts));
  });
  it("keeps hostile-looking inert input verbatim as plain JSON literal and scopes Arm A/B strictly", () => {
    const hostile = 'Check? "; process.exit(1); `${1+1}` \\ \' /* */ $& $$ $` $\'';
    const h = parsePrompt(planDeliveryVariant({ scheduler, prompts, replacement: hostile }).prompts);
    assert.deepEqual([h.cand, h.base, h.rem], [hostile, BASELINE, REMAINDER]);
    const plan = planDeliveryVariant({ scheduler, prompts, replacement: CANDIDATE });
    const sExpr = plan.scheduler.match(/const deliveryReportVariant = ([\s\S]*?);/)?.[1]; assert.ok(sExpr);
    const p = parsePrompt(plan.prompts);
    const render = (arm: "A" | "B", c: Ctx) => (evalAll(p.guard, P_ATOMS, c, arm === "B" && evalAll(sExpr, S_ATOMS, c)) ? p.cand : p.base) + p.rem;
    assert.equal(render("A", baseCtx()), BASELINE + REMAINDER);
    assert.equal(render("B", baseCtx()), CANDIDATE + REMAINDER);
    assert.equal(evalAll(p.guard, P_ATOMS, { ...baseCtx(), isAcpOrigin: true }, true), false);
    const edits: Array<(c: Ctx) => void> = [
      (c) => { c.cur.originTopicId = "topic-2"; }, (c) => { c.isAcpOrigin = true; }, (c) => { c.cur.status = "waiting"; }, (c) => { c.report.state = "blocked"; },
      (c) => { delete c.cur.memberExecution; }, (c) => { c.cur.memberExecution!.scope = "group"; }, (c) => { c.cur.memberExecution!.mode = "direct"; }, (c) => { c.cur.memberExecution!.previewOnly = true; },
      (c) => { c.cur.memberExecution!.assistant.mainBrain = true; }, (c) => { c.cur.externalExecution = {}; }, (c) => { c.hasNativeSession = true; }, (c) => { c.cur.relayAssistant = { mainBrain: true }; },
      (c) => { c.others = [{}]; }, (c) => { c.receipt.combined = [{}]; }, (c) => { c.receipt.combinedPrimary = {}; }, (c) => { c.report.overflowAsset = {}; },
      (c) => { c.cur.latestReport = { overflowAsset: {} }; }, (c) => { c.report.readOnlyViolation = {}; }, (c) => { c.report.question = "?"; }, (c) => { c.cur.waiting = {}; }, (c) => { c.report.attachments = []; },
    ];
    for (const edit of edits) { const c = baseCtx(); edit(c); assert.equal(render("B", c), BASELINE + REMAINDER); }
  });
  it("rejects missing or duplicate anchors, unchanged text, controls, bounds and double-apply in Chinese", () => {
    const plan = planDeliveryVariant({ scheduler, prompts, replacement: CANDIDATE });
    const call = (o: { scheduler?: string; prompts?: string; replacement?: string }) => () => planDeliveryVariant({ scheduler: o.scheduler ?? scheduler, prompts: o.prompts ?? prompts, replacement: o.replacement ?? CANDIDATE });
    const dupPrimary = scheduler + "\n" + scheduler.slice(scheduler.indexOf("    const relayText = formatWorkerRelayMessage"), scheduler.indexOf("    const peers = others.map"));
    for (const fn of [
      call({ scheduler: scheduler.replace("formatWorkerRelayMessage(compact({", "other({") }), call({ scheduler: dupPrimary }),
      call({ scheduler: scheduler.replace('ownExecution: cur.executionRoute?.kind === "own"', 'ownExecution: false') }),
      call({ scheduler: scheduler.replace("reportArtifactPreviews(tx, cur, deps.uploads)", "[]") }),
      call({ scheduler: scheduler.replace("brief: inlineBrief ?? await readOwnExecutionBrief", "brief: await readOwnExecutionBrief") }),
      call({ prompts: prompts.replace("ownExecution?: boolean;", "") }),
      call({ prompts: prompts.replace(BASELINE, "drifted") }), call({ prompts: prompts + "\n" + BASELINE }), call({ prompts: prompts.replace("cannotResume?: boolean;", "") }),
      call({ replacement: BASELINE }), call({ replacement: "" }), call({ replacement: "   " }), call({ replacement: "x".repeat(321) }),
      call({ replacement: "a\nb" }), call({ replacement: "a\rb" }), call({ replacement: "a\tb" }), call({ replacement: "a\0b" }), call({ replacement: "a\u2028b" }),
      call({ scheduler: plan.scheduler, prompts: plan.prompts }), () => Reflect.apply(planDeliveryVariant, null, [{ scheduler, prompts, replacement: 123 }]),
    ]) assert.throws(fn, /[\u4e00-\u9fff]/);
  });
});
