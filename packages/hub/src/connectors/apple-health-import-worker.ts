import { createHash } from "node:crypto";
import { closeSync, openSync } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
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
function invalid(message: string): never { throw new ExportError(message); }
const badZip = () => invalid("Invalid or unsupported Apple Health ZIP structure.");

async function readAt(file: FileHandle, at: number, length: number): Promise<Buffer> {
  if (!Number.isSafeInteger(at) || at < 0) return badZip();
  const buffer = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await file.read(buffer, offset, length - offset, at + offset);
    if (!bytesRead) return badZip();
    offset += bytesRead;
  }
  return buffer;
}
function u64(buffer: Buffer, at: number): number {
  if (at + 8 > buffer.length) return badZip();
  const n = Number(buffer.readBigUInt64LE(at));
  return Number.isSafeInteger(n) ? n : badZip();
}

async function centralDirectory(file: FileHandle, size: number) {
  const length = Math.min(size, 22 + 65_535);
  const tail = await readAt(file, size - length, length);
  for (let i = length - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) !== 0x06054b50 || i + 22 + tail.readUInt16LE(i + 20) !== length) continue;
    if (tail.readUInt16LE(i + 4) || tail.readUInt16LE(i + 6) || tail.readUInt16LE(i + 8) !== tail.readUInt16LE(i + 10)) return badZip();
    let count = tail.readUInt16LE(i + 10);
    let bytes = tail.readUInt32LE(i + 12);
    let start = tail.readUInt32LE(i + 16);
    let end = size - length + i;
    if (count === 0xffff || start === 0xffffffff || bytes === 0xffffffff) {
      const locator = await readAt(file, end - 20, 20);
      if (locator.readUInt32LE(0) !== 0x07064b50 || locator.readUInt32LE(4) || locator.readUInt32LE(16) !== 1) return badZip();
      end = u64(locator, 8);
      const record = await readAt(file, end, 56);
      if (record.readUInt32LE(0) !== 0x06064b50 || record.readUInt32LE(16) || record.readUInt32LE(20)
        || u64(record, 24) !== u64(record, 32) || u64(record, 4) < 44) return badZip();
      count = u64(record, 32);
      bytes = u64(record, 40);
      start = u64(record, 48);
    }
    if (count > 100_000 || start + bytes > end || end > size) return badZip();
    return { count, start, end: start + bytes };
  }
  return badZip();
}

function entrySizes(header: Buffer, extra: Buffer) {
  const values = [header.readUInt32LE(24), header.readUInt32LE(20), header.readUInt32LE(42)];
  if (!values.includes(0xffffffff)) return values;
  for (let i = 0; i + 4 <= extra.length;) {
    const id = extra.readUInt16LE(i);
    const length = extra.readUInt16LE(i + 2);
    i += 4;
    if (i + length > extra.length) return badZip();
    if (id === 1) {
      const data = extra.subarray(i, i + length);
      let at = 0;
      return values.map((value) => {
        if (value !== 0xffffffff) return value;
        const n = u64(data, at);
        at += 8;
        return n;
      });
    }
    i += length;
  }
  return badZip();
}

async function selectXml(file: FileHandle, size: number) {
  const central = await centralDirectory(file, size);
  let at = central.start;
  let match: { entry: Buffer; offset: number; method: number; flags: number; packed: number; unpacked: number; crc: number } | undefined;
  for (let i = 0; i < central.count; i++) {
    const header = await readAt(file, at, 46);
    if (header.readUInt32LE(0) !== 0x02014b50 || header.readUInt16LE(34)) return badZip();
    const flags = header.readUInt16LE(8);
    const method = header.readUInt16LE(10);
    if (flags & (1 | 0x40 | 0x2000)) invalid("Encrypted ZIP entries are unsupported.");
    if (method !== 0 && method !== 8) invalid("Unsupported ZIP compression method.");
    const nameLength = header.readUInt16LE(28);
    const extraLength = header.readUInt16LE(30);
    const payload = await readAt(file, at + 46, nameLength + extraLength);
    at += 46 + nameLength + extraLength + header.readUInt16LE(32);
    if (at > central.end) return badZip();
    const entry = payload.subarray(0, nameLength);
    const name = entry.toString("utf8");
    if (!name || name.startsWith("/") || name.includes("\\") || name.includes("\0")
      || /^[a-z]:/i.test(name) || name.split("/").includes("..")) invalid("Unsafe path in Apple Health ZIP.");
    const attributes = header.readUInt32LE(38);
    const type = (attributes >>> 16) & 0o170000;
    if (type !== 0 && type !== 0o100000 && type !== 0o040000) invalid("ZIP entries must be regular files or directories.");
    if (type === 0o040000 || (attributes & 16) || name.endsWith("/")) continue;
    if (!/\.xml$/i.test(name) || /_cda\.xml$/i.test(name)) continue;
    if (match) invalid("Expected exactly one Apple Health XML entry.");
    const [unpacked, packed, offset] = entrySizes(header, payload.subarray(nameLength)) as [number, number, number];
    match = { entry, offset, method, flags, packed, unpacked, crc: header.readUInt32LE(16) };
  }
  if (at !== central.end) return badZip();
  if (!match) return invalid("Expected exactly one Apple Health XML entry.");
  const local = await readAt(file, match.offset, 30);
  if (local.readUInt32LE(0) !== 0x04034b50 || local.readUInt16LE(6) !== match.flags || local.readUInt16LE(8) !== match.method) return badZip();
  const localName = await readAt(file, match.offset + 30, local.readUInt16LE(26));
  if (!localName.equals(match.entry)) return badZip();
  const start = match.offset + 30 + localName.length + local.readUInt16LE(28);
  if (!match.packed || start + match.packed > central.start) return badZip();
  return { ...match, start };
}

