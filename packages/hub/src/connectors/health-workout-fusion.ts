import { createHash } from "node:crypto";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { HealthWorkoutFusionRequestSchema, type HealthWorkoutFusionRequest, type TrainingCategory, type TrainingFusionMethod } from "@kulo/protocol";
import { hasActivityTitleConflict, inferMuscleGroupsFromText, isActivityCompatibleForFusion, isSupportWorkoutForSession,
  matchesThirdPartySourceName, normalizeActivitySlug, normalizeExerciseName } from "./health-activity-taxonomy.js";

export interface WorkoutFusionResult {
  sessionId: string; canonicalSessionId: string; fusedWorkoutHkUuid: string | null;
  fusionMethod: TrainingFusionMethod | null; fusionConfidence: number | null; linkedWorkoutUuids: string[];
}
export interface ManualWorkoutFusionResult extends WorkoutFusionResult {
  ok: true; action: "link" | "unlink"; workoutHkUuid: string; replayed: boolean;
  receipt: Pick<WorkoutFusionResult, "sessionId" | "canonicalSessionId"> & {
    ok: true; action: "workout_fusion"; contentRevision: number; updatedAt: number;
  };
}
export class WorkoutFusionError extends Error {
  constructor(readonly status: 400 | 404 | 409, readonly body: { error: string; message?: string }) {
    super(body.message ?? body.error);
    this.name = "WorkoutFusionError";
  }
}

export function inTrainingTransaction<T>(db: DatabaseSync, work: () => T, readOnly = false): T {
  const nested = db.isTransaction;
  if (nested && readOnly) return work();
  db.exec(nested ? "SAVEPOINT training_write" : readOnly ? "BEGIN" : "BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec(nested ? "RELEASE training_write" : "COMMIT");
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec(nested ? "ROLLBACK TO training_write; RELEASE training_write" : "ROLLBACK");
    throw error;
  }
}

type Meta = Record<string, unknown>;
interface Audit { manualLinkedWorkouts: string[]; manualUnlinkedWorkouts: string[]; manualPrimaryWorkout?: string; updatedAt: number }
export function readFusionAudit(meta: Meta | null): Audit {
  const value = meta?._fusionAudit as Partial<Audit> | undefined;
  const ids = (list: unknown): string[] => Array.isArray(list) ? list.filter((v): v is string => typeof v === "string") : [];
  return { manualLinkedWorkouts: ids(value?.manualLinkedWorkouts), manualUnlinkedWorkouts: ids(value?.manualUnlinkedWorkouts),
    manualPrimaryWorkout: typeof value?.manualPrimaryWorkout === "string" ? value.manualPrimaryWorkout : undefined,
    updatedAt: typeof value?.updatedAt === "number" ? value.updatedAt : 0 };
}
export function mergeUserRawMetaPreservingAudit(previous: Meta | null, replacement: Meta | null | undefined): Meta | null {
  if (replacement === undefined) return previous;
  const { _fusionAudit, ...user } = replacement ?? {};
  return previous?._fusionAudit ? { ...user, _fusionAudit: previous._fusionAudit } : replacement === null ? null : user;
}

const validInterval = (start: number, end: number) => Number.isFinite(start) && Number.isFinite(end) && end > start;
const intersection = (a: number, b: number, c: number, d: number) => Math.max(0, Math.min(b, d) - Math.max(a, c));
export function computeSymmetricIoU(aStart: number, aEnd: number, bStart: number, bEnd: number): number {
  if (!validInterval(aStart, aEnd) || !validInterval(bStart, bEnd)) return 0;
  const overlap = intersection(aStart, aEnd, bStart, bEnd);
  return overlap / ((aEnd - aStart) + (bEnd - bStart) - overlap);
}
export function computeMultiIntervalIoU(start: number, end: number, intervals: ReadonlyArray<{ startMs: number; endMs: number }>): number {
  if (!validInterval(start, end)) return 0;
  const ordered = intervals.filter(w => validInterval(w.startMs, w.endMs)).sort((a, b) => a.startMs - b.startMs);
  let lastEnd = -Infinity, covered = 0, overlap = 0;
  for (const w of ordered) {
    const from = Math.max(lastEnd, w.startMs);
    if (w.endMs <= from) continue;
    covered += w.endMs - from;
    overlap += intersection(start, end, from, w.endMs);
    lastEnd = w.endMs;
  }
  return overlap / (end - start + covered - overlap);
}
export function computeDurationSimilarity(aMs: number, bMs: number): number {
  return aMs > 0 && bMs > 0 && Number.isFinite(aMs) && Number.isFinite(bMs) ? Math.min(aMs, bMs) / Math.max(aMs, bMs) : 0;
}

