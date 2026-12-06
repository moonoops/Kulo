import { createHash } from "node:crypto";
import { promises as dns } from "node:dns";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { SerialQueue } from "../core/json-store.js";
import { isRecord, readNonEmptyString } from "../core/validation.js";
import { isPrivateOrReservedIp, stripBrackets } from "../net-policy.js";

/** Candidate official contract: POST /api_trains_for_llm_v2 with { schema_version: "train_open_api_v2", date: "YYYY-MM-DD" }. */
export const XUNJI_DEFAULT_BASE_URL = "https://trains.xunjiapp.cn";
export const XUNJI_API_PATH = "/api_trains_for_llm_v2";
export const XUNJI_DEFAULT_ENDPOINT = XUNJI_DEFAULT_BASE_URL + XUNJI_API_PATH;
export const XUNJI_SCHEMA_VERSION = "train_open_api_v2";
export const XUNJI_VAULT_REF = "health:xunji:default";

export type XunjiSetType = "warmup" | "working" | "dropset" | "failure" | "amrap";
export type XunjiWeightUnit = "kg" | "lb" | "bw";
export type XunjiAuthStatus = "unconfigured" | "ok" | "reauth_required" | "origin_mismatch";
export interface XunjiParsedSet {
  setIndex: number; setType: XunjiSetType; weightKg?: number; inputUnit: XunjiWeightUnit; reps?: number;
  durationSec?: number; distanceM?: number; rpe?: number; rir?: number; completed: boolean;
}
export interface XunjiParsedExercise {
  orderIndex: number; rawName: string; muscleGroup?: string; equipment?: string;
  laterality?: "bilateral" | "unilateral" | "unknown"; supersetGroup?: string; notes?: string; sets: XunjiParsedSet[];
}
export interface XunjiParsedSession {
  source: "xunji"; externalId: string; localDate: string; startMs?: number; endMs?: number; durationSec?: number;
  timezone: string; title?: string; category: string; rpe?: number; notes?: string; exercises: XunjiParsedExercise[];
}
export interface XunjiVaultPort {
  get(ref: string): Promise<Record<string, string> | undefined>;
  set(ref: string, fields: Record<string, string>): Promise<void>;
  delete(ref: string): Promise<void>;
}
export interface XunjiSyncStateRecord {
  enabled: boolean; vaultRef?: string; boundOrigin?: string; lastSyncedDate?: string; lastSyncAt?: number; lastError?: string;
  consecutiveAuthFails: number; schemaDriftCount: number; schemaDriftKeys: Record<string, number>;
  config?: { baseUrl?: string; timezone?: string; backfillDays?: number; authStatus?: XunjiAuthStatus };
}
type MaybePromise<T> = T | Promise<T>;
export interface XunjiSyncStorePort {
  readSyncState(): MaybePromise<XunjiSyncStateRecord | undefined>;
  writeSyncState(state: XunjiSyncStateRecord): MaybePromise<void>;
  commitSessions(input: {
    localDate: string; sessions: readonly XunjiParsedSession[]; isBackfill: boolean; expectedClearEpoch: number;
  }): MaybePromise<{ committed: boolean; sessionCount: number }>;
}
type Address = { address: string; family: 4 | 6 };
export type XunjiDnsLookup = (hostname: string) => Promise<readonly Address[] | Address>;
type TransportRequest = {
  url: URL; pinned: Address; method: "POST"; headers: Record<string, string>; body: string;
  signal: AbortSignal; connectTimeoutMs: number; maxResponseBytes: number;
};
export type XunjiTransport = (request: TransportRequest) => Promise<{ status: number; headers?: http.IncomingHttpHeaders; body: string }>;
type TestNetOpts = { allowInsecureHttpForTest?: boolean; allowPrivateIpForTest?: boolean };
export interface XunjiConfiguration { apiKey?: string; baseUrl?: string; enabled?: boolean; timezone?: string }
export interface XunjiConnectorOptions extends TestNetOpts {
  vault: XunjiVaultPort; store: XunjiSyncStorePort; canWrite: () => boolean; getClearEpoch: () => number;
  isEnabled?: () => boolean; isWorkoutsAllowed?: () => boolean; rememberSecrets?: (values: readonly string[]) => void;
  redact?: (text: string) => string; sourceTimezone?: string; now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>; random?: () => number;
  dnsLookup?: XunjiDnsLookup; transport?: XunjiTransport;
  pollIntervalMs?: number; backfillDays?: number; requestTimeoutMs?: number; connectTimeoutMs?: number;
  maxResponseBytes?: number; minRequestIntervalMs?: number; dailyRequestBudget?: number;
  onDemandThrottleMs?: number; maxRetries?: number; retryBaseDelayMs?: number;
}

