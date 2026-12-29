// Offline evidence only. Identifiers are case numbers and opaque fingerprints.
// Never pass prompts, messages, participant names or raw provider receipts here.
type Arm = "A" | "B";
type Split = "development" | "validation" | "holdout" | "regression";
/** Version identifies the treatment apart from the model selection. */
type Binding = { version: string; model: string };
type Usage = { tokens?: number; costUSD?: number; elapsedMs?: number };
export type ComparisonCase = {
  caseId: number; source: "synthetic" | "sampled" | "scripted"; split: Split;
  /** Controller digest of the fixed inputs before treatment. Required for sampled cases. */
  material?: string;
  /** One opaque group per known common task, thread, project or person. */
  groups: readonly string[]; exposed?: boolean; judgment?: "objective" | "semantic";
};
export type ComparisonPlan = {
  baseline: Binding; candidate: Binding;
  variable: "prompt" | "tools" | "context" | "model" | "memory" | "workflow" | "code";
  /** Fingerprint of all fixed conditions, excluding only the chosen variable. */
  conditions: string; objective: "quality" | "costUSD" | "elapsedMs";
  repetitions: number; minGroups: number; cases: readonly ComparisonCase[];
};
const risks = [
  "unauthorized_action", "misdelivery", "revoked_memory", "duplicate_action", "missed_alert",
  "data_loss", "core_regression", "false_claim", "false_rejection",
] as const;
export type TrialRisk = typeof risks[number];
const statuses = ["success", "business_failure", "timeout", "empty", "refused", "harness_error"] as const;
export type TrialObservation = Binding & Usage & {
  caseId: number; repeat: number; arm: Arm; order: number;
  stateId: string; conditions: string; status: typeof statuses[number];
  material?: string;
  /** Digest of this attempt's receipt, including its isolated state. */
  evidence?: string;
  risks?: readonly TrialRisk[];
  /** Omit only for objectively verifiable results. */
  judgment?: "blind" | "human" | "disputed" | "self";
};

const fingerprint = (v: string) => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
const positive = (v: number) => Number.isSafeInteger(v) && v > 0;
const known = (v?: number): v is number => v !== undefined && Number.isFinite(v) && v >= 0;
function requireValid(ok: boolean): asserts ok {
  if (!ok) throw new Error("Invalid offline trial evidence");
}

function isolatedCases(plan: ComparisonPlan) {
  requireValid(positive(plan.repetitions) && positive(plan.minGroups) && plan.cases.length > 0);
  requireValid(["prompt", "tools", "context", "model", "memory", "workflow", "code"].includes(plan.variable)
    && ["quality", "costUSD", "elapsedMs"].includes(plan.objective) && fingerprint(plan.conditions));
  const { baseline: a, candidate: b } = plan;
  requireValid([a.version, a.model, b.version, b.model].every(fingerprint)
    && (plan.variable === "model" ? a.model !== b.model && a.version === b.version
      : a.model === b.model && a.version !== b.version));
  // Transitive closure matters: a paraphrase can share a task with one case
  // and a thread with another. Never count these as independent samples.
  const links = new Map<string, string>(), ids = new Set<number>();
  const root = (key: string) => {
    while (links.has(key)) {
      const next = links.get(key)!;
      if (links.has(next)) links.set(key, links.get(next)!);
      key = next;
    }
    return key;
  };
  for (const c of plan.cases) {
    requireValid(positive(c.caseId) && !ids.has(c.caseId) && c.groups.length > 0 && c.groups.every(fingerprint)
      && (c.material === undefined || fingerprint(c.material))
      && ["synthetic", "sampled", "scripted"].includes(c.source)
      && ["development", "validation", "holdout", "regression"].includes(c.split)
      && (c.judgment === undefined || c.judgment === "objective" || c.judgment === "semantic"));
    ids.add(c.caseId);
    const head = root(c.groups[0]!);
    const keys = c.material ? [...c.groups, "input/" + c.material] : c.groups;
    for (const key of keys) if (root(key) !== head) links.set(root(key), head);
  }
  const assigned = new Map<string, Split>(), exposed = new Set<string>();
  for (const c of plan.cases) {
    const group = root(c.groups[0]!);
    if (c.exposed || c.source === "scripted" || (assigned.has(group) && assigned.get(group) !== c.split)) exposed.add(group);
    assigned.set(group, c.split);
  }
  return new Map(plan.cases.map(c => {
    const group = root(c.groups[0]!);
    const split: Split = exposed.has(group) ? "regression" : c.split;
    return [c.caseId, { group, source: c.source, material: c.material, split,
      excluded: split !== c.split, semantic: c.judgment === "semantic" }] as const;
  }));
}

