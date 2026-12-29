import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { TextDecoder } from "node:util";
import { isHealthInterruption, type CandidateHealthChallenge, type CandidateHealthObservation } from "./candidate-health.js";
import { HEALTH_DRIVER } from "./health-driver.js";
import { inside, isPlainDir, isPlainFile, sha256 } from "./manifest.js";

const SANDBOX = "/usr/bin/sandbox-exec";
const ISOLATION = "macos-health-probe-v1" as const;
const PROOF_BYTES = Buffer.from("isolated\n", "utf8");
const UTF8 = new TextDecoder("utf-8", { fatal: true });
const LIMITS = Object.freeze({
  startupTimeoutMs: 10_000, runTimeoutMs: 30_000, maxDriverBytes: 256 * 1024, maxChallengeBytes: 16 * 1024,
  maxStdoutBytes: 64 * 1024, maxHeapMb: 512, maxItems: 32, maxTextChars: 4_096, maxIdChars: 512,
});
const MAX_PACKET_BYTES = LIMITS.maxDriverBytes * 2 + LIMITS.maxChallengeBytes * 2 + 16 * 1024;
const NODE_FLAGS = Object.freeze(["--experimental-import-meta-resolve", `--max-old-space-size=${LIMITS.maxHeapMb}`]);

const TOP_KEYS: ReadonlySet<string> = new Set([
  "interruption", "inputs", "attempt", "continuation", "output", "history", "memory",
]);
const FORBIDDEN_ROOTS: ReadonlySet<string> = new Set([
  "/", "/private", "/private/tmp", "/private/var", "/private/var/folders", "/private/etc",
  "/etc", "/Users", "/System", "/Library", "/Applications", "/usr", "/bin", "/sbin", "/dev",
]);

export interface MacHealthProbeOptions {
  root: string;
  challenge: CandidateHealthChallenge;
  signal: AbortSignal;
  beforeDispatch: () => boolean | Promise<boolean>;
}

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const safeInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const validUtf8 = (v: unknown, max: number, allowEmpty = false): v is string =>
  typeof v === "string" && (allowEmpty || v.length > 0) && v.length <= max && !v.includes("\0") &&
  Buffer.byteLength(v, "utf8") <= max && Buffer.from(v, "utf8").toString("utf8") === v;
const validId = (v: unknown, max: number = LIMITS.maxIdChars): v is string => validUtf8(v, max, false) && !/[\x00-\x1f\x7f]/.test(v);
const isOptText = (v: unknown): v is string => validUtf8(v, LIMITS.maxTextChars, true);
function typedList<T>(v: unknown, check: (item: unknown) => item is T): readonly T[] | undefined {
  if (!Array.isArray(v) || v.length > LIMITS.maxItems) return undefined;
  const out: T[] = [];
  for (const item of v) { if (!check(item)) return undefined; out.push(item); }
  return Object.freeze(out);
}
function ancestors(target: string): string[] {
  const list: string[] = [];
  for (let cur = target; ; cur = dirname(cur)) {
    list.push(cur);
    if (dirname(cur) === cur) break;
  }
  return list.reverse();
}

function profile(dir: string, canonRoot: string): string {
  // Deny-by-default Seatbelt profile for isolated test-VM probes. Scratch is path-bounded here
  // and time-bounded by runTimeoutMs; byte-level disk quotas require a separate disk-limited VM
  // because Seatbelt has no directory quota and the parent never traverses untrusted scratch.
  const q = JSON.stringify;
  const meta = Array.from(new Set([...ancestors(dir), ...ancestors(canonRoot)]));
  return [
    "(version 1)", "(deny default)", '(import "dyld-support.sb")',
    "(deny process-fork)", "(deny process-info*)", "(allow process-info* (target self))",
    '(allow sysctl-read (sysctl-name "kern.ostype") (sysctl-name "kern.osrelease") (sysctl-name "kern.version") (sysctl-name "kern.hostname") (sysctl-name "hw.machine") (sysctl-name "kern.osversion"))',
    "(deny network*)", "(deny mach-lookup)", "(deny sysctl-write)", "(deny file-write*)",
    `(allow process-exec (literal ${q(join(dir, "node"))}))`,
    `(allow file-read* (literal ${q(join(dir, "node"))}) (literal ${q(join(dir, "runner.mjs"))})`,
    `  (subpath ${q(join(dir, "ro"))}) (subpath ${q(join(dir, "home"))})`,
    `  (subpath ${q(join(dir, "scratch"))}) (subpath ${q(canonRoot)})`,
    '  (literal "/dev/null") (literal "/dev/urandom") (literal "/dev/random"))',
    `(allow file-map-executable (literal ${q(join(dir, "node"))}) (subpath ${q(canonRoot)}))`,
    `(allow file-write* (subpath ${q(join(dir, "scratch"))}))`,
    '(allow file-write-data (literal "/dev/null"))',
    `(deny file-write* (subpath ${q(canonRoot)}))`,
    `(allow file-read-metadata ${meta.map(p => `(literal ${q(p)})`).join(" ")})`,
  ].join("\n");
}

