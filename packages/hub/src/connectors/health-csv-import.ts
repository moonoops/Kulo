import { createHash } from "node:crypto";
import {
  HealthTrainingExerciseInputSchema, HealthTrainingSessionInputSchema, HealthTrainingSetInputSchema,
  TrainingFileImportErrorSchema, TrainingSourceAppSchema, type HealthTrainingSessionInput,
  type TrainingFileImportError, type TrainingSourceApp,
} from "@kulo/protocol";
import { isRecord } from "../core/validation.js";
import { normalizeExerciseName, resolveWeightKg } from "./health-activity-taxonomy.js";

export const TRAINING_IMPORT_MAX_BYTES = 10 * 1024 * 1024;
export const TRAINING_IMPORT_MAX_ROWS = 50_000;
export class HealthCsvImportError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); this.name = "HealthCsvImportError"; }
}
export type TrainingImportFormat = "csv" | "json";
export type TrainingImportPreset = "strong_csv" | "hevy_csv" | "generic_csv" | "json";
export interface ParseTrainingImportFileInput {
  content: string | Uint8Array; filename?: string; format?: TrainingImportFormat; source?: TrainingSourceApp; defaultTimezone?: string;
}
export interface ParsedTrainingImportSession {
  externalId: string; session: HealthTrainingSessionInput; sourceRowStart: number; sourceRowEnd: number;
}
export interface ParseTrainingImportFileResult {
  importId: string; format: TrainingImportFormat; detectedPreset: TrainingImportPreset; source: TrainingSourceApp;
  totalRows: number; sessions: ParsedTrainingImportSession[]; errors: TrainingFileImportError[];
}

type Session = ReturnType<typeof HealthTrainingSessionInputSchema.parse>;
type Exercise = Session["exercises"][number];
type Fields = Record<string, unknown>;
type CsvRow = { start: number; end: number; fields: Fields; error?: string };
type CsvTable = { headers: Set<string>; header?: CsvRow; rows: CsvRow[] };
type EmitSession = (session: Session, start: number, end: number) => void;
const MAX_EXERCISES = 100, MAX_SETS = 200;

class FieldIssue extends Error { constructor(readonly field: string, readonly code: string, message: string) { super(message); } }
const invalid = (field: string, code = "invalid_value", message = `Invalid value for ${field}.`): never => { throw new FieldIssue(field, code, message); };

type Checked<T> = { success: true; data: T } | { success: false; error: { issues: { path: PropertyKey[]; message: string }[] } };
function checked<T>(res: Checked<T>, field: string): T {
  if (res.success) return res.data;
  const issue = res.error.issues[0]!;
  return invalid(issue.path.join(".") || field, `invalid_${field}`, issue.message);
}
function collect<T>(res: ParseTrainingImportFileResult, row: number, fn: () => T, prefix = ""): T | undefined {
  try { return fn(); }
  catch (err) {
    if (!(err instanceof FieldIssue)) throw err;
    res.errors.push(TrainingFileImportErrorSchema.parse({ row, field: prefix + err.field, code: err.code, message: err.message.slice(0, 500) }));
  }
}
const limitRows = (count: number) => {
  if (count > TRAINING_IMPORT_MAX_ROWS) {
    throw new HealthCsvImportError(413, "training_import_row_limit_exceeded", "Too many training records.");
  }
};

function delimiter(header: string): string {
  let quoted = false, commas = 0, semis = 0;
  for (const c of header) {
    if (c === '"') quoted = !quoted;
    else if (!quoted && c === "\n") break;
    else if (!quoted && c === ",") commas++;
    else if (!quoted && c === ";") semis++;
  }
  return semis > commas ? ";" : ",";
}

