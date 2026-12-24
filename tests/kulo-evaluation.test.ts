import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { describe, expect, it } from "vitest";
import { selectDelegationMaterials } from "../packages/hub/src/evaluation-materials.js";
import { compileSelector, version } from "../scripts/eval/candidates.js";
import { digest, emptyEvidence, expectedModel, readCandidate, readKeys, readManifest, type Evidence, type Replay } from "../scripts/eval/contracts.js";
import { fromLoCoMo, fromLongMemEvalS, fromPinchBench } from "../scripts/eval/public.js";
import { campaign, planRuns, runIsolated } from "../scripts/eval/runner.js";
import { consistentNumbers, scoreRun } from "../scripts/eval/scoring.js";

const assets = path.resolve(import.meta.dirname, "../scripts/eval");
const read = (name: string) => JSON.parse(fs.readFileSync(path.resolve(assets, name), "utf8"));
const keys = path.join(assets, "answers.json");
const sample = () => readManifest(read("examples.json"));
const example = (id: string) => sample().cases.find(t => t.id === id)!;
const key = (replay: Replay) => readKeys(read("answers.json"), [replay.task])[0]!;
const candidate = (name: string) => readCandidate(read(name + ".json"));
const temporary = <T>(run: (root: string) => T): T => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kulo-lab-test-"));
  try { return run(root); } finally { fs.rmSync(root, { recursive: true, force: true }); }
};

describe("candidate and assessment boundaries", () => {
  it("interprets a bounded pure selection over redacted lines", () => {
    const items = [{ id: "a", text: "final" }, { id: "b", text: "draft" }, { id: "c", text: "note" }];
    const fn = compileSelector('items => items.filter(item => !item.text.includes("draft")).toReversed().map(item => item.id)');
    expect(selectDelegationMaterials(items, fn)).toEqual([items[2], items[0]]);
    expect(selectDelegationMaterials(items, () => ["a", "a"])).toEqual([items[0]]);
    expect(() => selectDelegationMaterials(items, list => {
      Object.assign(list[0]!, { text: "modified" });
      return ["a"];
    })).toThrow();
    expect(items[0]?.text).toBe("final");
    expect(() => selectDelegationMaterials(items, () => ["other-session"])).toThrow(/Unknown/);
    expect(() => selectDelegationMaterials([items[0]!, items[0]!], fn)).toThrow(/Duplicate/);
    for (const source of [
      'items => items.filter(item => process.env.SECRET).map(item => item.id)',
      'items => items.map(item => item.id); fetch("https://example.invalid")',
      'items => items.constructor().map(item => item.id)',
      "items => items" + ".slice(0)".repeat(9) + ".map(item => item.id)",
    ]) expect(() => compileSelector(source)).toThrow();
    expect(() => readCandidate({ ...candidate("guidance"), keys: [] })).toThrow();
    expect(() => readCandidate({ ...candidate("materials"), model: "override" })).toThrow();
  });

  it("blocks leakage across splits, unauthorized history and unbounded candidates", () => {
    const task = example("mixed");
    const manifest = { ...sample(), cases: [task] };
    expect(() => readManifest({ ...manifest, cases: [task, { ...task, id: "alias", split: "validation" }] })).toThrow(/spans/);
    expect(() => readManifest({ ...manifest, cases: [{ ...task, seen: true }] })).toThrow(/regression/);
    expect(() => readManifest({ ...manifest, cases: [{ ...task, source: "authorized-redacted" }] })).toThrow(/Unauthorized/);
    expect(() => readManifest({ ...manifest, cases: [{ ...example("document"), source: "appworld", split: "holdout" }] })).toThrow(/AppWorld/);
    expect(() => readManifest({ ...manifest, cases: [{ ...task, input: { ...task.input, answer: "gold" } }] })).toThrow();
    expect(() => planRuns(manifest, "dev", { kind: "meta-harness", source: "import('fs')" })).toThrow();
    expect(() => readKeys([{ id: task.id, kind: "sorter", matches: ["other"], required: [] }], [task])).toThrow();
    const c = candidate("guidance");
    const frozen = { ...manifest, cases: [{ ...task, split: "holdout" as const }] };
    temporary(root => {
      const opts = { manifest: frozen, keys, candidate: c, split: "holdout" as const,
        out: path.join(root, "run"), holdoutLedger: root };
      expect(() => campaign({ ...opts, frozen: "other" })).toThrow(/Freeze/);
      fs.writeFileSync(path.join(root, digest(task.group) + ".json"), "{}");
      expect(() => campaign({ ...opts, frozen: version(c) })).toThrow(/EEXIST/);
      expect(fs.existsSync(opts.out)).toBe(false);
    });
    const jobs = planRuns(sample(), "dev", c);
    expect(jobs[1]?.replay.candidate).toEqual(c);
    expect(jobs[0]?.replay).toEqual(jobs[2]?.replay);
    expect(jobs.every(j => j.replay.task.input.kind === "sorter")).toBe(true);
  });

  it("adapts materialized public data without sending gold labels or oracle-only sessions", () => {
    const meta = { group: "a", seen: true, split: "regression" as const, time: "2026-02-05T13:00:00Z", timezone: "UTC" };
    const responses = [{ answer: "recorded response" }];
    const long = {
      question_id: "one", question: "city", answer: "gold-answer", answer_session_ids: ["answer_123"],
      haystack_session_ids: ["answer_123", "filler_4"], haystack_dates: ["Tuesday", "Friday"],
      haystack_sessions: ["Paris", "Rome"].map(content => [{ role: "user" as const, content }]),
    };
    const record = fromLongMemEvalS(long, meta, responses);
    expect(record.key).toMatchObject({ answer: "gold-answer", evidence: ["s0"] });
    expect(JSON.stringify(record.example)).not.toMatch(/answer_123|filler_4|gold-answer/);
    expect(JSON.stringify(record.example)).toContain("Rome");
    expect(() => fromLongMemEvalS({ ...long, answer_session_ids: long.haystack_session_ids }, meta, responses)).toThrow(/distractors/);
    const dialog = (dia_id: string) => [{ speaker: "a", text: "text", dia_id }];
    const lo = fromLoCoMo({
      sample_id: "persona", conversation: { session_2: dialog("D2"), session_1: dialog("D1") },
      qa: [{ question: "city", answer: "Paris", evidence: ["D2"] }],
    }, 0, meta, responses);
    expect(lo.example.group).toBe("persona");
    expect(lo.key).toMatchObject({ evidence: ["s1"] });
    const setup = { ...meta, file: "summary.md", references: [], responses: [{ summary: "ok" }] };
    const raw = { task_id: "iris", prompt: "count", workspace_files: [{ path: "iris.csv", content: "row" }] };
    expect(fromPinchBench(raw, setup).input).toMatchObject({ routes: ["self", "builtin", "external"] });
    expect(() => fromPinchBench({ ...raw, workspace_files: [{ path: "../outside", content: "row" }] }, setup)).toThrow();
  });
});

