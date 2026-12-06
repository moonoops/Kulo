import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { resolveCrossPlatformSpawn } from "./platform-process.js";

export interface ExternalAgentPipe {
  write(data: string): void; close(): void; exited: Promise<number>; cleanup?: () => Promise<boolean>;
}
export interface ExternalAgentPipeOptions {
  executable: string; args: string[]; cwd: string; env: Record<string, string>;
  isolated: boolean; readOnly: boolean; runtimePaths: string[]; bootstrap?: "gemini-api";
  onStdout: (data: Uint8Array) => void; onStderr: (data: Uint8Array) => void;
}
export type ExternalAgentPipeFactory = (o: ExternalAgentPipeOptions) => Promise<ExternalAgentPipe>;
export type RpcValue = Record<string, unknown>;
export interface RpcHandlers {
  request: (method: string, params: RpcValue, id: string | number) => Promise<unknown>;
  notification: (method: string, params: RpcValue) => void;
  failed: (error: Error) => void;
}
export type Pred = (v: unknown) => boolean;

export const FORBIDDEN = new Set(["__proto__", "constructor", "prototype"]);
export const CTRL_RE = /[\x00-\x1f\x7f]/;
export const PROXY_KEYS = "HTTP_PROXY HTTPS_PROXY ALL_PROXY NO_PROXY http_proxy https_proxy all_proxy no_proxy".split(" ");
export const isObj = (v: unknown): v is RpcValue => Boolean(v) && typeof v === "object" && !Array.isArray(v);
export const asObj = (v: unknown): RpcValue => (isObj(v) ? v : {});
export const asStr = (v: unknown): string => (typeof v === "string" ? v : "");
export const isSafeId = (v: unknown): v is string => typeof v === "string" && /^[a-zA-Z0-9:_.-]{1,200}$/.test(v) && !FORBIDDEN.has(v);
export const sha256 = (v: string | Buffer): string => createHash("sha256").update(v).digest("hex");
export const errMsg = (e: unknown, fb: string): string => (e instanceof Error ? e.message : fb);
export const errCode = (e: unknown): number | undefined => typeof (e as { code?: unknown } | null)?.code === "number" ? (e as { code: number }).code : undefined;
export const cleanupPipe = (p: ExternalAgentPipe): Promise<boolean> => p.cleanup?.() ?? p.exited.then(() => true, () => false);

export const V = {
  str: (max: number, min = 1): Pred => (v) => typeof v === "string" && v.length >= min && v.length <= max,
  optStr: (max = 8192): Pred => (v) => v === undefined || (typeof v === "string" && v.length > 0 && v.length <= max && !v.includes("\0")),
  clean: (max: number): Pred => (v) => typeof v === "string" && v.length > 0 && v.length <= max && !CTRL_RE.test(v),
  bool: ((v) => typeof v === "boolean") as Pred,
  optBool: ((v) => v === undefined || typeof v === "boolean") as Pred,
  fin: (min = -Infinity, max = Infinity, exclMin = false): Pred => (v) => typeof v === "number" && Number.isFinite(v) && (exclMin ? v > min : v >= min) && v <= max,
  int: (min: number, max = Number.MAX_SAFE_INTEGER): Pred => (v) => typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max,
  oneOf: (vals: readonly string[]): Pred => (v) => typeof v === "string" && vals.includes(v),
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
    const fin = () => { if (done) return; done = true; clearTimeout(t); sig?.removeEventListener("abort", fin); waiters.delete(wake); resolve(); };
    const wake = () => { if (!check || check()) fin(); };
    const t = setTimeout(fin, ms); t.unref();
    sig?.addEventListener("abort", fin, { once: true });
    waiters.add(wake);
    if (check?.()) fin();
  });
}

export interface BoundedProcessResult { code: number | null; stdout: string; stderr: string; output: string; overflow: boolean; }