const key = (v: string) => v.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
const ALIASES = new Map<string, string>();
for (const [field, names] of Object.entries({
  date: "localDate date workout_date 日期 训练日期", start: "startMs start_time datetime 开始时间", end: "endMs end_time 结束时间",
  title: "workout_name workout title 训练名称 训练标题 名称 标题", duration: "duration workout_duration duration_min 时长 训练时长 持续时间 用时",
  category: "category 类型 训练类型 分类", rawName: "rawName exercise exercise_name exercise_title movement 动作 动作名称 训练动作",
  setOrder: "set set_order set_number 组数 组次 组序号 序号", setIndex: "set_index", setType: "set_type 组类型",
  weight: "weight 重量 负重", weightKg: "weight_kg 重量kg 重量公斤 重量千克 负重kg 负重公斤 负重千克",
  weightLbs: "weight_lbs weight_lb 重量lb 重量lbs 重量磅 负重磅 负重lb 负重lbs",
  inputWeight: "input_weight", unit: "input_unit unit weight_unit 单位 重量单位", reps: "reps rep repetitions 次数 重复次数 个数",
  distance: "distance distance_m 距离", km: "distance_km", miles: "distance_miles distance_mi",
  seconds: "duration_sec duration_seconds seconds set_duration 单组时长 组时长 秒数", rpe: "rpe 自觉强度", rir: "rir 保留次数",
  supersetGroup: "superset superset_id superset_group 超级组", notes: "notes note exercise_notes 备注 动作备注",
  workoutNotes: "workout_notes description 训练备注", completed: "completed done 完成 是否完成", exercises: "exercises movements",
  name: "name", timezone: "timezone", canonicalName: "canonical_name", muscleGroup: "muscle_group", equipment: "equipment",
  laterality: "laterality", orderIndex: "order_index", sets: "sets",
})) for (const name of names.split(" ")) ALIASES.set(key(name), field);

function csvRecords(text: string): CsvTable {
  const sep = delimiter(text.trimStart()), table: CsvTable = { headers: new Set(), rows: [] }, cols = new Map<number, string>();
  let line = 1, start = 1, cellStart = 0, col = 0, width = 0, quoted = false, closed = false, escaped = false, values: Fields = {}, error: string | undefined;
  const finishCell = (end: number) => {
    const field = cols.get(col);
    if (!table.header || field) {
      let cell = text.slice(cellStart + Number(closed), end - Number(closed));
      if (escaped) cell = cell.replaceAll('""', '"');
      if (!table.header) { const n = key(cell), m = ALIASES.get(n); if (m) { cols.set(col, m); table.headers.add(n); } }
      else if (field && cell.trim()) values[field] = field === "notes" || field === "workoutNotes" ? cell : cell.trim();
    }
    col++; cellStart = end + 1; closed = false; escaped = false;
  };
  for (let i = 0; i <= text.length; i++) {
    const c = text[i];
    if (quoted && c !== undefined) {
      if (c === "\n") line++;
      else if (c === '"' && text[i + 1] === '"') { escaped = true; i++; }
      else if (c === '"') { quoted = false; closed = true; }
    } else if (c === sep) finishCell(i);
    else if (c === "\n" || c === undefined) {
      if (col || text.slice(cellStart, i).trim()) {
        finishCell(i);
        if (quoted) error = "csv_unterminated_quote";
        else if (table.header && col > width) error ??= "csv_column_count";
        const row = { start, end: line, fields: values, error };
        if (!table.header) { table.header = row; width = col; }
        else { limitRows(table.rows.length + 1); table.rows.push(row); }
      }
      start = ++line; cellStart = i + 1; col = 0; values = {}; error = undefined;
    } else if (c === '"' && i === cellStart) quoted = true;
    else if (c === '"' || closed) error = "csv_invalid_quote";
  }
  return table;
}

function readFields(value: unknown, scope: string): Fields {
  if (!isRecord(value)) return invalid(scope);
  const out: Fields = {};
  for (const [name, v] of Object.entries(value)) {
    const f = ALIASES.get(key(name));
    if (f && v != null && v !== "") out[f] = v;
  }
  return out;
}

function parseNumber(val: unknown, field: string): number | undefined {
  if (val == null || val === "") return undefined;
  if (typeof val !== "number" && !(typeof val === "string" && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(val.trim()))) {
    return invalid(field, "invalid_number");
  }
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? n : invalid(field, "invalid_number");
}

function parseDuration(v: unknown, scale: number, field: string) {
  if (typeof v === "string") {
    const clk = /^(\d+):(?:(\d{1,2}):)?(\d{2})$/.exec(v);
    if (clk && +clk[3]! < 60 && (clk[2] == null || +clk[2] < 60)) return (+clk[1]! * (clk[2] == null ? 1 : 60) + Number(clk[2] ?? 0)) * 60 + +clk[3]!;
    const u = /^(?:(\d+)h\s*)?(?:(\d+)m\s*)?(?:(\d+)s)?$/i.exec(v);
    if (u && v) return Number(u[1] ?? 0) * 3600 + Number(u[2] ?? 0) * 60 + Number(u[3] ?? 0);
  }
  const n = parseNumber(v, field);
  return n === undefined ? undefined : n * scale;
}

