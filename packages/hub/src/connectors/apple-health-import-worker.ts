import { createHash } from "node:crypto";
import { closeSync, openSync } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { parentPort, workerData } from "node:worker_threads";
import { crc32, createInflateRaw } from "node:zlib";
import type {
  AppleHealthActivitySummaryInput, AppleHealthBiologicalSex, AppleHealthBodyMetricV2, AppleHealthBodySampleInputV2,
  AppleHealthCharacteristicsInput, AppleHealthDailyMetricInputV2, AppleHealthDailyMetricKeyV2,
  AppleHealthSleepSegmentInput, AppleHealthSleepStage, AppleHealthTimeseriesSample, AppleHealthWorkoutInputV2,
} from "@kulo/protocol";
import type { AppleHealthImportLimits, HealthImportWorkerInput, HealthImportWorkerMessage } from "./apple-health-import.js";

class ExportError extends Error {}
const invalid = (msg: string): never => { throw new ExportError(msg); };
const badZip = (): never => invalid("Invalid or unsupported Apple Health ZIP structure.");

async function readAt(file: FileHandle, at: number, length: number): Promise<Buffer> {
  if (!Number.isSafeInteger(at) || at < 0) return badZip();
  const buf = Buffer.alloc(length);
  for (let off = 0; off < length;) {
    const { bytesRead } = await file.read(buf, off, length - off, at + off);
    if (!bytesRead) return badZip();
    off += bytesRead;
  }
  return buf;
}

const u16 = (b: Buffer, i: number) => b.readUInt16LE(i);
const u32 = (b: Buffer, i: number) => b.readUInt32LE(i);

function u64(buf: Buffer, at: number): number {
  if (at + 8 > buf.length) return badZip();
  const n = Number(buf.readBigUInt64LE(at));
  return Number.isSafeInteger(n) ? n : badZip();
}

async function centralDirectory(file: FileHandle, size: number) {
  const len = Math.min(size, 22 + 65_535), tail = await readAt(file, size - len, len);
  for (let i = len - 22; i >= 0; i--) {
    if (u32(tail, i) !== 0x06054b50 || i + 22 + u16(tail, i + 20) !== len) continue;
    if (u16(tail, i + 4) || u16(tail, i + 6) || u16(tail, i + 8) !== u16(tail, i + 10)) return badZip();
    let count = u16(tail, i + 10), bytes = u32(tail, i + 12), start = u32(tail, i + 16), end = size - len + i;
    if (count === 0xffff || start === 0xffffffff || bytes === 0xffffffff) {
      const loc = await readAt(file, end - 20, 20);
      if (u32(loc, 0) !== 0x07064b50 || u32(loc, 4) || u32(loc, 16) !== 1) return badZip();
      end = u64(loc, 8);
      const rec = await readAt(file, end, 56);
      if (u32(rec, 0) !== 0x06064b50 || u32(rec, 16) || u32(rec, 20)
        || u64(rec, 24) !== u64(rec, 32) || u64(rec, 4) < 44) return badZip();
      count = u64(rec, 32); bytes = u64(rec, 40); start = u64(rec, 48);
    }
    if (count > 100_000 || start + bytes > end || end > size) return badZip();
    return { count, start, end: start + bytes };
  }
  return badZip();
}

function entrySizes(hdr: Buffer, extra: Buffer) {
  const vals = [u32(hdr, 24), u32(hdr, 20), u32(hdr, 42)];
  if (!vals.includes(0xffffffff)) return vals;
  for (let i = 0; i + 4 <= extra.length;) {
    const id = u16(extra, i), len = u16(extra, i + 2);
    i += 4;
    if (i + len > extra.length) return badZip();
    if (id === 1) {
      const data = extra.subarray(i, i + len);
      let at = 0;
      return vals.map((v) => (v !== 0xffffffff ? v : (at += 8, u64(data, at - 8))));
    }
    i += len;
  }
  return badZip();
}

async function selectXml(file: FileHandle, size: number) {
  const central = await centralDirectory(file, size);
  let at = central.start;
  let match: { entry: Buffer; offset: number; method: number; flags: number; packed: number; unpacked: number; crc: number } | undefined;
  for (let i = 0; i < central.count; i++) {
    const hdr = await readAt(file, at, 46);
    if (u32(hdr, 0) !== 0x02014b50 || u16(hdr, 34)) return badZip();
    const flags = u16(hdr, 8), method = u16(hdr, 10);
    if (flags & (1 | 0x40 | 0x2000)) invalid("Encrypted ZIP entries are unsupported.");
    if (method !== 0 && method !== 8) invalid("Unsupported ZIP compression method.");
    const nameLen = u16(hdr, 28), extraLen = u16(hdr, 30);
    const payload = await readAt(file, at + 46, nameLen + extraLen);
    at += 46 + nameLen + extraLen + u16(hdr, 32);
    if (at > central.end) return badZip();
    const entry = payload.subarray(0, nameLen), name = entry.toString("utf8");
    if (!name || name.startsWith("/") || name.includes("\\") || name.includes("\0")
      || /^[a-z]:/i.test(name) || name.split("/").includes("..")) invalid("Unsafe path in Apple Health ZIP.");
    const attrs = u32(hdr, 38), type = (attrs >>> 16) & 0o170000;
    if (type !== 0 && type !== 0o100000 && type !== 0o040000) invalid("ZIP entries must be regular files or directories.");
    if (type === 0o040000 || (attrs & 16) || name.endsWith("/") || !/\.xml$/i.test(name) || /_cda\.xml$/i.test(name)) continue;
    if (match) invalid("Expected exactly one Apple Health XML entry.");
    const [unpacked, packed, offset] = entrySizes(hdr, payload.subarray(nameLen)) as [number, number, number];
    match = { entry, offset, method, flags, packed, unpacked, crc: u32(hdr, 16) };
  }
  if (at !== central.end) return badZip();
  if (!match) return invalid("Expected exactly one Apple Health XML entry.");
  const local = await readAt(file, match.offset, 30);
  if (u32(local, 0) !== 0x04034b50 || u16(local, 6) !== match.flags || u16(local, 8) !== match.method) return badZip();
  const localName = await readAt(file, match.offset + 30, u16(local, 26));
  if (!localName.equals(match.entry)) return badZip();
  const start = match.offset + 30 + localName.length + u16(local, 28);
  if (!match.packed || start + match.packed > central.start) return badZip();
  return { ...match, start };
}

