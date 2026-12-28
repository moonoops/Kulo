import path from "node:path";
import os from "node:os";
import { isUtf8 } from "node:buffer";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { MODEL_TIMEOUTS } from "@kulo/protocol";
import { preserveWindowsCoreEnv, resolveCrossPlatformSpawn } from "./platform-process.js";

export interface ExternalAgentPipe { write(data: string): void; close(): void; exited: Promise<number>; cleanup?: () => Promise<boolean>; }
export interface ExternalAgentPipeOptions {
  executable: string; args: string[]; cwd: string; env: Record<string, string>;
  isolated: boolean; readOnly: boolean; runtimePaths: string[]; bootstrap?: "gemini-api";
  onStdout: (data: Uint8Array) => void; onStderr: (data: Uint8Array) => void;
}
export type ExternalAgentPipeFactory = (o: ExternalAgentPipeOptions) => Promise<ExternalAgentPipe>;

/** The agent can exit between a permission request and its asynchronous reply. */
export function nativeAgentPipe(proc: {
  child: ChildProcessWithoutNullStreams; close(): void; cleanup(): Promise<boolean>;
}): ExternalAgentPipe {
  const { child, close, cleanup } = proc;
  const exited = new Promise<number>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", code => resolve(code ?? -1));
    // EPIPE is delivered asynchronously. Terminate only this transport and fail its pending RPCs.
    child.stdin.on("error", error => { reject(error); close(); });
  });
  return {
    exited, close, cleanup,
    write(data) {
      if (child.stdin.destroyed || child.stdin.writableEnded || !child.stdin.writable) return;
      child.stdin.write(data);
    },
  };
}
export type RpcValue = Record<string, unknown>;
export interface RpcHandlers {
  request: (method: string, params: RpcValue, id: string | number) => Promise<unknown>;
  notification: (method: string, params: RpcValue) => void;
  failed: (error: Error) => void;
}
export type Pred = (v: unknown) => boolean;
export interface BoundedProcessResult { code: number | null; stdout: string; stderr: string; output: string; overflow: boolean; }

export const FORBIDDEN = new Set(["__proto__", "constructor", "prototype"]);
export const CTRL_RE = /[\x00-\x1f\x7f]/;
export const PROXY_KEYS = "HTTP_PROXY HTTPS_PROXY ALL_PROXY NO_PROXY http_proxy https_proxy all_proxy no_proxy".split(" ");
export const BAD_JSON = Symbol();
export const isObj = (v: unknown): v is RpcValue => Boolean(v) && typeof v === "object" && !Array.isArray(v);
export const asObj = (v: unknown): RpcValue => (isObj(v) ? v : {});
export const asStr = (v: unknown): string => (typeof v === "string" ? v : "");
export const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
export const isSafeId = (v: unknown): v is string => typeof v === "string" && /^[a-zA-Z0-9:_.-]{1,200}$/.test(v) && !FORBIDDEN.has(v);
export const sha256 = (v: string | Buffer): string => createHash("sha256").update(v).digest("hex");
export const errMsg = (e: unknown, fb: string): string => (e instanceof Error ? e.message : fb);
export const errCode = (e: unknown): number | undefined => typeof (e as { code?: unknown } | null)?.code === "number" ? (e as { code: number }).code : undefined;

class InvalidAcpText extends Error {}

/** Do not silently replace malformed bytes on read or unpaired surrogates on write. */
export function acpFileText(value: Buffer | string): string {
  if (typeof value === "string") {
    if (/[\uD800-\uDFFF]/u.test(value)) throw new InvalidAcpText();
    return value;
  }
  if (!isUtf8(value)) throw new InvalidAcpText();
  return value.toString("utf8");
}

function clientRequestError(e: unknown) {
  const code = errCode(e) ?? -32603;
  if (e instanceof InvalidAcpText) return { code, message: "ACP text file requires valid UTF-8." };
  const message = code === -32601 && e instanceof Error && e.message ? e.message.slice(0, 200) : "Client refused the agent request";
  return { code, message };
}

export const cleanupPipe = (p: ExternalAgentPipe): Promise<boolean> => p.cleanup?.() ?? p.exited.then(() => true, () => false);
export const trim = (v: unknown, max?: number): string | undefined =>
  typeof v === "string" && v.trim() ? (max !== undefined ? v.trim().slice(0, max) : v.trim()) : undefined;