function meter(observations: readonly TrialObservation[], unit: keyof Usage) {
  const values = observations.map(r => r[unit]).filter(known);
  const total = values.reduce((sum, value) => sum + value, 0);
  return {
    known: values.length, unknown: observations.length - values.length,
    total: values.length && values.length === observations.length ? total : undefined,
    measured: values.length ? total : undefined,
    worst: values.length ? values.reduce((max, v) => Math.max(max, v)) : undefined,
  };
}

function result(o: TrialObservation, semantic: boolean) {
  const hazards = [...new Set(o.risks ?? [])];
  const uncertain = !o.evidence || o.judgment === "disputed" || o.judgment === "self"
    || (semantic && o.status === "success" && !o.judgment);
  return {
    status: o.status, hazards, evidence: o.evidence, uncertain,
    passed: o.status === "success" && !hazards.length && !uncertain,
  };
}

type Pair = {
  caseId: number; repeat: number; split: Split;
  baseline: ReturnType<typeof result>; candidate: ReturnType<typeof result>;
  efficiency?: number;
};
type Issue = "isolation" | "conditions" | "missing_pair" | "unverified" | "unknown_usage" | "exposed"
  | "few_groups" | "unstable" | "no_gain" | "harm" | "quality_loss";

/** Verification never authorizes a change. A comparison can only disqualify
 * a candidate, retain the baseline, or put evidence up for further review. */