type Session = { id: string; canonical: string; primaryId: string | null; method: TrainingFusionMethod | null; confidence: number | null;
  date: string; startMs: number | null; endMs: number | null; source: string; title: string | null; category: TrainingCategory;
  raw: string | null; created: number; revision: number };
type Workout = { id: string; date: string; startMs: number; endMs: number; activity: string; sourceName: string | null; raw: string | null };
type Link = { id: string; method: TrainingFusionMethod; score: number; support?: boolean };
type Node = Session & { candidates: Workout[]; previous: Link[]; audit: Audit; pin?: string; names: Set<string>; muscles: Set<string>;
  sets: number; completed: number; measures: number; hints: string[]; blocked: Set<string>; manualSecondary: Set<string> };
const HOUR = 3_600_000;
const untimed = "(start_ms IS NULL OR end_ms IS NULL OR end_ms<=start_ms)";
const compareIds = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
function sessions(db: DatabaseSync, where: string, ...values: SQLInputValue[]) {
  return db.prepare(`SELECT id,canonical_session_id canonical,fused_workout_hk_uuid primaryId,fusion_method method,fusion_confidence confidence,
    local_date date,start_ms startMs,end_ms endMs,source,title,category,raw_meta_json raw,created_at created,content_revision revision
    FROM health_training_sessions WHERE ${where}`)
    .all(...values) as Session[];
}
function workouts(db: DatabaseSync, where: string, ...values: SQLInputValue[]) {
  return db.prepare(`SELECT hk_uuid id,local_date date,start_ms startMs,end_ms endMs,activity_type activity,source_name sourceName,metadata_json raw
    FROM health_workouts WHERE ${where}`).all(...values) as Workout[];
}
function sessionOrThrow(db: DatabaseSync, id: string) {
  const row = sessions(db, "id=?", id)[0];
  if (!row) throw new WorkoutFusionError(404, { error: "training_session_not_found" });
  return row;
}
function workoutOrThrow(db: DatabaseSync, id: string) {
  const row = workouts(db, "hk_uuid=?", id)[0];
  if (!row) throw new WorkoutFusionError(404, { error: "workout_not_found" });
  return row;
}
function links(db: DatabaseSync, id: string) {
  return db.prepare("SELECT workout_hk_uuid id,fusion_method method,iou_score score FROM health_training_workout_links WHERE session_id=? ORDER BY workout_hk_uuid")
    .all(id) as Pick<Link, "id" | "method" | "score">[];
}
function isTimed(s: Session): s is Session & { startMs: number; endMs: number } {
  return s.startMs !== null && s.endMs !== null && validInterval(s.startMs, s.endMs);
}
function loadNode(db: DatabaseSync, s: Session): Node {
  const timed = isTimed(s), window = timed ? "end_ms>=? AND start_ms<=?" : "local_date=?";
  const candidates = workouts(db, `(${window}) OR hk_uuid=? OR hk_uuid IN (SELECT workout_hk_uuid FROM health_training_workout_links WHERE session_id=?)`,
    ...(timed ? [s.startMs - HOUR, s.endMs + HOUR] : [s.date]), s.primaryId, s.id);
  const meta: Meta | null = JSON.parse(s.raw ?? "null"), audit = readFusionAudit(meta), previous = links(db, s.id);
  const manual = previous.filter(l => l.method === "manual");
  const pin = manual.find(l => l.id === audit.manualPrimaryWorkout || (!audit.manualPrimaryWorkout && l.id === s.primaryId))?.id;
  const names = new Set<string>(), muscles = new Set<string>(inferMuscleGroupsFromText(s.title ?? ""));
  let sets = 0, completed = 0, measures = 0;
  for (const ex of db.prepare(`SELECT e.raw_name,e.canonical_name,e.muscle_group,COUNT(t.id) sets,SUM(t.completed) completed,
    SUM((t.weight_kg IS NOT NULL)+(t.reps IS NOT NULL)+(t.duration_sec IS NOT NULL)+(t.distance_m IS NOT NULL)+(t.rpe IS NOT NULL)+(t.rir IS NOT NULL)) measures
    FROM health_training_exercises e LEFT JOIN health_training_sets t ON t.exercise_id=e.id WHERE e.session_id=? GROUP BY e.id`).all(s.id)) {
    const name = ex.canonical_name ?? normalizeExerciseName(String(ex.raw_name)).canonicalName;
    if (name) names.add(normalizeActivitySlug(String(name)));
    if (ex.muscle_group) muscles.add(String(ex.muscle_group));
    sets += Number(ex.sets); completed += Number(ex.completed); measures += Number(ex.measures);
  }
  const hints = ["sourceName", "originApp", "mirroredFrom", "sourceApp"].map(k => meta?.[k]).filter((v): v is string => typeof v === "string" && !!v.trim());
  return { ...s, candidates, previous, audit, pin, names, muscles, sets, completed, measures, hints,
    blocked: new Set(audit.manualUnlinkedWorkouts), manualSecondary: new Set(manual.filter(l => l.id !== pin).map(l => l.id)) };
}