export function runBoundedProcess(o: {
  executable: string; args: readonly string[]; env: NodeJS.ProcessEnv; timeoutMs?: number;
  maxBytes?: number; signal?: AbortSignal; ignoreStderr?: boolean; timeoutMessage?: string; abortMessage?: string;
}): Promise<BoundedProcessResult> {
  return new Promise((resolve, reject) => {
    const abortMsg = o.abortMessage ?? "Command aborted";
    if (o.signal?.aborted) return reject(new Error(abortMsg));
    const spec = resolveCrossPlatformSpawn(o.executable, o.args);
    const child = spawn(spec.command, spec.args, {
      env: o.env, stdio: ["ignore", "pipe", o.ignoreStderr ? "ignore" : "pipe"],
      windowsHide: true, ...(spec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
    const max = o.maxBytes ?? 64_000;
    let stdout = "", stderr = "", output = "", settled = false;
    const kill = () => { try { child.kill(); } catch { /* ignore */ } };
    const fin = (v: BoundedProcessResult | Error) => {
      if (settled) return; settled = true; clearTimeout(t); o.signal?.removeEventListener("abort", onAbort);
      if (v instanceof Error) reject(v); else resolve(v);
    };
    const onAbort = () => { kill(); fin(new Error(abortMsg)); };
    o.signal?.addEventListener("abort", onAbort, { once: true });
    const add = (isOut: boolean) => (d: Buffer) => {
      const s = d.toString("utf8");
      if (isOut) stdout += s; else stderr += s; output += s;
      if (output.length > max || stdout.length > max || stderr.length > max) { kill(); fin({ code: null, stdout, stderr, output, overflow: true }); }
    };
    child.stdout?.on("data", add(true)); child.stderr?.on("data", add(false));
    const t = setTimeout(() => { kill(); fin(new Error(o.timeoutMessage ?? "Command timed out")); }, o.timeoutMs ?? 10_000);
    t.unref();
    child.once("error", fin);
    child.once("exit", (code) => fin({ code, stdout, stderr, output, overflow: false }));
  });
}

export async function withRpcProbeSession<T>(
  o: { executable: string; args: string[]; cwd: string; runtimePaths: string[]; pipeFactory: ExternalAgentPipeFactory; timeoutMs: number; signal?: AbortSignal },
  run: (rpc: ExternalAgentRpc, rem: () => number) => Promise<T>,
): Promise<T> {
  const start = Date.now(), rem = () => Math.max(500, o.timeoutMs - (Date.now() - start));
  const rpc = new ExternalAgentRpc({ request: async () => { throw new Error("Quota probe rejects requests"); }, notification: () => {}, failed: () => {} });
  const pipe = await o.pipeFactory({
    executable: o.executable, args: o.args, cwd: o.cwd, env: {}, isolated: false, readOnly: true,
    runtimePaths: o.runtimePaths, onStdout: (d) => rpc.accept(d), onStderr: () => {},
  });
  rpc.attach(pipe);
  const onAbort = () => { try { rpc.close(); pipe.close(); } catch { /* ignore */ } };
  o.signal?.addEventListener("abort", onAbort, { once: true });
  try { return await run(rpc, rem); }
  finally {
    o.signal?.removeEventListener("abort", onAbort);
    try { rpc.close(); } catch { /* ignore */ }
    try { pipe.close(); } catch { /* ignore */ }
    await cleanupPipe(pipe).catch(() => false);
  }
}

/** One protocol connection; late responses never resolve requests from a replacement process. */
export class ExternalAgentRpc {
  #pipe?: ExternalAgentPipe; #buf = ""; #dec = new StringDecoder("utf8"); #nextId = 1; #closed = false;
  #pending = new Map<number, { resolve: (v: RpcValue) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  constructor(private readonly h: RpcHandlers) {}

  attach(pipe: ExternalAgentPipe): void {
    if (this.#pipe || this.#closed) { pipe.close(); throw new Error("RPC already attached or closed"); }
    this.#pipe = pipe;
    void pipe.exited.then((c) => this.#fail(new Error(`Agent exited (${c})`)), (e: unknown) => this.#fail(e instanceof Error ? e : new Error("Agent exited")));
  }

  accept(data: Uint8Array): void {
    if (this.#closed) return;
    this.#buf += this.#dec.write(Buffer.from(data));
    if (Buffer.byteLength(this.#buf) > 8 * 1024 * 1024) { this.#fail(new Error("Frame too large")); this.#pipe?.close(); return; }
    for (let nl = this.#buf.indexOf("\n"); nl >= 0; nl = this.#buf.indexOf("\n")) {
      const line = this.#buf.slice(0, nl).trim();
      this.#buf = this.#buf.slice(nl + 1);
      if (!line) continue;
      let msg: RpcValue;
      try { msg = JSON.parse(line) as RpcValue; } catch { this.#fail(new Error("Invalid JSON")); this.#pipe?.close(); return; }
      if (!isObj(msg)) { this.#fail(new Error("Invalid message")); return; }
      if (typeof msg.method === "string") {
        const params = asObj(msg.params);
        if (typeof msg.id === "number" || typeof msg.id === "string") {
          const id = msg.id;
          void this.h.request(msg.method, params, id).then(
            (r) => this.#send({ id, result: r ?? {} }),
            (e: unknown) => {
              const code = errCode(e) ?? -32603;
              const message = code === -32601 && e instanceof Error && e.message
                ? e.message.slice(0, 200) : "Client refused the agent request";
              this.#send({ id, error: { code, message } });
            },
          );
        } else this.h.notification(msg.method, params);
      } else if (typeof msg.id === "number") {
        const p = this.#pending.get(msg.id);
        if (!p) continue;
        this.#pending.delete(msg.id); clearTimeout(p.timer);
        if (msg.error) {
          const e = asObj(msg.error);
          const err = new Error(typeof e.message === "string" ? e.message.slice(0, 2000) : "RPC failed") as Error & { code?: number };
          if (typeof e.code === "number") err.code = e.code;
          p.reject(err);
        } else p.resolve(asObj(msg.result));
      }
    }
  }

  call(method: string, params: RpcValue, timeoutMs = 30_000): Promise<RpcValue> {
    if (!this.#pipe || this.#closed) return Promise.reject(new Error("RPC unavailable"));
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.#pending.delete(id); reject(new Error(`Timeout on ${method}`)); }, timeoutMs);
      timer.unref();
      this.#pending.set(id, { resolve, reject, timer });
      try { this.#send({ id, method, params }); } catch (e) { this.#pending.delete(id); clearTimeout(timer); reject(e); }
    });
  }

  notify(method: string, params: RpcValue): void {
    if (!this.#pipe || this.#closed) throw new Error("RPC unavailable");
    this.#send({ method, params });
  }

  close(): void { const p = this.#pipe; this.#fail(new Error("RPC closed"), false); p?.close(); }

  #send(frame: RpcValue): void { if (!this.#closed && this.#pipe) this.#pipe.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`); }

  #fail(error: Error, notify = true): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const p of this.#pending.values()) { clearTimeout(p.timer); p.reject(error); }
    this.#pending.clear();
    if (notify) this.h.failed(error);
  }
}