const MESSAGES = {
  xunji_invalid_url: "Invalid Xunji URL.", xunji_ssrf_blocked: "Xunji destination blocked.",
  xunji_origin_mismatch: "Re-enter the key for this origin.", xunji_missing_credentials: "Configure Xunji credentials.",
  xunji_redirect_blocked: "Xunji redirect blocked.", xunji_response_too_large: "Xunji response too large.",
  xunji_timeout: "Xunji request timed out.", xunji_aborted: "Xunji sync interrupted.",
  xunji_auth_failed: "Xunji credentials rejected. Reconfigure the connection.",
  xunji_rate_limited: "Xunji rate limit reached.", xunji_daily_budget_exhausted: "Daily Xunji request budget exhausted.",
  xunji_http_error: "Xunji request failed.", xunji_parse_error: "Invalid Xunji training data.",
  xunji_read_only: "Training sync is unavailable for writing.",
} as const;
type XunjiCode = keyof typeof MESSAGES;

export class XunjiConnectorError extends Error {
  readonly status?: number;
  readonly retryAfterMs?: number;
  constructor(readonly code: XunjiCode, details: { status?: number; retryAfterMs?: number } | string = {}) {
    super(MESSAGES[code]);
    this.name = "XunjiConnectorError";
    if (typeof details === "object") { this.status = details.status; this.retryAfterMs = details.retryAfterMs; }
  }
}

const fail = (code: XunjiCode, status?: number, retryAfterMs?: number) => new XunjiConnectorError(code, { status, retryAfterMs });
const safeErr = (err: unknown) => err instanceof XunjiConnectorError ? fail(err.code, err.status, err.retryAfterMs) : fail("xunji_http_error");
const rethrowSafe = (e: unknown): never => { throw safeErr(e); };
const sha256 = (data: string) => createHash("sha256").update(data).digest("hex");

export function validateXunjiBaseUrl(rawUrl: string, opts: TestNetOpts = {}) {
  const url = URL.parse(rawUrl);
  const okProto = url?.protocol === "https:" || (opts.allowInsecureHttpForTest === true && url?.protocol === "http:");
  if (!url || !okProto || url.username || url.password || /[?#]/.test(url.href)) throw fail("xunji_invalid_url");
  const clean = url.pathname.replace(/\/+$/, "");
  url.pathname = clean.endsWith(XUNJI_API_PATH) ? clean : clean + XUNJI_API_PATH;
  return { origin: url.origin, endpointUrl: url };
}

export function isBlockedIpAddress(ip: string): boolean {
  const addr = stripBrackets(ip).split("%")[0]!, ver = isIP(addr);
  if (ver === 4) return isPrivateOrReservedIp(addr);
  if (ver !== 6 || isPrivateOrReservedIp(addr)) return true;
  const [l, r = ""] = new URL(`http://[${addr}]`).hostname.slice(1, -1).split("::");
  const words = (p: string) => (p ? p.split(":").map((w) => parseInt(w, 16)) : []);
  const h = words(l!), t = words(r), b: number[] = [...h, ...Array(8 - h.length - t.length).fill(0), ...t];
  if (b.slice(0, 5).every((w) => !w) && (b[5] === 0 || b[5] === 0xffff)) return true;
  return b[0] === 0x64 && b[1] === 0xff9b && b.slice(2, 6).every((w) => !w)
    && isPrivateOrReservedIp([b[6]! >> 8, b[6]! & 255, b[7]! >> 8, b[7]! & 255].join("."));
}

export async function resolveAndPinXunjiHost(hostname: string, dnsLookup?: XunjiDnsLookup, opts: TestNetOpts = {}): Promise<Address> {
  const host = stripBrackets(hostname), fam = isIP(host);
  if (opts.allowPrivateIpForTest !== true && /(^|\.)(localhost|local|internal)$/.test(host)) throw fail("xunji_ssrf_blocked");
  const res = fam ? { address: host, family: fam } : await (dnsLookup ? dnsLookup(host) : dns.lookup(host, { all: true, verbatim: true })).catch(rethrowSafe);
  const recs = "address" in res ? [res] : res, first = recs[0];
  const bad = (r: { address: string; family: number } | undefined) => !r || !isIP(r.address) || isIP(r.address) !== r.family
    || (isBlockedIpAddress(r.address) && !(opts.allowPrivateIpForTest === true && r.address === "127.0.0.1"));
  if (!first || recs.some(bad)) throw fail("xunji_ssrf_blocked");
  return { address: first.address, family: first.family === 4 ? 4 : 6 };
}

const pinnedLookup = ({ address, family }: Address): NonNullable<http.RequestOptions["lookup"]> =>
  (_h, o, cb) => (o?.all ? cb(null, [{ address, family }]) : cb(null, address, family));

export const createPinnedXunjiAgent = (pinned: Address, hostname: string, tlsOptions: https.AgentOptions = {}) =>
  new https.Agent({ keepAlive: false, servername: isIP(stripBrackets(hostname)) ? undefined : hostname, ...tlsOptions, lookup: pinnedLookup(pinned) });

async function executePinnedHttpRequest(req: TransportRequest) {
  const { url, pinned, signal, maxResponseBytes } = req, tls = url.protocol === "https:";
  const agent = tls ? createPinnedXunjiAgent(pinned, url.hostname) : new http.Agent({ keepAlive: false, lookup: pinnedLookup(pinned) });
  let clientReq: http.ClientRequest | undefined, timer: NodeJS.Timeout | undefined;
  try {
    const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
      clientReq = (tls ? https : http).request(url, { method: req.method, headers: req.headers, agent, signal }, resolve);
      timer = setTimeout(() => clientReq?.destroy(fail("xunji_timeout")), req.connectTimeoutMs);
      clientReq.on("socket", (s) => s.once(tls ? "secureConnect" : "connect", () => clearTimeout(timer)));
      clientReq.on("error", reject).end(req.body);
    });
    const status = res.statusCode!, headers = res.headers;
    if (status >= 300 && status < 400) { res.resume(); throw fail("xunji_redirect_blocked", status); }
    if (status < 200 || status >= 300) { res.resume(); return { status, headers, body: "" }; }
    const enc = headers["content-encoding"]?.toLowerCase();
    const dec = enc === "gzip" ? createGunzip() : enc === "deflate" ? createInflate() : enc === "br" ? createBrotliDecompress() : undefined;
    if (enc && enc !== "identity" && !dec) throw fail("xunji_parse_error");
    const chunks: Buffer[] = [];
    let bytes = 0, wire = 0;
    if (dec) res.on("error", (e) => dec.destroy(e)).on("data", (c: Buffer) => {
      if ((wire += c.length) > maxResponseBytes) res.destroy(fail("xunji_response_too_large"));
    });
    for await (const chunk of dec ? res.pipe(dec) : res) {
      if ((bytes += chunk.length) > maxResponseBytes) throw fail("xunji_response_too_large");
      chunks.push(chunk);
    }
    return { status, headers, body: Buffer.concat(chunks).toString("utf8") };
  } catch (err) {
    if (err instanceof Error && "code" in err && /^(Z_|ERR_(?:ZLIB|BROTLI))/.test(String(err.code))) throw fail("xunji_parse_error");
    throw err;
  } finally { clearTimeout(timer); clientReq?.destroy(); agent.destroy(); }
}