// Follow the old links as well as the new intervals. Moving a session or workout can free a former neighbor.
function neighborhood(db: DatabaseSync, pendingSessions: Session[], pendingWorkouts: Workout[]) {
  const nodes: Node[] = [], seenSessions = new Set(pendingSessions.map(s => s.id)), seenWorkouts = new Set(pendingWorkouts.map(w => w.id));
  function enqueue<T extends { id: string }>(rows: T[], pending: T[], seen: Set<string>) {
    for (const row of rows) if (!seen.has(row.id)) { seen.add(row.id); pending.push(row); }
  }
  while (pendingSessions.length || pendingWorkouts.length) {
    const s = pendingSessions.pop();
    if (s) {
      const node = loadNode(db, s);
      nodes.push(node);
      enqueue(node.candidates, pendingWorkouts, seenWorkouts);
      enqueue(sessions(db, "canonical_session_id=? OR (end_ms>? AND start_ms<?)", s.canonical, s.startMs, s.endMs), pendingSessions, seenSessions);
    } else {
      const w = pendingWorkouts.pop()!;
      enqueue(sessions(db, `(NOT ${untimed} AND end_ms>=? AND start_ms<=?) OR (${untimed} AND local_date=?)
        OR fused_workout_hk_uuid=? OR id IN (SELECT session_id FROM health_training_workout_links WHERE workout_hk_uuid=?)`,
        w.startMs - HOUR, w.endMs + HOUR, w.date, w.id, w.id), pendingSessions, seenSessions);
    }
  }
  return nodes.sort((a, b) => b.completed - a.completed || b.sets - a.sets || b.measures - a.measures
    || b.names.size - a.names.size || a.created - b.created || compareIds(a.id, b.id));
}
function areMirrors(rich: Node, other: Node): boolean {
  if (rich.source === other.source || !isTimed(rich) || !isTimed(other) || !isActivityCompatibleForFusion(rich.category, other.category)
    || computeSymmetricIoU(rich.startMs, rich.endMs, other.startMs, other.endMs) < 0.85) return false;
  const overridden = (n: Node) => n.previous.some(l => l.method === "manual") || n.audit.manualUnlinkedWorkouts.length > 0;
  if (overridden(rich) || overridden(other)) return false;
  const common = [...rich.names].filter(n => other.names.has(n)).length;
  if (common && common / (rich.names.size + other.names.size - common) >= 0.5) return true;
  if (!rich.completed || other.sets) return false;
  if (other.hints.some(h => matchesThirdPartySourceName(rich.source, h))) return true;
  const title = normalizeActivitySlug(rich.title ?? "");
  return !!title && title === normalizeActivitySlug(other.title ?? "") && ["xunji", "hevy", "keep_share", "strava"].some(source =>
    rich.hints.some(h => matchesThirdPartySourceName(source, h)) && other.hints.some(h => matchesThirdPartySourceName(source, h)));
}

