import { createHash } from "node:crypto";
import { promises as dns } from "node:dns";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";

/** Candidate official contract: POST /api_trains_for_llm_v2 with
 * { schema_version: "train_open_api_v2", date: "YYYY-MM-DD" }. Verify with a live user key before production polling. */
export const XUNJI_DEFAULT_BASE_URL = "https://trains.xunjiapp.cn";
export const XUNJI_API_PATH = "/api_trains_for_llm_v2";
export const XUNJI_DEFAULT_ENDPOINT = XUNJI_DEFAULT_BASE_URL + XUNJI_API_PATH;
export const XUNJI_SCHEMA_VERSION = "train_open_api_v2";
export const XUNJI_VAULT_REF = "health:xunji:default";

export type XunjiSetType = "warmup" | "working" | "dropset" | "failure" | "amrap";
export type XunjiWeightUnit = "kg" | "lb" | "bw";
export interface XunjiParsedSet {
  setIndex: number; setType: XunjiSetType; weightKg?: number; inputUnit: XunjiWeightUnit; reps?: number;
  durationSec?: number; distanceM?: number; rpe?: number; rir?: number; completed: boolean;
}
export interface XunjiParsedExercise {
  orderIndex: number; rawName: string; muscleGroup?: string; equipment?: string; laterality?: "bilateral" | "unilateral" | "unknown";
  supersetGroup?: string; notes?: string; sets: XunjiParsedSet[];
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
export type XunjiAuthStatus = "unconfigured" | "ok" | "reauth_required" | "origin_mismatch";
export interface XunjiSyncStateRecord {
  enabled: boolean; vaultRef?: string; boundOrigin?: string; lastSyncedDate?: string; lastSyncAt?: number; lastError?: string;
  consecutiveAuthFails: number; schemaDriftCount: number; schemaDriftKeys: Record<string, number>;
  config?: { baseUrl?: string; timezone?: string; backfillDays?: number; authStatus?: XunjiAuthStatus };
}
type MaybePromise<T> = T | Promise<T>;
type CommitResult = { committed: boolean; sessionCount: number };
export interface XunjiSyncStorePort {
  readSyncState(): MaybePromise<XunjiSyncStateRecord | undefined>;
  writeSyncState(state: XunjiSyncStateRecord): MaybePromise<void>;
  commitSessions(input: { localDate: string; sessions: readonly XunjiParsedSession[]; isBackfill: boolean; expectedClearEpoch: number }): MaybePromise<CommitResult>;
}
type Address = { address: string; family: 4 | 6 };
export type XunjiDnsLookup = (hostname: string) => Promise<readonly Address[] | Address>;
interface TransportRequest {
  url: URL; pinned: Address; method: "POST"; headers: Record<string, string>; body: string; signal: AbortSignal;
  connectTimeoutMs: number; maxResponseBytes: number;
}
type TransportResponse = { status: number; headers?: http.IncomingHttpHeaders; body: string };
export type XunjiTransport = (request: TransportRequest) => Promise<TransportResponse>;
/** Test servers may opt into plain HTTP and the 127.0.0.1 socket. Both exceptions are off by default. */
interface TestNetworkOptions { allowInsecureHttpForTest?: boolean; allowPrivateIpForTest?: boolean }
export interface XunjiConnectorOptions extends TestNetworkOptions {
  vault: XunjiVaultPort; store: XunjiSyncStorePort; canWrite: () => boolean; getClearEpoch: () => number;
  isEnabled?: () => boolean; isWorkoutsAllowed?: () => boolean; rememberSecrets?: (values: readonly string[]) => void;
  redact?: (text: string) => string; sourceTimezone?: string; now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>; random?: () => number; dnsLookup?: XunjiDnsLookup; transport?: XunjiTransport;
  pollIntervalMs?: number; backfillDays?: number; requestTimeoutMs?: number; connectTimeoutMs?: number; maxResponseBytes?: number;
  minRequestIntervalMs?: number; dailyRequestBudget?: number; onDemandThrottleMs?: number; maxRetries?: number; retryBaseDelayMs?: number;
}
const messages = {
  xunji_invalid_url: "Invalid Xunji URL.", xunji_ssrf_blocked: "Xunji destination blocked.", xunji_origin_mismatch: "Re-enter the key for this origin.",
  xunji_missing_credentials: "Configure Xunji credentials.", xunji_redirect_blocked: "Xunji redirect blocked.", xunji_response_too_large: "Xunji response too large.",
  xunji_timeout: "Xunji request timed out.", xunji_aborted: "Xunji sync interrupted.", xunji_auth_failed: "Xunji credentials rejected. Reconfigure the connection.",
  xunji_rate_limited: "Xunji rate limit reached.", xunji_daily_budget_exhausted: "Daily Xunji request budget exhausted.",
  xunji_http_error: "Xunji request failed.", xunji_parse_error: "Invalid Xunji training data.", xunji_read_only: "Training sync is unavailable for writing.",
};
export class XunjiConnectorError extends Error {
  readonly status?: number; readonly retryAfterMs?: number;
  constructor(readonly code: keyof typeof messages, details: { status?: number; retryAfterMs?: number } | string = {}) {
    super(messages[code]); // Only fixed messages may cross the port, even if a remote error echoes the Authorization header.
    this.name = "XunjiConnectorError";
    if (typeof details === "object") { this.status = details.status; this.retryAfterMs = details.retryAfterMs; }
  }
}
const failure = (code: keyof typeof messages, status?: number, retryAfterMs?: number) => new XunjiConnectorError(code, { status, retryAfterMs });
const safeError = (err: unknown) => err instanceof XunjiConnectorError ? failure(err.code, err.status, err.retryAfterMs) : failure("xunji_http_error");
const hash = (data: string) => createHash("sha256").update(data).digest("hex");
export function validateXunjiBaseUrl(rawUrl: string, options: TestNetworkOptions = {}) {
  const url = URL.parse(rawUrl);
  if (!url || url.username || url.password || /[?#]/.test(url.href) || (url.protocol !== "https:" && !(options.allowInsecureHttpForTest === true && url.protocol === "http:"))) throw failure("xunji_invalid_url");
  const path = url.pathname.replace(/\/+$/, "");
  url.pathname = path.endsWith(XUNJI_API_PATH) ? path : path + XUNJI_API_PATH;
  return { origin: url.origin, endpointUrl: url };
}
export function isBlockedIpAddress(ip: string): boolean {
  const address = ip.replace(/^\[|\]$/g, "").split("%")[0]!;
  if (isIP(address) === 4) {
    const [a, b] = address.split(".").map(Number) as [number, number];
    return [0, 10, 127].includes(a) || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  if (isIP(address) !== 6) return true;
  // URL canonicalization converts dotted IPv4 tails into two hex words before expanding ::.
  const [left, right = ""] = new URL(`http://[${address}]`).hostname.slice(1, -1).split("::");
  const words = (part: string) => part ? part.split(":").map(word => parseInt(word, 16)) : [];
  const head = words(left!), tail = words(right);
  const bits: number[] = [...head, ...Array(8 - head.length - tail.length).fill(0), ...tail];
  const first = bits[0]!, high = bits[6]!, low = bits[7]!;
  if ((first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xff00) === 0xff00) return true;
  if (bits.slice(0, 5).every(word => !word) && (bits[5] === 0 || bits[5] === 0xffff)) return true;
  return first === 0x64 && bits[1] === 0xff9b && bits.slice(2, 6).every(word => !word)
    && isBlockedIpAddress([high >> 8, high & 255, low >> 8, low & 255].join("."));
}
export async function resolveAndPinXunjiHost(hostname: string, dnsLookup?: XunjiDnsLookup, options: TestNetworkOptions = {}): Promise<Address> {
  const host = hostname.replace(/^\[|\]$|\.$/g, "").toLowerCase(), family = isIP(host);
  if (options.allowPrivateIpForTest !== true && /(^|\.)(localhost|local|internal)$/.test(host)) throw failure("xunji_ssrf_blocked");
  const result = family ? { address: host, family } : await (dnsLookup ? dnsLookup(host) : dns.lookup(host, { all: true, verbatim: true })).catch(rethrowSafe);
  const records = "address" in result ? [result] : result, pinned = records[0];
  if (!pinned || records.some(r => !r || !isIP(r.address) || isIP(r.address) !== r.family ||
    (isBlockedIpAddress(r.address) && !(options.allowPrivateIpForTest === true && r.address === "127.0.0.1")))) throw failure("xunji_ssrf_blocked");
  return { address: pinned.address, family: pinned.family === 4 ? 4 : 6 };
}
function pinnedLookup(pinned: Address): NonNullable<http.RequestOptions["lookup"]> {
  const { address, family } = pinned;
  return (_host, options, callback) => options?.all ? callback(null, [{ address, family }]) : callback(null, address, family);
}
export function createPinnedXunjiAgent(pinned: Address, hostname: string, tlsOptions: https.AgentOptions = {}) {
  return new https.Agent({ keepAlive: false, servername: isIP(hostname.replace(/^\[|\]$/g, "")) ? undefined : hostname, ...tlsOptions, lookup: pinnedLookup(pinned) });
}
async function executePinnedHttpRequest(input: TransportRequest): Promise<TransportResponse> {
  const { url, pinned, signal, maxResponseBytes } = input, secure = url.protocol === "https:";
  const agent = secure ? createPinnedXunjiAgent(pinned, url.hostname) : new http.Agent({ keepAlive: false, lookup: pinnedLookup(pinned) });
  let request: http.ClientRequest | undefined, timer: NodeJS.Timeout | undefined;
  try {
    const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
      request = (secure ? https : http).request(url, { method: input.method, headers: input.headers, agent, signal }, resolve);
      timer = setTimeout(() => request?.destroy(failure("xunji_timeout")), input.connectTimeoutMs);
      request.on("socket", socket => socket.once(secure ? "secureConnect" : "connect", () => clearTimeout(timer)));
      request.on("error", reject).end(input.body);
    });
    const status = response.statusCode!, headers = response.headers;
    if (status >= 300 && status < 400) { response.resume(); throw failure("xunji_redirect_blocked", status); }
    if (status < 200 || status >= 300) { response.resume(); return { status, headers, body: "" }; }
    const encoding = headers["content-encoding"]?.toLowerCase();
    const decoder = encoding === "gzip" ? createGunzip() : encoding === "deflate" ? createInflate() : encoding === "br" ? createBrotliDecompress() : undefined;
    if (encoding && encoding !== "identity" && !decoder) throw failure("xunji_parse_error");
    const chunks: Buffer[] = [];
    let bytes = 0, wireBytes = 0;
    if (decoder) response.on("error", err => decoder.destroy(err)).on("data", (chunk: Buffer) => {
      if ((wireBytes += chunk.length) > maxResponseBytes) response.destroy(failure("xunji_response_too_large"));
    });
    for await (const chunk of decoder ? response.pipe(decoder) : response) {
      if ((bytes += chunk.length) > maxResponseBytes) throw failure("xunji_response_too_large");
      chunks.push(chunk);
    }
    return { status, headers, body: Buffer.concat(chunks).toString("utf8") };
  } catch (err) {
    if (err instanceof Error && "code" in err && /^(Z_|ERR_(?:ZLIB|BROTLI))/.test(String(err.code))) throw failure("xunji_parse_error");
    throw err;
  } finally { clearTimeout(timer); request?.destroy(); agent.destroy(); }
}

const sessionFields = { id: "id train_id workout_id", date: "date train_date", start: "start_time startTime started_at", startMs: "start_ms",
  end: "end_time endTime ended_at", endMs: "end_ms", seconds: "duration_sec duration", minutes: "duration_min", zone: "timezone tz utc_offset",
  title: "title name plan_name", category: "category type", rpe: "rpe", notes: "notes remark", exercises: "movements exercises actions" };
const exerciseFields = { name: "name movement_name exercise_name", muscles: "muscle_group body_part", equipment: "equipment",
  side: "laterality", superset: "superset_group", notes: "notes", sets: "sets groups records" };
const setFields = { kg: "weight_kg kg", lb: "weight_lb lbs", weight: "weight", unit: "unit weight_unit", bw: "is_bodyweight",
  reps: "reps count", seconds: "duration_sec duration", meters: "distance_m", km: "distance_km", rpe: "rpe", rir: "rir",
  type: "set_type type", warmup: "is_warmup isWarmup warmup", completed: "completed done finished" };
const invalidData = (): never => { throw failure("xunji_parse_error"); };
const object = (v: unknown): Record<string, unknown> => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : invalidData();
const array = (v: unknown): unknown[] => Array.isArray(v) ? v : invalidData();
const str = (v: unknown) => typeof v === "string" && v.trim() ? v.trim() : undefined;
function number(v: unknown, scale = 1) {
  if (v == null || v === "") return undefined;
  const n = (typeof v === "number" || str(v) ? Number(v) : NaN) * scale;
  return Number.isFinite(n) ? n : invalidData();
}
const truth = (v: unknown) => v === true || v === 1 || v === "1" || v === "true";
function fields<K extends string>(raw: unknown, aliases: Record<K, string>, scope: string, drift: Record<string, number>) {
  const row = object(raw), unknown = new Set(Object.keys(row)), result = {} as Record<K, unknown>;
  for (const name of Object.keys(aliases) as K[]) for (const key of aliases[name].split(" ")) {
    if (unknown.delete(key)) result[name] ??= row[key];
  }
  if (unknown.size === Object.keys(row).length) invalidData();
  for (const key of unknown) if (/^[\p{L}_][\p{L}\p{N}_-]{0,63}$/u.test(key) && !/xjllm_/i.test(key)) {
    const scoped = `${scope}.${key}`;
    drift[scoped] = (drift[scoped] ?? 0) + 1;
  }
  return result;
}
function dayString(ms: number) { return new Date(ms).toISOString().slice(0, 10); }
function validDay(v: unknown): string {
  const ms = typeof v === "string" && /^\d{4}-\d\d-\d\d$/.test(v) ? Date.parse(v + "T00:00:00Z") : NaN;
  return Number.isFinite(ms) && dayString(ms) === v ? v : invalidData();
}
let clockFormat: { zone: string; formatter: Intl.DateTimeFormat } | undefined;
function wallClock(ms: number, zone: string) {
  if (clockFormat?.zone !== zone) clockFormat = { zone, formatter: new Intl.DateTimeFormat("sv-SE", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", fractionalSecondDigits: 3, hourCycle: "h23" }) };
  return clockFormat.formatter.format(ms).replace(" ", "T").replace(",", ".");
}
const offset = (value: unknown) => str(value)?.match(/(Z|[+-]\d\d:?\d\d)$/i)?.[1];
function timezone(value: string) { return /^z$/i.test(value) ? "UTC" : value.replace(/^([+-]\d\d)(\d\d)$/, "$1:$2"); }
function timestamp(raw: unknown, millis: unknown, day: string, zone: string) {
  if (raw == null || millis != null) return number(millis);
  if (typeof raw === "number" || /^\d{10,13}$/.test(str(raw) ?? "")) return number(raw, Number(raw) < 1e11 ? 1000 : 1);
  let text = str(raw)?.replace(" ", "T") ?? "";
  if (/^\d\d:/.test(text)) text = day + "T" + text;
  if (!/^\d{4}-\d\d-\d\d(?:T\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d)?)?$/i.test(text)) invalidData();
  validDay(text.slice(0, 10));
  const explicit = offset(text), nominal = Date.parse(text + (explicit ? "" : text.length === 10 ? "T00:00:00Z" : "Z"));
  if (!Number.isFinite(nominal)) return invalidData();
  if (explicit) return nominal;
  let guess = nominal;
  for (let i = 0; i < 4; i++) {
    const delta = nominal - Date.parse(wallClock(guess, zone) + "Z");
    if (!delta) return guess;
    guess += delta;
  }
  return invalidData(); // Nonexistent wall time during a daylight-saving transition.
}
function dayRows(payload: unknown, nested = false): unknown[] {
  if (Array.isArray(payload)) return payload;
  const row = object(payload), err = row.error;
  if ((Object.hasOwn(row, "code") && ![0, 200, "0", "200"].includes(row.code as number | string)) || row.ok === false || row.success === false
    || (err && (typeof err === "object" ? Object.keys(err).length : String(err).trim()))) return invalidData();
  for (const key of ["trains", "trainings", "workouts", "records"]) if (Object.hasOwn(row, key)) return array(row[key]);
  return !nested && row.data != null ? dayRows(row.data, true) : invalidData();
}
const setTypes = new Map<string, XunjiSetType>([["warmup", "warmup"], ["热身", "warmup"], ["working", "working"], ["正式", "working"],
  ["dropset", "dropset"], ["递减", "dropset"], ["failure", "failure"], ["力竭", "failure"], ["amrap", "amrap"]]);
export function parseXunjiDayResponse(rawPayload: unknown, options: { localDate: string; sourceTimezone?: string; fallbackTimezone?: string }) {
  try {
    const schemaDriftWarnings: Record<string, number> = {};
    validDay(options.localDate);
    function parseSet(raw: unknown, setIndex: number): XunjiParsedSet {
      const s = fields(raw, setFields, "set", schemaDriftWarnings), unit = str(s.unit)?.toLowerCase();
      const bodyweight = truth(s.bw) || unit === "bw" || unit === "bodyweight";
      const pounds = s.kg == null && (s.lb != null || unit === "lb" || unit === "lbs");
      const inputUnit = bodyweight ? "bw" : pounds ? "lb" : "kg";
      return { setIndex, inputUnit, setType: truth(s.warmup) ? "warmup" : setTypes.get(str(s.type)?.toLowerCase() ?? "") ?? "working",
        weightKg: inputUnit === "bw" ? undefined : number(s.kg ?? s.lb ?? s.weight, inputUnit === "lb" ? 0.45359237 : 1), reps: number(s.reps),
        durationSec: number(s.seconds), distanceM: number(s.meters) ?? number(s.km, 1000), rpe: number(s.rpe), rir: number(s.rir), completed: s.completed == null || truth(s.completed) };
    }
    function parseExercise(raw: unknown, orderIndex: number): XunjiParsedExercise {
      const e = fields(raw, exerciseFields, "exercise", schemaDriftWarnings);
      return { orderIndex, rawName: str(e.name) ?? invalidData(), muscleGroup: str(e.muscles), equipment: str(e.equipment),
        laterality: e.side === "bilateral" || e.side === "unilateral" ? e.side : e.side ? "unknown" : undefined,
        supersetGroup: str(e.superset) ?? (typeof e.superset === "number" ? String(e.superset) : undefined), notes: str(e.notes), sets: array(e.sets).map(parseSet) };
    }
    const sessions = dayRows(rawPayload).map((raw): XunjiParsedSession => {
      const s = fields(raw, sessionFields, "session", schemaDriftWarnings), localDate = validDay(s.date ?? options.localDate);
      const zone = timezone(str(s.zone) ?? offset(s.start) ?? offset(s.end) ?? options.sourceTimezone ?? options.fallbackTimezone ?? "UTC");
      wallClock(0, zone);
      const session = { localDate, timezone: zone, startMs: timestamp(s.start, s.startMs, localDate, zone), endMs: timestamp(s.end, s.endMs, localDate, zone),
        durationSec: number(s.seconds) ?? number(s.minutes, 60), title: str(s.title), category: str(s.category) ?? "strength", rpe: number(s.rpe),
        notes: str(s.notes), exercises: array(s.exercises).map(parseExercise) };
      const id = typeof s.id === "number" ? String(s.id) : str(s.id);
      return { source: "xunji", externalId: "xunji:" + (id ?? "sha256:" + hash(JSON.stringify(session)).slice(0, 24)), ...session };
    });
    return { ok: true as const, sessions, schemaDriftWarnings };
  } catch { return { ok: false as const, error: messages.xunji_parse_error }; }
}

export interface XunjiConfiguration { apiKey?: string; baseUrl?: string; enabled?: boolean; timezone?: string }
type Mode = "probe" | "backfill" | "poll" | "manual" | "onDemand";
type Job = { mode: Mode; signal: AbortSignal; epoch: number; date?: string; config?: XunjiConfiguration; force?: boolean };
type Credential = { apiKey: string; boundOrigin: string };
type Quota = { day: string; count: number; lastStart: number; until: number };
const freshState = (): XunjiSyncStateRecord => ({ enabled: false, consecutiveAuthFails: 0, schemaDriftCount: 0, schemaDriftKeys: {}, config: { authStatus: "unconfigured" } });
const shiftDay = (day: string, distance: number) => dayString(Date.parse(day + "T00:00:00Z") + distance * 86_400_000);
const skipped = (reason: string) => ({ ok: false as const, skipped: true as const, reason });
const rethrowSafe = (e: unknown): never => { throw safeError(e); };
function interruptible<T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(failure(signal.reason?.name === "TimeoutError" ? "xunji_timeout" : "xunji_aborted"));
    if (signal.aborted) return abort();
    signal.addEventListener("abort", abort, { once: true });
    operation().then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}
function retryAfter(headers: http.IncomingHttpHeaders | undefined, now: number) {
  const value = String(Object.entries(headers ?? {}).find(([key]) => key.toLowerCase() === "retry-after")?.[1] ?? "").trim();
  const ms = /^[+-]?\d+(?:\.\d+)?$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now;
  return Math.min(900_000, Math.max(1000, Number.isNaN(ms) ? 60_000 : ms));
}
export class XunjiConnector {
  readonly #options: XunjiConnectorOptions;
  #state = freshState();
  #tail = Promise.resolve();
  #active = new AbortController();
  #backfill?: AbortController;
  #timer?: NodeJS.Timeout;
  #stopGeneration = 0;
  #polling = false;
  #clearFloor = 0;
  #throttles = new Map<string, number>();
  #quotas = new Map<string, Quota>();
  #rateLimitedUntil = 0;
  #lastKey?: string;
  constructor(options: XunjiConnectorOptions) { this.#options = options; }
  #now() { return (this.#options.now ?? Date.now)(); }
  #remember(key: string) {
    this.#lastKey = key;
    try { this.#options.rememberSecrets?.([key]); } catch (err) { rethrowSafe(err); }
  }
  #clean(value?: string) {
    if (value === undefined) return undefined;
    try {
      const text = this.#options.redact?.(value) ?? value;
      return (this.#lastKey ? text.replaceAll(this.#lastKey, "••••") : text).replace(/xjllm_[\w-]*/gi, "••••");
    } catch (err) { return rethrowSafe(err); }
  }
  #snapshot(state = this.#state): XunjiSyncStateRecord {
    const cfg = state.config, keys = Object.entries(state.schemaDriftKeys).filter(([k]) => this.#clean(k) === k);
    return { enabled: state.enabled, vaultRef: state.vaultRef && XUNJI_VAULT_REF, boundOrigin: this.#clean(state.boundOrigin), lastError: this.#clean(state.lastError),
      lastSyncedDate: this.#clean(state.lastSyncedDate), lastSyncAt: state.lastSyncAt, consecutiveAuthFails: state.consecutiveAuthFails,
      schemaDriftCount: state.schemaDriftCount, schemaDriftKeys: Object.fromEntries(keys),
      config: { authStatus: cfg?.authStatus ?? "unconfigured", baseUrl: this.#clean(cfg?.baseUrl), timezone: this.#clean(cfg?.timezone), backfillDays: cfg?.backfillDays } };
  }
  getStatus() {
    const state = this.#snapshot(), authStatus = state.config!.authStatus!;
    return { ...state, authStatus, connected: !!state.vaultRef && authStatus === "ok", maskedHint: state.vaultRef ? "••••" : undefined,
      contractStatus: "candidate" as const, rateLimitedUntil: this.#rateLimitedUntil > this.#now() ? this.#rateLimitedUntil : undefined,
      backfillRunning: !!this.#backfill && !this.#backfill.signal.aborted };
  }
  // Serialize one HTTP attempt and its durable effects. Retry sleeps run outside the queue so foreground work can proceed.
  #serial<T>(fn: () => Promise<T>) {
    const next = this.#tail.then(fn);
    this.#tail = next.then(() => undefined, () => undefined);
    return next;
  }
  async #read() { this.#state = structuredClone(await this.#options.store.readSyncState() ?? freshState()); }
  async #persist(next: XunjiSyncStateRecord) {
    const safe = this.#snapshot(next);
    if (this.#options.canWrite()) await this.#options.store.writeSyncState(safe);
    this.#state = safe;
  }
  #gate(ignoreConnector = false) {
    if (!this.#options.canWrite()) return "read_only";
    if (this.#options.isEnabled?.() === false || (!ignoreConnector && !this.#state.enabled)) return "disabled";
    if (this.#options.isWorkoutsAllowed?.() === false) return "workouts_disallowed";
    if (!ignoreConnector && this.#state.config?.authStatus !== "ok") return this.#state.config?.authStatus ?? "unconfigured";
  }
  #live(job: Job) { return !job.signal.aborted && job.epoch >= this.#clearFloor && job.epoch === this.#options.getClearEpoch(); }
  #check(job: Job) {
    if (!this.#live(job)) throw failure("xunji_aborted");
    if (this.#gate(job.mode === "probe")) throw failure("xunji_read_only");
  }
  #cancel() {
    this.#active.abort(); this.#backfill?.abort();
    this.#active = new AbortController(); this.#backfill = undefined;
  }
  async #sleep(ms: number, signal: AbortSignal) {
    let timer: NodeJS.Timeout | undefined;
    try { await interruptible(signal, () => this.#options.sleep?.(ms, signal) ?? new Promise<void>(done => { timer = setTimeout(done, ms); })); }
    finally { clearTimeout(timer); }
  }
  async #credential(): Promise<Credential | undefined> {
    let entry = await this.#options.vault.get(XUNJI_VAULT_REF);
    if (entry?.payload && Object.keys(entry).length === 1) {
      try { entry = JSON.parse(entry.payload); } catch { throw failure("xunji_missing_credentials"); }
    }
    if (!entry) return undefined;
    if (typeof entry.apiKey !== "string" || !entry.apiKey) throw failure("xunji_missing_credentials");
    this.#remember(entry.apiKey);
    return { apiKey: entry.apiKey, boundOrigin: entry.boundOrigin ?? "" };
  }
  #quota(key: string) {
    const id = hash(key), day = dayString(this.#now());
    const quota = this.#quotas.get(id) ?? { day, count: 0, lastStart: -Infinity, until: 0 };
    if (quota.day !== day) { quota.day = day; quota.count = 0; }
    this.#quotas.set(id, quota); this.#rateLimitedUntil = quota.until;
    if (quota.until > this.#now()) throw failure("xunji_rate_limited", 429, quota.until - this.#now());
    if (quota.count >= (this.#options.dailyRequestBudget ?? 200)) throw failure("xunji_daily_budget_exhausted");
    return quota;
  }
  async #fetch(job: Job, url: URL, cred: Credential, date: string, quota: Quota) {
    const options = this.#options;
    const delay = quota.lastStart + (options.minRequestIntervalMs ?? 1000) - this.#now();
    if (delay > 0) await this.#sleep(delay, job.signal);
    const signal = AbortSignal.any([job.signal, AbortSignal.timeout(options.requestTimeoutMs ?? 15_000)]);
    const res = await interruptible(signal, async () => {
      const pinned = await resolveAndPinXunjiHost(url.hostname, options.dnsLookup, options);
      signal.throwIfAborted(); this.#check(job);
      if (url.protocol === "http:" && pinned.address !== "127.0.0.1") throw failure("xunji_ssrf_blocked");
      if (cred.boundOrigin !== url.origin) throw failure("xunji_origin_mismatch");
      this.#quota(cred.apiKey).count++; quota.lastStart = this.#now();
      return (options.transport ?? executePinnedHttpRequest)({ url, pinned, method: "POST", signal, connectTimeoutMs: options.connectTimeoutMs ?? 10_000,
        maxResponseBytes: options.maxResponseBytes ?? 2 * 1024 * 1024, headers: { Authorization: "Bearer " + cred.apiKey, "Content-Type": "application/json",
          Accept: "application/json", "Accept-Encoding": "identity" }, body: JSON.stringify({ schema_version: XUNJI_SCHEMA_VERSION, date }) });
    }).catch(rethrowSafe);
    this.#check(job);
    if (res.status === 429) {
      const delayMs = retryAfter(res.headers, this.#now());
      this.#rateLimitedUntil = quota.until = this.#now() + delayMs;
      throw failure("xunji_rate_limited", 429, delayMs);
    }
    if (res.status === 401 || res.status === 403) throw failure("xunji_auth_failed", res.status);
    if (res.status >= 300 && res.status < 400) throw failure("xunji_redirect_blocked", res.status);
    if (res.status < 200 || res.status >= 300) throw failure("xunji_http_error", res.status);
    if (Buffer.byteLength(res.body) > (options.maxResponseBytes ?? 2 * 1024 * 1024)) throw failure("xunji_response_too_large");
    try { return JSON.parse(res.body) as unknown; } catch { return invalidData(); }
  }
  async #attempt(job: Job, attempt: number) {
    if (!this.#live(job)) throw failure("xunji_aborted");
    const state = this.#state, input = job.config, disabling = input?.enabled === false, reason = this.#gate(!!input);
    if (reason && !input) return skipped(reason);
    if (!this.#options.canWrite() || (reason && !disabling)) throw failure("xunji_read_only");
    const baseUrl = input?.baseUrl ?? state.config?.baseUrl ?? XUNJI_DEFAULT_BASE_URL;
    const { origin, endpointUrl } = validateXunjiBaseUrl(baseUrl, this.#options);
    const cred = input?.apiKey !== undefined ? { apiKey: input.apiKey, boundOrigin: origin } : await this.#credential();
    if (cred && cred.boundOrigin !== origin) throw failure("xunji_origin_mismatch");
    if (this.#clean(baseUrl) !== baseUrl) throw failure("xunji_invalid_url");
    const zone = timezone(input?.timezone ?? state.config?.timezone ?? this.#options.sourceTimezone ?? "UTC");
    let today: string;
    try { today = wallClock(this.#now(), zone).slice(0, 10); } catch { return invalidData(); }
    const backfillDays = this.#options.backfillDays ?? state.config?.backfillDays ?? 30;
    const config = { ...state.config, baseUrl, timezone: zone, backfillDays };
    if (disabling) {
      if (!this.#live(job)) throw failure("xunji_aborted");
      await this.#persist({ ...state, enabled: false, config });
      return skipped("disabled");
    }
    if (!cred || !/^[!-~]+$/.test(cred.apiKey)) throw failure("xunji_missing_credentials");
    const next = state.lastSyncedDate && shiftDay(state.lastSyncedDate, 1);
    const date = job.date ??= (job.mode === "poll" && next && next < today ? next : today);
    const quota = this.#quota(cred.apiKey);
    if (job.mode === "onDemand" && !attempt) {
      const now = this.#now(), ttl = this.#options.onDemandThrottleMs ?? 60_000;
      for (const [day, at] of this.#throttles) if (at + ttl <= now) this.#throttles.delete(day);
      if (!job.force && this.#throttles.has(date)) return skipped("throttled");
      this.#throttles.set(date, now);
    }
    const parsed = parseXunjiDayResponse(await this.#fetch(job, endpointUrl, cred, date, quota), { localDate: date, sourceTimezone: zone });
    if (!parsed.ok || parsed.sessions.some(session => session.localDate !== date)) return invalidData();
    this.#check(job);
    // A valid reply authenticates the stored key even if the subsequent database transaction fails.
    if (!input && state.consecutiveAuthFails) await this.#persist({ ...state, consecutiveAuthFails: 0 });
    const schemaDriftKeys = { ...state.schemaDriftKeys };
    let schemaDriftCount = state.schemaDriftCount;
    for (const [key, count] of Object.entries(parsed.schemaDriftWarnings)) if (this.#clean(key) === key) {
      schemaDriftKeys[key] = (schemaDriftKeys[key] ?? 0) + count; schemaDriftCount += count;
    }
    const advance = job.mode !== "backfill" && date <= today && (!next || date === next || (!!input && date > (state.lastSyncedDate ?? "")));
    const previous = input ? await this.#credential() : undefined;
    if (input) {
      this.#check(job); this.#remember(cred.apiKey);
      await this.#options.vault.set(XUNJI_VAULT_REF, { ...cred });
    }
    try {
      this.#check(job);
      const result = await this.#options.store.commitSessions({ localDate: date, sessions: parsed.sessions, isBackfill: job.mode === "backfill", expectedClearEpoch: job.epoch });
      this.#check(job);
      if (!result.committed || result.sessionCount !== parsed.sessions.length) throw failure("xunji_aborted");
      await this.#persist({ ...state, enabled: true, vaultRef: XUNJI_VAULT_REF, boundOrigin: origin, config: { ...config, authStatus: "ok" },
        lastSyncedDate: advance ? date : state.lastSyncedDate, lastSyncAt: this.#now(), lastError: undefined, consecutiveAuthFails: 0, schemaDriftKeys, schemaDriftCount });
    } catch (err) {
      if (input && previous) { this.#remember(previous.apiKey); await this.#options.vault.set(XUNJI_VAULT_REF, { ...previous }); }
      else if (input) await this.#options.vault.delete(XUNJI_VAULT_REF);
      throw err;
    }
    if (input && backfillDays > 1 && this.#live(job)) this.#launchBackfill(date, backfillDays, job.epoch);
    return { ok: true as const, sessionCount: parsed.sessions.length };
  }
  async #run(job: Job) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.#serial(async () => {
          const externalGate = this.#gate(true);
          if (externalGate && !job.config) return skipped(externalGate);
          if (externalGate === "read_only") throw failure("xunji_read_only");
          await this.#read();
          try { return await this.#attempt(job, attempt); }
          catch (error) {
            if (error instanceof XunjiConnectorError && this.#live(job) && this.#options.canWrite()) {
              const err = safeError(error), state = this.#state;
              const fails = state.consecutiveAuthFails + Number(err.code === "xunji_auth_failed");
              const authStatus = err.code === "xunji_origin_mismatch" ? "origin_mismatch" : fails >= 3 ? "reauth_required" : state.config?.authStatus;
              if (authStatus === "origin_mismatch" || authStatus === "reauth_required") this.#backfill?.abort();
              await this.#persist({ ...state, lastError: err.message, consecutiveAuthFails: fails, config: { ...state.config, authStatus } });
            }
            throw error;
          }
        });
      } catch (e) {
        const retry = e instanceof XunjiConnectorError && (e.code === "xunji_timeout" || (e.code === "xunji_http_error" && (!e.status || e.status >= 500 && e.status < 600)));
        if (!retry || job.config || !this.#live(job) || attempt >= (this.#options.maxRetries ?? 2)) throw safeError(e);
        const delay = Math.min(30_000, (this.#options.retryBaseDelayMs ?? 1000) * 2 ** attempt);
        await this.#sleep(delay * (0.5 + (this.#options.random ?? Math.random)() * 0.5), job.signal).catch(rethrowSafe);
      }
    }
  }
  #job(mode: Mode): Job { return { mode, signal: this.#active.signal, epoch: this.#options.getClearEpoch() }; }
  #launchBackfill(anchor: string, days: number, epoch: number) {
    const task = this.#backfill = new AbortController();
    setImmediate(async () => {
      try {
        for (let i = 1; i < days && !task.signal.aborted; i++) {
          const result = await this.#run({ mode: "backfill", date: shiftDay(anchor, -i), signal: task.signal, epoch });
          if (!result.ok) break;
        }
      } catch (err) { if (!task.signal.aborted) this.#state.lastError = safeError(err).message; }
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
  async syncDateOnDemand(localDate: string, options: { force?: boolean } = {}) {
    return this.#run({ ...this.#job("onDemand"), date: validDay(localDate), force: options.force });
  }
  start() {
    const generation = this.#stopGeneration;
    return this.#serial(async () => {
      await this.#read();
      if (generation !== this.#stopGeneration || this.#timer) return;
      this.#timer = setInterval(() => {
        if (this.#polling || this.#gate(true)) return;
        const job = this.#job("poll"); this.#polling = true;
        void this.#run(job).catch(err => { if (this.#live(job)) this.#state.lastError = safeError(err).message; }).finally(() => { this.#polling = false; });
      }, this.#options.pollIntervalMs ?? 30 * 60_000).unref();
    }).catch(rethrowSafe);
  }
  stop() { this.#stopGeneration++; clearInterval(this.#timer); this.#timer = undefined; this.#cancel(); return this.#tail; }
  onClearAll(newClearEpoch: number) {
    this.#clearFloor = Math.max(this.#clearFloor, newClearEpoch); this.#cancel(); this.#throttles.clear();
    return this.#serial(async () => { await this.#read(); await this.#persist({ ...this.#state, lastSyncedDate: undefined,
      lastSyncAt: undefined, lastError: undefined, schemaDriftCount: 0, schemaDriftKeys: {} }); }).catch(rethrowSafe);
  }
  disconnect() {
    this.#cancel(); this.#throttles.clear();
    return this.#serial(async () => {
      await this.#options.vault.delete(XUNJI_VAULT_REF); await this.#persist(freshState()); this.#lastKey = undefined; this.#rateLimitedUntil = 0;
    }).catch(rethrowSafe);
  }
}