const SESSION_FIELDS = {
  id: "id train_id workout_id", date: "date train_date", start: "start_time startTime started_at", startMs: "start_ms",
  end: "end_time endTime ended_at", endMs: "end_ms", seconds: "duration_sec duration", minutes: "duration_min",
  zone: "timezone tz utc_offset", title: "title name plan_name", category: "category type",
  rpe: "rpe", notes: "notes remark", exercises: "movements exercises actions",
};
const EXERCISE_FIELDS = {
  name: "name movement_name exercise_name", muscles: "muscle_group body_part", equipment: "equipment",
  side: "laterality", superset: "superset_group", notes: "notes", sets: "sets groups records",
};
const SET_FIELDS = {
  kg: "weight_kg kg", lb: "weight_lb lbs", weight: "weight", unit: "unit weight_unit", bw: "is_bodyweight",
  reps: "reps count", seconds: "duration_sec duration", meters: "distance_m", km: "distance_km",
  rpe: "rpe", rir: "rir", type: "set_type type", warmup: "is_warmup isWarmup warmup", completed: "completed done finished",
};
const SET_TYPES: Record<string, XunjiSetType> = {
  warmup: "warmup", "热身": "warmup", working: "working", "正式": "working",
  dropset: "dropset", "递减": "dropset", failure: "failure", "力竭": "failure", amrap: "amrap",
};

const badData = (): never => { throw fail("xunji_parse_error"); };
const truth = (v: unknown) => v === true || v === 1 || v === "1" || v === "true";
const dayStr = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const offsetOf = (v: unknown) => readNonEmptyString(v)?.match(/(Z|[+-]\d\d:?\d\d)$/i)?.[1];
const normZone = (v: string) => (/^z$/i.test(v) ? "UTC" : v.replace(/^([+-]\d\d)(\d\d)$/, "$1:$2"));
const shiftDay = (day: string, d: number) => dayStr(Date.parse(`${day}T00:00:00Z`) + d * 86_400_000);

function parseNum(v: unknown, scale = 1): number | undefined {
  if (v == null || v === "") return undefined;
  const n = (typeof v === "number" || readNonEmptyString(v) ? Number(v) : NaN) * scale;
  return Number.isFinite(n) ? n : badData();
}
function validDay(v: unknown): string {
  const ms = typeof v === "string" && /^\d{4}-\d\d-\d\d$/.test(v) ? Date.parse(`${v}T00:00:00Z`) : NaN;
  return Number.isFinite(ms) && dayStr(ms) === v ? v : badData();
}
function readAliased<K extends string>(raw: unknown, aliases: Record<K, string>, scope: string, drift: Record<string, number>) {
  if (!isRecord(raw)) badData();
  const row = raw as Record<string, unknown>, unknown = new Set(Object.keys(row)), out = {} as Record<K, unknown>;
  for (const name of Object.keys(aliases) as K[]) {
    for (const k of aliases[name].split(" ")) if (unknown.delete(k)) out[name] ??= row[k];
  }
  if (unknown.size === Object.keys(row).length) badData();
  for (const k of unknown) {
    if (/^[\p{L}_][\p{L}\p{N}_-]{0,63}$/u.test(k) && !/xjllm_/i.test(k)) drift[`${scope}.${k}`] = (drift[`${scope}.${k}`] ?? 0) + 1;
  }
  return out;
}