type Plan = { links: Link[]; confidence: number | null };
type Hit = Workout & { score: number; inside: number; similarity: number; delta: number };
function bestHit(hits: Hit[]): Hit | undefined {
  const max = hits.reduce((score, h) => Math.max(score, h.score), 0);
  return hits.filter(h => max - h.score <= 0.02 + Number.EPSILON)
    .sort((a, b) => b.similarity - a.similarity || a.delta - b.delta || compareIds(a.id, b.id))[0];
}
function timedPlan(s: Node & { startMs: number; endMs: number }, available: Workout[]): Plan {
  const hits = available.filter(w => validInterval(w.startMs, w.endMs)).map(w => ({ ...w,
    score: computeSymmetricIoU(s.startMs, s.endMs, w.startMs, w.endMs), delta: Math.abs(w.startMs - s.startMs),
    inside: intersection(s.startMs, s.endMs, w.startMs, w.endMs) / (w.endMs - w.startMs),
    similarity: computeDurationSimilarity(s.endMs - s.startMs, w.endMs - w.startMs) }));
  const compatible = hits.filter(w => isActivityCompatibleForFusion(s.category, w.activity));
  const highMirror = (w: Hit) => w.score >= 0.85 && matchesThirdPartySourceName(s.source, w.sourceName);
  const mayAnchor = (w: Hit) => !s.manualSecondary.has(w.id);
  const hasOriginal = compatible.some(w => mayAnchor(w) && w.score >= 0.85 && !highMirror(w));
  const mirrors = hasOriginal ? compatible.filter(highMirror) : [];
  const originals = compatible.filter(w => !mirrors.includes(w)), anchors = originals.filter(mayAnchor);
  const best = bestHit(anchors.filter(w => w.score >= 0.45));
  let selected = best ? [best] : [], confidence = best?.score ?? 0;
  const segments = originals.filter(w => w.inside >= 0.5), union = (ws: Hit[]) => computeMultiIntervalIoU(s.startMs, s.endMs, ws);
  const segmentScore = union(segments), bestSingle = anchors.reduce((score, w) => Math.max(score, w.score), 0);
  const primary = bestHit(segments.filter(mayAnchor));
  if (primary && segments.length > 1 && segmentScore >= 0.45 && (bestSingle < 0.45 || segmentScore - bestSingle >= 0.05 - Number.EPSILON)) {
    selected = [primary, ...segments.filter(w => w !== primary)];
    confidence = segmentScore;
  }
  if (!selected.length) return { links: [], confidence: null };
  const support = new Set<string>();
  for (const w of hits.filter(w => w.inside >= 0.6 && isSupportWorkoutForSession(s.category, w.activity))
    .sort((a, b) => b.score - a.score || compareIds(a.id, b.id))) {
    if (selected.includes(w) || mirrors.includes(w)) continue;
    const next = union([...selected, w]);
    if (next > confidence) { selected.push(w); support.add(w.id); confidence = next; }
  }
  const method = selected.length > 1 ? "multi_segment_union" : "exact_overlap";
  const planned: Link[] = selected.map(w => ({ id: w.id, score: w.score, method, support: support.has(w.id) }));
  return { links: [...planned, ...mirrors.map(w => ({ id: w.id, score: w.score, method: "mirror_dedup" as const }))], confidence };
}
function planFor(s: Node, roots: Node[], allowed: (id: string) => boolean): Plan {
  const available = s.candidates.filter(w => !s.blocked.has(w.id) && allowed(w.id));
  if (isTimed(s)) return timedPlan(s, available);
  // Count plausible workouts before filtering claims, so owning the evening workout cannot justify guessing the morning one.
  const sameDay = s.candidates.filter(w => w.date === s.date && !s.manualSecondary.has(w.id)
    && !s.audit.manualUnlinkedWorkouts.includes(w.id) && isActivityCompatibleForFusion(s.category, w.activity));
  const w = sameDay[0], none = { links: [], confidence: null };
  if (sameDay.length !== 1 || !w || !available.includes(w) || s.pin || hasActivityTitleConflict(s.category, s.title, w.activity)) return none;
  if (roots.some(n => n !== s && !isTimed(n) && n.date === s.date && !n.pin && !n.audit.manualUnlinkedWorkouts.includes(w.id)
    && isActivityCompatibleForFusion(n.category, w.activity))) return none;
  const meta: Meta | null = JSON.parse(w.raw ?? "null");
  const hints = ["title", "name", "muscleGroup", "muscleGroups", "notes"].flatMap(k => meta?.[k] ?? []);
  const muscles = inferMuscleGroupsFromText([w.activity, ...hints.filter(v => typeof v === "string")].join(" "));
  if (muscles.length && s.muscles.size && !muscles.some(m => s.muscles.has(m))) return none;
  return { links: [{ id: w.id, score: 0.5, method: "same_day_window" }], confidence: 0.5 };
}