const MONTHS = "jan feb mar apr may jun jul aug sep oct nov dec".split(" ");
function dateReader() {
  let prevZone: string | undefined, clock: Intl.DateTimeFormat;
  return (val: unknown, field: string, zone: string): { day: string; ms?: number } => {
    if (zone !== prevZone) {
      try {
        clock = new Intl.DateTimeFormat("sv-SE", {
          timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit",
          hour: "2-digit", minute: "2-digit", second: "2-digit", fractionalSecondDigits: 3, hourCycle: "h23",
        });
      } catch (err) { if (err instanceof RangeError) return invalid("timezone"); throw err; }
      prevZone = zone;
    }
    const wall = (ms: number) => clock.format(ms).replace(" ", "T").replace(",", ".");
    const bad = (): never => invalid(field, "invalid_date", `Invalid date or time for ${field}.`);
    if (typeof val === "number" || (typeof val === "string" && /^\d{10,13}$/.test(val))) {
      const ms = Number(val);
      return Number.isSafeInteger(ms) && ms >= 0 && ms <= 8.64e15 ? { day: wall(ms).slice(0, 10), ms } : bad();
    }
    if (typeof val !== "string") return bad();
    let iso = val.trim();
    const named = /^(?:(\d{1,2}) ([A-Za-z]{3})|([A-Za-z]{3}) (\d{1,2}),) (\d{4}),? (.+)$/.exec(iso);
    if (named) {
      const mo = MONTHS.indexOf((named[2] ?? named[3])!.toLowerCase()) + 1;
      iso = `${named[5]}-${String(mo).padStart(2, "0")}-${(named[1] ?? named[4])!.padStart(2, "0")}T${named[6]}`;
    }
    const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|[+-]\d\d:?\d\d)?)?$/i.exec(iso);
    if (!m) return bad();
    const day = `${m[1]}-${m[2]!.padStart(2, "0")}-${m[3]!.padStart(2, "0")}`;
    const time = `${(m[4] ?? "0").padStart(2, "0")}:${m[5] ?? "00"}:${m[6] ?? "00"}.${(m[7] ?? "").slice(0, 3).padEnd(3, "0")}`;
    const nominal = Date.parse(`${day}T${time}Z`);
    if (!Number.isFinite(nominal) || new Date(nominal).toISOString().slice(0, 10) !== day) return bad();
    if (!m[4]) return { day };
    if (m[8]) { const ms = Date.parse(`${day}T${time}${m[8]}`); return Number.isFinite(ms) ? { day: wall(ms).slice(0, 10), ms } : bad(); }
    for (let i = 0, ms = nominal; i < 4; i++) {
      const delta = nominal - Date.parse(`${wall(ms)}Z`);
      if (!delta) return { day, ms };
      ms += delta;
    }
    return bad();
  };
}

const CAT_LABELS: Record<string, string> = {
  力量: "strength", 力量训练: "strength", 有氧: "cardio", 有氧训练: "cardio",
  高强度间歇: "hiit", 灵活性: "mobility", 体育: "sport", 其他: "other",
};
const SET_TYPES: Record<string, string> = { w: "warmup", d: "dropset", f: "failure", normal: "working", 正式: "working", 热身: "warmup", 力竭: "failure", 递减: "dropset" };
const WEIGHT_WITH_UNIT = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+))?\s*(kgs?|lbs?|pounds?|公斤|千克|磅|bw|bodyweight|自重|徒手)$/i;