let clockFmt: { zone: string; fmt: Intl.DateTimeFormat } | undefined;
function wallClock(ms: number, zone: string) {
  if (clockFmt?.zone !== zone) {
    clockFmt = {
      zone,
      fmt: new Intl.DateTimeFormat("sv-SE", {
        timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit", second: "2-digit", fractionalSecondDigits: 3, hourCycle: "h23",
      }),
    };
  }
  return clockFmt.fmt.format(ms).replace(" ", "T").replace(",", ".");
}

function parseTimestamp(raw: unknown, millis: unknown, day: string, zone: string) {
  if (raw == null || millis != null) return parseNum(millis);
  if (typeof raw === "number" || /^\d{10,13}$/.test(readNonEmptyString(raw) ?? "")) return parseNum(raw, Number(raw) < 1e11 ? 1000 : 1);
  let text = readNonEmptyString(raw)?.replace(" ", "T") ?? "";
  if (/^\d\d:/.test(text)) text = `${day}T${text}`;
  if (!/^\d{4}-\d\d-\d\d(?:T\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d)?)?$/i.test(text)) badData();
  validDay(text.slice(0, 10));
  const explicit = offsetOf(text), nominal = Date.parse(text + (explicit ? "" : text.length === 10 ? "T00:00:00Z" : "Z"));
  if (!Number.isFinite(nominal)) return badData();
  if (explicit) return nominal;
  for (let i = 0, guess = nominal; i < 4; i++) {
    const delta = nominal - Date.parse(`${wallClock(guess, zone)}Z`);
    if (!delta) return guess;
    guess += delta;
  }
  return badData();
}

function dayRows(payload: unknown, nested = false): unknown[] {
  if (Array.isArray(payload)) return payload;
  if (!isRecord(payload)) return badData();
  const err = payload.error;
  if ((Object.hasOwn(payload, "code") && ![0, 200, "0", "200"].includes(payload.code as number | string))
    || payload.ok === false || payload.success === false
    || (err && (typeof err === "object" ? Object.keys(err).length : String(err).trim()))) return badData();
  for (const k of ["trains", "trainings", "workouts", "records"]) {
    if (Object.hasOwn(payload, k)) return Array.isArray(payload[k]) ? payload[k] : badData();
  }
  return !nested && payload.data != null ? dayRows(payload.data, true) : badData();
}

export function parseXunjiDayResponse(rawPayload: unknown, opts: { localDate: string; sourceTimezone?: string; fallbackTimezone?: string }) {
  try {
    const schemaDriftWarnings: Record<string, number> = {};
    validDay(opts.localDate);
    const parseSet = (raw: unknown, setIndex: number): XunjiParsedSet => {
      const s = readAliased(raw, SET_FIELDS, "set", schemaDriftWarnings);
      const u = readNonEmptyString(s.unit)?.toLowerCase();
      const inputUnit: XunjiWeightUnit = truth(s.bw) || u === "bw" || u === "bodyweight" ? "bw"
        : s.kg == null && (s.lb != null || u === "lb" || u === "lbs") ? "lb" : "kg";
      return {
        setIndex, inputUnit,
        setType: truth(s.warmup) ? "warmup" : SET_TYPES[readNonEmptyString(s.type)?.toLowerCase() ?? ""] ?? "working",
        weightKg: inputUnit === "bw" ? undefined : parseNum(s.kg ?? s.lb ?? s.weight, inputUnit === "lb" ? 0.45359237 : 1),
        reps: parseNum(s.reps), durationSec: parseNum(s.seconds), distanceM: parseNum(s.meters) ?? parseNum(s.km, 1000),
        rpe: parseNum(s.rpe), rir: parseNum(s.rir), completed: s.completed == null || truth(s.completed),
      };
    };
    const parseExercise = (raw: unknown, orderIndex: number): XunjiParsedExercise => {
      const e = readAliased(raw, EXERCISE_FIELDS, "exercise", schemaDriftWarnings);
      const sets = Array.isArray(e.sets) ? e.sets : badData();
      return {
        orderIndex, rawName: readNonEmptyString(e.name) ?? badData(),
        muscleGroup: readNonEmptyString(e.muscles), equipment: readNonEmptyString(e.equipment),
        laterality: e.side === "bilateral" || e.side === "unilateral" ? e.side : e.side ? "unknown" : undefined,
        supersetGroup: readNonEmptyString(e.superset) ?? (typeof e.superset === "number" ? String(e.superset) : undefined),
        notes: readNonEmptyString(e.notes), sets: sets.map(parseSet),
      };
    };
    const sessions = dayRows(rawPayload).map((raw): XunjiParsedSession => {
      const s = readAliased(raw, SESSION_FIELDS, "session", schemaDriftWarnings);
      const localDate = validDay(s.date ?? opts.localDate);
      const zone = normZone(readNonEmptyString(s.zone) ?? offsetOf(s.start) ?? offsetOf(s.end) ?? opts.sourceTimezone ?? opts.fallbackTimezone ?? "UTC");
      wallClock(0, zone);
      const exercises = Array.isArray(s.exercises) ? s.exercises : badData();
      const body = {
        localDate, timezone: zone, startMs: parseTimestamp(s.start, s.startMs, localDate, zone), endMs: parseTimestamp(s.end, s.endMs, localDate, zone),
        durationSec: parseNum(s.seconds) ?? parseNum(s.minutes, 60), title: readNonEmptyString(s.title),
        category: readNonEmptyString(s.category) ?? "strength", rpe: parseNum(s.rpe), notes: readNonEmptyString(s.notes),
        exercises: exercises.map(parseExercise),
      };
      const id = typeof s.id === "number" ? String(s.id) : readNonEmptyString(s.id);
      return { source: "xunji", externalId: `xunji:${id ?? `sha256:${sha256(JSON.stringify(body)).slice(0, 24)}`}`, ...body };
    });
    return { ok: true as const, sessions, schemaDriftWarnings };
  } catch { return { ok: false as const, error: MESSAGES.xunji_parse_error }; }
}

