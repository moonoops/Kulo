import path from "node:path";
import os from "node:os";
import { isUtf8 } from "node:buffer";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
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
    executable, args, env: preserveWindowsCoreEnv({ HOME: os.homedir(), PATH: nativePath }), timeoutMs: 10_000, signal,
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
    let done = false;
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
      const s = d.toString("utf8");
      out[k] += s;
      out.output += s;
      if (out.output.length > max || out[k].length > max) fin({ code: null, ...out, overflow: true }, true);
    };
    child.stdout?.on("data", add("stdout"));
    child.stderr?.on("data", add("stderr"));
    const t = setTimeout(() => fin(new Error(o.timeoutMessage ?? "Command timed out"), true), o.timeoutMs ?? 10_000).unref();
    child.once("error", (e) => fin(e));
    child.once("exit", (code) => fin({ code, ...out, overflow: false }));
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
  call(method: string, params: RpcValue, ms = 30_000): Promise<RpcValue> {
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