function sessionFields(r: Fields, source: TrainingSourceApp, defaultZone: string, read: ReturnType<typeof dateReader>, csv: boolean): Session {
  const zone = r.timezone ?? defaultZone;
  if (typeof zone !== "string" || !zone.trim()) return invalid("timezone");
  const date = r.date == null ? undefined : read(r.date, "date", zone);
  const start = r.start == null ? date : read(r.start, "startMs", zone);
  const end = r.end == null ? undefined : read(r.end, "endMs", zone);
  const localDate = date?.day ?? start?.day ?? invalid("date", "invalid_date", "A workout date is required.");
  if (start && end && (start.ms != null && end.ms != null ? end.ms < start.ms : end.day < start.day)) return invalid("endMs", "invalid_interval");
  const elapsed = start?.ms != null && end?.ms != null ? Math.round((end.ms - start.ms) / 1000) : undefined;
  const durationSec = csv ? parseDuration(r.duration, 60, "durationSec") : parseDuration(r.seconds ?? r.duration, 1, "durationSec");
  const cat = typeof r.category === "string" ? r.category.trim().toLowerCase() : r.category;
  return checked(HealthTrainingSessionInputSchema.safeParse({
    source, localDate, timezone: zone, startMs: start?.ms, endMs: end?.ms, durationSec: durationSec ?? elapsed,
    title: r.title ?? r.name, notes: r.workoutNotes ?? (csv ? undefined : r.notes),
    category: typeof cat === "string" && Object.hasOwn(CAT_LABELS, cat) ? CAT_LABELS[cat] : cat,
    rpe: csv ? undefined : parseNumber(r.rpe, "rpe"),
  }), "session");
}

function exerciseFields(r: Fields): Exercise {
  const rawName = r.rawName ?? r.name;
  if (typeof rawName !== "string" || !rawName.trim()) return invalid("rawName", "missing_exercise_name", "An exercise name is required.");
  const info = normalizeExerciseName(rawName);
  return checked(HealthTrainingExerciseInputSchema.safeParse({
    rawName: rawName.trim(), canonicalName: r.canonicalName ?? info.canonicalName, muscleGroup: r.muscleGroup ?? info.muscleGroup,
    equipment: r.equipment ?? info.equipment, laterality: r.laterality ?? info.laterality,
    supersetGroup: typeof r.supersetGroup === "number" ? String(r.supersetGroup) : r.supersetGroup,
    notes: r.notes, orderIndex: parseNumber(r.orderIndex, "orderIndex"),
  }), "exercise");
}

function weightFields(r: Fields) {
  const original = r.inputWeight ?? r.weightLbs ?? r.weight, raw = original ?? r.weightKg;
  const tok = typeof raw === "string" ? WEIGHT_WITH_UNIT.exec(raw.trim()) : null;
  const unit = tok?.[2] ?? (r.inputWeight == null && r.weightLbs != null ? "lb" : r.unit) ?? "kg";
  if (typeof unit !== "string") return invalid("inputUnit");
  const u = unit.trim().toLowerCase();
  const inputUnit = /^(lbs?|pounds?|磅)$/.test(u) ? "lb" : /^(kgs?|公斤|千克)$/.test(u) ? "kg" : /^(bw|bodyweight|自重|徒手)$/.test(u) ? "bw" : invalid("inputUnit");
  if (tok && !tok[1] && inputUnit !== "bw") return invalid("weight", "invalid_number");
  const amount = parseNumber(tok ? tok[1] : raw, "weight");
  const explicitKg = original != null || !tok ? parseNumber(r.weightKg, "weightKg") : undefined;
  const inputWeight = original == null && !tok && inputUnit !== "kg" ? undefined : amount;
  const kg = resolveWeightKg(explicitKg, inputWeight, inputUnit);
  return { weightKg: kg == null ? null : Math.round(kg * 100) / 100, inputWeight, inputUnit };
}

function setFields(r: Fields, index: number, strong = false) {
  const order = String(r.setOrder ?? "").toLowerCase(), marked = /^[wdf]$/.test(order);
  const orderNum = marked ? undefined : parseNumber(r.setOrder, "setOrder");
  if (orderNum != null && !Number.isSafeInteger(orderNum)) return invalid("setOrder");
  const type = String(r.setType ?? (marked ? order : "working")).toLowerCase();
  const dist = parseNumber(r.km ?? r.miles ?? r.distance, "distanceM");
  const comp = String(r.completed ?? true).toLowerCase();
  const completed = /^(true|yes|1|是|完成)$/.test(comp) ? true : /^(false|no|0|否|未完成)$/.test(comp) ? false : invalid("completed");
  return checked(HealthTrainingSetInputSchema.safeParse({
    ...weightFields(r), completed,
    setIndex: parseNumber(r.setIndex, "setIndex") ?? (strong || orderNum == null ? index : Math.max(0, orderNum - 1)),
    setType: Object.hasOwn(SET_TYPES, type) ? SET_TYPES[type] : type, reps: parseNumber(r.reps, "reps"),
    durationSec: parseDuration(r.seconds, 1, "durationSec"),
    distanceM: dist == null ? undefined : dist * (r.km != null ? 1000 : r.miles != null ? 1609.344 : 1),
    rpe: parseNumber(r.rpe, "rpe"), rir: parseNumber(r.rir, "rir"),
  }), "set");
}

