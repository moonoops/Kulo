import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFile, execFileSync } from "node:child_process";

export interface SupervisorEnvPolicy {
  mode: "trusted"; blockedEnvNames?: string[]; extraPath?: string; nonInteractiveSudo?: boolean;
  stripDesktopSsh?: boolean; realHome?: string; realTmpDir?: string;
}
export interface SupervisedCommandOptions {
  windowsVerbatimArguments?: boolean; childStdin?: "pipe" | "null"; envPolicy?: SupervisorEnvPolicy; windowsJobObject?: boolean;
}
interface ExecState {
  supervisorPid?: number; supervisorIdentity?: string; childPid?: number; childIdentity?: string; state: string; sandboxCleanup?: string[];
}
interface RecordedExecution {
  ownerPid: number; ownerIdentity?: string; workspaceDir: string; scratchDir?: string;
  projectId?: string; executionKey?: string; temporaryDir: string; cleanupModel?: string;
}

const WIN_JOB_RUNNER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../native/windows-job-runner.ps1");
const psExe = () => path.win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const readJson = <T>(file: string): T => JSON.parse(fs.readFileSync(file, "utf8")) as T;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
let cachedSelfFp: string | undefined, cachedSelfFpReady = false;

function handleLookupErr(err: unknown): undefined {
  const code = (err as NodeJS.ErrnoException).code;
  if (code && code !== "ENOENT" && code !== "ESRCH") throw err;
  if (typeof (err as { status?: number }).status === "number" || code) return undefined;
  throw err;
}

function signalProc(target: number, sig: NodeJS.Signals | 0): boolean {
  try { process.kill(target, sig); return true; }
  catch (err) { if ((err as NodeJS.ErrnoException).code === "ESRCH") return false; throw err; }
}

// macOS can deny even kill(-pgid, 0) while the final group members are exiting.
// Only ESRCH proves absence. After a denial, observe without sending another signal.
function signalExecution(target: number, sig: NodeJS.Signals | 0): boolean | undefined {
  try { return signalProc(target, sig); }
  catch (err) {
    if (process.platform === "darwin" && target < 0 && (err as NodeJS.ErrnoException).code === "EPERM") return undefined;
    throw err;
  }
}

async function pendingExit(target: number): Promise<boolean> {
  const gone = () => signalExecution(target, 0) === false;
  return !(await pollUntil(2_000, () => gone() ? true : undefined) ?? gone());
}

async function pollUntil<T>(ms: number, check: () => T | undefined): Promise<T | undefined> {
  const until = Date.now() + ms;
  for (let d = 15; Date.now() < until; d = Math.min(d * 2, 200)) {
    const res = check();
    if (res !== undefined) return res;
    await wait(Math.min(d, Math.max(1, until - Date.now())));
  }
  return undefined;
}

// ps formats lstart in its caller's time zone. Env and the standalone supervisor
// intentionally have different environments, so normalize only the ps invocation.
function darwinStart(pid: number, env: NodeJS.ProcessEnv, liveOnly: boolean): string | undefined {
  try {
    const row = execFileSync("/bin/ps", ["-p", String(pid), "-o", "stat=,lstart="], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env,
    }).trim().match(/^(\S+)\s+(.+)$/);
    return !row || (liveOnly && row[1]!.startsWith("Z")) ? undefined : row[2];
  } catch (err) { return handleLookupErr(err); }
}

function darwinFingerprint(pid: number, liveOnly = false): string | undefined {
  const start = darwinStart(pid, { TZ: "UTC", LC_ALL: "C" }, liveOnly);
  return start && `utc:${start}`;
}

export function processFingerprint(pid: number): string | undefined {
  if (pid === process.pid && cachedSelfFpReady) return cachedSelfFp;
  let value: string | undefined;
  try {
    const p = process.platform;
    if (p === "linux") { const s = fs.readFileSync(`/proc/${pid}/stat`, "utf8"); value = s.slice(s.lastIndexOf(")") + 2).split(/\s+/)[19]; }
    else if (p === "darwin") value = darwinFingerprint(pid);
    else if (p === "win32") {
      value = execFileSync(psExe(), ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
        `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().Ticks`],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5_000, windowsHide: true }).trim() || undefined;
    }
  } catch (err) { return handleLookupErr(err); }
  if (pid === process.pid) { cachedSelfFp = value; cachedSelfFpReady = true; }
  return value;
}