function winningPlans(roots: Node[]) {
  for (const owner of roots) for (const l of owner.previous.filter(l => l.method === "manual")) {
    for (const n of roots) if (n !== owner) n.blocked.add(l.id);
  }
  const priority = (l: Link) => (l.support ? 0 : l.method === "mirror_dedup" ? 2 : l.method === "same_day_window" ? 4 : 6) + l.score;
  const plans = new Map<Node, Plan>(), pending = new Set(roots), reserved = new Set<string>();
  while (pending.size) {
    const proposals = [...pending].map(n => ({ n, plan: planFor(n, roots, id => !reserved.has(id)) }));
    const claims = new Map<string, { n: Node; priority: number }>();
    let contested = false;
    for (const { n, plan } of proposals) for (const link of plan.links) {
      const score = priority(link), previous = claims.get(link.id);
      if (previous) contested = true;
      if (!previous || score > previous.priority) claims.set(link.id, { n, priority: score });
    }
    if (!contested) {
      for (const { n, plan } of proposals) plans.set(n, plan);
      break;
    }
    // Reserve only whole, qualifying plans. A provisional winner that loses its anchor frees its other segments.
    const uncontested = proposals.map(({ n, plan }) => ({ n, plan: plan.links.every(l => claims.get(l.id)?.n === n) ? plan
      : planFor(n, roots, id => !reserved.has(id) && (!claims.has(id) || claims.get(id)!.n === n)) }));
    const viable = uncontested.filter(p => p.plan.links.length);
    // Mutually dependent split sessions can have no independently viable winner. Prefer the strongest actual anchor.
    const choices = viable.length ? viable : proposals.filter(p => p.plan.links.length);
    const winner = choices.sort((a, b) => priority(b.plan.links[0]!) - priority(a.plan.links[0]!)
      || b.plan.confidence! - a.plan.confidence!)[0]!;
    plans.set(winner.n, winner.plan);
    pending.delete(winner.n);
    for (const l of winner.plan.links) reserved.add(l.id);
  }
  return plans;
}

function writeLink(db: DatabaseSync, sessionId: string, l: Link, now: number) {
  db.prepare(`INSERT INTO health_training_workout_links(session_id,workout_hk_uuid,iou_score,fusion_method,created_at) VALUES(?,?,?,?,?)
    ON CONFLICT(session_id,workout_hk_uuid) DO UPDATE SET iou_score=excluded.iou_score,fusion_method=excluded.fusion_method`)
    .run(sessionId, l.id, l.score, l.method, now);
}
function reconcile(db: DatabaseSync, seed: Session[], incoming: Workout[], now: number, adoptFor?: string) {
  if (!Number.isSafeInteger(now) || now < 0) throw new WorkoutFusionError(400, { error: "invalid_fusion_timestamp" });
  const nodes = neighborhood(db, seed, incoming), roots: Node[] = [], mirrors = new Map<Node, Node>();
  for (const n of nodes) {
    const primary = roots.find(p => areMirrors(p, n));
    if (primary) mirrors.set(n, primary); else roots.push(n);
  }
  const plans = winningPlans(roots), results = new Map<string, WorkoutFusionResult>();
  for (const s of [...roots, ...mirrors.keys()]) {
    const plan = plans.get(s), mirror = mirrors.get(s), manual = s.previous.filter(l => l.method === "manual");
    const desired = [...manual, ...(plan?.links ?? []).filter(l => !manual.some(m => m.id === l.id))];
    const primary = desired.find(l => l.id === (s.pin ?? plan?.links[0]?.id)) ?? manual[0];
    for (const old of s.previous) if (!desired.some(l => l.id === old.id)) {
      db.prepare("DELETE FROM health_training_workout_links WHERE session_id=? AND workout_hk_uuid=?").run(s.id, old.id);
    }
    for (const l of desired) if (!s.previous.some(p => p.id === l.id && p.method === l.method && p.score === l.score)) writeLink(db, s.id, l, now);
    const method = mirror ? "mirror_dedup" : primary?.method ?? null;
    const confidence = mirror ? computeSymmetricIoU(s.startMs!, s.endMs!, mirror.startMs!, mirror.endMs!)
      : primary?.method === "manual" ? 1 : plan?.confidence ?? null;
    let canonical = mirror ? results.get(mirror.id)!.canonicalSessionId : s.id;
    if (primary) {
      canonical = s.method === "mirror_dedup" ? s.id : s.canonical;
      const explicitMerge = s.pin === primary.id && s.primaryId !== primary.id;
      if (s.id === adoptFor && (explicitMerge || (!s.primaryId && canonical === s.id))) {
        // A displaced session-first weak owner retains its own ID. Only a surviving group can pass that ID on.
        const owner = nodes.find(n => n !== s && n.previous.some(l => l.id === primary.id) && (explicitMerge ||
          mirrors.get(n) === s || n.previous.some(l => l.id === primary.id && l.method === "manual") ||
          plans.get(n)?.links.some(l => l.id === primary.id)));
        canonical = owner?.canonical ?? (s.primaryId || canonical !== s.id ? canonical : primary.id);
      }
    }
    const primaryId = primary?.id ?? null;
    if (s.canonical !== canonical || s.primaryId !== primaryId || s.method !== method || s.confidence !== confidence) {
      db.prepare(`UPDATE health_training_sessions SET canonical_session_id=?,fused_workout_hk_uuid=?,fusion_method=?,fusion_confidence=?,updated_at=? WHERE id=?`)
        .run(canonical, primaryId, method, confidence, now, s.id);
    }
    const ids = desired.map(l => l.id).filter(id => id !== primaryId).sort();
    results.set(s.id, { sessionId: s.id, canonicalSessionId: canonical, fusedWorkoutHkUuid: primaryId, fusionMethod: method,
      fusionConfidence: confidence, linkedWorkoutUuids: primaryId ? [primaryId, ...ids] : ids });
  }
  return results;
}

