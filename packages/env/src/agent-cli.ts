import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

export interface AgentCliInvocation {
  tool: "agent-browser" | "agent-desktop"; args: readonly string[]; cwd: string;
  input?: string; signal?: AbortSignal; timeoutMs?: number; env?: NodeJS.ProcessEnv;
}
export type AgentCliRunner = (invocation: AgentCliInvocation) => Promise<unknown>;
export class AgentCliError extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = "AgentCliError"; }
}

const MAX_OUTPUT = 1024 * 1024, require = createRequire(import.meta.url);
const cliErr = (code: string, msg: string) => new AgentCliError(code, msg);

function resolveCliCommand(inv: AgentCliInvocation): { executable: string; args: string[] } {
  const envVar = inv.tool === "agent-browser" ? "KULO_AGENT_BROWSER_PATH" : "KULO_AGENT_DESKTOP_PATH";
  const override = inv.env?.[envVar] ?? process.env[envVar];
  let executable: string;
  if (override) {
    if (!path.isAbsolute(override)) throw cliErr("CLI_CONFIGURATION", `${envVar} must be an absolute executable path`);
    executable = override;
  } else {
    let manifest: string;
    try { manifest = require.resolve(`${inv.tool}/package.json`); }
    catch { throw cliErr("CLI_NOT_INSTALLED", `${inv.tool} is not installed on this Env`); }
    const pkgDir = path.dirname(manifest);
    const meta = JSON.parse(fs.readFileSync(manifest, "utf8")) as { bin?: string | Record<string, string> };
    const entry = typeof meta.bin === "string" ? meta.bin : meta.bin?.[inv.tool];
    if (!entry) throw cliErr("CLI_CONFIGURATION", `${inv.tool} has no executable entry`);
    executable = path.resolve(pkgDir, entry);
    const rel = path.relative(pkgDir, executable);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) throw cliErr("CLI_CONFIGURATION", `${inv.tool} has an invalid executable entry`);
  }
  let header: string;
  try {
    const fd = fs.openSync(executable, "r");
    try { const buf = Buffer.alloc(128); header = buf.subarray(0, fs.readSync(fd, buf, 0, 128, 0)).toString("utf8"); }
    finally { fs.closeSync(fd); }
  } catch { throw cliErr("CLI_NOT_INSTALLED", `${inv.tool} executable is unavailable on this Env`); }
  const isNode = /^#![^\n]*\bnode(?:\s|$)/.test(header) || (!header.startsWith("MZ") && /\.(?:c?js|mjs)$/.test(executable) && !header.includes("\0"));
  return isNode ? { executable: process.execPath, args: [executable, ...inv.args] } : { executable, args: [...inv.args] };
}

function killCli(child: ChildProcess): void {
  if (!child.pid) return;
  if (process.platform === "win32") {
    const root = process.env.SystemRoot ?? process.env.windir;
    spawn(root ? path.join(root, "System32", "taskkill.exe") : "taskkill.exe", ["/pid", String(child.pid), "/T", "/F"], {
      shell: false, windowsHide: true, stdio: "ignore",
    }).on("error", () => child.kill());
  } else { try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); } }
}

export async function runAgentCli(inv: AgentCliInvocation): Promise<unknown> {
  if (inv.signal?.aborted) throw cliErr("CLI_ABORTED", `${inv.tool} operation was cancelled`);
  const timeoutMs = inv.timeoutMs ?? 30_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 180_000) throw cliErr("CLI_CONFIGURATION", "Invalid native tool timeout");
  const { executable, args } = resolveCliCommand(inv);
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      cwd: inv.cwd, env: inv.env ?? process.env, shell: false, detached: process.platform !== "win32", windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
    });
    const chunks: Buffer[] = [];
    let outBytes = 0, errBytes = 0, settled = false, failure: AgentCliError | undefined, forced: NodeJS.Timeout | undefined;
    const finish = (error?: AgentCliError, value?: unknown) => {
      if (settled) return;
      settled = true; clearTimeout(timer); if (forced) clearTimeout(forced); inv.signal?.removeEventListener("abort", abort);
      if (error) reject(error); else resolve(value);
    };
    const stop = (e: AgentCliError) => { if (!settled && !failure) { failure = e; killCli(child); forced = setTimeout(() => finish(e), 1000).unref(); } };
    const abort = () => stop(cliErr("CLI_ABORTED", `${inv.tool} operation was cancelled; observe before retrying`));
    const timer = setTimeout(() => stop(cliErr("CLI_TIMEOUT", `${inv.tool} did not confirm the operation; observe before retrying`)), timeoutMs).unref();
    inv.signal?.addEventListener("abort", abort, { once: true });
    if (inv.signal?.aborted) abort();
    child.stdout.on("data", (c: Buffer) => { if ((outBytes += c.length) > MAX_OUTPUT) stop(cliErr("CLI_OUTPUT_LIMIT", `${inv.tool} output exceeds its limit`)); else chunks.push(c); });
    child.stderr.on("data", (c: Buffer) => { if ((errBytes += c.length) > MAX_OUTPUT) stop(cliErr("CLI_OUTPUT_LIMIT", `${inv.tool} diagnostic output exceeds its limit`)); });
    child.on("error", (e: NodeJS.ErrnoException) => finish(cliErr(e.code === "ENOENT" ? "CLI_NOT_INSTALLED" : "CLI_START_FAILED", `${inv.tool} could not start on this Env`)));
    child.stdin.on("error", () => {});
    child.on("close", (code) => {
      if (failure) { finish(failure); return; }
      let value: unknown;
      try { value = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
      catch { finish(cliErr("CLI_INVALID_OUTPUT", `${inv.tool} returned no valid JSON response`)); return; }
      if (code !== 0) {
        const structured = Array.isArray(value)
          ? value.some((r) => r && typeof r === "object" && (r as { success?: unknown }).success === false)
          : value && typeof value === "object" && ((value as { success?: unknown }).success === false || (value as { ok?: unknown }).ok === false);
        if (!structured) { finish(cliErr("CLI_FAILED", `${inv.tool} did not complete the operation`)); return; }
      }
      finish(undefined, value);
    });
    child.stdin.end(inv.input ?? "");
  });
}
