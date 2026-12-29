import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  HOST_ACTION_MAX_RESULT, classifyShellSafetyFloor, isHostActionRequest, redactSecrets, redactSensitiveText,
  type ExecutionTrustMode, type HostActionRequest, type HostActionResult, type HostActionStepResult,
  type HostPathCheck, type HostPortEntry, type HostProcessEntry,
} from "@kulo/protocol";
import { check, defined, hex, isSafePort, runCancellable } from "./computer-browser-host.js";
import {
  buildHostMaintenanceSandboxProfile, canonicalDefaultProtectedPaths, canonicalExecutionPath, protectAgentWrites,
  createMacSandboxCleanupCommand, defaultProtectedPaths, hasWorkerBasicOrFullIsolation, isApplicationPrivatePath,
  macSandboxCleanupAvailable, nativeProtectedPaths, workerExecutionPath, workerIsolationCapabilities, workerProxyEnvironment,
} from "./isolation.js";
import { createLinuxHostMaintenanceCommand, linuxSandboxAvailable } from "./isolation-linux.js";
import { cleanupWindowsSandboxCommand, createWindowsSandboxCommand } from "./isolation-windows.js";
import { ensurePrivateDir, isWithinCanonicalDir, removeReadonlyTreeSync, safeChmodSync } from "./platform-fs.js";
import { buildTrustedHostEnv } from "./trusted-execution.js";
import { cleanSupervisedExecution, processFingerprint, supervisedCommand } from "./worker-supervisor.js";