type Attributes = Record<string, string>;
const XML_NAME = "[A-Za-z_][A-Za-z0-9_:.-]*";
const XML_ENTITIES: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&apos;": "'" };

function xmlValue(text: string): string {
  if (!text.includes("&")) return text;
  return text.replace(/&(?:amp;|lt;|gt;|quot;|apos;|#\d{1,7};|#x[\da-fA-F]{1,6};)?/g, (ref) => {
    if (ref === "&") return invalid("Custom or malformed XML entities are unsupported.");
    if (ref in XML_ENTITIES) return XML_ENTITIES[ref]!;
    const n = ref[2] === "x" ? parseInt(ref.slice(3, -1), 16) : Number(ref.slice(2, -1));
    if (n !== 9 && n !== 10 && n !== 13 && (n < 32 || n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff) || n === 0xfffe || n === 0xffff)) {
      invalid("Invalid XML character reference.");
    }
    return String.fromCodePoint(n);
  });
}

function checkAppleDoctype(token: string) {
  const doc = /^<!DOCTYPE\s+HealthData\s*(?:\[([\s\S]*)\]\s*)?>$/.exec(token);
  if (!doc) return invalid("Unsafe or unsupported XML DTD.");
  const syntax = (doc[1] ?? "").replace(/<!--[\s\S]*?-->|"[^"]*"|'[^']*'/g, " ");
  if (/\b(?:SYSTEM|PUBLIC)\b|%/i.test(syntax)) invalid("Unsafe or unsupported XML DTD.");
  const decl = /\s+|<!(?:ELEMENT|ATTLIST)\s+[^<>]*>/gy;
  for (let at = 0; at < syntax.length; at = decl.lastIndex) {
    decl.lastIndex = at;
    if (!decl.exec(syntax)) invalid("Unsafe or unsupported XML DTD.");
  }
}

type OpenElement = (name: string, attrs: Attributes, depth: number) => void;
type CloseElement = (name: string, depth: number) => void;

class HealthXmlParser {
  readonly #limits: AppleHealthImportLimits;
  readonly #onOpen: OpenElement;
  readonly #onClose: CloseElement;
  readonly #tag = new RegExp(`^<(${XML_NAME})`);
  readonly #attr = new RegExp(`\\s+(${XML_NAME})\\s*=\\s*(?:"([^"<]*)"|'([^'<]*)')`, "y");
  #stack: string[] = [];
  #buf = "";
  #offset = 1;
  #quote = "";
  #bracket = 0;
  #doctypeComment = false;
  #tokens = 0;
  #root = false;
  #dtd = false;

  constructor(limits: AppleHealthImportLimits, onOpen: OpenElement, onClose: CloseElement) {
    this.#limits = limits; this.#onOpen = onOpen; this.#onClose = onClose;
  }