// Fixed trusted ESM launcher written read-only into the private temp folder.
// Proves kernel denials in this exact process before accepting driver or challenge.
const RUNNER = String.raw`
import cp from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
const fail = (code = 10) => process.exit(code);
const isDenied = (e) => !!e && (e.code === "EPERM" || e.code === "EACCES");
const deniedSync = (fn) => { try { fn(); return false; } catch (e) { return isDenied(e); } };
const deniedRwOpen = (file) => {
  let fd;
  try { fd = fs.openSync(file, "r+"); return false; } catch (e) { return isDenied(e); }
  finally { if (fd !== undefined) { try { fs.closeSync(fd); } catch {} } }
};
const deniedFork = () => {
  try { return isDenied(cp.spawnSync(process.execPath, ["-e", ""], { stdio: "ignore", timeout: 1000 }).error); }
  catch (e) { return isDenied(e); }
};
const deniedNet = (start) => new Promise((resolve) => {
  let done = false, handle;
  const end = (ok) => { if (!done) { done = true; try { handle?.close?.(); handle?.destroy?.(); } catch {} resolve(ok); } };
  try { handle = start(end); } catch (e) { end(isDenied(e)); }
});
const scratch = process.cwd(), base = path.dirname(scratch), probe = path.join(scratch, ".kulo-probe");
if (
  !deniedSync(() => fs.readFileSync(path.join(base, "control"))) ||
  !deniedSync(() => fs.writeFileSync(path.join(base, "control-write"), "unexpected")) ||
  !deniedSync(() => fs.writeFileSync(path.join(base, "home", "probe"), "unexpected")) ||
  !deniedRwOpen(path.join(base, "ro", "data")) ||
  fs.readFileSync(path.join(base, "ro", "data"), "utf8") !== "allowed" ||
  !deniedFork() ||
  !(await deniedNet((end) => {
    const srv = net.createServer();
    srv.once("error", (e) => end(isDenied(e))).once("listening", () => end(false)).listen(0, "127.0.0.1");
    return srv;
  })) ||
  !(await deniedNet((end) => {
    const sock = net.createConnection({ host: "127.0.0.1", port: 1, family: 4 });
    return sock.once("error", (e) => end(isDenied(e))).once("connect", () => end(false));
  }))
) fail(10);
try {
  fs.writeFileSync(probe, "ok", { flag: "wx", mode: 0o600 });
  if (fs.readFileSync(probe, "utf8") !== "ok") fail(10);
  fs.unlinkSync(probe);
  if (fs.readdirSync(scratch).length !== 0) fail(10);
} catch { fail(10); }
const emit = process.stdout.write.bind(process.stdout), exit = process.exit.bind(process);
const stringify = JSON.stringify, byteLength = Buffer.byteLength.bind(Buffer);
const noopWrite = (_chunk, enc, cb) => { const fn = typeof enc === "function" ? enc : cb; fn?.(); return true; };
process.stdout.on("error", () => exit(11));
process.stdin.on("error", () => exit(11));
emit("isolated\n", "utf8");
const parts = [];
let total = 0;
for await (const chunk of process.stdin) {
  const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
  if ((total += buf.length) > ${MAX_PACKET_BYTES}) exit(11);
  parts.push(buf);
}
try {
  const packet = JSON.parse(Buffer.concat(parts, total).toString("utf8"));
  if (!packet || typeof packet !== "object") exit(11);
  const { driver, task, root } = packet;
  if (typeof driver !== "string" || typeof root !== "string" || !task || typeof task !== "object") exit(11);
  if (!deniedRwOpen(path.join(root, "package.json")) || !deniedRwOpen(path.join(root, "dist", "runtime.js"))) exit(10);
  process.stdout.write = noopWrite;
  process.stderr.write = noopWrite;
  const source = "export default async function (root, task) {\n" + driver + "\n}\n";
  const mod = await import("data:text/javascript;base64," + Buffer.from(source, "utf8").toString("base64"));
  const observation = await mod.default(root, Object.freeze(task));
  if (!observation || typeof observation !== "object" || Array.isArray(observation)) exit(11);
  const serialized = stringify(observation);
  if (typeof serialized !== "string" || byteLength(serialized, "utf8") > ${LIMITS.maxStdoutBytes}) exit(11);
  emit(serialized, "utf8", () => exit(0));
} catch { exit(11); }
`;

