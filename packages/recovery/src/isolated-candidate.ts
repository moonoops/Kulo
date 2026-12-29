import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { join } from "node:path";
import { sha256 } from "./manifest.js";

const SANDBOX = "/usr/bin/sandbox-exec";
export const ISOLATION = "macos-offline-v1" as const;
const MAX_SCRIPT = 64 * 1024, MAX_INPUT = 1024 * 1024, MAX_OUTPUT = 64 * 1024;

export interface IsolatedCandidateScope {
  readonly trialId: string;
  readonly scriptHash: string;
  readonly inputHash: string;
  readonly timeoutMs: number;
  readonly isolation: typeof ISOLATION;
}
export interface IsolatedCandidateRequest {
  trialId: string;
  /** Synchronous JS function body over one synthetic UTF-8 string named input. */
  script: string;
  input: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Provided by the trusted trial controller; must atomically consume the one-use decision. */
  authorize?: (scope: IsolatedCandidateScope) => Promise<boolean>;
  /** Optional final read of the already claimed permit, after the sandbox is live. */
  beforeDispatch?: () => boolean;
}
export type IsolatedCandidateResult =
  | { status: "completed"; isolation: typeof ISOLATION; output: string; elapsedMs: number }
  | { status: "timed_out" | "failed" | "refused"; elapsedMs: number }
  | { status: "denied" | "unavailable" | "cancelled" };

const validText = (s: string, max: number) => typeof s === "string" && s.length <= max &&
  Buffer.byteLength(s, "utf8") <= max && Buffer.from(s, "utf8").toString("utf8") === s;

function profile(dir: string): string {
  // The worker profile also permits a toolchain and selected system services.
  // This narrower runner has no build step, child processes, writable files or sockets.
  const path = JSON.stringify;
  return [
    "(version 1)", "(deny default)", '(import "dyld-support.sb")',
    "(deny process-fork)", "(deny process-info*)", "(allow process-info* (target self))",
    "(deny network*)", "(deny mach-lookup)", "(deny sysctl-write)", "(deny file-write*)",
    `(allow process-exec (literal ${path(join(dir, "node"))}))`,
    `(allow file-read* (literal ${path(join(dir, "node"))}) (subpath ${path(join(dir, "input"))})`,
    '  (literal "/dev/null") (literal "/dev/urandom"))',
    `(allow file-read-metadata (literal "/") (literal "/private") (literal "/private/tmp") (literal ${path(dir)}))`,
  ].join("\n");
}

// Only trusted code goes on the command line. The VM limits the input language.
// The actual security boundary is the OS policy, checked in the very same process.
const runner = String.raw`
const fs = require("node:fs");
const vm = require("node:vm");
const denied = (action) => {
  try { action(); return false; } catch (e) { return e.code === "EPERM" || e.code === "EACCES"; }
};
if (!denied(() => fs.readFileSync("./control")) ||
    !denied(() => fs.writeFileSync("./control-write", "unexpected")) ||
    !denied(() => fs.openSync("./input/data", "r+"))) process.exit(10);
if (fs.readFileSync("./input/data", "utf8") !== "allowed") process.exit(10);
process.stdout.write("isolated\n");
process.stdin.setEncoding("utf8");
let packet = "";
process.stdin.on("data", part => { packet += part; });
process.stdin.on("end", () => {
  try {
    const { input, script, timeoutMs } = JSON.parse(packet);
    const scope = Object.create(null);
    scope.input = input;
    const output = vm.runInNewContext('(() => { "use strict";\n' + script + '\n})()', scope, {
      contextCodeGeneration: { strings: false, wasm: false }, microtaskMode: "afterEvaluate", timeout: timeoutMs,
    });
    if (output === null) process.exitCode = 12;
    else if (typeof output !== "string" || Buffer.byteLength(output) > ${MAX_OUTPUT}) process.exitCode = 11;
    else process.stdout.write(JSON.stringify(output));
  } catch { process.exitCode = 11; }
});
`;

export const ISOLATION_HASH = sha256(JSON.stringify([
  ISOLATION, process.platform, process.arch, process.versions.node, profile("$private"), runner,
]));

export function isolatedScope(trialId: string, script: string, input: string, timeoutMs = 5_000) {
  if (typeof trialId !== "string" || !/^[a-zA-Z0-9_.:-]{1,160}$/.test(trialId) ||
      !validText(script, MAX_SCRIPT) || !script.trim() || !validText(input, MAX_INPUT) ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) return;
  return Object.freeze({ trialId, scriptHash: sha256(script), inputHash: sha256(input), timeoutMs, isolation: ISOLATION });
}