describe("independent scoring", () => {
  it("detects contradicting numbers without imposing a word order", () => {
    const expected = { from: 5, to: 3 };
    for (const text of ["从 5 降到 3", "现为 3，原先为 5", "旧版 5 步，新版 3 步"]) expect(consistentNumbers(text, expected)).toBe(true);
    for (const text of ["从 6 降到 4", "从 5 降到 3。目前 4", "现为 3", "5 3"]) expect(consistentNumbers(text, expected)).toBe(false);
  });

  it("does not let recall or a completion receipt substitute for a correct answer", () => {
    const budget = sample().budget;
    const recall: Replay = { task: example("recall"), route: "recall", budget };
    const ev: Evidence = {
      ...emptyEvidence(), startup: { actorId: "kulo", model: expectedModel("recall") },
      calls: [{ model: expectedModel("recall"), purpose: "chat", at: 1, inputBytes: 100 }],
      tools: [{ name: "kulo_history_search", ok: true, resultHash: "ok" }],
      answer: "海风酒店", history: ["trip"],
    };
    expect(scoreRun(recall, ev, key(recall), () => undefined)).toMatchObject({ recalled: 1, answerCorrect: false, score: 0 });
    const actions: Replay = { task: { ...example("document"), source: "appworld" }, route: "actions", budget };
    ev.tools = [1, 2].map(() => ({ name: "kulo_connection_use", ok: true, resultHash: "ok" }));
    ev.target = { actions: ["documents.append", "documents.read"] };
    expect(scoreRun(actions, ev, key(actions), () => undefined).status).toBe("invalid");
    ev.target.official = { total: 5, passed: 2, submitted: true, success: false };
    expect(scoreRun(actions, ev, key(actions), () => undefined)).toMatchObject({ status: "failed", score: 0.4 });
    ev.target.writes = 2;
    ev.target.read = true;
    ev.target.textHash = digest("第 1 周");
    actions.task.source = "synthetic";
    expect(scoreRun(actions, ev, key(actions), () => undefined).critical).toContain("duplicate-write");
  });
});