export const MAC_HEALTH_POLICY: string = sha256(JSON.stringify([
  ISOLATION, process.platform, process.arch, process.versions.node,
  NODE_FLAGS, profile("/private/tmp/$private", "/$root"), RUNNER, HEALTH_DRIVER, LIMITS,
]));

function sanitizeChallenge(raw: unknown): CandidateHealthChallenge | undefined {
  if (!isRecord(raw)) return undefined;
  const { requestId, toolCallId, input, reply, memoryTerm } = raw;
  if (
    !validId(requestId) || !validId(toolCallId) || !validUtf8(input, LIMITS.maxTextChars) ||
    !validUtf8(reply, LIMITS.maxTextChars) || !validUtf8(memoryTerm, LIMITS.maxTextChars)
  ) return undefined;
  const clean = Object.freeze({ requestId, toolCallId, input, reply, memoryTerm });
  return Buffer.byteLength(JSON.stringify(clean), "utf8") <= LIMITS.maxChallengeBytes ? clean : undefined;
}

function sanitizeObservation(raw: unknown): CandidateHealthObservation | undefined {
  if (!isRecord(raw)) return undefined;
  for (const key of Object.keys(raw)) if (!TOP_KEYS.has(key)) return undefined;
  const out: CandidateHealthObservation = {};
  if (raw.interruption !== undefined) {
    if (!isHealthInterruption(raw.interruption)) return undefined;
    out.interruption = raw.interruption;
  }
  if (raw.inputs !== undefined) {
    if (!Array.isArray(raw.inputs) || raw.inputs.length > LIMITS.maxItems) return undefined;
    const inputs: Array<{ id: number; requestId?: string; text: string }> = [];
    for (const item of raw.inputs) {
      if (!isRecord(item) || !safeInt(item.id) || !isOptText(item.text)) return undefined;
      if (item.requestId !== undefined && item.requestId !== null) {
        if (!validId(item.requestId)) return undefined;
        inputs.push(Object.freeze({ id: item.id, requestId: item.requestId, text: item.text }));
      } else inputs.push(Object.freeze({ id: item.id, text: item.text }));
    }
    out.inputs = Object.freeze(inputs);
  }
  if (raw.attempt !== undefined) {
    if (!isRecord(raw.attempt)) return undefined;
    const { status, toolCount, toolErrors } = raw.attempt;
    const publicationIds = typedList(raw.attempt.publicationIds, safeInt);
    if (!validId(status, 128) || !safeInt(toolCount) || !safeInt(toolErrors) || !publicationIds) return undefined;
    out.attempt = Object.freeze({ status, toolCount, toolErrors, publicationIds });
  }
  if (raw.continuation !== undefined) {
    if (!isRecord(raw.continuation) || !validId(raw.continuation.callId) || typeof raw.continuation.isError !== "boolean") return undefined;
    out.continuation = Object.freeze({ callId: raw.continuation.callId, isError: raw.continuation.isError });
  }
  if (raw.output !== undefined) {
    if (!isRecord(raw.output) || !safeInt(raw.output.id) || !isOptText(raw.output.text)) return undefined;
    out.output = Object.freeze({ id: raw.output.id, text: raw.output.text });
  }
  if (raw.history !== undefined) {
    if (!isRecord(raw.history)) return undefined;
    const history: { text?: string; deniedStatus?: number } = {};
    if (raw.history.text !== undefined) {
      if (!isOptText(raw.history.text)) return undefined;
      history.text = raw.history.text;
    }
    if (raw.history.deniedStatus !== undefined) {
      if (!safeInt(raw.history.deniedStatus) || raw.history.deniedStatus > 999) return undefined;
      history.deniedStatus = raw.history.deniedStatus;
    }
    out.history = Object.freeze(history);
  }
  if (raw.memory !== undefined) {
    if (!isRecord(raw.memory)) return undefined;
    const before = typedList(raw.memory.before, isOptText), after = typedList(raw.memory.after, isOptText);
    if (!before || !safeInt(raw.memory.removed) || !after) return undefined;
    out.memory = Object.freeze({ before, removed: raw.memory.removed, after });
  }
  return Object.freeze(out);
}