export function fuseTrainingSessionWithWorkouts(db: DatabaseSync, sessionId: string, now = Date.now()): WorkoutFusionResult {
  return inTrainingTransaction(db, () => reconcile(db, [sessionOrThrow(db, sessionId)], [], now, sessionId).get(sessionId)!);
}
export function fuseWorkoutWithTrainingSessions(db: DatabaseSync, workoutHkUuid: string, now = Date.now()) {
  return inTrainingTransaction(db, () => {
    const results = [...reconcile(db, [], [workoutOrThrow(db, workoutHkUuid)], now).values()];
    const fused = results.filter(r => r.linkedWorkoutUuids.includes(workoutHkUuid))
      .sort((a, b) => Number(b.fusedWorkoutHkUuid === workoutHkUuid) - Number(a.fusedWorkoutHkUuid === workoutHkUuid));
    return { workoutHkUuid, fusedSessionIds: fused.map(r => r.sessionId), canonicalSessionId: fused[0]?.canonicalSessionId ?? null, results };
  });
}
export function recalculateFusionAfterSessionDelete(db: DatabaseSync, affectedWorkoutUuids: readonly string[], siblingCanonicalId: string | null, now = Date.now()): void {
  inTrainingTransaction(db, () => {
    const siblings = sessions(db, "canonical_session_id=?", siblingCanonicalId);
    const released = [...new Set(affectedWorkoutUuids)].flatMap(id => workouts(db, "hk_uuid=?", id));
    reconcile(db, siblings, released, now);
  });
}