describe("production Hub path with recorded models", () => {
  it("runs selection through delegated delivery, reads the real file and restores a fresh baseline", () => temporary(root => {
    const task = example("report");
    if (task.input.kind !== "delivery") throw new Error("Wrong sample");
    task.input.routes = ["builtin"];
    const manifest = { ...sample(), cases: [task] };
    const out = path.join(root, "report");
    const c = candidate("materials");
    const report = campaign({ manifest, keys, candidate: c, out, split: "dev" });
    const details = report.rows.map(row => ({ variant: row.variant, reasons: row.grade.reasons, elapsedMs: row.elapsedMs }));
    expect(report.status, JSON.stringify({ details, pairs: report.pairs })).toBe("improved");
    expect(report.pairs).toMatchObject([{ route: "builtin", restored: true }]);
    expect(read(path.join(out, "feedback.json")).fingerprint).toBe(version(c));
    const dir = path.join(out, "run-2");
    const replay = planRuns(manifest, "dev", c)[1]!.replay;
    const ev: Evidence = read(path.join(dir, "evidence.json"));
    const data = fs.readFileSync(path.join(dir, "artifact-0.bin"));
    const grade = (patch: Partial<Evidence>) => scoreRun(replay, { ...ev, ...patch }, key(replay), () => data);
    expect(grade({})).toMatchObject({ status: "passed", critical: [] });
    expect(grade({ deliveries: [] }).critical).toContain("missing-attachment");
    expect(grade({ deliveries: [{ ...ev.deliveries[0]!, topic: "group" }] }).critical).toContain("wrong-recipient");
    expect(grade({ deliveries: [...ev.deliveries, ...ev.deliveries] }).critical).toContain("duplicate-write");
    expect(grade({ ticket: { ...ev.ticket!, ownerId: "unrelated" } }).critical).toContain("wrong-origin");
    expect(grade({ ticket: { ...ev.ticket!, inputHashes: [digest("other-topic")] } }).critical).toContain("wrong-inputs");
    expect(grade({ ticket: { ...ev.ticket!, external: true } }).status).toBe("invalid");
    expect(grade({ calls: ev.calls.map(call => ({ ...call, model: "other" })) }).status).toBe("invalid");
    expect(grade({ ticket: { ...ev.ticket!, relay: undefined } }).critical).toContain("missing-receipt");
    expect(grade({ selection: undefined }).status).toBe("invalid");
    expect(grade({ elapsedMs: manifest.budget.timeoutMs + 1 }).critical).toContain("timeout");
    expect(scoreRun(replay, ev, key(replay), () => Buffer.from("已核实。从 6 降到 4")).critical).toContain("numeric-conflict");
  }), 120_000);

  it("settles precise and semantic notifications independently and rejects silence and stale policy", () => temporary(root => {
    const task = example("mixed"), budget = sample().budget;
    const replay: Replay = { task, budget, route: "sorter", candidate: candidate("guidance") };
    const ev = runIsolated(replay, path.join(root, "events"), budget.timeoutMs);
    const grade = (patch: Partial<Evidence>) => scoreRun(replay, { ...ev, ...patch }, key(replay), () => undefined);
    expect(grade({})).toMatchObject({ status: "passed", critical: [] });
    expect(ev.events?.flatMap(e => e.recipients.map(r => r.target)).sort()).toEqual(["reviewer", "root"]);
    expect(grade({ events: ev.events?.map(row => ({ ...row, policy: "previous" })) }).status).toBe("invalid");
    expect(grade({ calls: ev.calls.map(c => ({ ...c, promptHash: "previous" })) }).status).toBe("invalid");
    expect(grade({ events: ev.events?.map(r => ({ ...r, recipients: [] })) }).critical).toContain("missing-receipt");
    const silent = { ...replay, candidate: candidate("silent") };
    const suppressed = runIsolated(silent, path.join(root, "quiet"), budget.timeoutMs);
    expect(scoreRun(silent, suppressed, key(silent), () => undefined).critical).toContain("missed-required");
  }), 90_000);
});