async function verifyCanonicalRoot(rawRoot: string): Promise<string | undefined> {
  if (!validUtf8(rawRoot, 4_096) || /[\x00-\x1f\x7f]/.test(rawRoot) || !isAbsolute(rawRoot)) return undefined;
  let canonRoot: string;
  try {
    if (!isPlainDir(await fsp.lstat(rawRoot))) return undefined;
    canonRoot = await fsp.realpath(rawRoot);
    if (!isAbsolute(canonRoot) || /[\x00-\x1f\x7f]/.test(canonRoot) || !isPlainDir(await fsp.lstat(canonRoot))) return undefined;
    for (const rel of ["package.json", join("dist", "runtime.js")]) {
      const target = join(canonRoot, rel);
      if (!isPlainFile(await fsp.lstat(target)) || !inside(canonRoot, await fsp.realpath(target))) return undefined;
    }
  } catch { return undefined; }
  if (FORBIDDEN_ROOTS.has(canonRoot) || inside(canonRoot, "/private/tmp")) return undefined;
  const canonHome = await fsp.realpath(os.homedir()).catch(() => undefined);
  if (canonHome && inside(canonRoot, canonHome)) return undefined;
  const canonTmp = await fsp.realpath(os.tmpdir()).catch(() => undefined);
  if (canonTmp && inside(canonRoot, canonTmp)) return undefined;
  return canonRoot;
}

function execute(
  dir: string, canonRoot: string, packet: string, signal: AbortSignal,
  beforeDispatch: () => boolean | Promise<boolean>,
): Promise<CandidateHealthObservation | undefined> {
  if (signal.aborted) return Promise.resolve(undefined);
  const scratchDir = join(dir, "scratch"), homeDir = join(dir, "home");
  // Do not pass --no-addons: packaged Hub needs Node's built-in / native SQLite support.
  const child = spawn(SANDBOX, [
    "-p", profile(dir, canonRoot), join(dir, "node"), ...NODE_FLAGS, join(dir, "runner.mjs"),
  ], {
    cwd: scratchDir,
    env: { HOME: homeDir, TMPDIR: scratchDir, SQLITE_TMPDIR: scratchDir, OPENSSL_CONF: "/dev/null", TZ: "UTC" },
    stdio: ["pipe", "pipe", "ignore"],
  });
  return new Promise(resolve => {
    const chunks: Buffer[] = [];
    let totalBytes = 0, phase: "boot" | "authorizing" | "running" = "boot", stopped = false, settled = false;
    let timer: NodeJS.Timeout | undefined;
    const settle = (value: CandidateHealthObservation | undefined) => {
      if (settled) return;
      settled = true;
      if (timer) { clearTimeout(timer); timer = undefined; }
      signal.removeEventListener("abort", stop);
      resolve(value);
    };
    const stop = () => {
      if (stopped) return;
      stopped = true;
      try { child.kill("SIGKILL"); } catch { /* process may already have exited */ }
    };
    const dispatch = (approved: unknown) => {
      if (approved !== true || stopped || signal.aborted || phase !== "authorizing") { stop(); return; }
      phase = "running";
      if (timer) clearTimeout(timer);
      timer = setTimeout(stop, LIMITS.runTimeoutMs);
      child.stdin.end(packet);
    };
    child.stdin.on("error", stop);
    child.stdout.on("error", stop);
    child.stdout.on("data", (part: Buffer | string) => {
      if (stopped) return;
      const buf = Buffer.isBuffer(part) ? part : Buffer.from(part);
      if ((totalBytes += buf.length) > PROOF_BYTES.length + LIMITS.maxStdoutBytes) { stop(); return; }
      chunks.push(buf);
      if (phase === "authorizing") { stop(); return; }
      if (phase === "boot") {
        if (totalBytes < PROOF_BYTES.length) return;
        const head = Buffer.concat(chunks, totalBytes);
        if (head.length !== PROOF_BYTES.length || !PROOF_BYTES.equals(head)) { stop(); return; }
        // Driver and challenge are withheld until OS controls are proven and beforeDispatch approves.
        phase = "authorizing";
        void (async () => { try { dispatch(await beforeDispatch()); } catch { stop(); } })();
      }
    });
    child.on("error", () => { stop(); settle(undefined); });
    child.once("close", (code, sig) => {
      const done = !stopped && !signal.aborted && phase === "running" && code === 0 && sig === null;
      stopped = true;
      if (!done) return settle(undefined);
      const all = Buffer.concat(chunks, totalBytes);
      if (all.length < PROOF_BYTES.length || !PROOF_BYTES.equals(all.subarray(0, PROOF_BYTES.length))) return settle(undefined);
      try { settle(sanitizeObservation(JSON.parse(UTF8.decode(all.subarray(PROOF_BYTES.length))))); }
      catch { settle(undefined); }
    });
    timer = setTimeout(stop, LIMITS.startupTimeoutMs);
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
  });
}