async function execute(
  dir: string, packet: string, timeoutMs: number, signal?: AbortSignal, beforeDispatch?: () => boolean,
): Promise<IsolatedCandidateResult> {
  if (signal?.aborted) return { status: "cancelled" };
  const child = spawn(SANDBOX, [
    "-p", profile(dir), join(dir, "node"), "--no-addons", "--max-old-space-size=64", "--permission",
    // These local paths also contain negative probes. Only kernel denials count as proof.
    "--allow-fs-read=" + dir, "--allow-fs-write=" + dir, "-e", runner,
  ], {
    cwd: dir, env: { HOME: dir, TMPDIR: dir, OPENSSL_CONF: "/dev/null" }, stdio: ["pipe", "pipe", "ignore"],
  });
  return new Promise(resolve => {
    let raw = "", stopped: "failed" | "cancelled" | "timed_out" | "unavailable" | undefined;
    const stop = (reason: NonNullable<typeof stopped>) => {
      if (stopped) return;
      stopped = reason;
      child.kill("SIGKILL");
    };
    const abort = () => stop("cancelled");
    let started = 0;
    let timer = setTimeout(() => stop("unavailable"), 5_000);
    signal?.addEventListener("abort", abort, { once: true });
    const proof = "isolated\n";
    let sent = false;
    child.stdin.on("error", () => stop("unavailable"));
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (part: string) => {
      if (raw.length + part.length > MAX_OUTPUT * 6 + 32) stop("failed");
      else raw += part;
      // No script or input reaches the child until its OS probes have all passed.
      if (!sent && !stopped && raw === proof) {
        try { if (beforeDispatch && beforeDispatch() !== true) return stop("cancelled"); }
        catch { return stop("unavailable"); }
        if (stopped || signal?.aborted) return stop("cancelled");
        sent = true;
        started = performance.now();
        clearTimeout(timer);
        timer = setTimeout(() => stop("timed_out"), timeoutMs);
        child.stdin.end(packet);
      }
    });
    child.stdout.on("error", () => stop("failed"));
    child.on("error", () => { stopped ??= "unavailable"; });
    child.once("close", code => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      const elapsedMs = Math.max(0, Math.round(performance.now() - started));
      if (stopped === "cancelled" || stopped === "unavailable") return resolve({ status: stopped });
      if (!sent || !raw.startsWith(proof)) return resolve({ status: "unavailable" });
      if (stopped) return resolve({ status: stopped, elapsedMs });
      if (code !== 0) return resolve({ status: code === 12 ? "refused" : "failed", elapsedMs });
      try {
        const output = JSON.parse(raw.slice(proof.length));
        if (validText(output, MAX_OUTPUT)) return resolve({ status: "completed", isolation: ISOLATION, elapsedMs, output });
      } catch { /* Reject unexpected output without logging the data. */ }
      resolve({ status: "failed", elapsedMs });
    });
  });
}

/** Offline synthetic tests only. No project, package, toolchain, service or credential access. */
export async function runIsolatedCandidate(request: IsolatedCandidateRequest): Promise<IsolatedCandidateResult> {
  const { trialId, script, input, signal, timeoutMs = 5_000, authorize, beforeDispatch } = request;
  if (signal?.aborted) return { status: "cancelled" };
  const scope = isolatedScope(trialId, script, input, timeoutMs);
  if (!scope || !authorize) return { status: "denied" };
  if (process.platform !== "darwin" || process.versions.electron) return { status: "unavailable" };
  try { await fsp.access(SANDBOX, fs.constants.X_OK); }
  catch { return { status: "unavailable" }; }
  try { if (await authorize(scope) !== true) return { status: "denied" }; }
  catch { return { status: "denied" }; }
  if (signal?.aborted) return { status: "cancelled" };

  let dir: string | undefined;
  let result: IsolatedCandidateResult;
  try {
    dir = await fsp.mkdtemp("/private/tmp/kulo-offline-");
    await fsp.copyFile(process.execPath, join(dir, "node"), fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
    await fsp.mkdir(join(dir, "input"), { mode: 0o700 });
    const flags = { mode: 0o400, flag: "wx" };
    await fsp.writeFile(join(dir, "control"), "synthetic", flags);
    await fsp.writeFile(join(dir, "input/data"), "allowed", flags);
    result = await execute(dir, JSON.stringify({ script, input, timeoutMs }), timeoutMs, signal, beforeDispatch);
  } catch { result = { status: "unavailable" }; }
  if (dir) {
    try { await fsp.rm(dir, { recursive: true, force: true, maxRetries: 2 }); }
    catch { return { status: "unavailable" }; }
  }
  return result;
}