const execFileAsync = promisify(execFile);
const MAX_OUTPUT = 64 * 1024;
const PRIV_RE = [/(?:^|[;&|`(]\s*)(?:\/usr\/bin\/)?(?:sudo|doas|pkexec|su)(?:\s|$)/, /with\s+administrator\s+privileges/i] as const;
const sanitize = (s: string) => redactSensitiveText(redactSecrets(s));
const safe = (fn: () => void) => { try { fn(); } catch { /* best-effort */ } };

export function expandHostPath(raw: string, homeDir = os.homedir()): string {
  const t = raw.trim();
  return t === "~" ? homeDir : t.startsWith("~/") || t.startsWith("~\\") ? path.join(homeDir, t.slice(2)) : t;
}

export function validateHostMaintenanceCommands(commands: readonly string[], options?: { executionMode?: ExecutionTrustMode }): void {
  const trusted = options?.executionMode === "trusted";
  for (const cmd of commands) {
    check(classifyShellSafetyFloor(cmd).verdict !== "block", `已拦截高危系统命令："${cmd.slice(0, 120)}"`);
    check(trusted || !PRIV_RE.some((re) => re.test(cmd)), "本机运维不支持 sudo / 管理员提权，请在终端手动执行。");
  }
}

function resolveProtectedCanonical(extra: readonly string[], trusted = false): string[] {
  const out = new Set<string>(trusted ? [] : canonicalDefaultProtectedPaths());
  for (const e of nativeProtectedPaths(extra)) { try { out.add(canonicalExecutionPath(e)); } catch { /* unresolvable */ } }
  return [...out];
}

function isProtectedPath(candidate: string, protectedSet: readonly string[], trusted = false): boolean {
  let actual: string;
  try { actual = canonicalExecutionPath(candidate); } catch { return true; }
  const macData = process.platform === "darwin" && (actual === "/System/Volumes/Data" || actual.startsWith("/System/Volumes/Data/"));
  if (!trusted && (macData || isApplicationPrivatePath(actual))) return true;
  return protectedSet.some((b) => isWithinCanonicalDir(actual, b));
}

function collectPorts(plat: NodeJS.Platform, stdout: string, filter: string | undefined, limit: number): HostPortEntry[] {
  const needle = filter?.trim().toLowerCase(), out: HostPortEntry[] = [], seen = new Set<string>();
  const emit = (protocol: "tcp" | "udp", addr: string, rawPid?: number, rawProc?: string) => {
    const colon = addr.lastIndexOf(":");
    if (colon <= 0 || out.length >= limit) return;
    const localAddress = addr.slice(0, colon), port = Number(addr.slice(colon + 1));
    if (!isSafePort(port)) return;
    const pid = rawPid !== undefined && Number.isInteger(rawPid) ? rawPid : undefined;
    const key = `${protocol}|${localAddress}|${port}|${pid ?? ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    const processName = rawProc?.slice(0, 120);
    if (needle && !String(port).includes(needle) && !localAddress.toLowerCase().includes(needle)
      && !(processName ?? "").toLowerCase().includes(needle) && String(pid ?? "") !== needle) return;
    out.push({ protocol, localAddress, port, ...defined({ pid, processName }) });
  };
  let lPid: number | undefined, lProc: string | undefined;
  for (const raw of stdout.split(/\r?\n/)) {
    if (out.length >= limit) break;
    if (plat === "darwin") {
      if (!raw) continue;
      const t = raw[0], v = raw.slice(1);
      if (t === "p") { lPid = Number.isInteger(Number(v)) ? Number(v) : undefined; lProc = undefined; }
      else if (t === "c") lProc = v;
      else if (t === "n") emit("tcp", v, lPid, lProc);
      continue;
    }
    const line = raw.trim(), p = line.split(/\s+/);
    if (plat === "linux" && line && !line.startsWith("Netid") && !line.startsWith("State") && p.length >= 5) {
      const p0 = p[0]!.toLowerCase(), m = /users:\(\("([^"]+)",pid=(\d+)/.exec(line);
      emit(p0.startsWith("udp") ? "udp" : "tcp", p0.startsWith("tcp") || p0.startsWith("udp") ? p[4]! : p[3]!, m?.[2] ? Number(m[2]) : undefined, m?.[1]);
    } else if (plat === "win32" && p.length >= 5 && p[0] === "TCP" && p[3] === "LISTENING") emit("tcp", p[1]!, Number(p[4]));
  }
  return out;
}

const collector = (limit: number) => {
  const buf: Buffer[] = []; let n = 0, trunc = false;
  return {
    push(c: Buffer) {
      if (n >= limit) { trunc = true; return; }
      const s = c.subarray(0, limit - n); buf.push(s); n += s.byteLength;
      if (s.byteLength < c.byteLength) trunc = true;
    },
    text: () => Buffer.concat(buf).toString("utf8"), get truncated() { return trunc; },
  };
};

interface HostActionServiceOptions {
  controlRoot: string; getProtectedPaths: () => readonly string[]; getCoreProtectedPaths?: () => readonly string[];
  getExecutionTrustMode?: () => ExecutionTrustMode; getBlockedEnvNames?: () => Iterable<string>;
}

export class HostActionService {
  readonly #root: string;
  readonly #opts: HostActionServiceOptions;
  readonly #active = new Set<AbortController>();
  constructor(options: HostActionServiceOptions) { this.#root = path.resolve(options.controlRoot); this.#opts = options; }

  #mode(req: HostActionRequest): ExecutionTrustMode { return req.executionMode ?? this.#opts.getExecutionTrustMode?.() ?? "sandboxed"; }
  #protectedFor(mode: ExecutionTrustMode): readonly string[] {
    return [...(mode === "trusted" ? (this.#opts.getCoreProtectedPaths?.() ?? []) : this.#opts.getProtectedPaths()), this.#root];
  }
  async suspend(): Promise<void> { for (const c of this.#active) c.abort(); this.#active.clear(); }

  async execute(request: HostActionRequest, signal?: AbortSignal): Promise<HostActionResult> {
    check(isHostActionRequest(request), "Invalid host action request");
    const ctrl = new AbortController(), onAbort = () => ctrl.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) ctrl.abort();
    this.#active.add(ctrl);
    try { return request.kind === "inspect" ? await this.#inspect(request, ctrl.signal) : await this.#run(request, ctrl.signal); }
    finally { signal?.removeEventListener("abort", onAbort); this.#active.delete(ctrl); }
  }

  async #inspectProcesses(filter: string | undefined, limit: number, signal: AbortSignal): Promise<HostProcessEntry[]> {
    const needle = filter?.trim().toLowerCase(), entries: HostProcessEntry[] = [];
    const add = (pid: number, name: string, rawCmd: string, extra?: { ppid?: number; cpu?: string; mem?: string }) => {
      const n = name.slice(0, 120), command = sanitize(rawCmd).slice(0, 300);
      if (needle && !n.toLowerCase().includes(needle) && !command.toLowerCase().includes(needle) && String(pid) !== needle) return;
      entries.push({ pid, ...defined(extra ?? {}), name: n, command });
    };
    if (process.platform === "win32") {
      const psCmd = "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress";
      const { stdout } = await execFileAsync("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", psCmd], {
        timeout: 10_000, maxBuffer: 4 * 1024 * 1024, signal, windowsHide: true,
      });
      const parsed = JSON.parse(stdout || "[]") as unknown;
      for (const i of (Array.isArray(parsed) ? parsed : [parsed]) as Array<Record<string, unknown>>) {
        if (!i || typeof i.ProcessId !== "number") continue;
        add(i.ProcessId, String(i.Name ?? ""), String(i.CommandLine ?? i.Name ?? ""), { ppid: typeof i.ParentProcessId === "number" ? i.ParentProcessId : undefined });
        if (entries.length >= limit) break;
      }
      return entries;
    }
    const { stdout } = await execFileAsync(fs.existsSync("/bin/ps") ? "/bin/ps" : "ps", ["-axo", "pid=,ppid=,pcpu=,pmem=,args="], { timeout: 10_000, maxBuffer: 4 * 1024 * 1024, signal });
    for (const raw of stdout.split(/\r?\n/)) {
      const m = /^(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.+)$/.exec(raw.trim());
      if (!m) continue;
      const cmd = m[5]!.trim();
      add(Number(m[1]), path.basename(cmd.split(/\s+/, 1)[0] ?? cmd), cmd, { ppid: Number(m[2]), cpu: m[3]!, mem: m[4]! });
      if (entries.length >= limit) break;
    }
    return entries;
  }

  async #inspectPorts(filter: string | undefined, limit: number, signal: AbortSignal): Promise<HostPortEntry[]> {
    const plat = process.platform;
    const spec = plat === "darwin" ? ["/usr/sbin/lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-F", "pcn"]] as const
      : plat === "linux" ? ["ss", ["-tlnp"]] as const
      : plat === "win32" ? ["netstat.exe", ["-ano"]] as const : undefined;
    if (!spec) return [];
    try {
      const { stdout } = await execFileAsync(spec[0], spec[1], {
        timeout: 10_000, maxBuffer: 2 * 1024 * 1024, signal, ...(plat === "win32" ? { windowsHide: true } : {}),
      });
      return collectPorts(plat, stdout, filter, limit);
    } catch (err) {
      const out = plat === "darwin" ? (err as { stdout?: string })?.stdout : undefined;
      return typeof out === "string" && out.trim() ? collectPorts(plat, out, filter, limit) : [];
    }
  }

  #inspectPaths(rawPaths: readonly string[], protectedSet: readonly string[], trusted: boolean): HostPathCheck[] {
    const home = os.homedir();
    return rawPaths.map((raw): HostPathCheck => {
      const exp = expandHostPath(raw, home);
      if (!path.isAbsolute(exp)) return { path: raw, status: "error" };
      if (isProtectedPath(exp, protectedSet, trusted)) return { path: raw, status: "denied" };
      try {
        const st = fs.lstatSync(exp), resolved = canonicalExecutionPath(exp);
        if (isProtectedPath(resolved, protectedSet, trusted)) return { path: raw, status: "denied" };
        if (st.isSymbolicLink()) return { path: raw, resolvedPath: resolved, status: "symlink" };
        if (!st.isDirectory()) return { path: raw, resolvedPath: resolved, status: "file" };
        const rawEntries = fs.readdirSync(resolved);
        const visible = rawEntries.filter((n) => !isProtectedPath(path.join(resolved, n), protectedSet, trusted)).sort((a, b) => a.localeCompare(b));
        return {
          path: raw, resolvedPath: resolved, status: "directory", entries: visible.slice(0, 40),
          ...defined({ truncated: visible.length > 40 ? true : undefined, protectedEntriesOmitted: visible.length < rawEntries.length ? true : undefined }),
        };
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        return { path: raw, status: code === "ENOENT" || code === "ENOTDIR" ? "missing" : code === "EACCES" || code === "EPERM" ? "denied" : "error" };
      }
    });
  }

  async #inspect(req: Extract<HostActionRequest, { kind: "inspect" }>, signal: AbortSignal): Promise<HostActionResult> {
    const mode = this.#mode(req), trusted = mode === "trusted", limit = req.limit ?? (req.scope === "summary" ? 40 : 80);
    const protectedSet = resolveProtectedCanonical(this.#protectedFor(mode), trusted);
    const [processes, ports] = await Promise.all([
      req.scope === "processes" || req.scope === "summary" ? this.#inspectProcesses(req.filter, limit, signal) : Promise.resolve(undefined),
      req.scope === "ports" || req.scope === "summary" ? this.#inspectPorts(req.filter, limit, signal) : Promise.resolve(undefined),
    ]);
    const paths = req.paths?.length ? this.#inspectPaths(req.paths, protectedSet, trusted) : undefined;
    return {
      kind: "inspect", platform: process.platform, ok: true, homeDir: os.homedir(),
      hostname: os.hostname(), arch: process.arch, ...defined({ processes, ports, paths }),
    };
  }

  async #run(req: Extract<HostActionRequest, { kind: "run" }>, signal: AbortSignal): Promise<HostActionResult> {
    const mode = this.#mode(req), trusted = mode === "trusted", plat = process.platform;
    validateHostMaintenanceCommands(req.commands, { executionMode: mode });
    const modeProt = this.#protectedFor(mode);
    const protectedPaths = nativeProtectedPaths(trusted ? [...modeProt] : [...defaultProtectedPaths(), ...modeProt]);
    const home = os.homedir(), rawCwd = req.cwd ? expandHostPath(req.cwd, home) : home;
    check(path.isAbsolute(rawCwd), "工作目录必须为绝对路径。");
    check(!isProtectedPath(rawCwd, resolveProtectedCanonical(modeProt, trusted), trusted), "工作目录位于受保护路径内，已拒绝执行。");
    const cwd = canonicalExecutionPath(rawCwd);
    check(fs.existsSync(cwd) && fs.statSync(cwd).isDirectory(), `工作目录不存在：${rawCwd}`);
    if (!trusted) {
      const isolated = plat === "darwin" ? fs.existsSync("/usr/bin/sandbox-exec") && macSandboxCleanupAvailable()
        : plat === "linux" ? linuxSandboxAvailable()
        : plat === "win32" ? hasWorkerBasicOrFullIsolation(workerIsolationCapabilities()) : true;
      check(isolated, `当前 ${plat} 设备缺少原生沙箱隔离后端，拒绝无隔离执行。`);
    }
    const totalMs = req.timeoutMs ?? 120_000, deadline = Date.now() + totalMs, steps: HostActionStepResult[] = [];
    let stdout = "", stderr = "", truncated = false, exitCode = 0;
    const append = (cur: string, add: string) => {
      const next = `${cur}${cur ? "\n" : ""}${add}`;
      return Buffer.byteLength(next, "utf8") <= MAX_OUTPUT ? next : ((truncated = true), next.slice(0, MAX_OUTPUT));
    };
    for (const command of req.commands) {
      check(!signal.aborted, "本机运维操作已取消。");
      const rem = deadline - Date.now(); check(rem > 0, `本机运维超时（>${Math.round(totalMs / 1000)}s）。`);
      const step = await this.#runStep({ command, cwd, protectedPaths, trusted, timeoutMs: rem, signal });
      steps.push({ command, exitCode: step.exitCode }); exitCode = step.exitCode;
      if (step.stdout) stdout = append(stdout, `${req.commands.length > 1 ? `$ ${command}\n` : ""}${step.stdout}`);
      if (step.stderr) stderr = append(stderr, step.stderr);
      if (step.truncated) truncated = true;
      if (step.exitCode !== 0) break;
    }
    const rOut = sanitize(stdout), rErr = sanitize(stderr);
    const res: HostActionResult = {
      kind: "run", platform: plat, ok: exitCode === 0, exitCode, stdout: rOut, stderr: rErr, steps,
      ...defined({ truncated: truncated || undefined, error: exitCode !== 0 ? `命令退出码 ${exitCode}` : undefined }),
    };
    return JSON.stringify(res).length > HOST_ACTION_MAX_RESULT ? { ...res, stdout: rOut.slice(0, 48_000), stderr: rErr.slice(0, 24_000), truncated: true } : res;
  }

  #buildStep(p: { command: string; cwd: string; allProtected: readonly string[]; trusted: boolean; controlDir: string; sandboxTempDir?: string }) {
    const home = os.homedir(), tmp = os.tmpdir(), isWin = process.platform === "win32", sysRoot = process.env.SystemRoot ?? "C:\\Windows";
    const ps = path.win32.join(sysRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const psArgs = ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", p.command];
    if (p.trusted) {
      return {
        wrapped: supervisedCommand(protectAgentWrites(isWin ? [ps, ...psArgs] : ["/bin/bash", "-c", p.command], p.allProtected), p.controlDir, undefined, { childStdin: "null", windowsJobObject: isWin }),
        env: buildTrustedHostEnv({ sourceEnv: process.env, nonInteractiveSudo: true, blockedEnvNames: this.#opts.getBlockedEnvNames?.() }),
      };
    }
    const pathEnv = workerExecutionPath(p.allProtected), proxyEnv = workerProxyEnvironment();
    let wrapped: readonly string[], winCmd: readonly string[] | undefined;
    if (process.platform === "darwin") {
      const id = { marker: `kulo.worker.${hex(24)}`, negative: `kulo.unowned.${hex(24)}` };
      const profile = buildHostMaintenanceSandboxProfile({ protectedPaths: p.allProtected, sandboxIdentity: id });
      const inner = [
        "/usr/bin/env", "-i", `PATH=${pathEnv}`, `HOME=${home}`, `KULO_HOST_HOME=${home}`, `TMPDIR=${tmp}`,
        `USER=${os.userInfo().username}`, "LANG=en_US.UTF-8", "SHELL=/bin/bash", ...proxyEnv,
        "/usr/bin/sandbox-exec", "-p", profile, "/bin/bash", "-c", p.command,
      ];
      wrapped = supervisedCommand(inner, p.controlDir, createMacSandboxCleanupCommand(p.controlDir, id.marker, id.negative));
    } else if (process.platform === "linux") {
      wrapped = supervisedCommand(createLinuxHostMaintenanceCommand({
        cwd: p.cwd, controlDir: p.controlDir, protectedPaths: p.allProtected, pathEnv, proxyEnv, command: p.command,
      }), p.controlDir);
    } else {
      const iso = p.sandboxTempDir!;
      winCmd = createWindowsSandboxCommand({
        workspaceDir: p.cwd.toLowerCase() === home.toLowerCase() ? iso : p.cwd,
        temporaryDir: iso, executable: ps, protectedPaths: p.allProtected, port: 1, networkBackend: "basic",
      });
      wrapped = supervisedCommand([...winCmd, ...psArgs], p.controlDir);
    }
    const env: NodeJS.ProcessEnv = isWin ? {
      PATH: `${path.dirname(process.execPath)};${sysRoot}\\System32;${sysRoot}\\System32\\WindowsPowerShell\\v1.0`,
      USERPROFILE: home, HOME: home, KULO_HOST_HOME: home, SystemRoot: sysRoot,
      WINDIR: process.env.WINDIR ?? sysRoot, TEMP: tmp, TMP: tmp, ComSpec: process.env.ComSpec ?? "C:\\Windows\\System32\\cmd.exe",
    } : { PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin", HOME: home, TMPDIR: tmp, LANG: "en_US.UTF-8" };
    return { wrapped, env, winCmd };
  }

  async #runStep(p: { command: string; cwd: string; protectedPaths: readonly string[]; trusted: boolean; timeoutMs: number; signal: AbortSignal }): Promise<{ exitCode: number; stdout: string; stderr: string; truncated: boolean }> {
    ensurePrivateDir(this.#root);
    const controlDir = fs.realpathSync(fs.mkdtempSync(path.join(this.#root, "kulo-host-action-")));
    safeChmodSync(controlDir, 0o700);
    let sandboxTempDir: string | undefined, winCmd: readonly string[] | undefined;
    try {
      if (!p.trusted && process.platform === "win32") sandboxTempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "kulo-host-action-tmp-")));
      fs.writeFileSync(path.join(controlDir, "owner.json"), JSON.stringify({
        ownerPid: process.pid, ownerIdentity: processFingerprint(process.pid), workspaceDir: p.cwd, temporaryDir: sandboxTempDir ?? controlDir,
        cleanupModel: p.trusted ? (process.platform === "win32" ? "windows-job" : "process-group") : (process.platform === "darwin" ? "macos-seatbelt" : "os-container"),
      }), { mode: 0o600 });
      const spec = this.#buildStep({ command: p.command, cwd: p.cwd, allProtected: [...p.protectedPaths, controlDir], trusted: p.trusted, controlDir, sandboxTempDir });
      winCmd = spec.winCmd;
      return await runCancellable(p.timeoutMs, p.signal, (finish) => {
        const [exe, ...args] = spec.wrapped;
        const child = spawn(exe!, args, { cwd: p.cwd, stdio: ["pipe", "pipe", "pipe"], env: spec.env, windowsHide: true });
        const out = collector(MAX_OUTPUT), err = collector(MAX_OUTPUT);
        let timedOut = false;
        child.stdin?.on("error", () => {});
        const terminate = () => {
          safe(() => child.stdin?.end()); safe(() => child.kill("SIGTERM"));
          setTimeout(() => safe(() => child.kill("SIGKILL")), 500).unref();
        };
        child.stdout.on("data", (c: Buffer) => out.push(c));
        child.stderr.on("data", (c: Buffer) => err.push(c));
        child.once("error", (e) => finish(e));
        child.once("close", (code) => {
          if (timedOut) finish(new Error("本机运维命令执行超时。"));
          else if (p.signal.aborted) finish(new Error("本机运维操作已取消。"));
          else finish(undefined, { exitCode: code ?? 1, stdout: out.text(), stderr: err.text(), truncated: out.truncated || err.truncated });
        });
        return { onAbort: terminate, onTimeout: () => { timedOut = true; terminate(); }, cleanup: () => safe(() => child.stdin?.destroy()) };
      });
    } finally {
      const pending = await cleanSupervisedExecution(controlDir).catch(() => true);
      if (winCmd) safe(() => cleanupWindowsSandboxCommand(winCmd!));
      if (!pending) { if (sandboxTempDir) safe(() => removeReadonlyTreeSync(sandboxTempDir!)); removeReadonlyTreeSync(controlDir); }
    }
  }
}