type Attributes = Record<string, string>;
const xmlName = "[A-Za-z_][A-Za-z0-9_:.-]*";
function xmlValue(text: string): string {
  if (!text.includes("&")) return text;
  return text.replace(/&(?:amp;|lt;|gt;|quot;|apos;|#\d{1,7};|#x[\da-fA-F]{1,6};)?/g, (ref) => {
    switch (ref) {
      case "&amp;": return "&";
      case "&lt;": return "<";
      case "&gt;": return ">";
      case "&quot;": return '"';
      case "&apos;": return "'";
      case "&": return invalid("Custom or malformed XML entities are unsupported.");
    }
    const n = ref[2] === "x" ? parseInt(ref.slice(3, -1), 16) : Number(ref.slice(2, -1));
    if (n !== 9 && n !== 10 && n !== 13 && (n < 32 || n > 0x10ffff || n >= 0xd800 && n <= 0xdfff || n === 0xfffe || n === 0xffff)) {
      invalid("Invalid XML character reference.");
    }
    return String.fromCodePoint(n);
  });
}

function checkAppleDoctype(token: string) {
  const document = /^<!DOCTYPE\s+HealthData\s*(?:\[([\s\S]*)\]\s*)?>$/.exec(token);
  if (!document) invalid("Unsafe or unsupported XML DTD.");
  // Apple uses ELEMENT and ATTLIST declarations. Comments and quoted defaults are inert;
  // check only markup for external identifiers or parameter references and never apply defaults.
  const syntax = (document[1] ?? "").replace(/<!--[\s\S]*?-->|"[^"]*"|'[^']*'/g, " ");
  if (/\b(?:SYSTEM|PUBLIC)\b|%/i.test(syntax)) invalid("Unsafe or unsupported XML DTD.");
  const declaration = /\s+|<!(?:ELEMENT|ATTLIST)\s+[^<>]*>/gy;
  let at = 0;
  while (at < syntax.length) {
    declaration.lastIndex = at;
    if (!declaration.exec(syntax)) invalid("Unsafe or unsupported XML DTD.");
    at = declaration.lastIndex;
  }
}

type OpenElement = (name: string, attrs: Attributes, depth: number) => void;
type CloseElement = (name: string, depth: number) => void;

class HealthXmlParser {
  readonly #limits: AppleHealthImportLimits;
  readonly #record: OpenElement;
  readonly #end: CloseElement;
  #stack: string[] = [];
  #buffer = "";
  #offset = 1;
  #quote = "";
  #bracket = 0;
  #doctypeComment = false;
  #tokens = 0;
  #root = false;
  #dtd = false;
  #tag = new RegExp("^<(" + xmlName + ")");
  #attr = new RegExp("\\s+(" + xmlName + ")\\s*=\\s*(?:\"([^\"<]*)\"|'([^'<]*)')", "y");

  constructor(limits: AppleHealthImportLimits, record: OpenElement, end: CloseElement) {
    this.#limits = limits;
    this.#record = record;
    this.#end = end;
  }