export const stripCtrl = (s: string, max: number): string => s.replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, max);
export const defined = <T extends object>(obj: T): T => Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as T;
export function tryOr<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}
export const ignore = (fn: () => void): void => tryOr(fn, undefined);
export const parseJson = (s: string): unknown => tryOr(() => JSON.parse(s) as unknown, BAD_JSON);
export function relUnder(root: string, target: string): string | undefined {
  const r = path.relative(root, target);
  return !r || r === ".." || r.startsWith(`..${path.sep}`) || path.isAbsolute(r) ? undefined : r;
}
export function wakeAll(waiters?: Set<() => void>, clear = false): void {
  if (!waiters) return;
  for (const w of [...waiters]) w();
  if (clear) waiters.clear();
}
export const V = {
  anyStr: ((v) => typeof v === "string") as Pred,
  str: (max: number, min = 1): Pred => (v) => typeof v === "string" && v.length >= min && v.length <= max,
  optStr: (max = 8192): Pred => (v) => v === undefined || (typeof v === "string" && v.length > 0 && v.length <= max && !v.includes("\0")),
  clean: (max: number): Pred => (v) => typeof v === "string" && v.length > 0 && v.length <= max && !CTRL_RE.test(v),
  re: (rx: RegExp, noForbid = false): Pred => (v) => typeof v === "string" && rx.test(v) && (!noForbid || !FORBIDDEN.has(v)),
  bool: ((v) => typeof v === "boolean") as Pred,
  optBool: ((v) => v === undefined || typeof v === "boolean") as Pred,
  fin: (min = -Infinity, max = Infinity, exclMin = false): Pred => (v) => typeof v === "number" && Number.isFinite(v) && (exclMin ? v > min : v >= min) && v <= max,
  int: (min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER): Pred => (v) => typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max,
  oneOf: (vals: readonly string[] | string, l = typeof vals === "string" ? vals.split(" ") : vals): Pred => (v) => typeof v === "string" && l.includes(v),
  opt: (p: Pred): Pred => (v) => v === undefined || p(v),
  list: (max: number, p: Pred, min = 0): Pred => (v) => Array.isArray(v) && v.length >= min && v.length <= max && v.every(p),
  shape: (spec: Record<string, Pred>, strict = false): Pred => (v) =>
    isObj(v) && (!strict || Object.keys(v).every((k) => Object.hasOwn(spec, k))) && Object.entries(spec).every(([k, p]) => p(v[k])),
};
export function resolveCancelOutcome(
  cancelReq: boolean, permCancel: boolean, sawOut: boolean, err: string | undefined, midMsg: string, earlyMsg: string,
): ["cancelled" | "uncertain" | "failed", string?] {
  if (cancelReq || permCancel) return err ? ["cancelled", err] : ["cancelled"];
  return sawOut ? ["uncertain", err || midMsg] : ["failed", err || earlyMsg];
}
export function waitUntil(waiters: Set<() => void>, ms: number, check?: () => boolean, sig?: AbortSignal): Promise<void> {
  if (check?.() || sig?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const fin = () => {
      if (done) return;
      done = true;
      clearTimeout(t);
      sig?.removeEventListener("abort", fin);
      waiters.delete(wake);
      resolve();
    };
    const wake = () => { if (!check || check()) fin(); };
    const t = setTimeout(fin, Math.max(1, ms)).unref();
    sig?.addEventListener("abort", fin, { once: true });
    waiters.add(wake);
    if (check?.()) fin();
  });
}
export async function readExternalVersion(executable: string, nativePath: string, args: readonly string[] = ["--version"], signal?: AbortSignal) {
  const r = await runBoundedProcess({
    executable, args, env: preserveWindowsCoreEnv({ HOME: os.homedir(), PATH: nativePath }), timeoutMs: MODEL_TIMEOUTS.connectMs, signal,
  }).catch(() => undefined);
  return r && !r.overflow && r.code === 0 ? (r.stdout.trim() || r.output.trim()) : "";
}
export function runBoundedProcess(o: {
  executable: string; args: readonly string[]; env: NodeJS.ProcessEnv; timeoutMs?: number;
  maxBytes?: number; signal?: AbortSignal; ignoreStderr?: boolean; timeoutMessage?: string; abortMessage?: string;
}): Promise<BoundedProcessResult> {
  return new Promise((ok, rej) => {
    const abortMsg = o.abortMessage ?? "Command aborted";
    if (o.signal?.aborted) return rej(new Error(abortMsg));
    const spec = resolveCrossPlatformSpawn(o.executable, o.args);
    const child = spawn(spec.command, spec.args, {
      env: o.env, stdio: ["ignore", "pipe", o.ignoreStderr ? "ignore" : "pipe"],
      windowsHide: true, ...(spec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
    const max = o.maxBytes ?? 64_000;
    const out = { stdout: "", stderr: "", output: "" };
    const bytes = { stdout: 0, stderr: 0, total: 0 };
    const dec = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
    let done = false;
    const flush = () => {
      for (const k of ["stdout", "stderr"] as const) {
        const tail = dec[k].end();
        if (tail) {
          out[k] += tail;
          out.output += tail;
        }
      }
    };
    const fin = (v: BoundedProcessResult | Error, kill = false) => {
      if (done) return;
      done = true;
      clearTimeout(t);
      o.signal?.removeEventListener("abort", onAbort);
      if (kill) ignore(() => child.kill());
      if (v instanceof Error) rej(v);
      else ok(v);
    };
    const onAbort = () => fin(new Error(abortMsg), true);
    o.signal?.addEventListener("abort", onAbort, { once: true });
    const add = (k: "stdout" | "stderr") => (d: Buffer) => {
      if (done) return;
      bytes[k] += d.byteLength;
      bytes.total += d.byteLength;
      const s = dec[k].write(d);
      if (s) {
        out[k] += s;
        out.output += s;
      }
      if (bytes.total > max || bytes[k] > max) {
        flush();
        fin({ code: null, ...out, overflow: true }, true);
      }
    };
    child.stdout?.on("data", add("stdout"));
    child.stderr?.on("data", add("stderr"));
    const t = setTimeout(() => fin(new Error(o.timeoutMessage ?? "Command timed out"), true), o.timeoutMs ?? 10_000).unref();
    child.once("error", (e) => fin(e));
    child.once("close", (code) => {
      flush();
      fin({ code, ...out, overflow: false });
    });
  });
}
export class PendingCalls<T = RpcValue> {
  #id = 1;
  #c = false;
  #m = new Map<number, { ok: (v: T) => void; err: (e: unknown) => void; t: NodeJS.Timeout }>();
  get closed(): boolean { return this.#c; }
  open(ms: number, timeoutMsg: string, send: (id: number) => void, closedMsg = "RPC unavailable"): Promise<T> {
    if (this.#c) return Promise.reject(new Error(closedMsg));
    const id = this.#id++;
    return new Promise<T>((ok, err) => {
      this.#m.set(id, { ok, err, t: setTimeout(() => this.settle(id, undefined as T, new Error(timeoutMsg)), Math.max(1, ms)).unref() });
      try {
        send(id);
      } catch (e) {
        this.settle(id, undefined as T, e);
      }
    });
  }
  settle(id: number, value: T, error?: unknown): boolean {
    const e = this.#m.get(id);
    if (!e) return false;
    this.#m.delete(id);
    clearTimeout(e.t);
    if (error !== undefined) e.err(error);
    else e.ok(value);
    return true;
  }
  failAll(error: Error): boolean {
    if (this.#c) return false;
    this.#c = true;
    for (const e of this.#m.values()) {
      clearTimeout(e.t);
      e.err(error);
    }
    this.#m.clear();
    return true;
  }
}
export async function withRpcProbeSession<T>(
  o: { executable: string; args: string[]; cwd: string; runtimePaths: string[]; pipeFactory: ExternalAgentPipeFactory; timeoutMs: number; signal?: AbortSignal },
  run: (rpc: ExternalAgentRpc, rem: () => number) => Promise<T>,
): Promise<T> {
  const start = Date.now();
  const rpc = new ExternalAgentRpc({ request: async () => { throw new Error("Quota probe rejects requests"); }, notification: () => {}, failed: () => {} });
  const pipe = await o.pipeFactory({
    executable: o.executable, args: o.args, cwd: o.cwd, env: {}, isolated: false, readOnly: true,
    runtimePaths: o.runtimePaths, onStdout: (d) => rpc.accept(d), onStderr: () => {},
  });
  rpc.attach(pipe);
  const stop = () => ignore(() => rpc.close());
  o.signal?.addEventListener("abort", stop, { once: true });
  try {
    return await run(rpc, () => Math.max(500, o.timeoutMs - (Date.now() - start)));
  } finally {
    o.signal?.removeEventListener("abort", stop);
    stop();
    await cleanupPipe(pipe).catch(() => false);
  }
}
function extractRpcErrorDetail(data: unknown): string {
  if (typeof data === "string") return data.trim();
  if (!isObj(data)) return "";
  for (const key of ["details", "detail", "message", "error", "reason"] as const) {
    const val = data[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return "";
}

function formatRpcError(e: RpcValue): Error {
  const base = typeof e.message === "string" && e.message.trim() ? e.message.trim() : "RPC failed";
  const detail = extractRpcErrorDetail(e.data);
  const full = detail && !base.toLowerCase().includes(detail.toLowerCase()) ? `${base}: ${detail}` : base;
  return Object.assign(new Error(full.slice(0, 2000)), typeof e.code === "number" ? { code: e.code } : {});
}

/** One protocol connection; late responses never resolve requests from a replacement process. */
export class ExternalAgentRpc {
  #pipe?: ExternalAgentPipe;
  #buf = "";
  #dec = new StringDecoder("utf8");
  #calls = new PendingCalls<RpcValue>();
  constructor(private readonly h: RpcHandlers) {}
  attach(pipe: ExternalAgentPipe): void {
    if (this.#pipe || this.#calls.closed) {
      pipe.close();
      throw new Error("RPC already attached or closed");
    }
    this.#pipe = pipe;
    void pipe.exited.then((c) => this.#fail(new Error(`Agent exited (${c})`)), (e: unknown) => this.#fail(e instanceof Error ? e : new Error("Agent exited")));
  }
  accept(data: Uint8Array): void {
    if (this.#calls.closed) return;
    this.#buf += this.#dec.write(Buffer.from(data));
    if (Buffer.byteLength(this.#buf) > 8 * 1024 * 1024) return this.#fail(new Error("Frame too large"), true, true);
    for (let nl = this.#buf.indexOf("\n"); nl >= 0; nl = this.#buf.indexOf("\n")) {
      const line = this.#buf.slice(0, nl).trim();
      this.#buf = this.#buf.slice(nl + 1);
      if (!line) continue;
      const msg = parseJson(line);
      if (msg === BAD_JSON) return this.#fail(new Error("Invalid JSON"), true, true);
      if (!isObj(msg)) return this.#fail(new Error("Invalid message"));
      if (typeof msg.method === "string") {
        const params = asObj(msg.params);
        if (typeof msg.id !== "number" && typeof msg.id !== "string") {
          this.h.notification(msg.method, params);
          continue;
        }
        const id = msg.id;
        void this.h.request(msg.method, params, id).then(
          (r) => this.#send({ id, result: r ?? {} }),
          (e: unknown) => this.#send({ id, error: clientRequestError(e) }),
        );
      } else if (typeof msg.id === "number") {
        const e = msg.error ? asObj(msg.error) : undefined;
        this.#calls.settle(msg.id, e ? {} : asObj(msg.result), e && formatRpcError(e));
      }
    }
  }
  call(method: string, params: RpcValue, ms: number = MODEL_TIMEOUTS.connectMs): Promise<RpcValue> {
    if (!this.#pipe || this.#calls.closed) return Promise.reject(new Error("RPC unavailable"));
    return this.#calls.open(ms, `Timeout on ${method}`, (id) => this.#send({ id, method, params }));
  }
  notify(method: string, params: RpcValue): void {
    if (!this.#pipe || this.#calls.closed) throw new Error("RPC unavailable");
    this.#send({ method, params });
  }
  close(): void { this.#fail(new Error("RPC closed"), false, true); }
  #send(frame: RpcValue): void { if (!this.#calls.closed && this.#pipe) this.#pipe.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`); }
  #fail(error: Error, notify = true, closePipe = false): void {
    if (this.#calls.failAll(error) && notify) this.h.failed(error);
    if (closePipe) this.#pipe?.close();
  }
}

// Keep the detectors next to the RPC boundary. External agents and the built-in
// Models adapter can observe the same signals without shipping raw inputs to Hub.
const WINDOW = 16 * 1024;
export class RunawayWindow {
  readonly #ring = new Uint8Array(WINDOW);
  #bytes = 0;
  #high = "";

  push(delta: string): boolean {
    if (!delta) return false;
    if (this.#high) {
      const pair = this.#high + (/^[\uDC00-\uDFFF]/.test(delta) ? delta[0] : "");
      this.#high = "";
      if (this.#write(pair)) return true;
      if (pair.length === 2) delta = delta.slice(1);
    }
    // Bound temporary UTF-8 conversions even for a single very large delta.
    for (let pos = 0; pos < delta.length;) {
      let end = Math.min(pos + 1024, delta.length);
      if (/[\uD800-\uDBFF]/.test(delta[end - 1]!)) {
        if (end === delta.length) this.#high = delta[--end]!;
        else --end;
      }
      if (this.#write(delta.slice(pos, end))) return true;
      if (this.#high) break;
      pos = end;
    }
    return false;
  }

  #write(text: string) {
    for (const byte of Buffer.from(text)) {
      this.#ring[this.#bytes++ % WINDOW] = byte;
      if (this.#bytes % 1024 === 0 && this.#periodic()) return true;
    }
    return false;
  }

  end(): boolean {
    return (!!this.#high && this.#write(this.#high)) || this.#periodic();
  }

  #periodic() {
    if (this.#bytes < WINDOW) return false;
    const at = (i: number) => this.#ring[(this.#bytes + i) % WINDOW];
    // A prefix of length 2*maxPeriod determines the smallest possible
    // period (Fine–Wilf). Still require every remaining byte to match.
    let p = 1;
    outer: for (; p <= 256; p++) {
      for (let i = p; i < 512; ++i) if (at(i) !== at(i - p)) continue outer;
      break;
    }
    if (p > 256) return false;
    for (let i = 512; i < WINDOW; ++i) if (at(i) !== at(i - p)) return false;
    return true;
  }
}

// Canonical JSON with a hard budget on the entire serialization. No prefix
// hashes: different commands can share arbitrarily long prefixes.
const runKey = randomBytes(32);
function trajectoryKey(value: unknown) {
  let remaining = 16 * 1024;
  const hmac = createHmac("sha256", runKey);
  const emit = (s: string) => {
    if ((remaining -= Buffer.byteLength(s)) < 0) return false;
    hmac.update(s);
    return true;
  };
  function visit(v: unknown, depth: number): boolean {
    if (depth > 64) return false;
    if (v === null || typeof v === "boolean" || Number.isFinite(v)) return emit(JSON.stringify(v));
    if (typeof v === "string") return v.length <= remaining && emit(JSON.stringify(v));
    if (Array.isArray(v)) {
      if (v.length > remaining || !emit("[")) return false;
      for (let i = 0; i < v.length; i++) if ((i && !emit(",")) || !visit(v[i], depth + 1)) return false;
      return emit("]");
    }
    if (!isObj(v) || !emit("{")) return false;
    const keys: string[] = [];
    for (const key in v) if (Object.hasOwn(v, key) && v[key] !== undefined) {
      if (keys.length * 4 > remaining) return false;
      keys.push(key);
    }
    for (const [i, key] of keys.sort().entries()) {
      if ((i && !emit(",")) || !visit(key, depth + 1) || !emit(":") || !visit(v[key], depth + 1)) return false;
    }
    return emit("}");
  }
  return visit(value, 0) ? hmac.digest("hex") : undefined;
}

const families = {
  timeout: /timeout|timed? out|deadline|超时/i,
  rate_limit: /rate.?limit|too many requests|\b429\b|限流/i,
  network: /network|econn|socket|dns|connection reset|网络错误/i,
  auth: /unauth|invalid api key|\b401\b|认证失败/i,
  permission: /permission|forbidden|access denied|eacces|\b403\b|权限不足/i,
  not_found: /not[ _-]?found|enoent|\b404\b|不存在/i,
  invalid_argument: /invalid[ _-]?arg|validation failed|bad request|\b400\b|参数无效/i,
  process_exit: /exit(?:ed)?(?: with)?[ _=]|non-zero|process failed|退出码/i,
};

export interface RunawayObservation {
  name: string; args: unknown; result: unknown; failed: boolean;
  // Trusted execution metadata, never inferred from a model argument.
  denied?: boolean; controlledRetry?: boolean;
}
type Outcome = Omit<RunawayObservation, "name" | "args">;
export interface PreparedAction {
  action?: string; tool?: string; position?: string;
  search: boolean; polling: boolean; waiting: boolean;
}

const cursorFields = ["cursor", "offset", "page", "startLine", "start_line", "nextCursor", "next_cursor", "nextOffset", "next_offset"];
const progressFields = [...cursorFields, "fileVersion", "file_version", "revision", "version", "mtime", "etag",
  "artifact", "artifactId", "artifactHash", "sha256", "contentHash", "buildId", "progress", "status"];
function fieldKey(row: RpcValue, fields: readonly string[]) {
  const pairs = fields.flatMap(k => row[k] == null ? [] : [[k, row[k]]]);
  return pairs.length ? trajectoryKey(pairs) : undefined;
}

function outcomeView(result: unknown) {
  const raw = asObj(result);
  const body = (typeof result === "string" ? result : arr(raw.content).slice(0, 8)
    .map(b => asStr(asObj(b).text).slice(0, WINDOW + 1)).join("\n")).slice(0, WINDOW + 1);
  const embedded = asObj(body.length <= WINDOW && body.startsWith("{") ? parseJson(body) : null);
  const details = asObj(raw.details);
  const row: RpcValue = {};
  // A generic result can be huge. Only inspect the fields used for classification.
  for (const key of [...progressFields, "error_code", "errorCode", "code", "error", "message", "exitCode", "exit_code", "exitStatus"]) {
    row[key] = raw[key] ?? details[key] ?? embedded[key];
  }
  const text = [row.error_code, row.errorCode, row.code, row.status, row.error, row.message, body]
    .filter(v => typeof v === "string" || typeof v === "number").map(v => String(v).slice(0, 2048)).join(" ");
  return { row, text, progress: fieldKey(row, progressFields), cursor: fieldKey(row, cursorFields) };
}

// Classify only standalone search invocations. A metacharacter inside a
// quoted regex does not start a shell pipeline or a command substitution.
function standaloneSearch(command: string) {
  if (!/^(?:[\w./-]+\/)?(?:rg|[ef]?grep|git\s+grep)(?:\s|$)/u.test(command)) return false;
  let quote = "";
  for (let i = 0; i < command.length; ++i) {
    const c = command[i];
    if (quote && quote === c) { quote = ""; continue; }
    if (quote === "'") continue;
    if (c === "\\") { ++i; continue; }
    if (c === "`" || (c === "$" && command[i + 1] === "(")) return false;
    if (quote) continue;
    if (c === "'" || c === '"') quote = c;
    else if (/[;&|<>\r\n]/u.test(c!)) return false;
  }
  return !quote;
}

type ActionState = { failures: number; repeats: number; progress?: string; result?: string };
export class RunawayTrajectory {
  readonly #state = new Map<string, ActionState>();
  readonly #observedCursors = new Set<string>();
  readonly #pending = new Set<string>();
  #family?: string;
  #errors = 0;
  #recent: string[] = [];
  #lastResult?: string;
  #resultCount = 0;

  prepare(name: string, args: unknown): PreparedAction {
    const data = asObj(args), command = asStr(data.command ?? data.cmd ?? data.script ?? data.input).trim();
    const action = trajectoryKey([name, args]), tool = trajectoryKey(name);
    const position = fieldKey(data, cursorFields);
    return {
      action, tool, position,
      search: /^(?:rg|grep)$/i.test(name) || standaloneSearch(command),
      polling: [name, asStr(data.action)].some(s => /(?:^|_)(?:poll|status|task_output|wait_for)(?:_|$)/i.test(s)),
      waiting: /^(?:sleep|wait|delay|kulo_wait)$/i.test(name) || /^sleep\s+[\d.]+[smhd]?$/i.test(command),
    };
  }

  isPreparedBlocked({ action }: PreparedAction) {
    return !!action && (this.#state.get(action)?.failures ?? 0) >= 12;
  }
  isBlocked(name: string, args: unknown) { return this.isPreparedBlocked(this.prepare(name, args)); }
  record(item: RunawayObservation) { return this.recordPrepared(this.prepare(item.name, item.args), item); }
  recordPrepared(input: PreparedAction, outcome: Outcome): string[] { return this.#observe(input, outcome); }

  #observe(input: PreparedAction, outcome: Outcome, batch?: Set<string>): string[] {
    const { action, tool, position, search, waiting, polling } = input;
    if (!tool || (action && batch?.has(action))) return [];
    const { row, text, progress, cursor } = outcomeView(outcome.result);
    const noMatch = search && (row.exitCode === 1 || row.exit_code === 1 || asObj(row.exitStatus).exitCode === 1 || /(?:exit(?:ed)?(?: with)?(?: code)?[=: ]+1\b|no matches found)/i.test(text));
    const denied = outcome.denied || row.status === "denied" || /user[ _-]?(?:denied|rejected|declined)|(?:denied|rejected) by (?:the )?user|用户(?:已|明确)?拒绝/i.test(text);
    if (outcome.controlledRetry || waiting || noMatch || denied) {
      if (action) this.#state.delete(action);
      this.#resetStreaks();
      return [];
    }
    const family = outcome.failed && !polling && !position && Object.entries(families).find(([, rx]) => rx.test(text))?.[0];
    const bucket = family ? tool + family : undefined;
    if (!action) {
      // No precise action is available. A run of independent timeouts can
      // still warrant a hint, but can never increment the circuit breaker.
      this.#recent = [];
      this.#resultCount = 0;
      return this.#observeFamily(bucket, batch);
    }
    const prev = this.#state.get(action);
    batch?.add(action);
    const result = trajectoryKey([tool, outcome.failed, outcome.result]);
    // A timestamp or request id changing beside an unchanged cursor is
    // not progress. Nor is cycling through a pair of previously read pages.
    const cursorKey = cursor && action + cursor;
    const seen = cursorKey && this.#observedCursors.has(cursorKey);
    if (cursorKey) this.#observedCursors.add(cursorKey);
    const changed = !!prev && (progress || prev.progress
      ? progress !== prev.progress && !seen
      : !polling && !outcome.failed && !!result && result !== prev.result);
    const repeats = changed ? 1 : (prev?.repeats ?? 0) + 1;
    const failures = outcome.failed && !changed ? (prev?.failures ?? 0) + 1 : 0;
    this.#state.set(action, { failures, progress, repeats, result });
    if (changed) { this.#resetStreaks(); return []; }
    // The action digest already includes every input cursor. New pages
    // cannot increase a prior page's counters, even for identical output.
    if (position && !prev) {
      this.#errors = this.#resultCount = 0;
      this.#recent = [...this.#recent.slice(-2), action];
      return [];
    }

    const signals: string[] = [];
    const signal = (name: string, count: number, threshold = 3, remind = true) => {
      if (count < threshold) return;
      signals.push(name);
      if (remind && count === threshold) this.#pending.add(name);
    };
    signals.push(...this.#observeFamily(bucket, batch));
    if (!result || !batch?.has(result)) {
      if (result) batch?.add(result);
      this.#resultCount = result && result === this.#lastResult ? this.#resultCount + 1 : 1;
      this.#lastResult = result;
      signal("exact_result_repeat", this.#resultCount, 3, false);
    }
    if (polling) signal("polling_repeat", repeats, 5);
    else {
      signal("exact_action_repeat", repeats);
      if (progress || failures || (result && result === prev?.result)) signal("unchanged_progress_repeat", repeats);
    }
    if (!batch && !polling) {
      const [a, b, c] = this.#recent;
      if (a && b && a === c && b === action && b !== a) signal("abab_action_cycle", 4, 4, failures === 2 && this.#state.get(a)?.failures === 2);
      this.#recent = [...this.#recent.slice(-2), action];
    }
    return signals;
  }

  #observeFamily(bucket: string | undefined, batch?: Set<string>) {
    if (bucket && batch?.has(bucket)) return [];
    if (bucket) batch?.add(bucket);
    this.#errors = bucket && bucket === this.#family ? this.#errors + 1 : 1;
    this.#family = bucket;
    if (this.#errors === 3) this.#pending.add("same_error_family");
    return this.#errors >= 3 ? ["same_error_family"] : [];
  }

  #resetStreaks() {
    this.#errors = this.#resultCount = 0;
    this.#recent = [];
  }

  recordBatchSubcallTrajectory(calls: readonly RunawayObservation[]) {
    const seen = new Set<string>(), signals = new Set<string>();
    for (const item of calls)
      for (const s of this.#observe(this.prepare(item.name, item.args), item, seen)) signals.add(s);
    return [...signals];
  }

  takeReminder() {
    if (!this.#pending.size) return;
    const signals = [...this.#pending].join(", ");
    this.#pending.clear();
    return `[KULO_RUNAWAY] ${signals}。工具调用未取得进展。请改换方案、请求协助或明确报告失败，勿将此提示写入长期记忆或用作完成依据。`;
  }
}