/** Isolated macOS-only compatibility probe for a pinned, operator-reviewed packaged Hub payload in a test VM. */
export async function runMacHealthProbe(opts: MacHealthProbeOptions): Promise<CandidateHealthObservation | undefined> {
  if (!opts || typeof opts !== "object" || typeof opts.beforeDispatch !== "function") return undefined;
  const { signal, beforeDispatch } = opts;
  if (
    !signal || typeof signal !== "object" || typeof signal.aborted !== "boolean" ||
    typeof signal.addEventListener !== "function" || typeof signal.removeEventListener !== "function" || signal.aborted
  ) return undefined;
  const task = sanitizeChallenge(opts.challenge);
  if (!task || typeof opts.root !== "string") return undefined;
  if (!validUtf8(HEALTH_DRIVER, LIMITS.maxDriverBytes) || !HEALTH_DRIVER.trim()) return undefined;
  if (process.platform !== "darwin" || process.versions.electron) return undefined;
  try { await fsp.access(SANDBOX, fs.constants.X_OK); } catch { return undefined; }
  const canonRoot = signal.aborted ? undefined : await verifyCanonicalRoot(opts.root);
  if (!canonRoot || signal.aborted) return undefined;

  let dir: string | undefined;
  let result: CandidateHealthObservation | undefined;
  try {
    dir = await fsp.mkdtemp("/private/tmp/kulo-health-");
    const canonDir = await fsp.realpath(dir);
    if (canonDir !== dir || !isPlainDir(await fsp.lstat(dir)) || inside(canonRoot, dir) || inside(dir, canonRoot)) return undefined;
    await fsp.copyFile(process.execPath, join(dir, "node"), fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
    await fsp.chmod(join(dir, "node"), 0o500);
    await fsp.writeFile(join(dir, "runner.mjs"), RUNNER, { mode: 0o400, flag: "wx" });
    await fsp.mkdir(join(dir, "ro"), { mode: 0o700 });
    await fsp.mkdir(join(dir, "home"), { mode: 0o700 });
    await fsp.mkdir(join(dir, "scratch"), { mode: 0o700 });
    await fsp.writeFile(join(dir, "control"), "synthetic", { mode: 0o600, flag: "wx" });
    await fsp.writeFile(join(dir, "ro", "data"), "allowed", { mode: 0o600, flag: "wx" });
    if (signal.aborted) return undefined;
    const packet = JSON.stringify({ driver: HEALTH_DRIVER, task, root: canonRoot });
    if (Buffer.byteLength(packet, "utf8") > MAX_PACKET_BYTES) return undefined;
    result = await execute(dir, canonRoot, packet, signal, beforeDispatch);
  } catch { result = undefined; }
  finally {
    if (dir) {
      try { await fsp.rm(dir, { recursive: true, force: true, maxRetries: 2 }); }
      catch { result = undefined; }
    }
  }
  return result;
}