  feed(text: string) {
    this.#buffer += text;
    let consumed = 0;
    while (consumed < this.#buffer.length) {
      const part = this.#buffer.slice(consumed);
      if (part[0] !== "<") {
        const next = part.indexOf("<");
        if (next < 0) break;
        this.#text(part.slice(0, next));
        consumed += next;
        continue;
      }
      const length = this.#tokenLength(part);
      if (!length) break;
      const token = part.slice(0, length);
      if (++this.#tokens > this.#limits.maxTokens || Buffer.byteLength(token) > this.#limits.maxTokenBytes) invalid("XML token limit exceeded.");
      this.#consume(token);
      consumed += length;
      this.#offset = 1;
      this.#quote = "";
      this.#bracket = 0;
      this.#doctypeComment = false;
    }
    this.#buffer = this.#buffer.slice(consumed);
    if (Buffer.byteLength(this.#buffer) > this.#limits.maxTokenBytes) invalid("XML token limit exceeded.");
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
      if (this.#quote) {
        if (ch === this.#quote) this.#quote = "";
      } else if (this.#doctypeComment) {
        const end = text.indexOf("-->", i);
        if (end < 0) { this.#offset = Math.max(i, text.length - 2); return 0; }
        this.#doctypeComment = false;
        i = end + 2;
      } else if (doctype && ch === "<" && "<!--".startsWith(text.slice(i)) && text.length - i < 4) {
        this.#offset = i;
        return 0;
      } else if (doctype && text.startsWith("<!--", i)) { this.#doctypeComment = true; i += 3; }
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
    if (token.startsWith("<!--")) {
      if (token.slice(4, -3).includes("--")) invalid("Malformed XML comment.");
      return;
    }
    if (token.startsWith("<?")) return;
    if (token.startsWith("<![CDATA[") && this.#stack.length) return;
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
      this.#end(name, this.#stack.length + 1);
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
    const attrs: Attributes = Object.create(null);
    const empty = token.endsWith("/>");
    let pos = name.length + 1;
    let count = 0;
    for (;;) {
      this.#attr.lastIndex = pos;
      const match = this.#attr.exec(token);
      if (!match) break;
      const key = match[1]!;
      if (++count > this.#limits.maxAttributes || Object.hasOwn(attrs, key)) invalid("Invalid XML attributes or attribute limit exceeded.");
      attrs[key] = xmlValue((match[2] ?? match[3])!);
      pos = this.#attr.lastIndex;
    }
    if (token.slice(pos, empty ? -2 : -1).trim()) invalid("Malformed XML attributes.");
    this.#record(name, attrs, depth);
    if (empty) this.#end(name, depth);
    else this.#stack.push(name);
  }

  finish() {
    this.#text(this.#buffer);
    if (!this.#root || this.#stack.length) invalid("Incomplete HealthData XML.");
  }
}

const dailyTypes: Readonly<Record<string, AppleHealthDailyMetricKeyV2>> = {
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
const bodyTypes: Readonly<Record<string, AppleHealthBodyMetricV2>> = {
  BodyMass: "body_mass_kg", BodyFatPercentage: "body_fat_pct", Height: "height_cm", BodyMassIndex: "bmi",
  LeanBodyMass: "lean_body_mass_kg",
};
const eventTypes = {
  HKCategoryTypeIdentifierHighHeartRateEvent: "high_hr_event", HKCategoryTypeIdentifierLowHeartRateEvent: "low_hr_event",
  HKCategoryTypeIdentifierIrregularHeartRhythmEvent: "irregular_rhythm_event",
} as const;
const dynamicStats = {
  RunningPower: ["avgPowerW", "W"], CyclingPower: ["avgPowerW", "W"],
  RunningSpeed: ["avgPaceSecPerKm", "pace"], CyclingSpeed: ["avgPaceSecPerKm", "pace"],
  CyclingCadence: ["avgCadenceSpm", "spm"], RunningStrideLength: ["avgStrideLengthM", "m"],
  RunningGroundContactTime: ["avgGctMs", "ms"], RunningVerticalOscillation: ["avgVerticalOscCm", "cm"],
} as const;
const biologicalSexes: Readonly<Record<string, AppleHealthBiologicalSex>> = {
  HKBiologicalSexFemale: "female", HKBiologicalSexMale: "male", HKBiologicalSexOther: "other", HKBiologicalSexNotSet: "not_set",
  "0": "not_set", "1": "female", "2": "male", "3": "other",
};
const sleepStages: Readonly<Record<string, AppleHealthSleepStage>> = {
  InBed: "in_bed", Awake: "awake", Asleep: "asleep_unspecified", AsleepUnspecified: "asleep_unspecified",
  AsleepCore: "asleep_core", AsleepDeep: "asleep_deep", AsleepREM: "asleep_rem",
};

const factors: Record<string, Record<string, number>> = {
  count: { count: 1 }, kcal: { kcal: 1, Cal: 1, cal: 0.001, kJ: 1 / 4.184, J: 1 / 4184 },
  m: { m: 1, km: 1000, cm: 0.01, mm: 0.001, mi: 1609.344, yd: 0.9144, ft: 0.3048, in: 0.0254 },
  cm: { cm: 1, m: 100, mm: 0.1, ft: 30.48, in: 2.54 }, min: { min: 1, s: 1 / 60, hr: 60, h: 60 },
  bpm: { "count/min": 1, bpm: 1 }, rpm: { "count/min": 1, rpm: 1 },
  ms: { ms: 1, s: 1000 }, ml_kg_min: { "mL/min·kg": 1, "mL/kg/min": 1, "ml/kg/min": 1, "mL/(kg*min)": 1 },
  kg: { kg: 1, g: 0.001, lb: 0.45359237, lbs: 0.45359237, st: 6.35029318 },
  s: { s: 1, sec: 1, min: 60, h: 3600, hr: 3600 },
  hr: { hr: 1, h: 1, min: 1 / 60 }, mmHg: { mmHg: 1 }, dBASPL: { dBASPL: 1, dB: 1, dBA: 1 },
  mg_dl: { "mg/dL": 1, "mg/dl": 1, "mmol/L": 18.015588, "mmol/l": 18.015588, "mmol<180.1558800000541>/L": 18.015588 },
  ml: { mL: 1, ml: 1, L: 1000, l: 1000, fl_oz_us: 29.5735295625, fl_oz_imp: 28.4130625, cup_us: 236.5882365, pt_us: 473.176473 },
  W: { W: 1, "J/s": 1, kW: 1000 }, spm: { spm: 1, "count/min": 1 },
  pace: { "m/s": 1, "km/hr": 1 / 3.6, "km/h": 1 / 3.6, "mi/hr": 0.44704, mph: 0.44704 },
  score: { score: 1 },
};
function quantity(raw: string | undefined, unit: string | undefined, target: string): number | undefined {
  if (!raw?.trim() || !unit) return;
  const n = Number(raw);
  if (!Number.isFinite(n) || (n < 0 && target !== "score")) return;
  if (target === "degC") {
    if (["degF", "°F", "F"].includes(unit)) return (n - 32) * 5 / 9;
    if (["degC", "°C", "C"].includes(unit)) return n;
    return;
  }
  if (target === "pct") return unit === "%" || unit === "count" ? (n <= 1 ? n * 100 : n) : undefined;
  const factor = factors[target]?.[unit];
  if (typeof factor !== "number") return;
  const value = target === "pace" ? 1000 / (n * factor) : n * factor;
  return Number.isFinite(value) ? value : undefined;
}
function measurement(text: string | undefined, target: string, defaultUnit?: string) {
  const match = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)\s*(.*)$/i.exec(text?.trim() ?? "");
  return match ? quantity(match[1], match[2] || defaultUnit, target) : undefined;
}
function eventTime(text: string | undefined) {
  if (!text) return;
  // Apple uses "yyyy-MM-dd HH:mm:ss ZZZZ". Require a zone so results never depend on the Hub's TZ.
  const match = /^(\d{4}-\d\d-\d\d)[T ](\d\d:\d\d:\d\d(?:\.\d+)?)\s*(?:Z|([+-])(\d\d):?(\d\d))$/.exec(text);
  if (!match) return;
  const zone = match[3] ? match[3] + match[4] + ":" + match[5] : "UTC";
  const ms = Date.parse(match[1] + "T" + match[2] + (zone === "UTC" ? "Z" : zone));
  if (!Number.isFinite(ms) || ms < 0) return;
  const offset = match[3] ? (Number(match[4]) * 60 + Number(match[5])) * (match[3] === "-" ? -1 : 1) : 0;
  return { ms, zone, offset };
}
const localDates = new Map<string, Intl.DateTimeFormat | null>();
function metadataClock(zone?: string) {
  if (!zone || zone.length > 128) return;
  if (localDates.has(zone)) return localDates.get(zone);
  let clock: Intl.DateTimeFormat | null;
  try { clock = new Intl.DateTimeFormat("sv-SE", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }); }
  catch (error) {
    if (!(error instanceof RangeError)) throw error;
    clock = null;
  }
  if (localDates.size >= 128) localDates.clear();
  localDates.set(zone, clock);
  return clock;
}
function exportId(parts: unknown[]) {
  return "export:" + createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function characteristics(attrs: Attributes): AppleHealthCharacteristicsInput | undefined {
  const year = Number(/^(\d{4})(?:-\d\d-\d\d(?:$|[T ])|$)/.exec(attrs.HKCharacteristicTypeIdentifierDateOfBirth ?? "")?.[1]);
  const sex = attrs.HKCharacteristicTypeIdentifierBiologicalSex ?? "";
  const result: AppleHealthCharacteristicsInput = {};
  if (year >= 1900 && year <= 2100) result.birthYear = year;
  if (Object.hasOwn(biologicalSexes, sex)) result.biologicalSex = biologicalSexes[sex];
  return Object.keys(result).length ? result : undefined;
}

function activitySummary(attrs: Attributes, clearedAt: number): AppleHealthActivitySummaryInput | undefined {
  const localDate = attrs.dateComponents;
  if (!localDate || !/^\d{4}-\d\d-\d\d$/.test(localDate)) return;
  const dayStart = Date.parse(localDate + "T00:00:00Z");
  if (!Number.isFinite(dayStart) || dayStart < clearedAt || new Date(dayStart).toISOString().slice(0, 10) !== localDate) return;
  const ring = (field: string, unit: string, sharedUnit?: string) =>
    quantity(attrs[field], attrs[field + "Unit"] ?? sharedUnit ?? unit, unit);
  const activeEnergyKcal = ring("activeEnergyBurned", "kcal");
  const activeEnergyGoal = ring("activeEnergyBurnedGoal", "kcal", attrs.activeEnergyBurnedUnit);
  const moveTimeMin = ring("appleMoveTime", "min");
  const moveTimeGoal = ring("appleMoveTimeGoal", "min", attrs.appleMoveTimeUnit);
  const mode = (attrs.activityMoveMode ?? attrs.moveMode)?.replace(/^HKActivityMoveMode/i, "").replaceAll("_", "").toLowerCase();
  const moveTimeOnly = activeEnergyKcal === undefined && activeEnergyGoal === undefined && (moveTimeMin !== undefined || moveTimeGoal !== undefined);
  return {
    localDate, moveMode: mode === "applemovetime" || mode === "2" || (!mode && moveTimeOnly) ? "apple_move_time" : "active_energy",
    activeEnergyKcal, activeEnergyGoal, moveTimeMin, moveTimeGoal,
    exerciseMin: ring("appleExerciseTime", "min"), exerciseGoal: ring("appleExerciseTimeGoal", "min", attrs.appleExerciseTimeUnit),
    standHours: ring("appleStandHours", "hr"), standGoal: ring("appleStandHoursGoal", "hr", attrs.appleStandHoursUnit),
    isPaused: /^(?:true|1|yes)$/i.test(attrs.isPaused ?? ""), computedAt: Date.now(),
  };
}

type InputRecord = {
  name: string; depth: number; attrs: Attributes; metadataZone?: string; indoor?: boolean; thresholdBpm?: number;
  stats: Partial<AppleHealthWorkoutInputV2>;
};
interface Bucket {
  metric: AppleHealthDailyMetricKeyV2; day: string; zone: string; earliest: number; latestMs: number;
  sum: number; n: number; min: number; max: number; latest: number; split: number;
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
  #pressureCorrelation = false;
  #entry?: InputRecord;
  #count = 0;
  #contributions = 0;
  constructor(db: DatabaseSync, data: HealthImportWorkerInput) {
    this.#db = db;
    this.#data = data;
    // Bound derived minute buckets and row payloads as well as the XML that produced them.
    const maxPages = Math.max(64, Math.ceil(2 * data.limits.maxDecompressedBytes / 4096));
    db.exec(`
      PRAGMA page_size=4096;
      PRAGMA max_page_count=${maxPages};
      PRAGMA journal_mode=OFF;
      PRAGMA synchronous=OFF;
      CREATE TABLE import_rows(domain TEXT NOT NULL, payload TEXT NOT NULL);
      CREATE TABLE buckets(metric TEXT, minute INTEGER, day TEXT, zone TEXT, priority INTEGER, source TEXT,
        sum REAL, n REAL, min REAL, max REAL, latest REAL, latestMs INTEGER, earliest INTEGER, split INTEGER,
        PRIMARY KEY(metric,minute)) WITHOUT ROWID;
      CREATE INDEX buckets_daily ON buckets(metric,day,minute);
      CREATE TABLE mindful_intervals(day TEXT, start_ms INTEGER, end_ms INTEGER, zone TEXT,
        PRIMARY KEY(day,start_ms,end_ms,zone)) WITHOUT ROWID;
      CREATE TABLE pressure_records(metric TEXT, start_ms INTEGER, end_ms INTEGER, value REAL, source TEXT, zone TEXT,
        PRIMARY KEY(metric,start_ms,end_ms,value,source,zone)) WITHOUT ROWID;
      BEGIN;
    `);
    this.#insert = db.prepare("INSERT INTO import_rows VALUES (?,?)");
    this.#mindful = db.prepare("INSERT OR IGNORE INTO mindful_intervals(day,start_ms,end_ms,zone) VALUES (?,?,?,?)");
    this.#pressure = db.prepare("INSERT OR IGNORE INTO pressure_records(metric,start_ms,end_ms,value,source,zone) VALUES (?,?,?,?,?,?)");
    this.#lookup = db.prepare("SELECT priority,source FROM buckets WHERE metric=? AND minute=?");
    this.#replace = db.prepare("INSERT OR REPLACE INTO buckets VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
    this.#add = db.prepare(`UPDATE buckets SET sum=sum+?, n=n+?, min=MIN(min,?), max=MAX(max,?),
      latest=CASE WHEN ?>=latestMs THEN ? ELSE latest END, latestMs=MAX(latestMs,?), earliest=MIN(earliest,?), split=MAX(split,?)
      WHERE metric=? AND minute=?`);
  }

  enter(name: string, attrs: Attributes, depth: number) {
    if (depth === 2) {
      this.#pressureCorrelation = name === "Correlation" && attrs.type === "HKCorrelationTypeIdentifierBloodPressure";
      if (name === "Record" || name === "Workout" || name === "StateOfMind" || name === "Me" || name === "ActivitySummary") {
        this.#entry = { name, depth, attrs, stats: {} };
      }
      return;
    }
    if (this.#pressureCorrelation && depth === 3 && name === "Record" && /^HKQuantityTypeIdentifierBloodPressure(Systolic|Diastolic)$/.test(attrs.type ?? "")) {
      this.#entry = { name, depth, attrs, stats: {} };
      return;
    }
    if (!this.#entry || depth !== this.#entry.depth + 1) return;
    if (name === "MetadataEntry") {
      if (attrs.key === "HKTimeZone" && attrs.value) this.#entry.metadataZone = attrs.value;
      if (attrs.key === "HKIndoorWorkout") this.#entry.indoor = attrs.value === "1" || attrs.value === "true";
      if (attrs.key === "HKElevationAscended") this.#entry.stats.elevationGainM = measurement(attrs.value, "m");
      if (attrs.key === "HKMetadataKeyHeartRateEventThreshold" || attrs.key === "HKHeartRateEventThreshold") {
        this.#entry.thresholdBpm = measurement(attrs.value, "bpm", "bpm");
      }
      return;
    }
    if (name !== "WorkoutStatistics" || this.#entry.name !== "Workout") return;
    const stats = this.#entry.stats;
    const type = attrs.type?.replace(/^HKQuantityTypeIdentifier/, "") ?? "";
    if (Object.hasOwn(dynamicStats, type)) {
      const [field, unit] = dynamicStats[type as keyof typeof dynamicStats];
      const value = quantity(attrs.average, attrs.unit, unit);
      if (value !== undefined) stats[field] = value;
    }
    if (attrs.type === "HKQuantityTypeIdentifierActiveEnergyBurned") stats.activeEnergyKcal = quantity(attrs.sum, attrs.unit, "kcal");
    if (/^HKQuantityTypeIdentifierDistance/.test(attrs.type ?? "")) {
      const distance = quantity(attrs.sum, attrs.unit, "m");
      if (distance !== undefined) stats.distanceM = (stats.distanceM ?? 0) + distance;
    }
    if (attrs.type === "HKQuantityTypeIdentifierHeartRate") {
      stats.avgHrBpm = quantity(attrs.average, attrs.unit, "bpm");
      stats.maxHrBpm = quantity(attrs.maximum, attrs.unit, "bpm");
    }
  }

  leave(name: string, depth: number) {
    if (depth === 2 && name === "Correlation") this.#pressureCorrelation = false;
    const entry = this.#entry;
    if (!entry || entry.depth !== depth || entry.name !== name) return;
    this.#entry = undefined;
    if (++this.#count % 2000 === 0) post({ type: "progress", count: this.#count });
    const a = entry.attrs;
    if (name === "Me" || name === "ActivitySummary") {
      const row = name === "Me" ? characteristics(a) : activitySummary(a, this.#data.clearedAt);
      if (row) this.#insert.run(name === "Me" ? "characteristics" : "activity_summary", JSON.stringify(row));
      return;
    }
    const start = eventTime(a.startDate);
    const end = eventTime(a.endDate ?? a.startDate);
    if (!start || !end || end.ms < start.ms || start.ms < this.#data.clearedAt) return;
    const clock = metadataClock(entry.metadataZone);
    const isSleep = a.type === "HKCategoryTypeIdentifierSleepAnalysis";
    const timezone = clock ? entry.metadataZone! : isSleep ? end.zone : start.zone;
    const dayAt = (ms: number) => clock?.format(ms) ?? new Date(ms + start.offset * 60_000).toISOString().slice(0, 10);
    const sourceName = a.sourceName || undefined;
    if (entry.name === "Workout") {
      const activityType = a.workoutActivityType?.replace(/^HKWorkoutActivityType/, "").replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
      if (!activityType) return;
      const row: AppleHealthWorkoutInputV2 = {
        ...entry.stats,
        hkUuid: exportId(["workouts", activityType, start.ms, end.ms, sourceName]),
        activityType, startMs: start.ms, endMs: end.ms, timezone, sourceName,
        durationSec: quantity(a.duration, a.durationUnit, "s") ?? (end.ms - start.ms) / 1000,
        activeEnergyKcal: entry.stats.activeEnergyKcal ?? quantity(a.totalEnergyBurned, a.totalEnergyBurnedUnit, "kcal"),
        distanceM: entry.stats.distanceM ?? quantity(a.totalDistance, a.totalDistanceUnit, "m"),
        isIndoor: entry.indoor,
      };
      this.#insert.run("workouts", JSON.stringify(row));
      return;
    }
    if (isSleep) {
      const key = a.value?.replace(/^HKCategoryValueSleepAnalysis/, "") ?? "";
      if (!Object.hasOwn(sleepStages, key)) return;
      const stage = sleepStages[key]!;
      const row: AppleHealthSleepSegmentInput = {
        hkUuid: exportId(["sleep", stage, start.ms, end.ms, sourceName]),
        startMs: start.ms, endMs: end.ms, timezone, stage, sourceName, sourceBundleId: a.sourceBundleId || undefined,
      };
      this.#insert.run("sleep", JSON.stringify(row));
      return;
    }
    if (a.type === "HKCategoryTypeIdentifierMindfulSession") {
      this.#mindfulInterval(start.ms, end.ms, timezone, dayAt);
      return;
    }
    if (a.type && Object.hasOwn(eventTypes, a.type)) {
      const metric = eventTypes[a.type as keyof typeof eventTypes];
      const row: AppleHealthTimeseriesSample = {
        metric, localDate: dayAt(start.ms), bucketStartMs: start.ms, resolutionSec: 0, sampleCount: 1, unit: "event",
        hkUuid: exportId(["timeseries", metric, start.ms, end.ms, sourceName]), timezone, computedAt: Date.now(),
        meta: entry.thresholdBpm === undefined ? undefined : { thresholdBpm: entry.thresholdBpm },
      };
      this.#insert.run("timeseries", JSON.stringify(row));
      return;
    }
    const key = a.type?.replace(/^HKQuantityTypeIdentifier/, "") ?? "";
    if (Object.hasOwn(bodyTypes, key)) {
      const metric = bodyTypes[key]!;
      const { unit, min, max } = this.#data.bodyMetrics[metric];
      const value = quantity(a.value, a.unit, unit);
      if (value === undefined || value < min || value > max) return;
      const row: AppleHealthBodySampleInputV2 = {
        hkUuid: exportId(["body", metric, start.ms, value, sourceName]), measuredAtMs: start.ms, metric, value, unit, timezone, sourceName,
      };
      this.#insert.run("body", JSON.stringify(row));
      return;
    }
    const isMood = entry.name === "StateOfMind" || a.type === "HKStateOfMind";
    if (!isMood && !Object.hasOwn(dailyTypes, key)) return;
    const metric = isMood ? "state_of_mind_valence" : dailyTypes[key]!;
    const definition = this.#data.metrics[metric];
    const value = isMood ? quantity(a.valence, "score", "score") : quantity(a.value, a.unit, definition.unit);
    if (value === undefined || ("min" in definition && (value < definition.min || value > definition.max))) return;
    const device = [a.sourceName, a.device, a.sourceBundleId].filter(Boolean).join(" ");
    const priority = /watch/i.test(device) ? 3 : /iphone/i.test(device) ? 2 : 1;
    const source = a.sourceBundleId || a.sourceName || "";
    // Blood pressure components may appear both at the top level and inside their correlation.
    if ((metric === "bp_systolic_mmhg" || metric === "bp_diastolic_mmhg") &&
        !this.#pressure.run(metric, start.ms, end.ms, value, source, timezone).changes) return;
    // Splitting an interval lets a Watch replace only the overlapping part of another device’s record.
    const until = Math.max(start.ms + 1, end.ms);
    const split = Number(Math.floor(start.ms / 60_000) !== Math.floor((until - 1) / 60_000));
    for (let at = start.ms; at < until;) {
      if (++this.#contributions > this.#data.limits.maxTokens * 4) invalid("Export interval budget exceeded.");
      const minute = Math.floor(at / 60_000);
      const next = Math.min(until, (minute + 1) * 60_000);
      const weight = (next - at) / (until - start.ms);
      const part = value * weight;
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
      // A local day can span a DST transition. Find the first instant assigned to the next date.
      if (dayAt(boundary - 1) !== day) {
        let lo = at + 1;
        while (lo < boundary) {
          const mid = lo + Math.floor((boundary - lo) / 2);
          if (dayAt(mid) === day) lo = mid + 1;
          else boundary = mid;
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
      this.#insert.run("daily", JSON.stringify({ localDate: day.date, metric: "mindful_minutes", category, unit, timezone: day.zone,
        computedAt: Date.now(), earliestSampleMs: day.earliest, sum: day.duration / 60_000 }));
    };
    for (const row of this.#db.prepare("SELECT * FROM mindful_intervals ORDER BY day,start_ms,end_ms,zone").iterate()) {
      const start = Number(row.start_ms), end = Number(row.end_ms);
      if (!day || row.day !== day.date) {
        flush();
        day = { date: String(row.day), zone: String(row.zone), earliest: start, end: start, duration: 0 };
      }
      day.duration += Math.max(0, end - Math.max(start, day.end));
      day.end = Math.max(day.end, end);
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
      const row: AppleHealthDailyMetricInputV2 & { earliestSampleMs: number } = {
        localDate: day, metric, category, unit, timezone: zone, computedAt: Date.now(), earliestSampleMs: earliest,
        ...(isCumulative ? { sum } : { avg: sum / n, min, max, latest, sampleCount: daily.split ? undefined : n }),
      };
      this.#insert.run("daily", JSON.stringify(row));
    };
    for (const raw of this.#db.prepare("SELECT * FROM buckets ORDER BY metric,day,minute").iterate()) {
      const b = raw as unknown as Bucket;
      if (!daily || daily.day !== b.day || daily.metric !== b.metric) { flush(); daily = b; continue; }
      daily.sum += b.sum;
      daily.n += b.n;
      daily.split ||= b.split;
      daily.min = Math.min(daily.min, b.min);
      daily.max = Math.max(daily.max, b.max);
      daily.latest = b.latest;
      daily.earliest = Math.min(daily.earliest, b.earliest);
    }
    flush();
    this.#db.exec("DROP TABLE buckets; DROP TABLE mindful_intervals; DROP TABLE pressure_records; COMMIT;");
    post({ type: "progress", count: this.#count });
  }
}

function post(message: HealthImportWorkerMessage) { parentPort!.postMessage(message); }

async function parse(data: HealthImportWorkerInput, file: FileHandle) {
  const { size } = await file.stat();
  const zip = data.input.endsWith(".zip") ? await selectXml(file, size) : undefined;
  closeSync(openSync(data.stagedPath, "wx", 0o600));
  const db = new DatabaseSync(data.stagedPath);
  try {
    const rows = new ExportRows(db, data);
    const parser = new HealthXmlParser(data.limits, (name, a, depth) => rows.enter(name, a, depth), (name, depth) => rows.leave(name, depth));
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const inflater = zip?.method === 8 ? createInflateRaw() : undefined;
    let total = 0;
    let checksum = 0;
    const output = new Writable({
      write(chunk: Buffer, _encoding, next) {
        try {
          total += chunk.length;
          if (total > data.limits.maxDecompressedBytes) invalid("Export exceeds the decompressed byte limit.");
          if (inflater && total > data.limits.ratioThresholdBytes
            && total / Math.max(1, inflater.bytesWritten) > data.limits.maxCompressionRatio) invalid("ZIP compression ratio limit exceeded.");
          if (zip) checksum = crc32(chunk, checksum);
          parser.feed(decoder.decode(chunk, { stream: true }));
          next();
        } catch (error) { next(error as Error); }
      },
    });
    const input = file.createReadStream({ autoClose: false, ...(zip ? { start: zip.start, end: zip.start + zip.packed - 1 } : {}) });
    try {
      if (inflater) await pipeline(input, inflater, output);
      else await pipeline(input, output);
    } finally { input.destroy(); }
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
