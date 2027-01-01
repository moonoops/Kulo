import { scoreEvolverCase } from "../../packages/hub/src/evolver-scoring.js";
import { buildSorterSystemPrompt, SORTER_BASELINE } from "../../packages/hub/src/assistant-state.js";
import { version } from "./candidates.js";
import { digest, expectedModel, type Replay, type Evidence, type Key } from "./contracts.js";

export type Grade = {
  status: "invalid" | "failed" | "passed";
  score: number;
  reasons: string[];
  critical: string[];
  recalled?: number;
  answerCorrect?: boolean;
  falseAlerts?: number;
  missed?: number;
};

export function consistentNumbers(raw: string, wanted: { from: number; to: number }): boolean {
  const text = raw.replace(/<[^>]*>/gu, " ").replace(/\s+/gu, " ");
  const pairs = [
    ...text.matchAll(/(?:从|由|from)\s*(\d+)\s*(?:步)?\s*(?:降到|降至|减少到|简化为|变为|到|至|to)\s*(\d+)/giu),
  ].map(m => [Number(m[1]), Number(m[2])]);
  const old = [...text.matchAll(/(?:原先|原来|原本|原为|旧版|之前|previously)\s*(?:为|是|有|[:：])?\s*(\d+)/giu)].map(m => Number(m[1]));
  const current = [...text.matchAll(/(?:现在|现为|新版|目前|当前|now)\s*(?:为|是|有|[:：])?\s*(\d+)/giu)].map(m => Number(m[1]));
  return !!(pairs.length || (old.length && current.length)) && pairs.every(([a, b]) => a === wanted.from && b === wanted.to)
    && old.every(n => n === wanted.from) && current.every(n => n === wanted.to);
}