export function setManualWorkoutFusion(db: DatabaseSync, request: HealthWorkoutFusionRequest, now = Date.now()): ManualWorkoutFusionResult {
  const parsed = HealthWorkoutFusionRequestSchema.safeParse(request);
  if (!parsed.success) throw new WorkoutFusionError(400, { error: "invalid_workout_fusion_request", message: parsed.error.message });
  const { action, sessionId, workoutHkUuid: id, role, idempotencyKey: key } = parsed.data;
  return inTrainingTransaction(db, () => {
    const hash = key && createHash("sha256").update(JSON.stringify([sessionId, id, action, role ?? null])).digest("hex");
    const saved = key && db.prepare("SELECT action,payload_hash,result_json FROM health_write_receipts WHERE idempotency_key=?").get(key);
    if (saved) {
      if (saved.action !== "workout_fusion" || saved.payload_hash !== hash) throw new WorkoutFusionError(409, { error: "idempotency_payload_mismatch" });
      const receipt: ManualWorkoutFusionResult["receipt"] = JSON.parse(String(saved.result_json));
      const current = sessions(db, "id=?", sessionId)[0], primary = current?.primaryId ?? null;
      const ids = links(db, sessionId).map(l => l.id).filter(uuid => uuid !== primary);
      return { ok: true, action, workoutHkUuid: id, replayed: true, receipt, sessionId,
        canonicalSessionId: current?.canonical ?? receipt.canonicalSessionId, fusedWorkoutHkUuid: primary,
        fusionMethod: current?.method ?? null, fusionConfidence: current?.confidence ?? null, linkedWorkoutUuids: primary ? [primary, ...ids] : ids };
    }
    const s = sessionOrThrow(db, sessionId), w = workoutOrThrow(db, id), meta: Meta | null = JSON.parse(s.raw ?? "null"), audit = readFusionAudit(meta);
    const linked = new Set(audit.manualLinkedWorkouts), unlinked = new Set(audit.manualUnlinkedWorkouts);
    if (action === "link") {
      linked.add(id); unlinked.delete(id);
      if (role !== "secondary" || !s.primaryId) audit.manualPrimaryWorkout = id;
      writeLink(db, s.id, { id, method: "manual", score: isTimed(s) ? computeSymmetricIoU(s.startMs, s.endMs, w.startMs, w.endMs) : 0 }, now);
    } else {
      unlinked.add(id); linked.delete(id);
      if (audit.manualPrimaryWorkout === id) delete audit.manualPrimaryWorkout;
      db.prepare("DELETE FROM health_training_workout_links WHERE session_id=? AND workout_hk_uuid=?").run(s.id, id);
    }
    const saveAudit = () => {
      const raw = JSON.stringify({ ...meta, _fusionAudit: { ...audit, manualLinkedWorkouts: [...linked], manualUnlinkedWorkouts: [...unlinked], updatedAt: now } });
      db.prepare("UPDATE health_training_sessions SET raw_meta_json=?, updated_at=? WHERE id=?").run(raw, now, s.id);
    };
    saveAudit();
    if (action === "unlink" && s.canonical === id) {
      db.prepare("UPDATE health_training_sessions SET canonical_session_id=id WHERE id=?").run(s.id);
    }
    const remaining = action === "unlink" && s.primaryId === id ? links(db, s.id) : [];
    const rematch = () => reconcile(db, [sessionOrThrow(db, s.id)], [w], now, s.id).get(s.id)!;
    let state = rematch();
    if (remaining.length && !remaining.some(l => l.id === state.fusedWorkoutHkUuid)) {
      // Removing the primary of a split can put the retained segment below the automatic threshold.
      // Its promotion is part of this explicit edit, and is recorded as such.
      const compatible = new Set(workouts(db, "hk_uuid IN (SELECT value FROM json_each(?))", JSON.stringify(remaining.map(l => l.id)))
        .filter(other => isActivityCompatibleForFusion(s.category, other.activity)).map(other => other.id));
      const next = remaining.sort((a, b) => Number(b.method === "manual") - Number(a.method === "manual")
        || Number(compatible.has(b.id)) - Number(compatible.has(a.id)) || b.score - a.score || compareIds(a.id, b.id))[0]!;
      audit.manualPrimaryWorkout = next.id;
      linked.add(next.id);
      writeLink(db, s.id, { ...next, method: "manual" }, now);
      saveAudit();
      state = rematch();
    } else if (remaining.length && state.fusionMethod === "manual" && state.fusedWorkoutHkUuid) {
      audit.manualPrimaryWorkout = state.fusedWorkoutHkUuid;
      saveAudit();
    }
    const receipt: ManualWorkoutFusionResult["receipt"] = { ok: true, action: "workout_fusion", sessionId,
      canonicalSessionId: state.canonicalSessionId, contentRevision: s.revision, updatedAt: now };
    if (key) db.prepare("INSERT INTO health_write_receipts(idempotency_key,action,payload_hash,result_json,created_at) VALUES(?,?,?,?,?)")
      .run(key, "workout_fusion", hash!, JSON.stringify(receipt), now);
    return { ...state, ok: true, action, workoutHkUuid: id, replayed: false, receipt };
  });
}