const normText = (s: string) => s.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
const digest = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 32);

export function computeDeterministicTrainingExternalId(session: HealthTrainingSessionInput): string {
  const exercises = (session.exercises ?? []).map((ex, idx) => {
    const sets = (ex.sets ?? []).map((s, i) => {
      const kg = resolveWeightKg(s.weightKg, s.inputWeight, s.inputUnit ?? "kg");
      return [s.setIndex ?? i, s.setType ?? "working", kg == null ? null : Math.round(kg * 100) / 100, s.inputUnit === "bw",
        s.reps ?? null, s.durationSec ?? null, s.distanceM ?? null, s.rpe ?? null, s.rir ?? null, s.completed ?? true] as const;
    }).sort((a, b) => a[0] - b[0]);
    return [
      ex.orderIndex ?? idx,
      normText(ex.canonicalName ?? normalizeExerciseName(ex.rawName).canonicalName ?? ex.rawName),
      ex.supersetGroup ?? null, sets,
    ] as const;
  }).sort((a, b) => a[0] - b[0]);
  const key = JSON.stringify([
    session.source, session.localDate, normText(session.title ?? ""),
    session.startMs ?? null, session.durationSec ?? null, exercises,
  ]);
  return `imp_${digest(key)}`;
}

const CSV_ERRORS: Record<string, string> = {
  csv_unterminated_quote: "Unterminated quoted field.", csv_invalid_quote: "Invalid CSV quote.", csv_column_count: "Too many columns in this record.",
};

function parseCsv(res: ParseTrainingImportFileResult, table: CsvTable, zone: string, emit: EmitSession) {
  if (table.header?.error) { collect(res, table.header.start, () => invalid("csv", table.header!.error!, CSV_ERRORS[table.header!.error!])); return; }
  const read = dateReader();
  type GroupedEx = { value: Exercise; notes: Set<string> };
  const groups = new Map<string, { session: Session; start: number; end: number; exercises: Map<string, GroupedEx> }>();
  for (const row of table.rows) collect(res, row.start, () => {
    if (row.error) return invalid("csv", row.error, CSV_ERRORS[row.error]);
    const r = row.fields;
    if ([r.setOrder, r.rawName].some((v) => typeof v === "string" && v.toLowerCase() === "rest timer")) return;
    const session = sessionFields(r, res.source, zone, read, true), ex = exerciseFields(r);
    const gk = JSON.stringify([session.localDate, session.startMs, session.title, session.durationSec]);
    const grp = groups.get(gk) ?? { session, start: row.start, end: row.end, exercises: new Map<string, GroupedEx>() };
    const ek = JSON.stringify([normText(ex.rawName), ex.supersetGroup]), cur = grp.exercises.get(ek);
    if (!cur && grp.exercises.size >= MAX_EXERCISES) return invalid("exercises", "too_many_exercises");
    const exercise = cur?.value ?? ex;
    if (exercise.sets.length >= MAX_SETS) return invalid("sets", "too_many_sets");
    const set = setFields(r, exercise.sets.length, res.detectedPreset === "strong_csv");
    if (cur && ex.notes && !cur.notes.has(ex.notes)) {
      const combined = [exercise.notes, ex.notes].filter(Boolean).join("\n");
      if (combined.length > 1000) return invalid("notes");
      cur.notes.add(ex.notes); exercise.notes = combined;
    }
    if (!cur) { grp.exercises.set(ek, { value: ex, notes: new Set(ex.notes ? [ex.notes] : []) }); grp.session.exercises.push(ex); }
    grp.session.notes ??= session.notes;
    exercise.sets.push(set); grp.end = row.end; groups.set(gk, grp);
  });
  for (const g of groups.values()) emit(g.session, g.start, g.end);
}