async function workerSupervisor(): Promise<void> {
  const [fs, os, cp, path] = await Promise.all([import("node:fs"), import("node:os"), import("node:child_process"), import("node:path")]);
  const [stateFile, encodedCmd, encodedCleanup, ...extraArgs] = process.argv.slice(1);
  if (!stateFile || !encodedCmd) process.exit(2);
  type Spec = { command: string[]; windowsVerbatimArguments?: boolean; childStdin?: "pipe" | "null"; windowsJobObject?: boolean; windowsJobScript?: string; envPolicy?: SupervisorEnvPolicy };
  const raw = JSON.parse(encodedCmd) as string[] | Spec, spec: Spec = Array.isArray(raw) ? { command: raw } : raw;
  const childStdin = spec.childStdin ?? "pipe", sandboxCleanup = JSON.parse(encodedCleanup ?? "[]") as string[];
  const win32 = process.platform === "win32", sysRoot = process.env.SystemRoot ?? "C:\\Windows";
  const ps = path.win32.join(sysRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const okEsrch = (fn: () => void) => { try { fn(); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e; } };
  const isGoneErr = (err: unknown) => {
    const c = (err as NodeJS.ErrnoException).code;
    return c === "ENOENT" || c === "ESRCH" || typeof (err as { status?: number }).status === "number";
  };

  let spawnEnv: NodeJS.ProcessEnv | undefined;
  if (spec.envPolicy?.mode === "trusted") {
    const p = spec.envPolicy, env: NodeJS.ProcessEnv = {};
    const blocked = new Set((p.blockedEnvNames ?? []).map((n) => n.trim().toUpperCase()).filter(Boolean));
    const setV = (k: string, v: string) => {
      if (win32) for (const e of Object.keys(env)) if (e.toUpperCase() === k.toUpperCase() && e !== k) delete env[e];
      env[k] = v;
    };
    const getV = (k: string) => win32 ? Object.entries(env).find(([ek, v]) => ek.toUpperCase() === k.toUpperCase() && v !== undefined)?.[1] : env[k];
    const stripSsh = Boolean(p.stripDesktopSsh || process.env.KULO_DESKTOP_DATA_DIR);
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !(stripSsh && /^(?:SSH_CLIENT|SSH_CONNECTION|SSH_TTY)$/i.test(k))) setV(k, v);
    const home = p.realHome || getV("HOME") || os.homedir(), tmp = p.realTmpDir || getV("TMPDIR") || os.tmpdir();
    setV("HOME", home); setV("KULO_HOST_HOME", home); setV("TMPDIR", tmp);
    if (!getV("LANG")) setV("LANG", "en_US.UTF-8");
    if (p.extraPath) setV(win32 ? "Path" : "PATH", p.extraPath);
    if (!win32) {
      env.SHELL ||= fs.existsSync("/bin/zsh") ? "/bin/zsh" : "/bin/bash";
      if (!env.USER) { try { env.USER = os.userInfo().username; } catch { /* ignore */ } }
      if (p.nonInteractiveSudo) env.SUDO_ASKPASS ||= "/usr/bin/false";
    } else { if (!getV("TEMP")) setV("TEMP", tmp); if (!getV("TMP")) setV("TMP", tmp); }
    for (const k of Object.keys(env)) {
      if (/^KULO_.*(?:TOKEN|SECRET|KEY|PASSWORD|PASSWD|CREDENTIAL|PEER.*CONFIG)/i.test(k) || blocked.has(k.toUpperCase())) delete env[k];
    }
    spawnEnv = env;
  }

  let bin = spec.command[0]!, args = [...spec.command.slice(1), ...extraArgs];
  if (win32 && !sandboxCleanup.length && spec.windowsJobObject && spec.windowsJobScript && fs.existsSync(spec.windowsJobScript)) {
    args = ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", spec.windowsJobScript, bin, ...args];
    bin = ps;
  }
  const fp = (pid: number) => {
    if (process.platform === "linux") { const s = fs.readFileSync(`/proc/${pid}/stat`, "utf8"); return s.slice(s.lastIndexOf(")") + 2).split(/\s+/)[19]; }
    if (process.platform === "darwin") {
      const start = cp.execFileSync("/bin/ps", ["-p", String(pid), "-o", "lstart="], {
        encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: { TZ: "UTC", LC_ALL: "C" },
      }).trim();
      return start && `utc:${start}`;
    }
    return cp.execFileSync(ps, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
      `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().Ticks`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true }).trim();
  };
  const identity = fp(process.pid);
  let childIdentity: string | undefined, cleanupFailure: { exitCode: number | null; signal: string | null; stderr: string } | undefined;
  const store = (state: string, childPid?: number) => {
    const tmp = `${stateFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({
      supervisorPid: process.pid, supervisorIdentity: identity, childPid, childIdentity, state,
      ...(sandboxCleanup.length ? { sandboxCleanup } : {}), ...(cleanupFailure ? { cleanupFailure } : {}),
    }), { mode: 0o600 });
    fs.renameSync(tmp, stateFile);
  };
  store("starting");
  const child = cp.spawn(bin, args, {
    stdio: [childStdin === "null" ? "ignore" : "pipe", "pipe", "pipe"], detached: !win32, windowsHide: true,
    ...(spawnEnv ? { env: spawnEnv } : {}), ...(spec.windowsVerbatimArguments && !(win32 && spec.windowsJobObject) ? { windowsVerbatimArguments: true } : {}),
  });
  let stopping = false, exited = false, groupDenied = false;
  // This supervisor runs standalone. A denied group signal must still lead to
  // a final read-only check and a durable stopped or cleanup_pending receipt.
  const signalGroup = (kind: NodeJS.Signals | 0) => {
    if (groupDenied && kind !== 0) return true;
    try { process.kill(-child.pid!, kind); return true; }
    catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ESRCH") return false;
      if (process.platform === "darwin" && code === "EPERM") { groupDenied = true; return true; }
      throw err;
    }
  };
  const signal = (kind: NodeJS.Signals) => {
    if (!child.pid) return;
    if (sandboxCleanup.length) {
      if (child.exitCode === null && child.signalCode === null && childIdentity) {
        try { if (fp(child.pid) === childIdentity) child.kill(kind); } catch (err) { if (!isGoneErr(err)) throw err; }
      }
      return;
    }
    if (win32) {
      try { cp.spawnSync(path.win32.join(sysRoot, "System32", "taskkill.exe"), ["/F", "/T", "/PID", String(child.pid)], { stdio: "ignore", timeout: 2_000, windowsHide: true }); } catch { /* ignore */ }
      okEsrch(() => { child.kill(kind); });
      return;
    }
    signalGroup(kind);
  };
  const destroyIo = () => { try { child.stdin?.destroy(); } catch { /* ignore */ } try { child.stdout?.destroy(); } catch { /* ignore */ } try { child.stderr?.destroy(); } catch { /* ignore */ } };
  const stop = () => { if (stopping || exited) return; stopping = true; signal("SIGTERM"); setTimeout(() => { if (!exited) signal("SIGKILL"); destroyIo(); }, 500).unref(); };
  for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, stop);
  process.stdin.on("end", stop); process.stdin.on("error", stop); process.stdout.on("error", stop);
  if (childStdin === "null") { process.stdin.on("data", () => {}); process.stdin.resume(); }
  child.once("exit", () => { setTimeout(() => { if (!exited) destroyIo(); }, 300).unref(); });
  child.once("spawn", async () => {
    if (child.pid) try { childIdentity = fp(child.pid); } catch (err) { if (!isGoneErr(err)) throw err; }
    if (sandboxCleanup.length && child.pid) {
      let verified = false;
      for (const until = Date.now() + 10_000; Date.now() < until && !exited && !stopping;) {
        const res = cp.spawnSync(sandboxCleanup[0]!, ["--verify", String(child.pid), ...sandboxCleanup.slice(2)], { timeout: 3_000, stdio: "ignore" });
        if (!res.error && res.status === 0) { verified = true; break; }
        if ((res.error as NodeJS.ErrnoException | undefined)?.code !== "ETIMEDOUT" && (res.error || res.status !== 1)) break;
        await sleep(15);
      }
      if (!verified) { store("cleanup_pending", child.pid); stop(); return; }
    }
    store("running", child.pid);
    if (childStdin !== "null" && child.stdin) process.stdin.pipe(child.stdin);
  });
  child.stdin?.on("error", stop); child.stdout?.pipe(process.stdout); child.stderr?.pipe(process.stderr);
  child.once("error", () => { store("stopped", child.pid); process.exit(1); });
  child.once("close", async (code) => {
    if (exited) return;
    exited = true; signal("SIGKILL");
    let pending = false;
    if (!win32 && child.pid && !sandboxCleanup.length) {
      pending = true;
      for (const until = Date.now() + 1_500; Date.now() < until;) {
        if (!signalGroup(0)) { pending = false; break; }
        await sleep(30);
      }
    }
    if (sandboxCleanup.length) {
      const res = cp.spawnSync(sandboxCleanup[0]!, sandboxCleanup.slice(1), { timeout: 7_000, encoding: "utf8", stdio: ["ignore", "ignore", "pipe"] });
      if (res.error || res.status !== 0) { cleanupFailure = { exitCode: res.status, signal: res.signal, stderr: String(res.stderr ?? "").slice(0, 2000) }; pending = true; }
    }
    store(pending ? "cleanup_pending" : "stopped", child.pid);
    process.exit(code ?? 1);
  });
}

export function supervisedCommand(
  command: readonly string[], controlDir: string, sandboxCleanup?: readonly string[], opts?: SupervisedCommandOptions,
): readonly string[] {
  const extended = Boolean(opts?.windowsVerbatimArguments || opts?.childStdin === "null" || opts?.envPolicy || opts?.windowsJobObject);
  const payload = extended ? {
    command: [...command], ...(opts?.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    ...(opts?.childStdin ? { childStdin: opts.childStdin } : {}), ...(opts?.envPolicy ? { envPolicy: opts.envPolicy } : {}),
    ...(opts?.windowsJobObject ? { windowsJobObject: true, windowsJobScript: WIN_JOB_RUNNER } : {}),
  } : command;
  return [process.execPath, "--input-type=module", "-e", standaloneFunctionSource(workerSupervisor),
    path.join(controlDir, "execution.json"), JSON.stringify(payload), JSON.stringify(sandboxCleanup ?? [])];
}

export const standaloneFunctionSource = (body: () => Promise<void>): string =>
  `const __name = (value) => value; const __vite_ssr_dynamic_import__ = (specifier) => import(specifier); (${body.toString()})()`;

function matchesIdentity(pid: number, expected: string | undefined, liveOnly = false): boolean {
  if (!expected || typeof expected !== "string") return false;
  if (process.platform !== "darwin") return processFingerprint(pid) === expected;
  if (expected.startsWith("utc:")) return (liveOnly ? darwinFingerprint(pid, true) : processFingerprint(pid)) === expected;
  // Untagged receipts were written with either the isolated worker's host
  // defaults or the original Env's locale. Never reinterpret tagged identities.
  if (darwinStart(pid, { LANG: "en_US.UTF-8" }, liveOnly) === expected) return true;
  const { TZ, LANG, LC_TIME, LC_ALL } = process.env;
  return darwinStart(pid, { TZ, LANG, LC_TIME, LC_ALL }, liveOnly) === expected;
}

const sameOwner = (pid: number, id?: string) => !id || matchesIdentity(pid, id);

export async function cleanSupervisedExecution(controlDir: string): Promise<boolean> {
  const stateFile = path.join(controlDir, "execution.json");
  if (!fs.existsSync(stateFile)) return false;
  let state = readJson<ExecState>(stateFile);
  const win32 = process.platform === "win32";
  const pollStopped = (earlyFalse: () => boolean, returnPending: boolean, fallback: () => boolean) =>
    pollUntil(2_500, () => {
      if (earlyFalse() || !fs.existsSync(stateFile)) return false;
      state = readJson<ExecState>(stateFile);
      return state.state === "stopped" ? false : returnPending && state.state === "cleanup_pending" ? true : undefined;
    }).then((r) => r ?? fallback());

  if (state.sandboxCleanup) {
    const c = state.sandboxCleanup;
    if (c.length !== 4 || c[0] !== path.join(fs.realpathSync(controlDir), "macos-worker-cleanup") ||
        c[1] !== "--cleanup" || c.some((v) => typeof v !== "string")) throw new Error("Invalid sandbox cleanup receipt");
    const supActive = () => Boolean(state.supervisorPid && matchesIdentity(state.supervisorPid, state.supervisorIdentity, true));
    if (supActive()) signalProc(state.supervisorPid!, "SIGTERM");
    if (!fs.existsSync(c[0]!)) return true;
    const failed = await new Promise<boolean>((resolve, reject) => {
      const child = execFile(c[0]!, c.slice(1), { timeout: 7_000 }, (err, _o, stderr) => {
        if (err && fs.existsSync(controlDir)) {
          try { fs.writeFileSync(path.join(controlDir, "cleanup-error.json"), JSON.stringify({ code: err.code, signal: (err as { signal?: string }).signal, stderr: stderr.slice(0, 2000) }), { mode: 0o600 }); }
          catch (we) { reject(we); return; }
        }
        if (err && typeof (err as { code?: unknown }).code !== "number" && !(err as { killed?: boolean }).killed) reject(err);
        else resolve(Boolean(err));
      });
      child.stdin?.end();
    });
    return failed ? true : pollStopped(() => !supActive(), false, supActive);
  }

  if (state.state === "stopped") return false;
  if (state.state === "cleanup_pending" && !win32 && state.childPid && Number.isSafeInteger(state.childPid) && state.childPid > 0) {
    const present = signalExecution(-state.childPid, 0);
    if (present === false) return false;
    if (present === undefined) return pendingExit(-state.childPid);
  }
  if (state.supervisorPid && Number.isSafeInteger(state.supervisorPid) && state.supervisorPid > 0) {
    if (!matchesIdentity(state.supervisorPid, state.supervisorIdentity)) {
      if (!state.childPid || !Number.isSafeInteger(state.childPid) || state.childPid < 1) return true;
      const target = win32 ? state.childPid : -state.childPid;
      for (const sig of ["SIGTERM", "SIGKILL"] as const) {
        const present = signalExecution(target, 0);
        if (present === false) return false;
        if (present === undefined) break;
        if (!state.childIdentity) return true;
        const actual = processFingerprint(state.childPid);
        if (!win32 && !actual) break; // The leader exited. Only observe the remaining group.
        if (!actual || (actual !== state.childIdentity && !matchesIdentity(state.childPid, state.childIdentity))) return true;
        if (!signalExecution(target, sig)) break;
        if (sig === "SIGTERM") await wait(500);
      }
      return pendingExit(target);
    }
    signalProc(state.supervisorPid, "SIGTERM");
    const first = await pollUntil(800, () => {
      if (!fs.existsSync(stateFile)) return false;
      state = readJson<ExecState>(stateFile);
      return state.state === "stopped" ? false : state.state === "cleanup_pending" ? true : undefined;
    });
    if (first !== undefined) return first;
    if (matchesIdentity(state.supervisorPid, state.supervisorIdentity)) signalProc(state.supervisorPid, "SIGKILL");
    if (!win32 && state.childPid && Number.isSafeInteger(state.childPid) && state.childPid > 0 && sameOwner(state.childPid, state.childIdentity)) {
      signalProc(-state.childPid, "SIGKILL");
    }
    return (await pollUntil(800, () => {
      const supGone = !signalProc(state.supervisorPid!, 0);
      const childGone = win32 || !state.childPid || !signalProc(-state.childPid, 0);
      return supGone && childGone ? false : undefined;
    })) ?? true;
  }
  return pollStopped(() => false, true, () => true);
}

function recordedExecutions(controlRoot: string): Array<{ directory: string; scope: RecordedExecution }> {
  if (!fs.existsSync(controlRoot)) return [];
  const records: Array<{ directory: string; scope: RecordedExecution }> = [];
  for (const e of fs.readdirSync(controlRoot, { withFileTypes: true })) {
    if (!e.isDirectory() || (!e.name.startsWith("kulo-worker-control-") && !e.name.startsWith("kulo-host-action-"))) continue;
    const directory = path.join(controlRoot, e.name), owner = path.join(directory, "owner.json");
    if (!fs.existsSync(owner)) continue;
    const scope = readJson<RecordedExecution>(owner);
    if (!Number.isSafeInteger(scope.ownerPid) || scope.ownerPid < 1 || !path.isAbsolute(scope.workspaceDir) || !path.isAbsolute(scope.temporaryDir)) {
      throw new Error("Invalid Worker execution receipt");
    }
    records.push({ directory, scope });
  }
  return records;
}

export function hasOrphanedExecution(controlRoot: string, workspaceDir: string): boolean {
  return recordedExecutions(controlRoot).some(({ directory, scope }) => {
    if (scope.workspaceDir !== workspaceDir) return false;
    if (scope.ownerPid !== process.pid || !sameOwner(process.pid, scope.ownerIdentity)) return true;
    const f = path.join(directory, "execution.json");
    return fs.existsSync(f) && readJson<ExecState>(f).state === "cleanup_pending";
  });
}

export async function cleanupRecordedExecutions(
  controlRoot: string,
  select?: { workspaceDir?: string; scratchDir?: string; projectId?: string; executionKey?: string; excludeDirectories?: ReadonlySet<string>; includeHostActions?: boolean },
): Promise<boolean> {
  let pending = false;
  for (const { directory, scope } of recordedExecutions(controlRoot)) {
    if ((select && !select.includeHostActions && path.basename(directory).startsWith("kulo-host-action-")) ||
        select?.excludeDirectories?.has(directory) || (select?.workspaceDir !== undefined && scope.workspaceDir !== select.workspaceDir) ||
        (select && "scratchDir" in select && scope.scratchDir !== select.scratchDir) ||
        (select?.projectId !== undefined && scope.projectId !== select.projectId) ||
        (select?.executionKey !== undefined && scope.executionKey !== undefined && scope.executionKey !== select.executionKey)) continue;
    const owned = scope.ownerPid === process.pid && sameOwner(process.pid, scope.ownerIdentity);
    if (owned && (!select || (select.executionKey !== undefined && scope.executionKey !== select.executionKey))) continue;
    if (!owned && signalProc(scope.ownerPid, 0) && sameOwner(scope.ownerPid, scope.ownerIdentity)) { pending = true; continue; }
    const execFile = path.join(directory, "execution.json");
    if (process.platform === "darwin" && scope.cleanupModel !== "process-group" && fs.existsSync(execFile) && !readJson<ExecState>(execFile).sandboxCleanup) { pending = true; continue; }
    if (await cleanSupervisedExecution(directory)) { pending = true; continue; }
    if (path.basename(scope.temporaryDir).startsWith("kulo-worker-") && !scope.workspaceDir.startsWith(`${scope.temporaryDir}${path.sep}`) && scope.workspaceDir !== scope.temporaryDir) {
      fs.rmSync(scope.temporaryDir, { recursive: true, force: true });
    }
    fs.rmSync(directory, { recursive: true, force: true });
  }
  return pending;
}