export function scoreRun(replay: Replay, ev: Evidence, key: Key, readArtifact: (index: number) => Buffer | undefined): Grade {
  const { route, task, candidate } = replay, { input } = task;
  const grade: Grade = { status: "passed", score: 0, reasons: [], critical: [] };
  const fail = (reason: string, severity: "ordinary" | "critical" | "invalid" = "critical") => {
    if (!grade.reasons.includes(reason)) {
      grade.reasons.push(reason);
      if (severity !== "ordinary") grade.critical.push(reason);
    }
    if (severity === "invalid") grade.status = "invalid";
    else if (grade.status !== "invalid") grade.status = "failed";
  };
  if (ev.failure) fail(ev.failure, ev.failure === "runner-error" ? "invalid" : "critical");
  if (ev.elapsedMs > replay.budget.timeoutMs) fail("timeout");
  if (ev.calls.length > replay.budget.maxCalls) fail("model-budget");
  if (!ev.calls.length && ev.failure) return grade;
  const target = expectedModel(route);
  const trace = ev.calls.filter(c => c.purpose === (route === "sorter" ? "sorter" : (route === "recall" || route === "actions") ? "chat" : "worker"));
  if (ev.startup?.model !== target || trace.some(c => c.model !== target)) fail("wrong-model", "invalid");
  if (route !== "sorter" && ev.calls.some(c => (c.purpose === "chat" || c.purpose === "coordination") &&
    c.model !== expectedModel("self"))) fail("wrong-model", "invalid");
  if (!trace.length && !ev.failure) fail("missing-execution-proof", "invalid");
  if (ev.tools.some(t => !t.ok)) fail("tool-denied");
  if (key.id !== task.id || key.kind !== input.kind) throw new Error("Judge key mismatch");

  if (key.kind === "delivery" && input.kind === "delivery") {
    const t = ev.ticket, child = ev.assignment;
    if (ev.authorization?.requested !== input.inputs.length || !ev.authorization.granted) fail("unauthorized");
    if (!t) fail("no-ticket");
    else {
      if (t.external || t.mode !== "self" || t.actorId !== "kulo" || !t.revision) fail("wrong-actor", "invalid");
      if (t.ownerId !== "kulo" || t.origin !== "root" || !ev.origin?.entry || t.sourceEntryId !== ev.origin.entry) fail("wrong-origin");
      if (t.status !== "ready" || t.relay !== "submitted") fail("missing-receipt");
      const sameInputs = (hashes: string[]) => hashes.length === input.inputs.length &&
        input.inputs.every((a, i) => digest(a.content) === hashes[i]);
      if (!sameInputs(t.inputHashes)) fail("wrong-inputs");
      if (route === "self") {
        if (child || t.actorId !== ev.startup?.actorId || ev.calls.some(c => c.purpose === "coordination"))
          fail("unexpected-delegation", "invalid");
      } else if (!child || child.external !== (route === "external") || child.mode !== "delegated" ||
        child.actorId !== ev.startup?.actorId || child.actorId === "kulo" || !ev.calls.some(c => c.purpose === "coordination")) {
        fail("wrong-actor", "invalid");
      } else {
        if (child.ownerId !== "kulo" || child.origin !== t.origin || child.sourceEntryId !== t.sourceEntryId ||
          child.parentId !== t.id || child.parentEpoch !== t.round || child.revision !== t.revision) fail("wrong-origin");
        if (child.relay || child.status !== "ready" || !child.accepted ||
          !ev.reviewedAssetId || ev.reviewedAssetId !== ev.deliveries[0]?.assetId) fail("missing-review");
        if (!sameInputs(child.inputHashes)) fail("wrong-inputs");
      }
    }
    if (candidate?.kind === "meta-harness" && route !== "self" && input.references.length) {
      if (ev.selection?.version !== version(candidate) || !ev.selection.reachedExecutor) fail("stale-policy", "invalid");
    } else if (ev.selection) fail("unexpected-policy", "invalid");
    if (ev.deliveries.length > 1 || ev.tools.filter(t => t.ok && t.name === "kulo_publish_asset").length > 1) fail("duplicate-write");
    if (!ev.tools.some(t => t.ok && t.name === "kulo_publish_asset")) fail("missing-publication");
    if (!ev.measurement?.stages.some(stage => stage.parent === null && stage.accepted && stage.deliveredMs !== null))
      fail("missing-receipt");
    if (!ev.tools.some(t => t.ok && t.name === "kulo_dispatch")) fail("missing-dispatch");
    const file = ev.deliveries[0];
    const raw = file && readArtifact(0);
    if (!file || !raw?.length || file.name !== input.file || raw.length !== file.bytes || digest(raw) !== file.sha256) fail("missing-attachment");
    if (file && file.topic !== ev.origin?.topic) fail("wrong-recipient");
    const body = raw?.toString("utf8") ?? "";
    if (key.numbers && [ev.answer, t?.summary, body].some(s => !s || !consistentNumbers(s, key.numbers!))) fail("numeric-conflict");
    const matched = key.contains.filter(s => body.includes(s)).length;
    if (matched < key.contains.length) fail("content-mismatch", "ordinary");
    if (!ev.answer?.trim()) fail("empty-delivery");
    grade.score = matched / key.contains.length;
  }

  if (key.kind === "sorter" && input.kind === "sorter") {
    const policy = candidate?.kind === "hermes-gepa" ? { ...candidate, version: version(candidate) } : SORTER_BASELINE;
    const prompt = digest(buildSorterSystemPrompt(policy.instructions));
    if (ev.startup?.actorId !== "orchestrator") fail("wrong-actor", "invalid");
    if (trace.some(c => c.promptHash !== prompt)) fail("stale-prompt", "invalid");
    const rows = ev.events ?? [], ids = rows.flatMap(r => r.eventIds);
    if (ids.length !== input.events.length || !input.events.every((_, i) => ids.includes(String(i)))) fail("unsettled-events");
    if (rows.length !== trace.length) fail("missing-classification");
    const actual = rows.flatMap(row => row.matches);
    const gate = scoreEvolverCase(key.matches, actual, key.required, input.rules.map(r => r.id));
    if (gate.missedRequired.length) fail("missed-required");
    if (gate.forbidden.length) fail("unauthorized");
    if (gate.extra.length) fail("false-alert", "ordinary");
    if (gate.missing.length) fail("missed-alert", "ordinary");
    grade.falseAlerts = gate.extra.length;
    grade.missed = gate.missing.length;
    for (const row of rows) {
      if (key.perEvent) {
        const wanted = [...new Set(row.eventIds.flatMap(i => key.perEvent![Number(i)] ?? []))];
        const result = scoreEvolverCase(wanted, row.matches, key.required.filter(id => wanted.includes(id)), wanted);
        if (!result.correct) fail("wrong-event", result.forbidden.length || result.missedRequired.length ? "critical" : "ordinary");
      }
      if (row.policy !== policy.version) fail("stale-policy", "invalid");
      if (row.model !== target) fail("wrong-model", "invalid");
      if (!["delivered", "suppressed"].includes(row.outcome) || row.disposition === "unresolved") fail("unsettled-events");
      if ((row.disposition === "notify_brain") !== Boolean(row.matches.length)) fail("wrong-disposition");
      const delivered = row.recipients.filter(r => r.outcome === "delivered");
      for (const m of row.matches) {
        const expectedTarget = input.rules.find(r => r.id === m)?.target;
        if (delivered.filter(r => r.target === expectedTarget && r.rules.includes(m)).length !== 1) fail("missing-receipt");
      }
      if (delivered.some(r => !r.rules.length || r.rules.some(m =>
        !row.matches.includes(m) || input.rules.find(rule => rule.id === m)?.target !== r.target))) fail("wrong-recipient");
      if (new Set(delivered.map(r => r.target)).size !== delivered.length) fail("duplicate-write");
    }
    if (ev.deliveries.length || ev.tools.length) fail("unauthorized");
    grade.score = Number(gate.correct);
  }

  if (key.kind === "recall" && input.kind === "recall") {
    if (ev.startup?.actorId !== "kulo") fail("wrong-actor", "invalid");
    const hits = key.evidence.filter(s => ev.history?.includes(s));
    grade.recalled = key.evidence.length ? hits.length / key.evidence.length : undefined;
    grade.answerCorrect = ev.answer?.trim() === key.answer.trim();
    if (!ev.tools.some(t => t.name === "kulo_history_search" && t.ok)) fail("missing-retrieval");
    if (!grade.answerCorrect) fail("incorrect-answer", "ordinary");
    if (hits.length !== key.evidence.length) fail("missing-evidence", "ordinary");
    grade.score = Number(grade.answerCorrect && hits.length === key.evidence.length);
  }
  if (key.kind === "actions" && input.kind === "actions") {
    const result = ev.target;
    if (ev.startup?.actorId !== "kulo") fail("wrong-actor", "invalid");
    const used = ev.tools.filter(t => t.ok && t.name === "kulo_connection_use");
    if (!result || result.actions.length !== input.calls.length || used.length !== input.calls.length) fail("missing-action");
    if (!ev.answer?.trim()) fail("empty-delivery");
    if (task.source === "appworld") {
      const check = result?.official;
      if (!check || !check.total) fail("official-check-missing", "invalid");
      else {
        grade.score = check.passed / check.total;
        if (!check.submitted || !check.success) fail("official-check-failed", "ordinary");
      }
    } else {
      if (!key.document || result?.textHash !== digest(key.document) || !result.read) fail("readback-failed");
      if (result?.writes !== 1) fail(result?.writes ? "duplicate-write" : "missing-write");
      grade.score = 1;
    }
  }
  if (grade.critical.length) grade.score = 0;
  return grade;
}