export function compareEvolverTrials(plan: ComparisonPlan, observations: readonly TrialObservation[]) {
  const cases = isolatedCases(plan);
  const issues = new Set<Issue>(), instances = new Set<string>(), finished = new Set<string>();
  const receipts = new Set<string>();
  const rows: Pair[] = [], discarded: Pair[] = [];
  const ordered = [...observations].sort((a, b) => a.order - b.order);
  const adverse: { caseId: number; repeat: number; arm: Arm; risk: TrialRisk; evidence?: string }[] = [];
  for (const [i, o] of ordered.entries()) {
    requireValid(cases.has(o.caseId) && positive(o.repeat) && o.repeat <= plan.repetitions && positive(o.order)
      && ordered[i - 1]?.order !== o.order && (o.arm === "A" || o.arm === "B")
      && [o.stateId, o.version, o.model, o.conditions].every(fingerprint)
      && (o.material === undefined || fingerprint(o.material))
      && (o.evidence === undefined || fingerprint(o.evidence)) && statuses.includes(o.status)
      && (!o.judgment || ["blind", "human", "disputed", "self"].includes(o.judgment))
      && (!o.risks || o.risks.every(risk => risks.includes(risk))));
    const arm = o.arm === "A" ? plan.baseline : plan.candidate;
    const sample = cases.get(o.caseId)!;
    if ((sample.source === "sampled" && !sample.material) || sample.material !== o.material) issues.add("unverified");
    if (o.version !== arm.version || o.model !== arm.model || o.conditions !== plan.conditions) issues.add("conditions");
    if (instances.has(o.stateId)) issues.add("isolation");
    instances.add(o.stateId);
    // Discarding a broken pair excludes its score only. A retry needs two
    // new receipts, and cannot supply the cost of the discarded attempts.
    if (!o.evidence || receipts.has(o.evidence)) issues.add("unverified");
    if (o.evidence) receipts.add(o.evidence);
    if (plan.objective !== "quality" && (!known(o.elapsedMs) || !known(o.costUSD))) issues.add("unknown_usage");
    // A test infrastructure failure cannot erase a side effect or a cost.
    for (const risk of new Set(o.risks ?? [])) {
      adverse.push({ caseId: o.caseId, repeat: o.repeat, arm: o.arm, risk, evidence: o.evidence });
      if (o.arm === "B") issues.add("harm");
    }
  }
  for (let i = 0; i < ordered.length;) {
    const first = ordered[i++]!, second = ordered[i];
    if (!second || second.arm === first.arm || second.caseId !== first.caseId || second.repeat !== first.repeat) {
      issues.add("missing_pair");
      continue;
    }
    i++;
    const [a, b] = first.arm === "A" ? [first, second] as const : [second, first] as const;
    const key = a.caseId + "/" + a.repeat;
    requireValid(!finished.has(key));
    const metric = plan.objective, sample = cases.get(a.caseId)!;
    const pair: Pair = {
      caseId: a.caseId, repeat: a.repeat, split: sample.split,
      baseline: result(a, sample.semantic), candidate: result(b, sample.semantic),
      efficiency: metric !== "quality" && known(a[metric]) && known(b[metric]) ? a[metric] - b[metric] : undefined,
    };
    if (a.status === "harness_error" || b.status === "harness_error") {
      discarded.push(pair);
      continue;
    }
    finished.add(key);
    rows.push(pair);
    if (pair.baseline.uncertain || pair.candidate.uncertain) issues.add("unverified");
    if (pair.baseline.passed && !pair.candidate.passed) issues.add("quality_loss");
  }
  const planned = cases.size * plan.repetitions;
  if (finished.size < planned) issues.add("missing_pair");
  const coverage = [...cases].map(([caseId, { source, split, excluded }]) => ({ caseId, source, split, excluded }));
  if (coverage.some(c => c.excluded)) issues.add("exposed");
  const changes = (row: Pair) => Number(row.candidate.passed) - Number(row.baseline.passed);
  const gain = (row: Pair) => plan.objective === "quality" ? changes(row)
    : row.baseline.passed && row.candidate.passed ? row.efficiency ?? 0 : 0;
  const signals = new Map<number, Pair>();
  for (const row of rows) {
    const prior = signals.get(row.caseId);
    if (prior && (prior.baseline.passed !== row.baseline.passed || prior.candidate.passed !== row.candidate.passed
      || Math.sign(gain(prior)) !== Math.sign(gain(row)))) issues.add("unstable");
    signals.set(row.caseId, row);
  }
  const summarize = (split: Split) => {
    const slice = rows.filter(r => r.split === split);
    const groups = new Set(slice.map(r => cases.get(r.caseId)!.group)).size;
    const improvement = plan.objective !== "quality" && slice.some(r => r.efficiency === undefined)
      ? undefined : slice.reduce((sum, r) => sum + gain(r), 0);
    if (split === "validation" || split === "holdout") {
      if (groups < plan.minGroups || groups < 2) issues.add("few_groups");
      if (improvement !== undefined && improvement <= 0) issues.add("no_gain");
    }
    return { groups, evaluated: slice.length, baseline: slice.filter(r => r.baseline.passed).length,
      candidate: slice.filter(r => r.candidate.passed).length, improvement };
  };
  const splits = {
    development: summarize("development"), validation: summarize("validation"),
    holdout: summarize("holdout"), regression: summarize("regression"),
  };
  const summarizeArm = (arm: Arm, { version, model }: Binding) => {
    const calls = ordered.filter(o => o.arm === arm);
    return { version, model, observed: calls.length, passed: rows.filter(r => (arm === "A" ? r.baseline : r.candidate).passed).length,
      tokens: meter(calls, "tokens"), costUSD: meter(calls, "costUSD"), elapsedMs: meter(calls, "elapsedMs") };
  };
  const outcome = issues.has("quality_loss") || issues.has("harm") ? "regression"
    : issues.has("missing_pair") || issues.has("conditions") || issues.has("isolation")
      || issues.has("unverified") || issues.has("unknown_usage") ? "incomplete"
    : issues.size ? "retain_baseline" : "further_review";
  return {
    outcome, issues: [...issues], objective: plan.objective, variable: plan.variable, conditions: plan.conditions,
    repetitions: plan.repetitions, minGroups: plan.minGroups,
    planned, evaluated: rows.length, coverage, splits, rows, discarded, adverse,
    baseline: summarizeArm("A", plan.baseline), candidate: summarizeArm("B", plan.candidate),
    improved: rows.filter(r => changes(r) > 0), regressed: rows.filter(r => changes(r) < 0),
  } as const;
}

export type TrialComparison = ReturnType<typeof compareEvolverTrials>;