function parseJson(res: ParseTrainingImportFileResult, text: string, zone: string, emit: EmitSession) {
  let doc: unknown;
  try { doc = JSON.parse(text); }
  catch (err) { if (!(err instanceof SyntaxError)) throw err; throw new HealthCsvImportError(400, "invalid_training_json", "Malformed training JSON."); }
  let records: unknown[] = [doc];
  if (Array.isArray(doc)) records = doc;
  else if (isRecord(doc)) {
    const k = ["sessions", "workouts", "trains"].find((n) => Object.hasOwn(doc, n));
    if (k) { if (!Array.isArray(doc[k])) throw new HealthCsvImportError(400, "invalid_training_json", "Expected an array of sessions."); records = doc[k]; }
  }
  limitRows(records.length); res.totalRows = records.length;
  const read = dateReader();
  records.forEach((rec, i) => collect(res, i + 1, () => {
    const r = readFields(rec, "session"), session = sessionFields(r, res.source, zone, read, false), exs = r.exercises ?? [];
    if (!Array.isArray(exs)) return invalid("exercises");
    if (exs.length > MAX_EXERCISES) return invalid("exercises", "too_many_exercises");
    exs.forEach((raw: unknown, j: number) => collect(res, i + 1, () => {
      const e = readFields(raw, "exercise"), ex = exerciseFields(e), sets = e.sets ?? [];
      if (!Array.isArray(sets)) return invalid("sets");
      if (sets.length > MAX_SETS) return invalid("sets", "too_many_sets");
      sets.forEach((rawSet: unknown, k: number) => collect(res, i + 1, () => {
        const s = readFields(rawSet, "set");
        if (!Object.keys(s).length) return invalid("set");
        ex.sets.push(setFields({ ...s, seconds: s.seconds ?? s.duration }, k));
      }, `exercises.${j}.sets.${k}.`));
      if (!sets.length || ex.sets.length) session.exercises.push(ex);
    }, `exercises.${j}.`));
    if (!exs.length || session.exercises.length) emit(session, i + 1, i + 1);
  }));
}

export function parseTrainingImportFile(input: ParseTrainingImportFileInput): ParseTrainingImportFileResult {
  if (typeof input.content !== "string" && !(input.content instanceof Uint8Array)) {
    throw new HealthCsvImportError(400, "invalid_training_content", "Expected UTF-8 text or bytes.");
  }
  const bytes = typeof input.content === "string" ? Buffer.byteLength(input.content) : input.content.byteLength;
  if (bytes > TRAINING_IMPORT_MAX_BYTES) throw new HealthCsvImportError(413, "training_import_file_too_large", "Training import exceeds 10 MiB.");
  const text = (typeof input.content === "string" ? input.content : new TextDecoder().decode(input.content)).replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const ext = /\.(csv|json)$/i.exec(input.filename ?? "")?.[1]?.toLowerCase();
  const format = input.format ?? ext ?? (/^[{\[]/.test(text.trimStart()) ? "json" : "csv");
  if (format !== "csv" && format !== "json") throw new HealthCsvImportError(400, "invalid_training_format", "Expected CSV or JSON.");
  const table = format === "csv" ? csvRecords(text) : undefined, names = table?.headers;
  const detectedPreset: TrainingImportPreset = format === "json" ? "json" : names?.has("starttime") && names.has("exercisetitle") ? "hevy_csv"
    : names?.has("workoutname") && names.has("exercisename") && names.has("setorder") ? "strong_csv" : "generic_csv";
  const source = input.source ?? (format === "json" ? "json_import" : detectedPreset === "hevy_csv" ? "hevy" : "csv_import");
  if (!TrainingSourceAppSchema.safeParse(source).success) throw new HealthCsvImportError(400, "invalid_training_source", "Invalid training source.");
  const result: ParseTrainingImportFileResult = {
    importId: `file_${digest(text)}`, format, detectedPreset, source,
    totalRows: table?.rows.length ?? 0, sessions: [], errors: [],
  };
  const occ = new Map<string, number>();
  const emit: EmitSession = (data, sourceRowStart, sourceRowEnd) => collect(result, sourceRowStart, () => {
    const base = computeDeterministicTrainingExternalId(data), n = (occ.get(base) ?? 0) + 1;
    const externalId = n === 1 ? base : `${base}#${n}`;
    const session = checked(HealthTrainingSessionInputSchema.safeParse({ ...data, externalId }), "session");
    occ.set(base, n);
    result.sessions.push({ externalId, session, sourceRowStart, sourceRowEnd });
  });
  if (table) parseCsv(result, table, input.defaultTimezone ?? "UTC", emit);
  else parseJson(result, text, input.defaultTimezone ?? "UTC", emit);
  return result;
}