type Mode = "probe" | "backfill" | "poll" | "manual" | "onDemand";
type Job = { mode: Mode; signal: AbortSignal; epoch: number; date?: string; config?: XunjiConfiguration; force?: boolean };
type Cred = { apiKey: string; boundOrigin: string };
type Quota = { day: string; count: number; lastStart: number; until: number };

const freshState = (): XunjiSyncStateRecord => ({
  enabled: false, consecutiveAuthFails: 0, schemaDriftCount: 0, schemaDriftKeys: {}, config: { authStatus: "unconfigured" },
});
const skipped = (reason: string) => ({ ok: false as const, skipped: true as const, reason });

function interruptible<T>(signal: AbortSignal, op: () => Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(fail(signal.reason?.name === "TimeoutError" ? "xunji_timeout" : "xunji_aborted"));
    if (signal.aborted) return abort();
    signal.addEventListener("abort", abort, { once: true });
    op().then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

function parseRetryAfterMs(headers: http.IncomingHttpHeaders | undefined, now: number) {
  const val = String(Object.entries(headers ?? {}).find(([k]) => k.toLowerCase() === "retry-after")?.[1] ?? "").trim();
  const ms = /^[+-]?\d+(?:\.\d+)?$/.test(val) ? Number(val) * 1000 : Date.parse(val) - now;
  return Math.min(900_000, Math.max(1000, Number.isNaN(ms) ? 60_000 : ms));
}

export class XunjiConnector {
  readonly #opts: XunjiConnectorOptions;
  readonly #queue = new SerialQueue();
  #state = freshState();
  #active = new AbortController();
  #backfill?: AbortController;
  #timer?: NodeJS.Timeout;
  #stopGen = 0;
  #polling = false;
  #clearFloor = 0;
  #throttles = new Map<string, number>();
  #quotas = new Map<string, Quota>();
  #rateLimitedUntil = 0;
  #lastKey?: string;

  constructor(options: XunjiConnectorOptions) { this.#opts = options; }
  #now() { return (this.#opts.now ?? Date.now)(); }
  #queued<T>(fn: () => Promise<T>) { return this.#queue.run(fn).catch(rethrowSafe); }
  #remember(key: string) { this.#lastKey = key; try { this.#opts.rememberSecrets?.([key]); } catch (e) { rethrowSafe(e); } }
  #clean(v?: string) {
    if (v === undefined) return undefined;
    try {
      const t = this.#opts.redact?.(v) ?? v;
      return (this.#lastKey ? t.replaceAll(this.#lastKey, "••••") : t).replace(/xjllm_[\w-]*/gi, "••••");
    } catch (e) { return rethrowSafe(e); }
  }
  #snapshot(s = this.#state): XunjiSyncStateRecord {
    const c = s.config, keys = Object.entries(s.schemaDriftKeys).filter(([k]) => this.#clean(k) === k);
    return {
      enabled: s.enabled, vaultRef: s.vaultRef && XUNJI_VAULT_REF, boundOrigin: this.#clean(s.boundOrigin),
      lastError: this.#clean(s.lastError), lastSyncedDate: this.#clean(s.lastSyncedDate), lastSyncAt: s.lastSyncAt,
      consecutiveAuthFails: s.consecutiveAuthFails, schemaDriftCount: s.schemaDriftCount, schemaDriftKeys: Object.fromEntries(keys),
      config: { authStatus: c?.authStatus ?? "unconfigured", baseUrl: this.#clean(c?.baseUrl), timezone: this.#clean(c?.timezone), backfillDays: c?.backfillDays },
    };
  }
  getStatus() {
    const s = this.#snapshot(), authStatus = s.config!.authStatus!;
    return {
      ...s, authStatus, connected: !!s.vaultRef && authStatus === "ok", maskedHint: s.vaultRef ? "••••" : undefined,
      contractStatus: "candidate" as const, rateLimitedUntil: this.#rateLimitedUntil > this.#now() ? this.#rateLimitedUntil : undefined,
      backfillRunning: !!this.#backfill && !this.#backfill.signal.aborted,
    };
  }
  async #read() { this.#state = structuredClone(await this.#opts.store.readSyncState() ?? freshState()); }
  async #persist(next: XunjiSyncStateRecord) {
    const safe = this.#snapshot(next);
    if (this.#opts.canWrite()) await this.#opts.store.writeSyncState(safe);
    this.#state = safe;
  }
  #gate(ignoreConn = false) {
    if (!this.#opts.canWrite()) return "read_only";
    if (this.#opts.isEnabled?.() === false || (!ignoreConn && !this.#state.enabled)) return "disabled";
    if (this.#opts.isWorkoutsAllowed?.() === false) return "workouts_disallowed";
    if (!ignoreConn && this.#state.config?.authStatus !== "ok") return this.#state.config?.authStatus ?? "unconfigured";
  }
  #live(job: Job) { return !job.signal.aborted && job.epoch >= this.#clearFloor && job.epoch === this.#opts.getClearEpoch(); }
  #check(job: Job) { if (!this.#live(job)) throw fail("xunji_aborted"); if (this.#gate(job.mode === "probe")) throw fail("xunji_read_only"); }
  #cancel() { this.#active.abort(); this.#backfill?.abort(); this.#active = new AbortController(); this.#backfill = undefined; }
  async #sleep(ms: number, signal: AbortSignal) {
    let t: NodeJS.Timeout | undefined;
    try { await interruptible(signal, () => this.#opts.sleep?.(ms, signal) ?? new Promise<void>((r) => { t = setTimeout(r, ms); })); }
    finally { clearTimeout(t); }
  }
  async #credential(): Promise<Cred | undefined> {
    let e = await this.#opts.vault.get(XUNJI_VAULT_REF);
    if (e?.payload && Object.keys(e).length === 1) {
      try { e = JSON.parse(e.payload); } catch { throw fail("xunji_missing_credentials"); }
    }
    if (!e) return undefined;
    if (typeof e.apiKey !== "string" || !e.apiKey) throw fail("xunji_missing_credentials");
    this.#remember(e.apiKey);
    return { apiKey: e.apiKey, boundOrigin: e.boundOrigin ?? "" };
  }
  #quota(key: string) {
    const id = sha256(key), day = dayStr(this.#now());
    const q = this.#quotas.get(id) ?? { day, count: 0, lastStart: -Infinity, until: 0 };
    if (q.day !== day) { q.day = day; q.count = 0; }
    this.#quotas.set(id, q);
    this.#rateLimitedUntil = q.until;
    if (q.until > this.#now()) throw fail("xunji_rate_limited", 429, q.until - this.#now());
    if (q.count >= (this.#opts.dailyRequestBudget ?? 200)) throw fail("xunji_daily_budget_exhausted");
    return q;
  }

  async #fetch(job: Job, url: URL, cred: Cred, date: string, quota: Quota) {
    const o = this.#opts, delay = quota.lastStart + (o.minRequestIntervalMs ?? 1000) - this.#now();
    if (delay > 0) await this.#sleep(delay, job.signal);
    const signal = AbortSignal.any([job.signal, AbortSignal.timeout(o.requestTimeoutMs ?? 15_000)]);
    const res = await interruptible(signal, async () => {
      const pinned = await resolveAndPinXunjiHost(url.hostname, o.dnsLookup, o);
      signal.throwIfAborted();
      this.#check(job);
      if (url.protocol === "http:" && pinned.address !== "127.0.0.1") throw fail("xunji_ssrf_blocked");
      if (cred.boundOrigin !== url.origin) throw fail("xunji_origin_mismatch");
      this.#quota(cred.apiKey).count++;
      quota.lastStart = this.#now();
      return (o.transport ?? executePinnedHttpRequest)({
        url, pinned, method: "POST", signal, connectTimeoutMs: o.connectTimeoutMs ?? 10_000,
        maxResponseBytes: o.maxResponseBytes ?? 2 * 1024 * 1024,
        headers: { Authorization: `Bearer ${cred.apiKey}`, "Content-Type": "application/json", Accept: "application/json", "Accept-Encoding": "identity" },
        body: JSON.stringify({ schema_version: XUNJI_SCHEMA_VERSION, date }),
      });
    }).catch(rethrowSafe);
    this.#check(job);
    if (res.status === 429) {
      const ms = parseRetryAfterMs(res.headers, this.#now());
      this.#rateLimitedUntil = quota.until = this.#now() + ms;
      throw fail("xunji_rate_limited", 429, ms);
    }
    if (res.status === 401 || res.status === 403) throw fail("xunji_auth_failed", res.status);
    if (res.status >= 300 && res.status < 400) throw fail("xunji_redirect_blocked", res.status);
    if (res.status < 200 || res.status >= 300) throw fail("xunji_http_error", res.status);
    if (Buffer.byteLength(res.body) > (o.maxResponseBytes ?? 2 * 1024 * 1024)) throw fail("xunji_response_too_large");
    try { return JSON.parse(res.body) as unknown; } catch { return badData(); }
  }

  async #attempt(job: Job, attempt: number) {
    if (!this.#live(job)) throw fail("xunji_aborted");
    const st = this.#state, inp = job.config, disabling = inp?.enabled === false, reason = this.#gate(!!inp);
    if (reason && !inp) return skipped(reason);
    if (!this.#opts.canWrite() || (reason && !disabling)) throw fail("xunji_read_only");
    const baseUrl = inp?.baseUrl ?? st.config?.baseUrl ?? XUNJI_DEFAULT_BASE_URL;
    const { origin, endpointUrl } = validateXunjiBaseUrl(baseUrl, this.#opts);
    const cred = inp?.apiKey !== undefined ? { apiKey: inp.apiKey, boundOrigin: origin } : await this.#credential();
    if (cred && cred.boundOrigin !== origin) throw fail("xunji_origin_mismatch");
    if (this.#clean(baseUrl) !== baseUrl) throw fail("xunji_invalid_url");
    const zone = normZone(inp?.timezone ?? st.config?.timezone ?? this.#opts.sourceTimezone ?? "UTC");
    let today: string;
    try { today = wallClock(this.#now(), zone).slice(0, 10); } catch { return badData(); }
    const backfillDays = this.#opts.backfillDays ?? st.config?.backfillDays ?? 30;
    const config = { ...st.config, baseUrl, timezone: zone, backfillDays };
    if (disabling) { if (!this.#live(job)) throw fail("xunji_aborted"); await this.#persist({ ...st, enabled: false, config }); return skipped("disabled"); }
    if (!cred || !/^[!-~]+$/.test(cred.apiKey)) throw fail("xunji_missing_credentials");
    const next = st.lastSyncedDate && shiftDay(st.lastSyncedDate, 1);
    const date = job.date ??= (job.mode === "poll" && next && next < today ? next : today);
    const quota = this.#quota(cred.apiKey);
    if (job.mode === "onDemand" && !attempt) {
      const now = this.#now(), ttl = this.#opts.onDemandThrottleMs ?? 60_000;
      for (const [d, at] of this.#throttles) if (at + ttl <= now) this.#throttles.delete(d);
      if (!job.force && this.#throttles.has(date)) return skipped("throttled");
      this.#throttles.set(date, now);
    }
    const parsed = parseXunjiDayResponse(await this.#fetch(job, endpointUrl, cred, date, quota), { localDate: date, sourceTimezone: zone });
    if (!parsed.ok || parsed.sessions.some((s) => s.localDate !== date)) return badData();
    this.#check(job);
    if (!inp && st.consecutiveAuthFails) await this.#persist({ ...st, consecutiveAuthFails: 0 });
    const driftKeys = { ...st.schemaDriftKeys };
    let driftCount = st.schemaDriftCount;
    for (const [k, c] of Object.entries(parsed.schemaDriftWarnings)) if (this.#clean(k) === k) { driftKeys[k] = (driftKeys[k] ?? 0) + c; driftCount += c; }
    const advance = job.mode !== "backfill" && date <= today && (!next || date === next || (!!inp && date > (st.lastSyncedDate ?? "")));
    const prev = inp ? await this.#credential() : undefined;
    if (inp) { this.#check(job); this.#remember(cred.apiKey); await this.#opts.vault.set(XUNJI_VAULT_REF, { ...cred }); }
    try {
      this.#check(job);
      const res = await this.#opts.store.commitSessions({
        localDate: date, sessions: parsed.sessions, isBackfill: job.mode === "backfill", expectedClearEpoch: job.epoch,
      });
      this.#check(job);
      if (!res.committed || res.sessionCount !== parsed.sessions.length) throw fail("xunji_aborted");
      await this.#persist({
        ...st, enabled: true, vaultRef: XUNJI_VAULT_REF, boundOrigin: origin, config: { ...config, authStatus: "ok" },
        lastSyncedDate: advance ? date : st.lastSyncedDate, lastSyncAt: this.#now(), lastError: undefined,
        consecutiveAuthFails: 0, schemaDriftKeys: driftKeys, schemaDriftCount: driftCount,
      });
    } catch (err) {
      if (inp && prev) { this.#remember(prev.apiKey); await this.#opts.vault.set(XUNJI_VAULT_REF, { ...prev }); }
      else if (inp) await this.#opts.vault.delete(XUNJI_VAULT_REF);
      throw err;
    }
    if (inp && backfillDays > 1 && this.#live(job)) this.#launchBackfill(date, backfillDays, job.epoch);
    return { ok: true as const, sessionCount: parsed.sessions.length };
  }

  async #run(job: Job) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.#queue.run(async () => {
          const ext = this.#gate(true);
          if (ext && !job.config) return skipped(ext);
          if (ext === "read_only") throw fail("xunji_read_only");
          await this.#read();
          try { return await this.#attempt(job, attempt); }
          catch (error) {
            if (error instanceof XunjiConnectorError && this.#live(job) && this.#opts.canWrite()) {
              const err = safeErr(error), st = this.#state;
              const fails = st.consecutiveAuthFails + Number(err.code === "xunji_auth_failed");
              const authStatus = err.code === "xunji_origin_mismatch" ? "origin_mismatch" : fails >= 3 ? "reauth_required" : st.config?.authStatus;
              if (authStatus === "origin_mismatch" || authStatus === "reauth_required") this.#backfill?.abort();
              await this.#persist({ ...st, lastError: err.message, consecutiveAuthFails: fails, config: { ...st.config, authStatus } });
            }
            throw error;
          }
        });
      } catch (e) {
        const retry = e instanceof XunjiConnectorError && (
          e.code === "xunji_timeout"
          || (e.code === "xunji_http_error" && (!e.status || (e.status >= 500 && e.status < 600)))
        );
        if (!retry || job.config || !this.#live(job) || attempt >= (this.#opts.maxRetries ?? 2)) throw safeErr(e);
        const delay = Math.min(30_000, (this.#opts.retryBaseDelayMs ?? 1000) * 2 ** attempt);
        await this.#sleep(delay * (0.5 + (this.#opts.random ?? Math.random)() * 0.5), job.signal).catch(rethrowSafe);
      }
    }
  }

  #job(mode: Mode): Job { return { mode, signal: this.#active.signal, epoch: this.#opts.getClearEpoch() }; }
  #launchBackfill(anchor: string, days: number, epoch: number) {
    const task = (this.#backfill = new AbortController());
    setImmediate(async () => {
      try {
        for (let i = 1; i < days && !task.signal.aborted; i++) {
          if (!(await this.#run({ mode: "backfill", date: shiftDay(anchor, -i), signal: task.signal, epoch })).ok) break;
        }
      } catch (e) { if (!task.signal.aborted) this.#state.lastError = safeErr(e).message; }
      finally { if (this.#backfill === task) this.#backfill = undefined; }
    });
  }

  async configureAndValidate(input: XunjiConfiguration) {
    if (input.apiKey !== undefined) this.#remember(input.apiKey);
    this.#cancel();
    await this.#run({ ...this.#job("probe"), config: { ...input } });
    return this.getStatus();
  }
  syncNow() { return this.#run(this.#job("manual")); }
  async syncDateOnDemand(localDate: string, opts: { force?: boolean } = {}) {
    return this.#run({ ...this.#job("onDemand"), date: validDay(localDate), force: opts.force });
  }
  start() {
    const gen = this.#stopGen;
    return this.#queued(async () => {
      await this.#read();
      if (gen !== this.#stopGen || this.#timer) return;
      this.#timer = setInterval(() => {
        if (this.#polling || this.#gate(true)) return;
        const job = this.#job("poll");
        this.#polling = true;
        void this.#run(job).catch((e) => { if (this.#live(job)) this.#state.lastError = safeErr(e).message; }).finally(() => { this.#polling = false; });
      }, this.#opts.pollIntervalMs ?? 30 * 60_000).unref();
    });
  }
  stop() { this.#stopGen++; clearInterval(this.#timer); this.#timer = undefined; this.#cancel(); return this.#queue.drain(); }
  onClearAll(newClearEpoch: number) {
    this.#clearFloor = Math.max(this.#clearFloor, newClearEpoch);
    this.#cancel(); this.#throttles.clear();
    return this.#queued(async () => {
      await this.#read();
      await this.#persist({ ...this.#state, lastSyncedDate: undefined, lastSyncAt: undefined, lastError: undefined, schemaDriftCount: 0, schemaDriftKeys: {} });
    });
  }
  disconnect() {
    this.#cancel(); this.#throttles.clear();
    return this.#queued(async () => {
      await this.#opts.vault.delete(XUNJI_VAULT_REF);
      await this.#persist(freshState());
      this.#lastKey = undefined; this.#rateLimitedUntil = 0;
    });
  }
}