  feed(text: string) {
    this.#buf += text;
    let consumed = 0;
    while (consumed < this.#buf.length) {
      const part = this.#buf.slice(consumed);
      if (part[0] !== "<") {
        const next = part.indexOf("<");
        if (next < 0) break;
        this.#text(part.slice(0, next));
        consumed += next;
        continue;
      }
      const len = this.#tokenLength(part);
      if (!len) break;
      const token = part.slice(0, len);
      if (++this.#tokens > this.#limits.maxTokens || Buffer.byteLength(token) > this.#limits.maxTokenBytes) invalid("XML token limit exceeded.");
      this.#consume(token);
      consumed += len;
      this.#offset = 1; this.#quote = ""; this.#bracket = 0; this.#doctypeComment = false;
    }
    this.#buf = this.#buf.slice(consumed);
    if (Buffer.byteLength(this.#buf) > this.#limits.maxTokenBytes) invalid("XML token limit exceeded.");
  }

  #tokenLength(text: string): number {
    const special = text.startsWith("<!--") ? "-->" : text.startsWith("<![CDATA[") ? "]]>" : text.startsWith("<?") ? "?>" : "";
    if (special) {
      const end = text.indexOf(special, this.#offset);
      if (end >= 0) return end + special.length;
      this.#offset = Math.max(1, text.length - special.length + 1);
      return 0;
    }
    if ("<!--".startsWith(text) || "<![CDATA[".startsWith(text) || "<!DOCTYPE".startsWith(text)) return 0;
    const doctype = text.startsWith("<!DOCTYPE");
    for (let i = this.#offset; i < text.length; i++) {
      const ch = text[i]!;
      if (this.#quote) { if (ch === this.#quote) this.#quote = ""; }
      else if (this.#doctypeComment) {
        const end = text.indexOf("-->", i);
        if (end < 0) { this.#offset = Math.max(i, text.length - 2); return 0; }
        this.#doctypeComment = false; i = end + 2;
      } else if (doctype && ch === "<" && "<!--".startsWith(text.slice(i)) && text.length - i < 4) { this.#offset = i; return 0; }
      else if (doctype && text.startsWith("<!--", i)) { this.#doctypeComment = true; i += 3; }
      else if (ch === '"' || ch === "'") this.#quote = ch;
      else if (doctype && ch === "[") this.#bracket++;
      else if (doctype && ch === "]") this.#bracket--;
      else if (ch === ">" && !this.#bracket) return i + 1;
    }
    this.#offset = text.length;
    return 0;
  }

  #text(text: string) {
    if (Buffer.byteLength(text) > this.#limits.maxTokenBytes) invalid("XML text token limit exceeded.");
    if (!this.#stack.length && text.trim()) invalid("Unexpected text outside HealthData.");
    xmlValue(text);
  }

  #consume(token: string) {
    if (token.startsWith("<!--")) { if (token.slice(4, -3).includes("--")) invalid("Malformed XML comment."); return; }
    if (token.startsWith("<?") || (token.startsWith("<![CDATA[") && this.#stack.length)) return;
    if (token.startsWith("<!DOCTYPE")) {
      if (this.#root || this.#dtd) invalid("Unexpected XML DTD.");
      checkAppleDoctype(token);
      this.#dtd = true;
      return;
    }
    if (token.startsWith("<!")) invalid("Unsupported XML declaration.");
    if (token.startsWith("</")) {
      const name = token.slice(2, -1).trimEnd();
      if (this.#stack.pop() !== name) invalid("Mismatched XML closing tag.");
      this.#onClose(name, this.#stack.length + 1);
      return;
    }
    const name = this.#tag.exec(token)?.[1];
    if (!name) return invalid("Malformed XML element.");
    if (!this.#stack.length) {
      if (this.#root || name !== "HealthData") invalid("Expected a single HealthData root element.");
      this.#root = true;
    }
    const depth = this.#stack.length + 1;
    if (depth > this.#limits.maxDepth) invalid("XML nesting limit exceeded.");
    const attrs: Attributes = Object.create(null), empty = token.endsWith("/>");
    let pos = name.length + 1, count = 0;
    for (;;) {
      this.#attr.lastIndex = pos;
      const m = this.#attr.exec(token);
      if (!m) break;
      const key = m[1]!;
      if (++count > this.#limits.maxAttributes || Object.hasOwn(attrs, key)) invalid("Invalid XML attributes or attribute limit exceeded.");
      attrs[key] = xmlValue((m[2] ?? m[3])!);
      pos = this.#attr.lastIndex;
    }
    if (token.slice(pos, empty ? -2 : -1).trim()) invalid("Malformed XML attributes.");
    this.#onOpen(name, attrs, depth);
    if (empty) this.#onClose(name, depth);
    else this.#stack.push(name);
  }

  finish() {
    this.#text(this.#buf);
    if (!this.#root || this.#stack.length) invalid("Incomplete HealthData XML.");
  }
}

const DAILY_TYPES: Readonly<Record<string, AppleHealthDailyMetricKeyV2>> = {
  StepCount: "steps", ActiveEnergyBurned: "active_energy_kcal", BasalEnergyBurned: "basal_energy_kcal",
  DistanceWalkingRunning: "distance_walking_running_m", FlightsClimbed: "flights_climbed",
  AppleExerciseTime: "exercise_minutes", AppleStandTime: "stand_minutes", HeartRate: "heart_rate_bpm",
  RestingHeartRate: "resting_heart_rate_bpm", HeartRateVariabilitySDNN: "hrv_sdnn_ms",
  VO2Max: "vo2_max", OxygenSaturation: "spo2_pct", RespiratoryRate: "respiratory_rate_rpm",
  WalkingHeartRateAverage: "walking_heart_rate_avg_bpm", HeartRateRecoveryOneMinute: "hr_recovery_1m_bpm",
  AppleSleepingWristTemperature: "sleeping_wrist_temp_c", AppleSleepingBreathingDisturbances: "sleep_breathing_disturbances",
  BloodPressureSystolic: "bp_systolic_mmhg", BloodPressureDiastolic: "bp_diastolic_mmhg", BloodGlucose: "blood_glucose_mg_dl",
  TimeInDaylight: "daylight_minutes", EnvironmentalAudioExposure: "env_audio_db", HeadphoneAudioExposure: "headphone_audio_db",
  DietaryWater: "dietary_water_ml",
};
const BODY_TYPES: Readonly<Record<string, AppleHealthBodyMetricV2>> = {
  BodyMass: "body_mass_kg", BodyFatPercentage: "body_fat_pct", Height: "height_cm", BodyMassIndex: "bmi", LeanBodyMass: "lean_body_mass_kg",
};
const EVENT_TYPES = {
  HKCategoryTypeIdentifierHighHeartRateEvent: "high_hr_event", HKCategoryTypeIdentifierLowHeartRateEvent: "low_hr_event",
  HKCategoryTypeIdentifierIrregularHeartRhythmEvent: "irregular_rhythm_event",
} as const;
const DYNAMIC_STATS = {
  RunningPower: ["avgPowerW", "W"], CyclingPower: ["avgPowerW", "W"], RunningSpeed: ["avgPaceSecPerKm", "pace"],
  CyclingSpeed: ["avgPaceSecPerKm", "pace"], CyclingCadence: ["avgCadenceSpm", "spm"], RunningStrideLength: ["avgStrideLengthM", "m"],
  RunningGroundContactTime: ["avgGctMs", "ms"], RunningVerticalOscillation: ["avgVerticalOscCm", "cm"],
} as const;
const SEXES: Readonly<Record<string, AppleHealthBiologicalSex>> = {
  HKBiologicalSexFemale: "female", HKBiologicalSexMale: "male", HKBiologicalSexOther: "other", HKBiologicalSexNotSet: "not_set",
  "0": "not_set", "1": "female", "2": "male", "3": "other",
};
const SLEEP_STAGES: Readonly<Record<string, AppleHealthSleepStage>> = {
  InBed: "in_bed", Awake: "awake", Asleep: "asleep_unspecified", AsleepUnspecified: "asleep_unspecified",
  AsleepCore: "asleep_core", AsleepDeep: "asleep_deep", AsleepREM: "asleep_rem",
};
const FACTORS: Record<string, Record<string, number>> = {
  count: { count: 1 }, kcal: { kcal: 1, Cal: 1, cal: 0.001, kJ: 1 / 4.184, J: 1 / 4184 },
  m: { m: 1, km: 1000, cm: 0.01, mm: 0.001, mi: 1609.344, yd: 0.9144, ft: 0.3048, in: 0.0254 },
  cm: { cm: 1, m: 100, mm: 0.1, ft: 30.48, in: 2.54 }, min: { min: 1, s: 1 / 60, hr: 60, h: 60 },
  bpm: { "count/min": 1, bpm: 1 }, rpm: { "count/min": 1, rpm: 1 }, ms: { ms: 1, s: 1000 },
  ml_kg_min: { "mL/min·kg": 1, "mL/kg/min": 1, "ml/kg/min": 1, "mL/(kg*min)": 1 },
  kg: { kg: 1, g: 0.001, lb: 0.45359237, lbs: 0.45359237, st: 6.35029318 },
  s: { s: 1, sec: 1, min: 60, h: 3600, hr: 3600 }, hr: { hr: 1, h: 1, min: 1 / 60 },
  mmHg: { mmHg: 1 }, dBASPL: { dBASPL: 1, dB: 1, dBA: 1 }, score: { score: 1 },
  mg_dl: { "mg/dL": 1, "mg/dl": 1, "mmol/L": 18.015588, "mmol/l": 18.015588, "mmol<180.1558800000541>/L": 18.015588 },
  ml: { mL: 1, ml: 1, L: 1000, l: 1000, fl_oz_us: 29.5735295625, fl_oz_imp: 28.4130625, cup_us: 236.5882365, pt_us: 473.176473 },
  W: { W: 1, "J/s": 1, kW: 1000 }, spm: { spm: 1, "count/min": 1 },
  pace: { "m/s": 1, "km/hr": 1 / 3.6, "km/h": 1 / 3.6, "mi/hr": 0.44704, mph: 0.44704 },
};

function quantity(raw: string | undefined, unit: string | undefined, target: string): number | undefined {
  if (!raw?.trim() || !unit) return;
  const n = Number(raw);
  if (!Number.isFinite(n) || (n < 0 && target !== "score")) return;
  if (target === "degC") return ["degF", "°F", "F"].includes(unit) ? (n - 32) * 5 / 9 : ["degC", "°C", "C"].includes(unit) ? n : undefined;
  if (target === "pct") return unit === "%" || unit === "count" ? (n <= 1 ? n * 100 : n) : undefined;
  const f = FACTORS[target]?.[unit];
  if (typeof f !== "number") return;
  const val = target === "pace" ? 1000 / (n * f) : n * f;
  return Number.isFinite(val) ? val : undefined;
}

const measurement = (text: string | undefined, target: string, defaultUnit?: string) => {
  const m = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)\s*(.*)$/i.exec(text?.trim() ?? "");
  return m ? quantity(m[1], m[2] || defaultUnit, target) : undefined;
};

function eventTime(text: string | undefined) {
  const m = text && /^(\d{4}-\d\d-\d\d)[T ](\d\d:\d\d:\d\d(?:\.\d+)?)\s*(?:Z|([+-])(\d\d):?(\d\d))$/.exec(text);
  if (!m) return;
  const oh = m[3] ? Number(m[4]) : 0, om = m[3] ? Number(m[5]) : 0;
  if (oh > 23 || om > 59) return;
  const zone = m[3] ? `${m[3]}${m[4]}:${m[5]}` : "UTC";
  const ms = Date.parse(`${m[1]}T${m[2]}${zone === "UTC" ? "Z" : zone}`);
  if (!Number.isFinite(ms) || ms < 0) return;
  const offset = m[3] ? (oh * 60 + om) * (m[3] === "-" ? -1 : 1) : 0;
  const localIso = new Date(ms + offset * 60_000).toISOString();
  if (localIso.slice(0, 10) !== m[1] || localIso.slice(11, 19) !== m[2]!.slice(0, 8)) return;
  return { ms, zone, offset };
}

const localDates = new Map<string, Intl.DateTimeFormat | null>();
function metadataClock(zone?: string) {
  if (!zone || zone.length > 128) return;
  if (localDates.has(zone)) return localDates.get(zone);
  let clock: Intl.DateTimeFormat | null;
  try { clock = new Intl.DateTimeFormat("sv-SE", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }); }
  catch (err) { if (!(err instanceof RangeError)) throw err; clock = null; }
  if (localDates.size >= 128) localDates.clear();
  localDates.set(zone, clock);
  return clock;
}

const exportId = (parts: unknown[]) => `export:${createHash("sha256").update(JSON.stringify(parts)).digest("hex")}`;

function parseCharacteristics(a: Attributes): AppleHealthCharacteristicsInput | undefined {
  const year = Number(/^(\d{4})(?:-\d\d-\d\d(?:$|[T ])|$)/.exec(a.HKCharacteristicTypeIdentifierDateOfBirth ?? "")?.[1]);
  const sex = a.HKCharacteristicTypeIdentifierBiologicalSex ?? "", out: AppleHealthCharacteristicsInput = {};
  if (year >= 1900 && year <= 2100) out.birthYear = year;
  if (Object.hasOwn(SEXES, sex)) out.biologicalSex = SEXES[sex];
  return Object.keys(out).length ? out : undefined;
}

function parseActivitySummary(a: Attributes, clearedAt: number): AppleHealthActivitySummaryInput | undefined {
  const localDate = a.dateComponents;
  if (!localDate || !/^\d{4}-\d\d-\d\d$/.test(localDate)) return;
  const dayStart = Date.parse(`${localDate}T00:00:00Z`);
  if (!Number.isFinite(dayStart) || dayStart < clearedAt || new Date(dayStart).toISOString().slice(0, 10) !== localDate) return;
  const ring = (f: string, u: string, shared?: string) => quantity(a[f], a[f + "Unit"] ?? shared ?? u, u);
  const pair = (f: string, u: string) => [ring(f, u), ring(`${f}Goal`, u, a[`${f}Unit`])] as const;
  const [activeEnergyKcal, activeEnergyGoal] = pair("activeEnergyBurned", "kcal");
  const [moveTimeMin, moveTimeGoal] = pair("appleMoveTime", "min");
  const [exerciseMin, exerciseGoal] = pair("appleExerciseTime", "min");
  const [standHours, standGoal] = pair("appleStandHours", "hr");
  const mode = (a.activityMoveMode ?? a.moveMode)?.replace(/^HKActivityMoveMode/i, "").replaceAll("_", "").toLowerCase();
  const moveOnly = activeEnergyKcal === undefined && activeEnergyGoal === undefined && (moveTimeMin !== undefined || moveTimeGoal !== undefined);
  return {
    localDate, moveMode: mode === "applemovetime" || mode === "2" || (!mode && moveOnly) ? "apple_move_time" : "active_energy",
    activeEnergyKcal, activeEnergyGoal, moveTimeMin, moveTimeGoal, exerciseMin, exerciseGoal, standHours, standGoal,
    isPaused: /^(?:true|1|yes)$/i.test(a.isPaused ?? ""), computedAt: Date.now(),
  };
}

type InputRecord = {
  name: string; depth: number; attrs: Attributes; metadataZone?: string; indoor?: boolean;
  thresholdBpm?: number; stats: Partial<AppleHealthWorkoutInputV2>;
};
interface Bucket {
  metric: AppleHealthDailyMetricKeyV2; day: string; zone: string; earliest: number; latestMs: number;
  sum: number; n: number; min: number; max: number; latest: number; split: number;
}
const TOP_TAGS = new Set(["Record", "Workout", "StateOfMind", "Me", "ActivitySummary"]);
const post = (msg: HealthImportWorkerMessage) => parentPort!.postMessage(msg);

// Flushes insert into import_rows. Finish each bounded read before writing to
// the same connection, while retaining the original order across batches.
function* orderedRows(db: DatabaseSync, table: "mindful_intervals" | "buckets") {
  const cols = table === "buckets" ? ["metric", "day", "minute"] : ["day", "start_ms", "end_ms", "zone"];
  const order = cols.join(","), limit = 512;
  const query = (filter: string) => db.prepare(`SELECT * FROM ${table} ${filter} ORDER BY ${order} LIMIT ${limit}`);
  const next = query(`WHERE (${order}) > (${cols.map(() => "?").join(",")})`);
  let rows = query("").all();
  while (rows.length) {
    yield* rows;
    if (rows.length < limit) return;
    const last = rows.at(-1)!;
    rows = next.all(...cols.map((column) => last[column]!));
  }
}

class ExportRows {
  readonly #data: HealthImportWorkerInput;
  readonly #db: DatabaseSync;
  readonly #insert: StatementSync;
  readonly #lookup: StatementSync;
  readonly #replace: StatementSync;
  readonly #add: StatementSync;
  readonly #mindful: StatementSync;
  readonly #pressure: StatementSync;
  #pressureCorr = false;
  #entry?: InputRecord;
  #count = 0;
  #contributions = 0;

  constructor(db: DatabaseSync, data: HealthImportWorkerInput) {
    this.#db = db; this.#data = data;
    const maxPages = Math.max(64, Math.ceil(2 * data.limits.maxDecompressedBytes / 4096));
    db.exec(`PRAGMA page_size=4096; PRAGMA max_page_count=${maxPages}; PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF;
      CREATE TABLE import_rows(domain TEXT NOT NULL, payload TEXT NOT NULL);
      CREATE TABLE buckets(metric TEXT, minute INTEGER, day TEXT, zone TEXT, priority INTEGER, source TEXT,
        sum REAL, n REAL, min REAL, max REAL, latest REAL, latestMs INTEGER, earliest INTEGER, split INTEGER,
        PRIMARY KEY(metric,minute)) WITHOUT ROWID;
      CREATE INDEX buckets_daily ON buckets(metric,day,minute);
      CREATE TABLE mindful_intervals(day TEXT, start_ms INTEGER, end_ms INTEGER, zone TEXT, PRIMARY KEY(day,start_ms,end_ms,zone)) WITHOUT ROWID;
      CREATE TABLE pressure_records(metric TEXT, start_ms INTEGER, end_ms INTEGER, value REAL, source TEXT, zone TEXT,
        PRIMARY KEY(metric,start_ms,end_ms,value,source,zone)) WITHOUT ROWID;
      BEGIN;`);
    this.#insert = db.prepare("INSERT INTO import_rows VALUES (?,?)");
    this.#mindful = db.prepare("INSERT OR IGNORE INTO mindful_intervals(day,start_ms,end_ms,zone) VALUES (?,?,?,?)");
    this.#pressure = db.prepare("INSERT OR IGNORE INTO pressure_records(metric,start_ms,end_ms,value,source,zone) VALUES (?,?,?,?,?,?)");
    this.#lookup = db.prepare("SELECT priority,source FROM buckets WHERE metric=? AND minute=?");
    this.#replace = db.prepare("INSERT OR REPLACE INTO buckets VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
    this.#add = db.prepare(`UPDATE buckets SET sum=sum+?, n=n+?, min=MIN(min,?), max=MAX(max,?),
      latest=CASE WHEN ?>=latestMs THEN ? ELSE latest END, latestMs=MAX(latestMs,?), earliest=MIN(earliest,?), split=MAX(split,?)
      WHERE metric=? AND minute=?`);
  }

  #emit(domain: string, row: unknown) { this.#insert.run(domain, JSON.stringify(row)); }

  enter(name: string, attrs: Attributes, depth: number) {
    if (depth === 2) {
      this.#pressureCorr = name === "Correlation" && attrs.type === "HKCorrelationTypeIdentifierBloodPressure";
      if (TOP_TAGS.has(name)) this.#entry = { name, depth, attrs, stats: {} };
      return;
    }
    if (this.#pressureCorr && depth === 3 && name === "Record" && /^HKQuantityTypeIdentifierBloodPressure(Systolic|Diastolic)$/.test(attrs.type ?? "")) {
      this.#entry = { name, depth, attrs, stats: {} };
      return;
    }
    const e = this.#entry;
    if (!e || depth !== e.depth + 1) return;
    if (name === "MetadataEntry") {
      const k = attrs.key, v = attrs.value;
      if (k === "HKTimeZone" && v) e.metadataZone = v;
      else if (k === "HKIndoorWorkout") e.indoor = v === "1" || v === "true";
      else if (k === "HKElevationAscended") e.stats.elevationGainM = measurement(v, "m");
      else if (k === "HKMetadataKeyHeartRateEventThreshold" || k === "HKHeartRateEventThreshold") e.thresholdBpm = measurement(v, "bpm", "bpm");
      return;
    }
    if (name !== "WorkoutStatistics" || e.name !== "Workout") return;
    const stats = e.stats, q = attrs.type?.replace(/^HKQuantityTypeIdentifier/, "") ?? "";
    if (Object.hasOwn(DYNAMIC_STATS, q)) {
      const [field, unit] = DYNAMIC_STATS[q as keyof typeof DYNAMIC_STATS], val = quantity(attrs.average, attrs.unit, unit);
      if (val !== undefined) stats[field] = val;
    } else if (q === "ActiveEnergyBurned") stats.activeEnergyKcal = quantity(attrs.sum, attrs.unit, "kcal");
    else if (q.startsWith("Distance")) { const dist = quantity(attrs.sum, attrs.unit, "m"); if (dist !== undefined) stats.distanceM = (stats.distanceM ?? 0) + dist; }
    else if (q === "HeartRate") { stats.avgHrBpm = quantity(attrs.average, attrs.unit, "bpm"); stats.maxHrBpm = quantity(attrs.maximum, attrs.unit, "bpm"); }
  }

  leave(name: string, depth: number) {
    if (depth === 2 && name === "Correlation") this.#pressureCorr = false;
    const entry = this.#entry;
    if (!entry || entry.depth !== depth || entry.name !== name) return;
    this.#entry = undefined;
    if (++this.#count % 2000 === 0) post({ type: "progress", count: this.#count });
    const a = entry.attrs;
    if (name === "Me" || name === "ActivitySummary") {
      const row = name === "Me" ? parseCharacteristics(a) : parseActivitySummary(a, this.#data.clearedAt);
      if (row) this.#emit(name === "Me" ? "characteristics" : "activity_summary", row);
      return;
    }
    const start = eventTime(a.startDate), end = eventTime(a.endDate ?? a.startDate);
    if (!start || !end || end.ms < start.ms || start.ms < this.#data.clearedAt) return;
    const clock = metadataClock(entry.metadataZone), isSleep = a.type === "HKCategoryTypeIdentifierSleepAnalysis";
    const timezone = clock ? entry.metadataZone! : isSleep ? end.zone : start.zone;
    const dayAt = (ms: number) => clock?.format(ms) ?? new Date(ms + start.offset * 60_000).toISOString().slice(0, 10);
    const sourceName = a.sourceName || undefined;

    if (entry.name === "Workout") {
      const activityType = a.workoutActivityType?.replace(/^HKWorkoutActivityType/, "").replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
      if (!activityType) return;
      return this.#emit("workouts", {
        ...entry.stats, hkUuid: exportId(["workouts", activityType, start.ms, end.ms, sourceName]),
        activityType, startMs: start.ms, endMs: end.ms, timezone, sourceName, isIndoor: entry.indoor,
        durationSec: quantity(a.duration, a.durationUnit, "s") ?? (end.ms - start.ms) / 1000,
        activeEnergyKcal: entry.stats.activeEnergyKcal ?? quantity(a.totalEnergyBurned, a.totalEnergyBurnedUnit, "kcal"),
        distanceM: entry.stats.distanceM ?? quantity(a.totalDistance, a.totalDistanceUnit, "m"),
      } satisfies AppleHealthWorkoutInputV2);
    }
    if (isSleep) {
      const k = a.value?.replace(/^HKCategoryValueSleepAnalysis/, "") ?? "";
      if (!Object.hasOwn(SLEEP_STAGES, k)) return;
      const stage = SLEEP_STAGES[k]!;
      return this.#emit("sleep", {
        hkUuid: exportId(["sleep", stage, start.ms, end.ms, sourceName]), startMs: start.ms, endMs: end.ms,
        timezone, stage, sourceName, sourceBundleId: a.sourceBundleId || undefined,
      } satisfies AppleHealthSleepSegmentInput);
    }
    if (a.type === "HKCategoryTypeIdentifierMindfulSession") return this.#mindfulInterval(start.ms, end.ms, timezone, dayAt);
    if (a.type && Object.hasOwn(EVENT_TYPES, a.type)) {
      const metric = EVENT_TYPES[a.type as keyof typeof EVENT_TYPES];
      return this.#emit("timeseries", {
        metric, localDate: dayAt(start.ms), bucketStartMs: start.ms, resolutionSec: 0, sampleCount: 1, unit: "event",
        hkUuid: exportId(["timeseries", metric, start.ms, end.ms, sourceName]), timezone, computedAt: Date.now(),
        meta: entry.thresholdBpm === undefined ? undefined : { thresholdBpm: entry.thresholdBpm },
      } satisfies AppleHealthTimeseriesSample);
    }
    const key = a.type?.replace(/^HKQuantityTypeIdentifier/, "") ?? "";
    if (Object.hasOwn(BODY_TYPES, key)) {
      const metric = BODY_TYPES[key]!, { unit, min, max } = this.#data.bodyMetrics[metric];
      const value = quantity(a.value, a.unit, unit);
      if (value === undefined || value < min || value > max) return;
      return this.#emit("body", {
        hkUuid: exportId(["body", metric, start.ms, value, sourceName]), measuredAtMs: start.ms, metric, value, unit, timezone, sourceName,
      } satisfies AppleHealthBodySampleInputV2);
    }
    const isMood = entry.name === "StateOfMind" || a.type === "HKStateOfMind";
    if (!isMood && !Object.hasOwn(DAILY_TYPES, key)) return;
    const metric = isMood ? "state_of_mind_valence" : DAILY_TYPES[key]!, def = this.#data.metrics[metric];
    const value = isMood ? quantity(a.valence, "score", "score") : quantity(a.value, a.unit, def.unit);
    if (value === undefined || ("min" in def && (value < def.min || value > def.max))) return;
    const device = [a.sourceName, a.device, a.sourceBundleId].filter(Boolean).join(" ");
    const priority = /watch/i.test(device) ? 3 : /iphone/i.test(device) ? 2 : 1;
    const source = a.sourceBundleId || a.sourceName || "";
    if ((metric === "bp_systolic_mmhg" || metric === "bp_diastolic_mmhg")
      && !this.#pressure.run(metric, start.ms, end.ms, value, source, timezone).changes) return;
    const until = Math.max(start.ms + 1, end.ms);
    const split = Number(Math.floor(start.ms / 60_000) !== Math.floor((until - 1) / 60_000));
    for (let at = start.ms; at < until;) {
      if (++this.#contributions > this.#data.limits.maxTokens * 4) invalid("Export interval budget exceeded.");
      const minute = Math.floor(at / 60_000), next = Math.min(until, (minute + 1) * 60_000);
      const weight = (next - at) / (until - start.ms), part = value * weight;
      const owner = this.#lookup.get(metric, minute);
      if (!owner || priority > Number(owner.priority) || (priority === owner.priority && source < String(owner.source))) {
        this.#replace.run(metric, minute, dayAt(at), timezone, priority, source, part, weight, value, value, value, at, start.ms, split);
      } else if (owner.priority === priority && owner.source === source) {
        this.#add.run(part, weight, value, value, at, value, at, start.ms, split, metric, minute);
      }
      at = next;
    }
  }

  #mindfulInterval(start: number, end: number, zone: string, dayAt: (ms: number) => string) {
    for (let at = start; at < end;) {
      if (++this.#contributions > this.#data.limits.maxTokens * 4) invalid("Export interval budget exceeded.");
      const day = dayAt(at);
      let boundary = Math.min(end, at + 48 * 3_600_000);
      if (dayAt(boundary - 1) !== day) {
        let lo = at + 1;
        while (lo < boundary) {
          const mid = lo + Math.floor((boundary - lo) / 2);
          if (dayAt(mid) === day) lo = mid + 1; else boundary = mid;
        }
      }
      this.#mindful.run(day, at, boundary, zone);
      at = boundary;
    }
  }

  #finishMindful() {
    let day: { date: string; zone: string; earliest: number; end: number; duration: number } | undefined;
    const flush = () => {
      if (!day) return;
      const { category, unit } = this.#data.metrics.mindful_minutes;
      this.#emit("daily", {
        localDate: day.date, metric: "mindful_minutes", category, unit, timezone: day.zone,
        computedAt: Date.now(), earliestSampleMs: day.earliest, sum: day.duration / 60_000,
      });
    };
    for (const r of orderedRows(this.#db, "mindful_intervals")) {
      const s = Number(r.start_ms), e = Number(r.end_ms);
      if (!day || r.day !== day.date) { flush(); day = { date: String(r.day), zone: String(r.zone), earliest: s, end: s, duration: 0 }; }
      day.duration += Math.max(0, e - Math.max(s, day.end));
      day.end = Math.max(day.end, e);
    }
    flush();
  }

  finish() {
    this.#finishMindful();
    let daily: Bucket | undefined;
    const flush = () => {
      if (!daily) return;
      const { metric, day, zone, sum, n, min, max, latest, earliest } = daily;
      const { unit, category, isCumulative } = this.#data.metrics[metric];
      this.#emit("daily", {
        localDate: day, metric, category, unit, timezone: zone, computedAt: Date.now(), earliestSampleMs: earliest,
        ...(isCumulative ? { sum } : { avg: sum / n, min, max, latest, sampleCount: daily.split ? undefined : n }),
      } satisfies AppleHealthDailyMetricInputV2 & { earliestSampleMs: number });
    };
    for (const raw of orderedRows(this.#db, "buckets")) {
      const b = raw as unknown as Bucket;
      if (!daily || daily.day !== b.day || daily.metric !== b.metric) { flush(); daily = b; continue; }
      daily.sum += b.sum; daily.n += b.n; daily.split ||= b.split;
      daily.min = Math.min(daily.min, b.min); daily.max = Math.max(daily.max, b.max);
      daily.latest = b.latest; daily.earliest = Math.min(daily.earliest, b.earliest);
    }
    flush();
    this.#db.exec("DROP TABLE buckets; DROP TABLE mindful_intervals; DROP TABLE pressure_records; COMMIT;");
    post({ type: "progress", count: this.#count });
  }
}

async function openStaging(data: HealthImportWorkerInput): Promise<DatabaseSync> {
  if (!data.stagingKey) return new DatabaseSync(data.stagedPath);
  const ext = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
  const sqlite: typeof import("../core/protected-sqlite.js") = await import(new URL(`../core/protected-sqlite${ext}`, import.meta.url).href);
  const key = Buffer.from(data.stagingKey);
  data.stagingKey.fill(0);
  const release = sqlite.registerDataKey(path.dirname(data.stagedPath), key);
  try { return sqlite.openDatabase(data.stagedPath); }
  finally { key.fill(0); release(); }
}

async function parse(data: HealthImportWorkerInput, file: FileHandle) {
  const { size } = await file.stat();
  const zip = data.input.endsWith(".zip") ? await selectXml(file, size) : undefined;
  closeSync(openSync(data.stagedPath, "wx", 0o600));
  const db = await openStaging(data);
  try {
    const rows = new ExportRows(db, data);
    const parser = new HealthXmlParser(data.limits, (n, a, d) => rows.enter(n, a, d), (n, d) => rows.leave(n, d));
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const inflater = zip?.method === 8 ? createInflateRaw() : undefined;
    let total = 0, checksum = 0;
    const output = new Writable({
      write(chunk: Buffer, _enc, next) {
        try {
          total += chunk.length;
          if (total > data.limits.maxDecompressedBytes) invalid("Export exceeds the decompressed byte limit.");
          if (inflater && total > data.limits.ratioThresholdBytes
            && total / Math.max(1, inflater.bytesWritten) > data.limits.maxCompressionRatio) invalid("ZIP compression ratio limit exceeded.");
          if (zip) checksum = crc32(chunk, checksum);
          parser.feed(decoder.decode(chunk, { stream: true }));
          next();
        } catch (err) { next(err as Error); }
      },
    });
    const input = file.createReadStream({ autoClose: false, ...(zip ? { start: zip.start, end: zip.start + zip.packed - 1 } : {}) });
    try { await (inflater ? pipeline(input, inflater, output) : pipeline(input, output)); }
    finally { input.destroy(); }
    if (zip && (total !== zip.unpacked || checksum !== zip.crc || (inflater && inflater.bytesWritten !== zip.packed))) return badZip();
    parser.feed(decoder.decode());
    parser.finish();
    rows.finish();
  } finally { db.close(); }
}

if (parentPort) {
  const data = workerData as HealthImportWorkerInput;
  open(data.input, "r").then(async (file) => {
    try { await parse(data, file); } finally { await file.close(); }
  }).then(() => post({ type: "complete" }), (error: unknown) => {
    post({ type: "error", message: error instanceof ExportError ? error.message : "Could not decode the Apple Health export." });
  });
}
